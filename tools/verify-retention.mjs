// Release-gate fixture. No live account IDs, history, credentials, or model calls.
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { createHash,randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { desktopRuntime } from '../src/desktop/runtime.mjs';
import { protectPrivatePathSync } from '../src/private-files.mjs';
import { loadConfig } from '../src/config.mjs';
import { createProjectStore } from '../src/project-storage.mjs';
import { OneBotCoordinator } from '../src/onebot-coordinator.mjs';
import { MemoryServiceClient,requireLibraryVersion } from '../src/memory-broker/client.mjs';
import { startupEnvironment } from '../src/startup-environment.mjs';

const app=fileURLToPath(new URL('../',import.meta.url));
const base=path.resolve(app,'../.qiyu-restore-check/host20/local');
fs.mkdirSync(base,{recursive:true});
protectPrivatePathSync(base);
const root=fs.mkdtempSync(path.join(base,'retention-'));
console.log(path.basename(root));
const location=(...args)=>path.join(root,...args);
const runtime=desktopRuntime(path.dirname(createRequire(import.meta.url).resolve('electron/package.json')));
assert.equal(runtime.version,'45.1.0');
for(const name of ['src','node_modules/ws'])fs.cpSync(path.join(app,name),location(name),{recursive:true});
for(const name of ['tools','temp','workspace','results'])fs.mkdirSync(location(name));
fs.copyFileSync(path.join(app,'tools/retention-session.mjs'),location('tools/retention-session.mjs'));
const env=Object.fromEntries(Object.entries(startupEnvironment(process.env)).filter(([key])=>/^(systemroot|windir|path|pathext|comspec|programfiles.*|programdata|userprofile|localappdata|appdata|lang|username|homedrive|homepath)$/i.test(key)));
Object.assign(env,{QQ_TERMINAL_NO_PREWARM:'1',TEMP:location('temp'),TMP:location('temp'),USERPROFILE:location('temp'),HOME:location('temp'),DESKTOP_ACCEPTANCE:'retention'});
const data={QQ_TRANSPORT:'onebot',QQ_OWNER_ID:'12001',QQ_GROUP_ID:'32001',CHAT_WORKSPACE:location('workspace'),AUTONOMOUS_EXCHANGE_VERSION:'1'};
const statuses={verified:0,membership:0,outgoing:0,history:0,attempts:0};
const servers=[];
let deny=true;
for(const role of ['codex','dsh']){
 const own=role==='codex'?22001:22002;
 const prefix='ONEBOT_'+role.toUpperCase(),token=randomBytes(20).toString('hex');
 const wss=new WebSocketServer({host:'127.0.0.1',port:0});
 servers.push(wss);await once(wss,'listening');
 data[prefix+'_QQ']=String(own);data[prefix+'_TOKEN']=token;
 data[prefix+'_WS_URL']='ws://127.0.0.1:'+wss.address().port;
 wss.on('connection',(ws,req)=>{
   if(req.headers.authorization!=='Bearer '+token)return ws.close();
   ws.on('message',msg=>{
     const {action,echo}=JSON.parse(msg);let result=null;
     if(action==='get_login_info'){statuses.attempts++;result={user_id:deny?22999:own};if(!deny)statuses.verified++}
     if(action==='get_status')result={online:true,good:true};
     if(action==='get_group_list'){statuses.membership++;result=[{group_id:32001,group_name:'合成主群'}]}
     if(action==='get_group_msg_history'||action==='get_friend_msg_history'){result={messages:[]};statuses.history++}
     if(/^send_/.test(action))statuses.outgoing++;
     ws.send(JSON.stringify({status:result?'ok':'failed',retcode:result?0:1,data:result,echo}));
   });
 });
}
const content=Object.entries(data).map(([k,v])=>k+"='"+v+"'").join('\n')+'\n';
fs.writeFileSync(location('.env'),content,{flag:'wx'});
const signature=createHash('sha256').update(content).digest('hex');
fs.writeFileSync(location('results/test.only'),signature);
const config={...loadConfig(data),projectRoot:root,dataDir:location('.local')};
const store=createProjectStore(config);
const coordinator=new OneBotCoordinator({store,...config.onebot,providers:{},send:async()=>assert.fail('fixture cannot send')});
store.state.tasks.push({id:'fixture-task',mode:'work',topicId:'default',title:'合成的历史任务',prompt:'synthetic',status:'completed',agents:{},events:[],outputs:[],startedAt:new Date().toISOString()});
coordinator.room.messages.push({role:'user',text:'合成的授权历史',id:'fixture-msg',sourceMessageId:'73201',groupId:'32001',userId:'12001',delivery:'received',topicId:'default',mode:'casual',time:new Date().toISOString()});
coordinator.save();store.close();
const memory=new MemoryServiceClient({root,kind:'terminal',start:false,timeoutMs:7000});
const serviceFile=location('.local/memory-service/daemon.lock');
const mainFile=location('.local/qiyu-host/server.lock');
import {connectorFixture} from './connector-fixture.mjs';
const switchFiles=connectorFixture(root);
let serviceOwner;
const records=[];
const checkMemory=async()=>{
 let ok=false;
 for(let retry=0;retry<50&&!ok;retry++){
   try{const status=await requireLibraryVersion(memory);ok=status.libraryVersion===2}catch{await wait(150)}
 }
 assert(ok,'independent memory service is not available');
 const owned=fs.readFileSync(serviceFile,'utf8');
 if(serviceOwner!==undefined)assert.equal(serviceOwner,owned);
 serviceOwner=owned;
};
try{
 for(const mode of ['remove','cold','mismatch','restore']){
   if(mode==='cold')switchFiles(true);
   if(mode==='mismatch')switchFiles(false);
   if(mode==='restore')deny=false;
   const child=spawn(runtime.executable,['--disable-gpu',location('tools/retention-session.mjs'),mode],{cwd:root,env,windowsHide:true,stdio:['ignore','ignore','ignore']});
   const guard=setTimeout(()=>{if(child.exitCode===null)child.kill()},130000);
   const [code]=await once(child,'exit');clearTimeout(guard);
   const output=location('results',mode+'.json');
   const result=fs.existsSync(output)?JSON.parse(fs.readFileSync(output,'utf8')):{};
   console.log(mode,code,result.phase,result.failure);
   assert(code===0&&result.done);
   for(let n=0;n<80&&fs.existsSync(mainFile);n++)await wait(100);
   assert(!fs.existsSync(mainFile),'main bridge still active');
   assert(createHash('sha256').update(fs.readFileSync(location('.env'))).digest('hex')===signature);
   await checkMemory();records.push(result);
   if(mode==='cold')assert.equal(statuses.attempts,0);
   await wait(500);
 }
 assert(statuses.attempts>=4&&statuses.verified===2&&statuses.membership>=2);
 assert.equal(statuses.outgoing,0);
 assert(new Set(records.map(x=>x.bridge)).size===4);
 assert(new Set(records.map(x=>x.project)).size===1);
 fs.writeFileSync(location('results/retention.json'),JSON.stringify({synthetic:true,records,serviceContinued:true,configIdentical:true,statuses},null,2));
 console.log('synthetic retention gate passed',statuses);
 fs.writeFileSync(path.join(base,'latest-retention.txt'),path.basename(root));
}finally{
 if(fs.existsSync(serviceFile)){
  try{await memory.call('maintenance-stop')}catch{}
 }
 memory.close();
 for(const server of servers){for(const connection of server.clients)connection.close();server.close()}
 for(let i=0;i<80&&fs.existsSync(serviceFile);i++)await wait(100);
 assert(!fs.existsSync(serviceFile),'test memory process is still active');
}

