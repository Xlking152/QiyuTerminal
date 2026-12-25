import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveAgyCommand } from '../src/providers/agy-command.mjs';
import { AgyProvider, parseModelsOutput, parseUsageOutput } from '../src/providers/agy.mjs';
import { hasModelEffortSuffix } from '../src/providers/acp-client.mjs';
import { Host } from '../src/extension-host.mjs';
import { createAgents } from '../src/desktop/agent-catalog.mjs';
import { loungeProfiles } from '../src/memory-broker/lounge-profile.mjs';
import { qqLock, defaultLock } from '../src/desktop/qq-lock.mjs';

const REAL_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-25T13:20:46Z\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.64709, reset_time: '2026-12-25T13:20:46Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.59916, reset_time: '2026-12-19T08:43:19Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

const REAL_MODELS_TEXT = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-neon-low\tGemini Neon (Low)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
].join('\n');

function fakeExec(handler) {
  return (file, args, options, cb) => {
    const callback = typeof options === 'function' ? options : cb;
    queueMicrotask(() => {
      try {
        const res = handler(file, args);
        if (res.error) callback(res.error, res.stdout || '', res.stderr || '');
        else callback(null, res.stdout || '', res.stderr || '');
      } catch (err) {
        callback(err, '', err.message);
      }
    });
    return new EventEmitter();
  };
}

/** Creates an in-memory mock ACP stdio server speaking real agy 1.6.1 JSON-RPC 2.0. */
function makeMockAcpSpawn({ sendPermissionOnPrompt = false, waitForeverOnPrompt = false } = {}) {
  const spawns = [];
  const rpcLog = [];
  const permissionReplies = [];
  let sessionCounter = 0;

  const spawnFn = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0);
    };
    spawns.push({ file, args, opts, child });

    const emit = obj => {
      if (!child.killed) child.stdout.write(JSON.stringify(obj) + '\n');
    };

    let buf = '';
    child.stdin.on('data', chunk => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        rpcLog.push(msg);

        // Response to server-initiated session/request_permission
        if (msg.id === 9001 && !msg.method) {
          permissionReplies.push(msg.result);
          emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: activeSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: msg.result?.outcome?.optionId === 'allow' ? '已获批执行' : '已拒绝工具' } } } });
          emit({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
          continue;
        }

        if (msg.method === 'initialize') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, audio: true, embeddedContext: true },
                sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
                _meta: { antigravity: { tier: true, systemPrompt: { append: true }, turnUsage: true } },
              },
            },
          });
        } else if (msg.method === 'session/new') {
          const sid = `acp-sess-${++sessionCounter}`;
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: sid,
              models: { currentModelId: 'gemini-4-neon-high', availableModels: [] },
              _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
            },
          });
        } else if (msg.method === 'session/resume') {
          if (msg.params?.sessionId === 'missing-sess') {
            emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'session not found' } });
          } else {
            emit({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, models: { currentModelId: 'gemini-4-neon-high' } } });
          }
        } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option' || msg.method === 'session/close') {
          emit({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          if (waitForeverOnPrompt) continue;
          if (sendPermissionOnPrompt) {
            pendingPromptId = msg.id;
            activeSid = msg.params.sessionId;
            emit({
              jsonrpc: '2.0',
              id: 9001,
              method: 'session/request_permission',
              params: {
                sessionId: activeSid,
                toolCall: { title: 'run_shell', kind: 'execute', rawInput: { cmd: 'whoami' } },
                options: [
                  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
                ],
              },
            });
            continue;
          }
          emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好，' } } } });
          emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我是示例乙！' } } } });
          emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 30, total_tokens: 120 } } });
        }
      }
    });
    return child;
  };
  let pendingPromptId = null;
  let activeSid = '';
  return { spawnFn, spawns, rpcLog, permissionReplies };
}

