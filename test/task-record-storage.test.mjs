import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScopedStore, readScopedState, readGroupStates, deleteScopedTaskRecords, isScopedTaskRecordDeleted,
  scopedDatabaseFile, cleanupScopedDatabase, openPrivateDatabase } from '../src/sqlite-store.mjs';

const DAY = 86_400_000;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-task-records-'));
  let now = Date.parse('2026-10-01T00:00:00Z');
  const config = { projectRoot: root, dataDir: path.join(root, '.local'), workspace: path.join(root, 'workspace'), onebot: { ownerId: '10001', groupId: '30001' } };
  const stores = [];
  const create = (overrides = {}, options = {}) => { const store = createScopedStore({ ...config, ...overrides }, { now: () => now, ...options }); stores.push(store); return store; };
  t.after(() => { for (const store of stores) store.close(); assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, config, create, now: () => now, advance: days => now += days * DAY };
}
function state(store, now, id = 'finished', status = 'failed', mode = 'work') {
  const at = new Date(now).toISOString();
  store.state.tasks.push({ id, status, mode, sourceMessageId: `qq-${id}`, topicId: 'default', startedAt: at,
    prompt: `USER-REQUEST-${id}`, outputs: [{ role: 'codex', text: `PRIVATE-DETAIL-${id}`, sessionId: 'old-native' }],
    events: [{ type: 'command', command: `PRIVATE-DETAIL-${id}` }], stages: [{ role: 'codex', phase: 'discuss', status: 'completed' }] });
  store.state.onebot ||= { activeTopicId: 'default', messages: [], sessionsInfo: [],
    sessions: { work: { codex: 'old-native' }, casual: {} }, cursors: { work: { codex: 9 }, casual: {} },
    discussionSessions: { dsh: 'old-discussion' }, discussionCursors: { dsh: 8 },
    transcripts: { work: [], casual: [] }, topicStates: {} };
  const room = store.state.onebot;
  room.messages.push({ id: `user-${id}`, role: 'user', text: `USER-REQUEST-${id}`, time: at, taskId: id, sourceMessageId: `qq-${id}` },
    { id: `assistant-${id}`, role: 'codex', text: `PRIVATE-DETAIL-${id}`, time: at, taskId: id, sourceMessageId: `qq-${id}` });
  room.transcripts.work.push({ seq: room.transcripts.work.length + 1, role: 'user', text: `USER-REQUEST-${id}`, time: at, taskId: id, sourceMessageId: `qq-${id}` },
    { seq: room.transcripts.work.length + 2, role: 'codex', text: `PRIVATE-DETAIL-${id}`, time: at, taskId: id, sourceMessageId: `qq-${id}` });
  room.sessionsInfo.push({ role: 'codex', mode, topicId: 'default', sessionId: 'old-native', taskId: id, time: at });
  store.state.seen.push(`onebot:${id}`);
  store.save();
}

test('deletion removes all owned details, keeps human messages and work files, and cannot revive from stale stores or import', t => {
  const f = fixture(t), store = f.create(); state(store, f.now());
  fs.mkdirSync(f.config.workspace, { recursive: true }); const artifact = path.join(f.config.workspace, 'result.txt'); fs.writeFileSync(artifact, 'real artifact');
  const old = JSON.parse(JSON.stringify(store.state)), stale = f.create();
  const room = store.state.onebot;
  const result = store.deleteTaskRecord('finished');
  assert.equal(result.deletedCount, 1); assert.equal(result.taskRecordLog.length, 1);
  assert.equal(store.state.onebot, room);
  assert.equal(store.state.tasks.length, 0); assert.equal(store.state.onebot.messages.length, 1);
  assert.equal(store.state.onebot.messages[0].role, 'user');
  assert.equal(store.state.onebot.transcripts.work.length, 1); assert.equal(store.state.onebot.sessionsInfo.length, 0);
  assert.deepEqual(store.state.onebot.sessions.work, {}); assert.deepEqual(store.state.onebot.discussionSessions, {});
  assert.equal(store.state.onebot.cursors.work.codex, 0); assert.equal(store.state.onebot.discussionCursors.codex, 0);
  assert.equal(store.hasSeen('onebot:finished'), true); assert.equal(fs.readFileSync(artifact, 'utf8'), 'real artifact');
  assert.doesNotMatch(JSON.stringify(store.state), /PRIVATE-DETAIL/);
  for (const kind of ['task', 'message', 'transcript', 'session']) assert.doesNotMatch(JSON.stringify(store.history({ kind })), /PRIVATE-DETAIL/);
  stale.save(); assert.doesNotMatch(JSON.stringify(readScopedState(f.config)), /PRIVATE-DETAIL/);
  store.importState(old); store.save(); assert.doesNotMatch(JSON.stringify(readScopedState(f.config)), /PRIVATE-DETAIL/);
  assert.equal(store.deleteTaskRecord('finished').alreadyDeletedCount, 1);
  assert.equal(isScopedTaskRecordDeleted(f.config, { taskId: 'finished' }), true);
  assert.equal(isScopedTaskRecordDeleted(f.config, { sourceMessageId: 'qq-finished' }), true);
  // A fresh task can keep its own new native session after the deletion revision.
  store.state.onebot.sessions.work.codex = 'fresh-native'; store.save();
  assert.equal(readScopedState(f.config).onebot.sessions.work.codex, 'fresh-native');
});

