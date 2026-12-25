import test from 'node:test';
import assert from 'node:assert/strict';
import { detectWorkflowIntent } from '../src/workflow-intent.mjs';

test('natural owner requests advance to drafting only, never execute or invent an author', () => {
  for (const text of ['就是按照我这个要求先进行修改', '按这些要求先修改', '就这样改', '开始做', '开始干活', '那就这样改吧', '请先起草计划', '先写一份实施计划', '请按照前面这些要求先修改吧']) {
    assert.deepEqual(detectWorkflowIntent(text), { action: 'draft' }, text);
  }
  const screenshot = '1.我的意思是能在codex和dsh的客户端中追溯我们的对话和工作内容，这样方便调节一些问题。\n2.每次对话出现任务编号太像机器人了。\n3.六轮只是上限，不是下限。';
  assert.deepEqual(detectWorkflowIntent(screenshot), { action: 'guide' });
  assert.deepEqual(detectWorkflowIntent('能在Codex和DSH的客户端中追溯对话，按这些要求先修改'), { action: 'draft' });
});

test('pure execution requests are distinguished from guidance without approving a plan', () => {
  for (const text of ['开始执行', '确认执行', '按这个计划执行', '按计划执行吧', '请按照当前计划开始执行', '没问题，开始执行吧', '嗯，好，没有问题，按我们讨论的执行吧']) {
    assert.deepEqual(detectWorkflowIntent(text), { action: 'request-execution' }, text);
  }
  for (const text of ['嗯，没有问题，codex就按我们讨论的执行吧', '没问题，codex开始执行吧', 'Codex，开始执行', '让Codex按当前计划执行', '我决定让codex确认执行']) {
    assert.deepEqual(detectWorkflowIntent(text), { action: 'request-execution', role: 'codex' }, text);
  }
  for (const text of ['没问题，DSH开始执行吧', 'DSH就按我们讨论的执行吧', '请dsh按这个计划执行', 'dsh，确认执行']) {
    assert.deepEqual(detectWorkflowIntent(text), { action: 'request-execution', role: 'dsh' }, text);
  }
});

test('execution requests with changes, conflicting roles, denials or quoted instructions remain guidance', () => {
  for (const text of [
    '按计划执行，但把保留期改成7天', '没问题，Codex开始执行，但先修改范围', 'Codex开始执行，DSH开始执行',
    'Codex，DSH开始执行', '开始执行，先不要执行', '不要开始执行', '先别确认执行', '开始执行吗',
    '可以开始执行吗？', '如果没问题，Codex开始执行吧', '没有问题的话，DSH开始执行', '他说：开始执行',
    '示例：Codex开始执行吧', '“开始执行”', '"Codex开始执行"', '`开始执行`', '> Codex开始执行',
    '```\n开始执行\n```', '“先把保留期改成7天”\n按这个计划执行', '不是让Codex开始执行',
  ]) {
    const result = detectWorkflowIntent(text);
    assert.notEqual(result.action, 'request-execution', text);
    assert.notEqual(result.action, 'execute', text);
  }
  for (const text of ['DSH先起草计划', '按这些要求先修改', 'Codex先修改', 'Codex先写计划，DSH负责审阅']) {
    assert.equal(detectWorkflowIntent(text).action, 'draft', text);
  }
});

test('long near-acknowledgements stay ordinary guidance without ambiguous repeated matching', () => {
  assert.deepEqual(detectWorkflowIntent('嗯'.repeat(1000) + '错误，开始执行'), { action: 'guide' });
  assert.deepEqual(detectWorkflowIntent('好'.repeat(1000) + '错误，Codex开始执行吧'), { action: 'guide' });
});

test('an explicitly selected drafter is recognized without treating client names as assignments', () => {
  for (const text of ['DSH先起草', '让DSH写计划', '请 DSH 起草计划', '我希望让DSH先起草方案', '计划交给DSH起草']) {
    assert.deepEqual(detectWorkflowIntent(text), { action: 'draft', role: 'dsh' }, text);
  }
  assert.deepEqual(detectWorkflowIntent('Codex先写计划，DSH负责审阅'), { action: 'draft', role: 'codex' });
  assert.deepEqual(detectWorkflowIntent('不用再讨论了，DSH先起草计划，先不要执行'), { action: 'draft', role: 'dsh' });
  for (const text of ['Codex和DSH的客户端都要显示记录', '让Codex和DSH一起起草计划', 'Codex先起草，DSH也先起草', 'Codex客户端需要修改']) {
    assert.deepEqual(detectWorkflowIntent(text), { action: 'guide' }, text);
  }
});

test('explicit discussion continuation and stopping remain local workflow requests', () => {
  for (const text of ['继续讨论', '我们继续讨论一下', '再讨论一轮', '请继续商量吧']) assert.deepEqual(detectWorkflowIntent(text), { action: 'continue' }, text);
  for (const text of ['不用再讨论了', '无需再讨论', '不要继续讨论', '停止讨论', '讨论到此为止', '结束讨论吧']) assert.deepEqual(detectWorkflowIntent(text), { action: 'pause' }, text);
  for (const text of ['先别动手', '不要停止讨论', '继续讨论，别再讨论了']) assert.deepEqual(detectWorkflowIntent(text), { action: 'guide' }, text);
});

test('explicit decisions to retain the current state end the pending workflow without approving any plan', () => {
  for (const text of ['不用改了', '不必再修改', '结束本轮', '取消这个任务', '结束当前计划', '保留现状', '还是现在这样吧', '就这样吧', '那样的话就不用了，还是现在这样吧，我知道你们有做分类就行了']) {
    assert.deepEqual(detectWorkflowIntent(text), { action: 'end' }, text);
  }
  for (const text of ['如果没有问题就不用改了', '不用改了吗？', '他说：不用改了', '“不用改了”', '> 结束本轮', '不要结束本轮', '不用改了，DSH先起草计划', '还是现在这样吧，如果要继续的话我再说']) {
    assert.deepEqual(detectWorkflowIntent(text), { action: 'guide' }, text);
  }
});

test('conditions, questions, quotations and reports cannot become workflow authorization', () => {
  for (const text of [
    '如果没问题就让DSH起草计划', '等到我确认后开始做', '按照这些要求修改之前先评估', 'DSH先起草计划吗？',
    '他说：DSH先起草计划', '比如：开始做', '不是让DSH起草计划', '先不要让DSH起草计划',
    '“DSH先起草计划”', '「开始执行」', '`开始做`', '```text\nDSH先起草计划\n```', '> DSH先起草计划',
    '“开始执行', '引用：按这些要求先修改', '我想知道为什么要继续讨论',
  ]) assert.deepEqual(detectWorkflowIntent(text), { action: 'guide' }, text);
  assert.deepEqual(detectWorkflowIntent('> 让Codex写计划\nDSH先起草计划'), { action: 'draft', role: 'dsh' });
  assert.deepEqual(detectWorkflowIntent('“Codex先起草”\n按这些要求先修改'), { action: 'draft' });
  for (const text of [undefined, null, '', ' '.repeat(20), '开始做'.repeat(3000)]) assert.deepEqual(detectWorkflowIntent(text), { action: 'guide' });
});