test('resolveAgyCommand locates agy.exe under LOCALAPPDATA\\agy\\bin and rejects injection', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-cmd-'));
  try {
    const localAppData = path.join(tmp, 'LocalAppData');
    const agyBinDir = path.join(localAppData, 'agy', 'bin');
    await fs.mkdir(agyBinDir, { recursive: true });
    const exe = path.join(agyBinDir, 'agy.exe');
    await fs.writeFile(exe, 'stub');

    const resolved = await resolveAgyCommand({
      bin: 'agy',
      cwd: tmp,
      platform: 'win32',
      env: { PATH: '', LOCALAPPDATA: localAppData },
      userHome: tmp,
    });
    assert.equal(resolved.file, exe);
    assert.deepEqual(resolved.args, []);

    await assert.rejects(
      () => resolveAgyCommand({ bin: 'agy.exe "bad"', cwd: tmp, platform: 'win32' }),
      /不能包含命令参数/,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('parseModelsOutput parses real tab-separated list and parseUsageOutput selects group by model', () => {
  const models = parseModelsOutput(REAL_MODELS_TEXT);
  assert.deepEqual(models.map(m => m.id), ['gemini-4-neon-high', 'gemini-4-neon-low', 'claude-opus-5-5-high']);
  assert.equal(models[0].name, 'Gemini Neon (High)');

  assert.equal(hasModelEffortSuffix('gemini-4-neon-low'), true);
  assert.equal(hasModelEffortSuffix('gemini-pro-orchestrator'), false);

  const geminiQuota = parseUsageOutput(REAL_USAGE_JSON, 1700000000000, { model: 'gemini-4-neon-high' });
  assert.equal(geminiQuota.ok, true);
  assert.equal(geminiQuota.plan, 'Gemini');
  assert.equal(geminiQuota.items.length, 2);
  assert.equal(geminiQuota.items[0].remainingPercent, 65);
  assert.equal(geminiQuota.items[1].remainingPercent, 60);
  assert.match(geminiQuota.summary, /Gemini.*周窗口剩余 65%.*5h 窗口剩余 60%/);

  const claudeQuota = parseUsageOutput(REAL_USAGE_JSON, 1700000000000, { model: 'claude-opus-5-5-high' });
  assert.equal(claudeQuota.ok, true);
  assert.equal(claudeQuota.plan, 'Claude/GPT');
  assert.equal(claudeQuota.items[0].remainingPercent, 100);

  // Unknown / missing buckets MUST honestly report ok: false, level: 'unknown'
  const bad = parseUsageOutput(JSON.stringify({ status: 'SUCCESS' }), 1700000000000);
  assert.equal(bad.ok, false);
  assert.equal(bad.level, 'unknown');
  assert.equal(bad.items.length, 0);
});

test('AgyProvider persistent ACP probe, warmUp, pure bridge, streaming deltas, timings, and effort dedup', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-acp-'));
  try {
    let usageCalls = 0;
    const modelArgsSeen = [];
    const execMock = fakeExec((_file, args) => {
      if (args[0] === '--version') return { stdout: '1.6.1\n' };
      if (args[0] === 'login' && args[1] === '--status') return { stdout: 'Signed in as [user] (Google OAuth).\n' };
      if (args[0] === 'models') { modelArgsSeen.push(args); return { stdout: REAL_MODELS_TEXT }; }
      if (args[0] === 'usage') { usageCalls++; return { stdout: REAL_USAGE_JSON }; }
      return { stdout: '' };
    });

    const acp = makeMockAcpSpawn();
    const provider = new AgyProvider({
      cwd: tmp,
      model: 'gemini-4-neon-low',
      reasoningEffort: 'high', // must NOT be sent separately because model slug ends in -low!
      execFileProcess: execMock,
      spawnProcess: acp.spawnFn,
      resolveCommand: async () => ({ file: 'agy.exe', args: [] }),
    });

    const probeRes = await provider.probe();
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.canCompact, false);
    assert.equal(probeRes.localModels.length, 3);
    assert.equal(probeRes.quota.ok, true);
    assert.deepEqual(modelArgsSeen, [['models']], 'must call `agy models` directly without --json');
    assert.equal(usageCalls, 1);

    // Zero-inference warmUp reuses existing ACP process
    const warm = await provider.warmUp();
    assert.equal(warm.ok, true);
    assert.equal(warm.alreadyWarm, true);
    assert.equal(acp.spawns.length, 1);
    assert.ok(!acp.spawns[0].args.includes('--dangerously-skip-permissions'));
    assert.ok(acp.spawns[0].args.includes('--sandbox'));
    assert.ok(acp.spawns[0].args.includes('--disable-telemetry'));

    // Pure bridge + streaming deltas + session persistence + timings
    const deltas = [];
    let capturedId = '';
    const turn1 = await provider.run({
      prompt: '打个招呼',
      system: '人设参考：我是示例乙',
      ownedConversation: {
        privateChat: true,
        assertCurrent() {},
        onNativeSession(id) { capturedId = id; },
      },
      onProgress: t => deltas.push(t),
    });
    assert.equal(turn1.text, '你好，我是示例乙！');
    assert.equal(turn1.sessionId, 'acp-sess-1');
    assert.equal(capturedId, 'acp-sess-1');
    assert.deepEqual(deltas, ['你好，', '你好，我是示例乙！']);
    assert.equal(turn1.timings.reusedProcess, true);
    assert.equal(turn1.timings.reusedThread, false);
    assert.equal(turn1.usage.totalTokens, 120);

    // Verify pure prompt bubble and protocol-layer systemPrompt.append
    const newReq = acp.rpcLog.find(m => m.method === 'session/new');
    assert.equal(newReq.params._meta.antigravity.systemPrompt.append, '人设参考：我是示例乙');
    const promptReq = acp.rpcLog.find(m => m.method === 'session/prompt');
    assert.deepEqual(promptReq.params.prompt, [{ type: 'text', text: '打个招呼' }]);
    assert.ok(!acp.rpcLog.some(m => m.method === 'session/set_config_option'), 'must not send thought_level when model slug already includes effort suffix');
    assert.ok(acp.rpcLog.some(m => m.method === 'session/set_model' && m.params.modelId === 'gemini-4-neon-low'));

    // Second turn reuses hot thread & process!
    const turn2 = await provider.run({
      prompt: '继续',
      system: '人设参考：我是示例乙',
      sessionId: 'acp-sess-1',
      ownedConversation: { privateChat: true, assertCurrent() {}, onNativeSession() {} },
    });
    assert.equal(turn2.timings.reusedProcess, true);
    assert.equal(turn2.timings.reusedThread, true);

    await provider.close();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('AgyProvider enforces protocol-level permission lock for QQ groups (auto-deny) and owner private (qqLock approval)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-lock-'));
  try {
    // 1) Group chat: isolateCustomizations=true + deny-all
    const acpGroup = makeMockAcpSpawn({ sendPermissionOnPrompt: true });
    const groupProv = new AgyProvider({
      cwd: tmp,
      isolateCustomizations: true,
      spawnProcess: acpGroup.spawnFn,
      resolveCommand: async () => ({ file: 'agy.exe', args: [] }),
    });
    const extCheck = await groupProv.probeExternalChat();
    assert.equal(extCheck.ok, true);
    assert.equal(extCheck.toolsDisabled, true);
    assert.equal(extCheck.protocol, 'acp');
    assert.ok(acpGroup.spawns[0].args.includes('--include-default-customizations=false'));

    const gTurn = await groupProv.run({
      prompt: '试着跑命令',
      externalChat: true,
      ownedConversation: { privateChat: false, assertCurrent() {}, onNativeSession() {} },
    });
    assert.equal(gTurn.text, '已拒绝工具');
    assert.equal(acpGroup.permissionReplies[0].outcome.optionId, 'reject');
    await groupProv.close();

    // 2) Owner private QQ chat: delegates permission to qqLock popup approve()
    const acpPriv = makeMockAcpSpawn({ sendPermissionOnPrompt: true });
    const emitted = [];
    const lock = qqLock(tmp, ev => {
      emitted.push(ev);
      if (!ev.closed) queueMicrotask(() => lock.decide(ev.id, true));
    });
    const abort = new AbortController();
    const privDir = path.join(tmp, 'owner-sandbox');
    const sandbox = lock.session({
      cwd: privDir,
      group: '主人私聊(12345)',
      user: '12345',
      owner: '12345',
      patrol: false,
      policy: defaultLock(),
      signal: abort.signal,
      allowed: () => true,
    });
    const privProv = new AgyProvider({
      cwd: tmp,
      qqMode: true,
      spawnProcess: acpPriv.spawnFn,
      resolveCommand: async () => ({ file: 'agy.exe', args: [] }),
    });
    const pTurn = await privProv.run({
      prompt: '查下状态',
      externalChat: true,
      qqSandbox: sandbox,
      qqAllowed: () => true,
      ownedConversation: { privateChat: true, assertCurrent() {}, onNativeSession() {} },
    });
    assert.equal(pTurn.text, '已获批执行');
    assert.equal(acpPriv.permissionReplies[0].outcome.optionId, 'allow');
    assert.ok(emitted.some(e => !e.closed && e.tool === 'run_shell'));
    sandbox.close();
    await privProv.close();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('AgentRegistry registers local.agy with warmUp=true, loungeProfiles access, and quota cache', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-reg-'));
  try {
    const host = new Host(path.join(tmp, 'registry.sqlite'));
    const agents = createAgents(host, { config: () => ({ workspace: tmp, codex: {}, dsh: {}, agy: {} }) }, tmp);
    const snap = agents.snapshot();
    const agyAdapter = snap.adapters.find(a => a.id === 'local.agy');
    assert.ok(agyAdapter);
    assert.equal(agyAdapter.available, true);
    assert.equal(agyAdapter.warmUp, true);

    const created = await agents.manage({ operation: 'create', name: '示例乙', adapterId: 'local.agy' });
    await agents.manage({ operation: 'enable', id: created.id, revision: created.revision });
    assert.equal(agents.supportsWarmUp(created.id), true);

    host.db.exec('CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,title TEXT,members TEXT,created INTEGER)');
    const lp = loungeProfiles(host.db, agents);
    const preview = lp.preview({ id: 'room-1', members: JSON.stringify([created.id]) }, created.id);
    assert.ok(preview && Array.isArray(preview.items));

    agents.quotaCache.set(created.id, {
      provider: 'agy',
      ok: true,
      level: 'normal',
      summary: 'Gemini · 周窗口剩余 65%',
      items: [{ label: '周窗口', remainingPercent: 65, usedPercent: 35 }],
      fetchedAt: Date.now(),
    });
    const single = await agents.manage({ operation: 'quota', id: created.id, force: false });
    assert.equal(single.ok, true);
    assert.equal(single.cached, true);
    assert.match(single.summary, /65%/);

    agents.close();
    host.db.close();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});
