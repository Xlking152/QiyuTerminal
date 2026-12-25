import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { protectPrivatePathSync } from './private-files.mjs';
import { taskRecordCanDelete, failedTaskRecord, compactTaskRecord, filterTaskRecords } from './task-records.mjs';
import { publicMessageDetails } from './project-view.mjs';
import { captureTaskArtifacts } from './task-artifact-cleanup.mjs';
import { chatRecordSchema, chatRecordOverlay, planChatCleanup, deleteChatRecords, resetChatContexts } from './chat-records.mjs';

const protectedDirectories = new Set();
const clone = value => JSON.parse(JSON.stringify(value));
const DAY = 86_400_000;
export const emptyScopedState = () => ({ version: 1, bindings: {}, sessions: {}, tasks: [], seen: [] });

export function openPrivateDatabase(file, { readOnly = false } = {}) {
  const target = path.resolve(file);
  let ancestor = target;
  for (;;) {
    if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink()) throw new Error('数据库路径不能包含目录联接或符号链接。');
    const parent = path.dirname(ancestor); if (parent === ancestor) break; ancestor = parent;
  }
  if (!readOnly) {
    const directory = path.dirname(target);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!protectedDirectories.has(directory)) {
      protectPrivatePathSync(directory);
      protectedDirectories.add(directory);
    }
  }
  const db = new DatabaseSync(target, { readOnly });
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  if (!readOnly) db.exec('PRAGMA secure_delete=ON; PRAGMA journal_mode=WAL;');
  return db;
}

export function scopedDatabaseFile(config, groupId = config.onebot?.groupId) {
  if (!/^[1-9]\d*$/.test(String(groupId || ''))) throw new Error('群数据库需要有效群编号。');
  return path.join(config.dataDir || path.join(config.projectRoot || config.root, '.local'), 'databases', 'groups',
    `${createHash('sha256').update(String(groupId)).digest('hex').slice(0, 32)}.sqlite`);
}
export function privateDatabaseFile(config,role){
  if(!['codex','dsh'].includes(role)||!/^[1-9]\d*$/.test(String(config.onebot?.ownerId||'')))throw new Error('私聊存储需要角色及真实主人。');
  return path.join(config.dataDir,'databases','private',role+'-'+createHash('sha256').update(config.onebot.ownerId).digest('hex').slice(0,24)+'.sqlite');
}

function projectId(config) {
  const workspace = path.resolve(config.workspace);
  return createHash('sha256').update(process.platform === 'win32' ? workspace.toLowerCase() : workspace).digest('hex').slice(0, 20);
}

function schema(db, { kind, generation, retentionDays }) {
  db.exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects(project_id TEXT PRIMARY KEY,snapshot TEXT NOT NULL,updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS records(project_id TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,expires_at INTEGER,PRIMARY KEY(project_id,kind,id));
    CREATE INDEX IF NOT EXISTS records_expiry ON records(expires_at);
    CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,expires_at INTEGER);
    CREATE TABLE IF NOT EXISTS imports(source TEXT PRIMARY KEY,created_at INTEGER NOT NULL);`);
  taskRecordSchema(db);
  chatRecordSchema(db);
  const put = db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)');
  put.run('kind', kind); put.run('generation', String(generation)); put.run('retentionDays', String(retentionDays));
  const storedKind = db.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value;
  if (storedKind !== kind) throw new Error('群数据库类型与配置不一致，已停止写入。');
  db.prepare("UPDATE meta SET value=? WHERE key='retentionDays'").run(String(retentionDays));
}

function taskRecordSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_record_tombstones(project_id TEXT NOT NULL,task_id TEXT NOT NULL,
    source_message_id TEXT,deleted_at INTEGER NOT NULL,expires_at INTEGER,PRIMARY KEY(project_id,task_id));
    CREATE TABLE IF NOT EXISTS task_record_log(project_id TEXT NOT NULL,task_id TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,expires_at INTEGER,payload TEXT NOT NULL,PRIMARY KEY(project_id,task_id));
    CREATE TABLE IF NOT EXISTS task_record_purges(project_id TEXT NOT NULL,task_id TEXT NOT NULL,
    purged_at INTEGER NOT NULL,expires_at INTEGER,PRIMARY KEY(project_id,task_id));`);
}
function hasTaskRecordSchema(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_record_tombstones'").get());
}
function taskRecordState(db, scopeId, now) {
  if (!hasTaskRecordSchema(db)) return { tombstones: [], revision: 0, log: [] };
  const purges = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_record_purges'").get());
  return {
    tombstones: db.prepare('SELECT task_id,source_message_id FROM task_record_tombstones WHERE project_id=? AND (expires_at IS NULL OR expires_at>?)').all(scopeId, now),
    revision: Number(db.prepare('SELECT value FROM meta WHERE key=?').get(`taskRecordRevision:${scopeId}`)?.value || 0),
    log: db.prepare(`SELECT l.payload FROM task_record_log l WHERE l.project_id=? AND (l.expires_at IS NULL OR l.expires_at>?)
      ${purges ? 'AND NOT EXISTS (SELECT 1 FROM task_record_purges p WHERE p.project_id=l.project_id AND p.task_id=l.task_id)' : ''}
      ORDER BY l.deleted_at DESC,l.rowid DESC LIMIT 100`).all(scopeId, now).map(row => JSON.parse(row.payload)),
  };
}
function taskRecordOverlay(db, scopeId, state, now) {
  const deletion = taskRecordState(db, scopeId, now);
  if (deletion.tombstones.length || deletion.revision || Object.hasOwn(state, 'taskRecordLog')) filterTaskRecords(state, deletion.tombstones, deletion);
  return chatRecordOverlay(db, scopeId, state, now);
}

