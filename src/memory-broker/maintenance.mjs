import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {serviceDirectory,memoryMaintenanceActive} from './locations.mjs';
import {MemoryServiceClient} from './client.mjs';
import {processIsAlive} from '../runtime-lock.mjs';

/** Explicit owner maintenance gate: prevents reopening databases during replacement. */
export async function withMemoryMaintenance(root,operation){
 const dir=serviceDirectory(root);if(!fs.existsSync(dir))return operation();
 if(memoryMaintenanceActive(root))throw new Error('已有资料维护尚未结束，请先完成或回滚。');
 const gate=path.join(dir,'maintenance.json'),id=randomUUID();
 const fd=fs.openSync(gate,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify({id,pid:process.pid,createdAt:Date.now()}));}finally{fs.closeSync(fd);}
 try{
  const client=new MemoryServiceClient({root,kind:'terminal',start:false,maintenance:true});
  try{await client.call('maintenance-stop');}catch(error){let state;try{state=JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8'));}catch{}if(state?.pid&&processIsAlive(state.pid))throw new Error('记忆服务尚未退出，不能替换数据库。');}finally{client.close();}
  for(let i=0;i<100;i++){let lock;try{lock=JSON.parse(fs.readFileSync(path.join(dir,'daemon.lock'),'utf8'));}catch{}if(!lock?.pid||!processIsAlive(lock.pid))return await operation();await new Promise(r=>setTimeout(r,100));}
  throw new Error('记忆服务未释放数据库，请稍后重试维护操作。');
 }finally{let value;try{value=JSON.parse(fs.readFileSync(gate,'utf8'));}catch{}if(value?.id===id)fs.unlinkSync(gate);}
}
