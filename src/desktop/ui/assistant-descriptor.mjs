import {assistantName,assistantCaption} from './assistant-names.mjs';

const asset=(role,value,scheme)=>value&&/^[a-f0-9]{64}$/.test(value.hash)&&
 value.url===scheme+'://'+role+'/'+value.hash?value.url:null;

// Project only the selected assistant's public UI fields. No discovery or IPC.
export function describeAssistant(state,role){
 if(!['codex','dsh'].includes(role)||!(state.settings?.activeRoles||['codex','dsh']).includes(role))return null;
 const model=state.models?.[role]||{},memory=state.data?.memoryService;
 const inbox=state.service==='connected'&&['codex','dsh'].every(id=>state.settings?.activeRoles?.includes(id));
 const online=state.accounts?.[role]?.connectionState;
 const ready=memory?.serverAlive&&memory?.access==='terminal'&&memory?.libraryVersion===2&&!memory?.lastError;
 const capability=(capabilityId,supported,enabled,authorized,verified)=>
  Object.freeze({capabilityId,supported,enabled:enabled??null,authorized:authorized??null,verified:verified??null});
 return Object.freeze({
  identity:Object.freeze({assistantId:role,displayName:assistantName(role),caption:assistantCaption(role),
   avatar:asset(role,state.avatars?.[role],'qqavatar'),portrait:asset(role,(state.data?.assistantIdentities||state.assistantIdentities)?.[role]?.portrait,'qqportrait')}),
  runtime:Object.freeze({runtimeId:role==='codex'?'codex-terminal':'dsh-next',client:'qiyu-desktop',adapterId:role}),
  model:Object.freeze({provider:role==='codex'?'Codex':'DSH NEXT',modelId:model.configuredModel||null,reasoningEffort:model.configuredReasoningEffort||null}),
  capabilities:Object.freeze([
   capability('qq',true,!!state.configured,null,online&&online!=='unknown'?['verified','connected','online'].includes(online):null),
   capability('model',true,true,model.ok,null),
   capability('memory-service',true,state.libraryReady??null,null,memory?Boolean(ready&&memory.activeRoles?.includes(role)):null),
   capability('inbox',inbox,inbox,false,false)
  ]),
  memory:Object.freeze({memoryOwner:role,adapterId:'local-'+role,scope:'role-scoped'})
 });
}