const TERMINAL = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'stopped', 'expired']);
const ENDABLE = new Set(['running', 'inProgress', 'pending', 'awaiting-user']);
const ACTIVE = new Set(['running', 'inProgress', 'pending', 'waiting', 'starting']);

export const isTaskTerminal = task => TERMINAL.has(task?.status);
export const taskCanEnd = task => Boolean(task?.id && ENDABLE.has(task.status));
export const taskCanComplete = task => Boolean(task?.id && task.mode==='work' &&
  ['awaiting-user','completed','failed','interrupted','stopped','cancelled'].includes(task.status) && task.completion?.kind!=='user-confirmed');

/** Owner acceptance closes the goal; it does not fabricate execution or review. */
export function completeTaskRecord(task, { now=Date.now(), requestToken }={}) {
  if(!taskCanComplete(task))return false;
  const at=new Date(now).toISOString();
  task.completion={kind:'user-confirmed',source:'local-ui',confirmedAt:at,previousStatus:task.status,
    previousWorkflowState:task.workflow?.state||null,previousFinishedAt:task.finishedAt||null,requestToken};
  task.status='completed';task.finishedAt=at;
  task.stage='你已确认本总任务完成，已有讨论、计划、记录与产物保留。';
  if(task.workflow){task.workflow.state='completed';task.workflow.pauseRequested=false;task.workflow.readyForDecision={};}
  if(task.exchange){task.exchange.status='finished';task.exchange.stopReason='user-confirmed-complete';}
  for(const stage of task.stages||[])if(ACTIVE.has(stage.status))stage.status='interrupted';
  for(const agent of Object.values(task.agents||{}))if(ACTIVE.has(agent.status))agent.status='interrupted';
  return true;
}

/** End one owned record; callers must validate scope and stop its live runtime. */
export function closeTaskRecord(task, { now = Date.now() } = {}) {
  if (!taskCanEnd(task)) return false;
  task.status = 'stopped';
  task.stage = '用户已结束本轮任务，已有记录与产物保留。';
  task.finishedAt = new Date(now).toISOString();
  if (task.workflow) {
    task.workflow.state = 'interrupted';
    task.workflow.pauseRequested = false;
    task.workflow.draft = null;
    task.workflow.readyForDecision = {};
  }
  for (const stage of task.stages || []) if (ACTIVE.has(stage.status)) stage.status = 'interrupted';
  for (const agent of Object.values(task.agents || {})) if (ACTIVE.has(agent.status)) agent.status = 'interrupted';
  for (const session of Array.isArray(task.sessions) ? task.sessions : []) if (ACTIVE.has(session.status)) session.status = 'interrupted';
  return true;
}

/** Only this task's local observations, never another native client's history. */
export function closeTaskSessions(state, taskId) {
  let changed = 0;
  const room = state?.onebot;
  for (const scope of [room, ...Object.values(room?.topicStates || {})]) {
    for (const session of scope?.sessionsInfo || []) if (session.taskId === taskId && ACTIVE.has(session.status)) {
      session.status = 'interrupted'; changed++;
    }
  }
  return changed;
}
