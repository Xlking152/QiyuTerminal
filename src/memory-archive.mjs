import {mayRecallEpisodes} from './memory-policy.mjs';
import {searchEvidence,evidenceAllowed,sourceAliases} from './retrieval-engine.mjs';
import {desktopSourceRows} from './desktop-memory-sources.mjs';
import {dshDesktopSourceRows} from './memory-broker/dsh-desktop-sources.mjs';
import {librarySourceRows} from './library-sources.mjs';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {openPrivateDatabase,scopedDatabaseFile} from './sqlite-store.mjs';
import {qqSpeakerLabel,qqAccountId} from './qq-identity.mjs';

export const memoryHash=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const has=(db,name)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
function hasSourceWithdrawal(db,ref) {
 if (!has(db,'chat_record_tombstones')) return false;
 if (ref.sourceMessageId && db.prepare('SELECT 1 FROM chat_record_tombstones WHERE source_message_id=? LIMIT 1').get(String(ref.sourceMessageId))) return true;
 const marker = db.prepare('SELECT 1 FROM chat_record_tombstones WHERE project_id=? AND kind=? AND id=?');
 return (ref.locations || []).some(location => marker.get(location.projectId,location.kind,location.id));
}
function visibleDetails(value,blocked,depth=0){
 if(!value||typeof value!=='object'||depth>5)return null;
 const source=String(value.id??value.messageId??'');
 if(blocked.has(source)||value.status==='cleared'||value.status==='expired')return {text:'[原资料已清理或到期]'};
 const details={};for(const key of ['text','senderName','senderId','timestamp'])if(typeof value[key]==='string'||typeof value[key]==='number')details[key]=value[key];
 if(value.attachments?.length)details.attachments=value.attachments.map(a=>({id:a.id,type:a.type,status:a.status,expiresAt:a.expiresAt,readStatus:a.readStatus})).slice(0,20);
 for(const key of ['nodes','forwards'])if(Array.isArray(value[key]))details[key]=value[key].slice(0,100).map(v=>visibleDetails(v,blocked,depth+1)).filter(Boolean);
 return details;
}
function retrievalDetails(value,depth=0){
 if(!value||typeof value!=='object')return null;if(depth>5)return {visibility:'owner'};
 const out={};for(const key of ['id','messageId','groupId','privateRole','conversationId','visibility','channel','message_type'])if(typeof value[key]==='string'||typeof value[key]==='number')out[key]=value[key];
 if(value.text&&!out.id&&!out.messageId)out.unknownSource=true;
 for(const key of ['nodes','forwards'])if(Array.isArray(value[key]))out[key]=value[key].slice(0,100).map(v=>retrievalDetails(v,depth+1));
 if(value.reply)out.reply=retrievalDetails(value.reply,depth+1);
 return out;
}

