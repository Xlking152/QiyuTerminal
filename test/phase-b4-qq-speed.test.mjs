import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Host } from '../src/extension-host.mjs';
import { AgentAdapters, AgentRegistry } from '../src/agent-registry.mjs';
import { pluginCenter } from '../src/desktop/plugin-center.mjs';
import { prepare } from '../src/desktop/qq-runtime.mjs';
import { OneBotBot } from '../src/onebot.mjs';
import { qqGroupMessage, qqPrivateMessage } from '../src/memory-broker/qq-profile.mjs';
import { loungeProfiles } from '../src/memory-broker/lounge-profile.mjs';

test('qq-runtime prepare() reuses existing 64-hex token, preserves login state, skips redundant writes, and rotates only on request', t => {
  const root = fs.mkdtempSync(path.resolve('test', '.phase-b4-rt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const account = { id: 'agent-1', qq: '2400000001', port: 3003, webPort: 3082 };
  const spec = { entry: 'entry.mjs', nt: '@x/plugin-nt-protocol', ob: '@x/plugin-onebot11' };

  const first = prepare(root, account, spec);
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.equal(first.reusedToken, false);

  const key = createHash('sha256').update(JSON.stringify([account.id, account.qq])).digest('hex').slice(0, 24);
  const instDir = path.join(root, '.local', 'qq-instances', key, 'data', 'instances', 'default');
  const settingsFile = path.join(instDir, 'settings.json');
  const pluginsFile = path.join(instDir, 'plugins.json');
  const authMarker = path.join(instDir, 'login-cache.bin');
  fs.writeFileSync(authMarker, 'cached-login');

  // Inject an extra custom settings field to verify preservation.
  const cfg = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  cfg.customKeep = 'stay-intact';
  fs.writeFileSync(settingsFile, JSON.stringify(cfg, null, 2));
  const settingsMtime1 = fs.statSync(settingsFile).mtimeMs;
  const pluginsMtime1 = fs.statSync(pluginsFile).mtimeMs;

  const second = prepare(root, account, spec);
  assert.equal(second.reusedToken, true);
  assert.equal(second.token, first.token);
  assert.equal(fs.readFileSync(authMarker, 'utf8'), 'cached-login');
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).customKeep, 'stay-intact');
  assert.equal(fs.statSync(settingsFile).mtimeMs, settingsMtime1, 'unchanged settings.json must not be rewritten');
  assert.equal(fs.statSync(pluginsFile).mtimeMs, pluginsMtime1, 'unchanged plugins.json must not be rewritten');

  const rotated = prepare(root, account, spec, { rotateToken: true });
  assert.equal(rotated.reusedToken, false);
  assert.match(rotated.token, /^[0-9a-f]{64}$/);
  assert.notEqual(rotated.token, first.token);
});

test('OneBotBot.groupMembership caches for 45s and invalidates cleanly on group change', async () => {
  let nowMs = 1_000_000;
  let rpcCalls = 0;
  const bot = new OneBotBot({
    role: 'test-bot',
    endpoint: 'ws://127.0.0.1:3003',
    token: 't',
    expectedQq: '2400000001',
    ownerQq: '88888888',
    now: () => nowMs,
  });
  bot._verified = true;
  bot._rpc = async method => {
    assert.equal(method, 'get_group_list');
    rpcCalls++;
    return [{ group_id: '11223344', group_name: '工作群' }];
  };

  const r1 = await bot.groupMembership('11223344');
  assert.equal(r1.joined, true);
  assert.equal(rpcCalls, 1);

  nowMs += 40_000; // within 45s TTL
  const r2 = await bot.groupMembership('11223344');
  assert.equal(r2.joined, true);
  assert.equal(rpcCalls, 1, 'must hit 45s cache without extra RPC');

  nowMs += 6_000; // 46s > 45s TTL
  await bot.groupMembership('11223344');
  assert.equal(rpcCalls, 2);

  // Explicit invalidation refreshes immediately.
  bot.invalidateGroupMembership();
  await bot.groupMembership('11223344');
  assert.equal(rpcCalls, 3);
});

