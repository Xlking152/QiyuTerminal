import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { CodexProvider, codexChildEnv, assertIncludedCodexUsage } from '../src/providers/codex.mjs';
import { accountIssueFrom } from '../src/account-issue.mjs';

test('multiple exhausted windows report the latest known reset and do not invent one for spend controls', () => {
  const soon = new Date(Date.now() + 60000).toISOString(), later = new Date(Date.now() + 3600000).toISOString();
  const snapshot = { ordinaryUsageAllowed: true, rateLimitsByLimitId: { codex: { primary: { usedPercent: 100, resetsAt: soon }, secondary: { usedPercent: 100, resetsAt: later } } } };
  assert.throws(() => assertIncludedCodexUsage(snapshot), error => error.issue.resetAt === later);
  snapshot.rateLimitsByLimitId.codex.spendControlReached = true;
  snapshot.rateLimitsByLimitId.codex.primary.usedPercent = 10; snapshot.rateLimitsByLimitId.codex.secondary.usedPercent = 20;
  assert.throws(() => assertIncludedCodexUsage(snapshot), error => error.issue.resetAt === undefined);
});

test('manual allowance checks never create a thread or start inference', async () => {
  const runtime = mockRuntime(), provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    assert.equal((await provider.checkAvailability()).verification, 'quota');
    assert.equal(runtime.requests.some(r => /thread\/|turn\//.test(r.method)), false);
  } finally { await provider.close(); }
  const exhausted = mockRuntime({ limits: { ...includedSnapshot(), ordinaryUsageAllowed: false } });
  const blocked = new CodexProvider({ cwd: process.cwd(), spawnProcess: exhausted.spawnProcess });
  try {
    const report = await blocked.checkAvailability();
    assert.equal(report.ok, false); assert.equal(report.issue.kind, 'quota-exhausted');
  } finally { await blocked.close(); }
});

test('mid-turn native usage errors stop immediately even before start responds; assistant mentions are ordinary text', async () => {
  const runtime = mockRuntime({ handle: (m, { send }) => {
    if (m.method !== 'turn/start') return;
    send({ method: 'error', params: { threadId: 'thread-own', error: { message: 'private native text', codexErrorInfo: 'UsageLimitExceeded' }, willRetry: true } });
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await assert.rejects(provider.run({ prompt: 'one attempt' }), error => accountIssueFrom(error)?.kind === 'quota-exhausted' && !error.message.includes('private'));
    assert.equal(runtime.requests.filter(r => r.method === 'turn/start').length, 1);
    assert.equal(provider.child, null);
  } finally { await provider.close(); }
  const ordinary = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method !== 'turn/start') return;
    reply({ turn: { id: 'turn-1' } }); finish(send, { text: 'usage limit reached / insufficient balance 是技术示例' }); return true;
  } });
  const chat = new CodexProvider({ cwd: process.cwd(), spawnProcess: ordinary.spawnProcess });
  try { assert.match((await chat.run({ prompt: 'explain errors' })).text, /技术示例/); }
  finally { await chat.close(); }
});

const includedSnapshot = () => ({ ordinaryUsageAllowed: true, rateLimitsByLimitId: {
  codex: { limitId: 'codex', primary: { usedPercent: 10 }, secondary: { usedPercent: 20 } },
} });

function mockRuntime({ auth = 'chatgpt', handle, limits = includedSnapshot, existingModes = {} } = {}) {
  const requests = [];
  const threadPolicies = new Map(Object.entries(existingModes).map(([id, mode]) => [id,
    { sandbox: { type: mode === 'casual' ? 'readOnly' : 'workspaceWrite' }, approvalPolicy: mode === 'casual' ? 'never' : 'on-request' }]));
  let child;
  let spawnOptions;
  let spawnArgs;
  const spawnProcess = (_bin, args, options) => {
    spawnOptions = options;
    spawnArgs = args;
    child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    let exited = false;
    const exit = () => {
      if (exited) return;
      exited = true;
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', 0);
    };
    child.kill = () => { setImmediate(exit); return true; };
    child.stdin.once('finish', () => setImmediate(exit));
    let buffer = '';
    child.stdin.on('data', (chunk) => {
      buffer += chunk;
      while (buffer.includes('\n')) {
        const index = buffer.indexOf('\n');
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const message = JSON.parse(line);
        requests.push(message);
        setImmediate(() => {
          if (exited) return;
          const reply = (result) => send({ id: message.id, result });
          if (handle?.(message, { reply, send, exit }) === true) return;
          if (message.method === 'initialize') reply({ userAgent: 'mock' });
          else if (message.method === 'account/read') reply({ account: auth ? { type: auth, planType: 'plus' } : null, requiresOpenaiAuth: true });
          else if (message.method === 'account/rateLimits/read') reply(typeof limits === 'function' ? limits() : limits);
          else if (message.method === 'thread/read') {
            const id=message.params.threadId;
            reply({thread:{id,ephemeral:false,status:{type:id==='desktop-busy'?'active':'idle'}}});
          }
          else if (message.method === 'thread/start' || message.method === 'thread/resume') {
            const id = message.method === 'thread/start' ? 'thread-own' : message.params.threadId;
            const saved = threadPolicies.get(id) ?? { sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' };
            const policy = message.params.sandbox
              ? { sandbox: { type: message.params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite' }, approvalPolicy: message.params.approvalPolicy }
              : saved;
            threadPolicies.set(id, policy);
            reply({ modelProvider: 'openai', ...policy, thread: { id, status: { type: 'idle' } } });
          }
          else if (message.method === 'turn/interrupt') {
            reply({});
            send({ method: 'turn/completed', params: { threadId: 'thread-own', turn: { id: 'turn-1', status: 'interrupted' } } });
          }
        });
      }
    });
    return child;
  };
  const send = (message) => child.stdout.write(`${JSON.stringify(message)}\n`);
  return { spawnProcess, requests, send, get options() { return spawnOptions; }, get args() { return spawnArgs; } };
}

function finish(send, { text = '最终结果', threadId = 'thread-own', turnId = 'turn-1' } = {}) {
  send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'final-1', type: 'agentMessage', phase: 'final_answer', text } } });
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } });
}

