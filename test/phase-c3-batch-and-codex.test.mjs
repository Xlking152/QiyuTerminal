import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../src/extension-host.mjs';
import { AgentAdapters, AgentRegistry } from '../src/agent-registry.mjs';
import { createAgents } from '../src/desktop/agent-catalog.mjs';
import { localWork } from '../src/local-work.mjs';
import { runSequentialProbes, runStaggeredQqStart } from '../src/desktop/ui/batch-start.mjs';
import { CodexProvider } from '../src/providers/codex.mjs';

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('runSequentialProbes serializes probes with gapMs and retries once on failure', async () => {
  let active = 0;
  let peak = 0;
  const sleeps = [];
  const attempts = new Map();
  const order = [];

  const summary = await runSequentialProbes({
    items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }],
    gapMs: 600,
    retryDelayMs: 800,
    sleep: async ms => { sleeps.push(ms); },
    probeOne: async item => {
      active++;
      peak = Math.max(peak, active);
      const count = (attempts.get(item.id) || 0) + 1;
      attempts.set(item.id, count);
      order.push(`${item.id}#${count}`);
      active--;
      if (item.id === 'b' && count === 1) return { ok: false, detail: 'transient timeout' };
      if (item.id === 'c') throw new Error('hard fail');
      if (item.id === 'd') return false; // cancelled: must NOT retry
      return { ok: true };
    },
  });

  assert.equal(peak, 1, 'probes must never run concurrently');
  assert.deepEqual(order, ['a#1', 'b#1', 'b#2', 'c#1', 'c#2', 'd#1']);
  assert.equal(summary.okCount, 2);
  assert.equal(summary.retriedCount, 1);
  assert.equal(summary.fails.length, 2);
  assert.equal(summary.fails[0].item.id, 'c');
  assert.equal(summary.fails[1].item.id, 'd');
  assert.equal(summary.fails[1].detail, '已取消');
  assert.ok(sleeps.includes(600));
  assert.ok(sleeps.includes(800));
});

test('runStaggeredQqStart waits for webReady/online (>=1.5s), reconnects running accounts, and retries once', async () => {
  let clock = 0;
  const sleeps = [];
  const log = [];
  const readyAt = { a1: 2400, a2: 99999 };
  const attempts = new Map();

  const summary = await runStaggeredQqStart({
    accounts: [
      { id: 'a1', running: false, online: false },
      { id: 'a2', running: true, online: false },
      { id: 'a3', running: false, online: false },
    ],
    gapMs: 1500,
    waitReadyMs: 6000,
    pollMs: 400,
    retryDelayMs: 1000,
    now: () => clock,
    sleep: async ms => { sleeps.push(ms); clock += ms; },
    startOne: async a => {
      const n = (attempts.get(a.id) || 0) + 1;
      attempts.set(a.id, n);
      log.push({ action: 'start', id: a.id, at: clock, attempt: n });
      if (a.id === 'a3' && n === 1) throw new Error('port busy');
    },
    connectOne: async a => {
      const n = (attempts.get(a.id) || 0) + 1;
      attempts.set(a.id, n);
      log.push({ action: 'connect', id: a.id, at: clock, attempt: n });
    },
    readAccount: async id => ({
      webReady: clock >= (readyAt[id] ?? Infinity),
      online: false,
    }),
  });

  assert.equal(summary.started, 2);
  assert.equal(summary.reconnected, 1);
  assert.equal(summary.fails.length, 0);

  const a1Start = log.find(x => x.id === 'a1').at;
  const a2Connect = log.find(x => x.id === 'a2');
  const a3First = log.find(x => x.id === 'a3' && x.attempt === 1);
  const a3Retry = log.find(x => x.id === 'a3' && x.attempt === 2);

  assert.equal(a2Connect.action, 'connect', 'running but offline account must reconnect instead of skipping');
  assert.ok(a2Connect.at - a1Start >= 2400, 'must wait until previous account reaches webReady');
  assert.ok(a3First.at - a2Connect.at >= 6000, 'must wait up to waitReadyMs when previous account is not yet ready');
  assert.ok(a3Retry.at - a3First.at >= 1000, 'must retry once after retryDelayMs');
});

