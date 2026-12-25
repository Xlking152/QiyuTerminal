import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { apply, approvalPreview } from '../src/providers/dsh-approval-plugin.mjs';

function setup(t, options = {}) {
  const input = new PassThrough();
  const messages = [], listeners = new Map(), policies = new Map();
  let dispose;
  const ctx = {
    on: (event, callback) => listeners.set(event, callback),
    effect: callback => { dispose = callback(); },
    sessions: new Map(),
    permissionPresets: { set: (session, preset) => policies.set(session.id, { sandbox: preset, approval: preset === 'workspace-write' ? 'ask' : 'never' }) },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: policies.get(session.id)?.sandbox, workspaceRoot: 'D:/project' }) },
    approval: { effectivePolicy: session => policies.get(session.id)?.approval },
  };
  apply(ctx, { input, write: line => messages.push(JSON.parse(line)), ...options });
  t.after(() => { dispose(); input.destroy(); });
  const session = { id: 'qq-execute-example1', seq: 2, header: { cwd: 'D:/project' }, eventAt: seq => seq === 1 ? {
    type: 'tool/call', data: { callId: 'call-1', arguments: { command: options.command ?? 'node --test', file_path: 'src/main.mjs', content: 'private-content' } },
  } : null };
  ctx.sessions.set(session.id,session);
  listeners.get('session/created')(session);
  assert.deepEqual(policies.get(session.id),{sandbox:'read-only',approval:'never'});
  input.write(JSON.stringify({method:'aichatroom.setSessionAccess',params:{requestId:'fixture-1',sessionId:session.id,access:'execute'}})+'\n');
  assert.deepEqual(policies.get(session.id),{sandbox:'workspace-write',approval:'ask'});
  const request = override => listeners.get('approval/request')({ agent: { session }, toolName: 'pwsh', callId: 'call-1', reason: 'escalate sandbox to danger-full-access: run verification', ...override });
  const answer = params => input.write(JSON.stringify({ method: 'aichatroom.approvalAnswer', params }) + '\n');
  return { request, session, messages, listeners, answer, policies };
}

test('native approval seam allows once only for matching request and session, with safe public fields', async t => {
  const f = setup(t);
  const pending = f.request();
  const card = f.messages.find(message => message.method === 'aichatroom.approval').params;
  assert.equal(card.sessionId, f.session.id);
  assert.equal(JSON.stringify(card).includes('secret-value'), false);
  assert.equal(JSON.stringify(card).includes('private-content'), false);
  assert.equal(card.reviewComplete, true);
  assert.match(card.summary, /danger-full-access/);
  f.answer({ requestId: card.requestId, sessionId: 'other-session', decision: 'accept' });
  f.answer({ requestId: 'old-id', sessionId: f.session.id, decision: 'accept' });
  f.answer({ requestId: card.requestId, sessionId: f.session.id, decision: 'acceptForSession' });
  assert.equal(f.messages.filter(message => message.method === 'aichatroom.approvalResolved').length, 0);
  f.answer({ requestId: card.requestId, sessionId: f.session.id, decision: 'accept' });
  assert.equal(await pending, 'allowed-once');
  f.answer({ requestId: card.requestId, sessionId: f.session.id, decision: 'accept' });
  assert.equal(f.messages.filter(message => message.method === 'aichatroom.approvalResolved').length, 1);
});

test('read-only sessions, unrecognized tools, aborts and unanswered approvals never grant execution', async t => {
  const f = setup(t, { requestTimeoutMs: 10 });
  assert.equal(await f.request({ toolName: 'unknown-plugin-install' }), 'rejected');
  const controller = new AbortController();
  const stopped = f.request({ signal: controller.signal });
  controller.abort();
  assert.equal(await stopped, 'cancelled');
  assert.equal(await f.request(), 'unavailable');
  for (const id of ['qq-work-discuss', 'qq-casual-chat', 'descendant-session']) {
    const session = { ...f.session, id };
    f.listeners.get('session/created')(session);
    assert.deepEqual(f.policies.get(id), { sandbox: 'read-only', approval: 'never' });
    assert.equal(await f.request({ agent: { session } }), 'rejected');
  }
  assert.equal(f.messages.some(message => message.method === 'aichatroom.capabilities'), true);
});

test('file previews hide private paths and preserve the native requested scope', () => {
  const session = { seq: 1, header: { cwd: 'D:/project' }, eventAt: () => ({ type: 'tool/call', data: { callId: 'c', arguments: { file_path: '.env', content: 'do-not-publish' } } }) };
  const preview = approvalPreview({ agent: { session }, callId: 'c', toolName: 'write', reason: 'need write' });
  assert.equal(preview.kind, 'file');
  assert.deepEqual(preview.paths, []);
  assert.equal(JSON.stringify(preview).includes('do-not-publish'), false);
  assert.equal(preview.reviewComplete, false);
});

test('native approval seam rejects nonreviewable commands without publishing a card', async t => {
  for (const command of ['x'.repeat(1600), 'npm test --token SYNTHETIC_SECRET']) {
    const f = setup(t, { command });
    assert.equal(await f.request(), 'rejected');
    assert.equal(f.messages.some(message => message.method === 'aichatroom.approval'), false);
    assert.equal(JSON.stringify(f.messages).includes('SYNTHETIC_SECRET'), false);
  }
});