test('subscription-only probe does not start inference and removes API credentials from children', async () => {
  const runtime = mockRuntime();
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    const probe = await provider.probe();
    assert.equal(probe.ok, true);
    assert.equal(probe.authMode, 'chatgpt');
    assert.equal(probe.planType, 'plus');
    assert.equal(runtime.requests.some((r) => r.method === 'turn/start'), false);
    assert.ok(runtime.args.includes('model_provider="openai"'));
    const env = codexChildEnv({ OPENAI_API_KEY: 'secret', codex_api_key: 'secret2', OPENAI_BASE_URL: 'custom', CODEX_HOME: 'existing', PATH: 'system' });
    assert.deepEqual(env, { CODEX_HOME: 'existing', PATH: 'system' });
  } finally { await provider.close(); }
});

for (const auth of ['apiKey', null]) {
  test(`refuses ${auth ?? 'signed-out'} authentication before creating a thread`, async () => {
    const runtime = mockRuntime({ auth });
    const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
    try {
      await assert.rejects(provider.run({ prompt: 'hello' }), /ChatGPT (?:账号)?登录/);
      assert.equal(runtime.requests.some((r) => r.method === 'thread/start' || r.method === 'turn/start'), false);
    } finally { await provider.close(); }
  });
}

test('collects authoritative final items, ignores other threads, and deduplicates cumulative usage', async () => {
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method !== 'turn/start') return;
    send({ method: 'turn/started', params: { threadId: 'thread-own', turn: { id: 'turn-1' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-own', turnId: 'turn-1', itemId: 'final-1', delta: '草稿' } });
    send({ method: 'item/completed', params: { threadId: 'other', turnId: 'turn-1', item: { id: 'unrelated', type: 'agentMessage', text: '不能泄漏' } } });
    for (let i = 0; i < 2; i++) send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-own', turnId: 'turn-1', tokenUsage: { last: { inputTokens: 10, cachedInputTokens: 3, outputTokens: 5, totalTokens: 15 }, total: { inputTokens: 30, cachedInputTokens: 8, outputTokens: 10, totalTokens: 40 } } } });
    // Completion is allowed to precede the turn/start RPC response.
    finish(send);
    reply({ turn: { id: 'turn-1', status: 'inProgress' } });
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    const result = await provider.run({ prompt: 'hello' });
    assert.equal(result.text, '最终结果');
    assert.equal(result.sessionId, 'thread-own');
    assert.equal(result.usage.totalTokens, 40);
    assert.equal(runtime.requests.find((r) => r.method === 'thread/start').params.sandbox, 'workspace-write');
  } finally { await provider.close(); }
});

test('resumes a persisted idle thread and refuses an already active desktop session', async () => {
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method === 'thread/resume' && m.params.threadId === 'desktop-busy') {
      reply({ modelProvider: 'openai', thread: { id: 'desktop-busy', status: { type: 'active', activeFlags: [] } } });
      return true;
    }
    if (m.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } });
      finish(send, { threadId: 'saved-thread' });
      return true;
    }
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    const result = await provider.run({ sessionId: 'saved-thread', prompt: '继续' });
    assert.equal(result.sessionId, 'saved-thread');
    await assert.rejects(provider.run({ sessionId: 'desktop-busy', prompt: '不要接管' }), /正在使用中/);
    assert.equal(runtime.requests.filter((r) => r.method === 'turn/start').length, 1);
  } finally { await provider.close(); }
});

test('approval defaults to decline and explicit confirmation accepts exactly once', async () => {
  let approvalDecision;
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } });
      send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-own', turnId: 'turn-1', command: 'project-command' } });
      return true;
    }
    if (m.id === 900) {
      approvalDecision = m.result?.decision;
      finish(send);
      return true;
    }
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ prompt: 'test decline' });
    assert.equal(approvalDecision, 'decline');
    await provider.run({ prompt: 'test confirm', onApproval: async ({ summary }) => summary.includes('project-command') });
    assert.equal(approvalDecision, 'accept');
  } finally { await provider.close(); }
});

