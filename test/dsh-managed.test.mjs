import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Host } from '../src/extension-host.mjs';
import { createAgents } from '../src/desktop/agent-catalog.mjs';
import { DshProvider } from '../src/providers/dsh.mjs';
import { nativeLounge } from '../src/native-lounge.mjs';

class FakeDshRuntime extends EventEmitter {
  constructor(caps = {}) {
    super();
    this.caps = { approvalBridge: 1, sessionPolicy: 1, sessionAccessControl: 1,
      sessionPersistence: 1, sessionCompaction: 1, sessionRetention: 0, ...caps };
    this.sessions = new Map();
    this.creations = [];
    this.requests = [];
    this.children = [];
    this.holdPrompt = false;
    this.holdWait = false;
    this.holdPromptWhen = null;
    this.holdInitialize = false;
    this.holdResume = false;
    this.holdExit = false;
    this.dropPromptReply = false;
    this.droppedPrompt = null;
    this.failCreateOnce = false;
    this.failAccessOnce = false;
    this.resumeFailures = new Map();
    this.outcome = 'completed';
    this.promptObserver = null;
    this.messageId = 0;
  }

  spawn(command, args, options) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    const state = { child, cwd: null, dead: false, send: null };
    this.children.push(state);
    const send = frame => {
      if (state.dead) return;
      child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
    };
    state.send = send;
    const notify = (method, params) => send({ method, params });
    const reply = (id, result) => send({ id, result });
    const fail = (id, message) => send({ id, error: { code: -32603, message } });

    child.kill = () => {
      if (state.dead) return false;
      state.dead = true;
      child.exitCode = 0;
      child.emit('exit', 0, null);
      return true;
    };
    child.stdin.once('finish', () => {
      if (this.holdExit) this.emit('closing', { child });
      else child.kill();
    });

    let buffer = '';
    child.stdin.on('data', chunk => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        this.requests.push(frame);
        this._handle(state, frame, { send, notify, reply, fail });
      }
    });
    return child;
  }

  _policy(session) {
    return { sessionId: session.id, workspaceRoot: session.cwd, approval: session.access === 'execute' ? 'ask' : 'never',
      sandbox: session.access === 'execute' ? 'workspace-write' : 'read-only' };
  }

  _completeTurn(state, session, turn) {
    if (state.dead || turn.finished) return;
    turn.finished = true;
    if (this.outcome === 'error') {
      state.send({ method: 'session.event', params: { sessionId: session.id,
        event: { seq: ++session.seq, type: 'turn/end', data: { reason: { kind: 'error' } } } } });
    } else {
      state.send({ method: 'session.event', params: { sessionId: session.id,
        event: { seq: ++session.seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'managed ok' }] } } } } });
      state.send({ method: 'session.event', params: { sessionId: session.id,
        event: { seq: ++session.seq, type: 'turn/end', data: { reason: { kind: 'completed' } } } } });
    }
    this.emit('turnEnded', { sessionId: session.id, turn });
    if (!this.holdWait) for (const finish of turn.waiters.splice(0)) finish();
  }

  releasePrompt(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session?.turn) this._completeTurn(session.turn.state, session, session.turn);
  }

  completeLatePrompt() {
    const dropped = this.droppedPrompt;
    if (!dropped) return;
    this.droppedPrompt = null;
    dropped.state.send({ id: dropped.id, result: { messageId: 'late-prompt-response' } });
    this._completeTurn(dropped.state, dropped.session, dropped.turn);
  }

  _handle(state, frame, { send, notify, reply, fail }) {
    if (!Object.hasOwn(frame, 'id')) {
      if (frame.method === 'aichatroom.compactSession') {
        const sessionId = frame.params?.sessionId;
        const compacted = this.sessions.has(sessionId);
        notify('aichatroom.compactResult', { requestId: frame.params?.requestId, sessionId,
          ...(compacted ? { ok: true, compacted: true, summarySeq: 1 } : { ok: false, error: 'missing session' }) });
        this.emit('compacted', { sessionId });
        return;
      }
      if (frame.method === 'aichatroom.setSessionAccess') {
        const session = this.sessions.get(frame.params.sessionId);
        if (!session) {
          notify('aichatroom.sessionAccessResult', { requestId: frame.params.requestId, ok: false, error: 'missing session' });
          return;
        }
        if (this.failAccessOnce) {
          this.failAccessOnce = false;
          notify('aichatroom.sessionAccessResult', { requestId: frame.params.requestId, sessionId: session.id,
            ok: false, error: 'permission transition unavailable' });
          return;
        }
        session.access = frame.params.access === 'execute' ? 'execute' : 'read-only';
        const policy = this._policy(session);
        notify('aichatroom.sessionPolicy', policy);
        notify('aichatroom.sessionAccessResult', { ...policy, requestId: frame.params.requestId, ok: true });
      }
      return;
    }
    if (frame.method === 'initialize') {
      state.cwd = frame.params.cwd;
      notify('aichatroom.auth', { status: 'credential-stored' });
      notify('aichatroom.capabilities', this.caps);
      this.emit('initialize', { child: state.child, params: frame.params });
      if (this.holdInitialize) return;
      reply(frame.id, { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: 'fixture' } });
      return;
    }
    if (frame.method === 'session/resume') {
      const session = this.sessions.get(frame.params.sessionId);
      this.emit('resume', { sessionId: frame.params.sessionId, child: state.child });
      if (!session) fail(frame.id, 'missing session');
      else if (this.resumeFailures.has(frame.params.sessionId)) fail(frame.id, this.resumeFailures.get(frame.params.sessionId));
      else if (this.holdResume) { this.holdResume = false; }
      else reply(frame.id, {});
      return;
    }
    if (frame.method === 'session/working-directory/get') {
      let session = this.sessions.get(frame.params.sessionId);
      if (!session && this.failCreateOnce) {
        this.failCreateOnce = false;
        fail(frame.id, 'session create unavailable');
        return;
      }
      if (!session) {
        session = { id: frame.params.sessionId, cwd: state.cwd, access: 'read-only', seq: 0, turn: null };
        this.sessions.set(session.id, session);
        this.creations.push(session.id);
      }
      notify('aichatroom.sessionPolicy', this._policy(session));
      reply(frame.id, { cwd: session.cwd });
      return;
    }
    if (frame.method === 'session/prompt') {
      const session = this.sessions.get(frame.params.sessionId);
      if (!session) { fail(frame.id, 'missing session'); return; }
      if (this.dropPromptReply) {
        const turn = { finished: false, waiters: [], state };
        session.turn = turn;
        this.droppedPrompt = { id: frame.id, state, session, turn };
        return;
      }
      this.messageId++;
      reply(frame.id, { messageId: `message-${this.messageId}` });
      const turn = { finished: false, waiters: [], state };
      session.turn = turn;
      const text = (frame.params.contentBlocks || []).filter(block => block.type === 'text')
        .map(block => block.text || '').join('\n');
      this.emit('prompt', { sessionId: session.id, child: state.child, turn, text });
      this.promptObserver?.(frame.params);
      if (this.holdPrompt || this.holdPromptWhen?.({ sessionId: session.id, text, frame })) return;
      setImmediate(() => this._completeTurn(state, session, turn));
      return;
    }
    if (frame.method === 'session/wait') {
      const session = this.sessions.get(frame.params.sessionId);
      const turn = session?.turn;
      if (!turn) { reply(frame.id, {}); return; }
      if (turn.finished && !this.holdWait) reply(frame.id, {});
      else turn.waiters.push(() => reply(frame.id, {}));
    }
  }

  killAll() {
    for (const state of this.children) if (!state.dead) state.child.kill();
  }
}

