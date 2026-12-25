import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createScopedStore, readScopedState, hasScopedSnapshot, openPrivateDatabase } from './sqlite-store.mjs';

const registryFile = config => path.join(config.dataDir, 'projects.json');
const scope = config => `${config.onebot.ownerId}-${config.onebot.groupId}`;

export function projectDescriptor(config) {
  const workspace = path.resolve(config.workspace);
  const canonical = process.platform === 'win32' ? workspace.toLowerCase() : workspace;
  return {
    id: createHash('sha256').update(canonical).digest('hex').slice(0, 20),
    name: String(config.projectName || path.basename(workspace) || '我的项目').slice(0, 100),
    workspace,
  };
}

function readRegistry(config) {
  const database = path.join(config.dataDir, 'databases', 'control.sqlite');
  if (fs.existsSync(database)) {
    const db = openPrivateDatabase(database, { readOnly: true });
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_registry'").get()) {
        const row = db.prepare('SELECT payload FROM project_registry WHERE id=1').get();
        if (row) return JSON.parse(row.payload);
      }
    } finally { db.close(); }
  }
  const file = registryFile(config);
  if (!fs.existsSync(file)) return { version: 1, projects: [], legacyOwners: {} };
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (value.version !== 1 || !Array.isArray(value.projects) || !value.legacyOwners || typeof value.legacyOwners !== 'object') {
    throw new Error('本机项目索引格式异常，请检查 .local/projects.json。');
  }
  return value;
}

export function registeredProjects(config) {
  const current = projectDescriptor(config);
  const items = readRegistry(config).projects.filter(item => item && typeof item.id === 'string' &&
    typeof item.workspace === 'string' && projectDescriptor({ ...config, workspace: item.workspace }).id === item.id);
  return [...items.filter(item => item.id !== current.id), current].map(({ id, name, workspace }) => ({ id, name, workspace }));
}

// Call while holding bridge.lock. Reads alone never create an index or migrate data.
export function registerProject(config) {
  const registry = readRegistry(config);
  const project = projectDescriptor(config);
  registry.projects = [...registry.projects.filter(item => item.id !== project.id), project].slice(-100);
  if (config.onebot.ownerId && config.onebot.groupId) registry.legacyOwners[scope(config)] ??= project.id;
  const db = openPrivateDatabase(path.join(config.dataDir, 'databases', 'control.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS project_registry(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)');
    db.prepare('INSERT INTO project_registry(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(JSON.stringify(registry));
  } finally { db.close(); }
  return project;
}

export function projectStoreFile(config) {
  return path.join(config.dataDir, 'onebot', scope(config), `${projectDescriptor(config).id}.json`);
}

function readableFile(config) {
  const file = projectStoreFile(config);
  if (fs.existsSync(file)) return file;
  const legacy = path.join(config.dataDir, 'onebot', `${scope(config)}.json`);
  const owner = readRegistry(config).legacyOwners[scope(config)];
  if ((!owner || owner === projectDescriptor(config).id) && fs.existsSync(legacy)) return legacy;
  return null;
}

export function readProjectState(config) {
  // The desktop must remain usable before QQ identities are configured.
  // No unbound account scope may be opened or implicitly migrated.
  if (!/^[1-9]\d*$/.test(String(config.onebot?.ownerId || '')) || !/^[1-9]\d*$/.test(String(config.onebot?.groupId || ''))) {
    return { version: 1, bindings: {}, sessions: {}, tasks: [], seen: [] };
  }
  if (hasScopedSnapshot(config)) return readScopedState(config);
  const file = readableFile(config);
  if (!file) return { version: 1, bindings: {}, sessions: {}, tasks: [], seen: [] };
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (value.version !== 1 || !Array.isArray(value.tasks)) throw new Error('本机项目记录格式异常。');
  return value;
}

export function createProjectStore(config) {
  const source = readableFile(config);
  const project = registerProject(config);
  const store = createScopedStore(config);
  try {
    if (!store.hasSnapshot() && source) {
      const value = JSON.parse(fs.readFileSync(source, 'utf8'));
      if (value.version !== 1 || !Array.isArray(value.tasks) || !Array.isArray(value.seen)) throw new Error('旧项目记录格式异常，未进行迁移。');
      store.importState(value);
    }
    const ledger = path.join(config.dataDir, 'onebot', scope(config), 'seen.json');
    const importKey = `seen:${scope(config)}`;
    if (!store.imported(importKey) && fs.existsSync(ledger)) {
      const value = JSON.parse(fs.readFileSync(ledger, 'utf8'));
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('QQ 消息去重记录格式异常。');
      store.state.seen = [...new Set([...store.state.seen, ...value])];
    }
    store.state.project = project;
    store.save();
    store.markImported(importKey);
    return store;
  } catch (error) { store.close(); throw error; }
}
