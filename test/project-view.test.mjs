import test from 'node:test';
import assert from 'node:assert/strict';
import { projectViewFromState, publicProviderEvent } from '../src/project-view.mjs';

test('legacy records remain visible without invented runtime, delivery or topic metadata', () => {
  const state = { tasks: [{ id: 'old-task', prompt: 'A saved request', mode: 'work', status: 'completed', outputs: [{ role: 'codex', text: 'saved answer' }] }],
    onebot: { sessions: { casual: { codex: 'old-native-session' }, work: {} }, transcripts: {
      casual: [{ seq: 1, role: 'user', text: 'question', time: 'old-time' }, { seq: 2, role: 'codex', text: 'answer', time: 'old-time' }], work: [],
    } } };
  const original = structuredClone(state);
  const view = projectViewFromState(state);
  assert.deepEqual(state, original);
  assert.equal(view.tasks[0].title, 'A saved request');
  assert.equal(view.tasks[0].topicId, null);
  assert.equal(view.tasks[0].sourceMessageId, null);
  assert.deepEqual(view.tasks[0].events, []);
  assert.deepEqual(view.tasks[0].agents, {});
  assert.equal(view.messages[1].delivery, 'unknown');
  assert.equal(view.sessions[0].sessionId, 'old-native-session');
  assert.equal(view.sessions[0].model, null);
  assert.equal(view.sessions[0].modelSource, null);
  assert.equal(view.sessions[0].clientState, 'unverified');
  assert.equal(view.sessions[0].taskId, null);
  assert.equal(view.activeTopicId, null);
  assert.deepEqual(view.artifacts, []);
});

test('project view derives actual artifacts and runtime sessions using only public fields', () => {
  const state = { onebot: { topics: [{ id: 'topic-1', title: 'Test topic', createdAt: 'one', updatedAt: 'two' }], activeTopicId: 'topic-1',
    messages: [{ id: 'qq:1', role: 'user', text: 'build', time: 'one', mode: 'work', taskId: 'task-1', topicId: 'topic-1', sourceMessageId: '1', delivery: 'received' }],
    sessionsInfo: [{ role: 'dsh', mode: 'work', sessionId: 'dsh-real-session', taskId: 'task-1', topicId: 'topic-1', configuredModel: 'deepseek-flash', modelSource: 'configured', status: 'completed' }],
  }, tasks: [{ id: 'task-1', title: 'Implement a feature', prompt: 'build', mode: 'work', kind: 'cooperate', roles: ['dsh', 'codex', 'dsh'], status: 'completed', stageIndex: 2,
    agents: { codex: { role: 'codex', sessionId: 'codex-real-session', mode: 'work', taskId: 'task-1', topicId: 'topic-1', model: 'runtime-reported-model', modelSource: 'runtime' } },
    events: [{ type: 'file', id: 'f1', role: 'codex', stageIndex: 1, status: 'completed', changes: [{ path: 'src/index.mjs', kind: 'update', diff: '+ actual change' }], rawFrame: 'hidden' },
      { type: 'reasoning', text: 'hidden chain' }],
  }] };
  const view = projectViewFromState(state);
  assert.equal(view.tasks[0].stageIndex, 2);
  assert.equal(view.tasks[0].agents.codex.model, 'runtime-reported-model');
  assert.equal(view.tasks[0].events.length, 1);
  assert.equal(view.sessions[0].model, null);
  assert.equal(view.sessions[0].configuredModel, 'deepseek-flash');
  assert.equal(view.sessions[0].clientState, 'unlinked');
  assert.deepEqual(view.artifacts[0], { id: 'task-1:codex:src/index.mjs', path: 'src/index.mjs', taskId: 'task-1', role: 'codex', kind: 'update', diff: '+ actual change', status: 'completed' });
  assert.doesNotMatch(JSON.stringify(view), /hidden chain|hidden/);
});

test('provider event projection bounds public payloads and rejects arbitrary event vocabularies', () => {
  assert.equal(publicProviderEvent({ type: 'raw', frame: 'private' }), null);
  const event = publicProviderEvent({ type: 'command', id: 'c1', command: 'x'.repeat(9000), environment: { secret: 'private' },
    usage: { outputTokens: 5, secret: 'private', nested: { private: true } }, model: 'reported', modelSource: 'guess' });
  assert.match(event.command, /显示摘录已截断/);
  assert.ok(event.command.length < 4050);
  assert.deepEqual(event.usage, { outputTokens: 5 });
  assert.equal(event.modelSource, undefined);
  assert.doesNotMatch(JSON.stringify(event), /private/);
});

test('cooperation view preserves agreed dynamic roles and permission provenance without raw control payloads', () => {
  const state = { tasks: [{ id: 'task-coop', mode: 'work', kind: 'cooperate', collaborationVersion: 2,
    roles: ['codex', 'dsh', 'dsh', 'codex'], stageIndex: 2, status: 'running',
    stages: [{ role: 'codex', phase: 'discuss', status: 'completed' }, { role: 'dsh', phase: 'discuss', status: 'completed' },
      { role: 'dsh', phase: 'execute', status: 'running', goal: 'Implement this task' }, { role: 'codex', phase: 'review', status: 'pending' }],
    collaboration: { plan: { id: 'plan-1', proposer: 'codex', acceptedBy: ['codex', 'dsh'], steps: [{ role: 'dsh', goal: 'Implement this task', raw: 'private' }], raw: 'private' }, revisions: 0, fixes: 0 },
    agents: { dsh: { role: 'dsh', sessionId: 'qq-execute-real', access: 'execute', phase: 'execute' } },
    outputs: [{ role: 'codex', text: 'DSH can implement.', phase: 'discuss', access: 'read-only', stageIndex: 0, raw: 'private' }],
  }] };
  const original = structuredClone(state);
  const task = projectViewFromState(state).tasks[0];
  assert.deepEqual(state, original);
  assert.deepEqual(task.stages.map(stage => `${stage.role}:${stage.phase}`), ['codex:discuss', 'dsh:discuss', 'dsh:execute', 'codex:review']);
  assert.equal(task.collaboration.plan.id, 'plan-1');
  assert.deepEqual(task.collaboration.plan.acceptedBy, ['codex', 'dsh']);
  assert.equal(task.agents.dsh.access, 'execute');
  assert.equal(task.outputs[0].access, 'read-only');
  assert.doesNotMatch(JSON.stringify(task), /private|raw/);
});

test('display excerpts explicitly show truncation while full durable outputs and identifiers stay intact', () => {
  const fullOutput = 'saved-result-'.repeat(3000);
  const state = { tasks: [{ id: 'actual-task', prompt: 'test', outputs: [{ role: 'codex', text: fullOutput }] }] };
  const view = projectViewFromState(state);
  assert.match(view.tasks[0].outputs[0].text, /显示摘录已截断/);
  assert.equal(state.tasks[0].outputs[0].text, fullOutput);
  assert.equal(view.tasks[0].id, 'actual-task');
  const actualPath = `deep/${'segment/'.repeat(250)}source.mjs`;
  const actualItemId = `runtime:${'id'.repeat(300)}`;
  const event = publicProviderEvent({ type: 'file', id: actualItemId, path: actualPath });
  assert.equal(event.id, actualItemId);
  assert.equal(event.path, actualPath);
});
