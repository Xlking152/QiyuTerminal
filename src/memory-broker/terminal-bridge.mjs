import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {processIsAlive} from '../runtime-lock.mjs';
import {prepareService,serviceDirectory} from './locations.mjs';
import {MemoryServiceClient} from './client.mjs';
import {MEMORY_WRITES} from './service.mjs';

export function memoryServiceStatus(root){
 let state={};
 try{state=JSON.parse(fs.readFileSync(path.join(serviceDirectory(root),'state.json'),'utf8'));}catch{}
 const serverAlive=Boolean(Number.isSafeInteger(state?.pid)&&state.pid>0&&processIsAlive(state.pid));
 const {libraryVersion,library,lastError,access,activeRoles}=state||{};
 return {serverAlive,libraryVersion,activeRoles,access,library:{lastSaved:library?.lastSaved},lastError};
}
export function attachMemoryWriter({root,data,memory,soul,onInvalidate,onError,onReady}){
 const client=new MemoryServiceClient({root,kind:'terminal'});try{prepareService(root);}catch(error){onError?.(error);client.call=async()=>{throw error;};}client.on('invalidate',scope=>{if(!scope.configurationOnly&&!scope.desktopOnly)onInvalidate(scope);});
 const bindings={memory,soul,personal:data};for(const [target,names]of Object.entries(MEMORY_WRITES))for(const method of names){
  bindings[target][method]=async(...args)=>{try{const state=await client.call('status');if(state.libraryVersion!==2)throw new Error('记忆服务仍是旧版，请在扩展与服务中点击“重启记忆服务”；未向旧服务写入新范围资料。');const result=await client.call('write',{target,method,args,requestId:randomUUID()});onReady?.();return result;}catch(error){onError?.(error);throw error;}};
 }
 // Keep an authenticated listener while the terminal has loaded memory. No models start here.
 void client.call('status').then(state=>{if(state.libraryVersion!==2)throw new Error('记忆服务仍是旧版，请在扩展与服务中重启记忆服务。');onReady?.();}).catch(error=>onError?.(error));return client;
}

