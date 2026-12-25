import test from 'node:test';
import assert from 'node:assert/strict';
import { Coordinator } from '../src/coordinator.mjs';
import { AccountIssueError } from '../src/account-issue.mjs';

test('official entry invalidates a failed native session and cannot resume it after manual quota recovery', async () => {
  let fail = true;
  const f = fixture({ providerRun: async () => {
    if (fail) throw new AccountIssueError({ role: 'codex', kind: 'quota-exhausted' });
    return { sessionId: 'fresh-session', text: 'new result' };
  } });
  f.store.state.sessions.codex = 'old-interrupted-session';
  await f.coordinator.handle(f.message('first request')); await f.coordinator.idle();
  assert.equal(f.store.state.sessions.codex, undefined); assert.equal(f.store.state.tasks[0].status, 'interrupted');
  const issue = f.coordinator.accountAvailability.get('codex');
  f.coordinator.accountAvailability.clear('codex', issue.id, { verifiedQuota: true }); fail = false;
  assert.equal(f.calls.length, 1);
  await f.coordinator.handle(f.message('new request')); await f.coordinator.idle();
  assert.equal(f.calls[1].sessionId, undefined); assert.equal(f.store.state.tasks[0].status, 'interrupted');
});

function fixture({ bound = true, providerRun, send, ...options } = {}) {
  const calls = [];
  const deliveries = [];
  const store = { state: { version: 1, bindings: bound ? {
    codex: { groupId: 'group-c', userId: 'owner-c' },
    dsh: { groupId: 'group-d', userId: 'owner-d' },
  } : {}, sessions: {}, tasks: [], seen: [] }, save() {} };
  const providers = Object.fromEntries(['codex', 'dsh'].map(role => [role, {
    async run(input) {
      calls.push({ role, ...input });
      return providerRun ? providerRun(role, input) : { sessionId: `session-${role}`, text: `${role}-result-${calls.length}` };
    },
  }]));
  const coordinator = new Coordinator({ store, providers, pairingCodes: { codex: 'code-c', dsh: 'code-d' },
    send: async (role, payload) => { deliveries.push({ role, ...payload }); if (send) await send(role, payload); }, ...options });
  let sequence = 0;
  const message = (text, role = 'codex', overrides = {}) => ({ botRole: role, text, id: `message-${++sequence}`, groupId: role === 'codex' ? 'group-c' : 'group-d', userId: role === 'codex' ? 'owner-c' : 'owner-d', ...overrides });
  return { coordinator, store, calls, deliveries, message };
}

test('pairing requires the local code and stores each bot own user and group IDs', async () => {
  const f = fixture({ bound: false });
  await f.coordinator.handle(f.message('hello'));
  await f.coordinator.handle(f.message('/绑定 wrong'));
  assert.deepEqual(f.store.state.bindings, {});
  await f.coordinator.handle(f.message('/绑定 code-c'));
  await f.coordinator.handle(f.message('/绑定 code-d', 'dsh'));
  assert.deepEqual(f.store.state.bindings.codex, { groupId: 'group-c', userId: 'owner-c' });
  assert.deepEqual(f.store.state.bindings.dsh, { groupId: 'group-d', userId: 'owner-d' });
  assert.equal(f.calls.length, 0);
});

test('untrusted users, other groups and duplicate events cannot start model work', async () => {
  const f = fixture();
  await f.coordinator.handle(f.message('fix this', 'codex', { userId: 'stranger' }));
  await f.coordinator.handle(f.message('fix this', 'codex', { groupId: 'other-group' }));
  assert.equal(f.calls.length, 0);
  const message = f.message('explain this');
  await f.coordinator.handle(message);
  await f.coordinator.idle();
  await f.coordinator.handle(message);
  await f.coordinator.idle();
  assert.equal(f.calls.length, 1);
});

test('a direct mention uses only the selected provider and resumes its own session', async () => {
  const f = fixture();
  await f.coordinator.handle(f.message('question one', 'dsh'));
  await f.coordinator.idle();
  await f.coordinator.handle(f.message('question two', 'dsh'));
  await f.coordinator.idle();
  assert.deepEqual(f.calls.map(call => call.role), ['dsh', 'dsh']);
  assert.equal(f.calls[1].sessionId, 'session-dsh');
  assert.equal(f.store.state.tasks.at(-1).status, 'completed');
});