test('abort interrupts the active turn and releases an unanswered approval callback', { timeout: 4000 }, async () => {
  const controller = new AbortController();
  let approvalStarted;
  const startedApproval = new Promise((resolve) => { approvalStarted = resolve; });
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method !== 'turn/start') return;
    reply({ turn: { id: 'turn-1' } });
    send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-own', turnId: 'turn-1', command: 'project-command' } });
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    const running = provider.run({ prompt: 'wait', signal: controller.signal,
      onApproval: () => { approvalStarted(); return new Promise(() => {}); } });
    await startedApproval;
    controller.abort();
    await assert.rejects(running, { name: 'AbortError' });
    assert.equal(runtime.requests.some((r) => r.method === 'turn/interrupt'), true);
  } finally { await provider.close(); }
});

test('exposes user questions as native structured answers', async () => {
  let answer;
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } });
      send({ id: 901, method: 'item/tool/requestUserInput', params: { threadId: 'thread-own', turnId: 'turn-1', questions: [{ id: 'choice', question: '请选择方向', options: [{ label: '方案A', description: '说明' }] }] } });
      return true;
    }
    if (m.id === 901) {
      answer = m.result;
      finish(send);
      return true;
    }
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ prompt: 'ask', onQuestion: async () => '方案A' });
    assert.deepEqual(answer, { answers: { choice: { answers: ['方案A'] } } });
  } finally { await provider.close(); }
});

test('reports cumulative differences across turns and leaves unknown resume usage absent', async () => {
  let count = 0;
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method !== 'turn/start') return;
    count++;
    const value = count === 1 ? 20 : 50;
    reply({ turn: { id: `turn-${count}` } });
    send({ method: 'thread/tokenUsage/updated', params: { threadId: m.params.threadId, turnId: `turn-${count}`,
      tokenUsage: { total: { inputTokens: value - 5, cachedInputTokens: 0, outputTokens: 5, totalTokens: value } } } });
    finish(send, { threadId: m.params.threadId, turnId: `turn-${count}` });
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    assert.equal((await provider.run({ prompt: 'first' })).usage.totalTokens, 20);
    assert.equal((await provider.run({ sessionId: 'thread-own', prompt: 'second' })).usage.totalTokens, 30);
    assert.equal((await provider.run({ sessionId: 'unknown-old-thread', prompt: 'resume' })).usage, undefined);
  } finally { await provider.close(); }
});

for (const field of ['primary', 'secondary']) {
  test(`included allowance ${field} exhaustion blocks before turn/start even when credits exist`, async () => {
    const limits = includedSnapshot();
    limits.rateLimitsByLimitId.codex[field].usedPercent = 100;
    limits.rateLimitsByLimitId.codex.credits = { hasCredits: true, unlimited: false, balance: '100' };
    const runtime = mockRuntime({ limits });
    const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
    try {
      await assert.rejects(provider.run({ prompt: 'do not charge' }), /额度窗口已用尽/);
      assert.equal(runtime.requests.some((r) => r.method === 'turn/start'), false);
      assert.equal(runtime.requests.some((r) => /reset.*consume|login\/start/i.test(r.method)), false);
    } finally { await provider.close(); }
  });
}

