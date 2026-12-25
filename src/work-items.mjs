import {taskTitle} from './task-title.mjs';

/** Logical work items group immutable execution batch ids; they grant no permissions. */
export const workItemId = task => task?.workItemId || task?.id;
export function attachWorkItem(task, parent) {
  if (task.mode !== 'work') return task;
  task.workItemId = workItemId(parent) || task.id;
  task.workItemTitle = taskTitle(parent?.workItemTitle || parent?.title || task.title || task.prompt || '工作任务', 120);
  if(parent?.workItemTitleSummary?.source==='assistant'){
    task.title=task.workItemTitle;task.titleSummary={...parent.workItemTitleSummary};task.workItemTitleSummary={...parent.workItemTitleSummary};
  }
  if (parent) task.continuedFrom = parent.id;
  return task;
}
export function groupWorkItems(tasks = []) {
  const groups = new Map();
  for (const task of tasks.filter(task => task.mode === 'work')) {
    const id = workItemId(task);
    if (!groups.has(id)) groups.set(id, { id, title: taskTitle(task.workItemTitle || task.title || task.prompt || '工作任务', 120), attempts: [] });
    groups.get(id).attempts.push(task);
  }
  for (const group of groups.values()) {
    group.attempts.sort((a,b) => (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0));
    group.latest = group.attempts.at(-1);
  }
  return [...groups.values()];
}
export function mergeWorkItems(state, ids, targetId) {
  const selected = state.tasks.filter(task => ids.includes(task.id));
  const target = selected.find(task => task.id === targetId);
  if (!target || selected.length !== new Set(ids).size || selected.some(task => task.mode !== 'work')) throw new Error('请选择同群、同项目的工作批次和一个主任务。');
  const sources = new Set(selected.map(workItemId));
  const members = state.tasks.filter(task => task.mode === 'work' && sources.has(workItemId(task)));
  if (members.some(task => ['running','queued','waiting','pending','awaiting-user','awaiting-approval'].includes(task.status))) throw new Error('归并范围仍有运行或审批中的批次，请先停止或等待。');
  const id = workItemId(target), title = taskTitle(target.workItemTitle || target.title || target.prompt, 120);
  for (const task of members) { task.workItemId = id; task.workItemTitle = title;
    if(target.workItemTitleSummary?.source==='assistant')task.workItemTitleSummary={...target.workItemTitleSummary};else delete task.workItemTitleSummary;
  }
  return { id, batches: members.length };
}
