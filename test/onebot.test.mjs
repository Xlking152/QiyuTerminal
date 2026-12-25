import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { OneBotBot } from '../src/onebot.mjs';

class MockSocket extends EventEmitter {
  static instances = [];
  constructor(url, options) {
    super(); this.url = url; this.options = options; this.readyState = 0; this.sent = [];
    MockSocket.instances.push(this);
  }
  open() { this.readyState = 1; this.emit('open'); }
  send(data) { this.sent.push(JSON.parse(data)); }
  ping() { this.emit('pong'); }
  terminate() { this.readyState = 3; this.terminated = true; }
  packet(data) { this.emit('message', Buffer.from(JSON.stringify(data))); }
  respond(request = this.sent.at(-1), { data = request.action === 'get_status' ? { online: true, good: true } : { user_id: 10001, nickname: 'Codex' }, status = 'ok', retcode = 0, ...extra } = {}) {
    this.packet({ echo: request.echo, status, retcode, data, ...extra });
  }
}

function setup(overrides = {}) {
  let timerId = 0;
  const timers = new Map();
  const clock = {
    setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
    setInterval(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay, interval: true }); return id; },
    clearTimeout(id) { timers.delete(id); }, clearInterval(id) { timers.delete(id); },
  };
  const received = [];
  const statuses = [];
  const bot = new OneBotBot({ role: 'codex', endpoint: 'ws://127.0.0.1:3001/', token: 'SECRET_TOKEN',
    expectedQq: '10001', WebSocket: MockSocket, timers: clock, random: () => 0.5,
    now: () => 1_761_299_200_000,
    onMessage: message => received.push(message), onStatus: status => statuses.push(status), ...overrides });
  return { bot, timers, received, statuses,
    get socket() { return bot._socket; },
    async connect() {
      const start = bot.start();
      bot._socket.open();
      bot._socket.respond();
      await flush();
      bot._socket.respond();
      return start;
    },
    fire(delay) {
      const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `timer ${delay} exists`);
      if (!entry[1].interval) timers.delete(entry[0]);
      entry[1].fn();
    },
    message(extra = {}) {
      bot._socket.packet({ self_id: 10001, post_type: 'message', message_type: 'group', sub_type: 'normal',
        message_id: 123, group_id: 20001, user_id: 30001, time: 1_761_299_200,
        message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: ' hello' } }], ...extra });
    },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('a failed message handler reports a fixed warning while keeping its verified connection online', async () => {
  for (const synchronous of [false, true]) {
    let calls = 0;
    const s = setup({ onMessage: () => {
      calls++;
      if (calls !== 1) return;
      if (synchronous) throw new Error('SYNTHETIC_PRIVATE_HANDLER_ERROR');
      return Promise.reject(new Error('SYNTHETIC_PRIVATE_HANDLER_ERROR'));
    } });
    try {
      assert.equal(await s.connect(), true);
      const socket = s.socket;
      s.message(); await flush();
      assert.equal(s.bot.status.state, 'online');
      assert.equal(s.bot.status.event, 'message-processing-error');
      assert.equal(s.bot._verified, true); assert.equal(s.socket, socket);
      assert.doesNotMatch(JSON.stringify(s.statuses), /SYNTHETIC_PRIVATE_HANDLER_ERROR/);
      s.message({ message_id: 124 }); await flush();
      assert.equal(calls, 2);
      s.message(); await flush();
      assert.equal(calls, 2, 'the failed input is not automatically replayed');
    } finally { s.bot.stop(); }
  }
});

test('a late handler rejection cannot change a disconnected, replacement or stopped connection', async () => {
  for (const phase of ['disconnected', 'reconnected', 'stopped']) {
    let rejectOld, calls = 0;
    const s = setup({ onMessage: () => {
      calls++;
      if (calls === 1) return new Promise((_, reject) => { rejectOld = reject; });
    } });
    try {
      assert.equal(await s.connect(), true); s.message(); await flush();
      if (phase === 'stopped') s.bot.stop();
      else {
        s.socket.emit('close'); assert.equal(s.bot.status.state, 'reconnecting');
        if (phase === 'reconnected') {
          s.fire(1000); s.socket.open(); s.socket.respond(); await flush(); s.socket.respond(); await flush();
          assert.equal(s.bot.status.state, 'online');
        }
      }
      const before = s.statuses.length;
      rejectOld(new Error('SYNTHETIC_OLD_CONNECTION_ERROR')); await flush();
      assert.equal(s.statuses.length, before);
      assert.equal(s.bot.status.state, phase === 'reconnected' ? 'online' : phase === 'stopped' ? 'stopped' : 'reconnecting');
      assert.doesNotMatch(JSON.stringify(s.statuses), /SYNTHETIC_OLD_CONNECTION_ERROR/);
      if (phase === 'reconnected') { s.message({ message_id: 124 }); await flush(); assert.equal(calls, 2); }
    } finally { s.bot.stop(); }
  }
});

