import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as pause} from 'node:timers/promises';
import {createAgents} from '../src/desktop/agent-catalog.mjs';
import {archiveStore} from '../src/desktop/archive-store.mjs';
import {pluginCenter} from '../src/desktop/plugin-center.mjs';
import {noteTables} from '../src/role-library-schema.mjs';
import {qqArgs} from '../src/providers/qq-codex-policy.mjs';

test('QQ profile grants reach actual provider request bodies only in the approved profile and group',async t=>{
 const root=fs.mkdtempSync(path.resolve('tools/.qq-context-')),db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE state(id TEXT,k TEXT,v TEXT,PRIMARY KEY(id,k))');
 const host={db,read:(id,k)=>JSON.parse(db.prepare('SELECT v FROM state WHERE id=? AND k=?').get(id,k)?.v||'null'),save:(id,k,v)=>db.prepare('INSERT OR REPLACE INTO state VALUES(?,?,?)').run(id,k,JSON.stringify(v))};
 const archive=archiveStore(db),agents=createAgents(host,{config:()=>({workspace:root})},root);
 const captures=[],sent=[],bots=[],groups=['700001','700002'],ids=[randomUUID(),randomUUID(),randomUUID()];
 const adapters=['builtin.codex-desktop','builtin.dsh','local.api'];
 class FakeBot {
  constructor(opts){Object.assign(this,opts);bots.push(this)}
  start(){this.status={state:'online'};return true}
  stop(){}
  _rpc(){return groups.map(group_id=>({group_id,group_name:'demo'}))}
  groupMembership(){return {joined:true}}
  send({groupId,text}){sent.push({groupId,text})}
 }
 const plugin=pluginCenter(host,agents,FakeBot),run=(operation,v={})=>plugin.manage({operation,...v});
 const dir=path.join(root,'.local','profiles',ids[0]);fs.mkdirSync(dir,{recursive:true});
 const file=path.join(dir,'notes.sqlite'),local=new DatabaseSync(file);local.exec(noteTables);
 t.after(()=>{
  plugin.stop();agents.close();db.close();local.close();
  fs.unlinkSync(file);fs.rmdirSync(dir);fs.rmdirSync(path.dirname(dir));
  const sandbox=path.join(root,'.local','qq-sandbox');if(fs.existsSync(sandbox))fs.rmdirSync(sandbox);
  fs.rmdirSync(path.join(root,'.local'));fs.rmdirSync(root)
 });
 for(const [id,role,status,expires] of [['own',ids[0],'confirmed',null],['candidate',ids[0],'candidate',null],['forgot',ids[0],'withdrawn',null],['stale',ids[0],'confirmed',1],['stray',ids[1],'confirmed',null]]){
  local.prepare("INSERT INTO notes(id,role,status,scope,group_id,project_id,title,content,sources,version,owner_related,confirmed_at,created_at,updated_at,expires_at) VALUES(?,?,?,'local-profile','','','自我理解',?,?,1,1,1,1,1,?)").run(id,role,status,'local-'+id,JSON.stringify([{id:'local:'+id}]),expires)
 }
 let afterSubmit,footer='';
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  assert.ok(url.startsWith('https://fixture.invalid/'));
  if(init.body){
   const msgs=JSON.parse(init.body).messages;
   captures.push(['api',msgs.filter(m=>m.role==='system').map(m=>m.content).join('\n'),msgs.at(-1).content]);
  }
  if(init.body&&afterSubmit)await afterSubmit();
  return new Response(JSON.stringify({choices:[{message:{content:'reply'+footer}}]}))
 });
 const provide=agents.provider.bind(agents);
 agents.provider=(p,b,config)=>{
  const client=provide(p,b,config);
  if(b.adapterId==='local.api')return client;
  client._ensureReady=async(ls)=>{client._appliedLoungeSystem=ls||'';client.child||={};client.ready=true};
  client._checkAccount=client._checkIncludedUsage=async()=>{};
  client._waitPersistentReady=async()=>true;
  client.probeExternalChat=async()=>({ok:true,toolsDisabled:true});
  client.capabilities={sessionAccessControl:1,sessionPolicy:1,casualToolsDisabled:1,sessionPersistence:1,sessionCompaction:1};
  client._setAccess=async id=>client.sessionPolicies.set(id,{sandbox:'read-only',approval:'never',workspaceRoot:client.cwd});
  client._request=async(method,v)=>{
   if(method==='config/read')return {config:{features:Object.fromEntries(qqArgs.filter(x=>x.startsWith('features.')).map(k=>[k.split('.')[1].split('=')[0],false])),web_search:'disabled'}};
   if(method==='thread/start'||method==='thread/resume'){
    if(v.developerInstructions!=null)client._lastDev=v.developerInstructions;
    return {modelProvider:'openai',thread:{id:v.threadId||'T-'+randomUUID(),ephemeral:v.ephemeral===true,cwd:v.cwd||client.cwd,status:{type:'idle'}},cwd:v.cwd||client.cwd,approvalPolicy:'untrusted',sandbox:{type:'readOnly',networkAccess:false},model:'fixture'};
   }
   if(method==='thread/read')return {thread:{id:v.threadId,ephemeral:false,cwd:client.cwd,status:{type:'idle'}}};
   if(method==='thread/name/set')return {};
   if(method==='turn/start'){
    captures.push(['codex',client._lastDev||'',v.input[0].text]);
    client._receive({method:'turn/completed',params:{threadId:v.threadId,turn:{id:'R',status:'completed',items:[{type:'agentMessage',id:'A',phase:'final_answer',text:'reply'+footer}]}}});
    return {turn:{id:'R'}}
   }
   if(method==='session/resume')return {sessionId:v.sessionId};
   if(method==='session/working-directory/get')return {cwd:client.cwd};
   if(method==='session/prompt'){captures.push(['dsh',client._appliedLoungeSystem||'',v.contentBlocks[0].text]);return {}}
   if(method==='session/wait'){client.active.finishReason='completed';client.active.text='reply'+footer;return {}}
   throw Error('Unexpected method '+method)
  };
  return client
 };
 await run('toggle');
 for(const [i,id] of ids.entries()){
  const b={id:randomUUID(),model:'fixture',adapterId:adapters[i],url:'https://fixture.invalid'};
  agents.save({id,enabled:true,name:'Name'+i,bio:'Soul-'+i,revision:1,bindings:[b],selected:b.id});
  if(i===2)await agents.invoke(id,{operation:'probe',apiKey:'fixture'});
  else agents.checks.set(id,{ok:true,capabilities:['text']});
  await run('account',{id,qq:String(600001+i),port:3001+i,token:'fake'});await run('connect',{id});
  for(const origin of ['补充记忆','原生资料纳入']){
   db.prepare("INSERT INTO library_archive(id,kind,profile,scope,source,version,changed,original) VALUES(?,'memory',?,'local-profile','fixture',1,1,?)").run(origin+i,id,JSON.stringify({origin,title:'笔记',content:(origin==='补充记忆'?'granted-':'never-')+i}))
  }
 }
 await run('refresh');
 for(const id of groups){
  await run('addGroup',{id});await run('listItem',{id,key:'groupsAllow',value:true});
  await run('policy',{id,key:'cooldown',value:0});
  for(const agent of ids)await run('policy',{id,key:'speakers',value:true,agent})
 }
 // Public group privacy allows system-layer episode extraction for native groups.
 await run('policy',{id:groups[0],key:'privacy',value:'public'});
 const preview=(agent,id=groups[0])=>run('memoryPreview',{id,agent});
 const grant=(agent,view,keys=view.items.map(r=>r.key),id=groups[0])=>run('memoryGrant',{id,agent,stamp:view.stamp,keys,confirm:true});
 const first=await preview(ids[0]);assert.deepEqual(first.items.map(x=>x.content),['local-own','granted-0']);
 await assert.rejects(grant(ids[1],first));
 await assert.rejects(grant(ids[0],first,undefined,groups[1]));
 for(const agent of ids)await grant(agent,await preview(agent));
 assert.doesNotMatch(JSON.stringify(host.read('connector.qq','matrix')),/local-own|granted-|Soul-/);
 let seq=0;
 async function ask(i,groupId=groups[0],body='text-'+groupId){
  const before=sent.length;
  bots[i].onMessage({groupId,channel:'group',userId:'555555',timestamp:Date.now(),id:String(++seq),mentions:[String(600001+i)],text:body});
  for(let tries=0;tries<50&&sent.length===before;tries++)await pause(4);
  assert.equal(sent.length,before+1,'missing mock send for adapter '+i);
  return captures.at(-1)
 }
 for(const i of [0,1,2]){
  const [provider,text,bubble]=await ask(i);
  assert.equal(provider,['codex','dsh','api'][i]);
  assert.doesNotMatch(bubble,/本人 Soul 身份资料|近期群聊|aichatroom-soul|\{"u":/,'QQ group bubble must stay pure natural text');
  assert.ok(text.includes('Soul-'+i)&&text.includes('granted-'+i));
  assert.equal(text.includes('local-own'),i===0);
  assert.doesNotMatch(text,/never-|local-candidate|local-forgot|local-stale|local-stray/);
  for(const j of [0,1,2])if(i!==j)assert.ok(!text.includes('Soul-'+j)&&!text.includes('granted-'+j));
  const [,second]=await ask(i,groups[1]);
  assert.ok(second.includes('Soul-'+i));assert.doesNotMatch(second,/granted-|local-own|text-700001/)
 }
 footer='\n```aichatroom-soul\n{"actions":[{"kind":"experience","topics":["打印"],"focus":"问题排查"}]}\n```';
 for(const i of [0,1,2]){
  const before=captures.length;
  await ask(i,groups[0],'打印');
  assert.equal(captures.length,before+1);
  assert.equal(sent.at(-1).text,'reply');
  assert.equal((await preview(ids[i])).episodes.items.length,1);
  assert.match((await ask(i))[1],/我参与了关于打印/);
  assert.doesNotMatch((await ask(i,groups[1]))[1],/我参与了关于打印/);
 }
 const send=bots[0].send;
 bots[0].send=()=>{throw Error('offline fixture')};
 bots[0].onMessage({groupId:groups[1],channel:'group',userId:'555555',timestamp:Date.now(),id:String(++seq),mentions:['600001'],text:'打印'});
 await pause(35);
 assert.equal((await preview(ids[0],groups[1])).episodes.items.length,0);
 bots[0].send=send;
 footer='';
 assert.doesNotMatch(JSON.stringify(await run('history')),/aichatroom-soul|问题排查/);
 const saved=db.prepare("SELECT source FROM chat_episodes WHERE channel='qq' AND profile=?").get(ids[0]);
 await run('erase',{id:saved.source,confirm:true});
 assert.doesNotMatch((await ask(0))[1],/我参与了关于打印/);
 const old=await preview(ids[0]);
 local.prepare("UPDATE notes SET status='withdrawn' WHERE id='own'").run();
 archive({operation:'edit',profile:ids[0],id:'补充记忆0',title:'改版',revision:1,value:'edited-note',confirm:true});
 await assert.rejects(grant(ids[0],old));
 assert.doesNotMatch((await ask(0))[1],/local-own|edited-note|granted-0/);
 const fresh=await preview(ids[0]);assert.equal(fresh.invalid,2);await grant(ids[0],fresh);
 assert.match((await ask(0))[1],/edited-note/);
 await grant(ids[0],await preview(ids[0]),[]);
 assert.doesNotMatch((await ask(0))[1],/edited-note/);
 // The API has already received the authorized prompt. Withdraw while the
 // response is still in flight: it must not get sent to the group.
 const before=sent.length,previous=captures.length;
 footer='\n```aichatroom-soul\n{"actions":[{"kind":"observation","topics":["设备"],"focus":"进度更新"}]}\n```';
 afterSubmit=()=>db.prepare("UPDATE library_archive SET expires=1 WHERE id=?").run('补充记忆2');
 bots[2].onMessage({groupId:groups[0],channel:'group',userId:'555555',timestamp:Date.now(),id:String(++seq),mentions:['600003'],text:'设备'});
 await pause(30);afterSubmit=null;footer='';
 assert.equal((await preview(ids[2])).episodes.items.length,1);
 assert.equal(captures.length,previous+1);assert.match(captures.at(-1)[1],/granted-2/);
 assert.equal(sent.length,before);assert.doesNotMatch((await ask(2))[1],/granted-2/);
 // Patrol follows the same context builder, without a mention.
 await run('policy',{id:groups[0],key:'interval',value:5});
 footer='\n```aichatroom-soul\n{"actions":[{"kind":"observation","topics":["游戏"],"focus":"下一步安排"}]}\n```';
 const now=Date.now();plugin.tick(now);
 bots[1].onMessage({groupId:groups[0],channel:'group',userId:'555555',timestamp:now,id:String(++seq),mentions:[],text:'patrol-check 游戏'});
 const start=captures.length;plugin.tick(now+300000);await pause(35);
 assert.equal(captures.length-start,3);
 for(const [adapter,sys,bubble] of captures.slice(start)){
  assert.match(bubble,/patrol-check/);assert.match(bubble,/SILENT/);
  assert.equal(sys.includes('granted-1'),adapter==='dsh')
 }
 footer='';
 for(const agent of ids)assert.ok((await preview(agent)).episodes.items.some(n=>n.kind==='observation'&&n.body.includes('游戏')));
 await run('listItem',{key:'usersDeny',id:'555555',value:true});
 for(const agent of ids)assert.equal((await preview(agent)).episodes.items.length,0);
 await run('listItem',{key:'usersDeny',id:'555555',value:false});
 const dsh=ids[1];
 await run('account',{id:dsh,qq:'660002',port:3002});
 assert.equal((await preview(dsh)).episodes.items.length,0);
 assert.ok(!(await preview(dsh)).items.some(n=>n.selected));
})

