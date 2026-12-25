import test from 'node:test';
import assert from 'node:assert/strict';
import {createInbox} from '../src/memory-broker/inbox.mjs';
import {MemoryServiceClient} from '../src/memory-broker/client.mjs';
import {RoleLibraryControls} from '../src/memory-broker/library-controls.mjs';
const request={sourceRef:{id:'note',version:1},summary:'仅供收件方判断的摘要'};
function fixture(){
 let time=100,allow=true;
 const box=createInbox({now:()=>time,resolveAuthorized:()=>({version:1,allowed:allow,expiresAt:1000})});
 const send=()=>box.sender.confirm({...box.sender.preview(request),confirm:true});
 return {...box,send,expire(){time=1001},withdraw(){allow=false;box.invalidate()}};
}
test('Inbox isolates receipts and candidate choice',()=>{
 const {sender,recipient}=fixture();
 const p=sender.preview({...request,recipient:'dsh'});
 assert.throws(()=>sender.confirm(p));
 const m=sender.confirm({...p,confirm:true});
 assert.equal(m.recipient,'fixture-recipient');
 assert.equal(sender.confirm({...p,confirm:true}).id,m.id);
 assert.equal(recipient.list().length,1);
 recipient.decide(m.id,'read');
 assert.equal(recipient.candidates().length,0);
 assert.equal(sender.decide,undefined);
 recipient.decide(m.id,'candidate');recipient.decide(m.id,'candidate');
 assert.equal(recipient.candidates().length,1);
 sender.revoke(m.id);
 assert.equal(recipient.candidates().length,0);
 assert.throws(()=>recipient.decide(m.id,'candidate'));
});
test('Inbox rejects stale, declined and revoked messages',()=>{
 for(const action of ['expire','withdraw','decline']){
  const box=fixture(),m=box.send();
  if(action==='decline')box.recipient.decide(m.id,'declined');else box[action]();
  assert.deepEqual(box.recipient.list(),[]);
  assert.throws(()=>box.recipient.decide(m.id,'candidate'));
 }
});
test('old direct share and existing previews cannot write a recipient library',()=>{
 const ctrl=Object.create(RoleLibraryControls.prototype);
 ctrl.previews=new Map([['old',{target:'dsh',expiresAt:Infinity}]]);ctrl.now=Date.now;
 assert.throws(()=>ctrl.preview({target:'dsh'}),/跨助手/);
 assert.throws(()=>ctrl.confirm({previewId:'old',confirm:true}),/跨助手/);
});
test('ordered event revisions and legacy packets',()=>{
 const c=new MemoryServiceClient({start:false}),seen=[];
 c.on('invalidate',s=>seen.push(s.reason));
 for(const revision of [1,1,3,2,undefined]){
  const s=JSON.stringify({event:'invalidate',revision,payload:{reason:'撤回'}})+'\n';
  c.receive(s.slice(0,4));c.receive(s.slice(4));
 }
 assert.deepEqual(seen,['撤回','撤回','撤回']);c.close();
});

import {describeAssistant} from '../src/desktop/ui/assistant-descriptor.mjs';
test('identity is independent of model and inactive roles have no descriptor',()=>{
 const state={settings:{activeRoles:['codex']},models:{codex:{configuredModel:'a'}}};
 const a=describeAssistant(state,'codex');state.models.codex.configuredModel='b';
 const b=describeAssistant(state,'codex');
 assert.deepEqual(a.identity,b.identity);assert.notEqual(a.model.modelId,b.model.modelId);
 assert.equal(describeAssistant(state,'dsh'),null);
 assert.equal(b.capabilities.find(c=>c.capabilityId==='inbox').enabled,false);
 assert.equal(b.capabilities.find(c=>c.capabilityId==='memory-service').verified,null);
});

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {servicePipe,serviceDirectory} from '../src/memory-broker/locations.mjs';
test('isolated pipe splits UTF-8, disconnects, reconnects on demand and never replays writes',async t=>{
 const root=fs.mkdtempSync(path.resolve('../.qiyu-restore-check/final-ipc-'));
 const dir=serviceDirectory(root);
 fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(path.join(dir,'credentials.json'),JSON.stringify({version:1,terminal:'a'.repeat(64),desktop:'b'.repeat(64),hook:'c'.repeat(64)}));
 const calls=[];
 const server=net.createServer(socket=>{
  socket.setEncoding('utf8');
  let buffer='';
  socket.on('data',chunk=>{
   buffer+=chunk;
   while(buffer.includes('\n')){
    const at=buffer.indexOf('\n'),r=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);
    calls.push(r.method);
    if(r.method==='disconnect'){socket.end();continue}
    if(r.method==='write')continue;
    const b=Buffer.from(JSON.stringify({id:r.id,result:'示例甲'})+'\n');
    const split=b.indexOf('栖')+1;
    socket.write(b.subarray(0,split));setTimeout(()=>socket.write(b.subarray(split)),8);
   }
  });
 });
 const client=new MemoryServiceClient({root,start:false,timeoutMs:500});
 t.after(()=>{client.close();server.close()});
 server.listen(servicePipe(root));await once(server,'listening');
 assert.equal(await client.call('read'),'示例甲');
 await assert.rejects(client.call('write'),/未知/);
 const offline=once(client,'offline');
 await assert.rejects(client.call('disconnect'),/中断/);await offline;
 const restored=once(client,'restored');
 assert.equal(await client.call('read'),'示例甲');await restored;
 assert.deepEqual(calls,['read','write','disconnect','read']);
});
