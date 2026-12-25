import test from 'node:test';
import assert from 'node:assert/strict';
import {Host} from '../src/extension-host.mjs';
import {managedTool,checkLocalPackage} from '../src/extension-contracts.mjs';
import {manifest as qq} from '../src/desktop/catalog.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const declaration={id:'local.basic',version:'1.0.0',type:'Activity',entry:'managed',host:1,
 dependencies:[],permissions:[],capabilities:[],slots:['activity']};
function host(t,bindings=[]){
 const h=new Host(':memory:',new Map(bindings.map(b=>[b.manifest.id,b])));
 t.after(()=>h.db.close());return h;
}
test('installation requires an exact declaration and managed entry',t=>{
 const h=host(t);
 for(const patch of [{id:'qiyu.connector.qq'},{version:'1.2.03'},{id:'local.'},{entry:'file:///tmp/local.js'},
  {dependencies:['./path']},{host:2},{slots:['slot','slot']},{permissions:['net']},{capabilities:['shell']}]){
  const m={...declaration,...patch};assert.throws(()=>checkLocalPackage(m,m.id));
 }
 assert.throws(()=>checkLocalPackage(declaration,'local.other'));
 h.install(checkLocalPackage(declaration,declaration.id));
 assert.throws(()=>h.install(declaration,true));
 assert.throws(()=>h.install({...declaration,type:'Connector',version:'2.0.0'},true));
});
test('stored declarations cannot acquire access, dependencies or slots from another origin',async t=>{
 const h=host(t);
 const intact={...declaration,id:'local.intact'};
 h.install(intact);await h.enable(intact.id);
 for(const [i,patch] of [{permissions:['network']},{capabilities:['shell']},{dependencies:['qiyu.connector.qq']},{id:'foreign.activity'}].entries()){
  const bad={...declaration,id:'local.invalid'+i,...patch};
  assert.throws(()=>h.install(bad));
  h.db.prepare('INSERT INTO packages VALUES (?,?,1,1)').run(bad.id,JSON.stringify(bad));
 }
 await h.restore();
 assert.deepEqual(h.slots().map(s=>s.id),[intact.id]);
 assert.equal(h.list().filter(s=>s.fault&&!s.running).length,4);
});
test('cancel a pending enable, clean up its storage capability and stay disabled',async t=>{
 const id=declaration.id,ready=Promise.withResolvers(),release=Promise.withResolvers();
 let calls=0,stops=0,box;
 const h=host(t,[{manifest:declaration,
  initialize({storage}){calls++;box=storage;storage.save('value',{value:1});ready.resolve();return release.promise},
  stop(){stops++}}]);
 h.install(declaration);
 const first=h.enable(id),second=h.enable(id);
 await ready.promise;
 const done=h.stop(id,true);release.resolve();
 const jobs=await Promise.allSettled([first,second,done]);
 assert.deepEqual(jobs.map(j=>j.status),['rejected','rejected','fulfilled']);
 assert.equal(calls,1);assert.equal(stops,1);assert.throws(()=>box.save('value',2));
 assert.deepEqual(h.read(id,'extension:value'),{value:1});assert.deepEqual(h.slots(),[]);
 assert.equal(h.get(id).installed,0);
});
test('resume consumes a checkpoint once without restoring a stale budget or old input',async t=>{
 const h=host(t),id=declaration.id;
 h.install(declaration);await h.enable(id);
 h.session(id,['codex','dsh'],'turn','scope',2);
 const point=h.checkpoint(id,'state:1');
 assert.deepEqual(h.turn(id,{key:'a',scope:'scope'}),['codex']);
 await h.stop(id);await h.enable(id);
 assert.deepEqual(h.turn(id,{key:'next',scope:'scope'}),[]);
 assert.throws(()=>h.resume(id,point,'scope'));assert.throws(()=>h.resume(id,point,'other',true));
 assert.equal(h.resume(id,point,'scope',true),'state:1');
 assert.deepEqual(h.turn(id,{key:'a',scope:'scope'}),[]);
 assert.deepEqual(h.turn(id,{key:'b',scope:'scope'}),['dsh']);
 assert.deepEqual(h.turn(id,{key:'c',scope:'scope'}),[]);
 h.pause(id);assert.throws(()=>h.resume(id,point,'scope',true));
 assert.throws(()=>h.session(id,['dsh','dsh'],'turn','scope',4));
});
test('clip ranges, replay suppression and source labels are checked at the host',async t=>{
 const h=host(t),id=declaration.id,events=[];h.install(declaration);await h.enable(id);
 h.on('event',v=>events.push(v));
 const span={startMs:10,endMs:600};assert(h.event(id,'video','asset:1','seq:1',span));
 span.startMs=99;assert.equal(events[0].range.startMs,10);assert.equal(events[0].id,id);
 assert(!h.event(id,'audio','asset:1','seq:1',span));
 assert.throws(()=>h.event(id,'audio','file/path','k',span));
 assert.throws(()=>h.event(id,'text','ref:1','k',span));
 assert.throws(()=>h.event(id,'video','ref:1','k',{...span,endMs:80}));
 assert.throws(()=>h.event(id,'text','ref:1',{key:'body'}));
 h.session(id,['codex'],'observe','local',3);
 const event={key:'m',at:1,scope:'local'};assert.equal(h.turn(id,event).length,1);
 assert.equal(h.turn(id,{...event,key:'n',at:3}).length,0);
 assert.equal(h.turn(id,{...event,key:'n',at:62000}).length,0);
});
test('restoration isolates broken declarations and respects dependency order',async t=>{
 const h=host(t);
 const b={...declaration,id:'local.next',dependencies:[declaration.id]},bad={...declaration,id:'local.broken'};
 for(const m of [declaration,b,bad]){h.install(m);await h.enable(m.id)}
 await assert.rejects(h.stop(declaration.id));
 h.live.clear();
 h.db.prepare('UPDATE packages SET manifest=? WHERE id=?').run('bad',bad.id);
 await h.restore();
 assert.equal(h.list().find(e=>e.id===bad.id).fault,true);
 assert.deepEqual(h.slots().map(x=>x.id),[declaration.id,b.id]);
});
test('a host-owned adapter receives a copy and respects caller cancellation',async t=>{
 const m={...declaration,type:'Capability',capabilities:['read']};
 const read=managedTool('mcp','fixture.read',async({handle,payload,signal})=>{
  payload.status='changed';await delay(15,null,{signal});return {handle};
 });
 const h=host(t,[{manifest:m,actions:new Map([['read',read]])}]);
 h.install(m);await h.enable(m.id);
 const input={status:'intact'};
 assert.deepEqual(await h.call(m.id,'read',input),{handle:'fixture.read'});assert.equal(input.status,'intact');
 const abort=new AbortController(),job=h.call(m.id,'read',{},600,abort.signal);
 await delay(1);abort.abort();await assert.rejects(job);
 assert.throws(()=>managedTool('cli','cmd /c test',()=>{}));
 await assert.rejects(h.control(m.id,'startConnections'));
});
test('first party connector upgrades require an exact trusted version and explicit grants',async t=>{
 const prior={...qq,version:'1.9.9'},binding={manifest:prior,allowed:qq.permissions};
 const h=host(t,[binding]);
 h.install(prior);await h.enable(qq.id,qq.permissions);
 await h.stop(qq.id);
 binding.manifest=qq;
 assert.throws(()=>h.install({...qq,permissions:[]},true));
 h.install(qq,true);
 assert.equal(h.list()[0].version,qq.version);
 assert.equal(h.list()[0].enabled,false);
 await assert.rejects(h.enable(qq.id));
 await h.enable(qq.id,qq.permissions);
 assert.equal(h.slots()[0].slot,'connection');
 await h.stop(qq.id,true);h.install(qq);assert.equal(h.slots().length,0);
});

