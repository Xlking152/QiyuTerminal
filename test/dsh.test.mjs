import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DshProvider, dshChildEnv, dshProfilePatch } from '../src/providers/dsh.mjs';
import { apply as installCasualSurface, CASUAL_SYSTEM_PROMPT } from '../src/providers/dsh-casual-plugin.mjs';
import { accountIssueFrom } from '../src/account-issue.mjs';

test('manual DSH checks verify auth only and disable native automatic retries', async t => {
  const f = await fixture(t);
  const report = await f.provider.checkAvailability();
  assert.equal(report.ok, true); assert.equal(report.verification, 'authentication');
  assert.match(report.detail, /余额未验证/);
  assert.equal(f.requests.some(r => ['session/prompt', 'session/wait'].includes(r.method)), false);
  assert.match(dshProfilePatch(f.accountHome), /maxRetries: 0/);
});

test('DSH identifies native RPC balance errors without preserving raw diagnostic text', async t => {
  const f = await fixture(t, { promptFailure: { code: -32603, data: { status: 402 }, message: 'private credential' } });
  await assert.rejects(f.provider.run({ prompt: 'one attempt' }), error => accountIssueFrom(error)?.kind === 'balance-insufficient' && !error.message.includes('private'));
  assert.equal(f.requests.filter(r => r.method === 'session/prompt').length, 1);
  assert.equal(f.provider.child, null);
});

