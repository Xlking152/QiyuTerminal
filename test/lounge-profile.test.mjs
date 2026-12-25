import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createAgents} from '../src/desktop/agent-catalog.mjs';
import {archiveStore} from '../src/desktop/archive-store.mjs';
import {createLounge} from '../src/lounge.mjs';
import {noteTables} from '../src/role-library-schema.mjs';
import assert from 'node:assert/strict';

test('Lounge submits scoped Soul and supplements to Codex, DSH and API',async t=>{
 const root=fs.mkdtempSync(path.resolve('tools/.lounge-check-')),db=new DatabaseSync(path.join(root,'fixture.sqlite'));
 db.exec('CREATE TABLE state(id TEXT,k TEXT,v TEXT,PRIMARY KEY(id,k))');
 const host={db,read:(id,k)=>JSON.parse(db.prepare('SELECT v FROM state WHERE id=? AND k=?').get(id,k)?.v||'null'),save:(id,k,v)=>db.prepare('INSERT OR REPLACE INTO state VALUES(?,?,?)').run(id,k,JSON.stringify(v))};
 archiveStore(db);
 const agents=createAgents(host,{config:()=>({workspace:root})},root);
 const lounge=createLounge(host,agents,root),ids=[randomUUID(),randomUUID(),randomUUID()],types=['builtin.codex-desktop','builtin.dsh','local.api'],files=[],captures=[];
 t.after(()=>{
  agents.close();db.close();fs.unlinkSync(path.join(root,'fixture.sqlite'));
  for(const file of files){fs.unlinkSync(file);fs.rmdirSync(path.dirname(file))}
  fs.rmdirSync(path.join(root,'.local','profiles'));fs.rmdirSync(path.join(root,'.local'));fs.rmdirSync(root)
 });
 let footer='';
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  assert.ok(url.startsWith('https://fixture.invalid/'));
  if(init.body){
   const msgs=JSON.parse(init.body).messages;
   const sys=msgs.filter(m=>m.role==='system').map(m=>m.content).join('\n');
   const usr=msgs.at(-1).content;
   captures.push([2,sys,null,usr]);
  }
  return new Response(JSON.stringify({choices:[{message:{content:'模拟答复C'+footer}}]}))
 });
 const provide=agents.provider.bind(agents);
 agents.provider=(p,b,config)=>{
  const client=provide(p,b,config),i=ids.indexOf(p.id);
  if(i===2)return client;
  client.spawnProcess=()=>{throw Error('offline only')};
  client._ensureReady=async(ls)=>{client._appliedLoungeSystem=ls||'';client.child||={};client.ready=true};
  client._checkAccount=client._checkIncludedUsage=async()=>{};
  client._waitPersistentReady=async()=>true;
  client.capabilities={sessionAccessControl:1,sessionPolicy:1,casualToolsDisabled:1};
  client._setAccess=async id=>client.sessionPolicies.set(id,{sandbox:'read-only',approval:'never',workspaceRoot:client.cwd});
  client._request=async(method,v)=>{
   if(['thread/read','thread/start','thread/resume'].includes(method)){
    if(method!=='thread/read'&&v.developerInstructions!=null)client._lastDev=v.developerInstructions;
    return {modelProvider:'openai',thread:{id:v.threadId||randomUUID(),cwd:client.cwd,ephemeral:false,status:{type:'idle'}},cwd:client.cwd,approvalPolicy:v.approvalPolicy||(client.qqMode?'untrusted':'never'),sandbox:{type:'readOnly',networkAccess:false},model:'fixture'}
   }
   if(method==='thread/name/set'||method==='session/resume')return {};
   if(method==='turn/start'){
    captures.push([i,client._lastDev||'',v.threadId,v.input[0].text]);
    client._receive({method:'turn/completed',params:{threadId:v.threadId,turn:{id:'R',status:'completed',items:[{type:'agentMessage',id:'A',phase:'final_answer',text:'模拟答复A'+footer}]}}});
    return {turn:{id:'R'}}
   }
   if(method==='session/working-directory/get')return {cwd:client.cwd};
   if(method==='session/prompt'){captures.push([i,client._appliedLoungeSystem||'',v.sessionId,v.contentBlocks[0].text]);return {}}
   if(method==='session/wait'){client.active.finishReason='completed';client.active.text='模拟答复B'+footer;return {}}
   throw Error('Unexpected method '+method)
  };
  return client
 };
 for(const [i,id] of ids.entries()){
  const b={id:randomUUID(),model:'fixture',adapterId:types[i],url:'https://fixture.invalid'};
  agents.save({id,enabled:true,name:'LABEL_'+i,bio:'BIO_'+i,revision:1,bindings:[b],selected:b.id});
  if(i===2)await agents.invoke(id,{operation:'probe',apiKey:'fixture'});
  else agents.checks.set(id,{ok:true,capabilities:['text']});
  const folder=path.join(root,'.local','profiles',id);fs.mkdirSync(folder,{recursive:true});
  const file=path.join(folder,'notes.sqlite');files.push(file);
  const notes=new DatabaseSync(file);notes.exec(noteTables);
  notes.prepare("INSERT INTO notes(id,role,status,scope,group_id,project_id,title,content,sources,version,owner_related,confirmed_at,created_at,updated_at) VALUES('note',?,'confirmed','local-profile','','','自我理解',?,?,1,1,1,1,1)").run(id,'LOCAL_'+i,JSON.stringify([{id:'local:test'}]));notes.close();
  const add=db.prepare("INSERT INTO library_archive(id,kind,profile,scope,source,version,changed,original) VALUES(?,'memory',?,?,'fixture',1,1,?)");
  for(const scope of ['local-profile','group:123456','unknown'])add.run(scope+i,id,scope,JSON.stringify({origin:'补充记忆',title:'笔记',content:scope==='local-profile'?'IMPORT_'+i:'QQ_ONLY'}));
 }
 const create=members=>lounge({operation:'create',members,title:'模拟',confirm:true,revision:1,revisions:Object.fromEntries(ids.map(x=>[x,1]))});
 const preview=(id,target)=>lounge({operation:'memoryPreview',id,target});
 const grant=(id,target,stamp,keys,automatic=false)=>lounge({operation:'memoryGrant',id,target,confirm:true,stamp,keys,automatic});
 async function send(id,expected,chatMode='chat'){
  captures.length=0;
  const results=await lounge({operation:'send',id,text:'本轮_'+id,revision:1,chatMode,roundLimit:1});
  assert.ok(results.every(x=>x.status==='sent'),JSON.stringify(results));
  assert.equal(captures.length,expected.length);
  for(const [i,sys,,userBubble] of captures){
   assert.ok(sys.includes('BIO_'+i),'system layer must carry BIO_'+i);
   assert.ok(userBubble.includes('本轮_'+id),'user bubble must carry message text');
   assert.doesNotMatch(userBubble,/Soul：|本会话可用的补充记忆|aichatroom-soul|休息大厅 ·/,'user bubble must remain pure');
   assert.doesNotMatch(sys,/QQ_ONLY/);
   for(const j of ids.keys()){
    assert.equal(sys.includes('BIO_'+j),i===j);
    for(const k of ['IMPORT','LOCAL'])assert.equal(sys.includes(k+'_'+j),i===j&&expected.find(x=>x[0]===i).includes(k));
   }
   for(const other of db.prepare('SELECT id FROM rooms WHERE id<>?').all(id))assert.ok(!userBubble.includes('本轮_'+other.id));
  }
  return captures.find(x=>x[0]===0)?.[2]
 }
 const rooms=[];
 for(const i of ids.keys()){
  const id=await create([ids[i]]);rooms.push(id);
  const both=[[i,'LOCAL','IMPORT']];
  const first=await send(id,both);
  assert.equal(await send(id,both,'codex'),first);
 }
 const group=await create(ids),none=[[0],[1],[2]],selected=[[0,'LOCAL'],[1,'LOCAL'],[2,'LOCAL']];
 const original=await send(group,none);
 for(const target of ids){
  const {items,stamp}=await preview(group,target);
  assert.equal(items.length,2);
  await assert.rejects(grant(group,target,stamp,[],true));
  const keys=[items.find(n=>n.source==='local').key];
  await grant(group,target,stamp,keys);
  await assert.rejects(grant(group,target,stamp,[]));
 }
 assert.equal(await send(group,selected),original);
 captures.length=0;
 await lounge({operation:'send',id:group,text:'自由接话',revision:1,roundLimit:2});
 assert.ok(captures.length>3);
 for(const [i,text] of captures){
  assert.ok(text.includes('BIO_'+i)&&text.includes('LOCAL_'+i));
  assert.doesNotMatch(text,/IMPORT_|QQ_ONLY/);
  for(const j of ids.keys())if(j!==i)assert.ok(!text.includes('LOCAL_'+j))
 }
 const other=await create(ids);
 await send(other,none);
 const target=ids[0],priv=rooms[0],g=await preview(group,target);
 await assert.rejects(grant(other,target,g.stamp,[]));
 await grant(group,target,g.stamp,[]);
 assert.notEqual(await send(group,[[0],[1,'LOCAL'],[2,'LOCAL']]),original);
 const before=await send(priv,[[0,'IMPORT','LOCAL']]);
 await grant(priv,target,(await preview(priv,target)).stamp,[]);
 assert.notEqual(await send(priv,[[0]]),before);
 await grant(priv,target,(await preview(priv,target)).stamp,[],true);
 await send(priv,[[0,'IMPORT','LOCAL']]);
 const store=new DatabaseSync(files[1]);store.exec('UPDATE notes SET version=2');store.close();
 await send(group,[[0],[1],[2,'LOCAL']]);
 const action=(kind,topics,focus)=>({kind,topics,focus});
 const block=actions=>'\n```aichatroom-soul\n'+JSON.stringify({actions})+'\n```';
 const talk=async(id,text,target)=>{
  captures.length=0;
  const results=await lounge({operation:'send',id,text,target,revision:1,roundLimit:1});
  assert.ok(results.every(x=>x.status==='sent'));
  assert.equal(captures.length,target?1:ids.length)
 };
 footer=block([{...action('experience',['测试'],'结果复盘'),result:'测试通过'},action('observation',['游戏'],'下一步安排')]);
 for(const id of rooms)await talk(id,'游戏测试通过，讨论下一步',ids[rooms.indexOf(id)]);
 await talk(group,'游戏测试通过，讨论下一步',target);
 const persisted=new DatabaseSync(path.join(root,'fixture.sqlite'),{readOnly:true});
 // Persistent native private chats (Codex & DSH) no longer inject extraction rules: only API private + group Codex save episodes (4 rows).
 assert.equal(persisted.prepare('SELECT count(*) n FROM chat_episodes').get().n,4);
 persisted.close();
 assert.doesNotMatch(JSON.stringify(db.prepare('SELECT body FROM messages').all()),/aichatroom-soul|下一步安排/);
 footer='';
 await talk(group,'继续');
 for(const [i,prompt] of captures)assert.equal(prompt.includes('我参与了关于测试'),i===0);
 await talk(other,'继续');
 for(const [,prompt] of captures)assert.doesNotMatch(prompt,/我参与了关于测试/);
 // Only stateless API private room (rooms[2]) automatically extracted private episodes.
 await talk(rooms[2],'继续',ids[2]);
 assert.match(captures[0][1],/我参与了关于测试.*当时发言提到「测试通过」/);
 assert.match(captures[0][1],/我注意到本轮关于游戏/);
 // Verify persistent native private chats (Codex & DSH) stayed pure without extraction rules.
 assert.equal((await preview(rooms[0],ids[0])).episodes.items.length,0);
 assert.equal((await preview(rooms[1],ids[1])).episodes.items.length,0);
 const view=await preview(group,target);
 const journal={episodeStamp:view.episodes.stamp,remove:[view.episodes.items[0].id],enabled:true};
 const patch={operation:'memoryGrant',id:group,target,stamp:view.stamp,keys:[],journal,confirm:true};
 await lounge(patch);
 await assert.rejects(lounge(patch));
 assert.equal((await preview(group,target)).episodes.items.length,1);
 const saved=await preview(group,target);
 await lounge({...patch,stamp:saved.stamp,journal:{episodeStamp:saved.episodes.stamp,remove:[],enabled:false}});
 await talk(group,'测试',target);
 assert.doesNotMatch(captures[0][1],/aichatroom-soul|我参与了关于测试/);
 footer=block([action('core',['游戏'],'结果复盘'),{kind:'observation',content:'sensitive'}]);
 await talk(other,'游戏测试',target);
 footer=block([action('experience',['游戏'],'问题排查')]);
 await talk(other,'游戏密码和稳定偏好',target);
 await talk(other,'测试',target);
 footer='\n```aichatroom-soul\n{"actions":[';
 await talk(other,'游戏测试',target);
 assert.equal((await preview(other,target)).episodes.items.length,0);
 db.prepare('UPDATE chat_episodes SET expires=1 WHERE room=?').run(priv);
 footer='';
 await talk(priv,'继续',target);
 assert.doesNotMatch(captures[0][1],/我参与了关于测试/);
 // Verify local.api receives [SILENT] instruction in group free chat and stops cleanly when silent.
 let apiSilent=false;
 const origFetch=globalThis.fetch;
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  if(init.body){
   const msgs=JSON.parse(init.body).messages;
   captures.push([2,msgs.filter(m=>m.role==='system').map(m=>m.content).join('\n'),null,msgs.at(-1).content]);
  }
  return new Response(JSON.stringify({choices:[{message:{content:apiSilent?'[SILENT]':'模拟答复C'+footer}}]}))
 });
 captures.length=0;apiSilent=true;
 const silentResults=await lounge({operation:'send',id:group,text:'自由接话测试沉默',revision:1,roundLimit:4});
 const apiSys=captures.find(([i])=>i===2)?.[1]||'';
 assert.match(apiSys,/\[SILENT\]/);
 assert.ok(silentResults.some(x=>x.id===ids[2]&&x.status==='silent'));
 // Verify lounge returns sanitized failure reason instead of swallowing errors.
 t.mock.method(globalThis,'fetch',async()=>{throw Error('模型限流 Bearer sk-secret-xyz')});
 const failResults=await lounge({operation:'send',id:rooms[2],text:'触发失败',revision:1,roundLimit:1});
 assert.equal(failResults[0].status,'failed');
 assert.match(failResults[0].reason,/无法连接模型 API|模型/);
 assert.doesNotMatch(failResults[0].reason,/sk-secret-xyz/);
 t.mock.method(globalThis,'fetch',origFetch);
 assert.doesNotMatch(JSON.stringify(db.prepare('SELECT body FROM messages').all()),/BIO_|LOCAL_|IMPORT_/);
});