/** Reads the complete managed archive. No provider sessions, files or media URLs. */
export class MemoryArchive {
 constructor({config,data,policy,now=Date.now}){Object.assign(this,{config,data,policy,now});this.cache=new Map();data.db.exec(`CREATE TABLE IF NOT EXISTS memory_archive_index(group_id TEXT NOT NULL,id TEXT NOT NULL,fingerprint TEXT NOT NULL,created_at INTEGER NOT NULL,locations TEXT NOT NULL,PRIMARY KEY(group_id,id));CREATE INDEX IF NOT EXISTS memory_archive_time ON memory_archive_index(group_id,created_at);`);}
 load(groupId,{fresh=false,markersOnly=false,currentIds=null}={}){
  groupId=String(groupId);const group=this.data.getGroup(groupId);
  if(!group?.enabled)throw new Error('群已停用，不能读取历史记忆。');
  const file=scopedDatabaseFile(this.config,groupId);
  if(!fs.existsSync(file))return {groupId,generation:group.generation,rows:[],fingerprint:memoryHash([]),report:{records:0,duplicates:0,excluded:0,rawRecords:0}};
  const stats=[file,file+'-wal'].map(p=>{try{const s=fs.statSync(p);return [s.size,s.mtimeMs];}catch{return null;}});
  const stamp=memoryHash([stats,group.generation,this.policy.snapshot()]);const cached=this.cache.get(groupId);
  if(!currentIds&&!markersOnly&&!fresh&&cached?.stamp===stamp&&this.now()-cached.at<1000&&(!cached.value.expiresAt||cached.value.expiresAt>this.now()))return cached.value;
  const db=openPrivateDatabase(file,{readOnly:true});
  try{
   const now=this.now(),markers=has(db,'chat_record_tombstones')?db.prepare('SELECT project_id,kind,id,source_message_id FROM chat_record_tombstones WHERE expires_at IS NULL OR expires_at>?').all(now):[];
   const gone=new Set(markers.map(m=>[m.project_id,m.kind,m.id].join(':'))),blocked=new Set(markers.flatMap(m=>[m.source_message_id,m.kind==='qq-message'?m.id:null,m.id.startsWith('qq:')?m.id.slice(3):null]).filter(Boolean).map(String));
   const taskGone=has(db,'task_record_tombstones')?new Set(db.prepare('SELECT project_id,task_id FROM task_record_tombstones WHERE expires_at IS NULL OR expires_at>?').all(now).map(m=>m.project_id+':'+m.task_id)):new Set();
   if(markersOnly)return {redactionVersion:memoryHash([markers,[...taskGone],group.generation])};
   const restriction=currentIds?" AND (CAST(json_extract(payload,'$.sourceMessageId') AS TEXT) IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM json_each(payload,'$.qqMessageIds') WHERE CAST(value AS TEXT) IN (SELECT value FROM json_each(?))))":"";
   const requested=currentIds?JSON.stringify(currentIds.map(String)):'';
   const raw=db.prepare("SELECT project_id,kind,id,payload,created_at,expires_at FROM records WHERE kind IN ('message','transcript') AND (expires_at IS NULL OR expires_at>?)"+restriction+" ORDER BY CASE kind WHEN 'message' THEN 0 ELSE 1 END,created_at,project_id,id").all(now,...(currentIds?[requested,requested]:[]));
   const rows=[],canonical=new Map(),byContent=new Map();let excluded=0,duplicates=0;const exclusionReasons={};
   const exclude=reason=>{excluded++;exclusionReasons[reason]=(exclusionReasons[reason]||0)+1;};
   for(const record of raw){
    const value=JSON.parse(record.payload),sourceMessageId=String(value.sourceMessageId??''),role=value.role;
    if(gone.has([record.project_id,record.kind,record.id].join(':'))||blocked.has(sourceMessageId)||record.kind==='transcript'&&value.taskId&&taskGone.has(record.project_id+':'+value.taskId)){exclude('deleted');continue;}
    if(!['user','codex','dsh'].includes(role)){exclude('non-chat-role');continue;}
    if(value.groupId&&String(value.groupId)!==groupId){exclude('foreign-group');continue;}
    if(group.kind==='temporary'&&record.created_at+30*86400000<=now){exclude('expired');continue;}
    const imported=value.historySource?.kind==='qq-history';
    const memoryEligible=role==='user'||imported||value.delivery==='sent';
    const reply=visibleDetails(value.reply,blocked),forwards=(value.forwards||[]).map(v=>visibleDetails(v,blocked)).filter(Boolean);
    const text=[String(value.text||''),reply?'[引用记录]\n'+JSON.stringify(reply):'',forwards.length?'[转发记录]\n'+JSON.stringify(forwards):''].filter(Boolean).join('\n');
    if(!this.policy.inspect(text,{context:'memory'}).allowed){exclude('content-rule');continue;}
    const safe=this.policy.redact(text),bodyHash=memoryHash(safe),qqIds=(role==='user'?[sourceMessageId]:value.qqMessageIds||[]).filter(id=>/^-?\d+$/.test(String(id))).map(String);
    const signature=memoryHash([role,sourceMessageId,value.taskId||'',bodyHash]);
    const location={projectId:record.project_id,kind:record.kind,id:record.id,topicId:value.topicId||'default',mode:value.mode||record.id.split(':').at(-2)||'casual'};
    let key=qqIds.length?'qq:'+role+':'+qqIds[0]+':'+bodyHash:null;
    let existing=key?canonical.get(key):null;
    if(!existing&&record.kind==='transcript')existing=(byContent.get(signature)||[]).find(r=>r.locations.some(l=>l.kind==='message')&&Math.abs(r.createdAt-record.created_at)<120000);
    if(existing){existing.locations.push(location);existing.qqMessageIds=[...new Set([...existing.qqMessageIds,...qqIds])];existing.memoryEligible ||= memoryEligible;duplicates++;continue;}
    key ||= [record.project_id,record.kind,record.id].join(':');
    const expiry=group.kind==='temporary'?Math.min(record.expires_at??Infinity,record.created_at+30*86400000):record.expires_at;
    const row={id:'arc-'+memoryHash([groupId,key]).slice(0,28),groupId,generation:group.generation,role,userId:qqAccountId(value.userId),senderName:value.senderName||'',sourceMessageId,qqMessageIds:qqIds,
      text:safe,memoryEligible,createdAt:record.created_at,time:new Date(record.created_at).toISOString(),expiresAt:Number.isFinite(expiry)?expiry:null,locations:[location],attachments:(value.attachments||[]).map(a=>({id:a.id,type:a.type,status:a.status,readStatus:a.readStatus,expiresAt:a.expiresAt})),bodyHash};
    row.retrieval={reply:reply?{...reply,...retrievalDetails(value.reply)}:null,forwards:(value.forwards||[]).map(v=>retrievalDetails(v)),corrections:Array.isArray(value.corrections)?value.corrections:[]};
    row.readers=Array.isArray(value.observedRoles)?value.observedRoles.filter(r=>['codex','dsh'].includes(r)):[value.ingressRole,role!=='user'?role:null].filter(r=>['codex','dsh'].includes(r));
    row.fingerprint=memoryHash([row.id,row.bodyHash,row.userId,row.createdAt,row.attachments,row.generation]);rows.push(row);canonical.set(key,row);byContent.set(signature,[...(byContent.get(signature)||[]),row]);
   }
   rows.sort((a,b)=>a.createdAt-b.createdAt||a.id.localeCompare(b.id));
   for(const row of rows)row.fingerprint=memoryHash([row.id,row.bodyHash,row.userId,row.createdAt,row.attachments,row.generation,row.memoryEligible]);
   const value={groupId,generation:group.generation,rows,fingerprint:memoryHash(rows.map(r=>[r.id,r.fingerprint])),redactionVersion:memoryHash([markers,[...taskGone],group.generation]),expiresAt:Math.min(...rows.map(r=>r.expiresAt??Infinity)),
     report:{records:rows.length,memoryEligible:rows.filter(r=>r.memoryEligible).length,notPublished:rows.filter(r=>!r.memoryEligible).length,rawRecords:raw.length,duplicates,excluded,exclusionReasons,from:rows[0]?.time||null,to:rows.at(-1)?.time||null}};
   if(!currentIds)this.cache.set(groupId,{stamp,at:now,value});return value;
  }finally{db.close();}
 }
 source(row){return {...(row.libraryRole?{libraryRole:row.libraryRole,sourceKind:row.sourceKind}:{}),...(row.desktopRole?{desktopRole:row.desktopRole,origin:row.origin||(row.desktopRole==='dsh'?'dsh-desktop':'codex-desktop')}:{}),...(row.privateRole?{privateRole:row.privateRole,conversationId:row.conversationId}:{}),id:row.id,authorRole:row.role,authorId:row.userId||null,timeBasis:'stored-source-time',createdAt:row.createdAt,time:row.time,fingerprint:row.fingerprint,contentHash:memoryHash(row.text),sourceMessageId:row.sourceMessageId,locations:row.locations?.map(({projectId,kind,id})=>({projectId,kind,id})),groupId:row.groupId,generation:row.generation,expiresAt:row.expiresAt};}
 withdrawn(ref){
  if(ref.privateRole)return false;const file=scopedDatabaseFile(this.config,ref.groupId);if(!fs.existsSync(file))return false;
  const db=openPrivateDatabase(file,{readOnly:true});try{
   return hasSourceWithdrawal(db,ref);
  }finally{db.close();}
 }
 portableValid(refs,{approved=false}={}){return refs.every(ref=>{
  if(ref.privateRole||ref.desktopRole||ref.libraryRole||this.withdrawn(ref))return false;const group=this.data.getGroup(ref.groupId);if(!group||!approved&&!group.enabled||group.kind!=='temporary')return false;
  const row=this.load(ref.groupId).rows.find(row=>row.id===ref.id);
  return row?ref.contentHash?memoryHash(row.text)===ref.contentHash:row.fingerprint===ref.fingerprint:Number.isFinite(ref.expiresAt)&&ref.expiresAt<=this.now();
 });}
 recallAcross({role,targetGroupId,requesterId,query='',maxCharacters=4000}){
  if(!mayRecallEpisodes({data:this.data,targetGroupId,requesterId}))return {text:'',sources:[]};
  const groups=this.data.listGroups().filter(g=>g.enabled&&g.kind==='temporary'&&g.id!==String(targetGroupId));
  const rows=groups.flatMap(g=>this.sourcesFor({groupId:g.id,role,audience:'qq'}).filter(r=>r.readers?.includes(role)));
  const result=searchEvidence({rows,query,scope:{role,groupId:targetGroupId,home:String(targetGroupId)===String(this.config.onebot.groupId),allowedGroupIds:groups.map(g=>g.id),privateSignatures:this.privateSignatures?.(role)},budget:maxCharacters,now:this.now(),validate:r=>this.valid([this.source(r)],{groupId:r.groupId,generation:r.generation})});
  return {text:result.text,sources:result.rows.map(r=>this.source(r)),trace:result.trace};
 }