test('DSH root and owned descendant turn errors interrupt; message and tool text do not block', async t => {
  for (const child of [false, true]) {
    const f = await fixture(t, { beforeFinish: ({ id, event }) => event(child ? 'owned-child' : id, 900, 'turn/end', {
      reason: { kind: 'error', error: { code: 'HTTP_402', status: 402, message: 'sensitive native response' } },
    }) });
    await assert.rejects(f.provider.run({ prompt: 'one attempt' }), error => accountIssueFrom(error)?.kind === 'balance-insufficient');
    assert.equal(f.requests.filter(r => r.method === 'session/prompt').length, 1);
  }
  const f = await fixture(t, { beforeFinish: ({ id, event }) => {
    event(id, 800, 'assistant/message', { message: { content: [{ type: 'text', text: 'insufficient balance 是讨论内容' }] } });
    event(id, 801, 'tool/result', { error: { status: 402 }, message: { content: [{ type: 'text', text: 'insufficient balance' }] } });
  } });
  assert.match((await f.provider.run({ prompt: 'explain errors' })).text, /讨论内容/);
});

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'qq-ai-dsh-test-'));
  assert.ok(resolve(root).startsWith(`${resolve(tmpdir())}${sep}`));
  const accountHome = join(root, 'account');
  await mkdir(accountHome);
  await writeFile(join(accountHome, '.credentials.yaml'), '# fake native store; no real credential\n');
  await writeFile(join(root, 'fake-dsh.mjs'), '// Inert runtime fixture; spawn is mocked.\n');
  const requests = [], launches = [];
  let child, sendFrame, emitEvent;
  const spawnProcess = (command, args, launchOptions) => {
    child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
      const exitingChild = child;
      const exit = () => { if (exitingChild.exitCode === null) { exitingChild.exitCode = 0; exitingChild.emit('exit', 0); } };
      if (options.deferExit) options.deferExit(exit);
      else if (options.killDelayMs) setTimeout(exit, options.killDelayMs); else exit();
      return true;
    };
    child.stdin.once('finish', () => { if (!options.ignoreEof) child.kill(); });
    const send = (frame) => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
    const event = (sessionId, seq, type, data) => send({ method: 'session.event', params: { sessionId, event: { seq, type, data } } });
    sendFrame = send; emitEvent = event;
    let buffer = '';
    child.stdin.on('data', (chunk) => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        requests.push(frame);
        const reply = (result) => send({ id: frame.id, result });
        if (frame.method === 'initialize') {
          send({ method: 'aichatroom.auth', params: { status: options.auth ?? 'credential-stored' } });
          if (!options.missingBridge) send({ method: 'aichatroom.capabilities', params: { approvalBridge: 1, sessionPolicy: 1, sessionAccessControl: 1 } });
          if (options.catalogDiagnostic) child.stdout.write('[llm-deepseek-account] model catalog loaded\n');
          reply({ serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } });
        } else if (frame.method === 'session/resume') {
          if (options.resumeError) send({ id: frame.id, error: { code: -32603, message: 'missing session' } });
          else reply({});
        } else if (frame.method === 'session/working-directory/get') {
          const execute = frame.params.sessionId.startsWith('qq-execute-');
          send({ method: 'aichatroom.sessionPolicy', params: { sessionId: frame.params.sessionId,
            sandbox: options.wrongPolicy ? 'danger-full-access' : execute ? 'workspace-write' : 'read-only',
            approval: execute ? 'ask' : 'never', workspaceRoot: root } });
          reply({ cwd: root });
        } else if (frame.method === 'aichatroom.setSessionAccess') {
          const {sessionId,requestId,access}=frame.params,execute=access==='execute';
          const policy={sessionId,workspaceRoot:root,approval:execute?'ask':'never',
            sandbox:options.wrongPolicy?'danger-full-access':execute?'workspace-write':'read-only'};
          send({method:'aichatroom.sessionPolicy',params:policy});
          send({method:'aichatroom.sessionAccessResult',params:{...policy,requestId,ok:true}});
        } else if (frame.method === 'session/prompt') {
          if (options.promptFailure) { send({ id: frame.id, error: options.promptFailure }); continue; }
          options.onPrompt?.();
          if (options.losePromptResponse) continue;
          if (options.promptError) { send({ id: frame.id, error: { code: -32603, message: 'account quota unavailable' } }); continue; }
          reply({ messageId: 'queued-user-message' });
          if (options.wait) continue;
          const id = frame.params.sessionId;
          event('unrelated-session', 1, 'assistant/message', { message: { content: [{ type: 'text', text: 'not this task' }] }, usage: { inputTokens: 900 } });
          send({ method: 'subagent.started', params: { parentSessionId: id, childSessionId: 'owned-child' } });
          event('owned-child', 1, 'assistant/message', { message: { content: [{ type: 'text', text: 'child result' }] }, usage: { inputTokens: 2, outputTokens: 1 } });
          event(id, 1, 'assistant/attempt', { ...(options.attemptTopLevelUsage ? { usage: { inputTokens: 3, outputTokens: 2 } } : {}),
            stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } } }] });
          const data = { message: { content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: '只读审阅完成' }] },
            usage: { inputTokens: 5, cacheReadTokens: 20, outputTokens: 4, reasoningTokens: 3 },
            stream: [{ type: 'chunk', time: 2, chunk: { type: 'usage', usage: { inputTokens: 5, outputTokens: 4 } } }] };
          event(id, 2, 'assistant/message', data);
          event(id, 2, 'assistant/message', data);
          options.beforeFinish?.({ id, event, send });
          event(id, 1000, 'turn/end', { reason: { kind: options.finish ?? 'completed' } });
          if (options.serverRequest) send({ id: 'server-question', method: 'approval/request', params: { summary: 'allow operation?' } });
        } else if (frame.method === 'session/wait') { if (!options.wait) reply({}); }
      }
    });
    launches.push({ command, args, options: launchOptions });
    return child;
  };
  const provider = new DshProvider({ cwd: root, accountHome, dshHome: join(root, 'private-runtime'),
    bin: join(root, 'fake-dsh.mjs'), spawnProcess, requestTimeoutMs: options.requestTimeoutMs ?? 2000 });
  t.after(async () => { await provider.close(); await rm(root, { recursive: true, force: true }); });
  return { root, accountHome, provider, requests, launches, send: frame => sendFrame(frame), event: (...args) => emitEvent(...args), get child() { return child; } };
}