async function environment(runtime = new FakeDshRuntime()) {
  const root = await mkdtemp(join(tmpdir(), 'qq-ai-dsh-managed-'));
  const workspace = join(root, 'workspace');
  const accountHome = join(root, 'account');
  await mkdir(workspace, { recursive: true });
  await mkdir(accountHome, { recursive: true });
  await writeFile(join(accountHome, '.credentials.yaml'), '# fake account pointer only\n');
  const fakeDsh = join(root, 'fake-dsh.mjs');
  await writeFile(fakeDsh, '// Inert runtime fixture; spawn is mocked.\n');
  const config = {
    workspace,
    dsh: {
      bin: fakeDsh,
      accountHome,
      spawnProcess: runtime.spawn.bind(runtime),
      requestTimeoutMs: 1500,
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      dshHome: join(root, '.local', 'dsh'),
      runtimeCacheRoot: join(root, '.local', 'dsh-next-runtime'),
    },
  };
  return { root, workspace, accountHome, fakeDsh, runtime, config };
}

function openAgents(env, database = ':memory:') {
  const host = new Host(database);
  return { host, agents: createAgents(host, backendFor(env), env.root) };
}

function backendFor(env) {
  return { config: () => env.config, requireIdle() {}, probes: new Set() };
}

async function checkout(t, runtime = new FakeDshRuntime()) {
  const env = await environment(runtime);
  const { host, agents } = openAgents(env);
  const { root, workspace, accountHome, fakeDsh } = env;
  t.after(async () => {
    agents.close();
    runtime.killAll();
    host.db.close();
    await rm(root, { recursive: true, force: true });
  });
  const provider = (binding = 'direct', requestTimeoutMs = 1500) => new DshProvider({
    cwd: workspace, storageRoot: root, accountHome,
    dshHome: join(root, '.local', 'dsh', 'agents', 'direct', binding),
    sessionStoreRoot: join(root, '.local', 'dsh', 'agents', 'direct', binding, 'native-sessions'),
    runtimeCacheRoot: join(root, '.local', 'dsh-next-runtime'),
    bin: fakeDsh, spawnProcess: runtime.spawn.bind(runtime), requestTimeoutMs,
  });
  return { ...env, host, agents, provider };
}

async function addManaged(agents, name) {
  const created = await agents.manage({ operation: 'create', adapterId: 'builtin.dsh', name });
  return agents.manage({ ...created, operation: 'enable' });
}

function addRoom(host, id, members) {
  host.db.exec('CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,title TEXT,members TEXT,created INTEGER)');
  host.db.prepare('INSERT OR REPLACE INTO rooms(id,members) VALUES(?,?)').run(id, JSON.stringify(members));
}

function bindingFor(provider, overrides = {}) {
  return { role: 'dsh', kind: 'casual', workspace: provider.cwd,
    assertCurrent() {}, onNativeSession() {}, ...overrides };
}

const chatJob = (agents, id, roomId, source, text = 'hello', signal) => agents.invoke(id, {
  operation: 'chat', roomId, source, capability: 'text', payload: { text }, ...(signal ? { signal } : {}),
});

function waitForPrompt(runtime, marker = '') {
  return new Promise(resolve => {
    const listener = prompt => {
      if (!marker || prompt.text.includes(marker)) {
        runtime.off('prompt', listener);
        resolve(prompt);
      }
    };
    runtime.on('prompt', listener);
  });
}

const promptBodies = runtime => runtime.requests.filter(frame => frame.method === 'session/prompt')
  .map(frame => (frame.params.contentBlocks || []).filter(block => block.type === 'text')
    .map(block => block.text || '').join('\n'));

test('managed DSH profiles isolate runtime paths and expose only verified capabilities', async t => {
  const f = await checkout(t);
  const first = await addManaged(f.agents, 'first');
  const second = await addManaged(f.agents, 'second');
  const proof = await f.agents.invoke(first.id);
  assert.deepEqual(proof.capabilities, ['probe', 'text', 'read', 'execute']);
  await f.agents.invoke(second.id);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);

  const firstDir = join(f.root, '.local', 'dsh', 'agents', first.id, first.selected);
  const secondDir = join(f.root, '.local', 'dsh', 'agents', second.id, second.selected);
  assert.notEqual(firstDir, secondDir);
  const patch = await readFile(join(firstDir, 'profiles', 'sdk', 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /root: /);
  assert.ok(patch.includes(JSON.stringify(join(firstDir, 'native-sessions'))));
  assert.ok(patch.includes(JSON.stringify(join(f.accountHome, '.credentials.yaml'))));
  assert.doesNotMatch(patch, /terminal-memory@aichatroom-local|aichatroom-dsh-memory/);
  await assert.rejects(readFile(join(firstDir, '.credentials.yaml')), error => error.code === 'ENOENT');
  assert.equal((await stat(join(firstDir, 'native-sessions'))).isDirectory(), true);
  assert.equal((await stat(join(secondDir, 'native-sessions'))).isDirectory(), true);

  delete f.runtime.caps.approvalBridge;
  const noApproval = await f.agents.invoke(first.id);
  assert.deepEqual(noApproval.capabilities, ['probe', 'text', 'read']);
  delete f.runtime.caps.sessionAccessControl;
  const noAccess = await f.agents.invoke(first.id);
  assert.deepEqual(noAccess.capabilities, ['probe']);
  await assert.rejects(f.agents.invoke(first.id, { operation: 'chat', roomId: 'room',
    source: 'denied:missing-control', capability: 'text', payload: { text: 'not sent' } }), /未核验的能力|重复来源/);
  f.runtime.caps.sessionAccessControl = 1;
  delete f.runtime.caps.sessionPolicy;
  assert.deepEqual((await f.agents.invoke(first.id)).capabilities, ['probe']);
  f.runtime.caps.sessionPolicy = 1;
  delete f.runtime.caps.sessionPersistence;
  assert.deepEqual((await f.agents.invoke(first.id)).capabilities, ['probe']);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);
});