test('unknown backend permission, missing windows and unreadable usage fail closed', async () => {
  for (const limits of [
    { ordinaryUsageAllowed: null, rateLimitsByLimitId: includedSnapshot().rateLimitsByLimitId },
    { ordinaryUsageAllowed: true, rateLimitsByLimitId: { codex: { limitId: 'codex' } } },
    { ordinaryUsageAllowed: true, rateLimitsByLimitId: { other: { limitId: 'other', primary: { usedPercent: 1 } } } },
    { ordinaryUsageAllowed: true, rateLimitsByLimitId: { codex: { primary: { usedPercent: '1' } } } },
  ]) {
    const runtime = mockRuntime({ limits });
    const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
    try {
      await assert.rejects(provider.run({ prompt: 'guard' }), /无法确认/);
      assert.equal(runtime.requests.some((r) => r.method === 'turn/start'), false);
      assert.equal((await provider.probe()).ok, true, 'probe reports auth independently from inference allowance');
    } finally { await provider.close(); }
  }
  const runtime = mockRuntime({ handle: (m, { send }) => {
    if (m.method !== 'account/rateLimits/read') return;
    send({ id: m.id, error: { code: -1, message: 'offline' } });
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try { await assert.rejects(provider.run({ prompt: 'guard' }), /无法读取/); }
  finally { await provider.close(); }
});

test('unrelated quota aliases do not block an ordinary model using the same normalModelSlug', () => {
  const limits = includedSnapshot();
  limits.rateLimitsByLimitId.base_model_inference = { limitId: 'base_model_inference', limitName: 'gpt-reserve',
    normalModelSlug: 'gpt-6-luna', primary: { usedPercent: 100 } };
  assert.doesNotThrow(() => assertIncludedCodexUsage(limits, 'gpt-6-luna'));
  assert.throws(() => assertIncludedCodexUsage(limits, 'gpt-reserve'), /额度窗口已用尽/);
});

test('new turns recheck current quota rather than reusing a previous positive snapshot', async () => {
  let checks = 0;
  const runtime = mockRuntime({ limits: () => {
    const limits = includedSnapshot();
    if (++checks > 1) limits.rateLimitsByLimitId.codex.primary.usedPercent = 100;
    return limits;
  }, handle: (m, { reply, send }) => {
    if (m.method !== 'turn/start') return;
    reply({ turn: { id: 'turn-1' } }); finish(send); return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ prompt: 'first' });
    await assert.rejects(provider.run({ sessionId: 'thread-own', prompt: 'second' }), /额度窗口已用尽/);
    assert.equal(checks, 2);
    assert.equal(runtime.requests.filter((r) => r.method === 'turn/start').length, 1);
  } finally { await provider.close(); }
});

test('backend denial is authoritative even before displayed percentages reach 100', () => {
  const limits = includedSnapshot();
  limits.ordinaryUsageAllowed = false;
  assert.throws(() => assertIncludedCodexUsage(limits, 'gpt-6.1-sol'), /不允许使用会员包含额度/);
});

test('casual mode enforces read-only threads and turns while providing a natural chat instruction', async () => {
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method !== 'turn/start') return;
    reply({ turn: { id: 'turn-1' } }); finish(send); return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ mode: 'casual', prompt: '今天过得怎么样？' });
    const thread = runtime.requests.find((r) => r.method === 'thread/start').params;
    const turn = runtime.requests.find((r) => r.method === 'turn/start').params;
    assert.equal(thread.sandbox, 'read-only');
    assert.equal(thread.approvalPolicy, 'never');
    assert.match(thread.developerInstructions, /称呼随语境自由选择/);
    assert.doesNotMatch(thread.developerInstructions, /主仆式|省略称呼|亲爱的/);
    assert.doesNotMatch(thread.developerInstructions, /主人/);
    assert.match(thread.developerInstructions, /独立的Codex.+已确认角色核心/);
    assert.doesNotMatch(thread.developerInstructions, /工作目录|代码审阅|报告/);
    assert.deepEqual(turn.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    assert.equal(turn.approvalPolicy, 'never');
    assert.equal(turn.input[0].text, '今天过得怎么样？');
    assert.equal(runtime.requests.filter((r) => r.method === 'turn/start').length, 1);
  } finally { await provider.close(); }
});

test('casual mode cannot accept command or permission escalation even with a permissive callback', async () => {
  const decisions = [];
  let callbackCalls = 0;
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } });
      send({ id: 950, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-own', turnId: 'turn-1', command: 'mutate-project' } });
      send({ id: 951, method: 'item/permissions/requestApproval', params: { threadId: 'thread-own', turnId: 'turn-1', permissions: { network: { enabled: true } } } });
      return true;
    }
    if ([950, 951].includes(m.id)) {
      decisions.push(m.result);
      if (decisions.length === 2) finish(send);
      return true;
    }
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ mode: 'casual', prompt: '闲聊', onApproval: () => { callbackCalls++; return true; } });
    assert.equal(callbackCalls, 0);
    assert.deepEqual(decisions, [{ decision: 'decline' }, { permissions: {}, scope: 'turn' }]);
  } finally { await provider.close(); }
});

test('known Codex sessions cannot cross the casual/work boundary', async () => {
  for (const mode of ['casual', 'work']) {
    const runtime = mockRuntime({ handle: (m, { reply, send }) => {
      if (m.method !== 'turn/start') return;
      reply({ turn: { id: 'turn-1' } }); finish(send); return true;
    } });
    const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
    try {
      const first = await provider.run({ mode, prompt: 'first' });
      await assert.rejects(provider.run({ mode: mode === 'work' ? 'casual' : 'work', sessionId: first.sessionId, prompt: 'wrong history' }), /会话不能混用/);
      assert.equal(runtime.requests.filter((r) => r.method === 'turn/start').length, 1);
    } finally { await provider.close(); }
  }
});

