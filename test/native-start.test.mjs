import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { runNativeStart, claimNativeStart } from '../src/desktop/native-start.mjs';

const key = 'QIYU_NATIVE_START_ID';
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-test-'));
  const dir = path.join(root, '.local');
  fs.mkdirSync(dir);
  const events = [], delays = [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root, dir, events, delays, trace: text => events.push(text),
    delay: ms => { delays.push(ms); }, platform: 'win32', desktop: true,
    env: { VAR: 'safe', qiyu_native_start_id: 'stale' },
  };
}

test('the Windows launcher recovers once only before the first application import', async t => {
  const opts = setup(t);
  const calls = [];
  const result = await runNativeStart({ ...opts, launch(env, number) {
    calls.push(number);
    assert.equal(env.VAR, 'safe');
    assert.equal(env.qiyu_native_start_id, undefined);
    if (number === 1) assert.match(env[key], /^[a-f0-9]{32}$/);
    else assert.equal(env[key], undefined);
    return { code: number === 1 ? 2147483651 : -2147483645 };
  } });
  assert.deepEqual(calls, [1, 2]);
  assert.equal(result.code, -2147483645);
  assert.deepEqual(opts.delays, [1200]);
  assert.match(opts.events[0], /STATUS_BREAKPOINT.*retry=1/);
  assert.deepEqual(fs.readdirSync(opts.dir), []);
});

test('a claimed ticket prevents replay even on a breakpoint and cannot leak to a service', async t => {
  const opts = setup(t);
  const calls = [];
  await runNativeStart({ ...opts, launch(env, n) {
    calls.push(n);
    const copy = { ...env };
    assert.equal(claimNativeStart(opts.root, env), true);
    assert.equal(env[key], undefined);
    assert.throws(() => claimNativeStart(opts.root, copy));
    return { code: -2147483645 };
  } });
  assert.deepEqual(calls, [1]);
  assert.deepEqual(opts.delays, []);
  assert.deepEqual(fs.readdirSync(opts.dir), []);
});

test('normal exit, other crashes, signals, start errors, probes and smoke checks always count the first attempt', async t => {
  const opts = setup(t);
  for (const [status, config = {}] of [
    [{code: 0}], [{code: 1}], [{code: 2147483651, signal: 'SIGTERM'}],
    [{code: 2147483651, error: Error('launch')}], [{code: 2147483651}, {allowRetry:false}],
    [{code: 2147483651}, {desktop:false}], [{code: 2147483651}, {platform:'linux'}],
  ]) {
    const calls = [];
    assert.equal(await runNativeStart({ ...opts, ...config, launch(env, n) {
      calls.push(n);
      assert.equal(Boolean(env[key]), config.desktop !== false && config.platform !== 'linux');
      return status;
    }}), status);
    assert.deepEqual(calls, [1]);
    assert.deepEqual(fs.readdirSync(opts.dir), []);
  }
  await assert.rejects(runNativeStart({ ...opts, launch() { throw Error('spawn'); } }), /spawn/);
  assert.deepEqual(fs.readdirSync(opts.dir), []);
  assert.deepEqual(opts.delays, []);
});

test('missing, malformed, relinked and changed tickets fail closed without deleting other files', async t => {
  const opts = setup(t);
  const other = path.join(opts.root, 'unrelated');
  fs.writeFileSync(other, 'unchanged');
  assert.throws(() => claimNativeStart(opts.root, { [key]:'../unrelated' }));
  for (const replace of ['missing', 'changed', 'link']) {
    const calls = [];
    await runNativeStart({ ...opts, launch(env, n) {
      calls.push(n);
      const file = path.join(opts.dir, 'native-start-' + env[key] + '.pending');
      fs.unlinkSync(file);
      if (replace === 'link') fs.linkSync(other, file);
      else if (replace === 'changed') fs.writeFileSync(file, 'other');
      assert.throws(() => claimNativeStart(opts.root, env));
      return { code: 2147483651 };
    }});
    assert.deepEqual(calls, [1]);
  }
  assert.equal(fs.readFileSync(other,'utf8'), 'unchanged');
  assert.equal(fs.readdirSync(opts.dir).length, 2);
  assert.deepEqual(opts.delays, []);
});

test('an unavailable ticket directory permits a single unguarded start, never recovery', async t => {
  const opts = setup(t);
  fs.rmdirSync(opts.dir);
  fs.symlinkSync(opts.root, opts.dir, process.platform === 'win32' ? 'junction' : 'dir');
  const calls = [];
  try {
    await runNativeStart({ ...opts, launch(env, n) {
      calls.push(n);
      assert.equal(env[key],undefined);
      return { code: 2147483651 };
    }});
    assert.deepEqual(calls, [1]);
    assert.deepEqual(opts.delays, []);
    assert.deepEqual(fs.readdirSync(opts.root), ['.local']);
  } finally { fs.unlinkSync(opts.dir); }
});
