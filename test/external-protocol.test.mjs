import test from 'node:test';
import assert from 'node:assert/strict';
import {validateExternal} from '../src/external-packages.mjs';

test('external v1 preserves legacy permissions and rejects unknown protocols or launch instructions',()=>{
 const legacy={schemaVersion:2,id:'fixture.echo',version:'1.0.0',host:'^2.0.0',name:'offline',
  endpoint:'ws://127.0.0.1:38480/echo',type:'Capability',permissions:['network.loopback'],
  dependencies:[],slots:['detail'],capabilities:['echo']};
 const v1={...legacy,protocolVersion:1};
 assert.deepEqual(validateExternal(v1),validateExternal(legacy));
 for(const protocolVersion of [null,0,2,'1',true])assert.throws(()=>validateExternal({...legacy,protocolVersion}));
 assert.throws(()=>validateExternal({...v1,command:'launch'}));
 assert.throws(()=>validateExternal({...v1,permissions:['network.loopback','files']}));
});
