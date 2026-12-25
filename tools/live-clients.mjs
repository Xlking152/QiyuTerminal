// Local acceptance only. No copied credentials or exported session identifiers.
import fs from 'node:fs';
import path from 'node:path';
import {parseEnv} from 'node:util';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {protectPrivatePathSync} from '../src/private-files.mjs';
export const root=path.resolve(import.meta.dirname,'..');
export const evidence=path.resolve(root,'../.qiyu-restore-check/terminal20-native-20261215');
export const service=path.resolve(process.argv[2],'resources/service/src');
const {CodexProvider}=await import(pathToFileURL(path.join(service,'providers/codex.mjs')));
const {DshProvider}=await import(pathToFileURL(path.join(service,'providers/dsh.mjs')));
const e=parseEnv(fs.readFileSync(path.join(root,'.env'),'utf8'));
function checkAccount(role){
 const db=new DatabaseSync(path.join(root,'.local/databases/control.sqlite'),{readOnly:true});
 try{
 const status=JSON.parse(db.prepare('SELECT payload FROM settings WHERE key=?').get('accountAvailability')?.payload||'{}');
 if(status[role])throw Error('account paused');
 }finally{db.close()}
}
if(!fs.existsSync(evidence))fs.mkdirSync(evidence);
protectPrivatePathSync(evidence);
export function client(role,guard=()=>{throw Error('inference blocked')}){
 checkAccount(role);
 const cwd=path.resolve(e.CHAT_WORKSPACE);
 if(!fs.statSync(cwd).isDirectory())throw Error('workspace unavailable');
 const runtime=role==='codex'?new CodexProvider({cwd,bin:e.CODEX_BIN||'codex',home:path.join(root,'.local/codex-terminal'),sessionStorage:'terminal',model:e.CODEX_MODEL,reasoningEffort:e.CODEX_REASONING_EFFORT||undefined})
 :new DshProvider({cwd,bin:e.DSH_BIN,storageRoot:evidence,dshHome:path.join(evidence,'.local/dsh'),runtimeCacheRoot:path.join(evidence,'.local/dsh-next-runtime'),model:e.DSH_MODEL,reasoningEffort:e.DSH_REASONING_EFFORT||undefined});
 const request=runtime._request.bind(runtime);
 runtime._request=(method,...args)=>{
 if(/compact/i.test(method))throw Error('no compaction');
 if(['turn/start','session/prompt'].includes(method)){checkAccount(role);guard(role)}
 return request(method,...args);
 };
 return runtime;
}
if(process.argv[3]==='--probe'){
 for(const role of ['codex','dsh']){
  const r=client(role);
  try{
   const info=await r.probe();
   console.log({role,authorized:info.ok,persistent:info.persistenceReady??r.persistentConversations===1,policy:role==='codex'||r.capabilities?.sessionAccessControl===1});
  }finally{await r.close()}
 }
}