test('child environment removes API credentials and ambient DSH overrides', () => {
  const env = dshChildEnv({ SystemRoot: 'C:\\Windows', PATH: 'bin', DEEPSEEK_API_KEY: 'secret',
    DSH_PERMISSION_MODE: 'danger-full-access', DSH_HOME: 'global', OPENAI_API_KEY: 'secret',
    DSH_PLATFORM_COOKIE: 'secret' }, 'private');
  assert.equal(env.DSH_HOME, 'private');
  assert.equal(env.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(env.DEEPSEEK_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.DSH_PLATFORM_COOKIE, undefined);
  assert.equal(env.SystemRoot, 'C:\\Windows');
});

test('private profile permits only account authentication and bounded per-session execution', () => {
  const patch = dshProfilePatch('C:\\Account Home');
  assert.match(patch, /id: llm-deepseek\s+disabled: true/);
  assert.match(patch, /id: llm-pi-ai\s+disabled: true/);
  assert.match(patch, /provider: deepseek-account/);
  assert.doesNotMatch(patch, /danger-full-access|apiKey/);
  assert.match(patch, /defaultPreset: read-only/);
  assert.match(patch, /policy: never/);
  assert.match(patch, /id: aichatroom-casual-surface/);
  assert.match(patch, /workspace-write:\s+sandbox: workspace-write\s+approval: ask/);
  assert.match(patch, /id: aichatroom-approval-bridge/);
});

test('probe uses native account presence and never sends a model prompt', async (t) => {
  const f = await fixture(t, { catalogDiagnostic: true });
  const result = await f.provider.probe();
  assert.equal(result.ok, true);
  assert.equal(result.authMode, 'deepseek-account');
  assert.match(result.detail, /未调用模型/);
  assert.equal(f.requests.some((frame) => frame.method === 'session/prompt'), false);
  assert.equal(f.requests[0].params.provider, 'deepseek-account');
  assert.equal(f.launches[0].options.windowsHide, true);
  const manifest = JSON.parse(await readFile(join(f.root, 'private-runtime', 'profiles', 'sdk', 'package.json'), 'utf8'));
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app']);
  assert.equal(await readFile(join(f.accountHome, '.credentials.yaml'), 'utf8'), '# fake native store; no real credential\n');
});

test('signed-out native state fails without fallback', async (t) => {
  const f = await fixture(t, { auth: 'signed-out' });
  assert.equal((await f.provider.probe()).ok, false);
  assert.deepEqual(f.requests.filter((frame) => frame.method === 'initialize').map((frame) => frame.params.provider), ['deepseek-account']);
  assert.equal(f.requests.some((frame) => frame.method === 'session/prompt'), false);
});

test('run filters unrelated output and deduplicates root and descendant usage', async (t) => {
  const f = await fixture(t);
  const result = await f.provider.run({ prompt: '审阅当前方案' });
  assert.equal(result.text, '只读审阅完成');
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 7, cacheReadTokens: 20, reasoningTokens: 3 });
  assert.equal(f.requests.filter((frame) => frame.method === 'session/prompt').length, 1);
  assert.equal(f.requests.find((frame) => frame.method === 'session/prompt').params.contentBlocks[0].type, 'text');
  await f.provider.run({ sessionId: result.sessionId, prompt: '继续审阅' });
  assert.equal(f.requests.some((frame) => frame.method === 'session/resume'), false);
});

test('existing session restore fails explicitly instead of creating a replacement', async (t) => {
  const f = await fixture(t, { resumeError: true });
  await assert.rejects(f.provider.run({ sessionId: 'qq-work-saved-session', prompt: '继续' }), /missing session/);
  assert.equal(f.requests.some((frame) => frame.method === 'session/prompt'), false);
});

test('future interactive requests are rejected even with a permissive caller callback', async (t) => {
  const f = await fixture(t, { serverRequest: true });
  let approvals = 0;
  await f.provider.run({ prompt: 'review', onApproval: async () => { approvals++; return true; } });
  const answer = f.requests.find((frame) => frame.id === 'server-question');
  assert.equal(answer.error.code, -32601);
  assert.equal(approvals, 0);
});

test('DSH execution uses a distinct confirmed workspace-write session and refuses permission reuse', async t => {
  const f = await fixture(t);
  const run = await f.provider.run({ access: 'execute', prompt: '实现已商定的工作' });
  assert.match(run.sessionId, /^qq-execute-/);
  const check = f.requests.findIndex(frame => frame.method === 'session/working-directory/get');
  const prompt = f.requests.findIndex(frame => frame.method === 'session/prompt');
  assert.ok(check >= 0 && check < prompt);
  assert.match(f.requests[prompt].params.contentBlocks[0].text, /当前由你执行/);
  assert.doesNotMatch(f.requests[prompt].params.contentBlocks[0].text, /执行实现由 Codex/);
  await assert.rejects(f.provider.run({ sessionId: run.sessionId, access: 'read-only', prompt: 'wrong' }), /权限不能混用/);
  await assert.rejects(f.provider.run({ sessionId: 'qq-work-old', access: 'execute', prompt: 'wrong' }), /权限不匹配/);
  await assert.rejects(f.provider.run({ mode: 'casual', access: 'execute', prompt: 'wrong' }), /闲聊只允许只读/);
  assert.equal(f.requests.filter(frame => frame.method === 'session/prompt').length, 1);
});

