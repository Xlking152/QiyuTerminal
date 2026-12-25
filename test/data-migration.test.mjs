import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { migrateData, rollbackDataMigration } from '../src/data-migration.mjs';
import { projectDescriptor, projectStoreFile, createProjectStore, readProjectState } from '../src/project-storage.mjs';
import { scopedDatabaseFile, openPrivateDatabase } from '../src/sqlite-store.mjs';
import { acquireRuntimeLock } from '../src/runtime-lock.mjs';

const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audited-migration-'));
  const config = { projectRoot: root, dataDir: path.join(root, '.local'), workspace: path.join(root, '工作空间'), onebot: { ownerId: '10001', groupId: '30001' } };
  fs.mkdirSync(config.workspace);
  t.after(() => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true }); });
  return config;
}
function write(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); return sha(file); }
function state(config, label) {
  return { version: 1, project: projectDescriptor(config), bindings: {}, sessions: {}, tasks: [{ id: `task-${label}`, prompt: `private-${label}`, status: 'completed' }],
    seen: [`onebot:${label}`], onebot: { messages: [{ id: `in:${label}`, text: `message-${label}`, time: '2026-10-01T01:00:00.000Z' }],
      transcripts: { casual: [{ seq: 1, text: `message-${label}`, time: '2026-10-01T01:00:00.000Z' }], work: [] }, topicStates: {} } };
}

