import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { loadConfig } from '../src/config.mjs';
import { serializeEnv } from '../src/env-file.mjs';
import { FileStore } from '../src/store.mjs';
import { DEFAULT_DISCUSSION_ROUNDS, MAX_DISCUSSION_ROUNDS, parseDiscussionRounds } from '../src/collaboration-settings.mjs';

test('configuration refuses two bot roles using the same QQ AppID', () => {
  assert.throws(() => loadConfig({ QQ_CODEX_APP_ID: '123', QQ_DSH_APP_ID: '123' }), /不同/);
  assert.throws(() => loadConfig({ TASK_TIMEOUT_SECONDS: 'invalid' }), /秒/);
});

test('readonly and continuous work runtime budgets have independent defaults and bounded settings', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.timeoutMs, 900_000);
  assert.equal(defaults.workTimeoutMs, 3_600_000);
  assert.equal(loadConfig({ TASK_TIMEOUT_SECONDS: '120' }).workTimeoutMs, 3_600_000);
  assert.equal(loadConfig({ WORK_TIMEOUT_SECONDS: '120' }).timeoutMs, 900_000);
  const custom = loadConfig({ TASK_TIMEOUT_SECONDS: '60', WORK_TIMEOUT_SECONDS: '7200' });
  assert.equal(custom.timeoutMs, 60_000); assert.equal(custom.workTimeoutMs, 7_200_000);
  for (const invalid of ['invalid', '0', '-10', '9', '7201', 'Infinity']) {
    assert.throws(() => loadConfig({ WORK_TIMEOUT_SECONDS: invalid }), /WORK_TIMEOUT_SECONDS/);
  }
});

test('discussion rounds have a visible default and strict user-adjustable upper bound', () => {
  assert.equal(loadConfig({}).onebot.discussionRounds, DEFAULT_DISCUSSION_ROUNDS);
  assert.equal(DEFAULT_DISCUSSION_ROUNDS, 8);
  assert.equal(MAX_DISCUSSION_ROUNDS, 30);
  assert.equal(loadConfig({ DISCUSSION_ROUNDS: '1' }).onebot.discussionRounds, 1);
  for(const n of [3,10,11,30])assert.equal(loadConfig({DISCUSSION_ROUNDS:String(n)}).onebot.discussionRounds,n);
  for (const invalid of ['0', '-1', '31', '1.5', '3 rounds', '', null, true, Infinity]) assert.throws(() => parseDiscussionRounds(invalid), /整数/);
  for (const invalid of ['0', '31', '1.5']) assert.throws(() => loadConfig({ DISCUSSION_ROUNDS: invalid }), /整数/);
});

test('ordinary QQ requires independent accounts, local ports and connection tokens', () => {
  const env = { QQ_OWNER_ID: '10001', QQ_GROUP_ID: '30001', ONEBOT_CODEX_QQ: '20001', ONEBOT_DSH_QQ: '20002',
    ONEBOT_CODEX_TOKEN: 'first-local-token', ONEBOT_DSH_TOKEN: 'second-local-token' };
  const config = loadConfig(env);
  assert.equal(config.transport, 'onebot');
  assert.equal(config.onebot.ready, true);
  assert.throws(() => loadConfig({ ...env, ONEBOT_DSH_QQ: '20001' }), /不同/);
  assert.throws(() => loadConfig({ ...env, QQ_OWNER_ID: '20001' }), /相同/);
  assert.throws(() => loadConfig({ ...env, ONEBOT_DSH_TOKEN: env.ONEBOT_CODEX_TOKEN }), /不同/);
  assert.throws(() => loadConfig({ ...env, ONEBOT_DSH_WS_URL: 'ws://localhost:3001' }), /不同/);
  assert.throws(() => loadConfig({ ...env, ONEBOT_CODEX_WS_URL: 'ws://0.0.0.0:3001' }), /本机/);
  assert.throws(() => loadConfig({ ...env, QQ_GROUP_ID: '../escape' }), /数字/);
});

test('existing official configuration retains its transport and own state format', () => {
  assert.equal(loadConfig({ QQ_CODEX_APP_ID: '123', QQ_DSH_APP_ID: '456' }).transport, 'official');
  assert.equal(loadConfig({ QQ_TRANSPORT: 'onebot', QQ_CODEX_APP_ID: '123', QQ_DSH_APP_ID: '456' }).transport, 'onebot');
});

test('env-file saves Windows paths and secrets literally without shell interpretation', () => {
  const values = { CHAT_WORKSPACE: 'D:\\Project Folder\\demo', SECRET: 'a#b=c$`中文', SINGLE: "it's local", APOSTROPHE_PATH: "D:\\John's\\newproject", EMPTY: '' };
  assert.deepEqual(parseEnv(serializeEnv(values)), values);
  assert.throws(() => serializeEnv({ SECRET: 'one\ntwo' }), /无效/);
});

test('persistent records recover an interrupted job without rerunning it', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-chatroom-test-'));
  const file = path.join(directory, 'state.json');
  try {
    const first = new FileStore(file);
    first.state.tasks.push({ id: '1', status: 'running', outputs: [], collaborationVersion: 3,
      workflow: { state: 'executing', draft: { id: 'draft-approved', approvedAt: 'saved' } } });
    first.state.bindings.codex = { userId: 'own', groupId: 'own-group' };
    first.save();
    const second = new FileStore(file);
    assert.equal(second.state.tasks[0].status, 'interrupted');
    assert.equal(second.state.tasks[0].workflow.state, 'interrupted');
    assert.equal(second.state.tasks[0].workflow.draft.approvedAt, 'saved');
    assert.equal(second.state.bindings.codex.userId, 'own');
    fs.writeFileSync(file, '{}');
    assert.throws(() => new FileStore(file), /格式异常/);
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
  }
});

test('persistent public activity is bounded and pending deliveries recover as unknown', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-chatroom-test-'));
  const file = path.join(directory, 'state.json');
  try {
    const store = new FileStore(file);
    store.state.tasks.push({ id: '1', status: 'running', outputs: [{ role: 'codex', text: 'saved', delivery: 'pending' }], agents: { codex: { status: 'waiting' } },
      events: Array.from({ length: 300 }, (_, index) => ({ type: 'message', id: String(index), text: 'x'.repeat(3000) })) });
    store.state.onebot = { messages: Array.from({ length: 900 }, (_, index) => ({ id: String(index), delivery: 'pending' })),
      sessionsInfo: [{ role: 'codex', status: 'waiting' }],
      transcripts: { casual: [], work: [] }, topicStates: { topic: { transcripts: { casual: Array.from({ length: 400 }, (_, seq) => ({ seq })), work: [] } } },
    };
    store.save();
    const resumed = new FileStore(file);
    assert.equal(resumed.state.tasks[0].status, 'interrupted');
    assert.equal(resumed.state.tasks[0].outputs[0].delivery, 'unknown');
    assert.equal(resumed.state.tasks[0].agents.codex.status, 'interrupted');
    assert.ok(resumed.state.tasks[0].events.length <= 120);
    assert.ok(JSON.stringify(resumed.state.tasks[0].events).length <= 160_000);
    assert.equal(resumed.state.onebot.messages.length, 600);
    assert.equal(resumed.state.onebot.messages[0].delivery, 'unknown');
    assert.equal(resumed.state.onebot.sessionsInfo[0].status, 'interrupted');
    assert.equal(resumed.state.onebot.topicStates.topic.transcripts.casual.length, 200);
  } finally {
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
  }
});
