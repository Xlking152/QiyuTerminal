import test from 'node:test';
import assert from 'node:assert/strict';
import {Host} from '../src/extension-host.mjs';
import {AgentRegistry,AgentAdapters} from '../src/agent-registry.mjs';
import {createLounge} from '../src/lounge.mjs';

test('stop is limited to the active room and late replies are not posted',{timeout:3000},async t=>{
 const host=new Host(),adapters=new AgentAdapters();
 t.after(()=>host.db.close());
 const ready=Promise.withResolvers(),result=Promise.withResolvers();
 adapters.register({id:'fixture.stop',label:'offline',host:1,protocol:'managed',capabilities:['probe','text'],
 create:()=>({probe:()=>({ok:true,capabilities:['text']})}),
 invoke:(_,r)=>{ready.resolve(r.signal);return result.promise}});
 const agents=new AgentRegistry({host,adapters}),call=createLounge(host,agents);
 const p=await agents.manage({operation:'create',adapterId:'fixture.stop'});
 const a=await agents.manage({operation:'enable',id:p.id,revision:p.revision});
 await agents.manage({operation:'probe',id:p.id,revision:a.revision});
 const make=title=>call({operation:'create',title,members:[a.id]});
 const id=await make('one'),other=await make('two');
 const pending=call({operation:'send',id,text:'test'});
 const signal=await ready.promise;
 assert.equal(await call({operation:'stop',id:other}),false);
 assert.equal(signal.aborted,false);
 await assert.rejects(call({operation:'send',id,text:'duplicate'}));
 assert.equal(await call({operation:'stop',id}),true);
 result.resolve({text:'late'});
 await pending;
 assert.equal(signal.aborted,true);
 assert.equal((await call({operation:'history',id})).length,1);
});
