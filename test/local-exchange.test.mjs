import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Host} from '../src/extension-host.mjs';
import {createLocalExchange} from '../src/local-exchange.mjs';
import {createInbox} from '../src/memory-broker/inbox.mjs';

function fixture(t){
 const host=new Host(),state={owner:'A',project:'fixtureA',dual:true,time:1};
 t.after(()=>host.db.close());
 const open=()=>createLocalExchange({host,scope:()=>state.owner,project:()=>state.project,dual:()=>state.dual,now:()=>state.time});
 let app=open();
 const k=(operation,p)=>app.knowledge({project:state.project,operation,...p});
 const box=(operation,p)=>app.inbox({operation,sender:'codex',...p});
 const publish=(p={})=>{
  const prev=k('preview',{title:'共同资料',source:'主人选择的来源',summary:'仅分享这一句',...p});
  return k('confirm',{key:prev.key,confirm:true});
 };
 return {state,k,box,publish,host,restart:()=>{app=open()}};
}
test('share only a confirmed public version and invalidate all deliveries on correction',t=>{
 const {state,k,box,publish,restart,host}=fixture(t);
 const first=publish();
 for(const sender of ['codex','dsh']){
  const p=box('preview',{sender,sourceRef:first,summary:'不能覆盖',recipient:sender});
  assert.equal(p.summary,'仅分享这一句');assert.notEqual(p.recipient,sender);
  assert.throws(()=>box('confirm',{sender,id:p.id,confirm:false}));
  const receipt=box('confirm',{sender,id:p.id,confirm:true});
  assert.equal(receipt.id,p.id);assert.equal(receipt.sourceRef.version,1);
  box('decide',{sender,id:p.id,status:'candidate'});
 }
 restart();
 assert.equal(k('list')[0].shares.length,2);
 const stale=box('preview',{sourceRef:first});
 const revised=publish({...first,summary:'更新过的摘要'});
 assert.equal(revised.version,2);assert.throws(()=>publish(first));
 assert.throws(()=>box('confirm',{id:stale.id,confirm:true}));
 for(const sender of ['codex','dsh']){
  assert.deepEqual(box('list',{sender}),[]);
  assert(!JSON.stringify(host.read(state.owner,sender)).includes('仅分享这一句'));
 }
 assert.throws(()=>k('revoke',{...first,confirm:true}));
 k('revoke',{...revised,confirm:true});restart();assert.deepEqual(k('list'),[]);
 assert.throws(()=>box('preview',{sourceRef:revised}));
});
test('owner and project changes, stale previews and single-assistant mode fail closed',t=>{
 const {state,k,box,publish,restart}=fixture(t);
 const first=publish(),p=k('preview',{...first,title:'标题',summary:'更新',source:'来源'});
 state.project='fixtureB';assert.deepEqual(k('list'),[]);
 assert.throws(()=>k('confirm',{key:p.key,confirm:true}));
 assert.throws(()=>box('preview',{sourceRef:first}));
 state.project='fixtureA';state.time+=300001;assert.throws(()=>k('confirm',{key:p.key,confirm:true}));
 assert.equal(k('list')[0].version,1);state.dual=false;
 assert.throws(()=>box('preview',{sourceRef:first}));
 state.owner='B';assert.throws(()=>k('list'));restart();assert.deepEqual(k('list'),[]);
});
test('a knowledge preview is bound to the source project even if the owner stays the same',t=>{
 const {state,publish,box}=fixture(t);
 const sourceRef=publish();
 const item=box('preview',{sourceRef});
 state.project='fixtureB';
 assert.throws(()=>box('confirm',{id:item.id,confirm:true}),/项目发生变化/);
 assert.deepEqual(box('list'),[]);
 state.project='fixtureA';
 assert.throws(()=>box('confirm',{id:item.id,confirm:true}),/预览已失效/);
 const next=box('preview',{sourceRef});
 box('confirm',{id:next.id,confirm:true});
 assert.equal(box('list').length,1);
});
test('restoring a different recipient cannot expose an older summary',()=>{
 let rows;
 const shared={resolveAuthorized:()=>({allowed:true,version:1}),storage:{read:()=>rows,save:value=>rows=structuredClone(value)}};
 const first=createInbox({...shared,sender:'codex',recipient:'dsh'});
 const draft=first.sender.preview({sourceRef:{id:'ref',version:1},summary:'test summary'});
 first.sender.confirm({previewId:draft.id,confirm:true});
 const wrong=createInbox({...shared,sender:'dsh',recipient:'codex'});
 assert.throws(()=>wrong.recipient.list(),/归属/);
 assert.equal(first.recipient.list().length,1);
});
test('failed storage does not leave an in-memory delivery or receipt',()=>{
 const box=createInbox({resolveAuthorized:()=>({allowed:true,version:1}),storage:{read:()=>[],save(){throw Error('disk')}}});
 const prev=box.sender.preview({sourceRef:{id:'x',version:1},summary:'test'});
 assert.throws(()=>box.sender.confirm({previewId:prev.id,confirm:true}),/disk/);
 assert.throws(()=>box.sender.confirm({previewId:prev.id,confirm:true}));
 assert.deepEqual(box.recipient.list(),[]);
});
