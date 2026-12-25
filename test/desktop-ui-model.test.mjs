import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { agentInfo, agentPresentation, elapsedLabel, shortSessionId, selectedTask, taskSteps, viewData, scrollPositionAfterUpdate, taskPresentation, approvalTiming, approvalResponseAllowed, runtimePresentation, workflowPresentation, workflowActionAllowed, isRunning, maskedAccountId } from '../src/desktop/ui/ui-model.mjs';

test('account cards mask QQ identities while settings can retain editable values', () => {
  assert.equal(maskedAccountId('123456789'), '12••••89');
  assert.equal(maskedAccountId('10001'), '10••••01');
  assert.equal(maskedAccountId(''), '尚未填写');
  assert.equal(maskedAccountId('not-an-account'), '尚未填写');
});

test('conversation mirrors only the selected topic while project task and artifact navigation remains complete', () => {
  const snapshot = { projectView: { activeTopicId: 'topic-b', topics: [{ id: 'topic-b', title: '当前讨论' }],
    messages: [{ id: '1', topicId: 'topic-a' }, { id: '2', topicId: 'topic-b' }],
    tasks: [{ id: 'task-a', topicId: 'topic-a' }, { id: 'task-b', topicId: 'topic-b' }], artifacts: [{ id: 'artifact-a' }] } };
  const view = viewData(snapshot);
  assert.deepEqual(view.messages.map(message => message.id), ['2']);
  assert.equal(view.topic.title, '当前讨论');
  assert.equal(view.tasks.length, 2);
  assert.equal(view.artifacts.length, 1);
  assert.equal(selectedTask(view)?.id, 'task-b');
  assert.equal(selectedTask(view, 'task-a')?.id, 'task-a');
  assert.equal(selectedTask({ ...view, tasks: [{ id: 'other', topicId: 'topic-a' }] }), null);
});

test('configured model routes are never presented as runtime-confirmed model identities', () => {
  const task = { id: 'work', agents: { dsh: { model: 'configured-route', modelSource: 'configured', sessionId: 'session-dsh' },
    codex: { model: 'runtime-model', modelSource: 'runtime', sessionId: 'session-codex', clientState: 'unverified' } } };
  const dsh = agentInfo(task, 'dsh');
  assert.equal(dsh.runtimeModel, null);
  assert.equal(dsh.configuredModel, 'configured-route');
  assert.equal(dsh.clientLabel, '客户端会话：尚未关联');
  const codex = agentInfo(task, 'codex');
  assert.equal(codex.runtimeModel, 'runtime-model');
  assert.equal(codex.clientLabel, '客户端会话：待验证');
  assert.equal(agentInfo({ id: 'unknown', agents: { codex: { model: 'unattributed' } } }, 'codex').runtimeModel, null);
});

test('session permission labels describe the recorded phase rather than a permanent role', () => {
  assert.equal(agentInfo({ agents: { dsh: { access: 'execute', phase: 'execute' } } }, 'dsh').accessLabel, '实施 · 项目内可写');
  assert.equal(agentInfo({ agents: { codex: { access: 'read-only', phase: 'review' } } }, 'codex').accessLabel, '审阅 · 只读');
  assert.equal(agentInfo({ agents: { codex: { access: 'read-only', phase: 'discuss' } } }, 'codex').accessLabel, '讨论 · 只读');
  assert.equal(agentInfo({ agents: { dsh: { access: 'read-only', mode: 'casual' } } }, 'dsh').accessLabel, '闲聊 · 只读');
  assert.equal(agentInfo({ agents: { dsh: {} } }, 'dsh').accessLabel, null);
  assert.deepEqual(taskPresentation('awaiting-user'), ['等待你决定', 'warning']);
  assert.equal(isRunning({ status: 'awaiting-user' }), false);
  assert.equal(viewData({ projectView: { tasks: [{ status: 'awaiting-user' }] } }).tasks.length, 1);
});

test('session fallback uses the exact task and role, and never associates a session with an absent task', () => {
  const sessions = [{ taskId: 'other', role: 'codex', sessionId: 'wrong' }, { taskId: 'work', role: 'dsh', sessionId: 'wrong-role' },
    { taskId: 'work', role: 'codex', sessionId: 'exact' }, { role: 'codex', sessionId: 'unassociated' }];
  assert.equal(agentInfo({ id: 'work' }, 'codex', sessions).sessionId, 'exact');
  assert.equal(agentInfo(null, 'codex', sessions).sessionId, null);
});

test('unknown task stages remain unknown and real cooperation progress uses its recorded index', () => {
  const unknown = taskSteps({ kind: 'cooperate', status: 'running' });
  assert.equal(unknown.length, 3);
  assert.ok(unknown.every(step => step.detail === '待报告' && step.state === ''));
  const active = taskSteps({ kind: 'cooperate', status: 'running', stageIndex: 1 });
  assert.deepEqual(active.map(step => step.state), ['complete', 'current', '']);
  const failed = taskSteps({ kind: 'cooperate', status: 'failed', stageIndex: 1 });
  assert.deepEqual(failed.map(step => step.state), ['complete', 'failed', '']);
  assert.deepEqual(taskSteps({ roles: ['codex'], status: 'running', mode: 'work', stageIndex: 0 }).map(step => step.label), ['Codex 处理']);
  assert.deepEqual(taskPresentation('unreported'), ['状态未知', 'neutral']);
});

