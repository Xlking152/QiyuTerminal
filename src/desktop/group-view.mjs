import { readGroupStates } from '../sqlite-store.mjs';
import { projectViewFromState } from '../project-view.mjs';
import path from 'node:path';

const sameWorkspace = (left, right) => {
  if (typeof left !== 'string' || typeof right !== 'string' || !path.isAbsolute(left) || !path.isAbsolute(right)) return false;
  const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return canonical(left) === canonical(right);
};

/** Classify old generated topics for display only; never grant or delete data. */
function classifyWorkTopics(view, { groupId, workspace, grants }) {
  for (const topic of view.topics || []) {
    if (topic.origin === 'authorized-work' || !/^授权任务 [a-zA-Z0-9_-]{1,200}$/.test(topic.title || '')) continue;
    const linked = (view.tasks || []).some(task => task.mode === 'work' && task.topicId === topic.id &&
      /^grant:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(task.sourceMessageId || ''));
    const created = Date.parse(topic.createdAt);
    const matchedGrant = (grants || []).some(grant => String(grant.groupId) === String(groupId) &&
      grant.runId === 'grant:' + grant.id &&
      topic.title === '授权任务 ' + grant.taskId && sameWorkspace(workspace, grant.workspace) &&
      Number.isFinite(created) && created >= grant.createdAt && created <= grant.expiresAt);
    if (linked || matchedGrant) topic.origin = 'authorized-work';
  }
}

function recoverOfflineView(state) {
  for (const task of state.tasks || []) {
    if (task.status === 'running') {
      task.status = 'interrupted';
      task.error = '上次程序退出时任务尚未结束；不会自动重跑。';
      if (task.workflow) task.workflow.state = 'interrupted';
      for (const stage of task.stages || []) if (['running', 'waiting'].includes(stage.status)) stage.status = 'interrupted';
    }
    for (const agent of Object.values(task.agents || {})) if (['running', 'waiting'].includes(agent.status)) agent.status = 'interrupted';
    for (const output of task.outputs || []) if (output.delivery === 'pending') output.delivery = 'unknown';
  }
  for (const session of state.onebot?.sessionsInfo || []) if (['running', 'waiting'].includes(session.status)) session.status = 'interrupted';
  for (const message of state.onebot?.messages || []) if (message.delivery === 'pending') message.delivery = 'unknown';
  return state;
}

/** Merge only this group's scoped projects; no native session is resumed by reading. */
export function groupView(config, { groupId, now, activeTopicId, live, grants = [], recoverInterrupted = false } = {}) {
  const scopes = readGroupStates(config, { groupId, now });
  const views = scopes.map(({ projectId, state }) => {
    const view = projectViewFromState(recoverInterrupted ? recoverOfflineView(state) : state);
    classifyWorkTopics(view, { groupId, workspace: state.project?.workspace, grants });
    for (const message of view.messages) message.projectId=projectId;
    for (const task of view.tasks) { task.workspace = state.project?.workspace || null; task.projectId = projectId; }
    for (const artifact of view.artifacts) artifact.workspace = state.project?.workspace || null;
    return view;
  });
  if (live) {
    classifyWorkTopics(live, { groupId, workspace: live.workspace, grants });
    for (const message of live.messages || []) message.projectId ||= live.projectId;
    for (const task of live.tasks || []) { task.workspace ||= live.workspace || null; task.projectId ||= live.projectId; }
    for (const artifact of live.artifacts || []) artifact.workspace ||= live.workspace || null;
    views.unshift(live);
  }
  const unique = (rows, key) => [...new Map(rows.map(row => [key(row), row]).reverse()).values()];
  const topics = unique(views.flatMap(view => view.topics || []), row => row.id);
  const selected = topics.some(row => row.id === activeTopicId) ? activeTopicId : views[0]?.activeTopicId || topics[0]?.id || null;
  return { groupId, activeTopicId: selected, topics,
    messages: unique(views.flatMap(view => view.messages || []), row => row.id).sort((a, b) => String(a.time).localeCompare(String(b.time))),
    tasks: unique(views.flatMap(view => view.tasks || []), row => row.id).sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt))),
    sessions: unique(views.flatMap(view => view.sessions || []), row => `${row.role}:${row.sessionId}:${row.taskId || ''}`),
    artifacts: unique(views.flatMap(view => view.artifacts || []), row => row.id),
    taskRecordLog: unique(views.flatMap(view => view.taskRecordLog || []), row => `${row.projectId}:${row.taskId}`)
      .sort((a, b) => String(a.time).localeCompare(String(b.time))).slice(-100) };
}