test('start only becomes online after actual identity and get_status account liveness match', async () => {
  const s = setup();
  try {
    const start = s.bot.start();
    let finished = false;
    start.then(() => { finished = true; });
    s.socket.open();
    s.message();
    await flush();
    assert.equal(finished, false);
    assert.equal(s.received.length, 0);
    assert.equal(s.socket.sent[0].action, 'get_login_info');
    assert.equal(s.socket.options.headers.Authorization, 'Bearer SECRET_TOKEN');
    s.socket.respond();
    await flush();
    assert.equal(finished, false);
    assert.equal(s.socket.sent.at(-1).action, 'get_status');
    s.message();
    assert.equal(s.received.length, 0);
    s.socket.respond();
    assert.equal(await start, true);
    assert.equal(s.bot.status.state, 'online');
    s.message();
    assert.equal(s.received.length, 1);
  } finally { s.bot.stop(); }
});

test('cached identity alone cannot report online when get_status is offline or unknown', async () => {
  for (const status of [{ online: false, good: true }, { good: true }, null]) {
    const s = setup();
    try {
      const start = s.bot.start();
      const socket = s.socket;
      socket.open(); socket.respond();
      await flush();
      socket.respond(undefined, { data: status });
      assert.equal(await start, false);
      assert.equal(s.bot.status.state, 'reconnecting');
      assert.equal(socket.terminated, true);
      assert.equal(s.statuses.some(value => value.state === 'online'), false);
      await assert.rejects(s.bot.send({ groupId: '20001', text: 'must not send' }), /身份检查/);
    } finally { s.bot.stop(); }
  }
});

test('wrong logged-in QQ refuses messages and sending without retrying login', async () => {
  const s = setup();
  const start = s.bot.start();
  const socket = s.socket;
  socket.open(); socket.respond(undefined, { data: { user_id: 99999 } });
  assert.equal(await start, false);
  assert.equal(s.bot.status.state, 'error');
  assert.equal(socket.terminated, true);
  assert.equal(s.timers.size, 0);
  await assert.rejects(s.bot.send({ groupId: '20001', text: 'no' }), /身份检查/);
  assert.equal(socket.sent.length, 1);
  s.bot.stop();
});

test('configuration rejects non-loopback endpoints and missing token before opening a socket', async () => {
  for (const endpoint of ['ws://example.com/', 'ws://127.0.0.1.evil.test/', 'https://localhost/',
    'ws://192.168.1.3/', 'ws://127.0.0.1/?access_token=SECRET']) {
    const s = setup({ endpoint });
    assert.equal(await s.bot.start(), false);
    assert.equal(s.socket, undefined);
    assert.ok(!s.bot.status.message.includes('SECRET'));
    s.bot.stop();
  }
  const missing = setup({ token: '' });
  assert.equal(await missing.bot.start(), false);
  assert.equal(missing.bot.status.state, 'not_configured');
});

test('localhost and IPv6 loopback are allowed', async () => {
  for (const endpoint of ['ws://localhost:3001/', 'ws://[::1]:3001/']) {
    const s = setup({ endpoint });
    try { assert.equal(await s.connect(), true); } finally { s.bot.stop(); }
  }
});

test('group events normalize ids, timestamps and actual at segments, keeping CQ text literal', async () => {
  const s = setup();
  try {
    await s.connect();
    s.message({ message_id: -12, message: [
      { type: 'at', data: { qq: '10001' } }, { type: 'at', data: { qq: 10002 } },
      { type: 'at', data: { qq: '10002' } }, { type: 'at', data: { qq: 'all' } },
      { type: 'text', data: { text: '[CQ:at,qq=55555] literal' } },
    ] });
    assert.deepEqual(s.received[0], { botRole: 'codex', id: '-12', groupId: '20001', userId: '30001',channel:'group',messageSeq:null,
      text: '[CQ:at,qq=55555] literal', timestamp: 1_761_299_200_000, mentions: ['10001', '10002'] });
    s.message({ message_id: 124, message: '[CQ:at,qq=10001] do not parse string events' });
    assert.equal(s.received.length, 1);
  } finally { s.bot.stop(); }
});

