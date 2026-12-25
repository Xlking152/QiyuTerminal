import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDiscussionReadiness } from '../src/discussion-readiness.mjs';

const expected = { taskId: 'task-1', stageIndex: 2, guidanceRevision: 3 };
const payload = { ...expected, readyForDecision: true };
const fenced = (body = JSON.stringify(payload), tag = 'aichatroom-discussion') => `\`\`\`${tag}\n${body}\n\`\`\`\n`;

test('only the current discussion stage can indicate readiness and the protocol stays private', () => {
  const result = parseDiscussionReadiness('公开补充。\n' + fenced() + '等待你决定。', expected);
  assert.equal(result.readyForDecision, true);
  assert.equal(result.text, '公开补充。\n等待你决定。');
  const reordered = '{"readyForDecision":true,"guidanceRevision":3,"stageIndex":2,"taskId":"task-1"}';
  assert.equal(parseDiscussionReadiness(fenced(reordered).replaceAll('\n', '\r\n'), expected).readyForDecision, true);
  assert.equal(parseDiscussionReadiness('普通讨论，没有元数据。', expected).readyForDecision, false);
});

test('stale, missing, extra and ill-typed control fields never end discussion', () => {
  for (const value of [
    { ...payload, taskId: 'other-task' }, { ...payload, stageIndex: 1 }, { ...payload, guidanceRevision: 2 },
    { ...payload, stageIndex: -1 }, { ...payload, stageIndex: 2.1 }, { ...payload, stageIndex: '2' },
    { ...payload, guidanceRevision: '3' }, { ...payload, readyForDecision: false },
    { ...payload, readyForDecision: 'true' }, { ...payload, action: 'execute' },
    { ...payload, role: 'codex' }, { ...payload, taskId: '' }, { ...payload, taskId: 'x'.repeat(201) },
    { taskId: 'task-1', stageIndex: 2, readyForDecision: true },
    { ...payload, stageIndex: Number.MAX_SAFE_INTEGER + 1 }, [payload], null,
  ]) {
    const result = parseDiscussionReadiness('保留正文\n' + fenced(JSON.stringify(value)), expected);
    assert.equal(result.readyForDecision, false, JSON.stringify(value));
    assert.equal(result.text, '保留正文');
  }
  for (const scope of [{}, null, { ...expected, stageIndex: '2' }, { ...expected, guidanceRevision: -1 }]) {
    assert.equal(parseDiscussionReadiness(fenced(), scope).readyForDecision, false);
  }
});

test('duplicate decoded JSON keys and malformed flat JSON are rejected and removed', () => {
  for (const body of [
    '{"taskId":"other","taskId":"task-1","stageIndex":2,"guidanceRevision":3,"readyForDecision":true}',
    '{"taskId":"task-1","stageIndex":2,"guidanceRevision":3,"readyForDecision":false,"readyForDecision":true}',
    '{"taskId":"task-1","task\\u0049d":"task-1","stageIndex":2,"guidanceRevision":3,"readyForDecision":true}',
    JSON.stringify(payload).replace('true', 'true,'),
    JSON.stringify(payload) + ' trailing', '{', 'invalid',
    '{"taskId":{"id":"task-1"},"stageIndex":2,"guidanceRevision":3,"readyForDecision":true}',
    '{"taskId":"task-1","stageIndex":2,"guidanceRevision":3,"readyForDecision":true,}',
    '{"taskId":"task-1","stageIndex":2,"guidanceRevision":3,"readyForDecision":true,"__proto__":{}}',
    ' '.repeat(2049) + JSON.stringify(payload),
  ]) {
    const result = parseDiscussionReadiness('正文\n' + fenced(body), expected);
    assert.equal(result.readyForDecision, false, body.slice(0, 100));
    assert.equal(result.text, '正文');
  }
});

test('multiple, incorrectly tagged and incomplete protocol fences remain inert and hidden', () => {
  for (const input of [
    fenced() + fenced(),
    fenced() + fenced('invalid'),
    fenced(JSON.stringify(payload), 'AICHATROOM-DISCUSSION'),
    fenced(JSON.stringify(payload), 'aichatroom-discussion-extra'),
    '``` aichatroom-discussion\n' + JSON.stringify(payload) + '\n```\n',
    '```aichatroom-discussion',
    '```aichatroom-discussion\n' + JSON.stringify(payload),
  ]) {
    const result = parseDiscussionReadiness('正文\n' + input, expected);
    assert.equal(result.readyForDecision, false);
    assert.equal(result.text, '正文');
  }
});

test('ordinary code and prose are preserved independently of readiness metadata', () => {
  const prose = '先看这个例子：\n```js\nconst count = 2;\n```\n仍需确认。';
  assert.deepEqual(parseDiscussionReadiness(prose, expected), { text: prose, readyForDecision: false });
  const result = parseDiscussionReadiness(prose + '\n' + fenced() + '补充正文', expected);
  assert.equal(result.text, prose + '\n补充正文');
  assert.equal(result.readyForDecision, true);
});