test('persisted session provenance is checked before changing permissions across modes', async () => {
  const runtime = mockRuntime({ existingModes: { 'saved-work': 'work', 'saved-casual': 'casual' } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await assert.rejects(provider.run({ mode: 'casual', sessionId: 'saved-work', prompt: 'wrong' }), /权限与当前模式不匹配/);
    await assert.rejects(provider.run({ mode: 'work', sessionId: 'saved-casual', prompt: 'wrong' }), /权限与当前模式不匹配/);
    assert.equal(runtime.requests.some((r) => r.method === 'turn/start'), false);
    assert.ok(runtime.requests.filter((r) => r.method === 'thread/resume').every((r) => r.params.sandbox === undefined));
  } finally { await provider.close(); }
});

test('persisted casual session resumes with an explicit matching sandbox and approval policy', async () => {
  const runtime = mockRuntime({ existingModes: { 'saved-casual': 'casual' }, handle: (m, { reply, send }) => {
    if (m.method !== 'turn/start') return;
    reply({ turn: { id: 'turn-1' } }); finish(send, { threadId: 'saved-casual' }); return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ mode: 'casual', sessionId: 'saved-casual', prompt: '继续聊' });
    const resumes = runtime.requests.filter((r) => r.method === 'thread/resume');
    assert.equal(resumes.length, 1, 'read-back must not acquire the same writer twice');
    assert.equal(resumes[0].params.sandbox, undefined);
    const start=runtime.requests.find(r=>r.method==='turn/start');
    assert.equal(start.params.sandboxPolicy.type,'readOnly');
    assert.equal(start.params.approvalPolicy,'never');
    assert.equal(runtime.requests.filter(r=>r.method==='thread/read').length,2);
  } finally { await provider.close(); }
});

test('a runtime that does not confirm the requested sandbox cannot start casual inference', async () => {
  const runtime = mockRuntime({ handle: (m, { reply }) => {
    if (m.method !== 'thread/start') return;
    reply({ modelProvider: 'openai', sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request', thread: { id: 'unsafe', status: { type: 'idle' } } });
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await assert.rejects(provider.run({ mode: 'casual', prompt: 'hello' }), /沙箱与审批策略/);
    assert.equal(runtime.requests.some((r) => r.method === 'turn/start'), false);
  } finally { await provider.close(); }
});

test('casual turns retain the same included allowance guard and reject unknown modes', async () => {
  const limits = includedSnapshot(); limits.rateLimitsByLimitId.codex.primary.usedPercent = 100;
  const runtime = mockRuntime({ limits });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await assert.rejects(provider.run({ mode: 'casual', prompt: 'hi' }), /额度窗口已用尽/);
    await assert.rejects(provider.run({ mode: 'invalid', prompt: 'hi' }), /模式必须/);
    assert.equal(runtime.requests.some((r) => r.method === 'turn/start'), false);
  } finally { await provider.close(); }
});

test('public telemetry identifies a session before inference and tracks runtime models, items and turn usage', async () => {
  const events = [];
  let sessionBeforeInference = false;
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method === 'thread/start') {
      reply({ modelProvider: 'openai', model: 'runtime-initial', sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request', thread: { id: 'thread-own', status: { type: 'idle' } } });
      return true;
    }
    if (m.method !== 'turn/start') return;
    const event = (method, params) => send({ method, params: { threadId: 'thread-own', turnId: 'turn-1', ...params } });
    event('turn/started', { turn: { id: 'turn-1' } });
    event('model/rerouted', { threadId: 'other', toModel: 'must-not-appear' });
    event('model/rerouted', { toModel: 'runtime-rerouted', reason: 'PRIVATE_ROUTING_REASON' });
    event('item/reasoning/textDelta', { itemId: 'private', delta: 'PRIVATE_REASONING' });
    event('item/completed', { item: { id: 'private', type: 'reasoning', content: ['PRIVATE_REASONING'] } });
    event('item/started', { item: { id: 'message', type: 'agentMessage', text: '' } });
    event('item/agentMessage/delta', { itemId: 'message', delta: 'hello' });
    event('item/agentMessage/delta', { itemId: 'message', delta: ' world' });
    event('item/completed', { item: { id: 'message', type: 'agentMessage', text: '公开进度' } });
    event('item/started', { item: { id: 'command', type: 'commandExecution', command: 'npm test --token PRIVATE_ARGUMENT', cwd: process.cwd(), aggregatedOutput: 'PRIVATE_COMMAND_OUTPUT' } });
    event('item/completed', { item: { id: 'command', type: 'commandExecution', command: 'npm test', status: 'completed', aggregatedOutput: 'PRIVATE_COMMAND_OUTPUT' } });
    event('item/completed', { item: { id: 'files', type: 'fileChange', status: 'completed', changes: [
      { path: 'src/app.mjs', kind: { type: 'update' }, diff: '+public\n' },
      { path: '.env', kind: { type: 'update' }, diff: '+PRIVATE_FILE_SECRET' },
    ] } });
    event('turn/plan/updated', { explanation: '验证修改', plan: [{ step: '运行测试', status: 'inProgress' }] });
    event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 5, totalTokens: 15 } } });
    finish(send); reply({ turn: { id: 'turn-1' } }); return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), model: 'configured-choice', spawnProcess: runtime.spawnProcess });
  try {
    const result = await provider.run({ prompt: 'test', onEvent: event => {
      if (event.type === 'session' && event.status === 'ready') sessionBeforeInference = !runtime.requests.some(request => request.method === 'turn/start');
      events.push(event);
    } });
    assert.equal(sessionBeforeInference, true);
    assert.deepEqual(events[0], { type: 'session', id: 'thread-own', sessionId: 'thread-own', model: 'configured-choice', configuredModel: 'configured-choice', requestedModel:'configured-choice', status: 'ready', modelSource: 'configured',reasoningEffortSource:'client-managed' });
    assert.equal(result.model, 'runtime-rerouted');
    assert.equal(result.modelSource, 'runtime');
    assert.equal(result.configuredModel, 'configured-choice');
    assert.equal(events.some(event => event.type === 'message' && event.id === 'message' && event.text === 'hello world'), true);
    assert.equal(events.filter(event => event.id === 'message').at(-1).text, '公开进度');
    assert.equal(events.find(event => event.type === 'usage').usage.totalTokens, 15);
    assert.deepEqual(events.find(event => event.type === 'file').changes, [{ path: 'src/app.mjs', kind: 'update', diff: '+public\n' }]);
    assert.match(events.find(event => event.type === 'plan').text, /进行中 · 运行测试/);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|must-not-appear|aggregatedOutput|arguments|reasoning(?!EffortSource)/);
  } finally { await provider.close(); }
});

