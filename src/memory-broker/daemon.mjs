import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {fileURLToPath} from 'node:url';
import {acquireRuntimeLock} from '../runtime-lock.mjs';
import {createSharedMemoryCore} from '../shared-memory-core.mjs';
import {TerminalMemoryService} from './service.mjs';
import {serviceDirectory,serviceIdentity,servicePipe,readServiceCredentials,equalSecret,memoryMaintenanceActive} from './locations.mjs';

/** Never imported by a model provider or QQ bootstrap. Starts only as a private IPC child. */
export async function runMemoryDaemon(root){
 root=path.resolve(root);const credentials=readServiceCredentials(root),identity=serviceIdentity(root);
 if(credentials.ownerId!==identity.ownerId||credentials.mainGroupId!==identity.mainGroupId)throw new Error('本机主人绑定不匹配。');
 const directory=serviceDirectory(root),lock=acquireRuntimeLock(path.join(directory,'daemon.lock'));let core,server;
 const sockets=new Set(),pendingReads=new Set();let queue=Promise.resolve(),lastActivity=Date.now(),stopping=false;
 try{
  if(memoryMaintenanceActive(root))throw new Error('记忆资料正在维护。');
  core=createSharedMemoryCore({root,...identity});
  const safeError=error=>{let value=String(error?.message||'本机记忆请求未完成。');value=value.replaceAll(credentials.terminal,'[已隐藏凭据]');return core.policy.redact(value).slice(0,600);};
  let revision=0;
  const broadcast=(scope={})=>{
   const current=++revision;
   for(const socket of sockets){
    if(socket.destroyed||socket.memoryKind!=='terminal')continue;
    socket.write(JSON.stringify({event:'invalidate',revision:current,scope:'terminal',payload:scope})+'\n');
   }
  };
  const service=new TerminalMemoryService({root,core,onInvalidate:scope=>{broadcast(scope);try{persistStatus();}catch{}}});
  const persistStatus=()=>fs.writeFileSync(path.join(directory,'state.json'),JSON.stringify({...service.status(),pid:process.pid,updatedAt:Date.now()}),{mode:0o600});
  server=net.createServer(socket=>{
   socket.setEncoding('utf8');sockets.add(socket);let buffer='';socket.on('error',()=>{});socket.on('close',()=>{sockets.delete(socket);lastActivity=Date.now();});
   socket.on('data',chunk=>{lastActivity=Date.now();buffer+=String(chunk);if(Buffer.byteLength(buffer)>2*1024*1024){socket.destroy();return;}let at;while((at=buffer.indexOf('\n'))>=0){const raw=buffer.slice(0,at);buffer=buffer.slice(at+1);let packet;try{packet=JSON.parse(raw);}catch{socket.destroy();return;}
    if(!packet||typeof packet!=='object'||Array.isArray(packet)){socket.destroy();return;}
    const handle=async()=>{
     const id=typeof packet.id==='string'&&packet.id.length<=100?packet.id:null;
     try{
      if(!equalSecret(packet.token,credentials.terminal)){
       if(!socket.destroyed&&!socket.writableEnded)socket.write(JSON.stringify({id,error:'本机记忆鉴权失败。',errorCode:'MEMORY_REQUEST_FAILED'})+'\n');
       return;
      }
      socket.memoryKind='terminal';
      if(!id||typeof packet.method!=='string'||packet.method.length>100)throw new Error('请求格式无效。');
      if(memoryMaintenanceActive(root)&&packet.method!=='maintenance-stop')throw new Error('记忆资料正在维护。');
      const result=packet.method==='maintenance-stop'?{stopping:true}:await service.dispatch('terminal',packet.method,packet.params);
      if(packet.method==='maintenance-stop')setTimeout(()=>void stop(),25);if(!socket.destroyed)socket.write(JSON.stringify({id,result})+'\n');
      if(!['status','library-read'].includes(packet.method))service.lastError=null;
      try{persistStatus();}catch{}
     }catch(error){service.lastError=safeError(error);try{persistStatus();}catch{}if(!socket.destroyed)socket.write(JSON.stringify({id,error:safeError(error),...(error?.code==='MEMORY_CONTEXT_BLOCKED'?{errorCode:'MEMORY_CONTEXT_BLOCKED'}:{errorCode:'MEMORY_REQUEST_FAILED'})})+'\n');}
    };
    // Async read/encoding must not hold the serialized writer/control queue.
    // Each path rechecks current versions after its await and before publication.
    if(['retrieval-prepare','retrieval-status','retrieval-preview'].includes(packet.method)){
      const read=handle().catch(()=>{});pendingReads.add(read);void read.finally(()=>pendingReads.delete(read));
    }
    else queue=queue.then(handle).catch(()=>{});
   }});
  });
  const pipe=servicePipe(root);if(process.platform!=='win32'&&fs.existsSync(pipe)){if(!fs.lstatSync(pipe).isSocket())throw new Error('本机管道路径被占用。');fs.unlinkSync(pipe);}
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(pipe,resolve);});persistStatus();
  const maintainIndex=()=>{try{if(!stopping&&!memoryMaintenanceActive(root))core.retrievalManager.maintain();}catch{}};
  const initial=setTimeout(maintainIndex,1000);initial.unref();
  const timer=setInterval(()=>{try{core.sources.cleanup();service.library.cleanup();service.dsh?.cleanup();}catch{}if(!sockets.size&&Date.now()-lastActivity>=300000)void stop();else maintainIndex();},15000);timer.unref();
  const stop=async()=>{if(stopping)return;stopping=true;clearTimeout(initial);clearInterval(timer);for(const socket of sockets)socket.destroy();await core.retrievalManager?.close();await queue;await Promise.allSettled([...pendingReads]);await new Promise(resolve=>server.close(resolve));};
  const onSignal=()=>void stop();
  process.once('SIGTERM',onSignal);process.once('SIGINT',onSignal);
  try{await new Promise(resolve=>server.once('close',resolve))}
  finally{process.off('SIGTERM',onSignal);process.off('SIGINT',onSignal)}
 }finally{for(const socket of sockets)socket.destroy();core?.close();lock.release();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))runMemoryDaemon(process.argv[2]||'').catch(()=>{process.exitCode=1;});