test('missing approval bridge or mismatched native policy blocks DSH before inference', async t => {
  for (const options of [{ missingBridge: true }, { wrongPolicy: true }]) {
    const f = await fixture(t, options);
    await assert.rejects(f.provider.run({ access: 'execute', prompt: 'implement' }), /已阻止|桥接|原生权限回读与当前回合不一致/);
    assert.equal(f.requests.some(frame => frame.method === 'session/prompt'), false);
  }
});

test('DSH execution reports safe commands and only successfully completed file operations as artifacts', async t => {
  const f = await fixture(t, { beforeFinish: ({ id, event }) => {
    event(id, 30, 'tool/call', { name: 'write', callId: 'write-ok', arguments: { file_path: 'src/new.mjs', content: 'private-file-content' } });
    event(id, 31, 'tool/result', { message: { source: { callId: 'write-ok' } } });
    event(id, 32, 'tool/call', { name: 'edit', callId: 'edit-failed', arguments: { file_path: 'src/failed.mjs', old_string: 'private-old', new_string: 'private-new' } });
    event(id, 33, 'tool/result', { message: { source: { callId: 'edit-failed' }, isError: true } });
    event(id, 34, 'tool/call', { name: 'pwsh', callId: 'command', arguments: { command: 'node --test --token private-token' } });
  } });
  const events = [];
  await f.provider.run({ access: 'execute', prompt: 'implement', onEvent: event => events.push(event) });
  assert.deepEqual(events.filter(event => event.type === 'file').map(event => event.path), ['src/new.mjs']);
  assert.ok(events.some(event => event.text === '项目工具：write'));
  assert.ok(events.some(event => event.command?.includes('node --test')));
  assert.equal(JSON.stringify(events).includes('private-token'), false);
  assert.equal(JSON.stringify(events).includes('private-file-content'), false);
  assert.equal(JSON.stringify(events).includes('private-old'), false);
});

test('DSH complete execution approval is scoped, one-shot and cancellation suppresses late decisions', async t => {
  const f = await fixture(t, { wait: true });
  await f.provider.probe();
  let answerLate;
  const cards = [], resolved = [], events = [];
  const run = f.provider.run({ access: 'execute', prompt: 'implement', onEvent: event => events.push(event),
    onInteractionResolved: event => resolved.push(event.requestId),
    onApproval: card => { cards.push(card); return card.id === 'late' ? new Promise(resolve => { answerLate = resolve; }) : true; },
  });
  await new Promise(resolve => setImmediate(resolve));
  const id = f.provider.active.sessionId;
  const request = { method: 'aichatroom.approval', params: { requestId: 'once', sessionId: id, kind: 'command',
    summary: 'run project verification', command: 'node --test', cwd: f.root, paths: ['src/main.mjs'] } };
  f.send(request); f.send(request);
  await new Promise(resolve => setImmediate(resolve));
  const answers = () => f.requests.filter(frame => frame.method === 'aichatroom.approvalAnswer');
  assert.equal(cards.length, 1);
  assert.equal(JSON.stringify(cards).includes('private-value'), false);
  assert.equal(JSON.stringify(cards).includes('secret-value'), false);
  assert.deepEqual(cards[0].paths, ['src/main.mjs']);
  assert.equal(answers().length, 1);
  assert.equal(answers()[0].params.decision, 'accept');
  f.send({ method: 'aichatroom.approvalResolved', params: { requestId: 'once', sessionId: id } });
  f.send(request);
  assert.equal(answers().length, 1);
  f.send({ ...request, params: { ...request.params, requestId: 'late' } });
  await new Promise(resolve => setImmediate(resolve));
  f.send({ method: 'aichatroom.approvalResolved', params: { requestId: 'late', sessionId: id } });
  answerLate(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(answers().length, 1);
  assert.deepEqual(resolved, ['once', 'late']);
  f.event(id, 1, 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } });
  f.event(id, 2, 'turn/end', { reason: { kind: 'completed' } });
  const waiter = f.requests.findLast(frame => frame.method === 'session/wait');
  f.send({ id: waiter.id, result: {} });
  assert.equal((await run).text, 'done');
  assert.ok(events.some(event => event.status === 'waiting'));
});