test('audited import discovers verified unregistered project JSON and clean rollback moves new SQLite files', t => {
  const config = fixture(t), other = { ...config, workspace: path.join(config.projectRoot, '另一个工作空间') };
  fs.mkdirSync(other.workspace);
  const source1 = path.join(config.dataDir, 'onebot', '10001-30001.json'), source2 = projectStoreFile(other);
  const hashes = new Map([[source1, write(source1, state(config, 'first'))], [source2, write(source2, state(other, 'second'))]]);
  write(path.join(path.dirname(source2), 'seen.json'), Array.from({ length: 1400 }, (_, i) => `onebot:ledger-${i}`));
  const result = migrateData(config);
  assert.equal(result.status, 'completed'); assert.equal(result.counts.projects, 2); assert.equal(result.counts.tasks, 2); assert.equal(result.counts.messages, 2); assert.equal(result.counts.seen, 1402);
  assert.equal(result.fullyRollbackable, true);
  for (const [file, hash] of hashes) assert.equal(sha(file), hash);
  assert.equal(readProjectState(config).tasks[0].id, 'task-first'); assert.equal(readProjectState(other).tasks[0].id, 'task-second');
  const manifest = JSON.parse(fs.readFileSync(result.manifestFile, 'utf8'));
  assert.equal(manifest.sources.length, 3); assert.ok(manifest.sources.every(row => /^[a-f0-9]{64}$/.test(row.sha256)));
  const db = openPrivateDatabase(scopedDatabaseFile(config), { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM seen').get().count, 1402); }
  finally { db.close(); }
  const rolled = rollbackDataMigration(config, { id: result.id });
  assert.equal(rolled.fullyRolledBack, true); assert.equal(rolled.movedFiles, 2); assert.equal(fs.existsSync(scopedDatabaseFile(config)), false);
  assert.equal(readProjectState(config).tasks[0].id, 'task-first');
  assert.equal(rollbackDataMigration(config, { id: result.id }).alreadyRolledBack, true);
  assert.equal(migrateData(config).counts.tasks, 2);
});

test('rollback refuses changed formal content and never removes new work history', t => {
  const config = fixture(t), source = projectStoreFile(config); write(source, state(config, 'initial'));
  const result = migrateData(config);
  const store = createProjectStore(config);
  store.state.tasks.push({ id: 'after-migration', status: 'completed' }); store.save(); store.close();
  assert.throws(() => rollbackDataMigration(config, { id: result.id }), /已有变化/);
  assert.ok(readProjectState(config).tasks.some(task => task.id === 'after-migration'));
  assert.equal(fs.existsSync(scopedDatabaseFile(config)), true);
});

test('existing SQLite records are checked and retained without overwrite or rollback replacement', t => {
  const config = fixture(t); write(projectStoreFile(config), state(config, 'existing'));
  const store = createProjectStore(config); store.close();
  const before = sha(scopedDatabaseFile(config));
  const result = migrateData(config); assert.equal(result.createdFiles, 0); assert.equal(result.fullyRollbackable, false);
  assert.equal(sha(scopedDatabaseFile(config)), before);
  const rolled = rollbackDataMigration(config, { id: result.id }); assert.equal(rolled.status, 'rolled-back-new-files'); assert.equal(rolled.movedFiles, 0);
  assert.equal(sha(scopedDatabaseFile(config)), before);
  const changed = state(config, 'existing'); changed.onebot.messages[0].text = 'conflicting-source'; write(projectStoreFile(config), changed);
  assert.throws(() => migrateData(config), /冲突或缺失/); assert.equal(sha(scopedDatabaseFile(config)), before);
});

test('unknown project mapping, malformed ledger and held bridge locks fail before database import', t => {
  const config = fixture(t), unknown = path.join(config.dataDir, 'onebot', '10001-30001', 'aaaaaaaaaaaaaaaaaaaa.json');
  write(unknown, { version: 1, tasks: [], seen: [] });
  assert.throws(() => migrateData(config), /未登记/); assert.equal(fs.existsSync(scopedDatabaseFile(config)), false);
  // This is the isolated fixture file created above, never a live app record.
  fs.unlinkSync(unknown);
  write(projectStoreFile(config), state(config, 'valid'));
  const ledger = path.join(path.dirname(projectStoreFile(config)), 'seen.json'); write(ledger, ['onebot:valid', 42]);
  assert.throws(() => migrateData(config), /去重账本/); assert.equal(fs.existsSync(scopedDatabaseFile(config)), false);
  write(ledger, []);
  const lock = acquireRuntimeLock(path.join(config.dataDir, 'bridge.lock'));
  try { assert.throws(() => migrateData(config), /已有中转进程/); }
  finally { lock.release(); }
  const control = openPrivateDatabase(path.join(config.dataDir, 'databases', 'control.sqlite'));
  try {
    control.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,payload TEXT NOT NULL)');
    control.prepare('INSERT INTO settings(key,payload) VALUES(?,?)').run('identity', JSON.stringify({ ownerId: '10002', mainGroupId: '30001' }));
  } finally { control.close(); }
  assert.throws(() => migrateData(config), /另一份主人或主群/);
  assert.equal(fs.existsSync(scopedDatabaseFile(config)), false);
});

test('conflicting legacy and project-specific JSON are never silently omitted', t => {
  const config = fixture(t); write(projectStoreFile(config), state(config, 'specific'));
  write(path.join(config.dataDir, 'onebot', '10001-30001.json'), state(config, 'legacy-only'));
  assert.throws(() => migrateData(config), /来源之间存在冲突或缺失/);
  assert.equal(fs.existsSync(scopedDatabaseFile(config)), false);
});

test('audited reimport respects explicit task deletion but still rejects unrelated and user chat conflicts', t => {
  const config = fixture(t), other = { ...config, workspace: path.join(config.projectRoot, '另一项目') };
  fs.mkdirSync(other.workspace);
  const original = state(config, 'deleted');
  const taskId = original.tasks[0].id;
  original.tasks[0] = { ...original.tasks[0], mode: 'work', status: 'failed', sourceMessageId: 'source-deleted',
    outputs: [{ role: 'codex', text: 'execution-detail-to-remove' }] };
  original.onebot.messages = [
    { id: 'in:deleted', role: 'user', taskId, sourceMessageId: 'source-deleted', text: 'human-request-kept', time: '2026-10-01T01:00:00.000Z' },
    { id: 'out:deleted', role: 'codex', taskId, sourceMessageId: 'source-deleted', text: 'execution-detail-to-remove', time: '2026-10-01T01:01:00.000Z' },
    { id: 'out:legacy', role: 'dsh', sourceMessageId: 'source-deleted', text: 'legacy-detail-to-remove', time: '2026-10-01T01:02:00.000Z' },
    { id: 'out:unrelated', role: 'codex', sourceMessageId: 'source-other', text: 'unrelated-public-chat', time: '2026-10-01T01:03:00.000Z' },
  ];
  original.onebot.transcripts.casual = original.onebot.messages.map((row, index) => ({ ...row, seq: index + 1 }));
  const source = projectStoreFile(config), sourceHash = write(source, original);
  // A task ID alone is not globally unique: the other project owns its own row.
  const otherState = state(other, 'deleted');
  write(projectStoreFile(other), otherState);
  const currentStore = createProjectStore(config);
  try { currentStore.deleteTaskRecord(taskId); }
  finally { currentStore.close(); }
  const otherStore = createProjectStore(other); otherStore.close();
  const result = migrateData(config);
  assert.equal(result.status, 'completed');
  assert.equal(sha(source), sourceHash, 'deletion does not rewrite original JSON backups');
  const current = readProjectState(config);
  assert.equal(current.tasks.some(row => row.id === taskId), false);
  assert.equal(current.onebot.messages.some(row => row.id === 'in:deleted' && row.text === 'human-request-kept'), true);
  assert.equal(current.onebot.messages.some(row => row.id === 'out:unrelated'), true);
  assert.equal(JSON.stringify(current).includes('execution-detail-to-remove'), false);
  assert.equal(JSON.stringify(current).includes('legacy-detail-to-remove'), false);
  assert.equal(readProjectState(other).tasks.some(row => row.id === taskId), true);
  const userConflict = structuredClone(original);
  userConflict.onebot.messages[0].text = 'tampered-human-request';
  write(source, userConflict);
  assert.throws(() => migrateData(config), /冲突或缺失/, 'a deleted task does not exempt user chat from integrity checks');
  const unrelatedConflict = structuredClone(original);
  unrelatedConflict.onebot.messages[3].text = 'tampered-unrelated-chat';
  write(source, unrelatedConflict);
  assert.throws(() => migrateData(config), /冲突或缺失/);
  write(source, original);
  otherState.tasks[0].prompt = 'tampered-other-project';
  write(projectStoreFile(other), otherState);
  assert.throws(() => migrateData(config), /冲突或缺失/, 'deletion markers never exempt another project');
});
