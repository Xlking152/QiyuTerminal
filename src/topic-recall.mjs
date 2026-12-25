import {createHash,randomUUID} from 'node:crypto';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const roles=['codex','dsh'];
const table='memory_topic_associations';
const available=db=>db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table);
const descriptor=chunk=>({id:chunk.id,sourceId:chunk.sourceId,version:chunk.sourceVersion,groupId:String(chunk.row.groupId||''),generation:chunk.row.generation??null,expiresAt:chunk.row.expiresAt??null,visibility:chunk.row.visibility??null});
const eligible=chunk=>!chunk.historical&&chunk.needsReview!=='unresolved-correction';
function usableChunks(chunks){
 const superseded=new Set(chunks.flatMap(chunk=>chunk.corrections||[]).filter(link=>['supersedes','retracts'].includes(link.type)).map(link=>link.targetId));
 return chunks.filter(chunk=>eligible(chunk)&&!superseded.has(chunk.sourceId));
}
export const topicVectorId=entry=>`topic-${entry.id}@${entry.version}`;

function schema(db){
 db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY,role TEXT NOT NULL,version INTEGER NOT NULL,deleted INTEGER NOT NULL,payload TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_topic_receipts(id TEXT PRIMARY KEY,digest TEXT NOT NULL,association_id TEXT NOT NULL,at INTEGER NOT NULL);`);
}

export function listTopics(db,role){
 if(!roles.includes(role)||!available(db))return [];
 return db.prepare(`SELECT payload FROM ${table} WHERE role=? AND deleted=0 ORDER BY id`).all(role).map(row=>JSON.parse(row.payload));
}

export function retireTopics(db,{now,recordId,role}){
 if(!available(db))return [];
 const rows=(role?[role]:roles).flatMap(key=>listTopics(db,key)).filter(entry=>
  entry.expiresAt!=null&&entry.expiresAt<=now||recordId&&entry.refs.some(ref=>ref.sourceId===recordId));
 if(!rows.length)return rows;
 db.exec('BEGIN IMMEDIATE');
 try{
  const remove=db.prepare(`UPDATE ${table} SET deleted=1,version=?,payload=? WHERE id=? AND version=? AND deleted=0`);
  for(const {id,role,version} of rows)remove.run(version+1,JSON.stringify({id,role,version:version+1}),id,version);
  db.exec('COMMIT');return rows;
 }catch(error){db.exec('ROLLBACK');throw error;}
}

// The scene is established by the host, and may be narrower than the owner's preview.
export function sceneAllows(row,{audience,conversationId,role,groupId}){
 if(audience==='owner-ui')return true;
 const origins=[row,...(row.sourceRefs||[])];
 if(origins.some(ref=>ref.privateRole&&(audience!=='qq'||!conversationId||ref.conversationId!==conversationId||ref.privateRole!==role)))return false;
 if(origins.some(ref=>ref.desktopRole&&(ref.desktopRole!==role||!(role==='codex'?audience==='desktop':audience==='home'))))return false;
 if(row.visibility==='source-private'&&!origins.some(ref=>ref.privateRole||ref.desktopRole)){
  if(row.origin==='codex-desktop'||row.origin==='codex-native-import')return audience==='desktop'&&role==='codex';
  if(row.origin==='dsh-desktop')return audience==='home'&&role==='dsh';
  return false;
 }
 return origins.every(ref=>!ref.groupId||String(ref.groupId)===String(groupId)||ref.portable===true||row.generalApproved===true);
}

export function topicScene(soul,scope){
 return String(scope.groupId)===String(soul.mainGroupId)&&soul.data.getGroup(String(scope.groupId))?.enabled&&(
  ['desktop','home','owner-ui'].includes(scope.audience)||
  scope.audience==='qq'&&String(scope.task?.requesterId)===String(soul.data.ownerId));
}

export function topicCandidates(soul,scope,chunks){
 if(!topicScene(soul,scope))return [];
 const current=new Map(usableChunks(chunks).filter(chunk=>sceneAllows(chunk.row,scope)).map(chunk=>[chunk.id,chunk]));
 return listTopics(soul.data.db,scope.role).filter(entry=>(entry.expiresAt==null||entry.expiresAt>soul.now())&&entry.refs.every(ref=>{
  const chunk=current.get(ref.id);return chunk&&digest(descriptor(chunk))===digest(ref);
 }));
}

export function topicVector(entry){
 const id=topicVectorId(entry);
 return {id,sourceId:'topic-'+entry.id,sourceVersion:entry.version,content:[entry.query,entry.title,...entry.aliases].join('\n'),spans:[],row:{id,expiresAt:entry.expiresAt}};
}

export function saveTopic(soul,input,preview,collection,currentScopeRevision){
 const {db,ownerId}=soul.data;
 soul.owner(ownerId);
 const {role,operation,id,expectedVersion,requestId}=input;
 if(!roles.includes(role)||!['save','remove'].includes(operation)||typeof requestId!=='string'||!/^[\w-]{1,120}$/.test(requestId))throw new Error('关联操作或编号无效。');
 schema(db);
 const receiptId=role+':'+requestId,requestHash=digest(input);
 db.exec('BEGIN IMMEDIATE');
 try{
  const receipt=db.prepare('SELECT * FROM memory_topic_receipts WHERE id=?').get(receiptId);
  if(receipt){
   if(receipt.digest!==requestHash)throw new Error('重复编号对应不同操作。');
   db.exec('COMMIT');return {id:receipt.association_id,changed:false};
  }
  const previous=id?db.prepare(`SELECT * FROM ${table} WHERE id=? AND role=? AND deleted=0`).get(id,role):null;
  if(id&&!previous||expectedVersion!==(previous?.version??0))throw new Error('关联已变化，请刷新后核对。');
  const now=soul.now();
  let entry;
  if(operation==='remove'){
   if(!previous)throw new Error('关联不存在。');
   entry={id,role,version:previous.version+1};
   db.prepare(`UPDATE ${table} SET version=?,deleted=1,payload=? WHERE id=?`).run(entry.version,JSON.stringify(entry),id);
  }else{
   const title=checkedText(soul,input.title,180);
   if(!Array.isArray(input.aliases)||input.aliases.length>8)throw new Error('最多填写八个话题别名。');
   const aliases=[...new Set(input.aliases)];
   const labels=aliases.map(alias=>checkedText(soul,alias,100));
   let query,refs;
   if(preview){
    const ids=input.chunkIds;
    if(!Array.isArray(ids)||!ids.length||ids.length>16||new Set(ids).size!==ids.length)throw new Error('请勾选一到十六个不同片段。');
    if(preview.role!==role||preview.expiresAt<=now||preview.scopeRevision!==currentScopeRevision)throw new Error('预览已失效，请重新核对。');
    query=checkedText(soul,preview.query,1200);
    refs=ids.map(chunkId=>{
     const item=preview.refs.get(chunkId);
     if(!item)throw new Error('只能保存这次预览中可关联的片段。');
     return item;
    });
   }else{
    if(!previous||input.previewId||input.chunkIds)throw new Error('请重新预览并勾选资料。');
    ({query,refs}=JSON.parse(previous.payload));
   }
   const current=new Map(usableChunks(collection.chunks).map(chunk=>[chunk.id,chunk]));
   if(refs.some(ref=>{
    const chunk=current.get(ref.id);
    return !chunk||digest(descriptor(chunk))!==digest(ref)||!collection.freshValidateChunk(chunk);
   }))throw new Error('选中资料的来源、版本或权限已变化，请重新预览。');
   const key=digest([role,query,title,labels,refs.map(ref=>ref.id).sort()]);
   const duplicate=listTopics(db,role).find(row=>row.key===key&&row.id!==id);
   if(duplicate&&previous)throw new Error('已有相同的关联。');
   if(!duplicate&&!previous&&listTopics(db,role).length>=200)throw new Error('本助手已保存 200 项关联，请先解除不需要的关联。');
   const expiresAt=Math.min(...refs.map(ref=>ref.expiresAt??Infinity));
   entry=duplicate||{id:id||randomUUID(),role,version:expectedVersion+1,query,title,aliases:labels,refs,key,expiresAt:Number.isFinite(expiresAt)?expiresAt:null,updatedAt:now};
   if(!duplicate)db.prepare(`INSERT INTO ${table} VALUES(?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,payload=excluded.payload`).run(entry.id,role,entry.version,JSON.stringify(entry));
  }
  db.prepare('INSERT INTO memory_topic_receipts VALUES(?,?,?,?)').run(receiptId,requestHash,entry.id,now);
  db.prepare('DELETE FROM memory_topic_receipts WHERE at<?').run(now-30*86400000);
  db.exec('COMMIT');
  return {id:entry.id,changed:!previous||entry.version!==previous.version};
 }catch(error){db.exec('ROLLBACK');throw error;}
}

function checkedText(soul,value,max){
 if(typeof value!=='string'||!value.trim()||value.trim().length>max)throw new Error(`话题线索须为 1–${max} 字。`);
 const checked=soul.policy.inspect(value.trim(),{context:'memory'});
 if(!checked.allowed||checked.text!==value.trim())throw new Error('话题线索未通过本机内容规则。');
 return checked.text;
}

export function topicPreviewReferences(chunks){
 return new Map(chunks.filter(eligible).map(chunk=>[chunk.id,descriptor(chunk)]));
}
