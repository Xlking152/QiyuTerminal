import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {readServiceCredentials,servicePipe,memoryMaintenanceActive} from './locations.mjs';

const childEnvironment=()=>Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(?:PATH|PATHEXT|SystemRoot|WINDIR|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|USERNAME|COMSPEC)$/i.test(key)));
export async function requireLibraryVersion(client){
 let status;try{status=await client.call('status');}catch(error){if(/不允许这个操作|不受支持|未知.*操作/.test(error.message))throw new Error('记忆服务仍是旧版，请在扩展与服务中重启记忆服务。');throw error;}
 if(status.libraryVersion!==2)throw new Error('记忆服务仍是旧版，请在扩展与服务中重启记忆服务。');return status;
}
export class MemoryServiceClient extends EventEmitter{
 constructor({root,kind='terminal',start=true,timeoutMs=25000,maintenance=false}){super();if(kind!=='terminal')throw new Error('已移除桌面客户端入口。');Object.assign(this,{root,kind,start,timeoutMs,maintenance});this.pending=new Map();this.closed=false;this.buffer='';}
 async connect(){
  if(!this.maintenance&&memoryMaintenanceActive(this.root))throw new Error('记忆资料正在维护，暂不接收读写。');if(this.closed)throw new Error('记忆连接已关闭。');if(this.socket&&!this.socket.destroyed)return;if(this.connecting)return this.connecting;
  this.connecting=(async()=>{this.credentials=readServiceCredentials(this.root);const connect=()=>new Promise((resolve,reject)=>{const socket=net.createConnection(servicePipe(this.root));socket.once('error',error=>{socket.destroy();reject(error);});socket.once('connect',()=>{if(this.closed){socket.destroy();reject(new Error('记忆连接已关闭。'));return;}this.socket=socket;this.lastRevision=0;this.buffer='';socket.setEncoding('utf8');socket.on('data',chunk=>{if(this.socket===socket)this.receive(chunk)});socket.on('error',()=>{});socket.on('close',()=>{if(this.socket!==socket)return;this.socket=null;this.buffer='';for(const p of this.pending.values())p.reject(new Error('本机记忆服务连接中断；不会自动重试写入。'));this.pending.clear();if(!this.closed){this.wasOffline=true;this.emit('offline');}});resolve();});});
   try{await connect();}catch(error){if(!this.start||!['ENOENT','ECONNREFUSED'].includes(error.code))throw new Error('无法连接本机记忆服务。');
    const program=path.join(this.root,'src','memory-broker','daemon.mjs');
    if(this.closed||!fs.existsSync(program))throw Error('本机记忆服务入口尚未就绪。');
    const child=spawn(process.execPath,[program,this.root],{cwd:this.root,env:{...childEnvironment(),ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,detached:true,stdio:'ignore'});child.on('error',()=>{});child.unref();
    let ready=false;for(let i=0;i<80;i++){if(this.closed)throw new Error('记忆连接已停止。');await new Promise(r=>setTimeout(r,125));try{await connect();ready=true;break;}catch{}}
    if(!ready)throw new Error('记忆服务未就绪，请查看记忆服务状态；未重试任何写入。');
   }
  })();try{await this.connecting;}finally{this.connecting=null;}
 }
 receive(chunk){this.buffer+=String(chunk);if(Buffer.byteLength(this.buffer)>2*1024*1024){this.socket?.destroy();return;}let at;while((at=this.buffer.indexOf('\n'))>=0){const raw=this.buffer.slice(0,at);this.buffer=this.buffer.slice(at+1);let packet;try{packet=JSON.parse(raw);}catch{continue;}if(!packet||typeof packet!=='object'||Array.isArray(packet))continue;if(packet.event){
   if(packet.event!=='invalidate'||!packet.payload||typeof packet.payload!=='object')continue;
   if(packet.revision!=null){
    if(!Number.isSafeInteger(packet.revision)||packet.revision<=(this.lastRevision||0))continue;
    this.lastRevision=packet.revision;
   }
   this.emit('invalidate',packet.payload);continue;
  }const p=this.pending.get(packet.id);if(!p)continue;this.pending.delete(packet.id);packet.error?p.reject(Object.assign(new Error(packet.error),['MEMORY_CONTEXT_BLOCKED','MEMORY_REQUEST_FAILED'].includes(packet.errorCode)?{code:packet.errorCode}:{})):p.resolve(packet.result);if(!packet.error&&this.wasOffline){this.wasOffline=false;this.emit('restored')}}}
 async call(method,params={}){await this.connect();if(this.closed)throw new Error('记忆连接已关闭。');const id=randomUUID();let timer;
  try{return await new Promise((resolve,reject)=>{this.pending.set(id,{resolve,reject});timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('记忆请求未确认完成；写入状态未知，不会自动重试。'));},this.timeoutMs);this.socket.write(JSON.stringify({id,token:this.credentials.terminal,method,params})+'\n');});}
  finally{clearTimeout(timer);this.pending.delete(id);}
 }
 close(){this.closed=true;this.socket?.destroy();for(const p of this.pending.values())p.reject(new Error('记忆连接已关闭。'));this.pending.clear();}
}
