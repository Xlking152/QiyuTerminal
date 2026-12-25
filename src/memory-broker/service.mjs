import {createHash} from 'node:crypto';
import {DshDesktopMemorySources} from './dsh-desktop-sources.mjs';
import {RoleLibraryControls} from './library-controls.mjs';
import {listTopics} from '../topic-recall.mjs';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const MEMORY_WRITES={memory:['propose','revise','confirm','promote','reject','setPersonaCore','confirmPersonal','cleanup'],soul:['remember','process','proposeChange','previewChange','confirmChange','rejectChange','correct','remove','promoteObservation','cleanup'],personal:['savePersonal']};
const strict=(input,keys)=>{if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!keys.includes(k)))throw new Error('记忆请求含有不支持的字段。');};
const receiptResult=value=>{if(Array.isArray(value))return value.map(receiptResult);if(!value||typeof value!=='object')return typeof value==='number'||typeof value==='boolean'?value:undefined;return Object.fromEntries(Object.entries(value).flatMap(([key,v])=>['id','role','version','status','entryVersion','profileVersion','previousEntryVersion','alreadyIncluded','deleted','entry','candidate','saved'].includes(key)?[[key,typeof v==='string'?v:receiptResult(v)]]:typeof v==='number'||typeof v==='boolean'?[[key,v]]:[]));};

/** Only the trusted Terminal talks to this service. Preserve historical
 * source metadata for withdrawals without loading any desktop client. */
