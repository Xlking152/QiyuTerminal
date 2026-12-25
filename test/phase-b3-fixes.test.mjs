import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Host } from '../src/extension-host.mjs';
import { AgentAdapters, AgentRegistry } from '../src/agent-registry.mjs';
import { createLounge } from '../src/lounge.mjs';
import { pluginCenter } from '../src/desktop/plugin-center.mjs';
import { foldAgyModels, unpackAgySelection, resolveAgySaveModel } from '../src/desktop/ui/agy-models.mjs';
import { AgyProvider } from '../src/providers/agy.mjs';

const AGY_23_SAMPLE = [
  { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
  { id: 'gemini-4-carbon-medium', name: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-high', name: 'Gemini Carbon (High)' },
  { id: 'gemini-4-carbon-low', name: 'Gemini Carbon (Low)' },
  { id: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
  { id: 'gemini-helium-medium', name: 'Gemini Helium (Medium)' },
  { id: 'gemini-helium-high', name: 'Gemini Helium (High)' },
  { id: 'gemini-helium-xhigh', name: 'Gemini Helium (XHigh)' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
];

test('AGY model family folding, Carbon/Claude effort gating, and round-trip save/unpack', () => {
  const folded = foldAgyModels(AGY_23_SAMPLE);
  assert.deepEqual(folded.map(f => f.id), [
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-helium',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'claude-opus-5-5',
  ]);
  const neon = folded.find(f => f.id === 'gemini-4-neon');
  assert.deepEqual(Object.keys(neon.efforts), ['low', 'medium', 'high', 'xhigh']);

  const carbon = folded.find(f => f.id === 'gemini-4-carbon');
  assert.deepEqual(Object.keys(carbon.efforts), ['low', 'medium', 'high']);

  const claude = folded.find(f => f.id === 'claude-opus-5-5');
  assert.deepEqual(Object.keys(claude.efforts), ['low', 'medium', 'high']);

  const orch = folded.find(f => f.id === 'gemini-pro-orchestrator-neon');
  assert.equal(orch.hasEfforts, false);

  // Unpack saved gemini-helium-low -> family gemini-helium + effort low
  assert.deepEqual(unpackAgySelection('gemini-helium-low', 'medium', folded), {
    familyId: 'gemini-helium', effort: 'low', isCustom: false, customModel: '',
  });
  // Unpack unknown model -> custom preserving saved slug
  assert.deepEqual(unpackAgySelection('my-custom-model', 'high', folded), {
    familyId: 'custom', effort: 'high', isCustom: true, customModel: 'my-custom-model',
  });
  // Resolve save: Carbon requested xhigh -> safely clamps to medium real slug
  assert.deepEqual(resolveAgySaveModel('gemini-4-carbon', 'xhigh', '', folded), {
    model: 'gemini-4-carbon-medium', effort: 'medium',
  });
  // Resolve save: Neon high -> gemini-4-neon-high
  assert.deepEqual(resolveAgySaveModel('gemini-4-neon', 'high', '', folded), {
    model: 'gemini-4-neon-high', effort: 'high',
  });
  // Resolve save: Orchestrator keeps bare slug
  assert.deepEqual(resolveAgySaveModel('gemini-pro-orchestrator-neon', 'low', '', folded), {
    model: 'gemini-pro-orchestrator-neon', effort: 'low',
  });
});

test('terminal.mjs send handler starts dispatch non-blocking so btn() busy lock never swallows queueing', () => {
  const src = fs.readFileSync(path.resolve('src/desktop/ui/terminal.mjs'), 'utf8');
  assert.ok(src.includes('void dispatch().catch(e=>notice(e.message,true));'), 'send button must invoke dispatch non-blocking');
  assert.ok(!src.includes('await dispatch();\r\n },\'primary\');') && !src.includes('await dispatch();\n },\'primary\');'));
  assert.ok(src.includes('foldAgyModels(') && src.includes('unpackAgySelection(') && src.includes('resolveAgySaveModel('));
});

test('AgentRegistry keeps warm pool entry alive when pre-lease error sets keepWarmProcess=true', async t => {
  const root = fs.mkdtempSync(path.resolve('test', '.phase-b3-warm-'));
  fs.mkdirSync(path.join(root, 'ws'), { recursive: true });
  const host = new Host(path.join(root, 'registry.sqlite'));
  const adapters = new AgentAdapters();
  let closes = 0;
  let calls = 0;
  adapters.register({
    id: 'mock.warm',
    label: 'Mock Warm',
    host: 1,
    protocol: 'managed',
    warmUp: true,
    capabilities: ['probe', 'text'],
    create: () => ({
      cwd: path.join(root, 'ws'),
      async probe() { return { ok: true, capabilities: ['text'] }; },
      async warmUp() { return { ok: true }; },
      async run() {
        calls++;
        if (calls === 1) throw Object.assign(new Error('already has an active writer'), { keepWarmProcess: true });
        return { text: 'ok' };
      },
      async close() { closes++; },
    }),
    invoke: (client, { payload }) => client.run(payload),
  });
  const agents = new AgentRegistry({ host, root, adapters, config: () => ({ workspace: path.join(root, 'ws') }), autoWarmUp: false });
  t.after(() => { agents.close(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const p = await agents.manage({ operation: 'create', name: '示例甲', adapterId: 'mock.warm' });
  await agents.manage({ operation: 'enable', id: p.id, revision: p.revision });
  await agents.manage({ operation: 'probe', id: p.id, revision: agents.profile(p.id).revision });
  const closesAfterProbe = closes;
  await agents.warmUp(p.id);
  assert.equal(agents.pool.size, 1);

  await assert.rejects(
    () => agents.invoke(p.id, { operation: 'chat', roomId: 'r1', conversationKey: 'owner-private', chatCwd: path.join(root, 'ws'), source: 'b3-1', capability: 'text', payload: { text: 'hi' } }),
    /active writer/,
  );
  assert.equal(agents.pool.size, 1, 'keepWarmProcess error must NOT destroy the warm pool entry');
  assert.equal(closes, closesAfterProbe);

  const ok = await agents.invoke(p.id, { operation: 'chat', roomId: 'r1', conversationKey: 'owner-private', chatCwd: path.join(root, 'ws'), source: 'b3-2', capability: 'text', payload: { text: 'hi again' } });
  assert.equal(ok.text, 'ok');
});

test('plugin-center logs throttled reasons for un-allowlisted group / non-owner private and replies cleanly for local.agy owner private & allowed group', async t => {
  const root = fs.mkdtempSync(path.resolve('test', '.phase-b3-qq-'));
  const host = new Host(path.join(root, 'registry.sqlite'));
  const adapters = new AgentAdapters();
  function makeAcpSpawn() {
    let sid = 0;
    return () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.killed = false;
      child.kill = () => { if (!child.killed) { child.killed = true; child.stdout.end(); child.stderr.end(); child.emit('close', 0); } };
      const emit = o => { if (!child.killed) child.stdout.write(JSON.stringify(o) + '\n'); };
      let buf = '';
      child.stdin.on('data', c => {
        buf += String(c);
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.method === 'initialize') emit({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { version: '1.6.1' }, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } } });
          else if (m.method === 'session/new') emit({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's' + (++sid), models: { currentModelId: 'gemini-helium-low' } } });
          else if (m.method === 'session/resume') emit({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId, models: { currentModelId: 'gemini-helium-low' } } });
          else if (m.method === 'session/prompt') {
            emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '示例乙收到啦！' } } } });
            emit({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { total_tokens: 10 } } });
          } else emit({ jsonrpc: '2.0', id: m.id, result: {} });
        }
      });
      return child;
    };
  }
  const acpSpawn = makeAcpSpawn();
  adapters.register({
    id: 'local.agy',
    label: '反重力 (AGY)',
    host: 1,
    protocol: 'managed',
    warmUp: true,
    capabilities: ['probe', 'text', 'read'],
    nativeSession: (_db, _p, _b, _r, _c, signal, opts) => ({
      sessionId: undefined,
      persistentConversation: true,
      ownedConversation: {
        privateChat: opts?.privateChat === true,
        systemContext: opts?.systemContext || '',
        assertCurrent() { signal?.throwIfAborted(); },
        onNativeSession() {},
      },
    }),
    create: ({ config }) => new AgyProvider({
      cwd: config.chatCwd || config.workspace,
      model: 'gemini-helium-low',
      isolateCustomizations: Boolean(config.isolateCustomizations),
      spawnProcess: acpSpawn,
      resolveCommand: async () => ({ file: 'agy.exe', args: [] }),
    }),
    invoke: (client, { payload, signal, cwd, session, onProgress }) => client.run({
      ...session, cwd, signal, externalChat: payload.externalChat === true,
      qqSandbox: payload.sandbox || undefined, qqAllowed: payload.allowed || undefined,
      system: payload.system, prompt: payload.text, onProgress,
    }),
  });
  const agents = new AgentRegistry({ host, root, adapters, config: () => ({ workspace: root, chatWorkspace: path.join(root, 'chat-ws') }), autoWarmUp: false });
  const p = await agents.manage({ operation: 'create', name: '示例乙', adapterId: 'local.agy' });
  await agents.manage({ operation: 'enable', id: p.id, revision: p.revision });
  agents.checks.set(p.id, { ok: true, capabilities: ['text', 'read'], canCompact: false });

  const sent = [];
  let botInstance;
  class FakeBot {
    constructor(opts) { this.opts = opts; this.status = { state: 'online' }; botInstance = this; }
    async start() { this.opts.onStatus?.({ state: 'online', event: 'ready' }); return true; }
    stop() {}
    async _rpc(method) { if (method === 'get_group_list') return [{ group_id: '11223344', group_name: '测试群', member_count: 4 }]; return []; }
    async groupMembership() { return { joined: true }; }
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
  await pc.manage({ operation: 'policy', id: '11223344', key: 'speakers', agent: p.id, value: true });

  // 1) Group NOT yet in groupsAllow -> MUST drop silently from sending AND log exact reason!
  botInstance.opts.onMessage({ channel: 'group', groupId: '11223344', userId: '88888888', id: 'm1', timestamp: Date.now(), mentions: ['2400000001'], text: '你好' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(sent.length, 0);
  let st = await pc.manage({ operation: 'state' });
  assert.ok(st.logs.some(l => l.text.includes('群尚未加入白名单')), 'must log un-allowlisted group drop reason');

  // 2) Non-owner private message -> MUST reject AND log reason without leaking QQ number!
  botInstance.opts.onMessage({ channel: 'private', userId: '99999999', id: 'm2', timestamp: Date.now(), text: '你好' });
  st = await pc.manage({ operation: 'state' });
  assert.ok(st.logs.some(l => l.text.includes('非最高权限 QQ 私聊') && !l.text.includes('99999999')));

  // 3) Owner private message to local.agy -> MUST reply end-to-end via ACP!
  botInstance.opts.onMessage({ channel: 'private', userId: '88888888', id: 'm3', timestamp: Date.now(), text: '在吗' });
  for (let i = 0; i < 40 && !sent.some(x => x.userId === '88888888'); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(sent.some(x => x.userId === '88888888' && x.text === '示例乙收到啦！'));

  // 4) Enable group allowlist -> @示例乙 MUST reply end-to-end via ACP!
  await pc.manage({ operation: 'listItem', id: '11223344', key: 'groupsAllow', value: true });
  botInstance.opts.onMessage({ channel: 'group', groupId: '11223344', userId: '88888888', id: 'm4', timestamp: Date.now(), mentions: ['2400000001'], text: '你好呀' });
  for (let i = 0; i < 40 && !sent.some(x => x.groupId === '11223344'); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(sent.some(x => x.groupId === '11223344' && x.text === '示例乙收到啦！'));
});

test('lounge detectMentions falls back to view label when profile name is empty', async t => {
  const root = fs.mkdtempSync(path.resolve('test', '.phase-b3-mention-'));
  const host = new Host(path.join(root, 'registry.sqlite'));
  const adapters = new AgentAdapters();
  const hit = [];
  adapters.register({
    id: 'mock.unnamed',
    label: '示例乙备用',
    host: 1,
    protocol: 'managed',
    capabilities: ['probe', 'text'],
    create: ({ profileId }) => ({
      cwd: root,
      async probe() { return { ok: true, capabilities: ['text'] }; },
      async run() { hit.push(profileId); return { text: '收到' }; },
      async close() {},
    }),
    invoke: (client, { payload }) => client.run(payload),
  });
  const agents = new AgentRegistry({ host, root, adapters, config: () => ({ workspace: root }), autoWarmUp: false });
  t.after(() => { agents.close(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const p1 = await agents.manage({ operation: 'create', name: '', adapterId: 'mock.unnamed', model: 'm1', effort: 'low' });
  const p2 = await agents.manage({ operation: 'create', name: '其他', adapterId: 'mock.unnamed', model: 'm2', effort: 'low' });
  for (const p of [p1, p2]) {
    await agents.manage({ operation: 'enable', id: p.id, revision: p.revision });
    await agents.manage({ operation: 'probe', id: p.id, revision: agents.profile(p.id).revision });
  }
  const lounge = createLounge(host, agents, path.join(root, 'lounge'));
  const room = await lounge({ operation: 'create', title: '群', members: [p1.id, p2.id] });
  await lounge({ operation: 'send', id: room, text: '@m1 你好', roundLimit: 1 });
  assert.deepEqual(hit, [p1.id]);
});
