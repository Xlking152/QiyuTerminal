import {intersectRestoredRelations} from './memory-relations.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { backup } from 'node:sqlite';
import { verifyDataBackup, restoreDataBackup, containedPlainPath } from './backup-service.mjs';
import { openPrivateDatabase } from './sqlite-store.mjs';
import { DataService } from './data-service.mjs';
import { MemoryService } from './memory-service.mjs';
import { acquireRuntimeLock } from './runtime-lock.mjs';
import { writePrivateFileSync, protectPrivatePathSync } from './private-files.mjs';
import { filterTaskRecords } from './task-records.mjs';
import { chatRecordOverlay, pruneChatArchive } from './chat-records.mjs';

const targets = ['.local/databases','.local/media','.local/private-media','记忆资料/Codex/记忆.sqlite','记忆资料/DSH/记忆.sqlite'];
const journalFile = root => path.join(root,'.local','restore-journal.json');
const plain = (root,relative) => containedPlainPath(root,path.join(root,relative));
function tree(root,dir) {
  if (!fs.existsSync(dir)) return [];
  containedPlainPath(root,dir);
  return fs.readdirSync(dir,{withFileTypes:true}).flatMap(item => {
    const file = containedPlainPath(root,path.join(dir,item.name));
    if(item.isSymbolicLink()) throw new Error('恢复资料不能包含目录联接。');
    return item.isDirectory()?tree(root,file):item.isFile()?[file]:[];
  });
}
function fingerprint(root) {
  const hash = createHash('sha256');
  for(const relative of ['.local/databases','.local/media','.local/private-media','记忆资料/Codex','记忆资料/DSH']) for(const file of tree(root,plain(root,relative)).sort()) {
    const stat = fs.statSync(file); hash.update(JSON.stringify([path.relative(root,file),stat.size,stat.mtimeMs]));
  }
  return hash.digest('hex');
}
function sourceFingerprint(directory) { return createHash('sha256').update(fs.readFileSync(path.join(directory,'manifest.json'))).digest('hex'); }
function backupIdentity(directory) {
  const db=openPrivateDatabase(path.join(directory,'.local','databases','control.sqlite'),{readOnly:true});
  try { return JSON.parse(db.prepare("SELECT payload FROM settings WHERE key='identity'").get()?.payload || '{}'); }
  finally { db.close(); }
}
function expiredCount(directory, now) {
  let count=0;
  for(const file of tree(directory,path.join(directory,'.local','databases')).filter(file=>file.endsWith('.sqlite'))) {
    const db=openPrivateDatabase(file,{readOnly:true});
    try {
      for(const table of ['records','media_records']) if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) count+=Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE expires_at<=?`).get(now).n);
    } finally { db.close(); }
  }
  return count;
}
export async function previewLiveRestore({root,backupDir,ownerId,mainGroupId}) {
  const lock=acquireRuntimeLock(path.join(root,'.local','bridge.lock'));
  try {
    const directory=path.resolve(backupDir||''), result=await verifyDataBackup({backupDir:directory});
    const identity=backupIdentity(directory);
    if(identity.ownerId!==ownerId || identity.mainGroupId!==mainGroupId) throw new Error('备份的主人或主群归属不匹配，不能恢复到现用资料。');
    return { id:randomUUID(), backupDir:directory, sourceHash:sourceFingerprint(directory), currentHash:fingerprint(root),
      expiresAt:Date.now()+10*60000, counts:result.counts, expiredRows:expiredCount(directory,Date.now()),
      replaces:['备份内的聊天、工作及媒体快照','备份内的两位独立记忆资料'],
      preserves:['账号凭据与程序路径','当前安全规则、群开关及额度暂停','已用工作额度与去重账本','QQ及原生客户端历史、工作区产物'],
      warning:'恢复会替换现用记录，备份之后新增的资料将留在回滚副本中；原生会话、运行状态及执行授权失效。', verified:true };
  } finally { lock.release(); }
}

async function overlayControl(root,stage) {
  const current=openPrivateDatabase(path.join(root,'.local','databases','control.sqlite'),{readOnly:true});
  const restored=openPrivateDatabase(path.join(stage,'.local','databases','control.sqlite'));
  const has=(db,table)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  try {
    restored.exec('BEGIN IMMEDIATE');
    restored.exec('DELETE FROM settings');
    for(const row of current.prepare('SELECT key,payload FROM settings').all()) restored.prepare('INSERT INTO settings(key,payload) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload').run(row.key,row.payload);
    const currentGroups=current.prepare('SELECT id,kind,payload FROM groups').all(), known=new Set(currentGroups.map(row=>row.id));
    for(const row of restored.prepare('SELECT id,payload FROM groups').all()) if(!known.has(row.id)) {
      const value=JSON.parse(row.payload); value.enabled=false;value.chatEnabled=false;value.proactiveEnabled=false;
      restored.prepare('UPDATE groups SET payload=? WHERE id=?').run(JSON.stringify(value),row.id);
    }
    for(const row of currentGroups) restored.prepare('INSERT INTO groups(id,kind,payload) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,payload=excluded.payload').run(row.id,row.kind,row.payload);
    for(const table of ['work_runs','limit_notices','desktop_memory_sessions','memory_service_receipts','shared_memory_tombstones','desktop_memory_sources','role_library_sources','native_memory_imports','role_library_withdrawals','memory_topic_associations','memory_topic_receipts','natural_chat_deliveries']) if(has(current,table)) {
      if(!has(restored,table))restored.exec(current.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table).sql);
      if(table==='desktop_memory_sessions')for(const item of current.prepare('SELECT id,payload FROM desktop_memory_sessions').all()){const value=JSON.parse(item.payload);delete value.ticket;delete value.ticketExpiresAt;value.blocked=true;value.blockedReason='资料已恢复，请新开Codex对话。';restored.prepare('INSERT OR REPLACE INTO desktop_memory_sessions(id,payload) VALUES(?,?)').run(item.id,JSON.stringify(value));}if(table==='desktop_memory_sessions')continue;
      const columns=current.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name);
      const put=restored.prepare(`INSERT OR REPLACE INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`);
      for(const row of current.prepare(`SELECT * FROM ${table}`).all()){if(['desktop_memory_sources','role_library_sources'].includes(table)&&!row.deleted_at)continue;if(table==='role_library_withdrawals'){restored.prepare('INSERT INTO role_library_withdrawals(id,role,min_version,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET min_version=MAX(role_library_withdrawals.min_version,excluded.min_version),created_at=MAX(role_library_withdrawals.created_at,excluded.created_at)').run(row.id,row.role,row.min_version,row.created_at);continue;}put.run(...columns.map(key=>row[key]));}
    }
    if(has(restored,'grants')) restored.exec('DELETE FROM grants');
    if(has(restored,'qq_history_sync')) restored.exec('DELETE FROM qq_history_sync');
    // A restored native ID must never resume a context from before replacement.
    restored.exec(`CREATE TABLE IF NOT EXISTS native_archive_queue(session_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_retired(session_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_projects(scope TEXT PRIMARY KEY,payload TEXT NOT NULL);`);
    if(has(current,'native_retired'))for(const row of current.prepare('SELECT session_id,payload FROM native_retired').all())restored.prepare('INSERT OR IGNORE INTO native_retired(session_id,payload) VALUES(?,?)').run(row.session_id,row.payload);
    if(has(current,'native_archive_queue'))for(const row of current.prepare('SELECT session_id,payload FROM native_archive_queue').all())restored.prepare('INSERT OR IGNORE INTO native_archive_queue(session_id,payload) VALUES(?,?)').run(row.session_id,row.payload);
    for(const source of [current,restored]) if(has(source,'native_conversations')) {
      for(const raw of source.prepare('SELECT payload FROM native_conversations').all()) {
        const row=JSON.parse(raw.payload);if(!row.sessionId)continue;
        restored.prepare('INSERT OR IGNORE INTO native_archive_queue(session_id,payload) VALUES(?,?)').run(row.sessionId,JSON.stringify({role:row.role,groupId:row.groupId,projectId:row.projectId,kind:row.kind,sessionId:row.sessionId,reason:'资料已恢复',time:Date.now()}));
        restored.prepare('INSERT OR IGNORE INTO native_retired(session_id,payload) VALUES(?,?)').run(row.sessionId,JSON.stringify({role:row.role,reason:'资料已恢复',time:Date.now()}));
      }
    }
    if(has(restored,'native_conversations'))restored.exec('DELETE FROM native_conversations');
    restored.exec('CREATE TABLE IF NOT EXISTS durable_retired(id TEXT PRIMARY KEY,payload TEXT NOT NULL)');
    for(const source of [current,restored]){
      if(has(source,'durable_retired'))for(const row of source.prepare('SELECT id,payload FROM durable_retired').all())restored.prepare('INSERT OR IGNORE INTO durable_retired(id,payload) VALUES(?,?)').run(row.id,row.payload);
      if(has(source,'durable_conversations'))for(const raw of source.prepare('SELECT payload FROM durable_conversations').all()){
        const row=JSON.parse(raw.payload);row.status='retired';row.reason='资料已恢复';row.retiredAt=Date.now();row.cleanup=row.nativeId?'pending':'not-required';
        restored.prepare('INSERT OR REPLACE INTO durable_retired(id,payload) VALUES(?,?)').run(row.id+':'+row.epoch,JSON.stringify(row));
      }
    }
    if(has(restored,'durable_conversations'))restored.exec('DELETE FROM durable_conversations');
    if(has(restored,'durable_source_reads'))restored.exec('DELETE FROM durable_source_reads');
    restored.exec('DELETE FROM native_projects');
    if(has(current,'native_projects'))for(const row of current.prepare('SELECT scope,payload FROM native_projects').all())restored.prepare('INSERT INTO native_projects(scope,payload) VALUES(?,?)').run(row.scope,row.payload);
    restored.exec('COMMIT');
  } catch(error) { try{restored.exec('ROLLBACK');}catch{} throw error; }
  finally { current.close();restored.close(); }
  // A restored snapshot must not turn unseen current events into new requests.
  const source=path.join(root,'.local','databases');
  for(const file of tree(root,source).filter(file=>file.endsWith('.sqlite'))) {
    if(['control.sqlite','personal.sqlite'].includes(path.basename(file)))continue;
    const destination=path.join(stage,path.relative(root,file));
    if(!fs.existsSync(destination)) {
      fs.mkdirSync(path.dirname(destination),{recursive:true});const sourceDb=openPrivateDatabase(file,{readOnly:true});
      try{await backup(sourceDb,destination);}finally{sourceDb.close();}
      const empty=openPrivateDatabase(destination);
      try{for(const table of ['records','projects','task_record_log'])if(has(empty,table))empty.exec(`DELETE FROM ${table}`);}finally{empty.close();}
    }
    const a=openPrivateDatabase(file,{readOnly:true}),b=openPrivateDatabase(destination);
    try {
      if(!has(a,'seen')||!has(b,'seen'))continue;
      const put=b.prepare(`INSERT INTO seen(id,created_at,expires_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET created_at=MIN(seen.created_at,excluded.created_at),expires_at=CASE WHEN seen.expires_at IS NULL THEN excluded.expires_at WHEN excluded.expires_at IS NULL THEN seen.expires_at ELSE MIN(seen.expires_at,excluded.expires_at) END`);
      for(const row of a.prepare('SELECT id,created_at,expires_at FROM seen').all())put.run(row.id,row.created_at,row.expires_at);
      // Deletion markers and import ledgers are controls, not restorable history.
      for(const table of ['task_record_tombstones','task_record_log','task_record_purges','chat_record_tombstones','imports']) if(has(a,table)) {
        if(!has(b,table)) {
          const definition=a.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table).sql;
          b.exec(definition);
        }
        const columns=a.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name);
        const insert=b.prepare(`INSERT OR REPLACE INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`);
        for(const row of a.prepare(`SELECT * FROM ${table}`).all())insert.run(...columns.map(key=>row[key]));
      }
      if(has(b,'task_record_purges')&&has(b,'task_record_log'))b.exec('DELETE FROM task_record_log WHERE EXISTS (SELECT 1 FROM task_record_purges p WHERE p.project_id=task_record_log.project_id AND p.task_id=task_record_log.task_id)');
      if(b.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value==='temporary') {
        const next=Math.max(Number(a.prepare("SELECT value FROM meta WHERE key='generation'").get()?.value||0),Number(b.prepare("SELECT value FROM meta WHERE key='generation'").get()?.value||0))+1;
        b.prepare("UPDATE meta SET value=? WHERE key='generation'").run(String(next));
      }
    } finally {a.close();b.close();}
  }
}
function invalidateRestored(directory) {
  const files=tree(directory,path.join(directory,'.local','databases','groups')).filter(file=>file.endsWith('.sqlite'));
  for(const file of files) {
    const db=openPrivateDatabase(file);
    try {
      const kind=db.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value;
      if(kind==='temporary') { const generation=Number(db.prepare("SELECT value FROM meta WHERE key='generation'").get()?.value||0)+1; db.prepare("UPDATE meta SET value=? WHERE key='generation'").run(String(generation)); }
      for(const row of db.prepare('SELECT project_id,snapshot FROM projects').all()) {
        const state=JSON.parse(row.snapshot);
        const hasMarkers=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_record_tombstones'").get());
        if(hasMarkers) {
          const markers=db.prepare('SELECT task_id,source_message_id FROM task_record_tombstones WHERE project_id=? AND (expires_at IS NULL OR expires_at>?)').all(row.project_id,Date.now());
          filterTaskRecords(state,markers);
          const removed=new Set(markers.map(marker=>marker.task_id)),sources=new Set(markers.map(marker=>marker.source_message_id).filter(Boolean));
          for(const record of db.prepare('SELECT kind,id,payload FROM records WHERE project_id=?').all(row.project_id)) {
            const value=JSON.parse(record.payload);
            if(record.kind==='task'&&removed.has(record.id)||removed.has(String(value.taskId||''))||value.role!=='user'&&sources.has(String(value.sourceMessageId||'')))db.prepare('DELETE FROM records WHERE project_id=? AND kind=? AND id=?').run(row.project_id,record.kind,record.id);
          }
        }
        state.sessions={};
        for(const task of state.tasks||[]) {
          if(['running','queued','waiting','awaiting-approval'].includes(task.status)){task.status='interrupted';task.error='资料已恢复，需要重新确认剩余计划；不会自动运行。';if(task.workflow)task.workflow.state='interrupted';}
          if(task.workflow?.draft?.approvedAt){task.workflow.state='interrupted';task.status='interrupted';}
          for(const agent of Object.values(task.agents||{}))if(['running','waiting'].includes(agent.status))agent.status='interrupted';
          for(const stage of task.stages||[])if(['running','waiting','queued'].includes(stage.status))stage.status='interrupted';
          for(const output of task.outputs||[])if(output.delivery==='pending')output.delivery='unknown';
        }
        const reset=room=>{if(!room)return;room.sessions={casual:{},work:{}};room.discussionSessions={};room.cursors={casual:{codex:0,dsh:0},work:{codex:0,dsh:0}};room.discussionCursors={codex:0,dsh:0};room.contextVersions={};for(const session of room.sessionsInfo||[])if(['running','waiting'].includes(session.status))session.status='interrupted';};
        reset(state.onebot);for(const room of Object.values(state.onebot?.topicStates||{}))reset(room);
        chatRecordOverlay(db,row.project_id,state,Date.now());pruneChatArchive(db,row.project_id,Date.now());
        db.prepare('UPDATE projects SET snapshot=? WHERE project_id=?').run(JSON.stringify(state),row.project_id);
      }
      for(const row of db.prepare("SELECT project_id,kind,id,payload FROM records WHERE kind='task'").all()) {
        const task=JSON.parse(row.payload);
        if(['running','queued','waiting','awaiting-approval'].includes(task.status)||task.workflow?.draft?.approvedAt) {
          task.status='interrupted';task.error='资料已恢复，需要重新确认剩余计划；不会自动运行。';
          if(task.workflow)task.workflow.state='interrupted';
          db.prepare('UPDATE records SET payload=? WHERE project_id=? AND kind=? AND id=?').run(JSON.stringify(task),row.project_id,row.kind,row.id);
        }
      }
    } finally { db.close(); }
  }
}
function rollback(root,journal) {
  if(!/^[a-f0-9-]{36}$/.test(journal.id)||!Array.isArray(journal.operations)||journal.operations.some(op=>!targets.includes(op.relative)))throw new Error('恢复回滚清单无效，需要人工检查。');
  const base=plain(root,`.local/restore-rollback/${journal.id}`);
  for(const op of [...journal.operations].reverse()) {
    const target=plain(root,op.relative),previous=containedPlainPath(base,path.join(base,'previous',op.relative));
    if(fs.existsSync(previous)) {
      if(fs.existsSync(target)){const failed=containedPlainPath(base,path.join(base,'failed',op.relative));fs.mkdirSync(path.dirname(failed),{recursive:true});fs.renameSync(target,failed);}
      fs.mkdirSync(path.dirname(target),{recursive:true});fs.renameSync(previous,target);
    } else if(!op.hadOriginal&&fs.existsSync(target)) {
      const failed=containedPlainPath(base,path.join(base,'failed',op.relative));fs.mkdirSync(path.dirname(failed),{recursive:true});fs.renameSync(target,failed);
    } else if(op.hadOriginal&&!fs.existsSync(target)) throw new Error('无法找到完整的恢复前资料，已停止自动回滚。');
  }
  journal.rolledBack=true;writePrivateFileSync(journalFile(root),JSON.stringify(journal));
}
export function recoverPendingRestore(root) {
  const file=journalFile(root);if(!fs.existsSync(file))return false;
  const journal=JSON.parse(fs.readFileSync(file,'utf8'));if(journal.committed||journal.rolledBack)return false;
  const lock=acquireRuntimeLock(path.join(root,'.local','bridge.lock'));
  try {rollback(root,journal);return true;}finally{lock.release();}
}
/** Sensitive withdrawals supersede old backups, including revisions, without restoring execution. */
function overlayFormalWithdrawals(root,stage){
 const control=openPrivateDatabase(plain(stage,'.local/databases/control.sqlite'),{readOnly:true});let markers;
 try{markers=control.prepare("SELECT 1 FROM sqlite_master WHERE name='role_library_withdrawals'").get()?control.prepare('SELECT * FROM role_library_withdrawals').all():[];}finally{control.close();}
 for(const role of ['owner','codex','dsh']){
  const selected=markers.filter(row=>row.role===role);if(!selected.length)continue;
  const relative=role==='owner'?'.local/databases/personal.sqlite':`记忆资料/${role==='codex'?'Codex':'DSH'}/记忆.sqlite`,from=plain(root,relative),to=plain(stage,relative);if(!fs.existsSync(from)||!fs.existsSync(to))continue;
  const current=openPrivateDatabase(from,{readOnly:true}),restored=openPrivateDatabase(to),has=table=>Boolean(restored.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table));
  try{restored.exec('BEGIN IMMEDIATE');for(const marker of selected){
   if(marker.id==='legacy-personal'){
    const value=current.prepare('SELECT payload FROM profile WHERE id=1').get();if(value&&JSON.parse(value.payload).version>=marker.min_version)restored.prepare('INSERT OR REPLACE INTO profile(id,payload) VALUES(1,?)').run(value.payload);else{const previous=restored.prepare('SELECT payload FROM profile WHERE id=1').get();if(!previous||Number(JSON.parse(previous.payload).version||0)<marker.min_version)restored.prepare('INSERT OR REPLACE INTO profile(id,payload) VALUES(1,?)').run(JSON.stringify({text:'',version:marker.min_version,withdrawn:true}));}
    if(has('profile_history'))restored.prepare('DELETE FROM profile_history WHERE version<?').run(marker.min_version);
   }else{
    const value=current.prepare('SELECT id,version,payload FROM soul_cards WHERE id=?').get(marker.id);
    if(value&&value.version>=marker.min_version&&has('soul_cards'))restored.prepare('INSERT OR REPLACE INTO soul_cards(id,version,payload) VALUES(?,?,?)').run(value.id,value.version,value.payload);
    else if(has('soul_cards'))restored.prepare('DELETE FROM soul_cards WHERE id=? AND version<?').run(marker.id,marker.min_version);
    if(has('soul_card_revisions'))restored.prepare('DELETE FROM soul_card_revisions WHERE id=? AND version<?').run(marker.id,marker.min_version);
    if(has('soul_changes'))for(const raw of restored.prepare('SELECT id,payload FROM soul_changes').all()){const value=JSON.parse(raw.payload);if(value.targetId===marker.id&&value.expectedVersion<marker.min_version)restored.prepare('DELETE FROM soul_changes WHERE id=?').run(raw.id);}
   }
  }restored.exec('COMMIT');}catch(error){restored.exec('ROLLBACK');throw error;}finally{current.close();restored.close();}
 }
}
/** A backup can restore content, never older wider disclosure permissions. */
function overlayLibraryPermissions(root,stage){
 const relative='记忆资料/Codex/记忆.sqlite',from=plain(root,relative),to=plain(stage,relative);
 if(!fs.existsSync(to))return;
 if(!fs.existsSync(from)){
  const candidate=openPrivateDatabase(to,{readOnly:true});
  try{
   if(candidate.prepare("SELECT 1 FROM sqlite_schema WHERE name='qiyu_relations_v1'").get())
    throw new Error('缺少当前记忆库，无法核对关系撤回状态，已停止恢复。');
  }finally{candidate.close()}
  return;
 }
 const current=openPrivateDatabase(from,{readOnly:true}),restored=openPrivateDatabase(to),has=(db,table)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
 try{restored.exec('BEGIN IMMEDIATE');
  intersectRestoredRelations(current,restored);
  if(has(current,'role_memory_deletions')){
   if(!has(restored,'role_memory_deletions'))restored.exec('CREATE TABLE role_memory_deletions(id TEXT PRIMARY KEY,version INTEGER NOT NULL,created_at INTEGER NOT NULL)');
   for(const marker of current.prepare('SELECT * FROM role_memory_deletions').all())restored.prepare('INSERT OR REPLACE INTO role_memory_deletions(id,version,created_at) VALUES(?,?,?)').run(marker.id,marker.version,marker.created_at);
   for(const marker of restored.prepare('SELECT id FROM role_memory_deletions').all()){
    if(has(restored,'soul_entries'))restored.prepare("UPDATE soul_entries SET status='deleted',payload=? WHERE id=?").run(JSON.stringify({id:marker.id,role:'codex',deleted:true}),marker.id);
    if(has(restored,'soul_entry_revisions'))restored.prepare('DELETE FROM soul_entry_revisions WHERE id=?').run(marker.id);
    if(has(restored,'notes'))restored.prepare("UPDATE notes SET status='deleted',title='已删除',content='',sources='[]',persona_core=0 WHERE id=?").run(marker.id);
    if(has(restored,'revisions'))restored.prepare('DELETE FROM revisions WHERE note_id=?').run(marker.id);
   }
  }
  if(has(restored,'soul_entries'))for(const raw of restored.prepare("SELECT id,payload FROM soul_entries WHERE status='active'").all()){
   const value=JSON.parse(raw.payload),previous=has(current,'soul_entries')?current.prepare("SELECT payload FROM soul_entries WHERE id=? AND status='active'").get(raw.id):null,now=previous?JSON.parse(previous.payload):null;
   const same=now&&now.version===value.version&&now.content===value.content;
   if(!same||!now.generalApproval){delete value.generalApproval;if(value.portable)value.visibility='owner';}
   if(now?.visibility==='source-private')value.visibility='source-private';else if(now?.visibility==='owner')value.visibility='owner';else if(value.visibility==='general'&&!value.generalApproval)value.visibility='owner';
   restored.prepare('UPDATE soul_entries SET payload=? WHERE id=?').run(JSON.stringify(value),raw.id);
  }
  if(has(restored,'soul_cards'))for(const raw of restored.prepare('SELECT id,payload FROM soul_cards').all()){
   const value=JSON.parse(raw.payload),previous=has(current,'soul_cards')?current.prepare('SELECT payload FROM soul_cards WHERE id=?').get(raw.id):null,now=previous?JSON.parse(previous.payload):null;
   if(value.scope==='global'&&(!now||now.scope!=='global'||now.version!==value.version||now.content!==value.content)){value.scope='main';restored.prepare('UPDATE soul_cards SET payload=? WHERE id=?').run(JSON.stringify(value),raw.id);}
  }
  if(has(restored,'notes'))for(const row of restored.prepare('SELECT id,version,content,scope FROM notes').all()){
   const now=has(current,'notes')?current.prepare('SELECT * FROM notes WHERE id=?').get(row.id):null;
   if(row.scope==='global'&&(!now||!now.cross_group_approved||now.version!==row.version||now.content!==row.content))restored.prepare("UPDATE notes SET cross_group_approved=0 WHERE id=?").run(row.id);
   if(now&&!now.persona_core)restored.prepare('UPDATE notes SET persona_core=0 WHERE id=?').run(row.id);
  }
  restored.exec('COMMIT');
 }catch(error){restored.exec('ROLLBACK');throw error;}finally{current.close();restored.close();}
}

export async function commitLiveRestore({root,preview,ownerId,mainGroupId,closeCurrent=()=>{}}) {
  const lock=acquireRuntimeLock(path.join(root,'.local','bridge.lock'));let journal;
  try {
    if(!preview||!/^[a-f0-9-]{36}$/.test(preview.id)||preview.expiresAt<=Date.now()||preview.sourceHash!==sourceFingerprint(preview.backupDir)||preview.currentHash!==fingerprint(root))throw new Error('备份或现用资料已变化，请重新预览后确认恢复。');
    const identity=backupIdentity(preview.backupDir);if(identity.ownerId!==ownerId||identity.mainGroupId!==mainGroupId)throw new Error('备份归属不匹配。');
    // Validate before close/checkpoint changes the current SQLite file metadata.
    await closeCurrent();
    const stage=path.join(path.dirname(root),`${path.basename(root)}-restore-checks`,preview.id);
    const result=await restoreDataBackup({backupDir:preview.backupDir,destination:stage,liveRoot:root});
    // Older snapshots may predate a database. Preserve that unrepresented scope.
    for(const relative of ['.local/databases/personal.sqlite',...targets.filter(value=>value.endsWith('.sqlite'))]) {
      const destination=plain(stage,relative),source=plain(root,relative);
      if(!fs.existsSync(destination)&&fs.existsSync(source)) {
        fs.mkdirSync(path.dirname(destination),{recursive:true});const db=openPrivateDatabase(source,{readOnly:true});
        try{await backup(db,destination);}finally{db.close();}
      }
    }
    await overlayControl(root,stage);overlayFormalWithdrawals(root,stage);overlayLibraryPermissions(root,stage);invalidateRestored(stage);
    // Expiry is evaluated at restore time, without extending original timestamps.
    const data=new DataService({root:stage,ownerId,mainGroupId});
    try{data.cleanup();}finally{data.close();}
    const memory=new MemoryService({root:stage,ownerId,mainGroupId});
    try{memory.cleanup();}finally{memory.close();}
    fs.mkdirSync(path.join(stage,'.local','media'),{recursive:true});
    const base=plain(root,`.local/restore-rollback/${preview.id}`);fs.mkdirSync(base,{recursive:true});protectPrivatePathSync(base);
    journal={id:preview.id,startedAt:new Date().toISOString(),operations:[],committed:false,rolledBack:false};
    writePrivateFileSync(journalFile(root),JSON.stringify(journal));
    for(const relative of targets) {
      const source=containedPlainPath(stage,path.join(stage,relative));if(!fs.existsSync(source))continue;
      const target=plain(root,relative),previous=containedPlainPath(base,path.join(base,'previous',relative));
      const op={relative,hadOriginal:fs.existsSync(target)};journal.operations.push(op);writePrivateFileSync(journalFile(root),JSON.stringify(journal));
      if(op.hadOriginal){fs.mkdirSync(path.dirname(previous),{recursive:true});fs.renameSync(target,previous);}
      fs.mkdirSync(path.dirname(target),{recursive:true});fs.renameSync(source,target);
    }
    journal.committed=true;journal.finishedAt=new Date().toISOString();writePrivateFileSync(journalFile(root),JSON.stringify(journal));
    return {verified:true,restored:true,counts:result.counts,rollbackDirectory:base,detail:'现用资料已恢复；原生会话、运行与审批未恢复。原资料留在回滚副本，需你手动重新启动中转。'};
  } catch(error) {if(journal&&!journal.committed)rollback(root,journal);throw error;}
  finally{lock.release();}
}
