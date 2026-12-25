import test from 'node:test';
import assert from 'node:assert/strict';
import {Host} from '../src/extension-host.mjs';
import {AgentAdapters,AgentRegistry} from '../src/agent-registry.mjs';
import {createLocalExchange} from '../src/local-exchange.mjs';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const fixture=t=>{
 const root=mkdtempSync(path.join(tmpdir(),'agents-')),host=new Host();
 t.after(()=>host.db.close());
 let calls=0;
 const adapters=new AgentAdapters().register({id:'fixture.agent',host:1,protocol:'mcp',label:'fixture',capabilities:['probe','chat','tool'],
  create:({profileId,binding})=>({profileId,binding,probe:()=>({ok:true,capabilities:['chat']})}),
  invoke:async(client,{payload,signal})=>{calls++;if(payload)await payload(signal);return client.profileId}});
 const registry=()=>new AgentRegistry({host,adapters,root});
 const r=registry();
 const add=async()=>{
  const p=await r.manage({operation:'create',adapterId:'fixture.agent',model:'same'});
  return r.manage({...p,operation:'enable'});
 };
 return {root,host,registry,r,add,calls:()=>calls};
};
test('profile cardinality, verified operations, source dedup and isolated queues',async t=>{
 const {r,add,calls}=fixture(t);
 assert.equal(r.ids().length,0);
 const a=await add(),b=await add();await add();
 assert.equal(r.ids().length,3);
 assert.equal(a.label,'same');
 for(const p of [a,b])assert.deepEqual((await r.invoke(p.id)).capabilities,['probe','chat']);
 assert.equal(calls(),0);
 const req={source:'one',capability:'chat',operation:'invoke'};
 await assert.rejects(r.invoke(a.id,{...req,capability:'tool'}));
 let started;
 const ready=new Promise(resolve=>started=resolve);
 const pending=r.invoke(a.id,{...req,payload:signal=>new Promise(resolve=>{signal.onabort=resolve;started()})});
 await ready;
 const queued=r.invoke(a.id,{...req,source:'two'});
 await assert.rejects(r.invoke(a.id,req));
 assert.equal(await r.invoke(b.id,req),b.id);
 await r.manage({...a,operation:'disable'});
 await assert.rejects(pending);await assert.rejects(queued);
 assert.equal(calls(),2);
});
test('private notes persist through selection, unbind and registry reopening',async t=>{
 const {r,registry,add}=fixture(t);
 const a=await add(),b=await add();
 await r.manage({...a,operation:'memory',content:'local',confirm:true});
 const c=await r.manage({...a,operation:'bind',adapterId:'fixture.agent',model:'other'});
 const d=await r.manage({...c,operation:'select',bindingId:c.bindings[1].id});
 await r.manage({...d,operation:'unbind',bindingId:d.selected});
 await assert.rejects(r.manage({...a,operation:'enable'}));
 const restored=registry();
 const [n]=await restored.manage({...a,operation:'notes'});
 assert.equal(n.content,'local');
 assert.deepEqual(await restored.manage({...b,operation:'notes'}),[]);
 const linked={operation:'memory',content:'child',category:'工程经验',parent:{id:n.id,version:1},confirm:true};
 await assert.rejects(restored.manage({...linked,id:b.id}));
 await assert.rejects(restored.manage({...linked,id:a.id,parent:{id:n.id,version:2}}));
 await restored.manage({...linked,id:a.id});
 assert.equal((await restored.manage({id:a.id,operation:'notes'})).find(x=>x.content==='child').parent.id,n.id);
 const w={operation:'withdraw',noteId:n.id,version:1,confirm:true};
 await assert.rejects(restored.manage({...w,id:b.id}));
 await assert.rejects(restored.manage({...w,id:'../bad'}));
 await restored.manage({...w,id:a.id});
 assert.equal((await restored.manage({id:a.id,operation:'notes'}))[0].parent,null);
 await assert.rejects(restored.manage({...linked,id:a.id}));
 await assert.rejects(restored.manage({...w,id:a.id}));
});
test('directed inbox does not grant private access or change direction',async t=>{
 const {r,host,add}=fixture(t);
 const [a,b,c]=await Promise.all([add(),add(),add()]);
 const open=()=>createLocalExchange({host,scope:()=>'owner',project:()=>'local',participants:()=>r.ids().filter(id=>r.active(id))}).inbox;
 const inbox=open(),pair={sender:c.id,recipient:a.id};
 const {id}=inbox({...pair,operation:'preview',summary:'test',kind:'task-handoff'});
 assert.throws(()=>inbox({...pair,recipient:b.id,operation:'confirm',id,confirm:true}));
 inbox({...pair,operation:'confirm',id,confirm:true});
 const next=open();
 next({...pair,id,operation:'decide',status:'candidate'});
 assert.equal(next({...pair,operation:'list'})[0].status,'candidate');
 assert.deepEqual(next({...pair,recipient:b.id,operation:'list'}),[]);
 next({...pair,operation:'revoke',id});
 assert.deepEqual(next({...pair,operation:'list'}),[]);
});
test('activity rechecks verified capability, scope, presence and cancellation',async t=>{
 const {host,r}=fixture(t);
 let present=true;
 r.adapters.register({id:'fixture.live',protocol:'ws',label:'live',host:1,capabilities:['probe','activity'],
  create:()=>({probe:()=>({ok:true,capabilities:['activity']})}),
  present:({scope})=>present&&scope==='local'});
 const created=await r.manage({operation:'create',adapterId:'fixture.live'});
 const p=await r.manage({...created,operation:'enable'});
 const id='local.demo';
 host.install({type:'Activity',id,entry:'managed',version:'1.0.0',host:1,dependencies:[],permissions:[],capabilities:[],slots:[]});
 await host.enable(id);
 const start=scope=>host.session(id,[p.id],'free',scope,2);
 assert.throws(()=>start('local'));
 await r.invoke(p.id);
 assert.throws(()=>start('other'));start('local');
 const turn=key=>host.turn(id,{key,scope:'local'});
 assert.deepEqual(turn('first'),[p.id]);present=false;
 assert.deepEqual(turn('second'),[]);present=true;
 assert.deepEqual(turn('second'),[]);
 await r.manage({...p,operation:'disable'});
 assert.deepEqual(turn('third'),[]);
 await host.stop(id);
});