test('cooperation is exactly three ordered phases and forwards only the previous handoff', async () => {
  const f = fixture();
  await f.coordinator.handle(f.message('/协作 implement a small calculator'));
  await f.coordinator.idle();
  assert.deepEqual(f.calls.map(call => call.role), ['dsh', 'codex', 'dsh']);
  assert.match(f.calls[1].prompt, /dsh-result-1/);
  assert.match(f.calls[2].prompt, /codex-result-2/);
  assert.doesNotMatch(f.calls[2].prompt, /dsh-result-1/);
  assert.equal(f.calls[2].sessionId, 'session-dsh');
  assert.equal(f.store.state.tasks[0].outputs.length, 3);
});

test('a failed message delivery preserves the result and never re-executes a provider', async () => {
  const f = fixture({ send: async () => { throw new Error('QQ unavailable'); } });
  await f.coordinator.handle(f.message('do task'));
  await f.coordinator.idle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.state.tasks[0].outputs[0].text, 'codex-result-1');
  assert.equal(f.store.state.tasks[0].status, 'completed');
  await f.coordinator.handle(f.message('/结果'));
  assert.equal(f.calls.length, 1);
});

test('status, usage, help and new task commands never call models', async () => {
  const f = fixture();
  f.store.state.sessions = { codex: 'old' };
  for (const command of ['/状态', '/用量', '/结果', '/帮助', '/新任务']) await f.coordinator.handle(f.message(command));
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.store.state.sessions, {});
});

test('an approval can be answered only by the bound owner and expires on task stop', async () => {
  let accepted;
  const f = fixture({ providerRun: async (role, input) => {
    accepted = await input.onApproval({ id: 'native-1', summary: 'Run a project command?' });
    return { sessionId: 'c', text: `accepted=${accepted}` };
  } });
  await f.coordinator.handle(f.message('task'));
  await new Promise(resolve => setImmediate(resolve));
  const code = [...f.coordinator.pending.keys()][0];
  assert.ok(code);
  await f.coordinator.handle(f.message(`/批准 ${code}`, 'dsh', { userId: 'stranger' }));
  assert.equal(f.coordinator.pending.size, 1);
  await f.coordinator.handle(f.message(`/批准 ${code}`, 'dsh'));
  await f.coordinator.idle();
  assert.equal(accepted, true);
  assert.equal(f.coordinator.pending.size, 0);
  await f.coordinator.handle(f.message('second task'));
  await new Promise(resolve => setImmediate(resolve));
  await f.coordinator.handle(f.message('/停止'));
  await f.coordinator.idle();
  assert.equal(f.coordinator.pending.size, 0);
  assert.equal(f.store.state.tasks.at(-1).status, 'interrupted');
});

test('failed model work never advances the cooperation pipeline or retries', async () => {
  const f = fixture({ providerRun: async () => { throw new Error('ACCOUNT_QUOTA'); } });
  await f.coordinator.handle(f.message('/协作 task'));
  await f.coordinator.idle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.state.tasks.at(-1).status, 'failed');
  assert.match(f.store.state.tasks.at(-1).error, /ACCOUNT_QUOTA/);
});

test('desktop and QQ consume the same live approval once even if the QQ prompt cannot be delivered', async () => {
  let accepted;
  let changed = 0;
  const f = fixture({ localApprovalAvailable: true, onChange: () => changed++, send: async () => { throw new Error('offline'); },
    providerRun: async (_role, input) => {
      accepted = await input.onApproval({ id: 'native-1', kind: 'command', summary: 'Run node --test', command: 'node --test', cwd: 'D:/project', paths: ['src/main.mjs'] });
      return { sessionId: 's', text: 'finished' };
    },
  });
  await f.coordinator.handle(f.message('task'));
  await new Promise(resolve => setImmediate(resolve));
  const card = f.coordinator.getPendingRequests()[0];
  assert.equal(card.requestId, 'native-1');
  assert.equal(card.command, 'node --test');
  assert.deepEqual(card.paths, ['src/main.mjs']);
  assert.equal(Object.values(card).some(value => typeof value === 'function'), false);
  assert.equal(JSON.stringify(f.store.state).includes(card.code), false);
  f.coordinator.resolveApproval({ code: card.code, decision: 'accept' });
  assert.throws(() => f.coordinator.resolveApproval({ code: card.code, decision: 'accept' }), /失效/);
  await f.coordinator.handle(f.message(`/批准 ${card.code}`, 'dsh'));
  await f.coordinator.idle();
  assert.equal(accepted, true);
  assert.equal(f.calls.length, 1);
  assert.ok(changed >= 2);
  assert.deepEqual(f.coordinator.getPendingRequests(), []);
});

