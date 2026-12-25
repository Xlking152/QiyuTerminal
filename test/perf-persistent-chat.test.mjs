import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as pause} from 'node:timers/promises';
import {createAgents} from '../src/desktop/agent-catalog.mjs';
import {archiveStore} from '../src/desktop/archive-store.mjs';
import {createLounge} from '../src/lounge.mjs';
import {pluginCenter} from '../src/desktop/plugin-center.mjs';
import {CodexProvider} from '../src/providers/codex.mjs';
import {qqArgs,qqLaunchArgs,qqThread,verifyQQThread} from '../src/providers/qq-codex-policy.mjs';
import {qqPrivatePrompt} from '../src/memory-broker/qq-profile.mjs';
import {episodes,initEpisodes} from '../src/memory-broker/episodes.mjs';
import {prepareDshNextRuntime,resetDshRuntimeCache} from '../src/providers/dsh-next-runtime.mjs';

function makeFakeAsar(file, files) {
  const root = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [rel, content] of Object.entries(files)) {
    const buf = Buffer.from(content, 'utf8');
    const parts = rel.split('/');
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      cur.files[parts[i]] ??= { files: {} };
      cur = cur.files[parts[i]];
    }
    cur.files[parts.at(-1)] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }
  const json = Buffer.from(JSON.stringify(root), 'utf8');
  const pad = (4 - (json.length % 4)) % 4;
  const headerPayload = Buffer.concat([
    Buffer.alloc(4), // string pickle size placeholder
    Buffer.alloc(4), // json byte length
    json,
    Buffer.alloc(pad),
  ]);
  headerPayload.writeUInt32LE(json.length + 4 + pad, 0);
  headerPayload.writeUInt32LE(json.length, 4);
  const head = Buffer.alloc(8);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(headerPayload.length, 4);
  fs.writeFileSync(file, Buffer.concat([head, headerPayload, ...chunks]));
}

test('DSH runtime cache verifies full SHA-256 only once per process, then uses fast mtime check and re-verifies on tamper', t => {
  const root = fs.mkdtempSync(path.resolve('tools/.dsh-cache-'));
  t.after(() => { resetDshRuntimeCache(); fs.rmSync(root, { recursive: true, force: true }); });
  resetDshRuntimeCache();
  const asar = path.join(root, 'app.asar');
  const cacheRoot = path.join(root, 'cache');
  makeFakeAsar(asar, {
    'package.json': JSON.stringify({ name: 'dsh-desktop-next', version: '1.0.0' }),
    'node_modules/@deepseek-ai/dsh/package.json': JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1', dependencies: {} }),
    'node_modules/@deepseek-ai/dsh/lib/bin.js': 'console.log("ok");\n',
    'node_modules/@deepseek-ai/dsh-base/package.json': JSON.stringify({ name: '@deepseek-ai/dsh-base', version: '0.2.1' }),
    'node_modules/@deepseek-ai/dsh-sdk-app/package.json': JSON.stringify({ name: '@deepseek-ai/dsh-sdk-app', version: '0.2.1' }),
  });
  const source = path.join(asar, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  const entry1 = prepareDshNextRuntime(source, { cacheRoot });
  assert.ok(fs.existsSync(entry1));

  // Second call hits in-process fast cache without reading node_modules file bytes again.
  let binReads = 0;
  const origRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (String(args[0]).endsWith('bin.js')) binReads++;
    return origRead.apply(fs, args);
  });
  const entry2 = prepareDshNextRuntime(source, { cacheRoot });
  assert.equal(entry2, entry1);
  assert.equal(binReads, 0);

  // Tamper entry file -> size/mtime changes -> forces full re-check and rejects corrupted cache.
  fs.writeFileSync(entry1, 'console.log("tampered");\n');
  assert.throws(() => prepareDshNextRuntime(source, { cacheRoot }), /校验失败/);
});