test('DSH refuses truncated, hidden or missing operation details before any approval callback', async t => {
  const f = await fixture(t, { wait: true });
  await f.provider.probe();
  let callbackCalls = 0;
  const running = f.provider.run({ access: 'execute', prompt: 'test', onApproval: () => { callbackCalls++; return true; } });
  await new Promise(resolve => setImmediate(resolve));
  const id = f.provider.active.sessionId;
  const blocked = [
    { command: 'x'.repeat(1600) },
    { command: 'npm test --api-key SYNTHETIC_SECRET' },
    {},
    { command: 'npm test', paths: Array.from({ length: 13 }, (_, i) => `src/file-${i}.mjs`) },
    { command: 'npm test', reviewComplete: false },
    { command: 'npm test', paths: ['.env'] },
  ];
  blocked.forEach((fields, index) => f.send({ method: 'aichatroom.approval', params: { requestId: `blocked-${index}`, sessionId: id, kind: 'command', summary: 'run verification', ...fields } }));
  await new Promise(resolve => setImmediate(resolve));
  const answers = f.requests.filter(frame => frame.method === 'aichatroom.approvalAnswer');
  assert.equal(callbackCalls, 0);
  assert.equal(answers.length, blocked.length);
  assert.ok(answers.every(frame => frame.params.decision === 'decline'));
  f.event(id, 1, 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } });
  f.event(id, 2, 'turn/end', { reason: { kind: 'completed' } });
  const waiter = f.requests.findLast(frame => frame.method === 'session/wait');
  f.send({ id: waiter.id, result: {} });
  assert.equal((await running).text, 'done');
});

test('aborting a running turn closes the owned runtime and rejects promptly', async (t) => {
  const f = await fixture(t, { wait: true });
  await f.provider.probe();
  const controller = new AbortController();
  const task = f.provider.run({ prompt: 'review', signal: controller.signal });
  const rejection = assert.rejects(task, { name: 'AbortError' });
  await new Promise((r) => setImmediate(r));
  controller.abort();
  await rejection;
  assert.equal(f.child.exitCode, 0);
});

test('quota and incomplete outcomes do not trigger paid fallback or automatic replay', async (t) => {
  const f = await fixture(t, { promptError: true });
  await assert.rejects(f.provider.run({ prompt: 'review' }), /quota/);
  assert.equal(f.requests.filter((frame) => frame.method === 'session/prompt').length, 1);
  const g = await fixture(t, { finish: 'max-tokens' });
  await assert.rejects(g.provider.run({ prompt: 'review' }), /单次输出上限/);
});

test('a lost execution prompt response stops the owned runtime before releasing the writer slot', async t => {
  let stopRequested, releaseExit;
  const stopping = new Promise(resolve => { stopRequested = resolve; });
  const f = await fixture(t, { losePromptResponse: true, requestTimeoutMs: 15,
    deferExit: exit => { releaseExit = exit; stopRequested(); } });
  let exited = false;
  const running = f.provider.run({ access: 'execute', prompt: 'Implement user task' });
  const rejected = assert.rejects(running, /session\/prompt/);
  await stopping;
  const oldChild = f.child;
  oldChild.once('exit', () => { exited = true; });
  assert.equal(f.provider.busy, true);
  assert.equal(exited, false);
  releaseExit();
  await rejected;
  assert.equal(exited, true);
  assert.equal(f.child.exitCode, 0);
  assert.equal(f.provider.busy, false);
  assert.equal(f.provider.child, null);
  assert.equal(f.requests.filter(request => request.method === 'session/prompt').length, 1);
});

test('a settlement carrying both folded and stream usage is counted once', async (t) => {
  const f = await fixture(t, { attemptTopLevelUsage: true });
  const result = await f.provider.run({ prompt: 'review' });
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 7, cacheReadTokens: 20, reasoningTokens: 3 });
});

test('forced shutdown waits for actual child exit before permitting a new runtime', async (t) => {
  const f = await fixture(t, { ignoreEof: true, killDelayMs: 35 });
  await f.provider.probe();
  const oldChild = f.child;
  let exited = false;
  oldChild.once('exit', () => { exited = true; });
  const closing = f.provider.close();
  await new Promise((r) => setImmediate(r));
  assert.equal(exited, false);
  const reopening = f.provider.probe();
  assert.equal(f.launches.length, 1);
  await closing;
  assert.equal(exited, true);
  assert.equal(oldChild.exitCode, 0);
  assert.equal((await reopening).ok, true);
  assert.equal(f.launches.length, 2);
});

