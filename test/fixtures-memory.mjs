// Only synthetic test roots. This runs the production authenticated transport
// in the test process, so no detached daemon, model, home directory or QQ is used.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {DataService} from '../src/data-service.mjs';
import {MemoryServiceClient,requireLibraryVersion} from '../src/memory-broker/client.mjs';
import {runMemoryDaemon} from '../src/memory-broker/daemon.mjs';
import {prepareService} from '../src/memory-broker/locations.mjs';

export async function startTestMemory(root){
 assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));
 assert(!fs.lstatSync(root).isSymbolicLink());
 assert.equal(fs.readdirSync(root).length,0,'fresh empty fixture only');
 const seed=new DataService({root,ownerId:'10001',mainGroupId:'30001'});
 seed.close();
 prepareService(root);
 const probe=new MemoryServiceClient({root,kind:'terminal',start:false,timeoutMs:5000});
 let failed;
 const done=runMemoryDaemon(root).catch(e=>{failed=e});
 for(let i=0;i<80;i++){
  if(failed)throw failed;
  try{await requireLibraryVersion(probe);break}catch(e){if(i===79)throw e;await wait(40)}
 }
 return async()=>{
  try{
   await probe.call('maintenance-stop');
   await done;if(failed)throw failed;
   assert(!fs.existsSync(path.join(root,'.local/memory-service/daemon.lock')));
  }finally{probe.close()}
 };
}
