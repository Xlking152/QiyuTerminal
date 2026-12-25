import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { acquireRuntimeLock } from './runtime-lock.mjs';
import { protectPrivatePathSync, writePrivateFileSync } from './private-files.mjs';
import { registeredProjects, projectDescriptor, projectStoreFile, createProjectStore } from './project-storage.mjs';
import { scopedDatabaseFile, openPrivateDatabase, isScopedTaskRecordDeleted } from './sqlite-store.mjs';

const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const plainObject = value => value && typeof value === 'object' && !Array.isArray(value);
const empty = () => ({ version: 1, tasks: [], seen: [] });
const safeId = value => typeof value === 'string' && /^[\w:-]{1,200}$/.test(value);

function contained(root, target) {
  const resolved = path.resolve(target), relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('迁移路径超出聊天程序目录。');
  let current = resolved;
  for (;;) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('迁移路径不能包含目录联接或符号链接。');
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
  return resolved;
}

function locations(config) {
  if (!/^[1-9]\d*$/.test(String(config.onebot?.ownerId || '')) || !/^[1-9]\d*$/.test(String(config.onebot?.groupId || ''))) throw new Error('迁移需要先配置主人和主群。');
  const root = path.resolve(config.projectRoot), dataDir = contained(root, config.dataDir || path.join(root, '.local'));
  return { root, dataDir, scope: `${config.onebot.ownerId}-${config.onebot.groupId}`, backups: contained(root, path.join(dataDir, 'migrations')) };
}

function validateState(value) {
  if (!plainObject(value) || value.version !== 1 || !Array.isArray(value.tasks) || !Array.isArray(value.seen) ||
    value.tasks.some(task => !plainObject(task) || !safeId(task.id)) || value.seen.some(id => typeof id !== 'string' || !id)) throw new Error('旧项目记录版本、任务或去重格式异常，迁移尚未开始。');
  const messages = value.onebot?.messages;
  if (messages !== undefined && (!Array.isArray(messages) || messages.some(row => !plainObject(row) || !safeId(row.id) || typeof row.text !== 'string'))) throw new Error('旧群聊记录格式异常，迁移尚未开始。');
  if (new Set(value.tasks.map(task => task.id)).size !== value.tasks.length || messages && new Set(messages.map(row => row.id)).size !== messages.length) throw new Error('旧记录包含重复编号冲突，迁移尚未开始。');
  return value;
}

function formalFiles(config, loc) {
  const files = [];
  const walk = directory => {
    if (!fs.existsSync(directory)) return;
    contained(loc.root, directory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = contained(loc.root, path.join(directory, entry.name));
      if (entry.isSymbolicLink()) throw new Error('正式资料目录不能包含目录联接或符号链接。');
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith('.sqlite')) files.push(file);
    }
  };
  walk(path.join(loc.dataDir, 'databases')); walk(path.join(loc.root, '记忆资料'));
  return files.sort();
}

function checkpoint(files) {
  for (const file of files) {
    const db = openPrivateDatabase(file);
    try {
      const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (result.busy) throw new Error('数据库仍被其它程序使用，请先关闭聊天控制界面再迁移。');
    } finally { db.close(); }
  }
}

function evidence(state) {
  const transcripts = [];
  const rooms = { ...(state.onebot?.topicStates || {}) };
  if (state.onebot) rooms[state.onebot.activeTopicId || 'default'] = state.onebot;
  for (const [topic, room] of Object.entries(rooms)) for (const mode of ['casual', 'work']) for (const row of room.transcripts?.[mode] || []) {
    transcripts.push({ id: `${topic}:${mode}:${row.seq}`, text: row.text,
      taskId: row.taskId, sourceMessageId: row.sourceMessageId, role: row.role });
  }
  return { tasks: state.tasks || [], messages: state.onebot?.messages || [], seen: state.seen || [], transcripts };
}

function deletionMatcher(config, projectId) {
  const cache = new Map();
  return (kind, row) => {
    // User chat is retained even when its associated execution is deleted.
    if (kind !== 'task' && row.role === 'user') return false;
    const taskId = kind === 'task' ? row.id : row.taskId;
    const sourceMessageId = kind === 'task' ? undefined : row.sourceMessageId;
    if (!taskId && !sourceMessageId) return false;
    const key = JSON.stringify([taskId || null, sourceMessageId || null]);
    if (!cache.has(key)) cache.set(key, isScopedTaskRecordDeleted(config, { projectId, taskId, sourceMessageId }));
    return cache.get(key);
  };
}

