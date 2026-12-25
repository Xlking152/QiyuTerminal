import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {Host} from '../src/extension-host.mjs';
import {AgentAdapters,AgentRegistry} from '../src/agent-registry.mjs';
import {readTerminalConfig} from '../src/desktop/library-scope.mjs';
import {compactBound} from '../src/desktop/agent-catalog.mjs';
import {nativeLounge} from '../src/native-lounge.mjs';
import {createLounge} from '../src/lounge.mjs';

test('independent data root owns runtime and client paths',()=>{
 const root=path.join(os.tmpdir(),crypto.randomUUID());
 const cfg=readTerminalConfig(root,{});
 assert.equal(cfg.dsh.storageRoot,root);
 for(const [name,value] of [['dsh',cfg.dsh.dshHome],['dsh-next-runtime',cfg.dsh.runtimeCacheRoot],['codex-terminal',cfg.codex.home]])assert.equal(value,path.join(root,'.local',name));
 assert.equal(fs.existsSync(root),false);
});
test('single current renderer and sandboxed preload',()=>{
 const read=f=>fs.readFileSync(new URL('../src/desktop/'+f,import.meta.url),'utf8');
 assert.match(read('main.mjs'),/sandbox: true/);
 assert.doesNotMatch(read('main.mjs'),/index\.html|previewFixture|openTool|qqavatar/);
 for(const file of ['ui/index.html','ui/app.mjs','ui/bootstrap.mjs','preload.cjs','preview-fixture.mjs'])assert(!fs.existsSync(new URL('../src/desktop/'+file,import.meta.url)));
 assert.doesNotMatch(read('clean-preload.cjs'),/qqTerminal|openExternal|sendSync/);
});
test('same-thread compaction requires a confirmed current binding and request receipts survive reopening',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'terminal-queue-'));
 const file=path.join(root,'host.sqlite');
 let n=0,compacted=0,host,agents,call;
 const adapters=new AgentAdapters();
 adapters.register({id:'verify.local',label:'offline',host:1,protocol:'managed',capabilities:['probe','text'],nativeSession:nativeLounge,
 create:()=>({cwd:root,home:root,probe:()=>({ok:true,capabilities:['text'],canCompact:true}),
 compactConversation:async id=>{assert.equal(id,'same-thread');compacted++;return {sessionId:id,compacted:true}}}),
 invoke(client,{session,capability,signal}){
  if(capability==='compact')return compactBound(client,session,signal);
  session.ownedConversation.onNativeSession('same-thread');n++;return {text:'reply'}
 }});
 function open(){host=new Host(file);agents=new AgentRegistry({host,adapters});call=createLounge(host,agents)}
 open();
 t.after(()=>{host.db.close();fs.rmSync(root,{recursive:true,force:true})});
 const p=await agents.manage({operation:'create',adapterId:'verify.local'});
 const a=await agents.manage({operation:'enable',id:p.id,revision:p.revision});
 await agents.invoke(a.id);
 const id=await call({operation:'create',title:'test',members:[a.id]});
 const cmd={operation:'compact',target:a.id,revision:a.revision,id,confirm:true};
 await assert.rejects(call(cmd));
 const send={operation:'send',id,requestId:'offline-send',text:'hello'};
 await call(send);
 await assert.rejects(call({...cmd,confirm:false}));
 await assert.rejects(call({...cmd,revision:0}));
 assert.deepEqual(await call(cmd),{compacted:true});
 const source={operation:'chat',roomId:id,source:'fixed',capability:'text'};
 await agents.invoke(a.id,source);
 host.db.close();open();await agents.invoke(a.id);
 await assert.rejects(call(send));
 await assert.rejects(agents.invoke(a.id,source));
 assert.equal(n,2);assert.equal(compacted,1);
 assert.equal((await call({operation:'history',id})).length,2);
 assert.equal(JSON.parse(host.db.prepare('SELECT result FROM room_requests').get().result)[0].outputId,2);
});