test('ignores self messages, message_sent, wrong self_id and duplicate group events', async () => {
  const s = setup();
  try {
    await s.connect();
    s.message(); s.message();
    s.message({ message_id: 124, post_type: 'message_sent' });
    s.message({ message_id: 125, user_id: 10001 });
    s.message({ message_id: 126, self_id: 10002 });
    s.message({ message_id: 127, message_type: 'private' });
    assert.equal(s.received.length, 1);
  } finally { s.bot.stop(); }
});

test('send uses array text segments and optional first-part reply, matched by echo', async () => {
  const s = setup();
  try {
    await s.connect();
    const sending = s.bot.send({ groupId: '20001', text: '[CQ:at,qq=all] plain', replyTo: '-12' });
    await flush();
    const call = s.socket.sent.at(-1);
    assert.equal(call.action, 'send_group_msg');
    assert.deepEqual(call.params, { group_id: 20001, message: [
      { type: 'reply', data: { id: '-12' } }, { type: 'text', data: { text: '[CQ:at,qq=all] plain' } },
    ] });
    s.socket.packet({ echo: 'unrelated', status: 'ok', retcode: 0, data: { message_id: 1 } });
    assert.equal(s.bot._pending.size, 1);
    s.socket.respond(call, { data: { message_id: 456 } });
    assert.deepEqual(await sending, { messages: [{ message_id: 456 }], parts: 1, truncated: false });
  } finally { s.bot.stop(); }
});

test('send timeout never retransmits and late response does not resolve another action', async () => {
  const s = setup();
  try {
    await s.connect();
    const sending = s.bot.send({ groupId: '20001', text: 'one message' });
    const rejected = assert.rejects(sending, /不会自动重发/);
    await flush();
    const call = s.socket.sent.at(-1);
    s.fire(15_000);
    await rejected;
    s.socket.respond(call, { data: { message_id: 999 } });
    assert.equal(s.socket.sent.filter(packet => packet.action === 'send_group_msg').length, 1);
    assert.equal(s.bot._pending.size, 0);
  } finally { s.bot.stop(); }
});

test('OneBot API errors cannot leak upstream secrets or trigger send retry', async () => {
  const s = setup();
  try {
    await s.connect();
    const sending = s.bot.send({ groupId: '20001', text: 'test' });
    const rejected = assert.rejects(sending, error => {
      assert.equal(error.code, 1200);
      assert.ok(!error.message.includes('SECRET'));
      return true;
    });
    await flush();
    s.socket.respond(undefined, { status: 'failed', retcode: 1200, data: null, message: 'SECRET_TOKEN' });
    await rejected;
    assert.equal(s.socket.sent.filter(packet => packet.action === 'send_group_msg').length, 1);
  } finally { s.bot.stop(); }
});

test('reconnect rechecks QQ identity, drops events until verified, and does not replay sends', async () => {
  const s = setup();
  try {
    await s.connect();
    const sending = s.bot.send({ groupId: '20001', text: 'possibly delivered' });
    const rejected = assert.rejects(sending, /不会自动重发/);
    await flush();
    const original = s.socket;
    original.emit('close');
    await rejected;
    assert.equal(s.bot.status.state, 'reconnecting');
    s.fire(1000);
    const current = s.socket;
    current.open();
    s.message();
    assert.equal(s.received.length, 0);
    assert.equal(current.sent.length, 1);
    assert.equal(current.sent[0].action, 'get_login_info');
    current.respond(); await flush();
    assert.equal(current.sent.at(-1).action, 'get_status');
    current.respond(); await flush();
    s.message();
    assert.equal(s.received.length, 1);
    assert.equal(current.sent.filter(packet => packet.action === 'send_group_msg').length, 0);
  } finally { s.bot.stop(); }
});

test('QQ offline heartbeat immediately blocks traffic and recovery rechecks both identity and status', async () => {
  const s = setup();
  try {
    await s.connect();
    s.message({ message_id: 700 });
    assert.equal(s.received.length, 1);
    const original = s.socket;
    original.packet({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 99999, status: { online: false } });
    assert.equal(s.bot.status.state, 'online');
    original.packet({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 10001, status: { online: false } });
    assert.equal(s.bot.status.state, 'reconnecting');
    assert.equal(original.terminated, true);
    await assert.rejects(s.bot.send({ groupId: '20001', text: 'not online' }), /身份检查/);
    s.fire(1000);
    const recovered = s.socket;
    recovered.open(); recovered.respond(); await flush();
    s.message({ message_id: 701 });
    assert.equal(s.received.length, 1);
    recovered.respond(); await flush();
    assert.equal(s.bot.status.state, 'online');
    s.message({ message_id: 700 });
    s.message({ message_id: 702 });
    assert.equal(s.received.length, 2);
    assert.equal(recovered.sent.filter(value => value.action === 'send_group_msg').length, 0);
  } finally { s.bot.stop(); }
});

