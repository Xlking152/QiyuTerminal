import WebSocket from 'ws';
import { RELEASE } from './version.mjs';
import {randomUUID} from 'node:crypto';
import {requireOk as check, isId, fingerprint,checkUpgrade} from './extension-contracts.mjs';

export function validateExternal(m){
 check(m?.schemaVersion===2 && m.host==='^2.0.0' && isId(m.id) && !/^(qiyu|builtin|local)\./.test(m.id),'扩展编号或宿主版本不兼容');
 check(typeof m.name==='string'&&m.name.trim()&&m.name.length<=64&&JSON.stringify(m).length<16384);
 check(!Object.hasOwn(m,'protocolVersion')||m.protocolVersion===1,'不支持的扩展协议版本');
 check(Object.keys(m).every(k=>['schemaVersion','protocolVersion','name','id','host','endpoint','version','type','permissions','slots','capabilities','dependencies'].includes(k)));
 check(/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[-\w/]*$/.test(m.endpoint)&&new URL(m.endpoint).port,'只允许本机指定 WebSocket');
 check(JSON.stringify(m.permissions)==='["network.loopback"]'&&JSON.stringify(m.slots)==='["detail"]');
 check(Array.isArray(m.capabilities)&&m.capabilities.length&&m.capabilities.every(x=>/^[a-z][a-z0-9.-]{0,50}$/.test(x)));
 return {id:m.id,type:m.type,version:m.version,host:1,entry:'managed',permissions:m.permissions,capabilities:m.capabilities,dependencies:m.dependencies,slots:m.slots};
}

function link(host,m){
 let socket;
 const waiting=new Map();
 function send(method,params,signal){
  signal.throwIfAborted();
  const id=randomUUID(), raw=JSON.stringify({jsonrpc:'2.0',id,method,params});
  check(Buffer.byteLength(raw)<65536 && socket?.readyState===1);
  return new Promise((resolve,reject)=>{
   const cancel=()=>{waiting.delete(id);reject(Error('操作取消'));socket?.terminate()};
   waiting.set(id,(err,result)=>{signal.removeEventListener('abort',cancel);err?reject(err):resolve(result)});
   signal.addEventListener('abort',cancel,{once:true});
   socket.send(raw);
  });
 }
 return {manifest:validateExternal(m),allowed:m.permissions,external:true,
  actions:new Map(m.capabilities.map(c=>[c,(input,signal)=>send('tools/call',{name:c,arguments:input},signal)])),
  async start(parent){
   const signal=AbortSignal.any([parent,AbortSignal.timeout(5000)]);
   const ws=socket=new WebSocket(m.endpoint,{maxPayload:65536,followRedirects:false,handshakeTimeout:3500,perMessageDeflate:false});
   ws.on('error',()=>ws.terminate());
   ws.on('close',()=>{
    if(socket!==ws)return;
    for(const cb of waiting.values())cb(Error('扩展断开'));
    waiting.clear();
    if(host.live.has(m.id))void host.stop(m.id).catch(()=>host.faults.add(m.id));
   });
   ws.on('message',raw=>{
    if(socket!==ws||parent.aborted)return;
    try{
     const msg=JSON.parse(raw);
     check(msg.jsonrpc==='2.0');
     if(msg.method==='event'&&host.live.has(m.id)){
      const {kind,ref,key}=msg.params;
      if(host.event(m.id,kind,ref,key))host.save(m.id,'lastEvent',{kind,ref,key,time:Date.now()});
      return;
     }
     const cb=waiting.get(msg.id);
     if(cb){waiting.delete(msg.id);cb(msg.error?Error('扩展请求失败'):null,msg.result)}
    }catch{ws.terminate()}
   });
   try{
    await new Promise((ok,fail)=>{ws.once('open',ok);ws.once('close',()=>fail(Error('连接失败')))});
    const info=await send('initialize',{host:RELEASE},signal);
    check(info?.id===m.id&&info.version===m.version&&m.capabilities.every(c=>info.tools.includes(c)),'服务声明不匹配');
   }catch(e){ws.terminate();throw e}
  },
  stop(){socket?.terminate()}
 };
}

export function externalPackages(host,agents){
 const read=id=>host.read('external',id);
 const register=m=>{
  const b=link(host,m);
  host.bindings.set(m.id,b);
  if(m.capabilities.includes('chat'))agents.adapters.register({
   id:m.id,label:m.name,host:1,protocol:'ws',capabilities:['probe','text'],
   create:()=>({probe:()=>({ok:host.live.has(m.id),capabilities:['text']})}),
   invoke:(_,r)=>host.call(m.id,'chat',r.payload,30000,r.signal)
  });
 };
 for(const {id} of host.db.prepare('SELECT id FROM packages WHERE installed=1').all()){
  const m=read(id);
  if(m&&m.id===id){register(m);host.db.prepare('UPDATE packages SET enabled=0 WHERE id=?').run(id)}
 }
 const forget=id=>{
  host.bindings.delete(id);
  agents.adapters.delete(id);
  for(const pid of agents.ids())if(agents.current(agents.profile(pid))?.adapterId===id)agents.cancel(pid);
 };
 return {async manage({operation,id,manifest:m,digest,tool,input}){
  if(operation==='list')return host.list().filter(x=>x.installed&&read(x.id)).map(x=>({...read(x.id),running:x.running,digest:fingerprint(JSON.stringify(read(x.id))),event:host.read(x.id,'lastEvent')}));
  if(operation==='install'){
   validateExternal(m);
   check(!host.bindings.has(m.id)||host.bindings.get(m.id).external);
   const old=read(m.id),update=!!host.get(m.id)?.installed;
   check(!update||old&&!host.live.has(m.id));
   if(old)checkUpgrade(old,m,!update);
   if(old)forget(m.id);
   try{register(m);host.install(host.bindings.get(m.id).manifest,update);host.save('external',m.id,m)}
   catch(e){forget(m.id);if(old&&update)register(old);throw e}
   return true;
  }
  const saved=read(id);
  check(saved&&host.get(id)?.installed&&digest===fingerprint(JSON.stringify(saved)),'请重新核对扩展版本');
  if(operation==='enable'){await host.enable(id,saved.permissions);return true}
  if(operation==='call')return host.call(id,tool,input,5000);
  check(['disable','uninstall'].includes(operation));
  await host.stop(id,operation==='uninstall');
  if(operation==='uninstall'){
   forget(id);
   host.db.prepare("DELETE FROM state WHERE (id='external' AND k=?) OR id=?").run(id,id);
   host.db.prepare("DELETE FROM packages WHERE id=? AND installed=0").run(id);
  }
  return true;
 },async close(){for(const [id,b] of host.bindings)if(b.external)await b.stop()}};
}