test('conversation follows new records only if the user was already close to the bottom', () => {
  assert.equal(scrollPositionAfterUpdate({ scrollTop: 700, scrollHeight: 1000, clientHeight: 300 }, 1200, { follow: true }), 900);
  assert.equal(scrollPositionAfterUpdate({ scrollTop: 120, scrollHeight: 1000, clientHeight: 300 }, 1200, { follow: true }), 120);
  assert.equal(scrollPositionAfterUpdate({ scrollTop: 120, scrollHeight: 1000, clientHeight: 300 }, 1200), 120);
  assert.equal(scrollPositionAfterUpdate({ scrollTop: 120, scrollHeight: 1000, clientHeight: 300 }, 1200, { forceBottom: true }), 900);
});

test('DSH completed proposal remains waiting for review while Codex implements', () => {
  const task = { kind: 'cooperate', roles: ['dsh', 'codex', 'dsh'], status: 'running', stageIndex: 1 };
  assert.deepEqual(agentPresentation(task, 'dsh', { status: 'completed' }), ['等待审阅', 'pending']);
  assert.deepEqual(agentPresentation(task, 'codex', { status: 'running' }), ['正在实施', 'success']);
  assert.equal(agentPresentation({ ...task, stageIndex: 2 }, 'dsh')[0], '正在审阅');
});

test('negotiated stages display DSH implementation and Codex checking without assigning fixed duties', () => {
  const stages = [{ role: 'codex', phase: 'discuss', status: 'completed' },
    { role: 'dsh', phase: 'discuss', status: 'completed' }, { role: 'dsh', phase: 'execute', status: 'running' },
    { role: 'codex', phase: 'review', status: 'pending' }];
  const task = { kind: 'cooperate', roles: ['codex', 'dsh', 'dsh', 'codex'], stages, status: 'running', stageIndex: 2 };
  assert.deepEqual(taskSteps(task).map(step => step.label), ['Codex 讨论', 'DSH 讨论', 'DSH 实施', 'Codex 审阅']);
  assert.deepEqual(taskSteps(task).map(step => step.state), ['complete', 'complete', 'current', '']);
  assert.deepEqual(agentPresentation(task, 'dsh', { status: 'running' }), ['正在实施', 'pending']);
  assert.deepEqual(agentPresentation(task, 'codex', { status: 'completed' }), ['等待审阅', 'neutral']);
  assert.deepEqual(agentPresentation(task, 'dsh', { status: 'waiting' }), ['等待你回应', 'warning']);
  assert.deepEqual(agentPresentation({ ...task, stageIndex: null }, 'dsh'), ['阶段待报告', 'neutral']);
});

test('dynamic stages retain explicit pending, skipped and failed states and never invent unknown phases', () => {
  const stages = [{ role: 'dsh', phase: 'discuss', status: 'completed' }, { role: 'codex', phase: 'execute', status: 'failed' },
    { role: 'dsh', phase: 'review', status: 'skipped' }, { role: 'dsh', phase: 'revise', status: 'pending' }];
  assert.deepEqual(taskSteps({ stages, stageIndex: 1, status: 'failed' }).map(step => step.detail), ['已完成', '失败', '已跳过', '等待中']);
  assert.deepEqual(taskSteps({ stages: [] }), []);
  assert.deepEqual(taskSteps({ stages: [{ role: 'unknown', phase: 'execute' }, { role: 'codex', phase: 'unreported' }] }), []);
});

test('duration uses real task timestamps and missing or invalid times remain unknown', () => {
  const startedAt = '2026-10-25T10:00:00.000Z';
  assert.equal(elapsedLabel({ status: 'running', startedAt }, Date.parse(startedAt) + 134000), '02:14');
  assert.equal(elapsedLabel({ status: 'completed', startedAt, finishedAt: '2026-10-25T11:02:03.000Z' }), '01:02:03');
  assert.equal(elapsedLabel({ status: 'completed', startedAt }), '耗时未知');
  assert.equal(elapsedLabel({ status: 'running' }), '耗时未知');
  assert.equal(elapsedLabel({ status: 'completed', startedAt, finishedAt: '2026-10-24T10:00:00.000Z' }), '耗时未知');
  assert.equal(shortSessionId('019a-preview-session-very-long-value-7bc2'), '019a-preview…lue-7bc2');
});

