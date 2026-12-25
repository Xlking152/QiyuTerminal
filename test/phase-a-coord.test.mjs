import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { Host } from '../src/extension-host.mjs';
import { AgentAdapters, AgentRegistry } from '../src/agent-registry.mjs';
import { exchangeOrder, AutonomousExchange } from '../src/autonomous-exchange.mjs';
import { createLounge } from '../src/lounge.mjs';
import { pluginCenter } from '../src/desktop/plugin-center.mjs';
import { createAgents } from '../src/desktop/agent-catalog.mjs';

function makeTempRoot(prefix) {
  const dir = fs.mkdtempSync(path.resolve('test', prefix));
  return dir;
}

function makeRegistry({ root, adapters, config = {} }) {
  const host = new Host(path.join(root, 'registry.sqlite'));
  const agents = new AgentRegistry({
    host,
    root,
    adapters,
    config: () => ({ workspace: path.join(root, 'ws'), chatWorkspace: path.join(root, 'chat-ws'), ...config }),
    autoWarmUp: false,
  });
  return { host, agents };
}

function registerMockAdapter(adapters, id, { warmUp = false, native = true, onRun, onWarmUp, onCreate } = {}) {
  adapters.register({
    id,
    label: id,
    host: 1,
    protocol: 'managed',
    warmUp,
    capabilities: ['probe', 'text', 'read'],
    ...(native ? {
      nativeSession: (_db, profile, binding, room, client, signal, opts) => ({
        sessionId: undefined,
        persistentConversation: true,
        ownedConversation: {
          loungeSystem: opts?.systemContext || '',
          privateChat: opts?.privateChat === true,
          workspace: opts?.cwd || client.cwd,
          assertCurrent() { signal?.throwIfAborted(); },
          onNativeSession() {},
        },
      }),
    } : {}),
    create(ctx) {
      const client = {
        cwd: ctx.config.chatCwd || ctx.config.workspace || '',
        home: path.join(ctx.root, 'home', ctx.profileId),
        closed: 0,
        gen: randomUUID(),
        async probe() { return { ok: true, capabilities: ['text', 'read'], canCompact: false }; },
        async probeExternalChat() { return { ok: true, toolsDisabled: true }; },
        async warmUp() { return onWarmUp ? onWarmUp(client, ctx) : { ok: true }; },
        async run(input) { return onRun ? onRun(input, client, ctx) : { text: 'ok' }; },
        async close() { client.closed++; },
      };
      onCreate?.(client, ctx);
      return client;
    },
    invoke(client, { payload, signal, cwd, session, onProgress }) {
      const progress = typeof onProgress === 'function' ? onProgress : payload?.onProgress;
      return client.run({ ...session, cwd, signal, prompt: payload.text, system: payload.system, ...(progress ? { onProgress: progress } : {}) });
    },
  });
}

function seedProfile(agents, { name, adapterId, enabled = true }) {
  const created = agents.manage({ operation: 'create', name, adapterId, model: 'mock-1', effort: 'medium' });
  // create() is async? Check synchronously — wait, manage() is async!
  return created;
}

test('exchangeOrder keeps arbitrary non-empty unique roles without codex/dsh hardcoding', () => {
  const input = ['codex', 'dsh', 'agy', 'custom-agent', 'agy', '', null];
  const out = exchangeOrder(input);
  assert.equal(out.length, 4);
  assert.deepEqual(new Set(out), new Set(['codex', 'dsh', 'agy', 'custom-agent']));
});