test('casual DSH uses a natural chat prompt and its own session while retaining the native read-only policy', async (t) => {
  const f = await fixture(t);
  const result = await f.provider.run({ mode: 'casual', prompt: '今天心情不错' });
  assert.match(result.sessionId, /^qq-casual-/);
  const prompt = f.requests.find((frame) => frame.method === 'session/prompt').params.contentBlocks[0].text;
  assert.match(prompt, /独立的DSH.+已确认角色核心/);
  assert.match(prompt, /今天心情不错/);
  assert.doesNotMatch(prompt, /工作目录|代码审阅|只读方案与审阅助手/);
  assert.equal(f.launches[0].options.env.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(f.requests.filter((frame) => frame.method === 'session/prompt').length, 1);
  assert.equal(f.requests.find((frame) => frame.method === 'initialize').params.provider, 'deepseek-account');
  await f.provider.run({ mode: 'casual', sessionId: result.sessionId, prompt: '接着聊' });
  assert.equal(f.requests.filter((frame) => frame.method === 'session/prompt').length, 2);
  assert.equal(f.requests.some((frame) => frame.method === 'session/resume'), false);
});

test('DSH casual and work sessions cannot be exchanged in memory or after restart', async (t) => {
  const f = await fixture(t);
  const work = await f.provider.run({ prompt: 'review' });
  assert.match(work.sessionId, /^qq-work-/);
  await assert.rejects(f.provider.run({ mode: 'casual', sessionId: work.sessionId, prompt: 'wrong mode' }), /会话不能混用/);
  const casual = await f.provider.run({ mode: 'casual', prompt: 'chat' });
  await assert.rejects(f.provider.run({ mode: 'work', sessionId: casual.sessionId, prompt: 'wrong mode' }), /会话不能混用/);
  await assert.rejects(f.provider.run({ mode: 'casual', sessionId: 'qq-work-persisted', prompt: 'wrong mode' }), /已保存会话不属于当前模式/);
  await assert.rejects(f.provider.run({ mode: 'work', sessionId: 'qq-casual-persisted', prompt: 'wrong mode' }), /已保存会话不属于当前模式/);
  assert.equal(f.requests.filter((frame) => frame.method === 'session/prompt').length, 2);
  await f.provider.run({ mode: 'casual', sessionId: 'qq-casual-persisted', prompt: 'resume chat' });
  assert.equal(f.requests.filter((frame) => frame.method === 'session/resume').length, 1);
  await assert.rejects(f.provider.run({ mode: 'invalid', prompt: 'hi' }), /模式必须/);
});

test('native casual surface removes coding instructions and tool schemas without mutating work assembly', async () => {
  let listener;
  installCasualSurface({ on(event, handler, options) {
    assert.equal(event, 'system-prompt/assemble');
    assert.equal(options.prepend, true);
    listener = handler;
  } });
  const original = {
    sections: [{ name: 'coding-persona', text: 'You are a software engineer.' }],
    contexts: [{ name: 'working-directory:current', text: 'C:/project' }],
    tools: [{ name: 'pwsh', parameters: { type: 'object' } }],
    variables: { provider: 'deepseek-account', model: 'deepseek-flash' },
  };
  const context = id => ({ agent: { session: { id } } });
  const casual = await listener(original, context('qq-casual-example'), async () => original);
  assert.deepEqual(casual.tools, []);
  assert.deepEqual(casual.contexts, []);
  assert.equal(casual.sections.length, 1);
  assert.equal(casual.sections[0].text, CASUAL_SYSTEM_PROMPT);
  assert.match(casual.sections[0].text, /独立伙伴 DSH/);
  assert.doesNotMatch(casual.sections[0].text, /software engineer/);
  assert.equal(casual.variables, original.variables);
  assert.equal(original.tools.length, 1);
  for (const id of ['qq-work-example', 'legacy-session', 'qq-casualty-example']) {
    assert.equal(await listener(original, context(id), async () => original), original);
  }
  assert.equal(await listener(original, {}, async () => original), original);
});

test('casual surface wraps downstream transforms instead of discarding provider model selection', async () => {
  let listener;
  installCasualSurface({ on(_event, handler) { listener = handler; } });
  const result = await listener({}, { agent: { session: { id: 'qq-casual-wrap' } } }, async () => ({
    sections: [], contexts: [], tools: [{ name: 'read' }], variables: { provider: 'deepseek-account', selectedModel: 'flash' },
    downstreamMarker: true,
  }));
  assert.equal(result.downstreamMarker, true);
  assert.equal(result.variables.provider, 'deepseek-account');
  assert.equal(result.variables.selectedModel, 'flash');
  assert.deepEqual(result.tools, []);
});

test('DSH telemetry exposes a configured route and safe public events without tool arguments or reasoning', async t => {
  const events = [];
  const f = await fixture(t, { beforeFinish({ id, event }) {
    event(id, 3, 'tool/call', { callId: 'read-1', name: 'read', arguments: JSON.stringify({ file_path: 'src/app.mjs', token: 'PRIVATE_TOOL_TOKEN', command: 'PRIVATE_SHELL_COMMAND' }) });
    event(id, 4, 'tool/result', { message: { source: { callId: 'read-1' }, isError: false, content: [{ type: 'text', text: 'PRIVATE_TOOL_OUTPUT' }] } });
    event(id, 5, 'tool/call', { callId: 'read-auth', name: 'read', arguments: { file_path: 'C:\\Users\\test\\.codex\\auth.json' } });
    event(id, 6, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: '公开消息 Bearer PRIVATE_BEARER' }] } });
  } });
  let sessionBeforeInference = false;
  const result = await f.provider.run({ prompt: '审阅', onEvent: event => {
    if (event.type === 'session') sessionBeforeInference = !f.requests.some(request => request.method === 'session/prompt');
    events.push(event);
  } });
  assert.equal(sessionBeforeInference, true);
  assert.equal(result.model, 'deepseek-flash');
  assert.equal(result.modelSource, 'configured');
  assert.equal(result.configuredModel, 'deepseek-flash');
  assert.equal(events[0].sessionId, result.sessionId);
  assert.equal(events.every(event => event.modelSource === 'configured'), true);
  assert.equal(events.filter(event => event.type === 'message' && event.text === '只读审阅完成').length, 1);
  assert.deepEqual(events.filter(event => event.id === 'read-1').map(event => [event.command, event.path, event.status]), [
    ['read', 'src/app.mjs', 'inProgress'], ['read', 'src/app.mjs', 'completed'],
  ]);
  assert.equal(events.find(event => event.id === 'read-auth').path, undefined);
  assert.equal(events.filter(event => event.type === 'usage').at(-1).usage.inputTokens, 10);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|private reasoning|child result|not this task|arguments|auth\.json/);
  assert.equal(f.requests.filter(request => request.method === 'session/prompt').length, 1);
});