test('Codex quota cache tiers (60s normal / 30s high 90-97% / 0s critical >=98%), private memories allowlist & neutral addressing prompts', async t => {
  const tmp = fs.mkdtempSync(path.resolve('tools/.codex-opt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, 'config.toml'), '[mcp_servers.solidworks]\ncommand="x"\n[mcp_servers.node_repl]\ncommand="y"\n[mcp_servers.node_repl.env]\nA="1"\n');
  const groupArgs = qqLaunchArgs(tmp, { allowMemories: false });
  assert.ok(groupArgs.includes('mcp_servers.solidworks.enabled=false'));
  assert.ok(groupArgs.includes('mcp_servers.node_repl.enabled=false'));
  assert.ok(groupArgs.includes('mcp_servers.node_repl.required=false'));
  assert.ok(groupArgs.includes('features.memories=false'), 'group launch args must keep features.memories=false');

  const privateArgs = qqLaunchArgs(tmp, { allowMemories: true });
  assert.ok(!privateArgs.includes('features.memories=false'), 'private chat launch args must NOT force features.memories=false');
  assert.ok(privateArgs.includes('mcp_servers.node_repl.enabled=false'), 'private chat still disables unrelated MCP servers');

  // Verify neutral addressing prompts for private chat (no hardcoded "最高权限主人" / "本次主人消息").
  const cfgObj = {
    web_search: 'disabled',
    features: { ...Object.fromEntries(qqArgs.filter(x => x.startsWith('features.')).map(k => [k.split('.')[1].split('=')[0], false])), memories: true },
  };
  const privThread = qqThread(cfgObj, tmp, { ephemeral: false, privateChat: true, allowMemories: true });
  assert.ok(!Object.hasOwn(privThread.config, 'features.memories'), 'private thread config must preserve native memories');
  assert.match(privThread.developerInstructions, /自由聊天/);
  assert.doesNotMatch(privThread.developerInstructions, /最高权限主人|qq_operation/);
  // External group must reject memories=true!
  assert.throws(() => qqThread(cfgObj, tmp, { ephemeral: false, privateChat: false, allowMemories: false }), /QQ 工具禁用配置未生效/);

  // verifyQQThread rejects approvalPolicy=never by default, allows legacy never ONLY for resumed private thread when all other isolation fields pass.
  const baseRes = { modelProvider: 'openai', thread: { id: 't1', ephemeral: false }, cwd: tmp, approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [] };
  assert.throws(() => verifyQQThread(baseRes, tmp, tmp, 'openai', { ephemeral: false }), /approvalPolicy/);
  assert.doesNotThrow(() => verifyQQThread(baseRes, tmp, tmp, 'openai', { ephemeral: false, allowLegacyNever: true }));
  assert.throws(() => verifyQQThread({ ...baseRes, sandbox: { type: 'readOnly', networkAccess: true } }, tmp, tmp, 'openai', { ephemeral: false, allowLegacyNever: true }), /sandbox/);

  const privPrompt = qqPrivatePrompt({ soul: { name: '示例甲', bio: '' }, memory: [] }, '888888', [], '你好');
  assert.match(privPrompt, /自由|私聊/);
  assert.doesNotMatch(privPrompt, /最高权限主人|本次主人消息|\{"u":/);

  let rateCalls = 0, used = 25;
  const provider = new CodexProvider({ cwd: tmp, home: tmp, sessionStorage: 'desktop-bridge', usageCacheTtlMs: 60_000 });
  provider._request = async method => {
    if (method === 'account/rateLimits/read') {
      rateCalls++;
      return { ordinaryUsageAllowed: true, rateLimitsByLimitId: { codex: { limitId: 'codex', primary: { usedPercent: used } } } };
    }
    throw Error('unexpected ' + method);
  };
  await provider._checkIncludedUsage('gpt-6.3-astra');
  await provider._checkIncludedUsage('gpt-6.3-astra');
  assert.equal(rateCalls, 1, 'second call within TTL should reuse cached quota snapshot');

  // High-usage (90-97%, e.g. 96%) still uses shortened 30s cache so hot turns skip 1.5s RPC!
  provider.usageCache.clear();
  used = 96;
  await provider._checkIncludedUsage('gpt-6.3-astra');
  await provider._checkIncludedUsage('gpt-6.3-astra');
  assert.equal(rateCalls, 2, '96% high usage should still cache briefly instead of hitting rateLimits every turn');

  // Critical (>=98%) snapshot must not be cached and always re-checks.
  provider.usageCache.clear();
  used = 98;
  await provider._checkIncludedUsage('gpt-6.3-astra');
  await provider._checkIncludedUsage('gpt-6.3-astra');
  assert.equal(rateCalls, 4, 'critical >=98% quota must recheck every turn');
});

test('persistent pool reuse, DSH single external probe, shared owner-private thread across Lounge & QQ, isolated group threads, self-heal, reset & async background compaction', async t => {
  const root = fs.mkdtempSync(path.resolve('tools/.perf-chat-'));
  const chatWorkspace = path.join(root, 'chat-workspace');
  const db = new DatabaseSync(path.join(root, 'registry.sqlite'));
  db.exec('CREATE TABLE state(id TEXT,k TEXT,v TEXT,PRIMARY KEY(id,k))');
  const host = {
    db,
    read: (id, k) => JSON.parse(db.prepare('SELECT v FROM state WHERE id=? AND k=?').get(id, k)?.v || 'null'),
    save: (id, k, v) => db.prepare('INSERT OR REPLACE INTO state VALUES(?,?,?)').run(id, k, JSON.stringify(v)),
  };
  archiveStore(db);
  const agents = createAgents(host, { config: () => ({ workspace: root, chatWorkspace }) }, root);
  assert.equal(agents.idleTtlMs, 0, 'default pool must stay warm persistently while tray is running');
  agents.idleTtlMs = 200;
  agents.autoCompactTokens = 50_000;
  const lounge = createLounge(host, agents, root);

  const codexId = randomUUID(), dshId = randomUUID();
  const codexBinding = { id: randomUUID(), adapterId: 'builtin.codex-desktop', model: 'gpt-6.3-astra', effort: 'low' };
  const dshBinding = { id: randomUUID(), adapterId: 'builtin.dsh', model: 'deepseek-flash', effort: 'low' };
  agents.save({ id: codexId, enabled: true, name: '示例甲', bio: '示例甲', revision: 1, bindings: [codexBinding], selected: codexBinding.id });
  agents.save({ id: dshId, enabled: true, name: 'DSH', bio: 'DSH', revision: 1, bindings: [dshBinding], selected: dshBinding.id });
  agents.checks.set(codexId, { ok: true, capabilities: ['text'], canCompact: true });
  agents.checks.set(dshId, { ok: true, capabilities: ['text'], canCompact: true });

  const stats = {
    codexCreates: 0, codexCloses: 0, codexThreads: [], codexCwds: [], codexPrompts: [],
    dshCreates: 0, dshExternalProbes: 0, dshThreads: [],
    compactStarts: 0, compactDone: 0, compactDelayMs: 0,
    nextUsageTokens: 1000, missingThreadIds: new Set(),
  };

  const provide = agents.provider.bind(agents);
  agents.provider = (p, b, config) => {
    const client = provide(p, b, config);
    if (b.adapterId === 'builtin.codex-desktop') {
      stats.codexCreates++;
      stats.codexCwds.push(client.cwd);
      stats.codexAllowMemories ??= [];
      stats.codexAllowMemories.push(client.allowMemories);
      const origClose = client.close.bind(client);
      client.close = async () => { stats.codexCloses++; return origClose(); };
      client._ensureReady = async () => { client.child ||= {}; client.ready = true; };
      client._checkAccount = async () => { client.accountVerifiedAt = Date.now(); };
      client._checkIncludedUsage = async () => {};
      client._request = async (method, v) => {
        if (method === 'config/read') {
          return { config: { features: { ...Object.fromEntries(qqArgs.filter(x => x.startsWith('features.')).map(k => [k.split('.')[1].split('=')[0], false])), ...(client.allowMemories ? { memories: true } : {}) }, web_search: 'disabled' } };
        }
        if (method === 'thread/read') {
          if (stats.missingThreadIds.has(v.threadId)) throw Error('thread_not_found');
          return { modelProvider: 'openai', thread: { id: v.threadId, ephemeral: false, cwd: client.cwd, status: { type: 'idle' } }, cwd: client.cwd, approvalPolicy: client.qqMode ? 'untrusted' : 'never', sandbox: { type: 'readOnly', networkAccess: false }, model: 'gpt-6.3-astra' };
        }
        if (method === 'thread/start' || method === 'thread/resume') {
          const tid = v.threadId || ('codex-t-' + randomUUID().slice(0, 8));
          return { modelProvider: 'openai', thread: { id: tid, ephemeral: v.ephemeral === true, cwd: v.cwd || client.cwd, status: { type: 'idle' } }, cwd: v.cwd || client.cwd, approvalPolicy: v.approvalPolicy || (client.qqMode ? 'untrusted' : 'never'), sandbox: { type: 'readOnly', networkAccess: false }, model: 'gpt-6.3-astra' };
        }
        if (method === 'thread/name/set') return {};
        if (method === 'turn/start') {
          stats.codexThreads.push(v.threadId);
          stats.codexPrompts.push(v.input[0].text);
          client._receive({ method: 'thread/tokenUsage/updated', params: { threadId: v.threadId, tokenUsage: { total: { inputTokens: stats.nextUsageTokens, cachedInputTokens: 0, outputTokens: 100, totalTokens: stats.nextUsageTokens } } } });
          client._receive({ method: 'turn/completed', params: { threadId: v.threadId, turn: { id: 'R', status: 'completed', items: [{ type: 'agentMessage', id: 'A', phase: 'final_answer', text: '示例甲回复' }] } } });
          return { turn: { id: 'R' } };
        }
        throw Error('Unexpected codex method ' + method);
      };
      client.compactConversation = async (threadId) => {
        stats.compactStarts++;
        if (stats.compactDelayMs) await pause(stats.compactDelayMs);
        stats.compactDone++;
        return { threadId, compacted: true };
      };
      return client;
    }
    stats.dshCreates++;
    client._ensureReady = async () => {};
    client._waitPersistentReady = async () => true;
    client.probeExternalChat = async () => { stats.dshExternalProbes++; return { ok: true, toolsDisabled: true }; };
    client.capabilities = { sessionAccessControl: 1, sessionPolicy: 1, casualToolsDisabled: 1, sessionPersistence: 1, sessionCompaction: 1 };
    client._setAccess = async id => client.sessionPolicies.set(id, { sandbox: 'read-only', approval: 'never', workspaceRoot: client.cwd });
    client._request = async (method, v) => {
      if (method === 'session/resume') return {};
      if (method === 'session/working-directory/get') return { cwd: client.cwd };
      if (method === 'session/prompt') { stats.dshThreads.push(v.sessionId); return {}; }
      if (method === 'session/wait') { client.active.finishReason = 'completed'; client.active.text = 'ds回复'; return {}; }
      throw Error('Unexpected dsh method ' + method);
    };
    return client;
  };

  const sent = [], bots = [];
  class FakeBot {
    constructor(opts) { Object.assign(this, opts); bots.push(this); }
    start() { this.status = { state: 'online' }; return true; }
    stop() {}
    setOwnerQq(qq) { this.ownerQq = qq; }
    _rpc() { return [{ group_id: 700001, group_name: 'G1' }, { group_id: 700002, group_name: 'G2' }]; }
    groupMembership() { return { joined: true }; }
    send(payload) { sent.push(payload); }
  }
  const plugin = pluginCenter(host, agents, FakeBot);
  const qRun = (operation, v = {}) => plugin.manage({ operation, ...v });

  t.after(async () => {
    await plugin.stop();
    agents.close();
    await pause(30);
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await qRun('toggle');
  await qRun('owner', { value: '888888', confirm: true });
  await qRun('account', { id: codexId, qq: '600001', port: 3001, token: 'tok1' });
  await qRun('account', { id: dshId, qq: '600002', port: 3002, token: 'tok2' });
  await qRun('connect', { id: codexId });
  await qRun('connect', { id: dshId });
  await qRun('refresh');
  for (const gid of ['700001', '700002']) {
    await qRun('addGroup', { id: gid });
    await qRun('listItem', { id: gid, key: 'groupsAllow', value: true });
    await qRun('policy', { id: gid, key: 'cooldown', value: 0 });
    await qRun('policy', { id: gid, key: 'speakers', value: true, agent: codexId });
    await qRun('policy', { id: gid, key: 'speakers', value: true, agent: dshId });
  }

  // 0. Background silent warmUp pre-warms owner-chat pool with ZERO inference turns!
  const warmed = await agents.warmUp(codexId);
  assert.equal(warmed, true);
  assert.equal(stats.codexCreates, 1);
  assert.equal(stats.codexAllowMemories[0], true, 'owner-chat pool must enable allowMemories for private chats');
  assert.equal(stats.codexThreads.length, 0, 'warmUp must never invoke turn/start or spend inference');

  // 1. Lounge direct chat reuses the pre-warmed owner-chat process (reusedProcess=true!) and creates owner-private thread in clean chat-workspace
  const directRoom = await lounge({ operation: 'create', members: [codexId], title: '私聊示例甲', confirm: true, revision: 1 });
  const r1 = await lounge({ operation: 'send', id: directRoom, text: '大厅第一句', revision: 1, chatMode: 'chat', roundLimit: 1 });
  assert.equal(r1[0].status, 'sent');
  assert.equal(r1[0].timings?.reusedProcess, true, 'first turn after warmUp must report reusedProcess=true');
  const ownerThread = stats.codexThreads.at(-1);
  assert.ok(ownerThread);
  assert.ok(stats.codexCwds.at(-1).startsWith(chatWorkspace), 'chat cwd must live inside isolated chat-workspace');
  assert.equal(stats.codexPrompts.at(-1), '大厅第一句', 'Lounge direct chat user bubble must be exact raw message with zero wrapper/prefix');

  // Second turn in Lounge reuses the SAME pooled CodexProvider instance (no cold recreate).
  const createsAfterFirst = stats.codexCreates;
  await lounge({ operation: 'send', id: directRoom, text: '大厅第二句', revision: 1, chatMode: 'chat', roundLimit: 1 });
  assert.equal(stats.codexCreates, createsAfterFirst, 'second Lounge turn must reuse warm pooled provider');
  assert.equal(stats.codexThreads.at(-1), ownerThread);

  // 2. QQ owner private chat shares the EXACT SAME persistent thread ID AND the SAME pooled Codex process (0 restart, 0 close)!
  let seq = 0;
  const waitSent = async (fn) => {
    const before = sent.length;
    fn();
    for (let i = 0; i < 60 && sent.length === before; i++) await pause(10);
    assert.equal(sent.length, before + 1);
  };
  await waitSent(() => bots[0].onMessage({ channel: 'private', groupId: null, userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: [], text: 'QQ私聊一句' }));
  assert.equal(sent.at(-1).userId, '888888');
  assert.equal(stats.codexThreads.at(-1), ownerThread, 'QQ owner private chat must share persistent thread with Lounge direct chat');
  assert.equal(stats.codexPrompts.at(-1), 'QQ私聊一句', 'QQ private chat user bubble must be exact raw message with zero wrapper/JSON/prefix');
  assert.equal(stats.codexCreates, 1, 'Lounge -> QQ private chat must reuse the EXACT same managed-chat Codex process without cold restart');
  assert.equal(stats.codexCloses, 0, 'Lounge -> QQ handover must not kill the warm process');

  // Switch back to Lounge direct chat: STILL 0 restart, 0 close, same hot thread!
  const rBack = await lounge({ operation: 'send', id: directRoom, text: '切回大厅一句', revision: 1, chatMode: 'chat', roundLimit: 1 });
  assert.equal(rBack[0].status, 'sent');
  assert.equal(rBack[0].timings?.reusedThread, true);
  assert.equal(stats.codexCreates, 1, 'QQ -> Lounge switch back must keep reusing the same warm process');
  assert.equal(stats.codexCloses, 0);
  assert.equal(stats.codexThreads.at(-1), ownerThread);

  // Second QQ owner private turn STILL reuses the same single warm process and thread, with timing telemetry in QQ logs.
  await waitSent(() => bots[0].onMessage({ channel: 'private', groupId: null, userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: [], text: 'QQ私聊二句' }));
  assert.equal(stats.codexCreates, 1, 'consecutive QQ private turn must reuse warm owner-chat pool');
  assert.equal(stats.codexThreads.at(-1), ownerThread);
  assert.ok((await qRun('state')).logs.some(l => l.text.includes('send_private_msg 已发送') && l.text.includes('热连接/热线程')), 'QQ logs must accurately report 热连接/热线程 instead of false 冷启动');

  // 3. QQ groups share a dedicated group-chat pool with allowMemories=false (strictly isolated from owner native memories),
  // and send only incremental unread natural lines (no repeated JSON history)!
  await waitSent(() => bots[0].onMessage({ channel: 'group', groupId: '700001', userId: '888888', senderName: '阿明', timestamp: Date.now(), id: String(++seq), mentions: ['600001'], text: '群1你好' }));
  assert.equal(stats.codexPrompts.at(-1), '阿明：@600001 群1你好');
  const g1Thread = stats.codexThreads.at(-1);
  await waitSent(() => bots[0].onMessage({ channel: 'group', groupId: '700002', userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: ['600001'], text: '群2你好' }));
  const g2Thread = stats.codexThreads.at(-1);
  assert.notEqual(g1Thread, ownerThread);
  assert.notEqual(g2Thread, ownerThread);
  assert.notEqual(g1Thread, g2Thread);
  assert.equal(stats.codexCreates, 2, 'QQ groups use one shared group-chat process separate from owner-chat');
  assert.equal(stats.codexAllowMemories[1], false, 'group-chat pool must strictly disable native memories');
  assert.equal(stats.codexCloses, 0, 'opening group-chat pool must NOT evict warm owner-chat pool');
  // Second message in group 1 reuses g1Thread and does NOT repeat already-read '群1你好'!
  await waitSent(() => bots[0].onMessage({ channel: 'group', groupId: '700001', userId: '888888', senderName: '阿明', timestamp: Date.now(), id: String(++seq), mentions: ['600001'], text: '群1再说一句' }));
  assert.equal(stats.codexThreads.at(-1), g1Thread);
  assert.equal(stats.codexPrompts.at(-1), '阿明：@600001 群1再说一句');
  assert.equal(stats.codexCreates, 2);

  // DSH two messages in group 1: same pooled process, only 1 external chat probe, same persistent thread!
  await waitSent(() => bots[1].onMessage({ channel: 'group', groupId: '700001', userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: ['600002'], text: 'ds群1第一句' }));
  await waitSent(() => bots[1].onMessage({ channel: 'group', groupId: '700001', userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: ['600002'], text: 'ds群1第二句' }));
  assert.equal(stats.dshCreates, 1, 'DSH must reuse pooled SDK process');
  assert.equal(stats.dshExternalProbes, 1, 'DSH probeExternalChat must run only once on connect');
  assert.equal(stats.dshThreads[0], stats.dshThreads[1], 'DSH group chat must persist sessionId');

  // 4. Async background auto-compaction does NOT block reply, and concurrent new message queues cleanly without drop/error.
  agents.idleTtlMs = 5000;
  stats.nextUsageTokens = 95_000;
  stats.compactDelayMs = 150;
  const tReplyStart = Date.now();
  await waitSent(() => bots[0].onMessage({ channel: 'private', groupId: null, userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: [], text: '触发后台压缩' }));
  const replyElapsed = Date.now() - tReplyStart;
  assert.ok(replyElapsed < 120, 'reply must be sent before slow background compaction finishes, got ' + replyElapsed + 'ms');
  // Let setImmediate start background compaction, then send a new message while compacting!
  await pause(25);
  assert.equal(stats.compactStarts, 1, 'background auto-compaction should have started');
  stats.nextUsageTokens = 1000;
  await waitSent(() => bots[0].onMessage({ channel: 'private', groupId: null, userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: [], text: '压缩期间新消息' }));
  assert.equal(stats.compactDone, 1, 'queued message should wait until background compaction completes');
  assert.equal(stats.codexThreads.at(-1), ownerThread);
  const logs = (await qRun('state')).logs.map(x => x.text);
  assert.ok(logs.some(t => t.includes('后台正在压缩上下文，新消息已排队等待')));
  assert.ok(logs.some(t => t.includes('后台自动压缩已完成')));

  // 5. Thread self-healing when persisted thread is missing on server + manual resetThread.
  await agents.evict(codexId);
  stats.missingThreadIds.add(ownerThread);
  await waitSent(() => bots[0].onMessage({ channel: 'private', groupId: null, userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: [], text: '失效自愈测试' }));
  const healedThread = stats.codexThreads.at(-1);
  assert.notEqual(healedThread, ownerThread, 'missing thread should silently heal with a new persistent thread');

  await qRun('resetThread', { id: 'private', agent: codexId });
  await waitSent(() => bots[0].onMessage({ channel: 'private', groupId: null, userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: [], text: '手动重置后' }));
  assert.notEqual(stats.codexThreads.at(-1), healedThread, 'manual resetThread should retire old thread and create a fresh one');

  // 6. Idle TTL auto-evicts pooled providers cleanly.
  agents.idleTtlMs = 40;
  await waitSent(() => bots[0].onMessage({ channel: 'private', groupId: null, userId: '888888', timestamp: Date.now(), id: String(++seq), mentions: [], text: '测空闲回收' }));
  assert.ok(agents.pool.size > 0);
  await pause(90);
  assert.equal(agents.pool.size, 0, 'idle pool entries must auto-evict after TTL');

  // 7. Legacy direct room with stale/changed native binding smoothly migrates instead of blocking, and delete removes only room data while preserving profile, archive memories, and shared owner-private thread.
  agents.idleTtlMs = 5000;
  const legacyRoomId = randomUUID();
  db.prepare('INSERT INTO rooms VALUES(?,?,?,?)').run(legacyRoomId, '旧测试私聊', JSON.stringify([codexId]), Date.now());
  db.prepare('INSERT INTO messages(room,author,body,created) VALUES(?,?,?,?)').run(legacyRoomId, 'user', '旧历史消息', Date.now());
  db.prepare("INSERT INTO library_archive(id,kind,profile,scope,source,version,changed,original) VALUES(?,'memory',?,'local-profile','fixture',1,1,?)")
    .run('keep-mem-1', codexId, JSON.stringify({ origin: '补充记忆', title: '保留记忆', content: '绝不能随会话删除' }));

  const beforeList = await lounge({ operation: 'list' });
  const legacyRow = beforeList.find(r => r.id === legacyRoomId);
  assert.equal(legacyRow.bindingMismatch, true, 'legacy direct room missing desktop_rooms row must flag bindingMismatch');

  const events = [];
  const migratedRes = await lounge({ operation: 'send', id: legacyRoomId, text: '旧私聊直接续聊', chatMode: 'chat', roundLimit: 1 }, e => events.push(e));
  assert.equal(migratedRes[0].status, 'sent', 'legacy direct room must smoothly migrate binding and send without blocking');
  assert.ok(events.some(e => e.kind === 'accepted' && e.migrated === true && e.desktop === true));
  const afterMigrateList = await lounge({ operation: 'list' });
  assert.equal(afterMigrateList.find(r => r.id === legacyRoomId).bindingMismatch, false);

  // Also verify explicit syncBinding after binding rotation.
  const rotatedBinding = { id: randomUUID(), adapterId: 'builtin.codex-desktop', model: 'gpt-6.3-astra', effort: 'low' };
  agents.save({ id: codexId, enabled: true, name: '示例甲', bio: '示例甲', revision: 2, bindings: [codexBinding, rotatedBinding], selected: rotatedBinding.id });
  agents.checks.set(codexId, { ok: true, capabilities: ['text'], canCompact: true });
  assert.equal((await lounge({ operation: 'list' })).find(r => r.id === legacyRoomId).bindingMismatch, true);
  const synced = await lounge({ operation: 'syncBinding', id: legacyRoomId, confirm: true });
  assert.equal(synced.bindingMismatch, false);
  assert.equal(synced.desktop, true);

  // Verify room deletion requires confirm, deletes room & messages, and preserves profile + formal archive memories + shared owner-private thread.
  const threadBeforeDelete = db.prepare("SELECT thread FROM native_lounge WHERE json_extract(scope,'$[0]')=? AND json_extract(scope,'$[2]')='owner-private'").all(codexId);
  assert.ok(threadBeforeDelete.length >= 1);
  await assert.rejects(lounge({ operation: 'delete', id: legacyRoomId, confirm: false }));
  const delRes = await lounge({ operation: 'delete', id: legacyRoomId, confirm: true });
  assert.equal(delRes.deleted, true);
  assert.equal((await lounge({ operation: 'list' })).some(r => r.id === legacyRoomId), false);
  assert.equal(db.prepare('SELECT count(*) c FROM messages WHERE room=?').get(legacyRoomId).c, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM desktop_rooms WHERE room=?').get(legacyRoomId).c, 0);
  assert.ok(agents.profile(codexId), 'assistant profile must survive room deletion');
  assert.equal(db.prepare('SELECT count(*) c FROM library_archive WHERE id=?').get('keep-mem-1').c, 1, 'formal memory must survive room deletion');
  const threadAfterDelete = db.prepare("SELECT thread FROM native_lounge WHERE json_extract(scope,'$[0]')=? AND json_extract(scope,'$[2]')='owner-private'").all(codexId);
  assert.equal(threadAfterDelete.length, threadBeforeDelete.length, 'shared owner-private thread must remain intact when deleting a direct room');

  // Verify deleting a group room retires its group-specific thread slot.
  const groupRoom = await lounge({ operation: 'create', members: [codexId, dshId], title: '待删测试群', confirm: true, revisions: { [codexId]: 2 } });
  await lounge({ operation: 'send', id: groupRoom, text: '群里打个招呼', roundLimit: 1 });
  assert.ok(db.prepare("SELECT count(*) c FROM native_lounge WHERE json_extract(scope,'$[2]')=?").get(groupRoom).c >= 1);
  await lounge({ operation: 'delete', id: groupRoom, confirm: true });
  assert.equal(db.prepare("SELECT count(*) c FROM native_lounge WHERE json_extract(scope,'$[2]')=?").get(groupRoom).c, 0, 'group room thread slot must be retired on deletion');
});

test('three-tier group privacy: owner-private & private work group stay strictly isolated while public groups share public episodes', async t => {
  const root = fs.mkdtempSync(path.resolve('tools/.privacy-tier-'));
  const chatWorkspace = path.join(root, 'chat-workspace');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE state(id TEXT,k TEXT,v TEXT,PRIMARY KEY(id,k))');
  const host = {
    db,
    read: (id, k) => JSON.parse(db.prepare('SELECT v FROM state WHERE id=? AND k=?').get(id, k)?.v || 'null'),
    save: (id, k, v) => db.prepare('INSERT OR REPLACE INTO state VALUES(?,?,?)').run(id, k, JSON.stringify(v)),
  };
  archiveStore(db);
  const agents = createAgents(host, { config: () => ({ workspace: root, chatWorkspace }) }, root);
  const id = randomUUID();
  const binding = { id: randomUUID(), adapterId: 'local.api', url: 'https://fixture.invalid', model: 'm' };
  agents.save({ id, enabled: true, name: '示例甲', bio: '示例甲', revision: 1, bindings: [binding], selected: binding.id });

  const prompts = [];
  let replyFooter = '';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (init?.body) {
      const msgs = JSON.parse(init.body).messages;
      prompts.push(msgs.map(m => m.content).join('\n'));
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: '收到' + replyFooter } }] }));
  });
  await agents.invoke(id, { operation: 'probe', apiKey: 'fixture' });

  const sent = [], bots = [];
  const gWork = '800001', gPubA = '800002', gPubB = '800003', gStd = '800004';
  class FakeBot {
    constructor(opts) { Object.assign(this, opts); bots.push(this); }
    start() { this.status = { state: 'online' }; return true; }
    stop() {}
    setOwnerQq(qq) { this.ownerQq = qq; }
    _rpc() { return [gWork, gPubA, gPubB, gStd].map(gid => ({ group_id: Number(gid), group_name: 'G' + gid })); }
    groupMembership() { return { joined: true }; }
    send(payload) { sent.push(payload); }
  }
  const plugin = pluginCenter(host, agents, FakeBot);
  const qRun = (operation, v = {}) => plugin.manage({ operation, ...v });
  t.after(async () => { await plugin.stop(); agents.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  await qRun('toggle');
  await qRun('owner', { value: '888888', confirm: true });
  await qRun('account', { id, qq: '600001', port: 3011, token: 'tok' });
  await qRun('connect', { id });
  await qRun('refresh');
  for (const gid of [gWork, gPubA, gPubB, gStd]) {
    await qRun('addGroup', { id: gid });
    await qRun('listItem', { id: gid, key: 'groupsAllow', value: true });
    await qRun('policy', { id: gid, key: 'cooldown', value: 0 });
    await qRun('policy', { id: gid, key: 'speakers', value: true, agent: id });
  }
  await qRun('policy', { id: gWork, key: 'privacy', value: 'private' });
  await qRun('policy', { id: gPubA, key: 'privacy', value: 'public' });
  await qRun('policy', { id: gPubB, key: 'privacy', value: 'public' });
  // gStd remains default 'standard'
  await assert.rejects(qRun('policy', { id: gStd, key: 'privacy', value: 'invalid' }));

  let seq = 0;
  const sendAndWait = async (msg) => {
    const before = sent.length;
    bots[0].onMessage({ timestamp: Date.now(), id: String(++seq), ...msg });
    for (let i = 0; i < 60 && sent.length === before; i++) await pause(10);
    assert.equal(sent.length, before + 1);
    return prompts.at(-1);
  };

  // Seed episodes in owner private chat, private work group, public group A, and standard group.
  replyFooter = '\n```aichatroom-soul\n{"actions":[{"kind":"experience","topics":["游戏"],"focus":"日常分享"}]}\n```';
  await sendAndWait({ channel: 'private', groupId: null, userId: '888888', mentions: [], text: '私聊聊聊游戏' });

  replyFooter = '\n```aichatroom-soul\n{"actions":[{"kind":"experience","topics":["打印"],"focus":"问题排查"}]}\n```';
  await sendAndWait({ channel: 'group', groupId: gWork, userId: '888888', mentions: ['600001'], text: '私密工作群排查打印' });

  replyFooter = '\n```aichatroom-soul\n{"actions":[{"kind":"experience","topics":["星空"],"focus":"日常分享"}]}\n```';
  await sendAndWait({ channel: 'group', groupId: gPubA, userId: '888888', mentions: ['600001'], text: '公开群A看星空' });

  replyFooter = '\n```aichatroom-soul\n{"actions":[{"kind":"experience","topics":["咖啡"],"focus":"日常分享"}]}\n```';
  await sendAndWait({ channel: 'group', groupId: gStd, userId: '888888', mentions: ['600001'], text: '普通独立群喝咖啡' });
  replyFooter = '';

  // 1. Public group B CAN recall public group A's '星空' episode, but MUST NEVER leak owner-private ('游戏'), private work group ('打印'), or standard group ('咖啡')!
  const pubBPrompt = await sendAndWait({ channel: 'group', groupId: gPubB, userId: '555555', mentions: ['600001'], text: '聊下星空吧' });
  assert.match(pubBPrompt, /其他已开启公开共享的普通群/, 'public group B must receive shared public episodes section');
  assert.match(pubBPrompt, /星空/, 'public group B must recall public group A episode');
  assert.doesNotMatch(pubBPrompt, /游戏|打印|咖啡/, 'public group B must NEVER see owner-private, private work group, or standard group episodes');

  // 2. Private work group stays strictly isolated: sees its own '打印', NEVER sees '星空' or '游戏' or '咖啡' episodes.
  const workPrompt = await sendAndWait({ channel: 'group', groupId: gWork, userId: '888888', mentions: ['600001'], text: '看看星空进展' });
  assert.match(workPrompt, /私密\/工作群/);
  assert.match(workPrompt, /我参与了关于打印的讨论/);
  assert.doesNotMatch(workPrompt, /其他已开启公开共享的普通群|我参与了关于星空|我参与了关于游戏|我参与了关于咖啡/);

  // 3. Standard independent group stays strictly isolated: sees only its own '咖啡', NEVER sees '星空', '打印', or '游戏' episodes.
  const stdPrompt = await sendAndWait({ channel: 'group', groupId: gStd, userId: '555555', mentions: ['600001'], text: '聊聊星空' });
  assert.match(stdPrompt, /我参与了关于咖啡的讨论/);
  assert.doesNotMatch(stdPrompt, /其他已开启公开共享的普通群|我参与了关于星空|我参与了关于打印|我参与了关于游戏/);
});
