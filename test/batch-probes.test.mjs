import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {runBatchProbes} from '../src/desktop/ui/batch-start.mjs';

function profile(id,adapterId='builtin.codex',url){
 return {id,selected:id,bindings:[{id,adapterId,url}]};
}

test('independent probes overlap up to three at once, duplicate profiles only once',async()=>{
 let peak=0,active=0;
 const seen=[];
 const result=await runBatchProbes({
  items:['a','b','c','d','e','a'].map(id=>profile(id)),
  probeOne:async({id})=>{
   seen.push(id);
   peak=Math.max(peak,++active);
   await tick();
   active--;
   return {ok:true};
  }
 });
 assert.equal(peak,3);
 assert.equal(result.okCount,5);
 assert.deepEqual(seen.sort(),['a','b','c','d','e']);
});

test('shared client and same API origin serialize retries, preserve failure order and respect cancellation',async()=>{
 const events=[],delays=[];
 const result=await runBatchProbes({
  items:[profile('a','local.agy'),profile('b','local.agy'),
   profile('c','local.api','https://example.test/one'),profile('d','local.api','https://example.test/two')],
  sleep:async ms=>{delays.push(ms);await tick()},
  probeOne:async({id},attempt)=>{
   events.push(id+attempt);
   await tick();
   events.push(id+'done');
   if(id==='a')return {ok:attempt===1};
   if(id==='b')throw Error('offline');
   return {cancelled:true,detail:'changed'};
  }
 });
 assert.deepEqual(events.filter(e=>/^[ab]/.test(e)),['a0','adone','a1','adone','b0','bdone','b1','bdone']);
 assert.deepEqual(events.filter(e=>/^[cd]/.test(e)),['c0','cdone','d0','ddone']);
 assert.deepEqual(delays,[800,800]);
 assert.equal(result.retriedCount,1);
 assert.deepEqual(result.fails.map(f=>[f.item.id,f.detail]),[['b','offline'],['c','changed'],['d','changed']]);
});