test('expired or native-cleared requests cannot be approved and questions cannot be approved as commands', async () => {
  let clock = 1000;
  let reply;
  const f = fixture({ now: () => clock, replyTimeoutMs: 60_000,
    providerRun: async (_role, input) => { reply = await input.onApproval({ id: 'native-2', summary: 'approve?' }); return { sessionId: 's', text: String(reply) }; },
  });
  await f.coordinator.handle(f.message('task'));
  await new Promise(resolve => setImmediate(resolve));
  const expired = f.coordinator.getPendingRequests()[0];
  clock += 60_001;
  assert.throws(() => f.coordinator.resolveApproval({ code: expired.code, decision: 'accept' }), /过期/);
  await f.coordinator.idle();
  assert.equal(reply, false);
  await f.coordinator.handle(f.message('task two'));
  await new Promise(resolve => setImmediate(resolve));
  const native = f.coordinator.getPendingRequests()[0];
  f.calls.at(-1).onInteractionResolved({ requestId: 'native-2' });
  assert.deepEqual(f.coordinator.getPendingRequests(), []);
  assert.throws(() => f.coordinator.resolveApproval({ code: native.code, decision: 'accept' }), /失效/);
  await f.coordinator.idle();
  assert.equal(reply, false);

  const question = fixture({ providerRun: async (_role, input) => { await input.onQuestion({ id: 'native-q:1', summary: 'Which?' }); return { sessionId: 's', text: 'done' }; } });
  await question.coordinator.handle(question.message('task'));
  await new Promise(resolve => setImmediate(resolve));
  const card = question.coordinator.getPendingRequests()[0];
  assert.throws(() => question.coordinator.resolveApproval({ code: card.code, decision: 'accept' }), /用户问答/);
  assert.equal(question.coordinator.cancelPendingRequest('native-q'), 1);
  await question.coordinator.idle();
  assert.deepEqual(question.coordinator.getPendingRequests(), []);
});

test('incomplete approval details never create a QQ or desktop approval code', async () => {
  for (const request of [
    { kind: 'command', command: 'x'.repeat(1501), summary: 'long operation' },
    { kind: 'command', command: 'npm test --token PRIVATE_VALUE', summary: 'verify' },
    { kind: 'command', summary: 'missing command' },
    { kind: 'file', paths: ['.env'], summary: 'write credential file' },
    { kind: 'command', command: 'npm test', summary: 'explicit incomplete', reviewComplete: false },
  ]) {
    let accepted;
    const f = fixture({ localApprovalAvailable: true, providerRun: async (_role, input) => {
      accepted = await input.onApproval(request); return { sessionId: 's', text: 'done' };
    } });
    await f.coordinator.handle(f.message('task'));
    await f.coordinator.idle();
    assert.equal(accepted, false);
    assert.deepEqual(f.coordinator.getPendingRequests(), []);
    assert.ok(f.deliveries.some(row => row.text.includes('审批信息不完整')));
    assert.ok(!f.deliveries.some(row => row.text.includes('PRIVATE_VALUE')));
  }
});

test('an approval changed into incomplete data cannot be accepted later', async () => {
  let accepted;
  const f = fixture({ localApprovalAvailable: true, providerRun: async (_role, input) => {
    accepted = await input.onApproval({ kind: 'command', command: 'npm test', summary: 'verify project' });
    return { sessionId: 's', text: 'done' };
  } });
  await f.coordinator.handle(f.message('task'));
  await new Promise(resolve => setImmediate(resolve));
  const [request] = f.coordinator.pending.values();
  request.command = 'x'.repeat(1501);
  assert.throws(() => f.coordinator.resolveApproval({ code: request.code, decision: 'accept' }), /审批信息不完整/);
  await f.coordinator.idle();
  assert.equal(accepted, false);
  assert.deepEqual(f.coordinator.getPendingRequests(), []);
});