function recordNow(value = Date.now) {
  const at = typeof value === 'function' ? value() : value;
  if (!Number.isFinite(at) || at < 0) throw new Error('任务清理时间无效。');
  return at;
}
function taskIds(value) {
  if (!Array.isArray(value) || value.length > 1000 || value.some(id => typeof id !== 'string' || !id || id.length > 4096)) throw new Error('请选择明确的任务编号。');
  return [...new Set(value)];
}
function deleteTaskRecords(db, { scopeId, ids, failedOnly = false, now, workspace }) {
  if (typeof failedOnly !== 'boolean' || ids === undefined && !failedOnly) throw new Error('请选择明确的任务编号或失败记录清理方式。');
  const project = db.prepare('SELECT snapshot FROM projects WHERE project_id=?').get(scopeId);
  if (!project) throw new Error('此项目没有可清理的任务记录。');
  const metadataKind = db.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value;
  const retentionDays = Number(db.prepare("SELECT value FROM meta WHERE key='retentionDays'").get()?.value || 30);
  const expiresAt = metadataKind === 'temporary' ? now + retentionDays * DAY : null;
  taskRecordSchema(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const raw = JSON.parse(db.prepare('SELECT snapshot FROM projects WHERE project_id=?').get(scopeId).snapshot);
    const tombstones = taskRecordState(db, scopeId, now);
    const existing = new Set(tombstones.tombstones.map(row => row.task_id));
    const rows = db.prepare('SELECT kind,id,payload,expires_at FROM records WHERE project_id=?').all(scopeId);
    const tasks = new Map(rows.filter(row => row.kind === 'task').map(row => {
      const value = JSON.parse(row.payload);
      if (Number.isFinite(row.expires_at)) value._expiresAt = row.expires_at;
      return [row.id, value];
    }));
    for (const task of raw.tasks || []) tasks.set(String(task.id), task);
    const requested = ids === undefined ? [...tasks.values()].filter(task => failedTaskRecord(task, now)).map(task => String(task.id)) : taskIds(ids);
    let alreadyDeletedCount = 0, skippedCount = 0;
    const selected = [];
    for (const id of requested) {
      if (existing.has(id)) { alreadyDeletedCount++; continue; }
      const task = tasks.get(id);
      if (!task) throw new Error('此任务不属于当前群或项目，或记录已不存在。');
      if (failedOnly && !failedTaskRecord(task, now)) { skippedCount++; continue; }
      if (!taskRecordCanDelete(task, now)) throw new Error('运行中或等待决定、审批的任务不能删除，请先停止任务。');
      selected.push(task);
    }
    const marker = db.prepare('INSERT OR IGNORE INTO task_record_tombstones(project_id,task_id,source_message_id,deleted_at,expires_at) VALUES(?,?,?,?,?)');
    const log = db.prepare('INSERT OR IGNORE INTO task_record_log(project_id,task_id,deleted_at,expires_at,payload) VALUES(?,?,?,?,?)');
    for (const task of selected) {
      marker.run(scopeId, task.id, typeof task.sourceMessageId === 'string' ? task.sourceMessageId : null, now, expiresAt);
      log.run(scopeId, task.id, now, expiresAt, JSON.stringify({ ...compactTaskRecord(task, { projectId: scopeId, now }),
        artifacts: workspace ? captureTaskArtifacts(task, workspace) : [] }));
    }
    if (selected.length) {
      db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(`taskRecordRevision:${scopeId}`, String(tombstones.revision + 1));
      db.prepare('DELETE FROM task_record_log WHERE project_id=? AND task_id NOT IN (SELECT task_id FROM task_record_log WHERE project_id=? ORDER BY deleted_at DESC,rowid DESC LIMIT 100)').run(scopeId, scopeId);
      const deletion = taskRecordState(db, scopeId, now);
      const gone = new Set(deletion.tombstones.map(row => row.task_id));
      const sourceIds = new Set(deletion.tombstones.map(row => row.source_message_id).filter(Boolean));
      const related = row => gone.has(String(row?.taskId || '')) || sourceIds.has(String(row?.sourceMessageId || ''));
      const remove = db.prepare('DELETE FROM records WHERE project_id=? AND kind=? AND id=?');
      const update = db.prepare('UPDATE records SET payload=? WHERE project_id=? AND kind=? AND id=?');
      for (const row of rows) {
        const value = JSON.parse(row.payload);
        if (row.kind === 'task' && gone.has(row.id) || row.kind === 'session' && gone.has(String(value.taskId || '')) ||
          ['message', 'transcript'].includes(row.kind) && value.role !== 'user' && related(value)) {
          if(row.kind==='message'){
            const nativeMarker=db.prepare('INSERT OR IGNORE INTO chat_record_tombstones(project_id,kind,id,source_message_id,deleted_at,expires_at) VALUES(?,?,?,?,?,?)');
            for(const id of Array.isArray(value.qqMessageIds)?value.qqMessageIds:[])if(/^-?\d+$/.test(String(id))&&Number.isSafeInteger(Number(id)))nativeMarker.run(scopeId,'qq-message',String(id),String(id),now,row.expires_at);
            if(/^[1-9]\d*$/.test(String(value.messageSeq||'')))nativeMarker.run(scopeId,'qq-seq',String(value.messageSeq),null,now,row.expires_at);
          }
          remove.run(scopeId, row.kind, row.id); continue;
        }
        if (row.kind === 'task' && Array.isArray(value.handoff?.sources)) {
          const clean = value.handoff.sources.filter(source => source.role === 'user' || !related(source));
          if (clean.length !== value.handoff.sources.length) { value.handoff.sources = clean; update.run(JSON.stringify(value), scopeId, row.kind, row.id); }
        }
      }
      filterTaskRecords(raw, deletion.tombstones, deletion);
      db.prepare('UPDATE projects SET snapshot=?,updated_at=? WHERE project_id=?').run(JSON.stringify(raw), now, scopeId);
    }
    const result = { deletedCount: selected.length, alreadyDeletedCount, skippedCount, taskRecordLog: taskRecordState(db, scopeId, now).log };
    db.exec('COMMIT');
    // Retire the WAL copy when readers allow it; a busy checkpoint must never
    // turn an already committed deletion into a reported failure or retry.
    if (selected.length) { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} }
    return result;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

const timestamp = (value, fallback) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value || ''); return Number.isFinite(parsed) ? parsed : fallback;
};
const rowTime = (value, fallback) => timestamp(value?.createdAt ?? value?.time ?? value?.startedAt ?? value?._storedAt, fallback);