function assertContains(expected, actual, deleted = () => false) {
  const left = evidence(expected), right = evidence(actual);
  for (const kind of ['tasks', 'messages', 'transcripts']) {
    const rows = new Map(right[kind].map(row => [row.id, row]));
    for (const row of left[kind]) {
      if (deleted(kind === 'tasks' ? 'task' : kind === 'messages' ? 'message' : 'transcript', row)) continue;
      const match = rows.get(row.id);
      if (!match || kind !== 'tasks' && match.text !== row.text || kind === 'tasks' && row.prompt !== undefined && match.prompt !== row.prompt) throw new Error('旧记录来源之间存在冲突或缺失，未覆盖任何历史。');
    }
  }
  if (left.seen.some(id => !right.seen.includes(id))) throw new Error('旧去重来源之间存在缺失，未覆盖任何历史。');
}

function assertSqlContains(config, file, projectId, state, ledger) {
  if (!fs.existsSync(file)) return false;
  const db = openPrivateDatabase(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get()) throw new Error('已有群数据库结构不兼容，未覆盖任何历史。');
    const snapshot = db.prepare('SELECT snapshot FROM projects WHERE project_id=?').get(projectId);
    if (!snapshot) return false;
    if (db.prepare("SELECT value FROM meta WHERE key='kind'").get()?.value !== 'main') throw new Error('已有群数据库类型与主群不符，未覆盖任何历史。');
    const expected = evidence(state);
    const deleted = deletionMatcher(config, projectId);
    for (const [kind, rows] of [['task', expected.tasks], ['message', expected.messages], ['transcript', expected.transcripts]]) for (const row of rows) {
      // A durable deletion marker is intentional absence, never a reason to
      // restore old JSON. Unrelated rows and the dedup ledger stay strict.
      if (deleted(kind, row)) continue;
      const saved = db.prepare('SELECT payload FROM records WHERE project_id=? AND kind=? AND id=?').get(projectId, kind, row.id);
      const actual = saved && JSON.parse(saved.payload);
      if (!actual || kind !== 'task' && actual.text !== row.text || kind === 'task' && row.prompt !== undefined && actual.prompt !== row.prompt) throw new Error('已有 SQLite 与旧记录存在冲突或缺失，未覆盖任何历史。');
    }
    for (const id of new Set([...expected.seen, ...ledger])) if (!db.prepare('SELECT 1 FROM seen WHERE id=?').get(id)) throw new Error('已有 SQLite 缺少旧去重账本，未覆盖任何历史。');
    return true;
  } finally { db.close(); }
}