test('DSH observers are best effort and never cause a successful task to be replayed', async t => {
  const f = await fixture(t);
  const result = await f.provider.run({ prompt: 'test', onEvent: () => Promise.reject(new Error('observer failed')) });
  assert.equal(result.text, '只读审阅完成');
  await f.provider.run({ sessionId: result.sessionId, prompt: 'continue', onEvent() { throw new Error('observer failed'); } });
  assert.equal(f.requests.filter(request => request.method === 'session/prompt').length, 2);
});

test('DSH prompts leave how the user is addressed open while keeping permission roles explicit', async t => {
  const f = await fixture(t);
  await f.provider.run({ mode: 'casual', prompt: 'hello' });
  await f.provider.run({ prompt: 'review' });
  await f.provider.run({ access: 'execute', prompt: 'edit' });
  const prompts = f.requests.filter((frame) => frame.method === 'session/prompt')
    .map((frame) => frame.params.contentBlocks[0].text);
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) {
    assert.match(prompt, /称呼对方由你随当下的语境自然决定/);
    assert.match(prompt, /可使用任何称呼或不用称呼/);
    assert.doesNotMatch(prompt, /主人/);
    assert.doesNotMatch(prompt, /只能称呼|必须称呼|不得称呼/);
  }
  assert.match(prompts[2], /等待终端所有者本次审批/);
  assert.match(prompts[2], /本机已核验的终端所有者确认/);
  assert.doesNotMatch(CASUAL_SYSTEM_PROMPT, /主人/);
  assert.match(CASUAL_SYSTEM_PROMPT, /终端所有者确认具体计划/);
});
