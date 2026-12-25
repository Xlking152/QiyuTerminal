import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DataService} from '../src/data-service.mjs';
import {MemoryServiceClient} from '../src/memory-broker/client.mjs';
import {serviceDirectory,prepareService} from '../src/memory-broker/locations.mjs';
import {startTestMemory} from './fixtures-memory.mjs';
import {libraryAction} from '../src/desktop/ui/library-actions.mjs';
import {describeAssistant} from '../src/desktop/ui/assistant-descriptor.mjs';

function temp(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'terminal-service-'));
 t.after(()=>{
  assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
  assert(!fs.lstatSync(root).isSymbolicLink());
  fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
 });
 return root;
}

test('a new installation issues only terminal access and never offers client registration',async t=>{
 const root=temp(t);
 const stop=await startTestMemory(root);
 const client=new MemoryServiceClient({root,start:false});
 try{
  const credentialFile=path.join(serviceDirectory(root),'credentials.json');
  const fields=Object.keys(JSON.parse(fs.readFileSync(credentialFile)));
  assert.ok(fields.includes('terminal'));
  for(const id of ['dsh','desktop','hook']){
   assert(!fields.includes(id));
   assert.throws(()=>new MemoryServiceClient({root,kind:id}),/已移除/);
  }
  const status=await client.call('status');
  assert.equal(status.access,'terminal');assert.equal(status.libraryVersion,2);
  for(const key of ['packageDirectory','packageVersion','hookEvents','enabled','dshEnabled'])assert(!Object.hasOwn(status,key));
  await assert.rejects(client.call('configure',{enabled:true,dshEnabled:true}),/不允许/);
  await assert.rejects(client.call('hook',{event:'SessionStart'}),/不允许/);
  assert.equal((await client.call('status')).access,'terminal');
  assert(!fs.existsSync(path.join(serviceDirectory(root),'settings.json')));
 }finally{client.close();await stop()}
});

test('an existing binding retains its bytes but exposes only terminal access',t=>{
 const root=temp(t);
 const seed=new DataService({root,ownerId:'10001',mainGroupId:'30001'});
 seed.close();
 const credentialFile=path.join(serviceDirectory(root),'credentials.json');
 const first=prepareService(root);
 const bytes=JSON.stringify({...first,desktop:'a'.repeat(64),hook:'b'.repeat(64),dsh:'c'.repeat(64)});
 fs.writeFileSync(credentialFile,bytes);
 assert.deepEqual(prepareService(root),first);
 assert.equal(fs.readFileSync(credentialFile,'utf8'),bytes);
});

test('library controls expose only the local memory service, including with QQ absent',()=>{
 for(const name of ['memory-service-status','memory-service-restart'])assert.equal(libraryAction(name),true);
 for(const client of ['memory','dsh']){
  for(const op of ['configure','update','check-update','status'])assert.equal(libraryAction([client,'plugin',op].join('-')),false);
 }
 const service={activeRoles:['codex'],serverAlive:true,access:'terminal',libraryVersion:2};
 const s={data:{memoryService:service},settings:{activeRoles:['codex','dsh']},libraryReady:true,configured:false};
 const cap=role=>describeAssistant(s,role).capabilities.find(c=>c.capabilityId==='memory-service');
 assert.equal(cap('codex').verified,true);
 assert.equal(cap('dsh').verified,false);
 service.lastError='offline';
 assert.equal(cap('codex').verified,false);
});