test('observer failures cannot fail or replay Codex and configured models are labelled honestly', async () => {
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method !== 'turn/start') return;
    finish(send); reply({ turn: { id: 'turn-1' } }); return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), model: 'configured-only', spawnProcess: runtime.spawnProcess });
  try {
    const result = await provider.run({ prompt: 'test', onEvent: () => Promise.reject(new Error('observer failed')) });
    assert.equal(result.text, '最终结果');
    assert.equal(result.model, 'configured-only');
    assert.equal(result.modelSource, 'configured');
    assert.equal(runtime.requests.filter(request => request.method === 'turn/start').length, 1);
    await provider.run({ sessionId: result.sessionId, prompt: 'continue', onEvent() { throw new Error('sync observer failed'); } });
    assert.equal(runtime.requests.filter(request => request.method === 'turn/start').length, 2);
  } finally { await provider.close(); }
});

test('approval and question telemetry stays waiting until all replies finish without exposing interaction details', async () => {
  let acceptApproval, answerQuestion, ready;
  const waiting = new Promise(resolve => { ready = resolve; });
  const events = [];
  let started = 0, answered = 0;
  const runtime = mockRuntime({ handle(m, { reply, send }) {
    if (m.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } });
      send({ id: 900, method: 'item/permissions/requestApproval', params: { threadId: 'thread-own', turnId: 'turn-1', permissions: { network: { enabled: true } } } });
      send({ id: 901, method: 'item/tool/requestUserInput', params: { threadId: 'thread-own', turnId: 'turn-1', questions: [{ id: 'question', question: 'PRIVATE_QUESTION_DETAILS' }] } });
      return true;
    }
    if ([900, 901].includes(m.id)) {
      answered++;
      if (answered === 2) finish(send);
      return true;
    }
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    const markStarted = () => { started++; if (started === 2) ready(); };
    const running = provider.run({ prompt: 'test', onEvent: event => events.push(event),
      onApproval: () => new Promise(resolve => { acceptApproval = resolve; markStarted(); }),
      onQuestion: () => new Promise(resolve => { answerQuestion = resolve; markStarted(); }),
    });
    await waiting;
    const statuses = () => events.filter(event => event.id === 'thread-own:interaction');
    assert.equal(statuses().at(-1).status, 'waiting');
    acceptApproval(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(statuses().at(-1).status, 'waiting');
    answerQuestion('PRIVATE_ANSWER');
    assert.equal((await running).text, '最终结果');
    assert.equal(statuses().at(-1).status, 'running');
    assert.match(events.find(event => /批准/.test(event.text || '')).text, /桌面终端批准或拒绝/);
    assert.match(events.find(event => /回答问题/.test(event.text || '')).text, /QQ/);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|permissions|questions|answers/);
    assert.equal(runtime.requests.filter(request => request.method === 'turn/start').length, 1);
  } finally { await provider.close(); }
});

