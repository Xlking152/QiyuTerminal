import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {managedMediaPath} from '../backup-service.mjs';
import {openPrivateDatabase,scopedDatabaseFile} from '../sqlite-store.mjs';
import {resetChatContexts} from '../chat-records.mjs';
import {invalidateConversationArchive} from '../conversation-archive.mjs';
import {acquireRuntimeLock} from '../runtime-lock.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function bindings(backend,groupId){
  const result=[],add=(store,c,busy=false)=>{if(store&&!store.closed&&store.groupId===groupId&&!result.some(row=>row.store===store))result.push({store,c,busy});};
  add(backend.store,backend.room?.coordinator);
  const chat=backend.room?.groupRuntime?.chats.get(groupId),work=backend.room?.groupRuntime?.works.get(groupId);
  add(chat?.store,chat?.coordinator,Boolean(chat?.job||chat?.active));add(work?.store,work?.coordinator,Boolean(work&&!work.coordinator));
  return result;
}
function assertIdle(backend,services,groupId){
  if(bindings(backend,groupId).some(row=>row.busy||row.c?.active||row.c?.casualActive||row.c?.getPendingRequests?.().length)||
    services.mediaAccess?.operations?.get(groupId)||[...(backend.room?.history?.detailJobs.keys()||[])].some(key=>key.startsWith(groupId+':')))
    throw new Error('本群仍有任务、审批或资源读取，请等待完成或停止后再删除媒体。');
}
function plan(backend,services,groupId,ids,privateChat){
  if(!Array.isArray(ids)||!ids.length||ids.length>100||ids.some(id=>typeof id!=='string'||!id||id.length>200))throw new Error('请选择本群媒体，单次最多100项。');
  const group=services.data.getGroup(groupId);if(!group)throw new Error('群配置不存在。');
  const db=privateChat?.store.db||services.data.db;
  const all=db.prepare('SELECT payload FROM media_records WHERE group_id=? ORDER BY id').all(groupId).map(row=>JSON.parse(row.payload));
  const selected=new Set(ids),available=all.filter(row=>row.status!=='deleted'||row.cleanupPending);
  if(ids.some(id=>!available.some(row=>row.id===id&&(row.expiresAt==null||row.expiresAt>backend.now()))))throw new Error('所选媒体已删除、到期或不属于当前群，请刷新。');
  // Deleting a video also removes its derived frames, never unrelated media.
  for(let changed=true;changed;){changed=false;for(const row of available)if(selected.has(row.sourceMediaId)&&!selected.has(row.id)){selected.add(row.id);changed=true;}}
  if(available.some(row=>selected.has(row.id)&&row.origin==='assistant-identity'))throw new Error('助手身份图片受保护，不能从媒体清理中删除；请先在身份卡解除绑定。');
  const media=available.filter(row=>selected.has(row.id)),files=[];
  for(const relative of new Set(media.map(row=>row.path).filter(Boolean))){
    const file=privateChat?privateChat.media.file(relative):managedMediaPath(backend.root,groupId,relative),stat=fs.existsSync(file)?fs.lstatSync(file):null;
    if(stat&&!stat.isFile())throw new Error('媒体路径不是普通文件，未删除。');
    files.push({relative,file,size:stat?.size||0,mtime:stat?.mtimeMs||0,shared:all.some(row=>!selected.has(row.id)&&row.path===relative)});
  }
  const stickers=db.prepare("SELECT media_id FROM stickers WHERE group_id=? ORDER BY id").all(groupId).filter(row=>selected.has(row.media_id)).length;
  return {media,files,stickers,generation:group.generation,digest:digest([group.generation,media,files,stickers]),
    bytes:files.filter(row=>!row.shared).reduce((sum,row)=>sum+row.size,0),shared:files.filter(row=>row.shared).length};
}
function scrub(value,ids){
  if(!value||typeof value!=='object')return false;let changed=false;
  if(ids.has(value.id)&&['image','video','audio','file'].includes(value.type)){
    for(const key of ['path','localPath','fetchSource','analysis','readStates'])if(Object.hasOwn(value,key))delete value[key];
    Object.assign(value,{path:null,status:'deleted',size:0,readStatus:'unread',canReadOnDemand:false,error:'本地媒体已由主人删除。'});changed=true;
  }
  for(const [key,child]of Object.entries(value))if(!['events','provenance','usage','fetchSource'].includes(key)&&child&&typeof child==='object')changed=scrub(child,ids)||changed;
  return changed;
}
function clearReferences(config,groupId,ids,privateChat){
  const file=privateChat?.store.file||scopedDatabaseFile(config,groupId),projects=new Set();if(!fs.existsSync(file))return projects;
  const db=openPrivateDatabase(file);
  try{db.exec('BEGIN IMMEDIATE');
    for(const row of db.prepare('SELECT project_id,kind,id,payload FROM records').all()){
      const value=JSON.parse(row.payload);if(scrub(value,ids))db.prepare('UPDATE records SET payload=? WHERE project_id=? AND kind=? AND id=?').run(JSON.stringify(value),row.project_id,row.kind,row.id);
    }
    for(const row of db.prepare('SELECT project_id,snapshot FROM projects').all()){
      projects.add(row.project_id);
      const value=JSON.parse(row.snapshot);scrub(value,ids);resetChatContexts(value);
      db.prepare('UPDATE projects SET snapshot=?,updated_at=? WHERE project_id=?').run(JSON.stringify(value),Date.now(),row.project_id);
    }
    db.exec('COMMIT');return projects;
  }catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}finally{db.close();}
}