test('managed chat binds before prompting, resumes the same id and keeps work sessions separate', async t => {
  const f = await checkout(t);
  const profile = await addManaged(f.agents, 'lounge');
  assert.deepEqual((await f.agents.invoke(profile.id)).capabilities, ['probe', 'text', 'read', 'execute']);
  addRoom(f.host, 'room-one', [profile.id]);
  addRoom(f.host, 'room-two', [profile.id]);
  let atPrompt = null;
  f.runtime.promptObserver = ({ sessionId }) => {
    const rows = f.host.db.prepare('SELECT thread FROM native_lounge').all();
    if (rows.some(row => row.thread === sessionId)) atPrompt = sessionId;
  };
  const first = await f.agents.invoke(profile.id, { operation: 'chat', roomId: 'room-one',
    source: 'lounge:one', capability: 'text', payload: { text: 'hello' } });
  assert.equal(first.text, 'managed ok');
  assert.match(first.sessionId, /^qq-casual-/);
  assert.equal(atPrompt, first.sessionId);
  assert.equal(f.runtime.creations.filter(id => id === first.sessionId).length, 1);
  const thread = f.host.db.prepare('SELECT thread FROM native_lounge').get().thread;
  assert.equal(thread, first.sessionId);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);

  const beforeResume = f.runtime.requests.filter(frame => frame.method === 'session/resume').length;
  const second = await f.agents.invoke(profile.id, { operation: 'chat', roomId: 'room-one',
    source: 'lounge:two', capability: 'text', payload: { text: 'again' } });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(f.host.db.prepare('SELECT COUNT(*) AS n FROM native_lounge').get().n, 1);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 2);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/resume').length, beforeResume + 1);
  const promptIds = f.runtime.requests.filter(frame => frame.method === 'session/prompt').map(frame => frame.params.sessionId);
  assert.deepEqual(promptIds, [first.sessionId, first.sessionId]);

  const otherRoom = await f.agents.invoke(profile.id, { operation: 'chat', roomId: 'room-two',
    source: 'lounge:three', capability: 'text', payload: { text: 'other room' } });
  assert.notEqual(otherRoom.sessionId, first.sessionId);
  assert.equal(f.host.db.prepare('SELECT COUNT(*) AS n FROM native_lounge').get().n, 2);

  const work = await f.agents.invoke(profile.id, { operation: 'work', source: 'lounge:work',
    capability: 'read', payload: { directory: f.workspace, text: 'inspect' } });
  assert.match(work.sessionId, /^qq-work-/);
  assert.notEqual(work.sessionId, first.sessionId);
  assert.equal(f.host.db.prepare('SELECT COUNT(*) AS n FROM native_lounge').get().n, 2);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt')
    .filter(frame => frame.params.sessionId === first.sessionId).length, 2);
});

test('profile identity, room scope and binding selection remain isolated while display identity changes', async t => {
  const f = await checkout(t);
  const alpha = await addManaged(f.agents, 'alpha');
  const legacy = f.agents.profile('dsh');
  const rebound = await f.agents.manage({ ...legacy, operation: 'bind',
    adapterId: 'builtin.dsh', model: 'deepseek-flash' });
  const betaBinding = rebound.bindings.at(-1).id;
  const beta = await f.agents.manage({ ...rebound, operation: 'select', bindingId: betaBinding });
  assert.equal(f.agents.channelReady('dsh'), false, 'a new binding cannot acquire the original QQ channel');
  assert.deepEqual((await f.agents.invoke(alpha.id)).capabilities, ['probe', 'text', 'read', 'execute']);
  assert.deepEqual((await f.agents.invoke(beta.id)).capabilities, ['probe', 'text', 'read', 'execute']);

  addRoom(f.host, 'private-alpha', [alpha.id]);
  addRoom(f.host, 'shared-lobby', [alpha.id, beta.id]);
  addRoom(f.host, 'other-alpha', [alpha.id]);
  const alphaPrivate = await chatJob(f.agents, alpha.id, 'private-alpha', 'identity:a:private', 'private');
  const alphaLobby = await chatJob(f.agents, alpha.id, 'shared-lobby', 'identity:a:lobby', 'lobby');
  const alphaOther = await chatJob(f.agents, alpha.id, 'other-alpha', 'identity:a:other', 'other');
  const betaLobby = await chatJob(f.agents, beta.id, 'shared-lobby', 'identity:b:lobby', 'peer');
  const threads = [alphaPrivate.sessionId, alphaLobby.sessionId, alphaOther.sessionId, betaLobby.sessionId];
  assert.equal(new Set(threads).size, 4, 'profiles, rooms and bindings must not share a lobby thread');
  assert.ok(threads.every(id => /^qq-casual-/.test(id)));
  assert.equal(f.host.db.prepare('SELECT COUNT(*) AS n FROM native_lounge').get().n, 4);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 4);

  const alphaDir = join(f.root, '.local', 'dsh', 'agents', alpha.id, alpha.selected);
  const betaDir = join(f.root, '.local', 'dsh', 'agents', beta.id, beta.selected);
  const legacyDir = join(f.root, '.local', 'dsh');
  assert.notEqual(alphaDir, betaDir);
  assert.ok(betaDir.startsWith(join(legacyDir, 'agents', beta.id, betaBinding)));
  assert.equal((await stat(join(betaDir, 'native-sessions'))).isDirectory(), true);

  let current = f.agents.profile(alpha.id);
  await f.agents.manage({ ...current, operation: 'edit', name: 'Alpha Renamed' });
  await f.agents.invoke(alpha.id);
  current = f.agents.profile(alpha.id);
  await f.agents.manage({ id: alpha.id, revision: current.revision, operation: 'artwork', kind: 'avatar',
    value: 'data:image/webp;base64,AAAA' });
  await f.agents.manage({ id: alpha.id, revision: current.revision, operation: 'artwork', kind: 'art',
    value: 'data:image/webp;base64,AAAA' });
  assert.equal(await f.agents.manage({ id: alpha.id, operation: 'artwork', kind: 'avatar' }), 'data:image/webp;base64,AAAA');
  assert.equal(await f.agents.manage({ id: alpha.id, operation: 'artwork', kind: 'art' }), 'data:image/webp;base64,AAAA');
  assert.equal((await chatJob(f.agents, alpha.id, 'shared-lobby', 'identity:a:renamed', 'still here')).sessionId,
    alphaLobby.sessionId, 'display name, avatar and portrait must not reset the native thread');

  current = f.agents.profile(alpha.id);
  const disabled = await f.agents.manage({ ...current, operation: 'disable' });
  assert.equal(disabled.enabled, false);
  assert.equal(f.agents.active(alpha.id), false);
  await f.agents.manage({ ...disabled, operation: 'enable' });
  await f.agents.invoke(alpha.id);
  assert.equal((await chatJob(f.agents, alpha.id, 'shared-lobby', 'identity:a:reenabled', 'back')).sessionId,
    alphaLobby.sessionId, 're-enabling keeps the existing native binding');

  const beforeSwitch = f.runtime.requests.length;
  current = f.agents.profile(alpha.id);
  const switchView = await f.agents.manage({ ...current, operation: 'bind', adapterId: 'builtin.dsh',
    model: 'deepseek-chat', environment: 'separate-route' });
  const switchedBinding = switchView.bindings.at(-1).id;
  await f.agents.manage({ ...switchView, operation: 'select', bindingId: switchedBinding });
  assert.deepEqual((await f.agents.invoke(alpha.id)).capabilities, ['probe', 'text', 'read', 'execute']);
  const switched = await chatJob(f.agents, alpha.id, 'shared-lobby', 'identity:a:switched', 'new route');
  assert.notEqual(switched.sessionId, alphaLobby.sessionId);
  const switchModels = f.runtime.requests.slice(beforeSwitch)
    .filter(frame => frame.method === 'initialize').map(frame => frame.params.model);
  assert.ok(switchModels.length >= 2 && switchModels.every(model => model === 'deepseek-chat'));
  const switchedDir = join(f.root, '.local', 'dsh', 'agents', alpha.id, switchedBinding);
  assert.notEqual(switchedDir, alphaDir);
  assert.equal((await stat(join(switchedDir, 'native-sessions'))).isDirectory(), true);

  current = f.agents.profile(alpha.id);
  await f.agents.manage({ ...current, operation: 'select', bindingId: alpha.selected });
  await f.agents.invoke(alpha.id);
  assert.equal((await chatJob(f.agents, alpha.id, 'shared-lobby', 'identity:a:restored', 'original route')).sessionId,
    alphaLobby.sessionId, 're-selecting the original valid binding resumes its original thread');
  const stored = f.host.db.prepare('SELECT thread FROM native_lounge').all().map(row => row.thread);
  assert.ok(threads.every(thread => stored.includes(thread)), 'switching bindings must not delete old threads');
  assert.ok(stored.includes(switched.sessionId));
});