function recover(state) {
  for (const task of state.tasks || []) {
    if (task.status === 'running') {
      task.status = 'interrupted'; task.error = '上次程序退出时任务尚未结束；不会自动重跑。';
      if (task.workflow) task.workflow.state = 'interrupted';
    }
    for (const output of task.outputs || []) if (output.delivery === 'pending') output.delivery = 'unknown';
    for (const agent of Object.values(task.agents || {})) if (['running', 'waiting'].includes(agent.status)) agent.status = 'interrupted';
  }
  for (const message of state.onebot?.messages || []) if (message.delivery === 'pending') message.delivery = 'unknown';
  for (const session of state.onebot?.sessionsInfo || []) if (['running', 'waiting'].includes(session.status)) session.status = 'interrupted';
  return state;
}

function resetSessions(room) {
  if (!room || typeof room !== 'object') return;
  room.sessions = { casual: {}, work: {} }; room.cursors = { casual: { codex: 0, dsh: 0 }, work: { codex: 0, dsh: 0 } };
  room.discussionSessions = {}; room.discussionCursors = { codex: 0, dsh: 0 };
}

function liveSnapshot(input, cutoff, now, { invalidateSessions = false, inPlace = false } = {}) {
  const state = inPlace ? input : clone(input);
  if (!Number.isFinite(cutoff)) return state;
  const live = row => rowTime(row, now) > cutoff && (!Number.isFinite(row?._expiresAt) || row._expiresAt > now);
  state.tasks = (state.tasks || []).filter(live);
  for (const task of state.tasks) if (Array.isArray(task.handoff?.sources)) task.handoff.sources = task.handoff.sources.filter(live);
  const cleanRoom = room => {
    if (!room) return;
    if (Array.isArray(room.messages)) room.messages = room.messages.filter(live);
    if (Array.isArray(room.workRequests)) room.workRequests = room.workRequests.filter(live);
    for (const mode of ['casual', 'work']) if (Array.isArray(room.transcripts?.[mode])) room.transcripts[mode] = room.transcripts[mode].filter(live);
    if (Array.isArray(room.sessionsInfo)) room.sessionsInfo = room.sessionsInfo.filter(live);
    // Topic identifiers remain stable for surviving messages, but their old
    // user-supplied titles are also temporary group data.
    if (Array.isArray(room.topics)) room.topics = room.topics.map(topic => live(topic) ? topic : {
      id: topic.id, title: '默认主题', createdAt: now, updatedAt: now,
    });
    if (invalidateSessions) resetSessions(room);
  };
  cleanRoom(state.onebot);
  for (const room of Object.values(state.onebot?.topicStates || {})) cleanRoom(room);
  return state;
}

function boundedState(state) {
  state.tasks = (state.tasks || []).slice(-100);
  state.seen = (state.seen || []).slice(-1000);
  const trimRoom = room => {
    if (!room) return;
    for (const mode of ['casual', 'work']) if (Array.isArray(room.transcripts?.[mode])) room.transcripts[mode] = room.transcripts[mode].slice(-200);
  };
  trimRoom(state.onebot);
  for (const room of Object.values(state.onebot?.topicStates || {})) trimRoom(room);
  if (Array.isArray(state.onebot?.messages)) state.onebot.messages = state.onebot.messages.slice(-600);
  if (Array.isArray(state.onebot?.sessionsInfo)) state.onebot.sessionsInfo = state.onebot.sessionsInfo.slice(-400);
  return state;
}

