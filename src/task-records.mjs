const TERMINAL = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'stopped', 'expired']);
const FAILED = new Set(['failed', 'interrupted', 'cancelled', 'stopped', 'expired']);
const PROTECTED = new Set(['running', 'waiting', 'pending', 'queued', 'awaiting-user', 'awaiting-approval']);
const labels = { completed: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消', stopped: '已停止', expired: '已过期' };
const time = value => typeof value === 'number' ? value : Date.parse(value || '');

export function taskRecordExpired(task, now = Date.now()) {
  return [task?._expiresAt, task?.expiresAt].some(value => Number.isFinite(time(value)) && time(value) <= now);
}
export function taskRecordCanDelete(task, now = Date.now()) {
  return Boolean(task && !PROTECTED.has(task.status) && (TERMINAL.has(task.status) || taskRecordExpired(task, now)));
}
export function failedTaskRecord(task, now = Date.now()) {
  return task?.mode === 'work' && taskRecordCanDelete(task, now) && (FAILED.has(task.status) || taskRecordExpired(task, now));
}
export function compactTaskRecord(task, { projectId, now = Date.now() } = {}) {
  const completedStages = Array.isArray(task.stages) ? task.stages.filter(stage => stage.status === 'completed').length : (task.outputs || []).length;
  const status = labels[task.status] ? task.status : 'expired';
  return { id: task.id, taskId: task.id, projectId, status, completedStages,
    deletedAt: new Date(now).toISOString(),
    summary: Array.from(`任务 ${task.id} · ${labels[status]}；记录了 ${completedStages} 个完成阶段，详细执行记录已清理。`).slice(0, 200).join('') };
}

function resetNative(room) {
  room.sessions = { casual: {}, work: {} };
  room.cursors = { casual: { codex: 0, dsh: 0 }, work: { codex: 0, dsh: 0 } };
  room.discussionSessions = {}; room.discussionCursors = { codex: 0, dsh: 0 };
  room.contextVersions = {};
}

/** Keep human messages, remove deleted task observations without replacing room objects. */
export function filterTaskRecords(state, tombstones, { revision = 0, log = [] } = {}) {
  const deleted = new Set(tombstones.map(row => row.task_id));
  const sources = new Set(tombstones.map(row => row.source_message_id).filter(Boolean));
  const related = row => deleted.has(String(row?.taskId || '')) || sources.has(String(row?.sourceMessageId || ''));
  const removeChat = row => row?.role !== 'user' && related(row);
  const stale = revision > 0 && state.taskRecordRevision !== revision;
  state.tasks = (state.tasks || []).filter(task => !deleted.has(String(task.id)));
  for (const task of state.tasks) if (Array.isArray(task.handoff?.sources)) task.handoff.sources = task.handoff.sources.filter(row => !removeChat(row));
  const clean = room => {
    if (!room || typeof room !== 'object') return;
    if (Array.isArray(room.messages)) room.messages = room.messages.filter(row => !removeChat(row));
    for (const mode of ['casual', 'work']) if (Array.isArray(room.transcripts?.[mode])) room.transcripts[mode] = room.transcripts[mode].filter(row => !removeChat(row));
    if (Array.isArray(room.sessionsInfo)) room.sessionsInfo = room.sessionsInfo.filter(row => !deleted.has(String(row.taskId || '')));
    if (stale) resetNative(room);
  };
  clean(state.onebot);
  for (const room of Object.values(state.onebot?.topicStates || {})) clean(room);
  if (stale) state.sessions = {};
  state.taskRecordRevision = revision;
  state.taskRecordLog = log;
  return state;
}
