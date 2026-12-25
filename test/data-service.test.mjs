import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DataService, shanghaiDay } from '../src/data-service.mjs';
import { createScopedStore, readScopedState, readGroupStates, scopedDatabaseFile, openPrivateDatabase } from '../src/sqlite-store.mjs';

const DAY = 86_400_000;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-layered-db-'));
  let clock = Date.parse('2026-10-28T00:00:00Z');
  const services = []; const stores = [];
  const config = { projectRoot: root, dataDir: path.join(root, '.local'), workspace: path.join(root, 'workspace'), onebot: { ownerId: '10001', groupId: '30001' } };
  fs.mkdirSync(config.workspace);
  const service = new DataService({ root, ownerId: '10001', mainGroupId: '30001', now: () => clock }); services.push(service);
  t.after(() => { for (const store of stores) store.close(); for (const s of services) s.close(); assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, config, service, stores, services, now: () => clock, setTime: value => { clock = value; } };
}

test('only the configured main group is seeded and personal facts never load into temporary groups', t => {
  const f = fixture(t);
  assert.equal(f.service.listGroups().length, 1);
  assert.equal(f.service.getGroup('39999'), null);
  const added = f.service.saveGroup({ id: '30002', name: '临时讨论' });
  assert.equal(added.kind, 'temporary'); assert.equal(added.retentionDays, 30); assert.equal(added.workDailyLimit, 10);
  assert.equal(added.messageSyncIntervalMinutes,5);
  assert.equal(f.service.saveGroup({id:'30002',proactiveIntervalMinutes:4}).messageSyncIntervalMinutes,4);
  assert.equal(f.service.saveGroup({id:'30002',messageSyncIntervalMinutes:1,proactiveIntervalMinutes:8}).messageSyncIntervalMinutes,1);
  for(const n of [0,1441])assert.throws(()=>f.service.saveGroup({id:'30002',messageSyncIntervalMinutes:n}),/1–1440/);
  assert.throws(() => f.service.saveGroup({ id: '30002', retentionDays: 60 }), /30天/);
  assert.throws(() => f.service.saveGroup({ id: '30002', kind: 'main' }), /主群/);
  assert.throws(() => f.service.savePersonal({ text: 'private fact' }), /确认/);
  assert.throws(() => f.service.savePersonal({ text: 'private fact', confirmed: true, actorId: '10002' }), /确认/);
  f.service.savePersonal({ text: 'private fact', actorId: '10001', expectedVersion:0 });
  assert.equal(f.service.getPersonal().text, 'private fact');
  assert.equal(f.service.getPersonal({ groupId: '30002' }), null);
  assert.throws(() => new DataService({ root: f.root, ownerId: '10002', mainGroupId: '30001' }), /主人账号/);
});

test('ten daily work reservations are atomic, idempotent, group-local and reset on Shanghai midnight', t => {
  const f = fixture(t);
  f.service.saveGroup({ id: '30002' }); f.service.saveGroup({ id: '30003' });
  f.setTime(Date.parse('2026-10-28T15:59:59Z'));
  assert.equal(shanghaiDay(f.now()), '2026-10-28');
  for (let i = 1; i <= 10; i++) {
    const result = f.service.reserveWork('30002', `run-${i}`);
    assert.equal(result.allowed, true); assert.equal(result.used, i); assert.equal(result.newlyReached, i === 10);
  }
  assert.equal(f.service.reserveWork('30002', 'run-11').allowed, false);
  assert.equal(f.service.reserveWork('30002', 'run-10').used, 10);
  assert.equal(f.service.reserveWork('30003', 'run-11').used, 1);
  assert.equal(f.service.claimLimitNotice('30002', '2026-10-28', 10), true);
  assert.equal(f.service.claimLimitNotice('30002', '2026-10-28', 10), false);
  f.service.saveGroup({ id: '30002', workDailyLimit: 11 });
  assert.equal(f.service.reserveWork('30002', 'run-11').allowed, true);
  assert.equal(f.service.reserveWork('30002', 'run-12').allowed, false);
  f.setTime(Date.parse('2026-10-28T16:00:00Z'));
  assert.equal(shanghaiDay(f.now()), '2026-10-29');
  assert.equal(f.service.reserveWork('30002', 'next-day').used, 1);
  assert.equal(f.service.getUsage('30001').limit, null);
});

test('work grants are exact one-run authorizations and paused groups cannot start work', t => {
  const f = fixture(t); f.service.saveGroup({ id: '30002' });
  assert.throws(() => f.service.grantWork({ groupId: '30002', taskId: 't1', goal: 'implement', workspace: f.config.workspace, actorId: '10002' }), /主人/);
  const grant = f.service.grantWork({ groupId: '30002', taskId: 't1', goal: 'implement', workspace: f.config.workspace, actorId: '10001' });
  assert.equal(f.service.consumeGrant(grant.id, 'run1').runId, 'run1');
  assert.equal(f.service.consumeGrant(grant.id, 'run1').runId, 'run1');
  assert.throws(() => f.service.consumeGrant(grant.id, 'run2'), /授权/);
  f.service.finishGrant(grant.id);
  assert.throws(() => f.service.consumeGrant(grant.id, 'run1'), /授权/);
  f.service.setExternalPaused(true);
  assert.equal(f.service.reserveWork('30002', 'run3').allowed, false);
  assert.throws(() => f.service.grantWork({ groupId: '30002', taskId: 't2', goal: 'implement', workspace: f.config.workspace }), /未启用/);
});

