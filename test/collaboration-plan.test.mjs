import test from 'node:test';
import assert from 'node:assert/strict';
import { readCollaborationControl, stripCollaborationControl } from '../src/collaboration-plan.mjs';

const scope = { taskId: 'task-1', stageIndex: 0 };
const fenced = (control, tag = 'plan') => `先商量这件事。\n\`\`\`aichatroom-${tag}\n${JSON.stringify(control)}\n\`\`\``;
const parse = (control, tag = 'plan') => readCollaborationControl(fenced(control, tag), { ...scope, tag });

test('collaboration controls accept bounded role assignments and hide control from public text', () => {
  const result = parse({ ...scope, propose: [{ role: 'dsh', goal: '完成目标中的修改' }, { role: 'codex', goal: '完成目标中的验证' }] });
  assert.equal(result.error, null);
  assert.equal(result.text, '先商量这件事。');
  assert.equal(result.control.propose[0].role, 'dsh');
  assert.equal(parse({ ...scope, acceptPlanId: 'plan-123' }).error, null);
  assert.equal(parse({ ...scope, needsUser: true }).error, null);
});

test('scheduling controls reject stale, ambiguous, duplicate and permission-bearing payloads', () => {
  for (const payload of [
    { ...scope, taskId: 'old-task', propose: [{ role: 'codex', goal: 'goal' }] },
    { ...scope, stageIndex: 1, needsUser: true },
    { ...scope, propose: [{ role: 'other', goal: 'goal' }] },
    { ...scope, propose: [{ role: 'codex', goal: 'goal' }, { role: 'codex', goal: 'another' }] },
    { ...scope, propose: [{ role: 'codex', goal: 'goal', command: 'run-anything' }] },
    { ...scope, propose: [{ role: 'codex', goal: 'goal' }], permissions: 'all' },
    { ...scope, propose: [{ role: 'codex', goal: 'goal' }], acceptPlanId: 'plan-123' },
    { ...scope, propose: [] }, { ...scope, needsUser: false },
  ]) assert.ok(parse(payload).error);
  assert.ok(readCollaborationControl(fenced({ ...scope, needsUser: true }).repeat(2), { ...scope, tag: 'plan' }).error);
  assert.ok(readCollaborationControl('没有协议，仅口头同意', { ...scope, tag: 'plan' }).error);
  assert.ok(readCollaborationControl('```aichatroom-plan\ninvalid\n```', { ...scope, tag: 'plan' }).error);
});

test('review controls require bounded actionable goals for fixes and reject extra scheduling fields', () => {
  assert.equal(parse({ ...scope, verdict: 'pass' }, 'review').error, null);
  assert.equal(parse({ ...scope, verdict: 'needs-fix', goal: '修复已发现的错误' }, 'review').error, null);
  assert.ok(parse({ ...scope, verdict: 'needs-fix' }, 'review').error);
  assert.ok(parse({ ...scope, verdict: 'pass', next: 'dsh' }, 'review').error);
});

test('streamed control headers and bodies stay absent from public message snapshots', () => {
  for (const value of ['```aichatroom-', '```aichatroom-p', '```aichatroom-plan', '```aichatroom-plan\n{"taskId":', '```aichatroom-review\n{"verdict":']) {
    assert.equal(stripCollaborationControl(`公开讨论\n${value}`), '公开讨论');
  }
  assert.equal(stripCollaborationControl('保留代码\n```js\nconst a = 1;\n```'), '保留代码\n```js\nconst a = 1;\n```');
});
