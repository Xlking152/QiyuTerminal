import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Host} from '../src/extension-host.mjs';
import {AgentAdapters,AgentRegistry} from '../src/agent-registry.mjs';
import {localWork} from '../src/local-work.mjs';

test('work uses a single exact grant and separates read, write and review',async t=>{
 const host=new Host(), adapters=new AgentAdapters(), agents=new AgentRegistry({host,adapters});
 const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'qiyu-work-'))),target=path.join(dir,'sample.txt');
 t.after(()=>{host.db.close();fs.rmSync(target,{force:true});fs.rmdirSync(dir)});
 const calls=[];
 adapters.register({id:'sample.work',label:'fixture',host:1,protocol:'managed',capabilities:['probe','read','execute'],
 create:()=>({probe:()=>({ok:true,capabilities:['read','execute']})}),
 invoke:(_,{payload,capability})=>{
 assert.equal(payload.directory,dir);calls.push(capability);
 if(capability==='execute')fs.writeFileSync(target,'ok',{flag:'wx'});
 return {text:calls.length===1?'write sample.txt':fs.readFileSync(target,'utf8')}
 }});
 const p=await agents.manage({operation:'create',adapterId:'sample.work'});
 const q=await agents.manage({operation:'enable',id:p.id,revision:p.revision});
 await agents.manage({operation:'probe',id:q.id,revision:q.revision});
 const work=localWork(host,agents);
 const draft={operation:'draft',actor:q.id,goal:'test',dir};
 const task=await work(draft);
 const run={operation:'execute',id:task.id,confirm:true,hash:task.hash};
 await assert.rejects(work({...run,hash:'stale'}));
 assert.equal(fs.existsSync(target),false);
 const result=await work(run);
 assert.equal(result.review,'ok');
 assert.deepEqual(calls,['read','execute','read']);
 await assert.rejects(work(run));
 const second=await work(draft);
 await assert.rejects(localWork(host,agents)({...run,id:second.id,hash:second.hash}));
});
