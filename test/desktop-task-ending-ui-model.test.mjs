import test from 'node:test';
import assert from 'node:assert/strict';
import { taskStopAllowed, workflowActionAllowed, workflowPresentation, selectedTask, taskPresentation } from '../src/desktop/ui/ui-model.mjs';

test('waiting tasks can end offline, while active stops require the matching running bridge', () => {
  const task = { id: 'waiting', status: 'awaiting-user' };
  assert.equal(taskStopAllowed(task), true);
  assert.equal(taskStopAllowed(task, { bridgeState: 'error' }), true);
  assert.equal(taskStopAllowed(task, { bridgeState: 'starting' }), false);
  assert.equal(taskStopAllowed(task, { bridgeState: 'stopping' }), false);
  assert.equal(taskStopAllowed(task, { bridgeState: 'running', activeTaskId: 'other' }), false);
  assert.equal(taskStopAllowed({ ...task, status: 'running' }), false);
  assert.equal(taskStopAllowed({ ...task, status: 'running' }, { bridgeState: 'running', activeTaskId: task.id }), true);
  assert.equal(taskStopAllowed(null), false);
  for (const status of ['completed', 'interrupted', 'stopped', 'cancelled', 'failed', 'expired', 'unknown']) {
    assert.equal(taskStopAllowed({ ...task, status }, { bridgeState: 'running', activeTaskId: task.id }), false);
  }
});

test('final task states override obsolete workflow phases without mutating historical records', () => {
  for (const status of ['completed', 'interrupted', 'stopped', 'cancelled', 'failed', 'expired']) {
    const task = { id: 'old', collaborationVersion: 3, status, workflow: { state: 'awaiting-plan-approval', guidanceRevision: 1,
      draft: { id: 'old-plan', guidanceRevision: 1, author: 'dsh' } } };
    const value = workflowPresentation(task);
    assert.equal(value.state, status);
    assert.equal(value.currentDraft, false);
    if (status === 'stopped') assert.equal(value.label, '本轮已结束');
    assert.equal(task.workflow.state, 'awaiting-plan-approval');
    for (const action of ['guide', 'pause', 'continue', 'draft', 'execute']) {
      assert.equal(workflowActionAllowed(task, action, { bridgeState: 'running' }), false);
    }
  }
  assert.deepEqual(taskPresentation('stopped'), ['已结束', 'neutral']);
});

test('discussion limits do not end a pending choice and explicit inspection wins over another active task', () => {
  const waiting = { id: 'waiting', status: 'awaiting-user', topicId: 'old', collaborationVersion: 3,
    workflow: { state: 'awaiting-decision', turnsCompleted: 6, roundLimit: 3 } };
  const active = { id: 'active', status: 'running', topicId: 'current' };
  assert.equal(workflowPresentation(waiting).state, 'awaiting-decision');
  assert.equal(workflowPresentation(waiting).label, '由你决定下一步');
  assert.equal(selectedTask({ activeTopicId: 'current', tasks: [waiting, active] }, 'waiting'), waiting);
  assert.equal(selectedTask({ activeTopicId: 'current', tasks: [waiting, active] }), active);
});
