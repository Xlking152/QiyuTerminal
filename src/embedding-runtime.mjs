import path from 'node:path';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {embeddingAvailability,resolveEmbeddingModel,embeddingConfigHash} from './embedding-model.mjs';

const cleanEnvironment=()=>Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SystemRoot|WINDIR|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|COMSPEC)$/i.test(key)));
/** Shared CPU worker. Constructing/status do not start the model. */
export class EmbeddingRuntime{
  constructor({root,model,now=Date.now}={}){Object.assign(this,{root:path.resolve(root),model:resolveEmbeddingModel(model),now});this.pending=new Map();this.closed=false;this.child=null;this.lastError=null;this.lastUsage=null;}
  status(){return {...embeddingAvailability(this.root,this.model),running:Boolean(this.child&&!this.child.killed),lastError:this.lastError,lastUsage:this.lastUsage};}
  start(){
    if(this.closed)throw new Error('向量运行进程已关闭。');if(this.child&&!this.child.killed)return this.child;
    const availability=embeddingAvailability(this.root,this.model,{verify:true});if(!availability.installed)throw new Error(availability.reason);
    const child=fork(path.join(this.root,'src','embedding-worker.mjs'),[],{cwd:this.root,env:{...cleanEnvironment(),ELECTRON_RUN_AS_NODE:'1'},execArgv:[],stdio:['ignore','ignore','pipe','ipc'],windowsHide:true,serialization:'advanced'});
    this.child=child;child.stderr?.resume();
    child.on('message',message=>{if(!message||typeof message.id!=='string')return;const item=this.pending.get(message.id);if(!item)return;this.pending.delete(message.id);item.cleanup();if(message.error){this.lastError=String(message.error);item.reject(new Error(this.lastError));}else{this.lastError=null;this.lastUsage=message.result?.timings||null;item.resolve(message.result);}});
    const failed=()=>{if(this.child===child)this.child=null;for(const [id,item]of this.pending){if(item.child!==child)continue;this.pending.delete(id);item.cleanup();item.reject(new Error('本机向量进程已退出，保留关键词检索；不会重跑原请求。'));}};
    child.once('error',failed);child.once('exit',failed);return child;
  }
  encode(items,{kind='document',signal,priority=kind==='query'?'query':'index',timeoutMs=kind==='query'?15000:120000}={}){
    if(!['query','document'].includes(kind)||!Array.isArray(items)||!items.length||items.length>16||items.some(row=>!row||typeof row.id!=='string'||typeof row.text!=='string'||row.text.length>200000))return Promise.reject(new Error('向量编码参数无效。'));
    if(signal?.aborted)return Promise.reject(signal.reason||new Error('向量编码已取消。'));
    return new Promise((resolve,reject)=>{
      let child;try{child=this.start();}catch(error){reject(error);return;}
      const id=randomUUID();let timer;
      const cancel=()=>{if(!this.pending.delete(id))return;cleanup();child.connected&&child.send({type:'cancel',id});reject(signal?.reason||new Error('向量编码已取消。'));};
      const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);};
      this.pending.set(id,{resolve,reject,cleanup,child});signal?.addEventListener('abort',cancel,{once:true});
      timer=setTimeout(()=>{if(!this.pending.delete(id))return;cleanup();child.connected&&child.send({type:'cancel',id});reject(new Error('向量编码超过本次等待时间，保留关键词结果。'));},timeoutMs);timer.unref?.();
      child.send({type:'encode',id,root:this.root,model:this.model,configHash:embeddingConfigHash(this.model),items,kind,priority},error=>{if(!error||!this.pending.delete(id))return;cleanup();reject(new Error('本机向量请求未能提交。'));});
    });
  }
  close(){this.closed=true;const child=this.child;for(const item of this.pending.values()){item.cleanup();item.reject(new Error('向量服务已关闭。'));}this.pending.clear();if(child?.connected)child.send({type:'close'});this.child=null;}
}