function prepare(config, loc) {
  const control = path.join(loc.dataDir, 'databases', 'control.sqlite');
  if (fs.existsSync(control)) {
    const db = openPrivateDatabase(control, { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get()) {
        const row = db.prepare("SELECT payload FROM settings WHERE key='identity'").get();
        const identity = row && JSON.parse(row.payload);
        if (identity && (identity.ownerId !== String(config.onebot.ownerId) || identity.mainGroupId !== String(config.onebot.groupId))) throw new Error('已有数据库属于另一份主人或主群配置，迁移尚未开始。');
      }
    } finally { db.close(); }
  }
  const sources = [], byId = new Map(registeredProjects(config).map(project => [project.id, project]));
  const registryFile = contained(loc.root, path.join(loc.dataDir, 'projects.json'));
  let registry = { version: 1, projects: [], legacyOwners: {} };
  const addSource = (file, kind) => {
    const bytes = fs.readFileSync(file), value = JSON.parse(bytes.toString('utf8'));
    sources.push({ file, kind, bytes, hash: createHash('sha256').update(bytes).digest('hex'), value });
    return value;
  };
  if (fs.existsSync(registryFile)) {
    registry = addSource(registryFile, 'registry');
    if (!plainObject(registry) || registry.version !== 1 || !Array.isArray(registry.projects) || !plainObject(registry.legacyOwners)) throw new Error('旧项目索引格式异常，迁移尚未开始。');
    for (const project of registry.projects) {
      if (!plainObject(project) || !path.isAbsolute(project.workspace || '') || projectDescriptor({ ...config, workspace: project.workspace }).id !== project.id) throw new Error('旧项目索引与工作目录关联不符，迁移尚未开始。');
      const existing = byId.get(project.id);
      if (existing && path.resolve(existing.workspace).toLowerCase() !== path.resolve(project.workspace).toLowerCase()) throw new Error('项目目录关联冲突，迁移尚未开始。');
      byId.set(project.id, project);
    }
  }
  const directory = contained(loc.root, path.join(loc.dataDir, 'onebot', loc.scope));
  let ledger = [];
  const ledgerFile = path.join(directory, 'seen.json');
  if (fs.existsSync(ledgerFile)) {
    ledger = addSource(ledgerFile, 'seen');
    if (!Array.isArray(ledger) || ledger.some(id => typeof id !== 'string' || !id)) throw new Error('旧去重账本格式异常，迁移尚未开始。');
  }
  const items = new Map();
  const associate = (file, id, state) => {
    if (state.project !== undefined && (!plainObject(state.project) || state.project.id !== undefined && state.project.id !== id)) throw new Error('旧记录的项目编号关联不符，迁移尚未开始。');
    if (state.project?.workspace) {
      if (!path.isAbsolute(state.project.workspace) || projectDescriptor({ ...config, workspace: state.project.workspace }).id !== id || state.project.id && state.project.id !== id) throw new Error('旧记录的项目与目录关联不符，迁移尚未开始。');
      const known = byId.get(id);
      if (known && projectDescriptor({ ...config, workspace: known.workspace }).id !== id) throw new Error('项目关联冲突，迁移尚未开始。');
      byId.set(id, { ...state.project, id, workspace: path.resolve(state.project.workspace) });
    }
    const project = byId.get(id);
    if (!project) throw new Error('发现未登记且没有可验证工作目录的旧项目，请先补齐关联后迁移。');
    const old = items.get(id);
    if (old) assertContains({ ...state, seen: [...new Set([...state.seen, ...ledger])] }, { ...old.state, seen: [...new Set([...old.state.seen, ...ledger])] }, deletionMatcher(config, id));
    else items.set(id, { project, state, file });
  };
  if (fs.existsSync(directory)) for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'seen.json') continue;
    const file = contained(loc.root, path.join(directory, entry.name));
    if (!/^[a-f0-9]{20}\.json$/.test(entry.name)) throw new Error('发现无法归属的旧项目 JSON，迁移尚未开始。');
    associate(file, entry.name.slice(0, -5), validateState(addSource(file, 'project')));
  }
  const legacyFile = contained(loc.root, path.join(loc.dataDir, 'onebot', `${loc.scope}.json`));
  if (fs.existsSync(legacyFile)) {
    const state = validateState(addSource(legacyFile, 'legacy'));
    let legacyOwner = registry.legacyOwners[loc.scope];
    const controlFile = path.join(loc.dataDir, 'databases', 'control.sqlite');
    if (fs.existsSync(controlFile)) {
      const db = openPrivateDatabase(controlFile, { readOnly: true });
      try {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_registry'").get()) {
          const row = db.prepare('SELECT payload FROM project_registry WHERE id=1').get();
          if (row) legacyOwner = JSON.parse(row.payload).legacyOwners?.[loc.scope] || legacyOwner;
        }
      } finally { db.close(); }
    }
    const id = state.project?.workspace ? projectDescriptor({ ...config, workspace: state.project.workspace }).id : legacyOwner || projectDescriptor(config).id;
    if (legacyOwner && legacyOwner !== id) throw new Error('旧记录与已登记的项目归属冲突，迁移尚未开始。');
    associate(legacyFile, id, state);
  }
  if (ledger.length && !items.size) {
    const project = projectDescriptor(config); items.set(project.id, { project, state: empty(), file: null });
  }
  const file = scopedDatabaseFile(config);
  for (const item of items.values()) item.alreadyPresent = assertSqlContains(config, file, item.project.id, item.state, ledger);
  // The flat legacy scope must claim its owning workspace before another
  // project can register, otherwise registerProject would bind it elsewhere.
  return { sources, items: [...items.values()].sort((a, b) => Number(b.file === legacyFile) - Number(a.file === legacyFile)), ledger };
}