test('temporary expiry filters reads before physical cleanup and invalidates old sessions and late writes', t => {
  const f = fixture(t); const group = f.service.saveGroup({ id: '30002' });
  const store = createScopedStore(f.config, { groupId: group.id, kind: group.kind, now: f.now }); f.stores.push(store);
  const savedAt = f.now();
  store.state.tasks.push({ id: 'expired-task', createdAt: new Date(savedAt).toISOString(), status: 'completed' });
  store.state.onebot = { messages: [{ id: 'old-message', text: 'temporary-private-marker', time: new Date(savedAt).toISOString() }],
    transcripts: { casual: [{ seq: 1, text: 'old context', time: new Date(savedAt).toISOString() }], work: [] },
    sessions: { casual: { codex: 'old-native-session' }, work: {} }, cursors: { casual: { codex: 1 }, work: {} },
    discussionSessions: { dsh: 'old-discussion' }, topicStates: {} };
  store.state.seen.push('onebot:old-message'); store.save();
  assert.equal(store.expiresAt, savedAt + 30 * DAY);
  f.setTime(savedAt + 30 * DAY + 1);
  const read = readScopedState(f.config, { groupId: group.id, kind: group.kind, now: f.now });
  assert.deepEqual(read.tasks, []); assert.deepEqual(read.onebot.messages, []); assert.deepEqual(read.onebot.sessions.casual, {});
  const outcome = f.service.cleanup();
  assert.equal(outcome.groups.length, 1); assert.equal(f.service.getGroup('30002').generation, 1);
  assert.throws(() => store.save(), /清理/);
  const next = createScopedStore(f.config, { groupId: '30002', kind: 'temporary', generation: 1, now: f.now }); f.stores.push(next);
  assert.equal(next.hasSeen('onebot:old-message'), false);
  assert.equal(JSON.stringify(next.state).includes('temporary-private-marker'), false);
});

test('permanent archives survive bounded runtime views and retain a durable cross-project seen ledger', t => {
  const f = fixture(t);
  const store = createScopedStore(f.config, { now: f.now }); f.stores.push(store);
  for (let i = 0; i < 150; i++) store.state.tasks.push({ id: `task-${i}`, status: 'completed', createdAt: new Date(f.now() + i).toISOString() });
  store.state.seen = Array.from({ length: 1500 }, (_, i) => `onebot:${i}`); store.save();
  assert.equal(store.state.tasks.length, 100); assert.equal(store.history({ kind: 'task', limit: 1000 }).length, 150);
  assert.equal(store.hasSeen('onebot:0'), true);
  const second = createScopedStore({ ...f.config, workspace: path.join(f.root, 'other-project') }, { now: f.now }); f.stores.push(second);
  assert.equal(second.hasSeen('onebot:0'), true); assert.deepEqual(second.state.tasks, []);
  f.setTime(f.now() + 90 * DAY); f.service.cleanup();
  assert.equal(store.history({ kind: 'task', limit: 1000 }).length, 150);
});

test('retention cannot be extended to resurrect expired temporary records', t => {
  const f = fixture(t); f.service.saveGroup({ id: '30002' });
  const store = createScopedStore(f.config, { groupId: '30002', kind: 'temporary', now: f.now }); f.stores.push(store);
  store.state.tasks.push({ id: 'original-expiry', status: 'completed' }); store.save();
  f.setTime(f.now() + 31 * DAY);
  assert.throws(() => f.service.saveGroup({ id: '30002', retentionDays: 60 }), /30天/);
  assert.deepEqual(readScopedState(f.config, { groupId: '30002', kind: 'temporary', retentionDays: 60, now: f.now }).tasks, []);
  f.service.cleanup();
  assert.throws(() => store.history({ kind: 'task' }), /清理/);
  const next = createScopedStore(f.config, { groupId: '30002', kind: 'temporary', generation: 1, retentionDays: 60, now: f.now }); f.stores.push(next);
  assert.equal(next.history({ kind: 'task' }).length, 0);
});