test('scopes are exact, pending tasks cannot be deleted, and a batch never expands its confirmed IDs', t => {
  const f = fixture(t), a = f.create(), b = f.create({ workspace: path.join(f.root, 'other') }), c = f.create({}, { groupId: '30002', kind: 'temporary' });
  state(a, f.now(), 'same'); state(b, f.now(), 'same'); state(c, f.now(), 'same');
  state(a, f.now(), 'waiting', 'awaiting-user');
  assert.throws(() => a.deleteTaskRecord('waiting'), /不能删除/);
  assert.throws(() => a.deleteTaskRecords(['same', 'waiting']), /不能删除/);
  assert.equal(a.state.tasks.some(row => row.id === 'same'), true);
  state(a, f.now(), 'new-failure');
  assert.equal(a.deleteTaskRecords(['same'], { failedOnly: true }).deletedCount, 1);
  assert.equal(a.state.tasks.some(row => row.id === 'new-failure'), true);
  assert.equal(b.state.tasks.some(row => row.id === 'same'), true); assert.equal(c.state.tasks.some(row => row.id === 'same'), true);
  assert.equal(isScopedTaskRecordDeleted({ ...f.config, workspace: b.config.workspace }, { taskId: 'same' }), false);
  assert.equal(isScopedTaskRecordDeleted(f.config, { groupId: '30002', taskId: 'same' }), false);
  const other = readGroupStates(f.config).find(row => row.projectId === b.projectId);
  assert.equal(other.state.tasks.some(row => row.id === 'same'), true);
});

test('failed-only cleanup is work-only and compact logs are capped without dropping durable tombstones', t => {
  const f = fixture(t), store = f.create();
  state(store, f.now(), 'casual', 'failed', 'casual'); state(store, f.now(), 'complete', 'completed');
  for (let i = 0; i < 105; i++) store.state.tasks.push({ id: `failure-${i}`, mode: 'work', status: 'failed', startedAt: new Date(f.now()).toISOString(),
    prompt: 'MUST-NOT-BE-IN-LOG', error: 'MUST-NOT-BE-IN-LOG', outputs: [{ text: 'MUST-NOT-BE-IN-LOG' }] });
  store.save();
  const result = store.compactTaskRecords();
  assert.equal(result.deletedCount, 105); assert.equal(result.taskRecordLog.length, 100);
  assert.ok(result.taskRecordLog.every(row => Array.from(row.summary).length <= 200 && row.projectId === store.projectId && Number.isFinite(Date.parse(row.deletedAt))));
  assert.doesNotMatch(JSON.stringify(result.taskRecordLog), /MUST-NOT-BE-IN-LOG/);
  assert.deepEqual(store.state.tasks.map(row => row.id).sort(), []); // Bounded live view had already archived the two older tasks.
  assert.equal(store.history({ kind: 'task', limit: 1000 }).some(row => row.id === 'casual'), true);
  assert.equal(store.history({ kind: 'task', limit: 1000 }).some(row => row.id === 'complete'), true);
  assert.equal(isScopedTaskRecordDeleted(f.config, { taskId: 'failure-0' }), true);
});

test('temporary logs expire immediately and physical cleanup removes only expired deletion metadata', t => {
  const f = fixture(t), store = f.create({}, { groupId: '30002', kind: 'temporary' }); state(store, f.now()); store.deleteTaskRecord('finished');
  const scope = { groupId: '30002', projectId: store.projectId, now: f.now };
  assert.equal(isScopedTaskRecordDeleted(f.config, { ...scope, taskId: 'finished' }), true);
  f.advance(31);
  assert.deepEqual(readScopedState(f.config, { groupId: '30002', now: f.now }).taskRecordLog, []);
  assert.equal(isScopedTaskRecordDeleted(f.config, { ...scope, taskId: 'finished' }), false);
  const result = cleanupScopedDatabase(store.file, { now: f.now() });
  assert.equal(result.changed, true);
  assert.throws(() => store.save(), /旧任务/);
  store.close();
  const db = openPrivateDatabase(store.file, { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM task_record_log').get().count, 0); assert.equal(db.prepare('SELECT COUNT(*) AS count FROM task_record_tombstones').get().count, 0); }
  finally { db.close(); }
});

test('read-only legacy database reads stay compatible and unknown scopes never create databases', t => {
  const f = fixture(t);
  assert.equal(isScopedTaskRecordDeleted(f.config, { taskId: 'unknown' }), false);
  assert.equal(fs.existsSync(scopedDatabaseFile(f.config)), false);
  const store = f.create(); state(store, f.now()); store.close();
  const db = openPrivateDatabase(store.file); db.exec('DROP TABLE task_record_tombstones; DROP TABLE task_record_log'); db.close();
  assert.equal(readScopedState(f.config).tasks.length, 1);
  assert.equal(readGroupStates(f.config)[0].state.tasks.length, 1);
  assert.equal(isScopedTaskRecordDeleted(f.config, { taskId: 'finished' }), false);
  assert.equal(deleteScopedTaskRecords(f.config, { projectId: store.projectId, taskIds: ['finished'] }).deletedCount, 1);
});
