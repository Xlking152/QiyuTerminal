import test from 'node:test';
import assert from 'node:assert/strict';
import {Host} from '../src/extension-host.mjs';
import {DesktopController} from '../src/desktop/controller.mjs';
import {connectBridge} from '../src/desktop/wire.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createRecallGate} from '../src/recall-policy.mjs';
import {setTimeout as wait} from 'node:timers/promises';
const manifest={type:'Activity',id:'local.test',entry:'managed',version:'1.0.0',host:1,dependencies:[],permissions:[],capabilities:[],slots:[]};
test('managed host, five modalities, turn policies and budgets',async()=>{
 const h=new Host(),{id}=manifest;h.install(manifest);await h.enable(id);
 for(const type of ['image','audio','video','structured','text']){assert(h.event(id,type,'asset:1',type));assert(!h.event(id,type,'asset:1',type))}
 for(const policy of ['mention','turn','free','event','observe','silent']){
 h.session(id,['codex','dsh'],policy,'local',1);
 const e={key:'1',target:'codex',trigger:true,scope:'local'};
 assert.deepEqual(h.turn(id,e),policy==='silent'?[]:['codex']);assert.deepEqual(h.turn(id,e),[]);
 h.pause(id);assert.deepEqual(h.turn(id,{...e,key:'2'}),[])
 }
 await assert.rejects(h.call(id,'shell',{}));await h.stop(id);h.install({...manifest,version:'1.1.0'},true);
 await h.stop(id,true);h.db.close()
});
test('capability exception and cancellation',async()=>{
 const m={...manifest,type:'Capability',capabilities:['run']};
 const h=new Host(':memory:',new Map([[m.id,{manifest:m,actions:new Map([['run',x=>{if(x)throw Error('fixture');return new Promise(()=>{})}]])}]]));
 h.install(m);await h.enable(m.id);await assert.rejects(h.call(m.id,'run',true),/fixture/);
 const op=h.call(m.id,'run',false);await h.stop(m.id);await assert.rejects(op);h.db.close()
});
test('isolated cold start after uninstall, reconnect, reinstall',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'host-test-'));
 fs.cpSync('src',path.join(root,'src'),{recursive:true});fs.cpSync('node_modules/ws',path.join(root,'node_modules/ws'),{recursive:true});
 const client=()=>new DesktopController({root,forkProcess:connectBridge,requestTimeoutMs:15000,terminateWorker:async c=>c.disconnect()});
 let c=client();
 try{
 const a=await c.getState();assert(!fs.existsSync(path.join(root,'.env')));assert(a.coreReady);assert(!a.configured);
 c.detach();c=client();assert.equal((await c.getState()).snapshot.source,a.snapshot.source);
 const mailbox=(operation,extra={})=>c.manageData({action:'inbox',sender:'codex',operation,...extra});
 const preview=await mailbox('preview',{summary:'synthetic',kind:'task-handoff'});
 await assert.rejects(mailbox('confirm',{id:preview.id,confirm:false}));
 const message=await mailbox('confirm',{id:preview.id,confirm:true});
 assert.equal(message.recipient,'dsh');
 assert.equal((await mailbox('confirm',{id:preview.id,confirm:true})).id,message.id);
 await mailbox('decide',{id:message.id,status:'candidate'});
 const change=operation=>c.manageData({action:'host',operation});
 assert(!(await change('uninstall')).extensions[0].installed);
 await c.saveStartupPreferences({keepInBackground:false});
 await assert.rejects(c.saveStartupPreferences({autoConnect:true}));
 await c.manageData({action:'save-layout-preferences',sidebarWidth:246});
 await assert.rejects(c.manageData({action:'save-layout-preferences',sidebarWidth:500}));
 await c.dispose();await wait(350);
 const file=path.join(root,'src/desktop/qq-connector.mjs');
 fs.renameSync(file,file+'.offline');c=client();const b=await c.getState();assert(b.coreReady&&!b.extensions[0].installed);
 const {execFileSync}=await import('node:child_process');
 const status=execFileSync(process.execPath,['src/main.mjs','--status'],{cwd:root,encoding:'utf8',windowsHide:true,timeout:12000});
 assert.match(status,/通信扩展未启用/);assert.equal((await c.getState()).snapshot.source,b.snapshot.source);
 assert.equal(b.layoutPreferences.sidebarWidth,246);assert.equal(b.startupPreferences.keepInBackground,false);
 assert.equal((await mailbox('list'))[0].status,'candidate');
 await mailbox('revoke',{id:message.id});assert.deepEqual(await mailbox('list'),[]);
 fs.renameSync(file+'.offline',file);
 await change('install');assert((await change('enable')).extensions[0].running)
 }finally{await c.dispose()}
})

test('ordinary recall decisions are isolated by role',()=>{
 const gate=createRecallGate(),t={prompt:'还记得上次吗？',sourceMessageId:'m',groupId:'g'};
 for(const role of ['codex','dsh']){assert(!gate(role,{prompt:'早上好'}));assert(gate(role,t));assert(!gate(role,{...t}))}
});
test('reject untrusted and unsupported privileges',async()=>{
 const h=new Host();assert.throws(()=>h.install({...manifest,entry:'./run.js'}));assert.throws(()=>h.install({...manifest,script:'evil'}));
 assert.throws(()=>h.install({...manifest,permissions:['network']}));await assert.rejects(h.enable(manifest.id));h.db.close()
});

test('timeout retains concurrency slot until the operation settles',async()=>{
 const m={...manifest,type:'Capability',capabilities:['run']};
 const h=new Host(':memory:',new Map([[m.id,{manifest:m,actions:new Map([['run',()=>wait(60)]])}]]));
 h.install(m);await h.enable(m.id);
 await assert.rejects(h.call(m.id,'run',{},5),/超时/);
 await assert.rejects(h.call(m.id,'run',{}),/忙碌/);
 await wait(80);await h.call(m.id,'run',{});await h.stop(m.id,true);h.db.close()
});
test('reject cycling dependencies, downgrade and extension type swaps',()=>{
 const h=new Host(),b={...manifest,id:'local.b',dependencies:[manifest.id]};
 h.install(manifest);h.install(b);
 for(const patch of [{dependencies:[b.id]},{version:'0.0.1'},{type:'Connector'}])
  assert.throws(()=>h.install({...manifest,version:'1.1.0',...patch},true));
 assert.equal(h.list().length,2);h.db.close()
});

test('owner removal disconnects the old library and offline access stays local',async()=>{
 const {applicationServices,manageData}=await import('../src/desktop/data-controls.mjs');
 let closed=0;
 const backend={channelDisabled:true,services:{close(){closed++}},servicesKey:'old',selectedConversationId:'old',config:()=>({onebot:{}})};
 assert.equal(applicationServices(backend),null);assert.equal(closed,1);
 assert.equal(backend.selectedConversationId,null);
 await assert.rejects(manageData(backend,{action:'list-role-memory'}),/归属/);
 await assert.rejects(manageData(backend,{action:'sync-qq-avatar'}),/渠道/);
 await assert.rejects(manageData(backend,{action:'send-sticker'}),/渠道/);
});

test('a local Connector cannot reopen bundled login controls',async()=>{
 const {channelRunning,bundledId}=await import('../src/desktop/ui/connector-status.mjs');
 const state={service:'connected',extensions:[{type:'Connector',id:'local.demo',installed:true,running:true}]};
 assert(!channelRunning(state));state.extensions[0].id=bundledId;assert(channelRunning(state));
 state.extensions[0].installed=false;assert(!channelRunning(state))
});