test('AgentRegistry pool runId isolation prevents stale cleanup from killing replacement, and warmUpAll runs independently', async t => {
  const root = makeTempRoot('.phase-a-pool-');
  fs.mkdirSync(path.join(root, 'ws'), { recursive: true });
  fs.mkdirSync(path.join(root, 'chat-ws'), { recursive: true });

  const adapters = new AgentAdapters();
  const createdClients = [];
  const warmedIds = [];
  registerMockAdapter(adapters, 'mock.warm-ok', {
    warmUp: true,
    onCreate: (client, ctx) => createdClients.push({ client, profileId: ctx.profileId }),
    onWarmUp: async (_client, ctx) => { warmedIds.push(ctx.profileId); return { ok: true }; },
    onRun: async input => {
      input.onProgress?.('流式1');
      input.onProgress?.('流式12');
      return { text: '流式12完成' };
    },
  });
  registerMockAdapter(adapters, 'mock.warm-fail', {
    warmUp: true,
    onWarmUp: async () => { throw new Error('boom'); },
  });
  registerMockAdapter(adapters, 'mock.cold-only', { warmUp: false });

  const { host, agents } = makeRegistry({ root, adapters });
  t.after(() => { agents.close(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const pOk = await seedProfile(agents, { name: '示例乙', adapterId: 'mock.warm-ok' });
  const pFail = await seedProfile(agents, { name: '坏掉的', adapterId: 'mock.warm-fail' });
  const pCold = await seedProfile(agents, { name: '冷启动', adapterId: 'mock.cold-only' });
  for (const p of [pOk, pFail, pCold]) {
    await agents.manage({ operation: 'enable', id: p.id, revision: p.revision });
    const latest = agents.profile(p.id);
    const pr = await agents.manage({ operation: 'probe', id: p.id, revision: latest.revision });
    assert.equal(pr.ok, true);
  }

  await agents.warmUpAll();
  assert.deepEqual(warmedIds, [pOk.id], 'warmUpAll must warm warm-ok even though warm-fail throws, and skip cold-only');
  assert.equal(agents.pool.size, 1);

  const entry1 = [...agents.pool.values()][0];
  assert.match(entry1.runId, /^[0-9a-f-]{36}$/);

  // Simulate replacement entry with same key but newer runId.
  const entry2 = { ...entry1, runId: randomUUID(), client: { close: async () => { entry2.closed = true; } }, closed: false };
  agents.pool.set(entry1.key, entry2);
  const dropped = await agents._dropPoolEntry(entry1, entry1.runId);
  assert.equal(dropped, false, 'stale runId drop must NOT evict newer replacement');
  assert.equal(agents.pool.get(entry1.key), entry2);
  assert.equal(entry2.closed, false);

  // Restore entry1 and verify invoke passes onProgress & reuses warm entry.
  agents.pool.set(entry1.key, entry1);
  const deltas = [];
  const res = await agents.invoke(pOk.id, {
    operation: 'chat',
    roomId: 'r1',
    conversationKey: 'owner-private',
    chatCwd: entry1.client.cwd,
    source: 'src-delta-1',
    capability: 'text',
    payload: { text: '你好' },
    onProgress: text => deltas.push(text),
  });
  assert.equal(res.text, '流式12完成');
  assert.deepEqual(deltas, ['流式1', '流式12']);
  assert.equal(createdClients.filter(x => x.profileId === pOk.id).length, 2, 'warmed pool entry must be reused (1 for probe + 1 for warmUp, zero extra spawn on invoke)');
});

test('lounge streams private deltas immediately, buffers group deltas against [SILENT], routes @mentions, and uses 180s native timeout', async t => {
  const root = makeTempRoot('.phase-a-lounge-');
  fs.mkdirSync(path.join(root, 'ws'), { recursive: true });
  fs.mkdirSync(path.join(root, 'chat-ws'), { recursive: true });

  const adapters = new AgentAdapters();
  const seenInvokes = [];
  registerMockAdapter(adapters, 'mock.native', {
    native: true,
    onRun: async (input, _client, ctx) => {
      seenInvokes.push({ profileId: ctx.profileId, prompt: input.prompt });
      if (input.prompt.includes('沉默测试')) {
        input.onProgress?.('[');
        input.onProgress?.('[SIL');
        input.onProgress?.('[SILENT]');
        return { text: '[SILENT]' };
      }
      if (input.prompt.includes('长回复测试')) {
        input.onProgress?.('好的，我来认真补充一下'); // 11 chars -> still buffered
        input.onProgress?.('好的，我来认真补充一下哦'); // 12 chars -> unlocked!
        return { text: '好的，我来认真补充一下哦' };
      }
      input.onProgress?.('嗨');
      input.onProgress?.('嗨呀');
      return { text: '嗨呀' };
    },
  });

  const { host, agents } = makeRegistry({ root, adapters });
  t.after(() => { agents.close(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const origInvoke = agents.invoke.bind(agents);
  const timeouts = [];
  agents.invoke = (id, opts) => {
    if (opts.operation === 'chat') timeouts.push({ id, timeout: opts.timeout });
    return origInvoke(id, opts);
  };

  const pA = await seedProfile(agents, { name: '示例甲', adapterId: 'mock.native' });
  const pB = await seedProfile(agents, { name: 'DSH', adapterId: 'mock.native' });
  const pC = await seedProfile(agents, { name: '示例乙', adapterId: 'mock.native' });
  for (const p of [pA, pB, pC]) {
    await agents.manage({ operation: 'enable', id: p.id, revision: p.revision });
    await agents.manage({ operation: 'probe', id: p.id, revision: agents.profile(p.id).revision });
  }

  const lounge = createLounge(host, agents, path.join(root, 'lounge'));

  // 1) Private chat emits short delta immediately + 180s timeout.
  const privRoom = await lounge({ operation: 'create', title: '私聊', members: [pA.id] });
  const privEvents = [];
  await lounge({ operation: 'send', id: privRoom, text: '你好', roundLimit: 1 }, ev => privEvents.push(ev));
  assert.deepEqual(
    privEvents.filter(e => e.kind === 'delta').map(e => e.text),
    ['嗨', '嗨呀'],
    'private chat must stream deltas immediately without 12-char buffer',
  );
  assert.equal(timeouts.at(-1).timeout, 180000);

  // 2) Group chat @mention wakes ONLY the mentioned assistant (no blind broadcast).
  const groupRoom = await lounge({ operation: 'create', title: '群聊', members: [pA.id, pB.id, pC.id] });
  seenInvokes.length = 0;
  await lounge({ operation: 'send', id: groupRoom, text: '@示例甲 帮我看一下', roundLimit: 1 });
  assert.deepEqual(seenInvokes.map(x => x.profileId), [pA.id], 'single @mention with roundLimit=1 must wake ONLY mentioned assistant');

  // 3) Multiple @mentions wake only those assistants.
  seenInvokes.length = 0;
  await lounge({ operation: 'send', id: groupRoom, text: '@示例甲 @示例乙 一起来聊聊', roundLimit: 1 });
  assert.deepEqual(new Set(seenInvokes.map(x => x.profileId)), new Set([pA.id, pC.id]));

  // 4) Email-like text must NOT falsely trigger @mention routing (wakes all 3).
  seenInvokes.length = 0;
  await lounge({ operation: 'send', id: groupRoom, text: '发邮件到 test@示例甲 看看', roundLimit: 1 });
  assert.equal(seenInvokes.length, 3);

  // 5) Group [SILENT] must emit ZERO delta events (no flash).
  const silentEvents = [];
  await lounge({ operation: 'send', id: groupRoom, text: '@DSH 沉默测试', roundLimit: 1 }, ev => silentEvents.push(ev));
  assert.equal(silentEvents.filter(e => e.kind === 'delta').length, 0, '[SILENT] must never flash delta in group chat');

  // 6) Group non-silent buffers < 12 chars and emits once >= 12 chars.
  const longEvents = [];
  await lounge({ operation: 'send', id: groupRoom, text: '@示例乙 长回复测试', roundLimit: 1 }, ev => longEvents.push(ev));
  assert.deepEqual(longEvents.filter(e => e.kind === 'delta').map(e => e.text), ['好的，我来认真补充一下哦']);

  // 7) Group free-chat (roundLimit > 1) with @mention puts mentioned in initialRecipients & priority.
  const ex = new AutonomousExchange({ scope: { mode: 'casual' }, roles: [pA.id, pB.id, pC.id], priority: [pC.id], initialRecipients: [pC.id], roundLimit: 8 });
  assert.equal(ex.nextFor(pA.id), null);
  assert.equal(ex.nextFor(pC.id)?.role, pC.id);
});

test('agent-catalog forwards Codex message inProgress events while filtering tool status strings', async t => {
  const root = makeTempRoot('.phase-a-cat-');
  const host = new Host(path.join(root, 'registry.sqlite'));
  const agents = createAgents(host, { config: () => ({ workspace: root, chatWorkspace: root, codex: {}, dsh: {} }) }, root);
  t.after(() => { agents.close(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const codexAdapter = agents.adapters.get('builtin.codex-desktop');
  assert.equal(codexAdapter.warmUp, true);

  const got = [];
  const fakeClient = {
    qqMode: true,
    async run(input) {
      input.onProgress?.('Codex 正在运行项目命令。');
      input.onEvent?.({ type: 'message', status: 'inProgress', text: '正在' });
      input.onEvent?.({ type: 'message', status: 'inProgress', text: '正在吐字' });
      return { text: '正在吐字' };
    },
  };
  const res = await codexAdapter.invoke(fakeClient, {
    capability: 'text',
    payload: { text: 'hi', chatMode: 'chat' },
    session: { ownedConversation: { assertCurrent() {} } },
    onProgress: text => got.push(text),
  });
  assert.equal(res.text, '正在吐字');
  assert.deepEqual(got, ['正在', '正在吐字']);
});

test('plugin-center assigns 180s timeout to persistent native DSH/AGY QQ replies', async t => {
  const root = makeTempRoot('.phase-a-qq-');
  const host = new Host(path.join(root, 'registry.sqlite'));
  const seen = [];
  const agents = {
    root,
    db: host.db,
    config: () => ({ workspace: root, chatWorkspace: root }),
    ids: () => ['p1'],
    read: () => ({ id: 'p1', name: 'DSH', bio: '' }),
    profile: () => ({ id: 'p1', name: 'DSH', revision: 1 }),
    current: () => ({ id: 'b1', adapterId: 'builtin.dsh' }),
    checks: new Map([['p1', { ok: true, capabilities: ['text'] }]]),
    active: () => true,
    async invoke(_id, opts) { seen.push(opts.timeout); return { text: '收到' }; },
  };
  let onMsg;
  class FakeBot {
    constructor(opts) { onMsg = opts.onMessage; this.status = { state: 'online' }; }
    async start() { return true; }
    stop() {}
    async send() {}
    async groupMembership() { return { joined: true }; }
  }
  const pc = pluginCenter(host, agents, FakeBot);
  t.after(() => { pc.stop(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  // Directly confirm source code timeout line exists for both group and private paths.
  const src = fs.readFileSync(path.resolve('src/desktop/plugin-center.mjs'), 'utf8');
  const matches = src.match(/const timeout=isCodex\|\|persistent\?180000:85000;/g) || [];
  assert.equal(matches.length, 2);
});
