import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDescriptor, registeredProjects, registerProject, projectStoreFile, readProjectState, createProjectStore } from '../src/project-storage.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-project-storage-'));
  const stores = [];
  t.after(() => { for (const store of stores) store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, stores, dataDir: path.join(root, '.local'), workspace: path.join(root, 'first'), onebot: { ownerId: '10001', groupId: '30001' } };
}
function openStore(config) { const store = createProjectStore(config); config.stores.push(store); return store; }

test('project reads are side-effect-free and records follow workspace identity rather than name', t => {
  const config = fixture(t);
  assert.equal(registeredProjects(config).length, 1);
  assert.deepEqual(readProjectState(config).tasks, []);
  assert.equal(fs.existsSync(config.dataDir), false);
  assert.equal(projectDescriptor(config).id, projectDescriptor({ ...config, projectName: '改名字' }).id);
});

test('an unconfigured desktop has an empty state and creates no account database', t => {
  const config = fixture(t);
  assert.deepEqual(readProjectState({ ...config, onebot: { ownerId: '', groupId: '' } }).tasks, []);
  assert.equal(fs.existsSync(config.dataDir), false);
});

test('workspace changes isolate conversations and selecting a previous workspace restores its records', t => {
  const first = fixture(t);
  const second = { ...first, workspace: path.join(first.root, 'second'), projectName: '另一个项目' };
  const store = openStore(first);
  store.state.tasks.push({ id: 'task-first', status: 'completed' }); store.save();
  assert.notEqual(projectStoreFile(first), projectStoreFile(second));
  assert.deepEqual(readProjectState(second).tasks, []);
  const other = openStore(second);
  other.state.tasks.push({ id: 'task-second', status: 'completed' }); other.save();
  assert.deepEqual(readProjectState(first).tasks.map(item => item.id), ['task-first']);
  assert.deepEqual(readProjectState(second).tasks.map(item => item.id), ['task-second']);
  assert.equal(registeredProjects(first).length, 2);
});

test('legacy records are copied once to the first owning workspace and original file stays recoverable', t => {
  const first = fixture(t);
  const legacy = path.join(first.dataDir, 'onebot', '10001-30001.json');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  const original = JSON.stringify({ version: 1, bindings: {}, sessions: {}, tasks: [{ id: 'legacy', status: 'completed' }], seen: [] });
  fs.writeFileSync(legacy, original);
  assert.equal(readProjectState(first).tasks[0].id, 'legacy');
  registerProject(first);
  const second = { ...first, workspace: path.join(first.root, 'second') };
  assert.deepEqual(readProjectState(second).tasks, []);
  const migrated = openStore(first);
  assert.equal(migrated.state.tasks[0].id, 'legacy');
  migrated.state.tasks.push({ id: 'new', status: 'completed' }); migrated.save();
  assert.equal(fs.readFileSync(legacy, 'utf8'), original);
  assert.equal(openStore(first).state.tasks.length, 2);
  assert.deepEqual(openStore(second).state.tasks, []);
});

test('switching workspace does not make the same QQ delivery eligible for a second execution', t => {
  const first = fixture(t);
  const store = openStore(first);
  store.state.seen.push('onebot:message-123'); store.save();
  const second = openStore({ ...first, workspace: path.join(first.root, 'second') });
  assert.equal(second.state.seen.includes('onebot:message-123'), true);
  assert.deepEqual(second.state.tasks, []);
});
