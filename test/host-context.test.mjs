import test from 'node:test';
import assert from 'node:assert/strict';
import { ContextContinuity, MaintenanceDeferred } from '../src/context-continuity.mjs';
import { casualBackground, currentTurnSources } from '../src/recall-policy.mjs';

test('budget refusal before maintenance preserves a durable binding, a real failure still blocks',async()=>{
 const row={status:'idle',epoch:'A',id:'X',nativeId:'fixture',managedCharacters:47000};
 let released=0,writes=0;
 const bindings={get:()=>row,read:()=>row,whenIdle:async()=>{},lease:()=>({release:()=>{released++}}),
   active:new Map(),assert:()=>row,put:()=>{writes++}};
 const service=new ContextContinuity({terminal:{bindings,persistent:()=>true},accounts:{},soul:{}});
 service.runNativeCompaction=async()=>{throw new MaintenanceDeferred()};
 await assert.rejects(service.prepare({role:'dsh'}),MaintenanceDeferred);
 assert.equal(writes,0);assert.equal(row.status,'idle');
 assert.equal(service.lastNativeCompaction.state,'deferred');
 assert.equal(bindings.active.size,0);
 service.runNativeCompaction=async()=>{throw Error('unverified provider')};
 await assert.rejects(service.prepare({role:'dsh'}),/unverified/);
 assert.equal(writes,1);assert.equal(row.status,'blocked');assert.equal(row.nativeId,'fixture');
 assert.equal(released,2);assert.equal(service.pending.size,0);
});

test('daily context limits background and keeps exact source and role scope',()=>{
 const history=Array.from({length:40},(_,i)=>({i,text:'X'.repeat(4000),primaryText:'Y'.repeat(6000)}));
 const brief=casualBackground(history,false,40);
 assert.deepEqual(brief.map(x=>x.i),[36,37,38,39]);
 assert(brief.every(x=>x.text.length<=380&&x.primaryText.length<=380));
 assert.equal(casualBackground(history,true,40)[0].text.length,4000);
 const archive={source:x=>x.id,sourcesFor:opt=>{
   assert(opt.currentOnly);assert.equal(opt.role,'dsh');
   return [{id:1,privateRole:'codex',sourceMessageId:'7'},{id:2,privateRole:'dsh',sourceMessageId:'7'},
    {id:3,sourceMessageId:'7'},{id:4,sourceMessageId:'8'}];
 }};
 const scope={role:'dsh',groupId:'42',currentSourceIds:['7']};
 assert.deepEqual(currentTurnSources(archive,scope),[3]);
 assert.deepEqual(currentTurnSources(archive,{...scope,conversationId:'private'}),[2]);
 assert.deepEqual(currentTurnSources(null,{}),[]);
});
