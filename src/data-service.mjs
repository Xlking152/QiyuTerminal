import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openPrivateDatabase, scopedDatabaseFile, cleanupScopedDatabase, searchScopedRecords, expireScopedMediaReferences } from './sqlite-store.mjs';
import { managedMediaPath, containedPlainPath, createDataBackup, restoreDataBackup } from './backup-service.mjs';
import { resolveExternalGroupWorkspace } from './external-workspace.mjs';
import { publicMediaRecord } from './media-store.mjs';
import { safeMediaSegment, publicQqSticker } from './qq-stickers.mjs';
export { openPrivateDatabase } from './sqlite-store.mjs';

const DAY = 86_400_000;
const numberId = value => /^[1-9]\d*$/.test(String(value || '')) && Number.isSafeInteger(Number(value));
export function shanghaiDay(time = Date.now()) {
  return new Date(time + 8 * 3600_000).toISOString().slice(0, 10);
}

export class DataService {
  constructor({ root, ownerId, mainGroupId, now = Date.now } = {}) {
    if (!root || !numberId(ownerId) || !numberId(mainGroupId)) throw new Error('数据服务需要有效的主人账号和主群配置。');
    this.root = path.resolve(root); this.ownerId = String(ownerId); this.mainGroupId = String(mainGroupId); this.now = now;
    this.dataDir = path.join(this.root, '.local');
    this.db = openPrivateDatabase(path.join(this.dataDir, 'databases', 'control.sqlite'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS groups(id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS qq_history_sync(group_id TEXT PRIMARY KEY,generation INTEGER NOT NULL,payload TEXT NOT NULL,expires_at INTEGER);
      CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,task_id TEXT NOT NULL,payload TEXT NOT NULL,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS work_runs(group_id TEXT NOT NULL,run_id TEXT NOT NULL,day TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(group_id,run_id));
      CREATE INDEX IF NOT EXISTS work_days ON work_runs(group_id,day);
      CREATE TABLE IF NOT EXISTS limit_notices(group_id TEXT NOT NULL,day TEXT NOT NULL,quota INTEGER NOT NULL,PRIMARY KEY(group_id,day,quota));
      CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY,kind TEXT NOT NULL,rule_id TEXT,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS media_records(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,message_id TEXT,
        type TEXT NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER,payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS media_group_time ON media_records(group_id,created_at);
      CREATE INDEX IF NOT EXISTS media_expiry ON media_records(expires_at);`);
    const identity = this.getSetting('identity');
    if (identity && (identity.ownerId !== this.ownerId || identity.mainGroupId !== this.mainGroupId)) {
      this.db.close(); throw new Error('主人账号或三人主群已改变，请先明确迁移个人资料与主群库。');
    }
    if (!identity) this.setSetting('identity', { ownerId: this.ownerId, mainGroupId: this.mainGroupId });
    const existing = this.getGroup(this.mainGroupId);
    if (existing && existing.kind !== 'main') throw new Error('主群与临时群配置冲突。');
    if (!existing) this.saveGroup({ id: this.mainGroupId, kind: 'main', name: '我们三人的小群' });
    if (this.getSetting('message-sync-version') !== 1) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const previous=this.db.prepare('SELECT id,payload FROM groups').all();
        this.setSetting('message-sync-rollback-v1',previous.map(row=>{const group=JSON.parse(row.payload);return {groupId:row.id,proactiveEnabled:group.proactiveEnabled,proactiveIntervalMinutes:group.proactiveIntervalMinutes??group.messageSyncIntervalMinutes??5,silenceMinutes:group.silenceMinutes??3};}));
        for (const row of previous) {
          const value = this.normalizeGroup(JSON.parse(row.payload));
          // The old main-group proactive flag was unused; its actual behavior was on.
          if(value.kind==='main')value.proactiveEnabled=true;
          this.db.prepare('UPDATE groups SET payload=? WHERE id=?').run(JSON.stringify(value), row.id);
        }
        this.setSetting('message-sync-version', 1); this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
  }
  normalizeGroup(input) {
    const value = { ...input, messageSyncIntervalMinutes: input.messageSyncIntervalMinutes ?? input.proactiveIntervalMinutes ?? 5 };
    delete value.proactiveIntervalMinutes; delete value.silenceMinutes; return value;
  }
  listGroups() { return this.db.prepare('SELECT payload FROM groups ORDER BY CASE kind WHEN \'main\' THEN 0 ELSE 1 END,id').all().map(row => this.normalizeGroup(JSON.parse(row.payload))); }
  getGroup(id) { const row = this.db.prepare('SELECT payload FROM groups WHERE id=?').get(String(id)); return row ? this.normalizeGroup(JSON.parse(row.payload)) : null; }
  saveGroup(input = {}) {
    const id = String(input.id || ''); if (!numberId(id)) throw new Error('请输入有效群号。');
    const old = this.getGroup(id);
    const kind = id === this.mainGroupId ? 'main' : 'temporary';
    if (input.kind && input.kind !== kind) throw new Error('三人主群固定，其他群必须是临时群。');
    const value = { id, kind, name: kind === 'main' ? '我们三人的小群' : '临时群', enabled: true, chatEnabled: true,
      proactiveEnabled: true, workDailyLimit: 10, messageSyncIntervalMinutes: 5,
      retentionDays: 30, generation: 0, ...old };
    if (input.messageSyncIntervalMinutes === undefined && input.proactiveIntervalMinutes !== undefined) input = { ...input, messageSyncIntervalMinutes: input.proactiveIntervalMinutes };
    for (const key of ['name', 'enabled', 'chatEnabled', 'proactiveEnabled', 'workDailyLimit', 'messageSyncIntervalMinutes', 'retentionDays']) if (Object.hasOwn(input, key)) value[key] = input[key];
    value.name = String(value.name || '').trim().slice(0, 80) || (kind === 'main' ? '我们三人的小群' : '临时群');
    for (const key of ['enabled', 'chatEnabled', 'proactiveEnabled']) if (typeof value[key] !== 'boolean') throw new Error('群开关必须为布尔值。');
    if (!Number.isSafeInteger(value.workDailyLimit) || value.workDailyLimit < 0) throw new Error('每日任务上限必须为非负整数。');
    if (!Number.isFinite(value.messageSyncIntervalMinutes) || value.messageSyncIntervalMinutes < 1 || value.messageSyncIntervalMinutes > 1440) throw new Error('普通消息合并同步间隔需要在1–1440分钟之间。');
    if (value.retentionDays !== 30) throw new Error('临时群资料固定逐条保留30天。');
    if (kind === 'temporary' && old && old.retentionDays !== value.retentionDays) {
      const file = scopedDatabaseFile({ dataDir: this.dataDir }, id);
      const result = cleanupScopedDatabase(file, { now: this.now(), retentionDays: value.retentionDays });
      value.generation = Math.max(value.generation, result.generation);
      if (result.changed) this.db.prepare('DELETE FROM grants WHERE group_id=?').run(id);
      if (fs.existsSync(file)) {
        const db = openPrivateDatabase(file);
        try { db.prepare("UPDATE meta SET value=? WHERE key='retentionDays'").run(String(value.retentionDays)); }
        finally { db.close(); }
      }
    }
    value.updatedAt = this.now(); value.createdAt ??= value.updatedAt;
    value.historySince ??= value.createdAt;
    if (old && !old.enabled && value.enabled) value.historySince = value.updatedAt;
    this.db.prepare('INSERT INTO groups(id,kind,payload) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(id, kind, JSON.stringify(value));
    return value;
  }
  externalPaused() { return this.getSetting('externalPaused', false) === true; }
  setExternalPaused(value) { if (typeof value !== 'boolean') throw new Error('暂停状态无效。'); this.setSetting('externalPaused', value); return value; }
  getSetting(key, fallback = null) { const row = this.db.prepare('SELECT payload FROM settings WHERE key=?').get(key); return row ? JSON.parse(row.payload) : fallback; }
  setSetting(key, value) { this.db.prepare('INSERT INTO settings(key,payload) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload').run(key, JSON.stringify(value)); return value; }
  getHistorySync(groupId) {
    const group=this.getGroup(groupId);if(!group)return null;
    const row=this.db.prepare('SELECT payload,generation,expires_at FROM qq_history_sync WHERE group_id=?').get(String(groupId));
    if(!row||row.generation!==group.generation||row.expires_at!=null&&row.expires_at<=this.now())return null;
    const value=JSON.parse(row.payload),cutoff=group.kind==='temporary'?Math.max(group.historySince||group.createdAt||0,this.now()-30*DAY):group.historySince||group.createdAt||0;
    for(const key of ['cursor','head'])if(value[key]?.timestamp<cutoff)delete value[key];
    if(value.resume?.anchor?.timestamp<cutoff||value.resume?.head?.timestamp<cutoff)delete value.resume;
    if(Number.isFinite(value.baseSince))value.baseSince=Math.max(value.baseSince,cutoff);
    return value;
  }
  saveHistorySync(groupId,generation,value) {
    const group=this.getGroup(groupId);
    if(!group?.enabled||group.generation!==generation)throw new Error('群范围已改变，旧的历史同步状态不能保存。');
    const payload=JSON.stringify(value);if(payload.length>24000)throw new Error('历史同步状态过大。');
    this.db.prepare('INSERT INTO qq_history_sync(group_id,generation,payload,expires_at) VALUES(?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET generation=excluded.generation,payload=excluded.payload,expires_at=excluded.expires_at')
      .run(String(groupId),generation,payload,group.kind==='temporary'?this.now()+30*DAY:null);
  }
  historySyncStatus(groupId) {
    const value=this.getHistorySync(groupId)||{};
    return {status:['queued','syncing'].includes(value.status)?'interrupted':value.status||'not-started',running:false,
      lastAttemptAt:value.lastAttemptAt||null,lastSuccessAt:value.lastSuccessAt||null,imported:value.imported||0,scanned:value.scanned||0,
      skipped:value.skipped||0,hasMore:Boolean(value.resume),detail:value.detail||'',attachments:'markers-only'};
  }
  _personal() {
    if (!this.personalDb) { this.personalDb = openPrivateDatabase(path.join(this.dataDir, 'databases', 'personal.sqlite')); this.personalDb.exec('CREATE TABLE IF NOT EXISTS profile(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)'); }
    return this.personalDb;
  }
  getPersonal({ groupId = this.mainGroupId } = {}) {
    if (String(groupId) !== this.mainGroupId) return null;
    const row = this._personal().prepare('SELECT payload FROM profile WHERE id=1').get();
    if (!row) return { text: '', version: 0, legacy: false };
    const value = JSON.parse(row.payload);
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.text !== 'string') throw new Error('个人资料格式异常，请保留原库并从备份核对。');
    const legacy = !Number.isSafeInteger(value.version) || value.version < 0;
    return { ...value, version: legacy ? 0 : value.version, legacy };
  }
  savePersonal(input = {}) {
    if (String(input.actorId || '') !== this.ownerId || input.groupId !== undefined && String(input.groupId) !== this.mainGroupId) throw new Error('个人资料需由主人在主群范围确认保存。');
    const text = String(input.text || '').trim(); if (text.length > 12000) throw new Error('个人资料最多12000字符。');
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw new Error('请加载个人资料版本后保存，不能省略版本校验。');
    const db = this._personal(); db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.getPersonal();
      if (input.expectedVersion !== old.version) throw new Error('个人资料版本已改变，请加载最新版本；你的草稿应予保留。');
      const original = db.prepare('SELECT payload FROM profile WHERE id=1').get();
      db.exec('CREATE TABLE IF NOT EXISTS profile_history(version INTEGER PRIMARY KEY,payload TEXT NOT NULL)');
      db.prepare('INSERT OR IGNORE INTO profile_history(version,payload) VALUES(?,?)').run(old.version, original?.payload || JSON.stringify(old));
      const result = { text, version: old.version + 1, legacy: false, confirmedAt: this.now(), updatedAt: this.now() };
      db.prepare('INSERT INTO profile(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(JSON.stringify(result));
      db.exec('COMMIT'); return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  grantWork({ groupId, taskId, goal, workspace, actorId } = {}) {
    if (actorId !== undefined && String(actorId) !== this.ownerId) throw new Error('只有主人账号可授权工作。');
    const group = this.getGroup(groupId);
    if (!group || group.kind !== 'temporary' || !group.enabled || this.externalPaused()) throw new Error('该临时群未启用。');
    if (typeof taskId !== 'string' || !taskId.trim() || typeof goal !== 'string' || !goal.trim() || goal.length > 12000) throw new Error('任务授权需要明确编号和目标。');
    const directory = resolveExternalGroupWorkspace(this.root, group.id, workspace);
    const createdAt = this.now(); const grant = { id: randomUUID(), groupId: group.id, taskId, goal: goal.trim(), workspace: directory,
      status: 'pending', runId: null, generation: group.generation, createdAt, expiresAt: createdAt + group.retentionDays * DAY };
    this.db.prepare('INSERT INTO grants(id,group_id,task_id,payload,expires_at) VALUES(?,?,?,?,?)').run(grant.id, group.id, taskId, JSON.stringify(grant), grant.expiresAt); return grant;
  }
  listGrants() { return this.db.prepare('SELECT payload FROM grants WHERE expires_at>? ORDER BY expires_at DESC').all(this.now()).map(row => JSON.parse(row.payload)); }
  getGrant(id) { const row = this.db.prepare('SELECT payload FROM grants WHERE id=? AND expires_at>?').get(String(id), this.now()); return row ? JSON.parse(row.payload) : null; }
  consumeGrant(id, runId) {
    if (typeof runId !== 'string' || !runId) throw new Error('工作运行编号无效。');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const grant = this.getGrant(id); const group = grant && this.getGroup(grant.groupId);
      if (!grant || !group || !group.enabled || this.externalPaused() || grant.generation !== group.generation || grant.status === 'finished' || (grant.status === 'consumed' && grant.runId !== runId)) throw new Error('本次任务授权无效或已使用。');
      grant.status = 'consumed'; grant.runId = runId;
      this.db.prepare('UPDATE grants SET payload=? WHERE id=?').run(JSON.stringify(grant), grant.id); this.db.exec('COMMIT'); return grant;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  finishGrant(id) { const grant = this.getGrant(id); if (!grant) return false; grant.status = 'finished'; this.db.prepare('UPDATE grants SET payload=? WHERE id=?').run(JSON.stringify(grant), grant.id); return true; }
  quota(groupId, day = shanghaiDay(this.now())) { const group = this.getGroup(groupId); if (!group) throw new Error('群未配置。'); const used = Number(this.db.prepare('SELECT COUNT(*) AS used FROM work_runs WHERE group_id=? AND day=?').get(String(groupId), day).used); return { used, limit: group.kind === 'main' ? null : group.workDailyLimit, day }; }
  getUsage(groupId) { return this.quota(groupId); }
  getCleanupStatus() { return { lastCleanupAt: this.getSetting('lastCleanupAt', null), retentionDays: 30 }; }
  reserveWork(groupId, runId) {
    if (typeof runId !== 'string' || !runId) throw new Error('工作运行编号无效。');
    const group = this.getGroup(groupId); if (!group || !group.enabled || this.externalPaused()) return { allowed: false, used: 0, limit: 0, day: shanghaiDay(this.now()), newlyReached: false };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.db.prepare('SELECT day FROM work_runs WHERE group_id=? AND run_id=?').get(String(groupId), runId);
      const current = this.quota(groupId, prior?.day || shanghaiDay(this.now()));
      if (prior) { this.db.exec('COMMIT'); return { allowed: true, ...current, newlyReached: false }; }
      if (current.limit !== null && current.used >= current.limit) { this.db.exec('COMMIT'); return { allowed: false, ...current, newlyReached: false }; }
      this.db.prepare('INSERT INTO work_runs(group_id,run_id,day,created_at) VALUES(?,?,?,?)').run(String(groupId), runId, current.day, this.now());
      this.db.exec('COMMIT'); return { allowed: true, ...current, used: current.used + 1, newlyReached: current.limit !== null && current.used + 1 === current.limit };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  claimLimitNotice(groupId, day, limit) { return this.db.prepare('INSERT OR IGNORE INTO limit_notices(group_id,day,quota) VALUES(?,?,?)').run(String(groupId), day, limit).changes === 1; }
  audit(kind, ruleId = null) { this.db.prepare('INSERT INTO audit(id,kind,rule_id,created_at) VALUES(?,?,?,?)').run(randomUUID(), String(kind), ruleId == null ? null : String(ruleId), this.now()); }
  registerMedia(input = {}) {
    const groupId = String(input.groupId || ''), group = this.getGroup(groupId);
    if (!group?.enabled || !['image', 'video', 'audio', 'file'].includes(input.type) || typeof input.id !== 'string' || !input.id || input.id.length > 200) throw new Error('媒体索引需要有效接收群、类型和编号。');
    const oldRow = this.db.prepare('SELECT payload FROM media_records WHERE id=?').get(input.id), old = oldRow && JSON.parse(oldRow.payload);
    if (old && old.groupId !== groupId) throw new Error('媒体编号已属于其他接收群。');
    // A retained deletion marker prevents history/detail refreshes from
    // resurrecting the same attachment or its private download locator.
    if (old?.status === 'deleted') return publicMediaRecord({...old,path:null,canReadOnDemand:false});
    if (old?.status === 'downloaded' && input.status === 'deferred') input = { ...input, status: old.status, path: old.path, size: old.size, error: '' };
    const receivedAt = typeof input.createdAt === 'string' ? Date.parse(input.createdAt) : input.createdAt;
    const createdAt = Math.min(old?.createdAt ?? Infinity, Number.isFinite(receivedAt) && receivedAt >= 0 ? receivedAt : this.now());
    const expiresAt = group.kind === 'main' ? null : Math.min(old?.expiresAt ?? Infinity, createdAt + 30 * DAY,
      Number.isFinite(input.expiresAt)?input.expiresAt:Infinity);
    const value = { ...old, id: input.id, groupId, type: input.type, createdAt, expiresAt };
    if (input.fetchSource) {
      const segment = safeMediaSegment(input.fetchSource.segment);
      value.fetchSource = { sourceUserId: String(input.fetchSource.sourceUserId || '').slice(0, 30), segment };
    }
    const qqSticker = publicQqSticker(input.qqSticker);
    if (qqSticker) value.qqSticker = qqSticker;
    for (const key of ['messageId', 'senderId', 'hash', 'mimeType', 'filename', 'forwardId', 'originGroupId', 'error', 'status', 'readStatus','generatedBy','nativeItemId','origin']) {
      if (typeof input[key] === 'string') value[key] = input[key].slice(0, key === 'filename' ? 500 : 1000);
    }
    if (Number.isSafeInteger(input.size) && input.size >= 0) value.size = input.size;
    if (input.canReadOnDemand === true) value.canReadOnDemand = true;
    if (Number.isFinite(input.originTimestamp) && input.originTimestamp >= 0) value.originTimestamp = input.originTimestamp;
    if(typeof input.sourceMediaId==='string')value.sourceMediaId=input.sourceMediaId.slice(0,200);
    if(Number.isFinite(input.videoTimestampSeconds)&&input.videoTimestampSeconds>=0)value.videoTimestampSeconds=input.videoTimestampSeconds;
    if(input.analysis&&['unread','partial','failed'].includes(input.analysis.status))value.analysis={status:input.analysis.status,
      detail:String(input.analysis.detail||'').slice(0,600),frameIds:(input.analysis.frameIds||[]).filter(id=>typeof id==='string').slice(0,8),
      ...(Number.isFinite(input.analysis.durationSeconds)?{durationSeconds:input.analysis.durationSeconds}:{})};
    if (input.path) {
      const file = managedMediaPath(this.root, groupId, input.path);
      value.path = path.relative(this.root, file).split(path.sep).join('/');
      const expected = group.kind === 'main' ? 'permanent' : 'temporary';
      if (!value.path.startsWith(`.local/media/${groupId}/${expected}/`)) throw new Error('媒体保留类别与接收群不一致。');
    }
    if (input.readStates && typeof input.readStates === 'object') {
      value.readStates = { ...old?.readStates };
      for (const role of ['codex', 'dsh']) if (input.readStates[role]) {
        const state = input.readStates[role];
        if (typeof state === 'string' && ['submitted', 'unread', 'failed', 'read', 'unsupported'].includes(state)) value.readStates[role] = state;
        else if (state && typeof state === 'object' && ['submitted', 'unread', 'failed', 'read', 'unsupported'].includes(state.status)) value.readStates[role] = { status: state.status, ...(typeof (state.reason ?? state.detail) === 'string' ? { reason: (state.reason ?? state.detail).slice(0, 500) } : {}) };
      }
    }
    value.status ||= 'unavailable'; value.readStatus ||= 'unread';
    if (input.status === 'downloaded') value.error = '';
    if (expiresAt !== null && expiresAt <= this.now()) { value.status = 'expired'; value.readStatus = 'unread'; }
    this.db.prepare(`INSERT INTO media_records(id,group_id,message_id,type,status,created_at,expires_at,payload) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET message_id=excluded.message_id,status=excluded.status,created_at=excluded.created_at,expires_at=excluded.expires_at,payload=excluded.payload`)
      .run(value.id, groupId, value.messageId || null, value.type, value.status, createdAt, expiresAt, JSON.stringify(value));
    return publicMediaRecord(value);
  }
  getMedia({ groupId, id, includeSource = false } = {}) {
    if (typeof id !== 'string' || !id || !this.getGroup(groupId)) return null;
    const row = this.db.prepare("SELECT payload FROM media_records WHERE id=? AND group_id=? AND status<>'deleted' AND (expires_at IS NULL OR expires_at>?)")
      .get(id, String(groupId), this.now());
    if(!row)return null;
    const value=JSON.parse(row.payload);return includeSource?value:publicMediaRecord(value);
  }
  listMedia({ groupId, type, status, from, to, limit = 100, order = 'desc' } = {}) {
    if (groupId && !this.getGroup(groupId)) return [];
    if (!['desc', 'asc'].includes(order)) throw new Error('媒体排序方式无效。');
    const args = [this.now()], filters = ['(expires_at IS NULL OR expires_at>?)', "(status<>'deleted' OR json_extract(payload,'$.cleanupPending')=1)"];
    for (const [column, value] of [['group_id', groupId], ['type', type], ['status', status]]) if (value) { filters.push(`${column}=?`); args.push(String(value)); }
    for (const [operator, value] of [['>=', from], ['<', to]]) if (value != null && value !== '') {
      const dateOnly = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
      const at = typeof value === 'number' ? value : dateOnly ? Date.parse(`${value}T00:00:00+08:00`) + (operator === '<' ? DAY : 0) : Date.parse(value);
      if (!Number.isFinite(at)) throw new Error('媒体筛选日期无效。'); filters.push(`created_at${operator}?`); args.push(at);
    }
    args.push(Math.max(1, Math.min(1000, Number(limit) || 100)));
    return this.db.prepare(`SELECT payload FROM media_records WHERE ${filters.join(' AND ')} ORDER BY created_at ${order === 'asc' ? 'ASC' : 'DESC'},id LIMIT ?`).all(...args).map(row => publicMediaRecord(JSON.parse(row.payload)));
  }
  searchHistory(options = {}) {
    const groups = options.groupId ? [this.getGroup(options.groupId)].filter(Boolean) : this.listGroups();
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
    return groups.flatMap(group => searchScopedRecords({ dataDir: this.dataDir }, { ...options, groupId: group.id, limit, now: this.now }))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).slice(0, limit);
  }
  createBackup({ destination, config } = {}) { return createDataBackup({ root: this.root, destination, config, now: this.now }); }
  restoreBackup({ backupDir, destination } = {}) { return restoreDataBackup({ backupDir, destination, liveRoot: this.root }); }
  cleanupMedia() {
    const expired = this.db.prepare('SELECT payload FROM media_records WHERE expires_at<=?').all(this.now()).map(row => JSON.parse(row.payload));
    const removed = [], failures = [];
    for (const media of expired) {
      try {
        if (media.path) {
          const file = managedMediaPath(this.root, media.groupId, media.path);
          if (fs.existsSync(file)) {
            if (!fs.statSync(file).isFile()) throw new Error('媒体文件类型无效。');
            // A shared filename can have multiple indexes in one group. Never
            // remove bytes still referenced by another live record.
            const shared = this.db.prepare('SELECT payload FROM media_records WHERE group_id=? AND id<>? AND (expires_at IS NULL OR expires_at>?)').all(media.groupId, media.id, this.now())
              .some(row => JSON.parse(row.payload).path === media.path);
            if (!shared) fs.unlinkSync(file);
          }
        }
        this.db.prepare('DELETE FROM media_records WHERE id=?').run(media.id); removed.push(media);
      } catch { failures.push(media.id); }
    }
    // An interrupted download may have reached disk before its index commit.
    // Restrict orphan cleanup to recognized owned layouts and a window longer
    // than the complete normalization/download timeout (one minute).
    const indexedPaths = new Set(this.db.prepare('SELECT payload FROM media_records').all().map(row => JSON.parse(row.payload).path).filter(Boolean));
    let orphanedRemoved = 0;
    const visit = (directory, groupId, depth = 0) => {
      if (!fs.existsSync(directory) || depth > 4) return;
      try { containedPlainPath(this.root, directory); } catch { failures.push('unsafe-directory'); return; }
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) { failures.push('unsafe-file'); continue; }
        if (entry.isDirectory()) { visit(file, groupId, depth + 1); continue; }
        if (!entry.isFile()) continue;
        try {
          managedMediaPath(this.root, groupId, file);
          const relative = path.relative(this.root, file).split(path.sep).join('/');
          if (!indexedPaths.has(relative) && fs.statSync(file).mtimeMs <= this.now() - 5 * 60000) { fs.unlinkSync(file); orphanedRemoved++; }
        } catch { failures.push('orphan-file'); }
      }
    };
    for (const group of this.listGroups()) visit(path.join(this.dataDir, 'media', group.id), group.id);
    return { removed, failures, orphanedRemoved };
  }
  cleanup() {
    const now = this.now(); const groups = []; const media = this.cleanupMedia();
    for (const group of this.listGroups().filter(group => group.kind === 'temporary')) {
      const file = scopedDatabaseFile({ dataDir: this.dataDir }, group.id);
      const result = cleanupScopedDatabase(file, { now, retentionDays: group.retentionDays });
      const references = expireScopedMediaReferences(file, media.removed.filter(row => row.groupId === group.id), { now });
      if (references.changed) { result.changed = true; result.generation = references.generation; }
      if (result.changed || result.generation !== group.generation) {
        group.generation = result.generation; group.updatedAt = now;
        this.db.prepare('UPDATE groups SET payload=? WHERE id=?').run(JSON.stringify(group), group.id);
        this.db.prepare('DELETE FROM grants WHERE group_id=?').run(group.id);
        groups.push({ groupId: group.id, ...result });
      }
    }
    this.db.prepare('DELETE FROM grants WHERE expires_at<=?').run(now);
    this.db.prepare('DELETE FROM work_runs WHERE created_at<=?').run(now - 30 * DAY);
    this.db.prepare('DELETE FROM limit_notices WHERE day<?').run(shanghaiDay(now - 30 * DAY));
    this.db.prepare('DELETE FROM audit WHERE created_at<=?').run(now - 30 * DAY);
    this.db.prepare('DELETE FROM qq_history_sync WHERE expires_at<=? OR NOT EXISTS (SELECT 1 FROM groups WHERE groups.id=qq_history_sync.group_id AND json_extract(groups.payload,\'$.generation\')=qq_history_sync.generation)').run(now);
    for(const row of this.db.prepare('SELECT group_id FROM qq_history_sync').all()) {
      const group=this.getGroup(row.group_id),value=this.getHistorySync(row.group_id);
      if(group?.enabled&&value)this.db.prepare('UPDATE qq_history_sync SET payload=? WHERE group_id=?').run(JSON.stringify(value),group.id);
    }
    this.setSetting('lastCleanupAt', now);
    return { at: now, groups, media: { removed: media.removed.length, orphanedRemoved: media.orphanedRemoved, failed: media.failures.length } };
  }
  close() { if (!this.closed) { this.personalDb?.close(); this.db.close(); this.closed = true; } }
}
