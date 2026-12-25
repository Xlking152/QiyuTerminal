import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireRuntimeLock } from '../src/runtime-lock.mjs';

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-terminal-lock-test-'));
  t.after(() => {
    const resolved = path.resolve(directory);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('qq-terminal-lock-test-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return path.join(directory, 'bridge.lock');
}

test('a live CLI or desktop bridge prevents a second runtime and only the owner releases it', t => {
  const file = temporary(t);
  const lock = acquireRuntimeLock(file, { pid: 111, isAlive: () => true });
  assert.throws(() => acquireRuntimeLock(file, { pid: 222, isAlive: () => true }), /已有中转/);
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...original, nonce: 'another-owner' }));
  assert.equal(lock.release(), false);
  assert.equal(fs.existsSync(file), true);
});

test('an exited owner may be replaced, while malformed locks fail closed', t => {
  const file = temporary(t);
  fs.writeFileSync(file, JSON.stringify({ pid: 100, nonce: 'stale' }));
  const lock = acquireRuntimeLock(file, { pid: 200, isAlive: () => false });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 200);
  assert.equal(lock.release(), true);
  assert.equal(lock.release(), false);
  fs.writeFileSync(file, '{invalid');
  assert.throws(() => acquireRuntimeLock(file, { pid: 300, isAlive: () => false }), /记录异常/);
});

const now = () => Date.parse('2026-10-29T12:00:00.000Z');
const legacy = () => ({ pid: 100, nonce: 'old-process', createdAt: '2026-10-29T01:00:00.000Z' });
const identity = (startedAt = '2026-10-29T08:00:00.000Z') => ({ pid: 100, startedAt });

test('a legacy lock whose live PID belongs to a later OS process is safely replaced without stopping it', t => {
  const file = temporary(t), original = legacy();
  fs.writeFileSync(file, JSON.stringify(original));
  let inspections = 0;
  const lock = acquireRuntimeLock(file, { pid: 200, isAlive: () => true, now,
    inspectProcess(pid) { inspections++; assert.equal(pid, original.pid); return identity(); } });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.pid, 200); assert.equal(inspections, 1);
  assert.equal(saved.createdAt, '2026-10-29T12:00:00.000Z');
  assert.equal(typeof saved.ownerInstance, 'string');
  assert.notEqual(saved.nonce, original.nonce);
  assert.equal(lock.release(), true);
  assert.equal(fs.existsSync(file + '.reap'), false);
});

test('a real live owner and an exact process identity survive clock changes', t => {
  const file = temporary(t);
  for (const original of [legacy(), { ...legacy(), ownerStartedAt: '2026-10-29T08:00:00.000Z' }]) {
    const text = JSON.stringify(original); fs.writeFileSync(file, text);
    const startedAt = original.ownerStartedAt || '2026-10-29T00:59:00.000Z';
    assert.throws(() => acquireRuntimeLock(file, { pid: 200, isAlive: () => true, now,
      inspectProcess: () => identity(startedAt) }), /已有中转/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('unknown, mismatched and invalid OS identity never discard a live owner', t => {
  const file = temporary(t), original = JSON.stringify(legacy());
  for (const inspectProcess of [() => null, () => { throw new Error('OS denied'); },
    () => ({ pid: 101, startedAt: '2026-10-29T08:00:00.000Z' }),
    () => identity('not-a-date'), () => identity('2026-10-30T08:00:00.000Z')]) {
    fs.writeFileSync(file, original);
    assert.throws(() => acquireRuntimeLock(file, { pid: 200, isAlive: () => true, now, inspectProcess }), /已有中转/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.existsSync(file + '.reap'), false);
  }
});

test('malformed or future lock clocks cannot be used to reclaim a live process', t => {
  const file = temporary(t);
  for (const original of [
    { ...legacy(), createdAt: '2026-10-30T01:00:00.000Z' },
    { ...legacy(), createdAt: 'yesterday' },
    { ...legacy(), createdAt: '2026-02-30T01:00:00.000Z' },
    { ...legacy(), ownerStartedAt: 'bad' },
    { ...legacy(), ownerStartedAt: '2026-10-29T11:00:00.000Z' },
  ]) {
    const text = JSON.stringify(original); fs.writeFileSync(file, text);
    assert.throws(() => acquireRuntimeLock(file, { pid: 200, isAlive: () => true, now,
      inspectProcess: () => identity() }), /已有中转/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('a changed nonce during OS inspection is preserved rather than unlinked as stale', t => {
  const file = temporary(t), replacement = { ...legacy(), pid: 300, nonce: 'new-owner' };
  fs.writeFileSync(file, JSON.stringify(legacy()));
  assert.throws(() => acquireRuntimeLock(file, { pid: 200, isAlive: () => true, now,
    inspectProcess() { fs.writeFileSync(file, JSON.stringify(replacement)); return identity(); } }), /锁状态已变化/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), replacement);
  assert.equal(fs.existsSync(file + '.reap'), false);
});

test('fresh writers and releases respect the reaper mutex', t => {
  const file = temporary(t);
  fs.writeFileSync(file + '.reap', 'owned-by-another-check');
  assert.throws(() => acquireRuntimeLock(file, { pid: 200, isAlive: () => false }), /正在检查/);
  assert.equal(fs.existsSync(file), false);
  fs.unlinkSync(file + '.reap');
  const lock = acquireRuntimeLock(file, { pid: 200, isAlive: () => false });
  fs.writeFileSync(file + '.reap', 'owned-by-another-check');
  assert.equal(lock.release(), false);
  assert.equal(fs.existsSync(file), true);
  fs.unlinkSync(file + '.reap');
  assert.equal(lock.release(), true);
});

test('new real-process locks retain the OS start identity using an injectable cached inspector', t => {
  const file = temporary(t);
  let inspections = 0;
  const inspectProcess = pid => { inspections++; return { pid, startedAt: '2026-10-29T01:00:00.000Z' }; };
  const lock = acquireRuntimeLock(file, { isAlive: () => true, inspectProcess, now });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.ownerStartedAt, '2026-10-29T01:00:00.000Z');
  assert.throws(() => acquireRuntimeLock(file, { isAlive: () => true, inspectProcess, now }), /已有中转/);
  assert.equal(inspections, 1);
  lock.release();
});