export class TerminalMemoryService {
 constructor({root,core,onInvalidate=()=>{},now=Date.now}){
  Object.assign(this,{root,core,onInvalidate,now});this.startedAt=now();this.lastError=null;
  this.library=new RoleLibraryControls(this);
  this.activeRoles=core.memory?.roles||["codex","dsh"];
  this.dsh=this.activeRoles.includes('dsh')
    ? new DshDesktopMemorySources({data:core.data,policy:core.policy,now}) : null;
  core.soul.onInvalidate=scope=>this.invalidate(scope);
  core.data.db.exec('CREATE TABLE IF NOT EXISTS desktop_memory_share_previews(id TEXT PRIMARY KEY,payload TEXT NOT NULL,expires_at INTEGER NOT NULL)');
 }
 status(){
  return {
   serverAlive:true,access:'terminal',startedAt:this.startedAt,libraryVersion:2,
   library:this.library.state(),activeRoles:this.activeRoles,lastError:this.lastError
  };
 }
 invalidate(scope={}){
  this.core.retrievalManager?.invalidate(scope);
  if(scope.reason==='withdrawal'&&scope.recordId)this.library.withdrawal(scope.recordId);
  if(scope.recordId&&scope.reason!=='update'){
   for(const role of scope.role?[scope.role]:this.activeRoles)this.core.soul.invalidateDerived(role,scope.recordId);
  }
  if(this.dsh)this.library.expireShares();
  this.dsh?.invalidate(scope);
  if(scope.reason==='update')return this.onInvalidate({configurationOnly:true,memoryChanged:true});
  this.core.sources.invalidate(scope);
  this.onInvalidate(scope);
 }
 pruneSources(){
  if(!this.dsh)return; // Shared references cannot be proved unused in solo mode.
  const used=new Set(),visit=value=>{if(!value||typeof value!=='object')return;if(typeof value.id==='string'&&value.id.startsWith('desktop-src-'))used.add(value.id);for(const [key,child]of Object.entries(value)){if(key==='sources'&&Array.isArray(child))for(const id of child)if(typeof id==='string'&&id.startsWith('desktop-src-'))used.add(id);if(child&&typeof child==='object')visit(child);}};
  const referenced=new Set(),collect=value=>{if(!value||typeof value!=='object')return;if(typeof value.id==='string'&&/^(?:native-src-|share-src-)/.test(value.id))referenced.add(value.id);for(const [key,v]of Object.entries(value)){if(key==='sources'&&Array.isArray(v))for(const id of v)if(typeof id==='string')referenced.add(id);if(v&&typeof v==='object')collect(v);}};
  for(const role of ['codex','dsh'])for(const entry of listTopics(this.core.data.db,role)){
   if(entry.expiresAt!=null&&entry.expiresAt<=this.now())continue;
   for(const ref of entry.refs){visit({id:ref.sourceId});collect({id:ref.sourceId});}
  }
  // Owner profiles deliberately have cards/changes only, not an assistant's
  // automatic-memory table. Resolve every reference set before deleting any
  // source; an incomplete schema must not be mistaken for zero references.
  for(const role of ['codex','owner','dsh']){
   const db=this.core.soul.db(role),tables=[...(role==='owner'?[]:[['soul_entries',"status='active'"]]),['soul_changes',"status IN ('pending','confirmed')"],['soul_cards','1=1']];
   for(const [table,where]of tables){
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))throw new Error(`记忆来源清理已暂停：${role} 资料结构未就绪（${table}）；未清理来源。`);
    for(const row of db.prepare(`SELECT payload FROM ${table} WHERE ${where}`).all()){
     let value;try{value=JSON.parse(row.payload);}catch{throw new Error(`记忆来源清理已暂停：${role} 的${table}记录格式异常；未清理来源。`);}
     if(!value||typeof value!=='object'||Array.isArray(value))throw new Error(`记忆来源清理已暂停：${role} 的${table}记录格式异常；未清理来源。`);
     visit(value);collect(value);
    }
   }
  }
  for(const raw of this.core.data.db.prepare('SELECT id,payload FROM desktop_memory_sources WHERE deleted_at IS NULL').all()){
   const row=JSON.parse(raw.payload);if(row.retained&&!used.has(row.id))this.core.data.db.prepare('UPDATE desktop_memory_sources SET payload=?,deleted_at=? WHERE id=?').run(JSON.stringify({id:row.id,deleted:true}),this.now(),row.id);
  }
  for(const raw of this.core.data.db.prepare('SELECT id FROM role_library_sources WHERE deleted_at IS NULL').all())if(!referenced.has(raw.id))this.core.data.db.prepare('UPDATE role_library_sources SET payload=?,deleted_at=? WHERE id=?').run(JSON.stringify({id:raw.id,deleted:true}),this.now(),raw.id);
  if(this.dsh)this.library.expireShares();
  this.core.data.db.prepare('DELETE FROM desktop_memory_share_previews WHERE expires_at<=?').run(this.now());
  for(const raw of this.core.data.db.prepare('SELECT id,payload FROM desktop_memory_share_previews').all()){const preview=JSON.parse(raw.payload),entry=this.core.soul.entry(preview.entryId,'codex');if(!entry||entry.version!==preview.entryVersion||!this.core.soul.valid(entry))this.core.data.db.prepare('DELETE FROM desktop_memory_share_previews WHERE id=?').run(raw.id);}
 }
 receipt(client,id,digest,operation){
  if(typeof id!=='string'||!id||id.length>200)throw new Error('缺少幂等请求编号。');
  const db=this.core.data.db,old=db.prepare('SELECT digest,payload FROM memory_service_receipts WHERE client=? AND id=?').get(client,id);
  if(old){if(old.digest!==digest)throw new Error('同一请求编号的内容已变化。');return {...JSON.parse(old.payload),alreadyApplied:true,notice:'请求已处理，未重新写入；当前状态以终端为准。'};}
  const result=operation();
  db.prepare('INSERT INTO memory_service_receipts(client,id,digest,payload) VALUES(?,?,?,?)').run(client,id,digest,JSON.stringify(receiptResult(result)||{ok:true}));return result??{ok:true};
 }
 terminal(input){
  strict(input,['target','method','args','requestId']);const {target,method,args=[]}=input;
  if(!MEMORY_WRITES[target]?.includes(method)||!Array.isArray(args)||args.length>2)throw new Error('此终端记忆操作不受支持。');
  return this.receipt('terminal',input.requestId,hash({target,method,args}),()=>{
   const object=target==='personal'?this.core.data:this.core[target];
   const old=target==='soul'&&['correct','remove'].includes(method)?this.core.soul.entry(args[0]?.id,args[0]?.role):null;
   const before=target==='personal'?this.core.data.getPersonal():null;
   const result=object[method](...args);
   if(target==='personal'&&before.text&&!String(result?.text||'').trim())this.invalidate({recordId:'legacy-personal',reason:'withdrawal'});
   if(target==='memory'&&method==='setPersonaCore'&&args[0]?.enabled===false)this.invalidate({role:result?.role});
   if(target==='memory'&&method==='confirmPersonal'&&result?.previousEntryVersion>0)this.invalidate({role:result?.role,reason:'update'});
   if(method==='cleanup')this.core.retrievalManager?.invalidate({reason:'cleanup'});
   if(target==='soul'&&method==='remove'&&old)this.core.data.db.prepare('INSERT OR REPLACE INTO shared_memory_tombstones(id,role,version,created_at) VALUES(?,?,?,?)').run(old.id,old.role,old.version,this.now());
   if(['remove','rejectChange','cleanup'].includes(method))this.pruneSources();this.library.changed({...result,role:result?.role||args[0]?.role||args[1]?.role},'terminal-'+target);return result;
  });
 }
 async dispatch(kind,method,input={}){
  if(kind!=='terminal')throw new Error('已移除桌面客户端入口。');
  if(!this.dsh&&(input.role==='dsh'||input.target==='dsh'))throw new Error('单助手模式未开放此操作。');
   if(method==='retrieval-prepare'){strict(input,['role','groupId','audience','query','task','includeArchive','kind','conversationId']);if(input.audience!=='qq')throw new Error('终端检索上下文范围无效。');return this.core.retrievalManager.prepare(input);}
   if(method==='retrieval-status'){strict(input,['role']);return this.core.retrievalManager.status(input);}
   if(method==='retrieval-preview'){strict(input,['role','query','expectedVersion']);return this.core.retrievalManager.preview(input,{actorId:this.core.data.ownerId});}
   if(method==='retrieval-settings'){strict(input,['role','expectedVersion','semanticEnabled','previewId','modelId']);return this.core.retrievalManager.save(input,{actorId:this.core.data.ownerId});}
   if(method==='retrieval-index'){strict(input,['role','operation','expectedVersion','indexRevision','requestId']);return this.core.retrievalManager.index(input,{actorId:this.core.data.ownerId});}
   if(method==='retrieval-topics'){strict(input,['role']);return this.core.retrievalManager.topics(input,this.core.data.ownerId);}
   if(method==='retrieval-topic-change'){strict(input,['role','operation','id','expectedVersion','requestId','previewId','chunkIds','title','aliases']);return this.core.retrievalManager.changeTopic(input,this.core.data.ownerId);}
   if(method==='write')return this.terminal(input);
   if(['relation-neighbors','relation-preview','relation-confirm','library-page','library-detail','library-sources','library-preview','library-confirm','native-preview','native-preview-page','native-import'].includes(method))return this.library.dispatch(method,input);
   if(method==='library-read'){strict(input,['version','scope']);this.library.read('qq',String(input.version||''),input.scope==='group'?'group':'owner');return {ok:true};}
   if(method==='status')return this.status();
  throw new Error('当前本机配对不允许这个操作。');
 }
}
