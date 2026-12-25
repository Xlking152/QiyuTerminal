// Run with node docs/fixtures/contracts.mjs. No model, network, private sources or external scripts.
import assert from 'node:assert/strict';
import {Host} from '../../src/extension-host.mjs';
import fs from 'node:fs';
const read=name=>JSON.parse(fs.readFileSync(new URL(name+'.json',import.meta.url),'utf8').replace(/^\uFEFF/,''));
const connector=read('connector'),activity=read('activity'),tool=read('capability');
tool.capabilities=['decide','review','measure'];
tool.permissions=['fixture'];
activity.dependencies=[tool.id];
const bindings=new Map([[tool.id,{manifest:tool,allowed:['fixture'],actions:new Map([
 ['decide',({actor,world})=>({actor,world,proposal:'ref:'+actor})],
 ['review',items=>({version:2,accepted:items.filter(x=>x.world==='world:1').length})],
 ['measure',points=>({count:points.length,mean:points.reduce((a,b)=>a+b,0)/points.length})]
])}]]);
const h=new Host(':memory:',bindings),a=activity.id,t=tool.id,c=connector.id;
try{
 for(const m of [connector,tool,activity])h.install(m);
 await assert.rejects(h.enable(a));await assert.rejects(h.enable(t));
 await h.enable(c);await h.enable(t,['fixture']);await h.enable(a);
 const events=[];h.on('event',e=>events.push(e));
 h.event(c,'structured','world:1','update1');
 h.session(a,['codex','dsh'],'free','room',3);
 const actors=h.turn(a,{scope:'room',key:'update1'});
 const proposals=[];
 for(const actor of actors)proposals.push(await h.call(t,'decide',{actor,world:events[0].ref}));
 const reviewed=await h.call(t,'review',proposals);
 assert.deepEqual(reviewed,{version:2,accepted:2});
 h.save(a,'checkpoint',reviewed);h.event(a,'text','summary:2','story2');
 assert.equal(events.at(-1).ref,'summary:2');
 assert.throws(()=>h.turn(a,{scope:'other',key:'steal'}));
 await h.stop(a);await h.enable(a);
 assert.deepEqual(h.read(a,'checkpoint'),reviewed);assert.equal(h.read(t,'checkpoint'),null);
 assert.equal(h.read(a,'session').budget,1);
 h.session(a,['codex'],'observe','timeline',2);
 for(const [at,count] of [[0,1],[12000,0],[61000,1]]){
  h.event(c,'video','clip:'+at,'video'+at);
  assert.equal(h.turn(a,{scope:'timeline',key:'video'+at,at}).length,count);
 }
 assert.deepEqual(await h.call(t,'measure',[2,4,6]),{count:3,mean:4});
 await h.stop(a,true);await h.stop(t,true);await h.stop(c,true);
 assert(h.list().every(m=>!m.installed));
 console.log('PASS synthetic contracts');
}finally{h.db.close()}
