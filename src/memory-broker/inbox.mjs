import {randomUUID} from 'node:crypto';

// Local contract only. Endpoints are bound by the host, never by message fields.
// The isolated candidate projection cannot write a formal memory.
export function createInbox({resolveAuthorized,canConfirm=()=>true,now=Date.now,sender="codex",recipient="fixture-recipient",storage}) {
 const messages=new Map(storage?.read()||[]),receipts=new Map([...messages.keys()].map(id=>[id,id])),previews=new Map();
 const persist=()=>storage?.save([...messages]);
 function commit(m){
  const prior=messages.get(m.id);
  messages.set(m.id,m);
  try{persist()}catch(error){
   if(prior)messages.set(m.id,prior);else messages.delete(m.id);
   throw error;
  }
 }
 const iso=t=>new Date(t).toISOString();
 const valid=ref=>ref&&typeof ref.id==='string'&&ref.id.length>0&&Number.isSafeInteger(ref.version)&&ref.version>0;
 function authorize(m){
  const a=resolveAuthorized(structuredClone(m.sourceRef),m.summary,m.recipient);
  if(a?.allowed!==true||a.version!==m.sourceRef.version)return 0;
  const end=a.expiresAt??Infinity;
  return typeof end==='number'&&end>now()?end:0;
 }
 function update(m,status){
  m={...m,status};
  if(['expired','revoked','declined'].includes(status))delete m.summary;
  commit(m);
  return structuredClone(m);
 }
 function check(id){
  let m=messages.get(id);
  if(!m)throw new Error('消息不存在');
  if(m.id!==id||m.sender!==sender||m.recipient!==recipient||m.scope!=='direct'||!valid(m.sourceRef))throw Error('收件归属或来源无效');
  if(m.summary){
   const end=authorize(m);
   if(!Number.isFinite(Date.parse(m.expiresAt))||Date.parse(m.expiresAt)<=now())return update(m,'expired');
   else if(!end)return update(m,'revoked');
   else if(end<Date.parse(m.expiresAt)){m={...m,expiresAt:iso(end)};commit(m);}
  }
  return m;
 }
 function preview({sourceRef,summary,kind='knowledge-summary'}){
  if(!['knowledge-summary','task-handoff'].includes(kind))throw Error('无效类型');
  if(!valid(sourceRef)||typeof summary!=='string'||!summary.trim()||summary.length>4000)throw new Error('无效的摘要或版本');
  const m={schemaVersion:1,id:randomUUID(),sender,recipient,kind,
   summary:summary.trim(),sourceRef:{id:sourceRef.id,version:sourceRef.version},scope:'direct',status:'pending'};
  const end=authorize(m);
  if(!end)throw new Error('未获授权');
  const deadline=Math.min(end,now()+300000);
  for(const [id,p] of previews)if(p.deadline<=now())previews.delete(id);
  if(previews.size>=64)previews.delete(previews.keys().next().value);
  previews.set(m.id,{m,deadline,end});
  return {...structuredClone(m),previewId:m.id,previewExpiresAt:iso(deadline)};
 }
 function confirm({previewId,confirm}){
  if(confirm!==true)throw new Error('未确认');
  if(receipts.has(previewId))return structuredClone(check(receipts.get(previewId)));
  const p=previews.get(previewId);previews.delete(previewId);
  if(!p||p.deadline<=now())throw new Error('预览已失效');
  const {m}=p;
  if(!canConfirm(structuredClone(m.sourceRef)))throw Error('项目发生变化，请在原项目重新预览。');
  const end=Math.min(authorize(m),p.end,now()+30*86400000);
  if(end<=now())throw new Error('来源失效');
  m.createdAt=iso(now());m.expiresAt=iso(end);
  commit(m);receipts.set(previewId,m.id);
  return structuredClone(m);
 }
 function decide(id,status){
  const m=check(id);
  if(!['read','candidate','declined'].includes(status))throw new Error('不支持该操作');
  if(m.status===status)return structuredClone(m);
  if(m.status==='candidate'&&status==='declined')return update(m,status);
  if(!['pending','read'].includes(m.status))throw new Error('消息已处理或失效');
  return update(m,status);
 }
 const list=()=>Array.from(messages.keys(),id=>structuredClone(check(id))).filter(m=>m.summary);
 return Object.freeze({
  sender:Object.freeze({preview,confirm,revoke:id=>{const m=check(id);return m.summary?update(m,'revoked'):structuredClone(m)}}),
  recipient:Object.freeze({list,history:()=>Array.from(messages.keys(),id=>structuredClone(check(id))),decide,candidates:()=>list().filter(m=>m.status==='candidate')}),
  invalidateSources(){for(const id of messages.keys())check(id)},
  invalidate(){previews.clear();for(const id of messages.keys())check(id)}
 });
}
