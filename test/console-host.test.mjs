import test from 'node:test';
import assert from 'node:assert/strict';
import {terminalCommand} from '../src/main.mjs';
import {manifest} from '../src/desktop/catalog.mjs';

test('the console obeys the active connector lease, including legacy account launchers',async()=>{
 const calls=[];
 const state={service:'connected',configured:true,extensions:[{id:manifest.id,running:false,installed:false}]};
 const client={getState:async()=>state,prepare:async()=>calls.push('prepare'),startBridge:async()=>calls.push('start'),
  startAccount:async role=>calls.push(role),dispose:async()=>calls.push('stop')};
 const dispatch=(...args)=>terminalCommand(client,args,null,()=>{});
 await dispatch();await dispatch('--prepare');await dispatch('--account','codex');await dispatch('--doctor');
 assert.deepEqual(calls,[]);
 Object.assign(state.extensions[0],{installed:true,running:true});
 await dispatch('--status');await dispatch();await dispatch('--prepare');await dispatch('--account','dsh');
 await assert.rejects(dispatch('--account','other'));
 state.bridge={state:'running'};await dispatch();
 state.extensions[0].running=false;await dispatch('--stop');
 assert.deepEqual(calls,['start','prepare','dsh','stop']);
});
