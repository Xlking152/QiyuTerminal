import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {acquireRuntimeLock} from './runtime-lock.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function waitBefore(previous,signal){
 if(signal?.aborted)throw signal.reason||new Error('本次等待已停止。');let stop;
 try{await Promise.race([Promise.resolve(previous).catch(()=>{}),new Promise((_,reject)=>{stop=()=>reject(signal.reason||new Error('本次等待已停止。'));signal?.addEventListener('abort',stop,{once:true});})]);}
 finally{signal?.removeEventListener('abort',stop);}
}
export const privateConversationId=(role,ownerId)=>`private:${role}:${ownerId}`;
export const conversationCursorKey=s=>[s.conversationId||s.channel||'group',s.projectId,s.topicId||'default',s.mode,s.access].join(':');

/** Binding metadata only. The provider owns its actual persisted conversation. */
export class ConversationBindings{
 constructor({data,root,now=Date.now}){Object.assign(this,{data,root,now});this.db=data.db;this.active=new Map();this.pending=new Map();
  this.db.exec(`CREATE TABLE IF NOT EXISTS durable_conversations(id TEXT PRIMARY KEY,role TEXT NOT NULL,group_id TEXT NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS durable_retired(id TEXT PRIMARY KEY,payload TEXT NOT NULL);`);
  this.db.exec('CREATE TABLE IF NOT EXISTS durable_source_reads(binding_id TEXT NOT NULL,epoch TEXT NOT NULL,source_id TEXT NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(binding_id,epoch,source_id))');
 }
 key(scope){return hash([scope.role,String(scope.groupId)===this.data.mainGroupId?'home':String(scope.groupId),this.data.ownerId]);}
 read(id){const row=this.db.prepare('SELECT payload FROM durable_conversations WHERE id=?').get(id);return row?JSON.parse(row.payload):null;}
 put(row){row.updatedAt=this.now();this.db.prepare('INSERT INTO durable_conversations(id,role,group_id,status,payload) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload').run(row.id,row.role,row.groupId,row.status,JSON.stringify(row));return row;}
 get(scope){const id=this.key(scope),group=this.data.getGroup(scope.groupId);if(!group?.enabled)throw new Error('会话所属范围未启用。');let row=this.read(id);
  if(row&&(row.generation!==group.generation||row.expiresAt!=null&&row.expiresAt<=this.now())){this.retire(row,'资料代次变化或已加载资料到期');row=null;}
  const hasAudience=group.kind==='temporary'&&Object.hasOwn(scope,'requesterId'),policy=this.data.getSetting('cross-group-memory-policy',{audience:'home-only'});
  if(hasAudience&&row?.dataAudience==='owner'&&policy.audience!=='members'&&String(scope.requesterId)!==this.data.ownerId){this.retire(row,'本轮发言者没有上一轮的跨群经历读取权限');row=null;}
  if(row?.status==='retired')row=null;
  if(!row)row=this.put({id,role:scope.role,groupId:String(scope.groupId),generation:group.generation,epoch:randomUUID(),nativeId:null,status:'allocated',cursors:{},createdAt:this.now(),seeded:false});
  if(hasAudience&&policy.audience==='owner-anywhere'&&String(scope.requesterId)===this.data.ownerId&&row.dataAudience!=='owner'){row.dataAudience='owner';this.put(row);}
  return row;
 }
 retire(row,reason){this.active.get(row.id)?.abort(new Error(reason));this.db.prepare('INSERT OR IGNORE INTO durable_retired(id,payload) VALUES(?,?)').run(row.id+':'+row.epoch,JSON.stringify({...row,retiredAt:this.now(),reason,cleanup:row.nativeId?'pending':'not-required'}));row.status='retired';row.reason=reason;this.put(row);this.onRetire?.(row.role);}
 cleanup(){for(const item of this.db.prepare("SELECT payload FROM durable_conversations WHERE status<>'retired'").all()){const r=JSON.parse(item.payload),g=this.data.getGroup(r.groupId);if(!g||g.generation!==r.generation||r.expiresAt!=null&&r.expiresAt<=this.now())this.retire(r,'已加载资料到期或失效');}}
 close(){for(const c of this.active.values())c.abort(new Error('终端已关闭，保留原生会话编号。'));}
 async purgeRetired(provider,role){
  if(typeof provider.deleteOwnedConversation!=='function')return;
  for(const raw of this.db.prepare('SELECT id,payload FROM durable_retired').all()){
   const row=JSON.parse(raw.payload);if(row.role!==role||row.cleanup!=='pending'||!row.nativeId||path.resolve(row.storageRoot||'')!==path.resolve(provider.home||provider.sessionStoreRoot||''))continue;
   try{await provider.deleteOwnedConversation(row.nativeId);row.cleanup='deleted';row.cleanedAt=this.now();delete row.cleanupError;}
   catch(error){row.cleanup='deferred';row.cleanupError=String(error.message||'原生资料清理未完成').slice(0,350);row.cleanupAttemptedAt=this.now();}
   this.db.prepare('UPDATE durable_retired SET payload=? WHERE id=?').run(JSON.stringify(row),raw.id);
   // Cleanup is maintenance, not a prerequisite for a new turn. The old id is
   // never reused; keep the failure recorded and let the new session proceed.
   if(row.cleanup==='pending')row.cleanup='deferred';
  }
 }
 invalidate(scope={},reason='主人清理或资料撤回'){
  for(const item of this.db.prepare("SELECT payload FROM durable_conversations WHERE status<>'retired'").all()){
   const row=JSON.parse(item.payload);if(scope.role&&scope.role!==row.role||scope.groupId&&String(scope.groupId)!==row.groupId&&!(row.sourceGroups||[]).includes(String(scope.groupId))||scope.mode&&scope.mode!=='casual')continue;this.retire(row,reason);
  }
 }
 cursor(scope,{seq,version}={}){const row=this.get(scope),key=conversationCursorKey(scope),cursor=row.cursors[key]||{seq:0,version:null};
  if(seq!==undefined){row.cursors[key]={seq,version:version||cursor.version};this.put(row);}
  return {...(row.cursors[key]||cursor),token:row.epoch,nativeId:row.nativeId};
 }
 lease(row){return acquireRuntimeLock(path.join(this.root,'.local','conversation-locks',row.id+'.lock'));}
 assert(row){const saved=this.read(row.id),group=this.data.getGroup(row.groupId);if(!saved||saved.epoch!==row.epoch||saved.status==='retired'||!group?.enabled||saved.generation!==group.generation||saved.expiresAt!=null&&saved.expiresAt<=this.now())throw new Error('持久会话范围已失效，拒绝旧回调。');return saved;}
 unread(row,sources){const read=new Map(this.db.prepare('SELECT source_id,fingerprint FROM durable_source_reads WHERE binding_id=? AND epoch=?').all(row.id,row.epoch).map(r=>[r.source_id,r.fingerprint]));return sources.filter(s=>read.get(s.id)!==s.fingerprint);}
 acknowledge(row,sources){const put=this.db.prepare('INSERT INTO durable_source_reads(binding_id,epoch,source_id,fingerprint) VALUES(?,?,?,?) ON CONFLICT(binding_id,epoch,source_id) DO UPDATE SET fingerprint=excluded.fingerprint');for(const source of sources)put.run(row.id,row.epoch,source.id,source.fingerprint);}
 snapshot(){return this.db.prepare('SELECT payload FROM durable_conversations').all().map(r=>JSON.parse(r.payload)).map(({id,role,groupId,nativeId,status,updatedAt,reason,seeded,seedReport})=>({id,role,groupId,nativeId,status,updatedAt,reason,seeded,seedReport}));}
 /** Read-only invariant check: one active native binding per role/group, unique nativeIds. */
 auditNativeSessions(roles=['codex','dsh']){
  const rows=this.db.prepare('SELECT id,payload FROM durable_conversations').all().map(r=>({id:r.id,...JSON.parse(r.payload)}));
  const active=rows.filter(row=>roles.includes(row.role)&&row.status!=='retired');
  const groups=new Map(),nativeOwners=new Map(),issues=[];
  for(const row of active){
   const key=row.role+':'+String(row.groupId);
   const list=groups.get(key)||[];list.push(row);groups.set(key,list);
   if(row.nativeId){
    const owner=nativeOwners.get(String(row.nativeId));
    if(owner&&owner!==key)issues.push({code:'duplicate-native',role:row.role,groupId:String(row.groupId),nativeId:String(row.nativeId),other:owner});
    else nativeOwners.set(String(row.nativeId),key);
   }
  }
  for(const [key,list] of groups){if(list.length>1)issues.push({code:'duplicate-binding',key,ids:list.map(row=>row.id)});}
  return {ok:issues.length===0,checkedAt:this.now(),activeCount:active.length,groups:[...groups].map(([key,list])=>({key,count:list.length,rows:list.map(row=>({id:row.id,status:row.status,nativeId:row.nativeId||null,updatedAt:row.updatedAt||null}))})),issues};
 }
 run(provider,input,task,scope,options={}){
  const id=this.key(scope),before=this.pending.get(id)||Promise.resolve();
  const operation=(async()=>{await waitBefore(before,input.signal);return this.runLocked(provider,input,task,scope,options);})();
  const tail=Promise.allSettled([before,operation]).then(()=>{});this.pending.set(id,tail);void tail.then(()=>{if(this.pending.get(id)===tail)this.pending.delete(id);});return operation;
 }
 whenIdle(id,signal){return waitBefore(this.pending.get(id),signal);}
 async runLocked(provider,input,task,scope,{seed}={}){
  let row=this.get(scope);
  const activeRows=this.db.prepare("SELECT id,payload FROM durable_conversations WHERE role=? AND group_id=? AND status<>'retired'").all(scope.role,String(scope.groupId)).map(r=>JSON.parse(r.payload));
  if(activeRows.length>1)throw new Error('该群存在多个活动原生会话绑定，已停止；请检查维护记录，不会新建替代会话。');
  if(row.nativeId){
   const owner=this.db.prepare("SELECT id FROM durable_conversations WHERE role=? AND status<>'retired' AND json_extract(payload,'$.nativeId')=? AND id<>?").get(scope.role,String(row.nativeId),row.id);
   if(owner)throw new Error('该原生会话编号已绑定其他群，已停止；请检查维护记录。');
  }
  const lock=this.lease(row),controller=new AbortController();this.active.set(row.id,controller);
  const stop=()=>controller.abort(input.signal?.reason);input.signal?.addEventListener('abort',stop,{once:true});if(input.signal?.aborted)stop();let timer;
  try{
   if(row.status==='blocked')throw new Error('原生会话恢复已暂停：'+(row.reason||'请检查原会话；不会自动新建。'));
   if(row.nativeId&&row.storageRoot&&path.resolve(row.storageRoot)!==path.resolve(provider.home||provider.sessionStoreRoot||''))throw new Error('原生会话存储目录已改变，未新建替代会话。');
   const originalId=row.nativeId;row.status='restoring';this.put(row);
   const material=seed?await seed(scope,{binding:row,unread:sources=>this.unread(row,sources)}):'';
   const history=typeof material==='string'?material:material.text||'',sourceRefs=material.sources||[];this.assert(row);
   row.expiresAt=Math.min(row.expiresAt??Infinity,scope.expiresAt??Infinity,...sourceRefs.map(ref=>ref.expiresAt??Infinity));if(!Number.isFinite(row.expiresAt))row.expiresAt=null;
   row.sourceGroups=[...new Set([...(row.sourceGroups||[]),...sourceRefs,...(scope.historyDependencies||[])].map(ref=>typeof ref==='string'?ref:ref.groupId).filter(Boolean).map(String))];this.put(row);
   const deadline=Math.min(row.expiresAt??Infinity,scope.expiresAt??Infinity);if(Number.isFinite(deadline)){timer=setTimeout(()=>controller.abort(new Error('已加载资料到期，原生调用已中断。')),Math.min(Math.max(0,deadline-this.now()),2147483647));timer.unref?.();}
   const live=()=>{this.assert(row);if(controller.signal.aborted)throw controller.signal.reason;return true;};live();
   const result=await provider.run({...input,signal:controller.signal,onEvent:event=>{live();input.onEvent?.(event);},onProgress:value=>{live();input.onProgress?.(value);},onApproval:request=>live()?input.onApproval?.(request):false,onQuestion:request=>live()?input.onQuestion?.(request):null,sessionId:row.nativeId||undefined,persistentConversation:true,
    prompt:[`本轮渠道由终端核对：${scope.conversationId?'真实主人与'+scope.role+'的好友私聊；仅回复这位主人':'QQ群 '+scope.groupId+'；仅在本群回复'}。这是当前目的地，不能沿用上一轮渠道；其他历史仅作背景。`,history,input.prompt].filter(Boolean).join('\n\n'),
    ownedConversation:{role:scope.role,kind:input.mode,workspace:provider.cwd,materialized:Boolean(row.nativeId),title:String(scope.groupId)===this.data.mainGroupId?'QQ主群与本人私聊':'QQ群聊',
     assertCurrent:()=>this.assert(row),onNativeSession:id=>{
      const current=this.assert(row);if(typeof id!=='string'||!id||(originalId||current.nativeId)&&id!==(originalId||current.nativeId))throw new Error('原生接口返回不同会话编号，已停止。');
      row={...current,nativeId:id,storageRoot:provider.home||provider.sessionStoreRoot,status:'running'};this.put(row);
     },onTurnStarted:()=>{row={...this.assert(row),seeded:true,seedAt:row.seedAt||this.now(),seedReport:material.report||row.seedReport};this.put(row);this.acknowledge(row,sourceRefs);}}});
   this.assert(row);if(!row.nativeId||result.sessionId!==row.nativeId)throw new Error('没有取得已绑定的持久原生会话。');
   row={...this.assert(row),status:'idle',seeded:true,seedAt:row.seedAt||this.now(),managedCharacters:(row.managedCharacters||0)+(input.prompt?.length||0)+(history?.length||0)+(result.text?.length||0),expiresAt:Math.min(row.expiresAt??Infinity,scope.expiresAt??Infinity)};if(!Number.isFinite(row.expiresAt))row.expiresAt=null;if(result.contextWindowUsage)row.contextWindowUsage=result.contextWindowUsage;delete row.reason;this.put(row);return {...result,clientState:'terminal',persistentConversation:true};
  }catch(error){
   const current=this.read(row.id);if(current?.epoch===row.epoch&&current.status!=='retired'){
    // Account pauses or cancelled turns do not destroy a durable conversation.
    current.status=current.nativeId&&/会话.*(?:不存在|缺失|不同|目录)|active writer|not found|notFound|unable to resume|does not exist/i.test(String(error.message))?'blocked':current.nativeId?'idle':'allocated';
    current.reason=String(error.message||'本次调用未完成').slice(0,700);this.put(current);
   }throw error;
  }finally{clearTimeout(timer);input.signal?.removeEventListener('abort',stop);this.active.delete(row.id);lock.release();}
 }
}