test('terminal shell separates the chat composer from navigation and preserves independent routes', async () => {
  const html = await readFile(new URL('../src/desktop/ui/terminal.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../src/desktop/ui/terminal.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /contenteditable|name=["']message["']|id=["']composer/i);
  const conversation = html.split('id="page-conversation"')[1]?.split('<section')[0] || '';
  assert.doesNotMatch(conversation, /<textarea|<form/i);
  assert.doesNotMatch(script, /\.innerHTML\s*=|insertAdjacentHTML|send_group_msg|\.run\(/);
  assert.match(html.replaceAll('&#x27;',"'"), /script-src 'self'; style-src 'self'/);
  for(const page of ['bridge','soul','knowledge','lounge','tasks','memory','extensions','inbox','settings'])assert.ok(script.includes(page+":'"));
  assert.match(script,/r==='settings'/);
  assert.doesNotMatch(script,/qqTerminal|preferences|openQQ/);
  assert.doesNotMatch(html,/qqavatar|qqportrait|bootstrap.mjs/);
  assert.match(html,/src="terminal.mjs"/);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(ids.length, new Set(ids).size);
  for (const match of html.matchAll(/<use href="#([^"]+)"/g)) assert.ok(ids.includes(match[1]), 'SVG reference resolves: ' + match[1]);
});

test('approval actions expire locally and questions or missing expiry never become approval buttons', () => {
  const now = Date.parse('2026-10-26T00:00:00Z');
  const live = { code: 'abc123', type: 'approval', expiresAt: new Date(now + 61_000).toISOString() };
  assert.equal(approvalTiming(live.expiresAt, now).label, '剩余 01:01');
  assert.equal(approvalResponseAllowed(live, now), true);
  assert.equal(approvalResponseAllowed(live, now + 61_000), false);
  assert.equal(approvalTiming(live.expiresAt, now + 61_000).label, '已到期');
  assert.equal(approvalResponseAllowed({ ...live, type: 'question' }, now), false);
  assert.equal(approvalResponseAllowed({ ...live, expiresAt: undefined }, now), false);
  assert.equal(approvalResponseAllowed({ ...live, code: '' }, now), false);
  assert.equal(approvalTiming(now + 10_000, now).label, '剩余 00:10');
});

test('a runtime is shown as found only after a successful discovery with an actual path', () => {
  assert.deepEqual(runtimePresentation({ ok: true, path: 'C:\\Codex\\codex.exe' }), ['已找到程序', 'success']);
  assert.deepEqual(runtimePresentation({ ok: true }), ['尚未检测', 'neutral']);
  assert.deepEqual(runtimePresentation({ ok: false, detail: 'missing' }), ['尚未找到', 'warning']);
});

test('public discussion controls preserve independent turns and keep final execution behind current-plan confirmation', () => {
  const task = { id: 'guided', collaborationVersion: 3, status: 'awaiting-user', workflow: { state: 'awaiting-decision', roundLimit: 3, turnsCompleted: 4, guidanceRevision: 2 } };
  const context = { bridgeState: 'running', activeTaskId: null };
  assert.equal(workflowPresentation(task).progressLabel, '历史公开回复 4 次 · 不要求凑满轮数');
  assert.equal(workflowActionAllowed(task, 'continue', context), true);
  assert.equal(workflowActionAllowed(task, 'draft', context), true);
  assert.equal(workflowActionAllowed(task, 'execute', context), false);
  task.workflow.turnsCompleted = 6;
  assert.equal(workflowActionAllowed(task, 'continue', context), true);
  task.workflow.state = 'awaiting-plan-approval';
  task.workflow.draft = { id: 'plan-1', author: 'dsh', guidanceRevision: 2 };
  assert.equal(workflowActionAllowed(task, 'execute', context), true);
  task.workflow.guidanceRevision = 3;
  assert.equal(workflowActionAllowed(task, 'execute', context), false);
  task.workflow.draft.guidanceRevision = 3;
  task.workflow.draft.approvedAt = 'confirmed';
  assert.equal(workflowActionAllowed(task, 'execute', context), false);
  assert.equal(workflowActionAllowed(task, 'draft', { ...context, activeTaskId: 'another-task' }), false);
  assert.equal(workflowActionAllowed(task, 'guide', { ...context, bridgeState: 'stopped' }), false);
});

test('guidance and pause remain available during a discussion while drafting never grants implementation', () => {
  const task = { id: 'guided', collaborationVersion: 3, status: 'running', workflow: { state: 'discussing', roundLimit: 3, turnsCompleted: 1 } };
  const context = { bridgeState: 'running', activeTaskId: 'guided' };
  assert.equal(workflowActionAllowed(task, 'guide', context), true);
  assert.equal(workflowActionAllowed(task, 'pause', context), true);
  task.workflow.pauseRequested = true;
  assert.equal(workflowActionAllowed(task, 'pause', context), false);
  assert.equal(workflowActionAllowed(task, 'draft', context), false);
  task.workflow.state = 'drafting';
  assert.equal(workflowActionAllowed(task, 'guide', context), true);
  assert.equal(workflowActionAllowed(task, 'execute', context), false);
  assert.equal(agentInfo({ agents: { dsh: { access: 'read-only', phase: 'plan' } } }, 'dsh').accessLabel, '起草计划 · 只读');
  assert.equal(taskSteps({ stages: [{ role: 'dsh', phase: 'plan', status: 'completed' }] })[0].label, 'DSH 起草计划');
  assert.equal(workflowPresentation({ collaborationVersion: 2 }), null);
});