test('complete approval previews expose the exact command, file and known permission scope', async () => {
  const previews = [];
  const runtime = mockRuntime({ handle(m, { reply, send }) {
    if (m.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } });
      const scoped = { threadId: 'thread-own', turnId: 'turn-1', reason: 'run the project verification' };
      send({ id: 910, method: 'item/commandExecution/requestApproval', params: { ...scoped,
        itemId: 'command-item', command: 'npm test', cwd: 'D:\\project' } });
      send({ method: 'item/started', params: { ...scoped, item: { id: 'file-item', type: 'fileChange', changes: [
        { path: 'src/app.mjs', kind: { type: 'update' }, diff: '+not-in-preview' },
      ] } } });
      send({ id: 911, method: 'item/fileChange/requestApproval', params: { ...scoped, itemId: 'file-item', grantRoot: 'D:\\project\\src' } });
      send({ id: 912, method: 'item/permissions/requestApproval', params: { ...scoped,
        permissions: { network: { enabled: true }, fileSystem: { read: ['src/reference.mjs'], write: ['src/output.mjs'] } } } });
      send({ id: 913, method: 'item/commandExecution/requestApproval', params: { ...scoped,
        command: 'curl https://example.com',
        networkApprovalContext: { host: 'example.com', protocol: 'https', port: 443 } } });
      return true;
    }
    if ([910, 911, 912, 913].includes(m.id)) {
      if (runtime.requests.filter(request => [910, 911, 912, 913].includes(request.id)).length === 4) finish(send);
      return true;
    }
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ prompt: 'test', onApproval: preview => { previews.push(preview); return true; } });
    assert.deepEqual(previews.map(preview => preview.kind), ['command', 'file', 'permissions', 'network']);
    assert.equal(previews[0].command, 'npm test');
    assert.equal(previews[0].cwd, 'D:\\project');
    assert.equal(previews[1].itemId, 'file-item');
    assert.deepEqual(previews[1].paths, ['src/app.mjs', 'D:\\project\\src']);
    assert.deepEqual(previews[2].paths, ['src/reference.mjs', 'src/output.mjs']);
    assert.match(previews[2].summary, /网络访问/);
    assert.match(previews[3].summary, /网络目标：https:\/\/example\.com:443/);
    assert.doesNotMatch(JSON.stringify(previews), /PRIVATE_|\.env|not-in-preview|additionalPermissions|permissions":|networkApprovalContext/);
    for (const preview of previews) { assert.equal(preview.reviewComplete, true); assert.ok(Object.keys(preview).every(key => ['id', 'kind', 'itemId', 'summary', 'command', 'cwd', 'paths', 'reviewComplete'].includes(key))); }
    assert.deepEqual(runtime.requests.find(request => request.id === 912).result, { permissions: {
      network: { enabled: true }, fileSystem: { read: ['src/reference.mjs'], write: ['src/output.mjs'] },
    }, scope: 'turn' }, 'only the native protocol receives the exact requested permissions');
  } finally { await provider.close(); }
});

test('incomplete or hidden native approval details are declined before a permissive callback', async () => {
  const approvals = [
    ['item/commandExecution/requestApproval', { command: 'x'.repeat(1600) }],
    ['item/commandExecution/requestApproval', { command: 'npm test --token SYNTHETIC_SECRET' }],
    ['item/commandExecution/requestApproval', {}],
    ['item/commandExecution/requestApproval', { command: 'npm test', reason: 'r'.repeat(1600) }],
    ['item/commandExecution/requestApproval', { command: 'npm test', additionalPermissions: { fileSystem: { read: Array.from({ length: 13 }, (_, i) => `src/file-${i}.mjs`) } } }],
    ['item/fileChange/requestApproval', { grantRoot: '.env' }],
    ['item/fileChange/requestApproval', {}],
    ['item/permissions/requestApproval', { permissions: { UNKNOWN_PERMISSION: true } }],
    ['item/commandExecution/requestApproval', { command: 'curl https://example.com', networkApprovalContext: { host: 'example.com', opaqueScope: 'not-shown' } }],
  ];
  let callbackCalls = 0, answered = 0;
  const runtime = mockRuntime({ handle(m, { reply, send }) {
    if (m.method === 'turn/start') {
      reply({ turn: { id: 'turn-1' } });
      approvals.forEach(([method, params], index) => send({ id: 1000 + index, method, params: { threadId: 'thread-own', turnId: 'turn-1', ...params } }));
      return true;
    }
    if (m.id >= 1000 && m.id < 1000 + approvals.length) { if (++answered === approvals.length) finish(send); return true; }
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ prompt: 'test', onApproval: () => { callbackCalls++; return true; } });
    assert.equal(callbackCalls, 0);
    const answers = runtime.requests.filter(request => request.id >= 1000 && request.id < 1000 + approvals.length);
    assert.equal(answers.length, approvals.length);
    answers.forEach((answer, index) => assert.deepEqual(answer.result, approvals[index][0] === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'decline' }));
  } finally { await provider.close(); }
});