test('private work group enables owner direct reply without @, keeps ordinary/public groups gated, and reuses externalChatVerified + warms private group on online', async t => {
  const root = fs.mkdtempSync(path.resolve('test', '.phase-b4-qq-'));
  const host = new Host(path.join(root, 'registry.sqlite'));
  const adapters = new AgentAdapters();
  let probeExtCalls = 0;
  let warmGroupCalls = 0;
  adapters.register({
    id: 'local.agy',
    label: '反重力 (AGY)',
    host: 1,
    protocol: 'managed',
    warmUp: true,
    capabilities: ['probe', 'text', 'read'],
    create: ({ config }) => ({
      cwd: config.chatCwd || config.workspace,
      async probe() { return { ok: true, capabilities: ['text', 'read'] }; },
      async probeExternalChat() { probeExtCalls++; return { ok: true, toolsDisabled: true }; },
      async warmUp() { warmGroupCalls++; return { ok: true }; },
      async run() { return { text: '直接回你啦' }; },
      async close() {},
    }),
    invoke: (client, { payload }) => client.run(payload),
  });
  const agents = new AgentRegistry({ host, root, adapters, config: () => ({ workspace: root, chatWorkspace: path.join(root, 'chat-ws') }), autoWarmUp: false });
  const p = await agents.manage({ operation: 'create', name: '示例乙', adapterId: 'local.agy' });
  await agents.manage({ operation: 'enable', id: p.id, revision: p.revision });
  agents.checks.set(p.id, { ok: true, capabilities: ['text', 'read'], canCompact: false });

  const sent = [];
  let botInstance;
  let membershipCalls = 0;
  class FakeBot {
    constructor(opts) { this.opts = opts; this.status = { state: 'online' }; botInstance = this; }
    async start() { this.opts.onStatus?.({ state: 'online' }); return true; }
    stop() {}
    async _rpc(method) { if (method === 'get_group_list') return [{ group_id: '11223344', group_name: '私密工作群', member_count: 3 }, { group_id: '55667788', group_name: '普通群', member_count: 5 }]; return []; }
    async groupMembership(_gid, opts) { membershipCalls++; assert.notEqual(opts?.fresh, true, 'reply() must use cached groupMembership'); return { joined: true }; }
    async send(msg) { sent.push(msg); }
  }
  const pc = pluginCenter(host, agents, FakeBot);
  t.after(() => { pc.stop(); agents.close(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  await pc.manage({ operation: 'toggle' });
  await pc.manage({ operation: 'owner', value: '88888888', confirm: true });
  await pc.manage({ operation: 'account', id: p.id, qq: '2400000001', port: 3003 });
  await pc.manage({ operation: 'connect', id: p.id, token: 'tok' });
  await pc.manage({ operation: 'refresh' });
  await pc.manage({ operation: 'addGroup', id: '11223344' });
  await pc.manage({ operation: 'addGroup', id: '55667788' });
  await pc.manage({ operation: 'listItem', id: '11223344', key: 'groupsAllow', value: true });
  await pc.manage({ operation: 'listItem', id: '55667788', key: 'groupsAllow', value: true });
  await pc.manage({ operation: 'policy', id: '11223344', key: 'speakers', agent: p.id, value: true });
  await pc.manage({ operation: 'policy', id: '55667788', key: 'speakers', agent: p.id, value: true });

  // Switching to private auto-enables directOwner=true.
  await pc.manage({ operation: 'policy', id: '11223344', key: 'privacy', value: 'private' });
  let st = await pc.manage({ operation: 'state' });
  assert.equal(st.groups.find(g => g.id === '11223344').directOwner, true);
  assert.equal(st.groups.find(g => g.id === '55667788').directOwner, false);

  // Trigger online warmUp for private group!
  botInstance.opts.onStatus({ state: 'online' });
  for (let i = 0; i < 30 && warmGroupCalls < 1; i++) await new Promise(r => setTimeout(r, 15));
  assert.equal(warmGroupCalls, 1);

  // 1) Owner speaks WITHOUT @ in private group -> MUST reply directly!
  botInstance.opts.onMessage({ channel: 'group', groupId: '11223344', userId: '88888888', id: 'm1', timestamp: Date.now(), mentions: [], text: '今天进度怎么样' });
  for (let i = 0; i < 40 && sent.length < 1; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].groupId, '11223344');
  assert.equal(probeExtCalls, 1);
  assert.ok(membershipCalls >= 1);

  // 2) Non-owner speaks WITHOUT @ in private group -> MUST NOT auto-reply!
  botInstance.opts.onMessage({ channel: 'group', groupId: '11223344', userId: '77777777', id: 'm2', timestamp: Date.now(), mentions: [], text: 'hi' });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(sent.length, 1);

  // 3) Owner speaks WITHOUT @ in ordinary group -> MUST NOT auto-reply!
  botInstance.opts.onMessage({ channel: 'group', groupId: '55667788', userId: '88888888', id: 'm3', timestamp: Date.now(), mentions: [], text: '大家好' });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(sent.length, 1);

  // 4) Switching privacy back to standard auto-disables directOwner.
  await pc.manage({ operation: 'policy', id: '11223344', key: 'privacy', value: 'standard' });
  st = await pc.manage({ operation: 'state' });
  assert.equal(st.groups.find(g => g.id === '11223344').directOwner, false);

  // 5) Re-test another group call reuses profile-level externalChatVerified (no duplicate probeExternalChat).
  await pc.manage({ operation: 'policy', id: '11223344', key: 'privacy', value: 'private' });
  botInstance.opts.onMessage({ channel: 'group', groupId: '55667788', userId: '88888888', id: 'm4', timestamp: Date.now(), mentions: ['2400000001'], text: '你好' });
  for (let i = 0; i < 40 && sent.length < 2; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(sent.length, 2);
  assert.equal(probeExtCalls, 1, 'externalChatVerified must be reused across group pools for same profile/binding');
});

test('group system context adds list_agents bridge note while private chat stays pure, and terminal.mjs filters null DOM children', () => {
  const grp = qqGroupMessage({ soul: { name: 'DSH', bio: '' }, memory: [] }, '11223344', [], '88888888', 'hi', false, { persistent: true });
  assert.match(grp.system, /无需调用 list_agents/);
  assert.doesNotMatch(grp.text, /list_agents/);

  const priv = qqPrivateMessage({ soul: { name: 'DSH', bio: '' }, memory: [] }, '88888888', [], '你好', { persistent: true });
  assert.doesNotMatch(priv.system, /list_agents/);
  assert.equal(priv.text, '你好');

  const ui = fs.readFileSync(path.resolve('src/desktop/ui/terminal.mjs'), 'utf8');
  assert.ok(ui.includes('body.append(...[chatHead,soloQuotaBar,syncBanner,find,older,messages].filter(Boolean));'));
  assert.ok(ui.includes('.filter(Boolean));\r\n }') || ui.includes('q.length>3?el(\'small\',\'另有 \'+(q.length-3)+\' 条消息在排队\'):null].filter(Boolean));'));
  assert.ok(ui.includes("启动并静默连接"));
  assert.ok(ui.includes("sw('主人免 @ 直回','directOwner')"));
});

test('group system context dynamically injects peer names while private chat stays completely pure', t => {
  const root = fs.mkdtempSync(path.resolve('test', '.phase-b4-peers-'));
  const host = new Host(path.join(root, 'registry.sqlite'));
  t.after(() => { host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const names = { a: '示例甲', b: 'DSH', c: '示例乙', d: '' };
  const adapters = new AgentAdapters();
  adapters.register({
    id: 'local.agy', label: 'AGY', host: 1, protocol: 'managed', capabilities: ['probe', 'text'],
    nativeSession: () => ({}),
    create: () => ({}),
  });
  const agents = {
    root, adapters,
    read: id => ({ id, name: names[id] ?? '' }),
    profile: id => ({ id, name: names[id] ?? '', bio: '', revision: 1, selected: 'bind-' + id, bindings: [{ id: 'bind-' + id, adapterId: 'local.agy' }] }),
    current: p => p.bindings[0],
  };
  const lp = loungeProfiles(host.db, agents);

  const groupRes = lp.resolve({ id: 'g1', members: JSON.stringify(['a', 'b', 'c', 'd']) }, 'a', '大家好');
  assert.match(groupRes.system, /当前同房其他成员：DSH、示例乙。/);
  assert.doesNotMatch(groupRes.system, /当前同房其他成员：[^。]*示例甲/);
  assert.equal(groupRes.prefix, '');

  const privRes = lp.resolve({ id: 'p1', members: JSON.stringify(['a']) }, 'a', '你好');
  assert.doesNotMatch(privRes.system, /当前同房其他成员|list_agents/);
  assert.equal(privRes.prefix, '');

  const qqGrp = qqGroupMessage({ soul: { name: '示例甲', bio: '' }, memory: [] }, '11223344', [], '88888888', 'hi', false, { persistent: true, peerNames: ['DSH', '示例乙', ''] });
  assert.match(qqGrp.system, /当前本群其他协作助手：DSH、示例乙。/);
  assert.doesNotMatch(qqGrp.text, /协作助手/);

  const qqPriv = qqPrivateMessage({ soul: { name: '示例甲', bio: '' }, memory: [] }, '88888888', [], '你好', { persistent: true });
  assert.doesNotMatch(qqPriv.system, /协作助手|list_agents/);
});