/** A bounded live state with append/upsert archives: missing view rows never delete history. */
export class SqliteScopedStore {
  constructor(config, { groupId = config.onebot?.groupId, kind = 'main', privateRole, generation = 0, retentionDays = 30, now = Date.now } = {}) {
    if (!['main', 'temporary','private'].includes(kind)) throw new Error('会话数据库类型无效。');
    if(kind==='private')generation=0; // Private archive lifetime is independent of a main-group reset.
    this.config = config; this.groupId = String(groupId); this.kind = kind; this.now = now;
    this.file = kind==='private'?privateDatabaseFile(config,privateRole):scopedDatabaseFile(config, groupId); this.projectId = projectId(config);
    if(kind==='private'){this.groupId=null;this.privateRole=privateRole;this.conversationId=`private:${privateRole}:${config.onebot.ownerId}`;}
    this.retentionDays = retentionDays; this.db = openPrivateDatabase(this.file);
    schema(this.db, { kind, generation, retentionDays });
    this.generation = Number(this.db.prepare("SELECT value FROM meta WHERE key='generation'").get().value);
    if (this.generation !== generation) { this.db.close(); throw new Error('群资料代次已更新，请重新打开该群。'); }
    const row = this.db.prepare('SELECT snapshot FROM projects WHERE project_id=?').get(this.projectId);
    const raw = row ? JSON.parse(row.snapshot) : emptyScopedState();
    const cutoff = kind === 'temporary' ? this.now() - retentionDays * DAY : -Infinity;
    const staleContext = kind === 'temporary' && Boolean(this.db.prepare('SELECT 1 FROM records WHERE expires_at<=? LIMIT 1').get(this.now()));
    this.state = taskRecordOverlay(this.db, this.projectId, recover(liveSnapshot(raw, cutoff, this.now(), { invalidateSessions: staleContext })), this.now());
    this.state.seen = this.db.prepare('SELECT id FROM seen WHERE expires_at IS NULL OR expires_at>? ORDER BY created_at DESC LIMIT 1000').all(this.now()).map(row => row.id);
  }
  _current() {
    if (this.closed) throw new Error('群数据库已关闭。');
    if (Number(this.db.prepare("SELECT value FROM meta WHERE key='generation'").get()?.value) !== this.generation) throw new Error('群资料已清理，旧任务不得写回。');
  }
  hasSnapshot() { this._current(); return Boolean(this.db.prepare('SELECT 1 FROM projects WHERE project_id=?').get(this.projectId)); }
  hasSeen(id) { this._current(); return Boolean(this.db.prepare('SELECT 1 FROM seen WHERE id=? AND (expires_at IS NULL OR expires_at>?)').get(String(id), this.now())); }
  importState(value) {
    this._current();
    if (value?.version !== 1 || !Array.isArray(value.tasks) || !Array.isArray(value.seen)) throw new Error('旧项目记录格式异常。');
    this.state = taskRecordOverlay(this.db, this.projectId, recover(clone(value)), this.now());
  }
  get expiresAt() { this._current(); return this.kind === 'temporary' ? this.db.prepare('SELECT MIN(MIN(expires_at,created_at+?)) AS expiry FROM records WHERE project_id=?').get(this.retentionDays * DAY, this.projectId)?.expiry ?? null : null; }
  imported(source) { return Boolean(this.db.prepare('SELECT 1 FROM imports WHERE source=?').get(source)); }
  markImported(source) { this.db.prepare('INSERT OR IGNORE INTO imports(source,created_at) VALUES(?,?)').run(source, this.now()); }
  save() {
    this._current(); const now = this.now();
    const expiry = time => this.kind === 'temporary' ? time + this.retentionDays * DAY : null;
    const record = this.db.prepare(`INSERT INTO records(project_id,kind,id,payload,created_at,expires_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(project_id,kind,id) DO UPDATE SET payload=excluded.payload,created_at=MIN(records.created_at,excluded.created_at),
      expires_at=CASE WHEN records.expires_at IS NULL THEN NULL ELSE MIN(records.expires_at,excluded.expires_at) END`);
    const archive = (kind, id, row) => { if (row.createdAt == null && row.time == null && row.startedAt == null) row._storedAt ??= now;
      const time = rowTime(row, now);
      const deadline = this.kind === 'temporary' ? Math.min(Number.isFinite(row._expiresAt) ? row._expiresAt : Infinity, expiry(time)) : null;
      if (deadline !== null) { row._expiresAt = deadline; if (deadline <= now) return; }
      record.run(this.projectId, kind, String(id), JSON.stringify(row), time, deadline); };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._current();
      taskRecordOverlay(this.db, this.projectId, this.state, now);
      for (const task of this.state.tasks || []) archive('task', task.id, task);
      for (const row of this.state.onebot?.messages || []) {
        archive('message', row.id, row);
        if(row.historySource?.kind==='qq-history'&&row.historySource.archiveOnly===true&&String(row.groupId)===this.groupId&&
          /^-?\d+$/.test(String(row.sourceMessageId||''))&&Number.isSafeInteger(Number(row.sourceMessageId))){
          const at=rowTime(row,now);
          if(this.kind!=='temporary'||at+this.retentionDays*DAY>now)this.markHistorySeen(row.sourceMessageId,at);
        }
      }
      for (const row of this.state.onebot?.workRequests || []) archive('work-request', row.id, row);
      for (const row of this.state.onebot?.topics || []) archive('topic', row.id, row);
      for (const row of this.state.onebot?.sessionsInfo || []) archive('session', `${row.role}:${row.mode}:${row.topicId}:${row.sessionId}`, row);
      const rooms = { ...(this.state.onebot?.topicStates || {}) };
      if (this.state.onebot) rooms[this.state.onebot.activeTopicId || 'default'] = this.state.onebot;
      for (const [topic, room] of Object.entries(rooms)) for (const mode of ['casual', 'work']) for (const row of room.transcripts?.[mode] || []) archive('transcript', `${topic}:${mode}:${row.seq}`, row);
      const seen = this.db.prepare('INSERT OR IGNORE INTO seen(id,created_at,expires_at) VALUES(?,?,?)');
      for (const id of this.state.seen || []) seen.run(id, now, expiry(now));
      const liveSeen = this.db.prepare('SELECT id FROM seen WHERE expires_at IS NULL OR expires_at>? ORDER BY created_at DESC LIMIT 1000').all(now).map(row => row.id);
      this.state.seen = [...new Set([...liveSeen, ...(this.state.seen || [])])].slice(-1000);
      if (this.kind === 'temporary') {
        // Coordinators retain live room/task references during provider calls.
        // Keep those objects attached while filtering expired rows in place.
        liveSnapshot(this.state, now - this.retentionDays * DAY, now, { inPlace: true });
      }
      boundedState(this.state);
      this.db.prepare('INSERT INTO projects(project_id,snapshot,updated_at) VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE SET snapshot=excluded.snapshot,updated_at=excluded.updated_at')
        .run(this.projectId, JSON.stringify(this.state), now);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  history({ kind = 'message', limit = 100, before = Infinity } = {}) {
    this._current(); const now = this.now();
    return this.db.prepare('SELECT payload FROM records WHERE project_id=? AND kind=? AND created_at<? AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at DESC,rowid DESC LIMIT ?')
      .all(this.projectId, kind, Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER, now, Math.max(1, Math.min(1000, Number(limit) || 100))).reverse().map(row => JSON.parse(row.payload));
  }
  qqHistoryIndex() {
    this._current();const now=this.now(),ids=new Set(),sequences=new Set(),blockedIds=new Set(),blockedSequences=new Set();let newestAt=0,anchor=null,deletedAt=0;
    const numeric=value=>/^-?\d+$/.test(String(value??''))&&Number.isSafeInteger(Number(value));
    const rows=this.db.prepare("SELECT id,created_at,json_extract(payload,'$.role') role,json_extract(payload,'$.sourceMessageId') source,json_extract(payload,'$.messageSeq') seq,json_extract(payload,'$.ingressRole') ingress,json_extract(payload,'$.qqMessageIds') aliases FROM records WHERE kind='message' AND (expires_at IS NULL OR expires_at>?)").all(now);
    for(const row of rows){
      newestAt=Math.max(newestAt,row.created_at);
      if(row.id.startsWith('qq:')&&numeric(row.id.slice(3)))ids.add(row.id.slice(3));
      if(row.role==='user'&&numeric(row.source)){ids.add(String(row.source));if(!anchor||row.created_at>anchor.timestamp)anchor={id:String(row.source),timestamp:row.created_at,seq:row.seq?String(row.seq):null,ingressRole:row.ingress||null};}
      if(row.seq!=null)sequences.add(String(row.seq));
      if(typeof row.aliases==='string'){const aliases=JSON.parse(row.aliases);if(Array.isArray(aliases))for(const id of aliases)if(numeric(id))ids.add(String(id));}
    }
    for(const row of this.db.prepare('SELECT kind,id,source_message_id,deleted_at FROM chat_record_tombstones WHERE expires_at IS NULL OR expires_at>?').all(now)){
      if(row.kind!=='work-request')deletedAt=Math.max(deletedAt,row.deleted_at);if(row.kind==='qq-seq')blockedSequences.add(row.id);
      if(numeric(row.source_message_id))blockedIds.add(String(row.source_message_id));
      if(row.id.startsWith('qq:')&&numeric(row.id.slice(3)))blockedIds.add(row.id.slice(3));
      if(row.kind==='qq-message'&&numeric(row.id))blockedIds.add(row.id);
    }
    return {ids,sequences,blockedIds,blockedSequences,newestAt,anchor,deletedAt};
  }
  markHistorySeen(id,timestamp) {
    this._current();this.db.prepare('INSERT OR IGNORE INTO seen(id,created_at,expires_at) VALUES(?,?,?)')
      .run('onebot:'+String(id),timestamp,this.kind==='temporary'?timestamp+this.retentionDays*DAY:null);
  }
  searchHistory(options = {}) {
    this._current();
    return searchScopedRecords(this.config, { ...options, groupId: this.groupId, projectId: this.projectId, now: this.now });
  }
  rejectWorkRequest(id){
    this._current();id=String(id);const request=this.state.onebot?.workRequests?.find(row=>row.id===id);
    if(!request){if(this.db.prepare("SELECT 1 FROM chat_record_tombstones WHERE project_id=? AND kind='work-request' AND id=?").get(this.projectId,id))return {removed:false};throw new Error('工作请求已不存在。');}
    if(request.status!=='pending')throw new Error('该请求已接受，不能作为待处理请求拒绝；请在工作页停止。');
    const now=this.now(),at=Date.parse(request.time),expiry=this.kind==='temporary'?Math.min(Number.isFinite(request._expiresAt)?request._expiresAt:Infinity,(Number.isFinite(at)?at:now)+this.retentionDays*DAY):null;
    const prune=state=>{chatRecordOverlay(this.db,this.projectId,state,now);if(state.onebot?.workRequests)state.onebot.workRequests=state.onebot.workRequests.filter(row=>row.id!==id);return state;};
    this.db.exec('BEGIN IMMEDIATE');
    try{
      this._current();this.db.prepare("INSERT OR IGNORE INTO chat_record_tombstones(project_id,kind,id,source_message_id,deleted_at,expires_at) VALUES(?,'work-request',?,NULL,?,?)").run(this.projectId,id,now,expiry);
      this.db.prepare("DELETE FROM records WHERE project_id=? AND kind='work-request' AND id=?").run(this.projectId,id);
      const row=this.db.prepare('SELECT snapshot FROM projects WHERE project_id=?').get(this.projectId);
      if(row){const state=prune(JSON.parse(row.snapshot));this.db.prepare('UPDATE projects SET snapshot=?,updated_at=? WHERE project_id=?').run(JSON.stringify(state),now,this.projectId);}
      this.db.exec('COMMIT');prune(this.state);return {removed:true};
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  deleteTaskRecords(ids, { failedOnly = false, now = this.now } = {}) {
    this._current();
    const at = recordNow(now);
    const result = deleteTaskRecords(this.db, { scopeId: this.projectId, ids, failedOnly, now: at, workspace: this.config.workspace });
    taskRecordOverlay(this.db, this.projectId, this.state, at);
    return result;
  }
  deleteTaskRecord(id, options) { return this.deleteTaskRecords([id], options); }
  compactTaskRecords(options = {}) { return this.deleteTaskRecords(undefined, { ...options, failedOnly: true }); }
  previewChatCleanup(options) { this._current(); return planChatCleanup(this.db,this.projectId,{...options,now:this.now()}); }
  deleteChatRecords(options) {
    this._current();
    const result=deleteChatRecords(this.db,this.projectId,{...options,now:this.now()});
    taskRecordOverlay(this.db,this.projectId,this.state,this.now());if(options.resetContext)resetChatContexts(this.state);return result;
  }
  purgeTaskRecordLogs(ids, { now = this.now } = {}) {
    this._current(); const at = recordNow(now), requested = taskIds(ids);
    taskRecordSchema(this.db);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const selected = taskRecordState(this.db,this.projectId,at).log.filter(row=>requested.includes(row.taskId));
      if (selected.length !== requested.length) throw new Error('简短日志已改变，请重新预览清理范围。');
      for(const row of selected) {
        const marker = this.db.prepare('SELECT expires_at FROM task_record_tombstones WHERE project_id=? AND task_id=?').get(this.projectId,row.taskId);
        if (!marker) throw new Error('任务删除标记缺失，未清除日志。');
        this.db.prepare('INSERT OR REPLACE INTO task_record_purges(project_id,task_id,purged_at,expires_at) VALUES(?,?,?,?)').run(this.projectId,row.taskId,at,marker.expires_at);
        this.db.prepare('DELETE FROM task_record_log WHERE project_id=? AND task_id=?').run(this.projectId,row.taskId);
      }
      // These summaries are UI-only. Their full task context was retired by
      // deleteTaskRecords already; removing them must not rotate the live pair.
      const raw = JSON.parse(this.db.prepare('SELECT snapshot FROM projects WHERE project_id=?').get(this.projectId).snapshot);
      taskRecordOverlay(this.db,this.projectId,raw,at);
      this.db.prepare('UPDATE projects SET snapshot=?,updated_at=? WHERE project_id=?').run(JSON.stringify(raw),at,this.projectId);
      this.db.exec('COMMIT');
      taskRecordOverlay(this.db,this.projectId,this.state,at);
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      return {purgedCount:selected.length};
    } catch(error) { try {this.db.exec('ROLLBACK');} catch {} throw error; }
  }
  close() { if (!this.closed) { this.db.close(); this.closed = true; } }
}

export const createScopedStore = (config, options) => new SqliteScopedStore(config, options);

const searchableKinds = new Set(['message', 'transcript', 'task', 'work-request']);
const publicString = (value, max = 24000) => typeof value === 'string' ? value.slice(0, max) + (value.length > max ? '\n[显示摘录已截断]' : '') : null;
function publicForward(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 3) return null;
  const result = {};
  for (const key of ['id', 'forwardId', 'originGroupId', 'senderId', 'senderName', 'name', 'time', 'status', 'error']) {
    if (typeof value[key] === 'string' || typeof value[key] === 'number') result[key] = String(value[key]).slice(0, 500);
  }
  for (const key of ['text', 'summary']) if (typeof value[key] === 'string') result[key] = publicString(value[key]);
  for (const key of ['nodes', 'forwards']) if (Array.isArray(value[key])) result[key] = value[key].slice(0, 100).map(node => publicForward(node, depth + 1)).filter(Boolean);
  return result;
}
/** Search never returns provider frames, raw prompts, memory bodies or tool arguments. */
function publicSearchRecord(value, kind) {
  const result = {};
  for (const key of ['id', 'role', 'senderId', 'senderName', 'topicId', 'taskId', 'sourceMessageId', 'mode', 'status', 'time', 'createdAt', 'startedAt', 'finishedAt']) {
    if (typeof value?.[key] === 'string' || typeof value?.[key] === 'number') result[key] = String(value[key]).slice(0, 500);
  }
  for (const key of kind === 'task' ? ['title', 'prompt'] : kind === 'work-request' ? ['goal', 'text'] : ['text']) {
    if (typeof value?.[key] === 'string') result[key] = publicString(value[key]);
  }
  if (kind === 'task' && Array.isArray(value.outputs)) result.outputs = value.outputs.slice(-30).map(output => ({ role: publicString(output.role, 100), text: publicString(output.text), ...publicMessageDetails(output) }));
  if (Array.isArray(value.forwards)) result.forwards = value.forwards.slice(0, 20).map(forward => publicForward(forward)).filter(Boolean);
  if (value.reply && typeof value.reply === 'object') result.reply = publicForward(value.reply);
  if(Array.isArray(value.links)) result.videoText=publicString(value.links.slice(0,2).map(link=>[link.title,link.description,link.text].filter(part=>typeof part==='string').join('\n')).join('\n\n'));
  return { ...result, ...publicMessageDetails(value) };
}

function searchTime(value, fallback, end = false) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00+08:00`) + (end ? DAY : 0) : Date.parse(value);
  if (!Number.isFinite(date)) throw new Error('搜索日期无效。');
  return date;
}

// Search complete public text, while returning bounded display excerpts. Never
// inspect arbitrary payload properties (private provider frames or prompts).
function matchesPublicText(value, kind, needle) {
  const contains = text => typeof text === 'string' && text.toLocaleLowerCase().includes(needle);
  if ((kind === 'task' ? ['title', 'prompt'] : kind === 'work-request' ? ['goal', 'text'] : ['text']).some(key => contains(value[key]))) return true;
  if (kind === 'task' && Array.isArray(value.outputs) && value.outputs.some(output => contains(output?.text))) return true;
  if(Array.isArray(value.links)&&value.links.some(link=>[link?.title,link?.description,link?.text].some(contains)))return true;
  let budget = 1000;
  const forwarded = (node, depth = 0) => {
    if (!node || depth > 8 || --budget < 0) return false;
    if (contains(node.text) || contains(node.summary)) return true;
    return [...(Array.isArray(node.nodes) ? node.nodes : []), ...(Array.isArray(node.forwards) ? node.forwards : [])].some(child => forwarded(child, depth + 1));
  };
  return forwarded(value.reply) || (Array.isArray(value.forwards) && value.forwards.some(node => forwarded(node)));
}

/** Search the append-only archives, including rows outside the bounded live view. */
export function searchScopedRecords(config, { groupId = config.onebot?.groupId, query = '', kind, projectId: scopeId,
  from, to, limit = 100, now = Date.now } = {}) {
  if (typeof query !== 'string' || query.length > 500) throw new Error('搜索关键词最多500字符。');
  if (kind && !searchableKinds.has(kind)) throw new Error('不支持的搜索记录类型。');
  if (scopeId && (typeof scopeId !== 'string' || !/^[a-f0-9]{20}$/.test(scopeId))) throw new Error('搜索项目范围无效。');
  const start = searchTime(from, 0), end = searchTime(to, Number.MAX_SAFE_INTEGER, true);
  if (start > end) throw new Error('搜索开始日期不能晚于结束日期。');
  const file = scopedDatabaseFile(config, groupId);
  if (!fs.existsSync(file)) return [];
  const db = openPrivateDatabase(file, { readOnly: true });
  try {
    const at = recordNow(now), args = [at, start, end], filters = ['(expires_at IS NULL OR expires_at>?)', 'created_at>=?', 'created_at<?'];
    if (kind) { filters.push('kind=?'); args.push(kind); }
    else filters.push("kind IN ('message','transcript','task','work-request')");
    if (scopeId) { filters.push('project_id=?'); args.push(scopeId); }
    const max = Math.max(1, Math.min(500, Number(limit) || 100)), needle = query.trim().toLocaleLowerCase();
    const matches = [];
    for (const row of db.prepare(`SELECT project_id,kind,id,payload,created_at FROM records WHERE ${filters.join(' AND ')} ORDER BY created_at DESC,rowid DESC`).iterate(...args)) {
      const value = JSON.parse(row.payload), record = publicSearchRecord(value, row.kind);
      const content = JSON.stringify(record).toLocaleLowerCase();
      if (needle && !content.includes(needle) && !matchesPublicText(value, row.kind, needle)) continue;
      matches.push({ groupId: String(groupId), projectId: row.project_id, kind: row.kind, id: row.id,
        createdAt: row.created_at, record, target: { groupId: String(groupId), projectId: row.project_id, topicId: record.topicId || null,
          messageId: row.kind === 'message' ? row.id : record.sourceMessageId || null, taskId: row.kind === 'task' ? row.id : record.taskId || null } });
      if (matches.length >= max) break;
    }
    return matches;
  } finally { db.close(); }
}

/** Drop stale attachment paths from surviving payloads and invalidate old writers. */
export function expireScopedMediaReferences(file, media = [], { now = Date.now() } = {}) {
  if (!fs.existsSync(file)) return { changed: false, generation: 0 };
  const ids = new Set(media.map(row => row.id)), paths = new Set(media.map(row => row.path).filter(Boolean));
  const clean = value => {
    if (!value || typeof value !== 'object') return false;
    let changed = false;
    if (Array.isArray(value.attachments)) for (const attachment of value.attachments) {
      // A prior process may have deleted the file/index before updating this
      // database. Its original expiry remains authoritative on the next pass.
      // IDs distinguish live references that happen to share the same bytes.
      const expired = attachment && (ids.has(attachment.id) || Number.isFinite(attachment.expiresAt) && attachment.expiresAt <= now ||
        !attachment.id && paths.has(attachment.path));
      if (expired && (attachment.path !== null || Object.hasOwn(attachment, 'localPath') || attachment.status !== 'expired' ||
        attachment.readStatus !== 'unread' || attachment.error !== '附件已到期清理。')) {
        attachment.path = null; delete attachment.localPath;
        attachment.status = 'expired'; attachment.readStatus = 'unread'; attachment.error = '附件已到期清理。'; changed = true;
      }
    }
    for (const [key, child] of Object.entries(value)) if (key !== 'attachments' && child && typeof child === 'object') {
      if (Array.isArray(child)) { for (const item of child) changed = clean(item) || changed; }
      else changed = clean(child) || changed;
    }
    return changed;
  };
  const db = openPrivateDatabase(file);
  try {
    let generation = Number(db.prepare("SELECT value FROM meta WHERE key='generation'").get()?.value || 0), changed = false;
    if (db.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value !== 'temporary') return { changed: false, generation };
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of db.prepare('SELECT project_id,kind,id,payload FROM records').all()) {
        const value = JSON.parse(row.payload);
        if (clean(value)) { db.prepare('UPDATE records SET payload=? WHERE project_id=? AND kind=? AND id=?').run(JSON.stringify(value), row.project_id, row.kind, row.id); changed = true; }
      }
      for (const row of db.prepare('SELECT project_id,snapshot FROM projects').all()) {
        const value = JSON.parse(row.snapshot);
        if (clean(value) || changed) { resetSessions(value.onebot); for (const room of Object.values(value.onebot?.topicStates || {})) resetSessions(room);
          db.prepare('UPDATE projects SET snapshot=?,updated_at=? WHERE project_id=?').run(JSON.stringify(value), now, row.project_id); changed = true; }
      }
      if (changed) { generation++; db.prepare("UPDATE meta SET value=? WHERE key='generation'").run(String(generation)); }
      db.exec('COMMIT'); return { changed, generation };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

export function hasScopedSnapshot(config, { groupId = config.onebot?.groupId } = {}) {
  const file = scopedDatabaseFile(config, groupId);
  if (!fs.existsSync(file)) return false;
  const db = openPrivateDatabase(file, { readOnly: true });
  try { return Boolean(db.prepare('SELECT 1 FROM projects WHERE project_id=?').get(projectId(config))); }
  finally { db.close(); }
}

export function readScopedState(config, { groupId = config.onebot?.groupId, kind = 'main', retentionDays, now = Date.now } = {}) {
  const file = scopedDatabaseFile(config, groupId);
  if (!fs.existsSync(file)) return emptyScopedState();
  const db = openPrivateDatabase(file, { readOnly: true });
  try {
    // Database metadata is authoritative: a caller omitting kind must never
    // turn a temporary database into an unfiltered permanent read.
    kind = db.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value || kind;
    if (kind === 'temporary') retentionDays ??= Number(db.prepare("SELECT value FROM meta WHERE key='retentionDays'").get()?.value || 30);
    const row = db.prepare('SELECT snapshot FROM projects WHERE project_id=?').get(projectId(config));
    const staleContext = kind === 'temporary' && Boolean(db.prepare('SELECT 1 FROM records WHERE expires_at<=? LIMIT 1').get(now()));
    const result = taskRecordOverlay(db, projectId(config), row ? liveSnapshot(JSON.parse(row.snapshot), kind === 'temporary' ? now() - retentionDays * DAY : -Infinity, now(), { invalidateSessions: staleContext }) : emptyScopedState(), now());
    result.seen = db.prepare('SELECT id FROM seen WHERE expires_at IS NULL OR expires_at>? ORDER BY created_at DESC LIMIT 1000').all(now()).map(item => item.id);
    return result;
  } finally { db.close(); }
}

/** Offline group navigation reads every owned project without creating files. */
export function readGroupStates(config, { groupId = config.onebot?.groupId, now = Date.now } = {}) {
  if (!/^[1-9]\d*$/.test(String(groupId || ''))) return [];
  const file = scopedDatabaseFile(config, groupId);
  if (!fs.existsSync(file)) return [];
  const db = openPrivateDatabase(file, { readOnly: true });
  try {
    const at = typeof now === 'function' ? now() : now;
    const kind = db.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value;
    const retentionDays = Number(db.prepare("SELECT value FROM meta WHERE key='retentionDays'").get()?.value || 30);
    const staleContext = kind === 'temporary' && Boolean(db.prepare('SELECT 1 FROM records WHERE expires_at<=? LIMIT 1').get(at));
    const seen = db.prepare('SELECT id FROM seen WHERE expires_at IS NULL OR expires_at>? ORDER BY created_at DESC LIMIT 1000').all(at).map(row => row.id);
    return db.prepare('SELECT project_id,snapshot FROM projects ORDER BY updated_at DESC,project_id').all().map(row => {
      const state = taskRecordOverlay(db, row.project_id, liveSnapshot(JSON.parse(row.snapshot), kind === 'temporary' ? at - retentionDays * DAY : -Infinity, at, { invalidateSessions: staleContext }), at);
      state.seen = [...seen];
      return { projectId: row.project_id, state };
    });
  } finally { db.close(); }
}

/** Purge only owned database rows; no recursive filesystem deletion or native history edits. */
export function cleanupScopedDatabase(file, { now = Date.now(), retentionDays = 30 } = {}) {
  if (!fs.existsSync(file)) return { changed: false, generation: 0, removed: 0 };
  const db = openPrivateDatabase(file);
  try {
    const kind = db.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value;
    const generation = Number(db.prepare("SELECT value FROM meta WHERE key='generation'").get()?.value || 0);
    if (kind !== 'temporary') return { changed: false, generation, removed: 0 };
    const taskSchema = hasTaskRecordSchema(db);
    if (taskSchema) taskRecordSchema(db);
    const chatSchema=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_record_tombstones'").get());
    db.prepare('UPDATE records SET expires_at=MIN(expires_at,created_at+?) WHERE expires_at IS NOT NULL').run(retentionDays * DAY);
    db.prepare('UPDATE seen SET expires_at=MIN(expires_at,created_at+?) WHERE expires_at IS NOT NULL').run(retentionDays * DAY);
    const expired = db.prepare('SELECT COUNT(*) AS count FROM records WHERE expires_at<=?').get(now).count;
    const seenExpired = db.prepare('SELECT COUNT(*) AS count FROM seen WHERE expires_at<=?').get(now).count;
    const deletionExpired = taskSchema ? db.prepare('SELECT COUNT(*) AS count FROM task_record_tombstones WHERE expires_at<=?').get(now).count +
      db.prepare('SELECT COUNT(*) AS count FROM task_record_log WHERE expires_at<=?').get(now).count +
      db.prepare('SELECT COUNT(*) AS count FROM task_record_purges WHERE expires_at<=?').get(now).count : 0;
    const chatExpired=chatSchema?db.prepare('SELECT COUNT(*) AS count FROM chat_record_tombstones WHERE expires_at<=?').get(now).count:0;
    if (!expired && !seenExpired && !deletionExpired && !chatExpired) return { changed: false, generation, removed: 0 };
    db.exec('BEGIN IMMEDIATE');
    try {
      const lockedGeneration = Number(db.prepare("SELECT value FROM meta WHERE key='generation'").get().value);
      if (lockedGeneration !== generation) {
        db.exec('ROLLBACK');
        return { changed: false, generation: lockedGeneration, removed: 0 };
      }
      let lastRemovedMarker = 0;
      for (const table of [chatSchema && 'chat_record_tombstones', taskSchema && 'task_record_tombstones'].filter(Boolean)) {
        const marker = db.prepare(`SELECT MAX(deleted_at) AS latest FROM ${table} WHERE expires_at<=?`).get(now);
        lastRemovedMarker = Math.max(lastRemovedMarker, marker.latest ?? 0);
      }
      db.prepare('DELETE FROM records WHERE expires_at<=?').run(now);
      db.prepare('DELETE FROM seen WHERE expires_at<=?').run(now);
      if (chatSchema) db.prepare('DELETE FROM chat_record_tombstones WHERE expires_at<=?').run(now);
      if (taskSchema) {
        db.prepare('DELETE FROM task_record_tombstones WHERE expires_at<=?').run(now);
        db.prepare('DELETE FROM task_record_log WHERE expires_at<=?').run(now);
        db.prepare('DELETE FROM task_record_purges WHERE expires_at<=?').run(now);
      }
      for (const row of db.prepare('SELECT project_id,snapshot FROM projects').all()) {
        const clean = taskRecordOverlay(db, row.project_id, liveSnapshot(JSON.parse(row.snapshot), now - retentionDays * DAY, now, { invalidateSessions: true }), now);
        clean.seen = db.prepare('SELECT id FROM seen WHERE expires_at IS NULL OR expires_at>? ORDER BY created_at DESC LIMIT 1000').all(now).map(item => item.id);
        db.prepare('UPDATE projects SET snapshot=?,updated_at=? WHERE project_id=?').run(JSON.stringify(clean), now, row.project_id);
      }
      // One row proves which generations were advanced solely by scheduled retention.
      // Keep the time of the latest discarded withdrawal marker, without message IDs or contents.
      db.exec('CREATE TABLE IF NOT EXISTS archive_retention_checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), first_generation INTEGER NOT NULL, last_generation INTEGER NOT NULL, cutoff INTEGER NOT NULL, last_removed_marker INTEGER NOT NULL)');
      const checkpoint = db.prepare('SELECT * FROM archive_retention_checkpoint WHERE id=1').get();
      const continuous = checkpoint?.last_generation === generation && checkpoint.cutoff <= now;
      const firstGeneration = continuous ? checkpoint.first_generation : generation;
      const lastWithdrawal = Math.max(lastRemovedMarker, continuous ? checkpoint.last_removed_marker : 0);
      db.prepare('INSERT OR REPLACE INTO archive_retention_checkpoint VALUES(1,?,?,?,?)').run(firstGeneration, generation + 1, now, lastWithdrawal);
      db.prepare("UPDATE meta SET value=? WHERE key='generation'").run(String(generation + 1));
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { changed: true, generation: generation + 1, removed: Number(expired + seenExpired + deletionExpired + chatExpired) };
  } finally { db.close(); }
}

/** Owner-controlled local mutations; callers hold bridge.lock or an idle live scope. */
export function deleteScopedTaskRecords(config, { groupId = config.onebot?.groupId, projectId: explicitProjectId, taskIds: ids, failedOnly = false, now = Date.now } = {}) {
  const scopeId = explicitProjectId ?? projectId(config);
  if (typeof scopeId !== 'string' || !/^[a-f0-9]{20}$/.test(scopeId)) throw new Error('任务记录需要明确的项目范围。');
  const file = scopedDatabaseFile(config, groupId);
  if (!fs.existsSync(file)) throw new Error('此群没有可清理的任务记录。');
  const db = openPrivateDatabase(file);
  try { return deleteTaskRecords(db, { scopeId, ids, failedOnly, now: recordNow(now) }); }
  finally { db.close(); }
}

/** Minimal proof for old import validation; raw human messages are never exempted by this helper. */
export function isScopedTaskRecordDeleted(config, { groupId = config.onebot?.groupId, projectId: explicitProjectId, taskId, sourceMessageId, now = Date.now } = {}) {
  const scopeId = explicitProjectId ?? projectId(config);
  if (typeof scopeId !== 'string' || !/^[a-f0-9]{20}$/.test(scopeId) || !taskId && !sourceMessageId) return false;
  const file = scopedDatabaseFile(config, groupId);
  if (!fs.existsSync(file)) return false;
  const db = openPrivateDatabase(file, { readOnly: true });
  try {
    if (!hasTaskRecordSchema(db)) return false;
    return Boolean(db.prepare('SELECT 1 FROM task_record_tombstones WHERE project_id=? AND (expires_at IS NULL OR expires_at>?) AND (task_id=? OR source_message_id=?) LIMIT 1')
      .get(scopeId, recordNow(now), taskId == null ? null : String(taskId), sourceMessageId == null ? null : String(sourceMessageId)));
  } finally { db.close(); }
}