 buildIndex(groupId){const archive=this.load(groupId,{fresh:true}),db=this.data.db;db.exec('BEGIN IMMEDIATE');try{db.prepare('DELETE FROM memory_archive_index WHERE group_id=?').run(String(groupId));const insert=db.prepare('INSERT INTO memory_archive_index(group_id,id,fingerprint,created_at,locations) VALUES(?,?,?,?,?)');for(const row of archive.rows)insert.run(String(groupId),row.id,row.fingerprint,row.createdAt,JSON.stringify(row.locations));db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}return archive;}
 page(groupId,{before=Number.MAX_SAFE_INTEGER,limit=50}={}){const at=typeof before==='object'?Number(before?.createdAt):Number(before),cursorId=typeof before==='object'?String(before?.id||''):'';if(!Number.isFinite(at))throw new Error('历史分页游标无效。');const archive=this.load(groupId),rows=archive.rows.filter(r=>r.createdAt<at||r.createdAt===at&&cursorId&&r.id<cursorId).slice(-Math.min(100,Math.max(1,Number(limit)||50)));return {report:archive.report,rows:rows.map(r=>({id:r.id,role:r.role,time:r.time,text:this.render(r,12000),locations:r.locations})),nextBefore:rows.length?{createdAt:rows[0].createdAt,id:rows[0].id}:null};}
 sourcesFor({groupId,role,ids=[],projectId,topicId,mode,audience='qq',currentOnly=false,privateOnly=false}={}){
  if(currentOnly&&!ids.length)return [];
  const archive=privateOnly?{rows:[]}:this.load(groupId,{currentIds:currentOnly?ids:null});const requested=new Set(ids.map(String));
  const main=String(groupId)===String(this.config.onebot.groupId);
  const desktop=main&&['desktop','owner-ui'].includes(audience)&&role==='codex'?desktopSourceRows({data:this.data,policy:this.policy,role,ids:ids.length?ids:undefined,now:this.now()}):[];
  const dshDesktop=main&&role==='dsh'&&['desktop','home','owner-ui'].includes(audience)?dshDesktopSourceRows({data:this.data,policy:this.policy,ids:ids.length?ids:undefined,now:this.now()}):[];
  const library=!currentOnly&&ids.length?librarySourceRows({data:this.data,policy:this.policy,role,ids,now:this.now()}).filter(r=>r.groupId===String(groupId)&&(!this.validateLibrarySource||this.validateLibrarySource(r))):[];
  const rows=[...archive.rows,...desktop,...dshDesktop,...library,...((!currentOnly||privateOnly)&&main&&['codex','dsh'].includes(role)&&audience!=='desktop'?this.privateRows?.(role,currentOnly?ids:null)||[]:[])];
  const scope={role,groupId,audience,home:main||audience==='owner-ui',privateSignatures:this.privateSignatures?.(role)};
  const aliases=sourceAliases(rows);
  return rows.filter(r=>r.memoryEligible&&evidenceAllowed(r,scope,aliases,this.now())&&(!requested.size||requested.has(r.id)||requested.has(r.sourceMessageId)||r.qqMessageIds.some(x=>requested.has(x)))&&(!projectId||r.locations.some(l=>l.projectId===projectId&&(!topicId||l.topicId===topicId)&&(!mode||l.mode===mode))));
 }
 valid(sources,{groupId,generation}={}){
  if(!Array.isArray(sources)||!sources.length)return false;
  try{
   const archive=this.load(groupId);if(archive.generation!==generation)return false;
   const privateRoles=[...new Set(sources.map(s=>s.privateRole).filter(r=>['codex','dsh'].includes(r)))];
   const desktopIds=sources.filter(s=>s.desktopRole==='codex').map(s=>s.id);
   const dshDesktopIds=sources.filter(s=>s.desktopRole==='dsh').map(s=>s.id);
   const library=sources.flatMap(s=>s.libraryRole?librarySourceRows({data:this.data,policy:this.policy,role:s.libraryRole,ids:[s.id],now:this.now()}):[]).filter(r=>!this.validateLibrarySource||this.validateLibrarySource(r));
   const index=new Map([...archive.rows,...(desktopIds.length?desktopSourceRows({data:this.data,policy:this.policy,role:'codex',ids:desktopIds,now:this.now()}):[]),...(dshDesktopIds.length?dshDesktopSourceRows({data:this.data,policy:this.policy,ids:dshDesktopIds,now:this.now()}):[]),...library,...privateRoles.flatMap(role=>this.privateRows?.(role)||[])].filter(r=>r.memoryEligible).map(r=>[r.id,r]));
   return sources.every(s=>s.groupId===String(groupId)&&s.generation===generation&&index.get(s.id)?.fingerprint===s.fingerprint&&(!s.expiresAt||s.expiresAt>this.now()));
  }catch{return false;}
 }
 // This only classifies evidence already delivered to a Codex desktop chat.
 // An expired result never grants access to the source or its contents.
 desktopRetentionState(ref, sessionCreatedAt, retiredAt) {
  const now = this.now();
  if (!/^arc-[a-f0-9]{28}$/.test(ref.id) || ref.privateRole || ref.desktopRole || ref.libraryRole ||
      !Number.isSafeInteger(ref.createdAt) || ref.createdAt <= 0 || ref.expiresAt !== ref.createdAt + 30 * 86400000 ||
      !Number.isSafeInteger(ref.generation) || !ref.locations?.length || !Number.isSafeInteger(sessionCreatedAt)) return null;
  const group = this.data.getGroup(ref.groupId);
  if (!group?.enabled || group.historySince > Math.max(sessionCreatedAt, ref.createdAt)) return {blocked:'scope'};
  if (group.kind !== 'temporary') return null;
  const file = scopedDatabaseFile(this.config, ref.groupId);
  if (!fs.existsSync(file)) return null;
  const db = openPrivateDatabase(file, {readOnly:true});
  try {
   db.exec('BEGIN');
   const generation = Number(db.prepare("SELECT value FROM meta WHERE key='generation'").get()?.value);
   if (generation !== group.generation || ref.generation > generation) return null;
   const checkpoint = has(db,'archive_retention_checkpoint') ? db.prepare('SELECT * FROM archive_retention_checkpoint WHERE id=1').get() : null;
   const verifiedCleanup = checkpoint?.last_generation === generation && ref.generation >= checkpoint.first_generation && ref.generation < generation;
   if (ref.generation !== generation && !verifiedCleanup) return {blocked:'generation'};
   if (hasSourceWithdrawal(db,ref)) return {blocked:'withdrawal'};

   if (ref.expiresAt <= now) {
    const knownAt = Math.max(sessionCreatedAt, ref.createdAt, retiredAt ?? 0);
    if (verifiedCleanup && checkpoint.last_removed_marker >= knownAt) return null;
    if (ref.sourceMessageId && has(db,'task_record_tombstones') &&
        db.prepare('SELECT 1 FROM task_record_tombstones WHERE source_message_id=? LIMIT 1').get(String(ref.sourceMessageId))) return {blocked:'withdrawal'};
    const possibleRedaction = ['chat_record_tombstones','task_record_tombstones'].some(table =>
     has(db,table) && db.prepare(`SELECT 1 FROM ${table} WHERE deleted_at>=? LIMIT 1`).get(knownAt));
    // Inspect only retention and reference metadata, never the expired message body.
    const lookup = db.prepare(`SELECT created_at,expires_at,
       json_type(payload,'$.reply') AS reply, coalesce(json_array_length(payload,'$.forwards'),0) AS forwards
       FROM records WHERE project_id=? AND kind=? AND id=?`);
    const scheduled = ref.locations.every((location,index) => {
     if (!['message','transcript'].includes(location.kind)) return false;
     const row = lookup.get(location.projectId,location.kind,location.id);
     if (!row) return verifiedCleanup && checkpoint.cutoff >= ref.expiresAt && !possibleRedaction;
     const hasEmbeddedEvidence = row.reply === 'object' || row.forwards > 0;
     const scheduledExpiry = Math.min(row.expires_at ?? Infinity, row.created_at + 30 * 86400000);
     if (index === 0 && (row.created_at !== ref.createdAt || scheduledExpiry !== ref.expiresAt)) return false;
     return scheduledExpiry <= now && (!possibleRedaction || !hasEmbeddedEvidence);
    });
    return scheduled ? {expired:true} : null;
   }

   // Normal cleanup also changes the generation in fingerprints of surviving rows.
   if (!verifiedCleanup) return null;
   const archive = this.load(ref.groupId);
   const row = archive.rows.find(item => item.id === ref.id);
   if (archive.generation !== generation || !row?.memoryEligible || row.expiresAt !== ref.expiresAt) return null;
   const oldFingerprint = memoryHash([row.id,row.bodyHash,row.userId,row.createdAt,row.attachments,ref.generation,row.memoryEligible]);
   return oldFingerprint === ref.fingerprint ? {current:this.source(row)} : null;
  } finally { db.close(); }
 }
 render(row,max=6000){const who=row.sourceKind==='native'?'原生文件（原作者未单独核对）':row.desktopRole&&row.role==='user'?'本机主人':row.role==='user'?qqSpeakerLabel(row,this.config.onebot.ownerId):row.role==='codex'?'Codex':'DSH';const desktopLabel=row.desktopRole==='dsh'?'DSH桌面来源':'Codex桌面来源';return `[来源 ${row.id} · ${row.sourceKind==='native'?'Codex原生资料':row.sourceKind==='role-share'?'Codex明确分享的摘录':row.desktopRole?desktopLabel:row.privateRole?'本人私聊':'群 '+row.groupId} · ${who} · ${row.time}${row.desktopRole?' · 会话 '+row.sessionId+' · 回合 '+row.turnId+' · 来源v'+row.version:''}]${row.memoryEligible?'':'\n[仅本机记录，未确认公开，不进入模型共享背景]'}\n${row.desktopRole&&row.truncated?'[仅登记必要来源片段，不是完整桌面聊天]\n':''}${row.text.slice(0,max)}${row.text.length>max?'\n[本片段省略，原文仍在归档]':''}`;}
 recall({groupId,role,projectId,topicId,mode,audience='qq',query='',maxCharacters=4000}){
  const args={groupId,role,projectId,topicId,mode,audience},rows=this.sourcesFor(args);
  const result=searchEvidence({rows,query,scope:{role,groupId,audience,home:['desktop','home','owner-ui'].includes(audience)||String(groupId)===String(this.config.onebot.groupId)},budget:maxCharacters,now:this.now(),validate:row=>this.valid([this.source(row)],{groupId:row.groupId,generation:row.generation})});
  return {text:result.text,sources:result.rows.map(row=>this.source(row)),trace:result.trace};
 }
 batches(groupId,maxCharacters=12000){
  const archive=this.load(groupId),batches=[];let parts=[],length=0;
  const flush=()=>{if(parts.length){batches.push({id:memoryHash(parts.map(p=>[p.source.id,p.source.fingerprint,p.part,p.text])).slice(0,32),parts,text:parts.map(p=>p.text).join('\n\n'),sources:[...new Map(parts.map(p=>[p.source.id,p.source])).values()]});parts=[];length=0;}};
  for(const row of archive.rows.filter(row=>row.memoryEligible)){const full=this.render(row,Number.MAX_SAFE_INTEGER);for(let offset=0,part=0;offset<full.length;offset+=10000,part++){const text=`[片段 ${part+1}]\n`+full.slice(offset,offset+10000);if(length+text.length+2>maxCharacters)flush();parts.push({source:this.source(row),part,text});length+=text.length+2;}}flush();
  return {...archive,batches};
 }
}