test('builtin.codex-desktop restricts read/execute strictly to operation=work and preserves rules', async t => {
  const dir = makeTempDir('qiyu-codex-desk-');
  const host = new Host();
  t.after(() => { host.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const agents = createAgents(host, { config: () => ({ workspace: dir, codex: {}, dsh: {}, agy: {} }) }, dir);
  const adapter = agents.adapters.get('builtin.codex-desktop');
  assert.ok(adapter.capabilities.includes('read'));
  assert.ok(adapter.capabilities.includes('execute'));

  // Non-work channels MUST hard-reject read and execute!
  for (const op of ['chat', 'qq', 'compact']) {
    for (const cap of ['read', 'execute']) {
      assert.throws(
        () => adapter.invoke({}, { operation: op, capability: cap, payload: { text: 'no' }, cwd: dir }),
        /仅限任务中心/,
      );
    }
  }

  // Work mode passes mode='work', plainChat=false, correct access, and keeps onApproval deny-all
  const seen = [];
  const fakeClient = {
    qqMode: false,
    run: async opts => { seen.push(opts); return { text: 'ok' }; },
  };
  await adapter.invoke(fakeClient, { operation: 'work', capability: 'read', payload: { text: 'plan' }, cwd: dir });
  await adapter.invoke(fakeClient, { operation: 'work', capability: 'execute', payload: { text: 'apply' }, cwd: dir });
  assert.equal(seen[0].mode, 'work');
  assert.equal(seen[0].access, 'read-only');
  assert.equal(seen[0].plainChat, false);
  assert.equal(await seen[0].onApproval(), false);
  assert.equal(seen[1].mode, 'work');
  assert.equal(seen[1].access, 'execute');
  assert.equal(seen[1].plainChat, false);
  assert.equal(await seen[1].onApproval(), false);

  // AgentRegistry.configure preserves read/execute for builtin.codex-desktop and keeps memory=false
  const created = await agents.manage({ operation: 'create', name: '示例甲', adapterId: 'builtin.codex-desktop' });
  await agents.manage({
    operation: 'configure',
    id: created.id,
    revision: created.revision,
    adapterId: 'builtin.codex-desktop',
    model: '',
    effort: 'medium',
    rules: { text: true, memory: true, read: true, execute: true },
  });
  const saved = agents.current(agents.profile(created.id));
  assert.deepEqual(saved.rules, { text: true, memory: false, read: true, execute: true });
  agents.close();
});

test('CodexProvider desktopBridge allows isolated work mode (read-only & execute) while keeping QQ/casual lock intact', async t => {
  const dir = makeTempDir('qiyu-codex-prov-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prov = new CodexProvider({ cwd: dir, sessionStorage: 'desktop-bridge', home: path.join(dir, 'home') });

  // Casual without ownedConversation MUST still be blocked
  await assert.rejects(
    () => prov.run({ prompt: 'hi', cwd: dir, mode: 'casual', access: 'read-only' }),
    /仅允许专属会话/,
  );

  // External chat without qqSandbox MUST still be blocked
  await assert.rejects(
    () => prov.run({ prompt: 'hi', cwd: dir, mode: 'work', access: 'read-only', externalChat: true }),
    /仅允许专属会话|尚未通过无工具/,
  );
});

test('builtin.codex-desktop works inside Hive workflow with read-only draft, approved execute, and review', async t => {
  const dir = makeTempDir('qiyu-codex-hive-');
  const host = new Host();
  const adapters = new AgentAdapters();
  const agents = new AgentRegistry({ host, adapters });
  t.after(() => { host.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const steps = [];
  let xiaoyuId = '';
  adapters.register({
    id: 'builtin.codex-desktop',
    label: 'Codex · 原生账号',
    host: 1,
    protocol: 'managed',
    capabilities: ['probe', 'text', 'read', 'execute'],
    create: () => ({ probe: () => ({ ok: true, capabilities: ['text', 'read', 'execute'] }) }),
    invoke: async (_c, { operation, capability, payload }) => {
      assert.equal(operation, 'work');
      steps.push(capability);
      const txt = String(payload?.text || '');
      if (txt.includes('总控规划者')) {
        return { text: JSON.stringify({ plan: '示例甲总控方案', subtasks: [{ id: 's1', title: '示例甲子任务', assignee: xiaoyuId, scope: ['src'], prompt: '实现' }] }) };
      }
      if (capability === 'execute') return { text: '示例甲已完成受控修改' };
      return { text: '示例甲复核通过' };
    },
  });

  const p = await agents.manage({ operation: 'create', name: '示例甲', adapterId: 'builtin.codex-desktop' });
  const e = await agents.manage({ operation: 'enable', id: p.id, revision: p.revision });
  await agents.manage({ operation: 'probe', id: e.id, revision: e.revision });
  xiaoyuId = e.id;

  const work = localWork(host, agents);
  const drafted = await work({ operation: 'draft', mode: 'hive', lead: xiaoyuId, workers: [xiaoyuId], reviewer: xiaoyuId, goal: '协作验证', dir });
  assert.equal(drafted.status, 'pending');
  const reviewed = await work({ operation: 'execute', id: drafted.id, hash: drafted.hash, confirm: true });
  assert.equal(reviewed.status, 'reviewed');
  assert.equal(reviewed.review, '示例甲复核通过');
  assert.deepEqual(steps, ['read', 'execute', 'read']);
});