test('a slow disable cannot overlap another start, update or uninstall',async t=>{
 const wait=Promise.withResolvers(),id=declaration.id;
 let stops=0;
 const h=host(t,[{manifest:declaration,stop:()=>{stops++;return wait.promise}}]);
 h.install(declaration);await h.enable(id);
 const closing=h.stop(id);
 assert.deepEqual(h.slots(),[]);
 await assert.rejects(h.enable(id),/停用/);
 await assert.rejects(h.stop(id,true),/停用/);
 assert.throws(()=>h.install(declaration,true),/停用/);
 wait.resolve();await closing;
 assert.equal(stops,1);
 await h.enable(id);assert.equal(h.slots().length,1);
});
test('failed shutdown must be retried before reactivation; other packages still work',async t=>{
 const id=declaration.id,second={...declaration,id:'local.another'};
 let calls=0;
 const h=host(t,[{manifest:declaration,stop(){if(!calls++)throw Error('synthetic stop error')}}]);
 h.install(declaration);h.install(second);await h.enable(id);
 await assert.rejects(h.stop(id),/synthetic/);
 assert.equal(h.list()[0].fault,true);
 await assert.rejects(h.enable(id),/停用/);
 await h.enable(second.id);assert.deepEqual(h.slots().map(x=>x.id),[second.id]);
 await h.stop(id);await h.enable(id);assert.equal(calls,2);
});
test('a caller timeout cannot release the same binding by disabling and re-enabling',async t=>{
 const job=Promise.withResolvers(),m={...declaration,type:'Capability',capabilities:['read']};
 const h=host(t,[{manifest:m,actions:new Map([['read',()=>job.promise]])}]);
 h.install(m);await h.enable(m.id);
 const request=h.call(m.id,'read',{},5);
 await Promise.all([delay(25),assert.rejects(request,/超时/)]);
 await h.stop(m.id);await h.enable(m.id);
 await assert.rejects(h.call(m.id,'read',{}),/忙碌/);
 job.resolve('done');await delay(1);
 assert.equal(await h.call(m.id,'read',{}),'done');
});
test('only an identical older bundled identity offers an update, never an automatic upgrade',async t=>{
 const binding={manifest:{...qq,version:'1.9.9'},allowed:qq.permissions};
 const h=host(t,[binding]);
 h.install(binding.manifest);
 h.db.prepare('UPDATE packages SET enabled=1').run();
 binding.manifest=qq;
 await h.restore(new Map([[qq.id,qq.permissions]]));
 assert.equal(h.get(qq.id).enabled,0);
 assert.equal(h.upgrade(qq.id),qq.version);
 const prior=JSON.parse(h.get(qq.id).manifest);
 h.db.prepare('UPDATE packages SET manifest=?').run(JSON.stringify({...prior,permissions:[]}));
 assert.equal(h.upgrade(qq.id),null);
 assert.throws(()=>h.install(qq,true),/权限/);
 h.db.prepare('UPDATE packages SET manifest=?').run(JSON.stringify(prior));
 h.install(qq,true);
 assert.equal(h.upgrade(qq.id),null);
 assert.deepEqual(h.slots(),[]);
});
