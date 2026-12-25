import net from 'node:net';
import path from 'node:path';
import {address,packets,nonce,validNonce,sameProof} from './wire.mjs';
import {METHODS} from './rpc.mjs';
import {acquireRuntimeLock} from '../runtime-lock.mjs';

export function openBridge(){
 const root=process.cwd(),{dir,pipe,proof}=address(root);
const lock=acquireRuntimeLock(path.join(dir,'server.lock'));
process.on('exit',()=>lock.release());

 return {root,dir,pipe,proof,clients:new Set()};
}
export function serveBridge({pipe,proof,clients},{prepare,sanitize}){
 let queue=Promise.resolve(),closing=false;
 const sockets=new Set();
const server=net.createServer(socket=>{
 if(closing||sockets.size>=16)return socket.destroy();
 sockets.add(socket);
 socket.once('close',()=>sockets.delete(socket));
 const challenge=nonce();
 let lastRequest=0;
 let ok=false;socket.on('error',()=>{});socket.on('close',()=>clients.delete(send));
 socket.setTimeout(10000,()=>socket.destroy());
 const send=packets(socket,p=>{
 if(!ok){
 if(!validNonce(p.client))return socket.destroy();
 const context=':'+challenge+':'+p.client;
 if(!sameProof(p.auth,proof('client'+context)))return socket.destroy();
 send({auth:proof('server'+context)});ok=true;socket.setTimeout(0);clients.add(send);return
 }
 if(closing)return;
 if(p.type!=='request'||!Number.isSafeInteger(p.id)||p.id<=lastRequest||!METHODS.has(p.method))return socket.destroy();
 lastRequest=p.id;

 const job=prepare(p,send);
 if(!job)return socket.destroy();
 const execute=async()=>{
  if((socket.destroyed&&!job.stop)||closing)return;
  const dispose=p.method==='dispose';
  if(dispose)closing=true;
  try{
   const answer=await job.run();
   if(dispose){
       server.close(()=>process.exit(0));
   for(const other of sockets)if(other!==socket)other.destroy();
   send({type:'response',id:p.id,ok:true,result:{stopped:true}},()=>socket.end());
   setTimeout(()=>socket.destroy(),4000).unref();
   return;

   }
   send({type:'response',id:p.id,ok:true,result:answer});
  }catch(e){
   if(dispose)closing=false;
   send({type:'response',id:p.id,ok:false,error:sanitize(e)});
  }
 };
 if(job.immediate)void execute();else queue=queue.then(execute,execute);
  },4*1024*1024);
 send({challenge});
});
server.listen(pipe);

}
