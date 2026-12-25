import test from 'node:test';
import {mkdtempSync,unlinkSync,rmdirSync} from 'node:fs';
import assert from 'node:assert/strict';
import {WebSocketServer} from 'ws';
import {once} from 'node:events';
import {setTimeout as pause} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {archiveStore} from '../src/desktop/archive-store.mjs';
import {pluginCenter,closed} from '../src/desktop/plugin-center.mjs';

test('matrix: local v11 handshake, owner-only private chat, gate, dedup, patrol, mute, error logging and cleanup',async t=>{
 const dir=mkdtempSync('tools/.matrix-'),file=dir+'/fixture.sqlite';
 const db=new DatabaseSync(file);
 db.exec('CREATE TABLE state(id TEXT,k TEXT,v TEXT,PRIMARY KEY(id,k))');
 archiveStore(db);
 const host={db,read:(id,k)=>JSON.parse(db.prepare('SELECT v FROM state WHERE id=? AND k=?').get(id,k)?.v||'null'),save:(id,k,v)=>db.prepare('INSERT OR REPLACE INTO state VALUES(?,?,?)').run(id,k,JSON.stringify(v))};
 const profiles={a:{name:'Alpha',bio:'private-soul-a'},b:{name:'Beta',bio:'private-soul-b'}};
 const snapshot=structuredClone(profiles), prompts=[];
 let adapter='local.api';
 const agents={root:dir,read:id=>profiles[id],ids:()=>['a','b'],checks:new Map(['a','b'].map(id=>[id,{capabilities:['text']}])),current:id=>({id,adapterId:adapter}),profile:id=>id,invoke:async (id,req)=>{prompts.push(req);calls.push(id);return {text:'answer'}}};
 const calls=[],sends=[],clients=[],servers=[],id='234567',other='345678',owner='123456';
 const p=pluginCenter(host,agents),run=(operation,v)=>p.manage({operation,...v});
 t.after(()=>{p.stop();for(const s of servers){for(const c of s.clients)c.terminate();s.close()}db.close();unlinkSync(file);rmdirSync(dir)});
 await run('toggle');await run('owner',{value:owner,confirm:true});
 for(const [i,role] of agents.ids().entries()){
  const qq=555551+i,s=new WebSocketServer({host:'127.0.0.1',port:0});servers.push(s);await once(s,'listening');
  s.on('connection',c=>{
   clients.push(c);c.on('message',raw=>{
    const {echo,action,params}=JSON.parse(raw);
    const data=({get_login_info:{user_id:qq},get_status:{online:true},get_group_list:[{group_id:+id,group_name:'test',member_count:4},{group_id:+other,group_name:'second',member_count:2}],send_group_msg:{message_id:123},send_private_msg:{message_id:124},set_group_leave:null})[action];
    if(action.startsWith('send')||action.startsWith('set_'))sends.push(action);
    c.send(JSON.stringify({echo,data,status:'ok',retcode:0}))
   })
  });
  await run('account',{id:role,qq:String(qq),port:s.address().port,token:'temporary'});
  await run('connect',{id:role})
 }
 assert(!JSON.stringify(host.read('connector.qq','matrix')).includes('temporary'));
 await run('refresh');await run('addGroup',{id});
 const set=(key,value,agent)=>run('policy',{id,key,value,agent});
 for(const agent of agents.ids())await set('speakers',true,agent);
 const list=(key,id,value=true)=>run('listItem',{key,id,value});
 let seq=0;
 async function message(user=999999,body='test',at=true,type='group',group=id){
  const packet={post_type:'message',message_type:type,sub_type:type==='group'?'normal':'friend',message_id:++seq,group_id:+group,user_id:+user,time:Math.floor(Date.now()/1000),message:[...(at?[{type:'at',data:{qq:555551}}]:[]),{type:'text',data:{text:body}}]};
  clients.forEach((c,i)=>c.send(JSON.stringify({...packet,self_id:555551+i})));await pause(45)
 }
 await message();await list('groupsAllow',id);
 await message(999999,'stranger-private',false,'private');
 assert.equal((await run('history')).length,0);
 assert.equal(calls.length,0);
 await list('usersDeny','999999');await message();await list('usersDeny','999999',false);
 const gate={gate:true,start:'23:00',end:'08:00'};
 for(const h of [0,7,8,12,23])assert.equal(closed(gate,new Date(2026,1,1,h)),h<8||h===23);
 await set('gate',true);await set('end','23:00');await message();assert.equal(calls.length,0);
 await message(owner);await message(owner);assert.equal(calls.length,2);
 await message(owner,'/静音',false);await message(owner);assert.equal(calls.length,2);
 await message(owner,'/恢复',false);await set('gate',false);await set('cooldown',0);await set('mirror',true);
 await message(555552);assert.equal(calls.length,2);
 await message();assert.equal(sends.length,3);assert.equal((await run('mirror')).length,2);
 await set('interval',5);const now=Date.now()-1000;p.tick(now);await message(999999,'chat',false);p.tick(now+300000);await pause(50);assert.equal(calls.length,5);
 p.tick(now+600000);assert.equal(calls.length,5);
 await run('mute',{value:true});await message(owner);assert.equal(calls.length,5);
 await run('mute',{value:false});await set('mention',false);await message();assert.equal(calls.length,5);
 await set('mention',true);await set('skip',false);const clock=now+900000;
 p.tick(clock);await message();p.tick(clock+300000);await pause(50);
 assert.equal(calls.length,6);
 await set('interval',0);await set('interval',5);const before=Date.now()-1000;
 p.tick(before);await message();p.tick(before+300000);await pause(50);
 assert.equal(calls.length,8);assert.equal(calls.at(-1),'b');
 p.tick(before+600000);assert.equal(calls.length,8);
 await list('groupsDeny',id);await message(owner);assert.equal(calls.length,8);await list('groupsDeny',id,false);
 await run('addGroup',{id:other});await list('groupsAllow',other);
 await run('policy',{id:other,key:'speakers',agent:'a',value:true});
 await message(owner,'group-one-secret');
 await message(owner,'group-two-secret',true,'group',other);
 assert.equal(prompts.at(-1).roomId,'qq-'+other);
 assert.match(prompts.at(-1).payload.system,/Alpha.*群聊/s);
 assert.match(prompts.at(-1).payload.system,/private-soul-a/);
 assert.doesNotMatch(prompts.at(-1).payload.system,/group-one-secret|private-soul-b|Beta/);
 assert.doesNotMatch(prompts.at(-1).payload.text,/Alpha|private-soul-a|\{"u":/);
 await message(owner,'back to group one');
 assert.match(prompts.at(-1).payload.text,/group-one-secret/);
 assert.doesNotMatch(prompts.at(-1).payload.text,/group-two-secret/);
 const n=calls.length;
 adapter='builtin.codex-desktop';
 assert.equal((await run('state')).accounts[0].warning,'');
 assert.deepEqual((await run('state')).toolLock,{mode:'manual',ownerOnly:true});
 await set('speakers',true,'a');
 const sent=sends.length;
 await message(owner,'hello');await message(owner,'hello',true,'group',other);
 assert.equal(calls.length,n+2);assert.equal(sends.length,sent+2);
 assert.notEqual(prompts.at(-1).payload.sandbox.cwd,prompts.at(-2).payload.sandbox.cwd);
 // Owner private chat bypasses group gates, stays isolated from group context/mirror, and still uses Codex sandbox lock.
 await set('gate',true);await set('start','00:00');await set('end','00:00');
 const beforePrivateCalls=calls.length,beforePrivateSends=sends.length,beforeMirror=(await run('mirror')).length;
 clients[0].send(JSON.stringify({self_id:555551,post_type:'message',message_type:'private',sub_type:'friend',message_id:++seq,user_id:+owner,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text:'owner-private-only'}}]}));
 await pause(60);
 assert.equal(calls.length,beforePrivateCalls+1);
 assert.equal(sends.length,beforePrivateSends+1);
 assert.equal(sends.at(-1),'send_private_msg');
 assert.equal(prompts.at(-1).roomId,'qq-private-a');
 assert.equal(prompts.at(-1).timeout,180000);
 assert.ok(prompts.at(-1).payload.sandbox?.cwd);
 assert.match(prompts.at(-1).payload.text,/owner-private-only/);
 assert.doesNotMatch(prompts.at(-1).payload.text,/group-one-secret|group-two-secret/);
 assert.equal((await run('mirror')).length,beforeMirror);
 const privLogs=(await run('state')).logs.map(x=>x.text);
 assert.ok(privLogs.some(t=>t.includes('私聊 · 收到主人消息')));
 assert.ok(privLogs.some(t=>t.includes('私聊 · 开始调用 Alpha（超时 180s）')));
 assert.ok(privLogs.some(t=>t.includes('私聊 · send_private_msg 已发送')));
 await set('gate',false);
 // Sanitized error reason should surface in logs instead of being swallowed.
 const origInvoke=agents.invoke;
 agents.invoke=async()=>{throw Error('上游超时 Bearer secret_token_123')};
 await message(owner,'trigger-error');
 agents.invoke=origInvoke;
 const logs=(await run('state')).logs;
 assert.ok(logs.some(x=>x.text.includes('上游超时')&&!x.text.includes('secret_token_123')));
 // Blocked private chat (e.g. unverified agent) must also leave an explicit log reason.
 const savedCheck=agents.checks.get('a');
 agents.checks.delete('a');
 clients[0].send(JSON.stringify({self_id:555551,post_type:'message',message_type:'private',sub_type:'friend',message_id:++seq,user_id:+owner,time:Math.floor(Date.now()/1000),message:[{type:'text',data:{text:'unverified-check'}}]}));
 await pause(50);
 agents.checks.set('a',savedCheck);
 assert.ok((await run('state')).logs.some(x=>x.text.includes('私聊 · 已拦截')&&x.text.includes('请先核验文本能力')));
 assert.deepEqual(profiles,snapshot);
 await run('toolLock',{mode:'deny',ownerOnly:true});
 assert.equal((await run('state')).toolLock.mode,'deny');
 rmdirSync(dir+'/.local/qq-sandbox');rmdirSync(dir+'/.local');
 adapter='local.api';await run('removeGroup',{id:other,confirm:true});
 const rows=await run('history');await run('erase',{id:rows[0].id,confirm:true});assert.equal((await run('history')).length,rows.length-1);
 await run('erase',{all:true,confirm:true});assert.equal((await run('history')).length,0);
 await run('removeGroup',{id,leave:true,confirm:true});assert.equal(sends.filter(x=>x==='set_group_leave').length,2);
 await run('deleteAccount',{id:'a',qq:'555551',confirm:true});
 const reopened=new DatabaseSync(file,{readOnly:true});
 const stored=JSON.parse(reopened.prepare("SELECT v FROM state WHERE id='connector.qq' AND k='matrix'").get().v);reopened.close();
 assert.equal(stored.accounts.length,1);assert.equal(stored.owner,owner);assert.equal(stored.groups.length,0);
 await run('addGroup',{id});await run('removeGroup',{id,confirm:true});assert.equal(sends.filter(x=>x==='set_group_leave').length,2);
})