test('native resolution clears a scoped approval once and suppresses duplicate requests and late decisions', { timeout: 4000 }, async () => {
  let answer, ready;
  const started = new Promise(resolve => { ready = resolve; });
  const resolved = [], events = [];
  let approvalCalls = 0;
  const request = { id: 920, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-own', turnId: 'turn-1', command: 'npm test' } };
  const runtime = mockRuntime({ handle(m, { reply, send }) {
    if (m.method !== 'turn/start') return;
    reply({ turn: { id: 'turn-1' } });
    send(request);
    send(request);
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    const running = provider.run({ prompt: 'test', onEvent: event => events.push(event),
      onApproval: () => { approvalCalls++; ready(); return new Promise(resolve => { answer = resolve; }); },
      onInteractionResolved: event => resolved.push(event),
    });
    await started;
    runtime.send({ method: 'serverRequest/resolved', params: { threadId: 'other-thread', requestId: 920 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resolved.length, 0);
    assert.equal(events.filter(event => event.id === 'thread-own:interaction').at(-1).status, 'waiting');
    for (const requestId of [920, '920']) runtime.send({ method: 'serverRequest/resolved', params: { threadId: 'thread-own', requestId } });
    runtime.send(request);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(resolved, [{ requestId: '920' }]);
    assert.equal(provider.active.waiting.size, 0);
    assert.equal(approvalCalls, 1);
    answer(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.requests.some(message => message.id === 920), false, 'native cancellation receives no late decision or error response');
    finish(runtime.send);
    assert.equal((await running).text, '最终结果');
    assert.equal(runtime.requests.filter(message => message.method === 'turn/start').length, 1);
    assert.equal(resolved.length, 1);
  } finally { await provider.close(); }
});

test('native cancellation stops a multi-question request before the next question and ignores a late answer', { timeout: 4000 }, async () => {
  let answer, ready;
  const started = new Promise(resolve => { ready = resolve; });
  const questions = [], resolved = [];
  const runtime = mockRuntime({ handle(m, { reply, send }) {
    if (m.method !== 'turn/start') return;
    reply({ turn: { id: 'turn-1' } });
    send({ id: 'native-question', method: 'item/tool/requestUserInput', params: { threadId: 'thread-own', turnId: 'turn-1',
      questions: [{ id: 'one', question: 'first' }, { id: 'two', question: 'second' }] } });
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    const running = provider.run({ prompt: 'test', onInteractionResolved: event => resolved.push(event), onQuestion: question => {
      questions.push(question.id); ready(); return new Promise(resolve => { answer = resolve; });
    } });
    await started;
    runtime.send({ method: 'serverRequest/resolved', params: { threadId: 'thread-own', requestId: 'native-question' } });
    await new Promise(resolve => setImmediate(resolve));
    answer('late choice');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(questions, ['native-question:one']);
    assert.deepEqual(resolved, [{ requestId: 'native-question' }]);
    assert.equal(runtime.requests.some(message => message.id === 'native-question'), false);
    finish(runtime.send);
    await running;
  } finally { await provider.close(); }
});

test('work discussion uses an enforced read-only sandbox and cannot approve escalation', async () => {
  let approvals = 0;
  const runtime = mockRuntime({ handle: (m, { reply, send }) => {
    if (m.method === 'turn/start') {
      assert.equal(m.params.approvalPolicy, 'never');
      assert.deepEqual(m.params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
      reply({ turn: { id: 'turn-1' } });
      send({ id: 990, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-own', turnId: 'turn-1', command: 'write-project' } });
      return true;
    }
    if (m.id === 990) {
      assert.equal(m.result.decision, 'decline');
      finish(send);
      return true;
    }
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    await provider.run({ prompt: '讨论分工', mode: 'work', access: 'read-only', onApproval: () => { approvals++; return true; } });
    const started = runtime.requests.find(r => r.method === 'thread/start').params;
    assert.equal(started.sandbox, 'read-only');
    assert.match(started.developerInstructions, /平等讨论/);
    assert.doesNotMatch(started.developerInstructions, /聊天伙伴/);
    assert.equal(approvals, 0);
    await assert.rejects(provider.run({ sessionId: 'thread-own', prompt: '执行', mode: 'work', access: 'execute' }), /讨论和执行会话不能混用/);
    assert.equal(runtime.requests.filter(r => r.method === 'turn/start').length, 1);
    await assert.rejects(provider.run({ prompt: '聊聊', mode: 'casual', access: 'execute' }), /闲聊仅允许只读/);
  } finally { await provider.close(); }
});

test('persisted work permission provenance cannot be upgraded or downgraded through discussion access', async () => {
  for (const [existingMode, access] of [['work', 'read-only'], ['casual', 'execute']]) {
    const runtime = mockRuntime({ existingModes: { 'existing-work': existingMode } });
    const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
    try {
      await assert.rejects(provider.run({ sessionId: 'existing-work', prompt: 'work', mode: 'work', access }), /权限与当前模式不匹配/);
      assert.equal(runtime.requests.some(r => r.method === 'turn/start'), false);
      assert.equal(runtime.requests.filter(r => r.method === 'thread/resume').length, 1);
    } finally { await provider.close(); }
  }
});

test('turn completion clears pending native interactions without waiting for the UI callback', { timeout: 4000 }, async () => {
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const resolved = [];
  const runtime = mockRuntime({ handle(m, { reply, send }) {
    if (m.method !== 'turn/start') return;
    reply({ turn: { id: 'turn-1' } });
    send({ id: 930, method: 'item/permissions/requestApproval', params: { threadId: 'thread-own', turnId: 'turn-1', permissions: { network: { enabled: true } } } });
    return true;
  } });
  const provider = new CodexProvider({ cwd: process.cwd(), spawnProcess: runtime.spawnProcess });
  try {
    const running = provider.run({ prompt: 'test', onApproval: () => { ready(); return new Promise(() => {}); },
      onInteractionResolved: event => { resolved.push(event); throw new Error('observer error'); },
    });
    await started;
    finish(runtime.send);
    assert.equal((await running).text, '最终结果');
    assert.deepEqual(resolved, [{ requestId: '930' }]);
    assert.equal(runtime.requests.some(message => message.id === 930), false);
  } finally { await provider.close(); }
});