test('a live WebSocket pong cannot keep a signed-out QQ account online', async () => {
  const s = setup();
  try {
    await s.connect();
    const socket = s.socket;
    s.fire(30_000);
    const check = socket.sent.at(-1);
    assert.equal(check.action, 'get_status');
    assert.equal(s.bot.status.state, 'online');
    socket.respond(check, { data: { online: false } });
    await flush();
    assert.equal(s.bot.status.state, 'reconnecting');
    assert.equal(socket.terminated, true);
  } finally { s.bot.stop(); }
});

test('long Unicode output splits to four bounded parts and truncates remaining output', async () => {
  const s = setup();
  try {
    await s.connect();
    const sending = s.bot.send({ groupId: '20001', text: '😀'.repeat(10_000) });
    for (let index = 0; index < 4; index++) {
      await flush();
      const request = s.socket.sent.at(-1);
      assert.equal(request.action, 'send_group_msg');
      assert.equal(request.params.message.length, 1);
      assert.equal(request.params.message[0].type, 'text');
      assert.ok(Array.from(request.params.message[0].data.text).length <= 1800);
      s.socket.respond(request, { data: { message_id: index + 1 } });
    }
    const result = await sending;
    assert.equal(result.parts, 4); assert.equal(result.truncated, true);
    assert.match(s.socket.sent.at(-1).params.message[0].data.text, /截断/);
  } finally { s.bot.stop(); }
});

test('stop settles a pending start, rejects actions and clears reconnect timers', async () => {
  const s = setup();
  const start = s.bot.start();
  const socket = s.socket;
  socket.open();
  s.bot.stop();
  assert.equal(await start, false);
  await flush();
  assert.equal(socket.terminated, true);
  assert.equal(s.timers.size, 0);
  assert.equal(s.bot.status.state, 'stopped');
});

test('owner-only private chat allows only exact configured owner QQ and keeps friend/group requests blocked', async () => {
  const s = setup({ ownerQq: '888888' });
  try {
    await s.connect();
    s.socket.packet({ self_id: 10001, post_type: 'request', request_type: 'friend', user_id: 888888, flag: 'f1' });
    s.socket.packet({ self_id: 10001, post_type: 'request', request_type: 'group', user_id: 888888, group_id: 20001, flag: 'g1' });
    s.socket.packet({ self_id: 10001, post_type: 'message', message_type: 'private', sub_type: 'friend',
      message_id: 501, user_id: 999999, time: 1_761_299_200, message: [{ type: 'text', data: { text: 'stranger' } }] });
    assert.equal(s.received.length, 0);

    s.socket.packet({ self_id: 10001, post_type: 'message', message_type: 'private', sub_type: 'friend',
      message_id: 502, user_id: 888888, time: 1_761_299_200, message: [{ type: 'text', data: { text: 'hi owner' } }] });
    assert.equal(s.received.length, 1);
    assert.deepEqual(s.received[0], { botRole: 'codex', id: '502', groupId: null, channel: 'private', userId: '888888',
      text: 'hi owner', timestamp: 1_761_299_200_000, messageSeq: null, mentions: [] });

    await assert.rejects(s.bot.send({ userId: '999999', text: 'nope' }), /仅允许向已核对的主人/);
    const sending = s.bot.send({ userId: '888888', text: 'hello owner' });
    await flush();
    const call = s.socket.sent.at(-1);
    assert.equal(call.action, 'send_private_msg');
    assert.deepEqual(call.params, { user_id: 888888, message: [{ type: 'text', data: { text: 'hello owner' } }] });
    s.socket.respond(call, { data: { message_id: 900 } });
    assert.equal((await sending).parts, 1);

    s.bot.setOwnerQq('');
    s.socket.packet({ self_id: 10001, post_type: 'message', message_type: 'private', sub_type: 'friend',
      message_id: 503, user_id: 888888, time: 1_761_299_200, message: [{ type: 'text', data: { text: 'blocked after clear' } }] });
    assert.equal(s.received.length, 1);
  } finally { s.bot.stop(); }
});
