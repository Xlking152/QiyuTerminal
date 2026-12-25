import { createHash } from 'node:crypto';
import { renderExternalContent } from './onebot-message.mjs';
import { filterTaskRecords } from './task-records.mjs';

const terminal=new Set(['completed','failed','interrupted','cancelled','stopped','expired']);
const topic=row=>row?.topicId || 'default';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const has=(db,table)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
export function chatRecordSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_record_tombstones(project_id TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,
    source_message_id TEXT,deleted_at INTEGER NOT NULL,expires_at INTEGER,PRIMARY KEY(project_id,kind,id));`);
}
function markers(db,projectId,now) {
  return has(db,'chat_record_tombstones') ? db.prepare('SELECT kind,id,source_message_id,deleted_at FROM chat_record_tombstones WHERE project_id=? AND (expires_at IS NULL OR expires_at>?)').all(projectId,now) : [];
}
const sourceTimes=rows=>{const result=new Map();for(const row of rows)if(row.source_message_id)result.set(row.source_message_id,Math.max(result.get(row.source_message_id)||0,row.deleted_at));return result;};

/** Remove structured copies of a cleared QQ source, never arbitrary matching text. */
function scrub(value,sources,depth=0,receivedAt=Date.parse(value?.time || '') || 0) {
  if(!value || typeof value!=='object' || depth>8)return false;
  let changed=false;const removedMedia=new Set();
  const cleared=id=>sources.has(String(id))&&receivedAt<=sources.get(String(id));
  if(value.reply && cleared(value.reply.id)) {
    const collect=node=>{for(const media of node?.attachments || [])if(media.id)removedMedia.add(media.id);for(const key of ['forwards','nodes'])for(const child of node?.[key] || [])collect(child);};
    collect(value.reply);
    value.reply={id:value.reply.id,status:'cleared',text:'引用原消息已在本终端清理。'};changed=true;
  } else if(value.reply)changed=scrub(value.reply,sources,depth+1,receivedAt)||changed;
  for(const key of ['nodes','forwards'])for(const child of value[key] || []) {
    if(child.messageId && cleared(child.messageId)) {
      for(const media of child.attachments || [])if(media.id)removedMedia.add(media.id);
      for(const field of ['text','attachments','forwards','nodes','links','contextText'])delete child[field];
      child.text='此条原消息已在本终端清理。';child.status='cleared';changed=true;
    } else changed=scrub(child,sources,depth+1,receivedAt)||changed;
  }
  if(removedMedia.size && Array.isArray(value.attachments))value.attachments=value.attachments.filter(item=>!removedMedia.has(item.id));
  if(changed && Object.hasOwn(value,'contextText'))value.contextText=[value.text,renderExternalContent(value)].filter(Boolean).join('\n\n');
  return changed;
}
function prune(state,rows) {
  const removedMessages=new Set(rows.filter(row=>row.kind==='message').map(row=>row.id));
  const removedTranscripts=new Set(rows.filter(row=>row.kind==='transcript').map(row=>row.id));
  const removedRequests=new Set(rows.filter(row=>row.kind==='work-request').map(row=>row.id));
  const sources=sourceTimes(rows);
  const clean=room=>{
    if(!room)return;
    if(Array.isArray(room.workRequests))room.workRequests=room.workRequests.filter(row=>!removedRequests.has(row.id));
    if(Array.isArray(room.messages))room.messages=room.messages.filter(row=>!removedMessages.has(row.id)&&!sources.has(String(row.sourceMessageId)));
    for(const row of room.messages || [])scrub(row,sources);
    for(const mode of ['casual','work'])if(Array.isArray(room.transcripts?.[mode])) {
      room.transcripts[mode]=room.transcripts[mode].filter(row=>!removedTranscripts.has(`${topic(row)}:${mode}:${row.seq}`)&&!sources.has(String(row.sourceMessageId)));
      for(const row of room.transcripts[mode])scrub(row,sources);
    }
  };
  clean(state.onebot);for(const room of Object.values(state.onebot?.topicStates || {}))clean(room);
  for(const task of state.tasks || [])if(Array.isArray(task.handoff?.sources))task.handoff.sources=task.handoff.sources.filter(row=>!sources.has(String(row.sourceMessageId)));
  return state;
}
export function chatRecordOverlay(db,projectId,state,now) { const rows=markers(db,projectId,now);return rows.length?prune(state,rows):state; }
export function resetChatContexts(state) {
  state.sessions={};
  const reset=room=>{if(!room)return;room.sessions={casual:{},work:{}};room.discussionSessions={};room.contextVersions={};
    room.cursors={casual:{codex:0,dsh:0},work:{codex:0,dsh:0}};room.discussionCursors={codex:0,dsh:0};};
  reset(state.onebot);for(const room of Object.values(state.onebot?.topicStates || {}))reset(room);
}

export function planChatCleanup(db,projectId,{messageIds,topicId='default',now=Date.now()}={}) {
  if(!Array.isArray(messageIds)||!messageIds.length||messageIds.length>1000||messageIds.some(id=>typeof id!=='string'||!id||id.length>500))throw new Error('请选择当前话题中的聊天，单次最多1000条。');
  const rows=db.prepare("SELECT kind,id,payload,expires_at FROM records WHERE project_id=? AND kind IN ('message','transcript','task') AND (expires_at IS NULL OR expires_at>?) ORDER BY kind,id").all(projectId,now).map(row=>({...row,value:JSON.parse(row.payload)}));
  const requested=new Set(messageIds), seed=rows.filter(row=>row.kind==='message'&&requested.has(row.id)&&topic(row.value)===topicId);
  if(seed.length!==requested.size)throw new Error('所选聊天已改变或不属于当前话题，请刷新后重选。');
  const sources=new Set(seed.map(row=>row.value.sourceMessageId).filter(Boolean).map(String));
  const messages=rows.filter(row=>row.kind==='message'&&topic(row.value)===topicId&&(requested.has(row.id)||sources.has(String(row.value.sourceMessageId))));
  const transcripts=rows.filter(row=>row.kind==='transcript'&&topic(row.value)===topicId&&sources.has(String(row.value.sourceMessageId)));
  const tasks=rows.filter(row=>row.kind==='task'&&(sources.has(String(row.value.sourceMessageId))||messages.some(message=>message.value.taskId===row.id)));
  const busy=tasks.find(row=>!terminal.has(row.value.status));
  if(busy)throw new Error(`所选聊天的关联任务 ${busy.id} 仍等待完成或决定，请先结束该任务，再清理。`);
  const mediaIds=new Set(messages.flatMap(row=>(row.value.attachments || []).map(item=>item.id)).filter(Boolean));
  return {messages,transcripts,sources:[...sources],casualTasks:tasks.filter(row=>row.value.mode==='casual'),workTasks:tasks.filter(row=>row.value.mode==='work'),
    mediaCount:mediaIds.size,questionCount:sources.size+seed.filter(row=>!row.value.sourceMessageId).length,
    digest:hash({messages,transcripts,tasks})};
}

/** Used by live restore as well: current deletion markers override an old copy. */
export function pruneChatArchive(db,projectId,now) {
  const rows=markers(db,projectId,now);if(!rows.length)return;
  const gone=new Set(rows.map(row=>row.kind+'\0'+row.id)),sources=sourceTimes(rows);
  const remove=db.prepare('DELETE FROM records WHERE project_id=? AND kind=? AND id=?');
  const update=db.prepare('UPDATE records SET payload=? WHERE project_id=? AND kind=? AND id=?');
  for(const row of db.prepare('SELECT kind,id,payload FROM records WHERE project_id=?').all(projectId)) {
    const value=JSON.parse(row.payload);
    if(gone.has(row.kind+'\0'+row.id)||['message','transcript'].includes(row.kind)&&sources.has(String(value.sourceMessageId))){remove.run(projectId,row.kind,row.id);continue;}
    let changed=scrub(value,sources);
    if(row.kind==='task'&&Array.isArray(value.handoff?.sources)) {
      const before=value.handoff.sources.length;value.handoff.sources=value.handoff.sources.filter(item=>!sources.has(String(item.sourceMessageId)));changed ||= before!==value.handoff.sources.length;
    }
    if(changed)update.run(JSON.stringify(value),projectId,row.kind,row.id);
  }
}
export function deleteChatRecords(db,projectId,{messageIds,topicId,now,expectedDigest,resetContext=false}) {
  chatRecordSchema(db);db.exec('BEGIN IMMEDIATE');
  try {
    const plan=planChatCleanup(db,projectId,{messageIds,topicId,now});
    if(plan.digest!==expectedDigest)throw new Error('聊天内容或关联任务已变化，请重新预览。');
    const raw=JSON.parse(db.prepare('SELECT snapshot FROM projects WHERE project_id=?').get(projectId).snapshot);
    const marker=db.prepare('INSERT OR IGNORE INTO chat_record_tombstones(project_id,kind,id,source_message_id,deleted_at,expires_at) VALUES(?,?,?,?,?,?)');
    for(const row of [...plan.messages,...plan.transcripts]){
      marker.run(projectId,row.kind,row.id,String(row.value.sourceMessageId||'')||null,now,row.expires_at);
      for(const id of Array.isArray(row.value.qqMessageIds)?row.value.qqMessageIds:[])if(/^-?\d+$/.test(String(id)))marker.run(projectId,'qq-message',String(id),String(id),now,row.expires_at);
      if(/^[1-9]\d*$/.test(String(row.value.messageSeq||'')))marker.run(projectId,'qq-seq',String(row.value.messageSeq),null,now,row.expires_at);
    }
    // A casual invocation is one question and its replies. Retaining its full
    // prompt/output elsewhere would make clearing the chat merely cosmetic.
    for(const row of plan.casualTasks) {
      db.prepare('INSERT OR IGNORE INTO task_record_tombstones(project_id,task_id,source_message_id,deleted_at,expires_at) VALUES(?,?,?,?,?)').run(projectId,row.id,String(row.value.sourceMessageId||'')||null,now,row.expires_at);
      db.prepare('INSERT OR REPLACE INTO task_record_purges(project_id,task_id,purged_at,expires_at) VALUES(?,?,?,?)').run(projectId,row.id,now,row.expires_at);
      db.prepare('DELETE FROM task_record_log WHERE project_id=? AND task_id=?').run(projectId,row.id);
    }
    const deletedTasks=new Set(plan.casualTasks.map(row=>row.id));
    for(const row of db.prepare('SELECT kind,id,payload FROM records WHERE project_id=?').all(projectId)) {
      const value=JSON.parse(row.payload);
      if(row.kind==='task'&&deletedTasks.has(row.id)||deletedTasks.has(String(value.taskId||'')))db.prepare('DELETE FROM records WHERE project_id=? AND kind=? AND id=?').run(projectId,row.kind,row.id);
    }
    const taskMarkers=db.prepare('SELECT task_id,source_message_id FROM task_record_tombstones WHERE project_id=? AND (expires_at IS NULL OR expires_at>?)').all(projectId,now);
    const revision=Number(db.prepare('SELECT value FROM meta WHERE key=?').get(`taskRecordRevision:${projectId}`)?.value||0);
    const log=db.prepare(`SELECT l.payload FROM task_record_log l WHERE l.project_id=? AND (l.expires_at IS NULL OR l.expires_at>?)
      AND NOT EXISTS(SELECT 1 FROM task_record_purges p WHERE p.project_id=l.project_id AND p.task_id=l.task_id)
      ORDER BY l.deleted_at DESC LIMIT 100`).all(projectId,now).map(row=>JSON.parse(row.payload));
    filterTaskRecords(raw,taskMarkers,{revision,log});chatRecordOverlay(db,projectId,raw,now);pruneChatArchive(db,projectId,now);
    if(resetContext)resetChatContexts(raw);
    db.prepare('UPDATE projects SET snapshot=?,updated_at=? WHERE project_id=?').run(JSON.stringify(raw),now,projectId);
    db.exec('COMMIT');try{db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}catch{}
    return {messageCount:plan.messages.length,questionCount:plan.questionCount,casualTaskCount:plan.casualTasks.length};
  } catch(error) {try{db.exec('ROLLBACK');}catch{}throw error;}
}