test('a failed binding callback stops before creating a DSH session or prompting', async t => {
  const f = await checkout(t);
  const direct = f.provider('callback');
  const binding = bindingFor(direct, { onNativeSession() { throw new Error('binding write failed'); } });
  const before = { create: f.runtime.requests.filter(frame => frame.method === 'session/working-directory/get').length,
    prompt: f.runtime.requests.filter(frame => frame.method === 'session/prompt').length };
  await assert.rejects(direct.run({ prompt: 'must not run', persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: binding }), /binding write failed/);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/working-directory/get').length, before.create);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, before.prompt);
  assert.equal(f.runtime.sessions.size, 0);

  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE rooms(id TEXT PRIMARY KEY,members TEXT);
  INSERT INTO rooms VALUES('room','["dsh"]');`);
  const constrained = nativeLounge(db, 'dsh', 'binding', 'room', { cwd: f.workspace, home: direct.home }, new AbortController().signal, 'dsh');
  db.exec(`CREATE TRIGGER reject_session_insert BEFORE INSERT ON native_lounge
    BEGIN SELECT RAISE(ABORT, 'persistence unavailable'); END;`);
  const directDb = f.provider('database');
  await assert.rejects(directDb.run({ prompt: 'must not run', persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: constrained.ownedConversation }), /persistence unavailable/);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);
  assert.equal(f.runtime.sessions.size, 0);
});

test('assertCurrent failures at each lifecycle checkpoint stop without further inference', async t => {
  const f = await checkout(t);
  for (const failAt of [1, 2, 3, 4, 5, 6]) {
    const direct = f.provider(`assert-${failAt}`);
    let calls = 0;
    const binding = bindingFor(direct, { assertCurrent() { calls++; if (calls === failAt) throw new Error(`stale scope ${failAt}`); } });
    const beforeCreate = f.runtime.creations.length;
    const beforePrompt = f.runtime.requests.filter(frame => frame.method === 'session/prompt').length;
    await assert.rejects(direct.run({ prompt: 'stop', persistentConversation: true, mode: 'casual',
      access: 'read-only', ownedConversation: binding }), new RegExp(`stale scope ${failAt}`));
    assert.equal(calls, failAt, `assertCurrent must stop at checkpoint ${failAt}`);
    const sessionCreates = f.runtime.creations.length - beforeCreate;
    const prompts = f.runtime.requests.filter(frame => frame.method === 'session/prompt').length - beforePrompt;
    if (failAt <= 3) assert.equal(sessionCreates, 0, 'no session before the created-session checkpoints');
    else if (failAt <= 5) { assert.equal(sessionCreates, 1); assert.equal(prompts, 0); }
    else { assert.equal(sessionCreates, 1); assert.equal(prompts, 1); }
  }
});

test('cancellation and failed turns never retry or return a completed result', async t => {
  const f = await checkout(t);
  const runtime = f.runtime;
  runtime.holdPrompt = true;
  const direct = f.provider('cancel');
  const controller = new AbortController();
  const binding = bindingFor(direct, { onNativeSession() {} });
  const firstPrompt = once(runtime, 'prompt');
  const pending = direct.run({ prompt: 'cancel me', persistentConversation: true, mode: 'casual',
    access: 'read-only', ownedConversation: binding, signal: controller.signal });
  const [prompt] = await firstPrompt;
  assert.match(prompt.sessionId, /^qq-casual-/);
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  assert.equal(runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);
  assert.equal(runtime.requests.filter(frame => frame.method === 'session/working-directory/get').length, 1);

  runtime.holdPrompt = false;
  runtime.holdWait = true;
  const afterCancel = f.provider('cancel-wait');
  const controller2 = new AbortController();
  const secondPromptEvent = once(runtime, 'prompt');
  const secondTurnEnded = once(runtime, 'turnEnded');
  const waiting = afterCancel.run({ prompt: 'cancel after end', persistentConversation: true, mode: 'casual',
    access: 'read-only', ownedConversation: bindingFor(afterCancel), signal: controller2.signal });
  const [secondPrompt] = await secondPromptEvent;
  await secondTurnEnded;
  controller2.abort();
  await assert.rejects(waiting, error => error.name === 'AbortError');
  assert.equal(runtime.requests.filter(frame => frame.method === 'session/prompt')
    .filter(frame => frame.params.sessionId === secondPrompt.sessionId).length, 1);

  runtime.holdPrompt = false;
  runtime.holdWait = false;
  runtime.outcome = 'error';
  const failed = f.provider('failed-turn');
  await assert.rejects(failed.run({ prompt: 'fail', persistentConversation: true, mode: 'casual',
    access: 'read-only', ownedConversation: bindingFor(failed) }), /未正常完成/);
  assert.equal(runtime.requests.filter(frame => frame.method === 'session/prompt').length, 3);
  runtime.outcome = 'completed';
});

test('one provider rejects a concurrent write and registry rejects duplicate sources', async t => {
  const f = await checkout(t);
  const runtime = f.runtime;
  runtime.holdPrompt = true;
  const direct = f.provider('single');
  const binding = bindingFor(direct);
  const firstPrompt = once(runtime, 'prompt');
  const first = direct.run({ prompt: 'first', persistentConversation: true, mode: 'casual',
    access: 'read-only', ownedConversation: binding });
  await assert.rejects(direct.run({ prompt: 'second', persistentConversation: true, mode: 'casual',
    access: 'read-only', ownedConversation: binding }), /正在处理另一条消息/);
  await firstPrompt;
  const session = [...runtime.sessions.values()].find(value => value.turn && !value.turn.finished);
  runtime.releasePrompt(session.id);
  assert.equal((await first).text, 'managed ok');
  assert.equal(runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);

  runtime.holdPrompt = false;
  const profile = await addManaged(f.agents, 'duplicate');
  await f.agents.invoke(profile.id);
  addRoom(f.host, 'room-duplicate', [profile.id]);
  const job = { operation: 'chat', roomId: 'room-duplicate', source: 'duplicate-source',
    capability: 'text', payload: { text: 'once' } };
  const accepted = f.agents.invoke(profile.id, job);
  await assert.rejects(f.agents.invoke(profile.id, job), /重复来源/);
  assert.equal((await accepted).text, 'managed ok');
  assert.equal(runtime.requests.filter(frame => frame.method === 'session/prompt').length, 2);
});

test('concurrent room calls serialize on one bound session without duplicate creation', async t => {
  const f = await checkout(t);
  f.runtime.holdPrompt = true;
  const profile = await addManaged(f.agents, 'serial');
  await f.agents.invoke(profile.id);
  addRoom(f.host, 'room-serial', [profile.id]);
  const firstPrompt = once(f.runtime, 'prompt');
  const first = f.agents.invoke(profile.id, { operation: 'chat', roomId: 'room-serial',
    source: 'serial:first', capability: 'text', payload: { text: 'first' } });
  const [firstFrame] = await firstPrompt;
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);
  assert.equal(f.runtime.creations.filter(id => id.startsWith('qq-casual-')).length, 1);

  const secondPrompt = once(f.runtime, 'prompt');
  const second = f.agents.invoke(profile.id, { operation: 'chat', roomId: 'room-serial',
    source: 'serial:second', capability: 'text', payload: { text: 'second' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);

  f.runtime.releasePrompt(firstFrame.sessionId);
  const firstResult = await first;
  const [secondFrame] = await secondPrompt;
  assert.equal(secondFrame.sessionId, firstResult.sessionId);
  assert.equal(f.runtime.creations.filter(id => id === firstResult.sessionId).length, 1);
  f.runtime.releasePrompt(secondFrame.sessionId);
  const secondResult = await second;
  assert.equal(secondResult.sessionId, firstResult.sessionId);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt')
    .filter(frame => frame.params.sessionId === firstResult.sessionId).length, 2);
});

test('different DSH profiles run concurrently while one profile serializes calls across rooms', async t => {
  const f = await checkout(t);
  const alpha = await addManaged(f.agents, 'alpha-concurrent');
  const beta = await addManaged(f.agents, 'beta-concurrent');
  await f.agents.invoke(alpha.id);
  await f.agents.invoke(beta.id);
  addRoom(f.host, 'room-alpha-one', [alpha.id]);
  addRoom(f.host, 'room-alpha-two', [alpha.id]);
  addRoom(f.host, 'room-beta', [beta.id]);
  f.runtime.holdPromptWhen = ({ text }) => text.includes('HOLD-ALPHA-ONE');
  const firstPrompt = waitForPrompt(f.runtime, 'HOLD-ALPHA-ONE');
  const first = chatJob(f.agents, alpha.id, 'room-alpha-one', 'cross:alpha:one', 'HOLD-ALPHA-ONE');
  const alphaOne = await firstPrompt;
  const second = chatJob(f.agents, alpha.id, 'room-alpha-two', 'cross:alpha:two', 'ALPHA-TWO');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(promptBodies(f.runtime).filter(body => body.includes('ALPHA-TWO')).length, 0,
    'the same profile must not run in two rooms at once');
  const betaResult = await chatJob(f.agents, beta.id, 'room-beta', 'cross:beta', 'BETA-ONLY');
  assert.equal(betaResult.text, 'managed ok');
  assert.equal(promptBodies(f.runtime).filter(body => body.includes('BETA-ONLY')).length, 1,
    'a different profile uses its own running context');
  const secondPrompt = waitForPrompt(f.runtime, 'ALPHA-TWO');
  f.runtime.releasePrompt(alphaOne.sessionId);
  const alphaOneResult = await first;
  const alphaTwo = await secondPrompt;
  assert.notEqual(alphaTwo.sessionId, alphaOneResult.sessionId);
  const alphaTwoResult = await second;
  assert.equal(alphaTwoResult.sessionId, alphaTwo.sessionId);
  assert.equal(f.host.db.prepare('SELECT COUNT(*) AS n FROM native_lounge').get().n, 3);
});

test('stopping one room or assistant leaves other rooms and profiles running', async t => {
  const f = await checkout(t);
  const alpha = await addManaged(f.agents, 'alpha-stop');
  const beta = await addManaged(f.agents, 'beta-stop');
  await f.agents.invoke(alpha.id);
  await f.agents.invoke(beta.id);
  addRoom(f.host, 'room-stop-one', [alpha.id]);
  addRoom(f.host, 'room-stop-next', [alpha.id]);
  addRoom(f.host, 'room-stop-beta', [beta.id]);
  f.runtime.holdPromptWhen = ({ text }) => text.includes('STOP-ME');
  const alphaController = new AbortController();
  const alphaHeld = waitForPrompt(f.runtime, 'STOP-ME-ALPHA');
  const alphaOne = chatJob(f.agents, alpha.id, 'room-stop-one', 'stop:alpha:one', 'STOP-ME-ALPHA', alphaController.signal);
  await alphaHeld;
  const alphaNextPrompt = waitForPrompt(f.runtime, 'NEXT-ALPHA');
  const alphaNext = chatJob(f.agents, alpha.id, 'room-stop-next', 'stop:alpha:next', 'NEXT-ALPHA');
  const betaHeld = waitForPrompt(f.runtime, 'STOP-ME-BETA');
  const betaOne = chatJob(f.agents, beta.id, 'room-stop-beta', 'stop:beta:one', 'STOP-ME-BETA');
  await betaHeld;
  const alphaOneOutcome = alphaOne.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  alphaController.abort();
  assert.equal((await alphaOneOutcome).ok, false);
  const alphaNextPromptFrame = await alphaNextPrompt;
  const alphaNextResult = await alphaNext;
  assert.equal(alphaNextResult.sessionId, alphaNextPromptFrame.sessionId);
  const betaOutcome = betaOne.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  f.agents.cancel(beta.id);
  assert.equal((await betaOutcome).ok, false);
  f.runtime.holdPromptWhen = null;
  const after = await chatJob(f.agents, alpha.id, 'room-stop-one', 'stop:alpha:after', 'AFTER-BETA-STOP');
  assert.equal(after.text, 'managed ok');
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt')
    .filter(frame => frame.params.sessionId === alphaNextResult.sessionId).length, 1);
});

test('disabling a profile cancels running and queued requests while retaining its resumable session', async t => {
  const f = await checkout(t);
  const profile = await addManaged(f.agents, 'disable-queue');
  await f.agents.invoke(profile.id);
  addRoom(f.host, 'room-disable', [profile.id]);
  const initial = await chatJob(f.agents, profile.id, 'room-disable', 'disable:initial', 'initial');
  f.runtime.holdPromptWhen = ({ text }) => text.includes('HOLD-DISABLE');
  const heldPrompt = waitForPrompt(f.runtime, 'HOLD-DISABLE');
  const running = chatJob(f.agents, profile.id, 'room-disable', 'disable:running', 'HOLD-DISABLE');
  await heldPrompt;
  const queued = chatJob(f.agents, profile.id, 'room-disable', 'disable:queued', 'DISABLE-QUEUED');
  const runningOutcome = running.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  const queuedOutcome = queued.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  await f.agents.manage({ ...f.agents.profile(profile.id), operation: 'disable' });
  const [runningResult, queuedResult] = await Promise.all([runningOutcome, queuedOutcome]);
  assert.equal(runningResult.ok, false);
  assert.equal(queuedResult.ok, false);
  assert.match(`${runningResult.error?.name} ${runningResult.error?.message}`, /AbortError|停止|取消/);
  assert.match(queuedResult.error?.message || '', /旧绑定|取消|停用/);
  assert.equal(promptBodies(f.runtime).filter(body => body.includes('DISABLE-QUEUED')).length, 0);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 2);
  assert.equal(f.host.db.prepare('SELECT thread FROM native_lounge').get().thread, initial.sessionId);
  assert.equal(f.agents.active(profile.id), false);

  const disabled = f.agents.profile(profile.id);
  await f.agents.manage({ ...disabled, operation: 'enable' });
  await f.agents.invoke(profile.id);
  f.runtime.holdPromptWhen = null;
  const resumed = await chatJob(f.agents, profile.id, 'room-disable', 'disable:after', 'after');
  assert.equal(resumed.sessionId, initial.sessionId);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt')
    .filter(frame => frame.params.sessionId === initial.sessionId).length, 3);
});

test('switching binding cancels pending and queued calls without discarding either session', async t => {
  const f = await checkout(t);
  const profile = await addManaged(f.agents, 'switch-pending');
  await f.agents.invoke(profile.id);
  addRoom(f.host, 'room-switch', [profile.id]);
  const initial = await chatJob(f.agents, profile.id, 'room-switch', 'switch:initial', 'initial');
  const originalBinding = profile.selected;
  f.runtime.holdPromptWhen = ({ text }) => text.includes('HOLD-SWITCH');
  const heldPrompt = waitForPrompt(f.runtime, 'HOLD-SWITCH');
  const running = chatJob(f.agents, profile.id, 'room-switch', 'switch:running', 'HOLD-SWITCH');
  await heldPrompt;
  const queued = chatJob(f.agents, profile.id, 'room-switch', 'switch:queued', 'SWITCH-QUEUED');
  const runningOutcome = running.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  const queuedOutcome = queued.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  const current = f.agents.profile(profile.id);
  const withBinding = await f.agents.manage({ ...current, operation: 'bind', adapterId: 'builtin.dsh',
    model: 'deepseek-flash', environment: 'another-route' });
  const newBinding = withBinding.bindings.at(-1).id;
  await f.agents.manage({ ...withBinding, operation: 'select', bindingId: newBinding });
  const [runningResult, queuedResult] = await Promise.all([runningOutcome, queuedOutcome]);
  assert.equal(runningResult.ok, false);
  assert.equal(queuedResult.ok, false);
  assert.equal(promptBodies(f.runtime).filter(body => body.includes('SWITCH-QUEUED')).length, 0);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 2);
  assert.equal(f.host.db.prepare('SELECT thread FROM native_lounge').get().thread, initial.sessionId);

  await f.agents.invoke(profile.id);
  f.runtime.holdPromptWhen = null;
  const switched = await chatJob(f.agents, profile.id, 'room-switch', 'switch:after', 'new binding');
  assert.notEqual(switched.sessionId, initial.sessionId);
  const selected = f.agents.profile(profile.id);
  await f.agents.manage({ ...selected, operation: 'select', bindingId: originalBinding });
  await f.agents.invoke(profile.id);
  const restored = await chatJob(f.agents, profile.id, 'room-switch', 'switch:restore', 'old binding');
  assert.equal(restored.sessionId, initial.sessionId);
  const saved = f.host.db.prepare('SELECT thread FROM native_lounge').all().map(row => row.thread);
  assert.ok(saved.includes(initial.sessionId) && saved.includes(switched.sessionId));
});

test('unbinding the selected DSH binding cancels its active call and preserves conversation history', async t => {
  const f = await checkout(t);
  const profile = await addManaged(f.agents, 'unbind');
  await f.agents.invoke(profile.id);
  addRoom(f.host, 'room-unbind', [profile.id]);
  const initial = await chatJob(f.agents, profile.id, 'room-unbind', 'unbind:initial', 'initial');
  const firstBinding = profile.selected;
  const withSecond = await f.agents.manage({ ...f.agents.profile(profile.id), operation: 'bind',
    adapterId: 'builtin.dsh', model: 'deepseek-flash', environment: 'second' });
  const secondBinding = withSecond.bindings.at(-1).id;
  await f.agents.invoke(profile.id);
  f.runtime.holdPromptWhen = ({ text }) => text.includes('HOLD-UNBIND');
  const held = waitForPrompt(f.runtime, 'HOLD-UNBIND');
  const active = chatJob(f.agents, profile.id, 'room-unbind', 'unbind:active', 'HOLD-UNBIND');
  await held;
  const outcome = active.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  await f.agents.manage({ ...f.agents.profile(profile.id), operation: 'unbind', bindingId: firstBinding });
  const activeResult = await outcome;
  assert.equal(activeResult.ok, false);
  assert.equal(f.agents.profile(profile.id).selected, null);
  await assert.rejects(f.agents.invoke(profile.id), /请先启用并选择接入/);
  assert.equal(f.host.db.prepare('SELECT thread FROM native_lounge').get().thread, initial.sessionId);
  const current = f.agents.profile(profile.id);
  await f.agents.manage({ ...current, operation: 'select', bindingId: secondBinding });
  await f.agents.invoke(profile.id);
  f.runtime.holdPromptWhen = null;
  const next = await chatJob(f.agents, profile.id, 'room-unbind', 'unbind:next', 'next');
  assert.notEqual(next.sessionId, initial.sessionId);
  assert.equal(f.host.db.prepare('SELECT COUNT(*) AS n FROM native_lounge').get().n, 2);
});

test('a missing bound session stops without creating or retrying another session', async t => {
  const f = await checkout(t);
  const direct = f.provider('missing');
  const sessionId = 'qq-casual-00000000-0000-4000-8000-000000000001';
  f.runtime.sessions.set(sessionId, { id: sessionId, cwd: f.workspace, access: 'read-only', seq: 0, turn: null });
  f.runtime.sessions.delete(sessionId);
  let bound = 0;
  const binding = bindingFor(direct, { onNativeSession() { bound++; } });
  await assert.rejects(direct.run({ prompt: 'resume missing', sessionId, persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: binding }), /missing session/);
  assert.equal(bound, 0);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);
  assert.equal(f.runtime.creations.filter(id => id.startsWith('qq-casual-')).length, 0);
});

test('saved id, created session and lost prompt response each stop without automatic replay', async t => {
  const f = await checkout(t);

  const pre = await addManaged(f.agents, 'saved-not-created');
  await f.agents.invoke(pre.id);
  addRoom(f.host, 'room-pre', [pre.id]);
  f.runtime.failCreateOnce = true;
  await assert.rejects(chatJob(f.agents, pre.id, 'room-pre', 'saved:first', 'first'), /session create unavailable/);
  const savedWithoutSession = f.host.db.prepare('SELECT thread FROM native_lounge').get().thread;
  assert.equal(f.runtime.sessions.has(savedWithoutSession), false);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);
  await assert.rejects(chatJob(f.agents, pre.id, 'room-pre', 'saved:second', 'second'), /恢复失败/);
  assert.equal(f.host.db.prepare('SELECT thread FROM native_lounge').get().thread, savedWithoutSession);
  assert.equal(f.runtime.sessions.has(savedWithoutSession), false);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);

  const made = await addManaged(f.agents, 'created-not-prompted');
  await f.agents.invoke(made.id);
  addRoom(f.host, 'room-made', [made.id]);
  f.runtime.failAccessOnce = true;
  await assert.rejects(chatJob(f.agents, made.id, 'room-made', 'made:first', 'first'), /控制失败|权限回读|不一致/);
  const createdId = f.host.db.prepare('SELECT thread FROM native_lounge WHERE scope LIKE ?').get(`%${made.id}%`).thread;
  assert.equal(f.runtime.sessions.has(createdId), true);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);
  const recovered = await chatJob(f.agents, made.id, 'room-made', 'made:second', 'second');
  assert.equal(recovered.sessionId, createdId);
  assert.equal(f.runtime.creations.filter(id => id === createdId).length, 1);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);

  const lost = await addManaged(f.agents, 'lost-response');
  await f.agents.invoke(lost.id);
  addRoom(f.host, 'room-lost', [lost.id]);
  f.config.dsh.requestTimeoutMs = 40;
  f.runtime.dropPromptReply = true;
  await assert.rejects(chatJob(f.agents, lost.id, 'room-lost', 'lost:first', 'lost'), /超时/);
  const lostId = f.host.db.prepare('SELECT thread FROM native_lounge WHERE scope LIKE ?').get(`%${lost.id}%`).thread;
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 2);
  assert.equal(f.runtime.sessions.has(lostId), true);
  f.runtime.dropPromptReply = false;
  f.config.dsh.requestTimeoutMs = 1500;
  const explicit = await chatJob(f.agents, lost.id, 'room-lost', 'lost:second', 'explicit retry');
  assert.equal(explicit.sessionId, lostId);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 3);
});

test('resume rejects a changed directory or another writer without prompting or replacing the id', async t => {
  const f = await checkout(t);
  const direct = f.provider('resume-guard');
  const sessionId = 'qq-casual-00000000-0000-4000-8000-000000000002';
  f.runtime.sessions.set(sessionId, { id: sessionId, cwd: join(f.workspace, 'different'),
    access: 'read-only', seq: 0, turn: null });
  let bound = 0;
  const binding = bindingFor(direct, { onNativeSession() { bound++; } });
  const before = f.runtime.requests.length;
  await assert.rejects(direct.run({ prompt: 'wrong cwd', sessionId, persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: binding }), /工作目录与当前项目不符/);
  assert.equal(bound, 1, 'a resumed id is passed to the verified binding before directory validation');
  assert.equal(f.runtime.requests.slice(before).filter(frame => frame.method === 'session/prompt').length, 0);
  assert.equal(f.runtime.creations.includes(sessionId), false);

  f.runtime.sessions.set(sessionId, { id: sessionId, cwd: f.workspace, access: 'read-only', seq: 0, turn: null });
  f.runtime.resumeFailures.set(sessionId, 'active writer');
  bound = 0;
  const beforeWriter = f.runtime.requests.length;
  await assert.rejects(direct.run({ prompt: 'occupied', sessionId, persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: binding }), /active writer/);
  assert.equal(bound, 0);
  assert.equal(f.runtime.requests.slice(beforeWriter).filter(frame => frame.method === 'session/prompt').length, 0);
  f.runtime.resumeFailures.delete(sessionId);
});

test('a native binding survives closing the client and reopening the SQLite database', async t => {
  const runtime = new FakeDshRuntime();
  const env = await environment(runtime);
  const database = join(env.root, 'registry.sqlite');
  let opened = openAgents(env, database);
  try {
    const profile = await addManaged(opened.agents, 'reopen');
    await opened.agents.invoke(profile.id);
    addRoom(opened.host, 'room-reopen', [profile.id]);
    const first = await chatJob(opened.agents, profile.id, 'room-reopen', 'reopen:first', 'first');
    const stored = opened.host.db.prepare('SELECT thread FROM native_lounge').get().thread;
    assert.equal(stored, first.sessionId);
    opened.agents.close();
    opened.host.db.close();
    opened = null;

    opened = openAgents(env, database);
    assert.equal(opened.agents.profile(profile.id).selected, profile.selected);
    assert.equal(opened.host.db.prepare('SELECT thread FROM native_lounge').get().thread, first.sessionId);
    assert.deepEqual((await opened.agents.invoke(profile.id)).capabilities, ['probe', 'text', 'read', 'execute']);
    const second = await chatJob(opened.agents, profile.id, 'room-reopen', 'reopen:second', 'second');
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(runtime.creations.filter(id => id === first.sessionId).length, 1);
    assert.equal(runtime.requests.filter(frame => frame.method === 'session/prompt')
      .filter(frame => frame.params.sessionId === first.sessionId).length, 2);
  } finally {
    opened?.agents.close();
    opened?.host.db.close();
    runtime.killAll();
    await rm(env.root, { recursive: true, force: true });
  }
});

test('compaction keeps the same owned session, read-only policy and stored binding', async t => {
  const f = await checkout(t);
  const profile = await addManaged(f.agents, 'compact');
  await f.agents.invoke(profile.id);
  addRoom(f.host, 'room-compact', [profile.id]);
  const first = await chatJob(f.agents, profile.id, 'room-compact', 'compact:first', 'first');
  const dshHome = join(f.root, '.local', 'dsh', 'agents', profile.id, profile.selected);
  const provider = new DshProvider({
    cwd: f.workspace, storageRoot: f.root, accountHome: f.accountHome,
    dshHome, sessionStoreRoot: join(dshHome, 'native-sessions'),
    runtimeCacheRoot: join(f.root, '.local', 'dsh-next-runtime'),
    bin: f.fakeDsh, spawnProcess: f.runtime.spawn.bind(f.runtime), requestTimeoutMs: 1500,
  });
  try {
    const compacted = await provider.compactConversation(first.sessionId);
    assert.equal(compacted.sessionId, first.sessionId);
    assert.equal(compacted.compacted, true);
    assert.equal(f.runtime.sessions.get(first.sessionId).access, 'read-only');
    assert.equal(f.runtime.requests.filter(frame => frame.method === 'aichatroom.setSessionAccess'
      && frame.params.access === 'execute').length, 0);
    assert.equal(f.host.db.prepare('SELECT thread FROM native_lounge').get().thread, first.sessionId);
    assert.equal(f.runtime.creations.filter(id => id === first.sessionId).length, 1);
    assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);
  } finally {
    await provider.close();
  }
  const after = await chatJob(f.agents, profile.id, 'room-compact', 'compact:second', 'second');
  assert.equal(after.sessionId, first.sessionId);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt')
    .filter(frame => frame.params.sessionId === first.sessionId).length, 2);
});

test('cancellation during SDK startup or session resume releases the runtime without inference', async t => {
  const f = await checkout(t);
  const direct = f.provider('startup');
  f.runtime.holdInitialize = true;
  const initializing = once(f.runtime, 'initialize');
  const startup = new AbortController();
  const starting = direct.run({ prompt: 'startup cancellation', persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: bindingFor(direct), signal: startup.signal });
  await initializing;
  startup.abort();
  await assert.rejects(starting, error => error.name === 'AbortError');
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);
  assert.equal(f.runtime.creations.length, 0);
  f.runtime.holdInitialize = false;
  await Promise.all([direct.close(), direct.close()]);
  assert.equal(direct.child, null);
  assert.equal(direct.pending.size, 0);
  assert.equal(direct.busy, false);

  const sessionId = 'qq-casual-00000000-0000-4000-8000-000000000003';
  f.runtime.sessions.set(sessionId, { id: sessionId, cwd: f.workspace, access: 'read-only', seq: 0, turn: null });
  f.runtime.holdResume = true;
  const resuming = once(f.runtime, 'resume');
  const direct2 = f.provider('resume-cancel');
  const resumeController = new AbortController();
  const pendingResume = direct2.run({ prompt: 'resume cancellation', sessionId, persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: bindingFor(direct2), signal: resumeController.signal });
  await resuming;
  resumeController.abort();
  await assert.rejects(pendingResume, error => error.name === 'AbortError');
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 0);
  assert.equal(f.runtime.creations.includes(sessionId), false);
  assert.equal(f.runtime.sessions.get(sessionId).access, 'read-only');
  await direct2.close();
  await direct2.close();
  assert.equal(direct2.child, null);
  assert.equal(direct2.busy, false);
});

test('an unexpected SDK exit releases the writer and an explicit later call resumes the saved id', async t => {
  const f = await checkout(t);
  const direct = f.provider('crash');
  f.runtime.holdPrompt = true;
  const firstPrompt = once(f.runtime, 'prompt');
  const binding = bindingFor(direct);
  const crashed = direct.run({ prompt: 'crash during turn', persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: binding });
  const [prompt] = await firstPrompt;
  prompt.child.kill();
  await assert.rejects(crashed, /本地进程已退出/);
  assert.equal(direct.busy, false);
  assert.equal(direct.child, null);
  assert.equal(direct.pending.size, 0);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);
  f.runtime.holdPrompt = false;
  const resumed = await direct.run({ prompt: 'explicit new turn', sessionId: prompt.sessionId,
    persistentConversation: true, mode: 'casual', access: 'read-only', ownedConversation: binding });
  assert.equal(resumed.sessionId, prompt.sessionId);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 2);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt')
    .filter(frame => frame.params.sessionId === prompt.sessionId).length, 2);
  await direct.close();
});

test('a late SDK response after a timeout cannot turn the failed call into success', async t => {
  const f = await checkout(t);
  f.runtime.dropPromptReply = true;
  f.runtime.holdExit = true;
  const direct = f.provider('late-timeout', 30);
  const closing = once(f.runtime, 'closing');
  const running = direct.run({ prompt: 'late response', persistentConversation: true,
    mode: 'casual', access: 'read-only', ownedConversation: bindingFor(direct) });
  const [closed] = await closing;
  f.runtime.completeLatePrompt();
  await new Promise(resolve => setImmediate(resolve));
  const outcome = running.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  closed.child.kill();
  const result = await outcome;
  assert.equal(result.ok, false);
  assert.match(result.error?.message || '', /session\/prompt/);
  assert.equal(f.runtime.requests.filter(frame => frame.method === 'session/prompt').length, 1);
  assert.equal(direct.busy, false);
  assert.equal(direct.child, null);
  f.runtime.holdExit = false;
});

test('persistent bindings must use the existing complete host contract before any SDK request', async t => {
  const f = await checkout(t);
  const direct = f.provider('contract');
  const valid = { role: 'dsh', kind: 'casual', workspace: direct.cwd,
    assertCurrent() {}, onNativeSession() {} };
  const invalid = [
    { ...valid, role: 'codex' },
    { ...valid, kind: 'work' },
    { ...valid, workspace: join(f.workspace, 'other') },
    { ...valid, assertCurrent: undefined },
    { ...valid, onNativeSession: undefined },
    null,
  ];
  for (const ownedConversation of invalid) {
    await assert.rejects(direct.run({ prompt: 'reject', persistentConversation: true, mode: 'casual',
      access: 'read-only', ownedConversation }), /绑定|只允许|未启动/);
  }
  assert.equal(f.runtime.requests.length, 0);
  assert.equal(f.runtime.children.length, 0);
});