function fileRecord(root, file) { return { path: path.relative(root, file), sha256: digest(file), bytes: fs.statSync(file).size }; }
function saveManifest(file, value) { writePrivateFileSync(file, JSON.stringify(value, null, 2) + '\n'); }

/** Explicit offline migration; it never logs in, sends messages or runs models. */
export function migrateData(config) {
  const loc = locations(config);
  const lock = acquireRuntimeLock(path.join(loc.dataDir, 'bridge.lock'));
  let manifest, manifestFile;
  try {
    const prepared = prepare(config, loc);
    const beforeFiles = formalFiles(config, loc); checkpoint(beforeFiles);
    const id = `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
    const directory = contained(loc.root, path.join(loc.backups, id)); fs.mkdirSync(directory, { recursive: true }); protectPrivatePathSync(directory);
    manifestFile = path.join(directory, 'manifest.json');
    manifest = { version: 1, id, status: 'prepared', createdAt: new Date().toISOString(), sources: [], projects: prepared.items.map(item => ({ id: item.project.id, workspace: item.project.workspace, alreadyPresent: item.alreadyPresent })),
      beforeFiles: beforeFiles.map(file => fileRecord(loc.root, file)), afterFiles: [], counts: { projects: prepared.items.length,
        tasks: prepared.items.reduce((sum, item) => sum + item.state.tasks.length, 0),
        messages: prepared.items.reduce((sum, item) => sum + (item.state.onebot?.messages?.length || 0), 0), seen: new Set(prepared.ledger).size }, retainedExisting: beforeFiles.length };
    const seen = new Set(prepared.ledger);
    for (let index = 0; index < prepared.sources.length; index++) {
      const source = prepared.sources[index], backup = path.join(directory, `source-${String(index + 1).padStart(4, '0')}.json`);
      writePrivateFileSync(backup, source.bytes);
      const rows = ['project', 'legacy'].includes(source.kind) ? evidence(source.value) : null;
      manifest.sources.push({ path: path.relative(loc.root, source.file), backup: path.basename(backup), sha256: source.hash, kind: source.kind, bytes: source.bytes.length,
        counts: rows ? { tasks: rows.tasks.length, messages: rows.messages.length, seen: rows.seen.length } : source.kind === 'seen' ? { seen: source.value.length } : { projects: source.value.projects.length } });
      if (rows) for (const id of rows.seen) seen.add(id);
    }
    manifest.counts.seen = seen.size; saveManifest(manifestFile, manifest);
    for (const item of prepared.items) if (!item.alreadyPresent) {
      const targetConfig = { ...config, workspace: item.project.workspace, projectName: item.project.name };
      const expectedSource = projectStoreFile(targetConfig);
      if (item.file && item.file !== expectedSource && item.file !== path.join(loc.dataDir, 'onebot', `${loc.scope}.json`)) throw new Error('旧项目来源路径不一致。');
      const store = createProjectStore(targetConfig);
      try { for (const id of prepared.ledger) if (!store.hasSeen(id)) throw new Error('去重账本迁移校验未通过。'); }
      finally { store.close(); }
      assertSqlContains(config, scopedDatabaseFile(config), item.project.id, item.state, prepared.ledger);
    }
    for (const source of prepared.sources) if (digest(source.file) !== source.hash) throw new Error('迁移期间旧文件发生变化。');
    const afterFiles = formalFiles(config, loc); checkpoint(afterFiles);
    manifest.afterFiles = afterFiles.map(file => fileRecord(loc.root, file)); manifest.status = 'completed'; manifest.completedAt = new Date().toISOString(); saveManifest(manifestFile, manifest);
    return { id, status: manifest.status, manifestFile, counts: manifest.counts, createdFiles: afterFiles.length - beforeFiles.length, retainedExisting: beforeFiles.length, fullyRollbackable: beforeFiles.length === 0 };
  } catch (error) {
    if (manifest && manifestFile) {
      try { const files = formalFiles(config, loc); checkpoint(files); manifest.afterFiles = files.map(file => fileRecord(loc.root, file)); manifest.status = 'failed'; manifest.error = '迁移校验未完成；未覆盖原JSON。'; saveManifest(manifestFile, manifest); } catch {}
      throw new Error('数据迁移未完成，私有备份清单已保留；请检查后回滚。');
    }
    throw error;
  } finally { lock.release(); }
}

/** Move only unchanged new formal files; existing databases are never replaced. */
export function rollbackDataMigration(config, { id } = {}) {
  const loc = locations(config), lock = acquireRuntimeLock(path.join(loc.dataDir, 'bridge.lock'));
  try {
    if (!id) {
      const entries = fs.existsSync(loc.backups) ? fs.readdirSync(loc.backups).filter(name => /^[\w-]+$/.test(name)).sort().reverse() : [];
      id = entries.find(name => fs.existsSync(path.join(loc.backups, name, 'manifest.json')));
    }
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw new Error('没有可回滚的迁移清单。');
    const directory = contained(loc.root, path.join(loc.backups, id)), manifestFile = contained(loc.root, path.join(directory, 'manifest.json'));
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    if (manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.beforeFiles) || !Array.isArray(manifest.afterFiles)) throw new Error('迁移清单格式无效。');
    if (manifest.status === 'rolled-back' || manifest.status === 'rolled-back-new-files') return { id, status: manifest.status, alreadyRolledBack: true, retainedExisting: manifest.beforeFiles.length, movedFiles: 0 };
    for (const source of manifest.sources || []) {
      const file = contained(loc.root, path.join(loc.root, source.path));
      if (!fs.existsSync(file) || digest(file) !== source.sha256) throw new Error('迁移后的旧JSON来源已有变化，不能自动回滚。');
    }
    const before = new Set(manifest.beforeFiles.map(row => row.path)), after = new Map(manifest.afterFiles.map(row => [row.path, row]));
    const current = formalFiles(config, loc);
    if (current.length !== after.size || current.some(file => !after.has(path.relative(loc.root, file)))) throw new Error('迁移后新增了正式资料，不能自动回滚。');
    // Read-only viewers may leave a zero-length WAL and populated shared-memory
    // index after closing. Checkpoint actual committed bytes before hashing.
    checkpoint(current);
    for (const file of current) {
      const record = after.get(path.relative(loc.root, file));
      if (digest(file) !== record.sha256) throw new Error('迁移后的正式资料已有变化，不能自动回滚。');
      if (fs.existsSync(file + '-wal') && fs.statSync(file + '-wal').size) throw new Error('数据库仍有活动日志，请先关闭控制界面再回滚。');
    }
    const candidates = current.filter(file => !before.has(path.relative(loc.root, file)));
    const moves = candidates.flatMap((file, index) => {
      const destination = contained(loc.root, path.join(directory, 'rolled-back', `${String(index + 1).padStart(4, '0')}-${path.basename(file)}`));
      return [{ file, destination }, ...['-wal', '-shm'].filter(suffix => fs.existsSync(file + suffix)).map(suffix => ({ file: file + suffix, destination: destination + suffix }))];
    });
    if (moves.length) { fs.mkdirSync(path.join(directory, 'rolled-back'), { recursive: true }); protectPrivatePathSync(path.join(directory, 'rolled-back')); }
    for (const move of moves) if (fs.existsSync(move.destination)) throw new Error('回滚备份位置已有资料，未覆盖。');
    const moved = [];
    try {
      for (const move of moves) { fs.renameSync(move.file, move.destination); moved.push(move); }
    } catch {
      for (const move of moved.reverse()) if (!fs.existsSync(move.file)) fs.renameSync(move.destination, move.file);
      throw new Error('正式资料正在被占用，回滚未完成。');
    }
    manifest.status = before.size ? 'rolled-back-new-files' : 'rolled-back'; manifest.rolledBackAt = new Date().toISOString();
    manifest.rollbackMoves = moves.map(move => ({ from: path.relative(loc.root, move.file), to: path.relative(directory, move.destination) })); saveManifest(manifestFile, manifest);
    return { id, status: manifest.status, retainedExisting: before.size, movedFiles: candidates.length, fullyRolledBack: before.size === 0 };
  } finally { lock.release(); }
}