test('temporary requests, topic titles and dedup snapshots expire before cleanup', t => {
  const f = fixture(t); f.service.saveGroup({ id: '30002' });
  const store = createScopedStore(f.config, { groupId: '30002', kind: 'temporary', now: f.now }); f.stores.push(store);
  store.state.onebot = { workRequests: [{ id: 'request1', goal: 'old private goal', time: f.now() }],
    topics: [{ id: 'default', title: 'old private title', createdAt: f.now() }],
    messages: [], transcripts: { casual: [], work: [] }, sessions: { casual: {}, work: {} }, topicStates: {} };
  store.state.seen.push('onebot:expired'); store.save();
  f.setTime(f.now() + 30 * DAY + 1);
  const read = readScopedState(f.config, { groupId: '30002', now: f.now });
  assert.deepEqual(read.onebot.workRequests, []); assert.deepEqual(read.seen, []);
  assert.equal(read.onebot.topics[0].title, '默认主题');
  assert.equal(JSON.stringify(read).includes('old private'), false);
  const outcome = f.service.cleanup(); assert.equal(outcome.groups.length, 1);
  const db = openPrivateDatabase(scopedDatabaseFile(f.config, '30002'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS count FROM records').get().count, 0); }
  finally { db.close(); }
});

test('temporary saves preserve active coordinator room and task object references', t => {
  const f = fixture(t); f.service.saveGroup({ id: '30002' });
  const store = createScopedStore(f.config, { groupId: '30002', kind: 'temporary', now: f.now }); f.stores.push(store);
  const task = { id: 'live-task', status: 'running', stages: [] };
  const room = { messages: [], transcripts: { casual: [], work: [] }, sessions: { casual: {}, work: {} }, topicStates: {} };
  store.state.tasks.push(task); store.state.onebot = room; store.save();
  assert.equal(store.state.tasks[0], task); assert.equal(store.state.onebot, room);
  task.stages.push({ role: 'dsh', status: 'completed' }); room.messages.push({ id: 'live-message', text: 'a later provider reply', time: f.now() }); store.save();
  const snapshot = readScopedState(f.config, { groupId: '30002', now: f.now });
  assert.equal(snapshot.tasks[0].stages.length, 1); assert.equal(snapshot.onebot.messages[0].text, 'a later provider reply');
});

test('offline group reads collect each project and filter expired temporary content without creating unknown groups', t => {
  const f = fixture(t); f.service.saveGroup({ id: '30002' });
  assert.deepEqual(readGroupStates(f.config, { groupId: '39999', now: f.now }), []);
  assert.equal(fs.existsSync(scopedDatabaseFile(f.config, '39999')), false);
  const old = createScopedStore(f.config, { groupId: '30002', kind: 'temporary', now: f.now }); f.stores.push(old);
  old.state.tasks.push({ id: 'old-project-task', status: 'completed' }); old.state.seen.push('onebot:old-project'); old.save();
  f.setTime(f.now() + 31 * DAY);
  const current = createScopedStore({ ...f.config, workspace: path.join(f.root, 'second-project') }, { groupId: '30002', kind: 'temporary', now: f.now }); f.stores.push(current);
  current.state.tasks.push({ id: 'current-project-task', status: 'completed' }); current.state.seen.push('onebot:current-project'); current.save();
  const rows = readGroupStates(f.config, { groupId: '30002', now: f.now });
  assert.equal(rows.length, 2); assert.equal(new Set(rows.map(row => row.projectId)).size, 2);
  assert.deepEqual(rows.flatMap(row => row.state.tasks.map(task => task.id)), ['current-project-task']);
  for (const row of rows) assert.deepEqual(row.state.seen, ['onebot:current-project']);
  assert.deepEqual(readGroupStates(f.config, { groupId: '', now: f.now }), []);
});

test('concurrent SQLite connections reserve at most ten distinct work runs', async t => {
  const f = fixture(t); f.service.saveGroup({ id: '30002' });
  const moduleUrl = new URL('../src/data-service.mjs', import.meta.url).href;
  const start = prefix => new Promise((resolve, reject) => {
    const worker = new Worker(`(async () => {
      const { parentPort, workerData } = require('node:worker_threads');
      const { DataService } = await import(workerData.moduleUrl);
      const service = new DataService({ root: workerData.root, ownerId: '10001', mainGroupId: '30001', now: () => workerData.now });
      try {
        const results = Array.from({ length: 10 }, (_, index) => service.reserveWork('30002', workerData.prefix + index));
        parentPort.postMessage(results);
      } finally { service.close(); }
    })().catch(error => { throw error; });`, { eval: true, workerData: { root: f.root, now: f.now(), moduleUrl, prefix } });
    worker.once('message', resolve); worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error('quota worker failed')); });
  });
  const results = (await Promise.all([start('a-'), start('b-')])).flat();
  assert.equal(results.filter(item => item.allowed).length, 10);
  assert.equal(results.filter(item => item.newlyReached).length, 1);
  assert.equal(f.service.getUsage('30002').used, 10);
  f.service.saveGroup({ id: '30002', workDailyLimit: 0 });
  assert.equal(f.service.reserveWork('30002', 'disabled').allowed, false);
});

test('private SQLite rejects junction ancestors without changing the linked target ACL', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-db-junction-'));
  const outside = path.join(root, 'outside'); const link = path.join(root, 'link'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => { fs.unlinkSync(link); fs.rmdirSync(outside); fs.rmdirSync(root); });
  assert.throws(() => openPrivateDatabase(path.join(link, 'private.sqlite')), /联接/);
  assert.equal(fs.readdirSync(outside).length, 0);
});