/** Local owner UI only. No arbitrary paths, workspace deletion, or QQ deletion. */
export function manageMediaCleanup(backend,services,config,input,{privateChat}={}){
  const groupId=privateChat?config.onebot.groupId:String(input.groupId||'');
  if(groupId!==(backend.selectedGroupId||config.onebot.groupId))throw new Error('所选群已改变，请重新选择媒体。');
  if(privateChat){if(privateChat.coordinator?.active||privateChat.coordinator?.casualActive||privateChat.coordinator?.getPendingRequests?.().length||privateChat.media.operations)throw new Error('私聊还有任务、审批或媒体读取，请先停止。');}
  else assertIdle(backend,services,groupId);
  const lock=backend.room||privateChat?null:acquireRuntimeLock(path.join(config.dataDir,'bridge.lock'));
  try{
    const previews=backend.mediaCleanupPreviews ||= new Map();
    for(const [id,row]of previews)if(backend.now()-row.at>300000)previews.delete(id);
    if(input.action==='preview-media-delete'){
      const result=plan(backend,services,groupId,input.ids,privateChat),previewId=randomUUID();
      if(previews.size>=5)previews.delete(previews.keys().next().value);
      previews.set(previewId,{at:backend.now(),groupId,conversationId:privateChat?.store.conversationId||null,ids:[...input.ids],digest:result.digest});
      return {previewId,count:result.media.length,selectedCount:new Set(input.ids).size,bytes:result.bytes,sharedFiles:result.shared,stickers:result.stickers,
        items:result.media.map(row=>({id:row.id,name:row.filename||row.name||row.type,type:row.type}))};
    }
    const saved=previews.get(input.previewId);
    if(!saved||input.confirm!==true||saved.groupId!==groupId||saved.conversationId!==(privateChat?.store.conversationId||null))throw new Error('删除预览已失效，请重新选择。');
    const result=plan(backend,services,groupId,saved.ids,privateChat);
    if(result.digest!==saved.digest)throw new Error('媒体、文件或收藏已变化，请重新预览。');
    previews.delete(input.previewId);const ids=new Set(result.media.map(row=>row.id)),db=privateChat?.store.db||services.data.db;
    // Invalidate before removing bytes. Failure leaves a non-readable tombstone
    // with a retryable cleanup path, never a fresh deferred download.
    services.terminal.invalidate({groupId,...(privateChat?{role:privateChat.role}:{})});
    if(groupId===config.onebot.groupId)services.memoryHistory?.pause(config.onebot.ownerId);
    db.exec('BEGIN IMMEDIATE');
    try{for(const row of result.media){
      const tombstone={id:row.id,groupId,...(privateChat?{channel:'private',conversationId:privateChat.store.conversationId}:{}),messageId:row.messageId,type:row.type,filename:row.filename,createdAt:row.createdAt,expiresAt:row.expiresAt,
        status:'deleted',deletedAt:backend.now(),path:row.path||null,cleanupPending:true,readStatus:'unread',canReadOnDemand:false,error:'本地媒体已删除；文件清理待完成。'};
      db.prepare("UPDATE media_records SET status='deleted',payload=? WHERE id=? AND group_id=?").run(JSON.stringify(tombstone),row.id,groupId);
      db.prepare('DELETE FROM stickers WHERE media_id=? AND group_id=?').run(row.id,groupId);
    }db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
    const projects=clearReferences(config,groupId,ids,privateChat);
    for(const row of privateChat?[{store:privateChat.store,c:privateChat.coordinator}]:bindings(backend,groupId)){scrub(row.store.state,ids);resetChatContexts(row.store.state);row.c?row.c.save():row.store.save();projects.add(row.store.projectId);}
    for(const projectId of projects)invalidateConversationArchive(backend.root,{groupId,projectId});
    const failures=new Set();let freedBytes=0;
    for(const item of result.files)if(!item.shared)try{
      const file=privateChat?privateChat.media.file(item.relative):managedMediaPath(backend.root,groupId,item.relative);
      if(fs.existsSync(file)){fs.unlinkSync(file);freedBytes+=item.size;}
    }catch{failures.add(item.relative);}
    for(const row of result.media){
      const current=JSON.parse(db.prepare('SELECT payload FROM media_records WHERE id=? AND group_id=?').get(row.id,groupId).payload);
      if(!failures.has(row.path)){delete current.path;delete current.cleanupPending;current.error='本地媒体已由主人删除。';}
      else current.error='文件仍被占用或无法清理，请稍后重新删除。';
      db.prepare('UPDATE media_records SET payload=? WHERE id=? AND group_id=?').run(JSON.stringify(current),row.id,groupId);
    }
    backend.publish();return {deleted:result.media.length,freedBytes,sharedFiles:result.shared,failedFiles:failures.size};
  }finally{lock?.release();}
}
