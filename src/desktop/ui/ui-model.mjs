import {assistantName} from './assistant-names.mjs';
import { qqAuthor } from '../../qq-identity.mjs';
import { taskCanComplete } from '../../task-lifecycle.mjs';

export const ROLES = ['codex', 'dsh'];
export const roleName = role => ['codex','dsh'].includes(role) ? assistantName(role) : ({ user: '群成员', owner: '你', human: '群成员', system: '系统' }[role] || '未知来源');
export const asArray = value => Array.isArray(value) ? value : [];
export function maskedAccountId(value) {
  const number = typeof value === 'string' ? value.trim() : '';
  return /^[1-9]\d{4,}$/.test(number) ? `${number.slice(0, 2)}••••${number.slice(-2)}` : '尚未填写';
}
export function messageAuthor(message, ownerId) {
  if (!['user', 'owner', 'human'].includes(message.role)) {
    const role = ROLES.includes(message.role) ? message.role : 'system';
    return { role, label: roleName(role), title: roleName(role), avatar: role === 'codex' ? 'C' : role === 'dsh' ? 'D' : '·' };
  }
  const author = qqAuthor(message, ownerId), name = author.isOwner ? '你' : author.senderName || '群成员';
  const number = author.userId ? 'QQ ' + maskedAccountId(author.userId) : '身份未记录';
  let color = 0; for (const digit of author.userId || '') color = (color * 31 + Number(digit)) % 360;
  return { role: author.isOwner ? 'owner' : 'member', label: name + ' · ' + number,
    title: name + ' · ' + (author.userId ? 'QQ ' + author.userId : 'QQ 未记录，不推测身份'),
    avatar: author.isOwner ? '你' : [...(author.senderName || '群')][0], hue: author.userId ? color : 205 };
}
export const isRunning = task => ['running', 'inProgress', 'pending'].includes(task?.status);

/** Current-group evidence only; global QQ connectivity never grants membership. */
export function selectedGroupMembership(snapshot = {}) {
  if(snapshot.data?.selectedConversationId){const chat=(snapshot.data.privateConversations||[]).find(c=>c.id===snapshot.data.selectedConversationId);if(chat){const roles=Object.fromEntries(ROLES.map(role=>[role,{qqId:snapshot.settings?.[role+'Qq'],joined:role===chat.role,online:role===chat.role&&['online','verified','connected'].includes(snapshot.accounts?.[role]?.connectionState)}]));return {channel:'private',groupId:snapshot.data.selectedGroupId,roles,availableRoles:roles[chat.role].online?[chat.role]:[],ingressRole:chat.role};}}
  const groupId = String(snapshot.data?.selectedGroupId || snapshot.settings?.groupId || '');
  if (!/^[1-9]\d*$/.test(groupId)) return null;
  const group = asArray(snapshot.data?.runtime?.groups).find(row => String(row.id ?? row.groupId ?? '') === groupId);
  const membership = group?.membership;
  if (!membership || String(membership.groupId || '') !== groupId) return null;
  const roles = Object.fromEntries(ROLES.map(role => {
    const expected = String(snapshot.settings?.[role + 'Qq'] || ''), row = membership.roles?.[role];
    const bound = /^[1-9]\d*$/.test(expected) && String(row?.qqId || '') === expected;
    const joined = bound && typeof row.joined === 'boolean' ? row.joined : null;
    return [role, { qqId: expected || null, joined, online: joined === true && row.online === true,
      checkedAt: bound ? row.checkedAt || null : null }];
  }));
  return { ...membership, roles, availableRoles: ROLES.filter(role => roles[role].joined === true && roles[role].online) };
}

export function chatReadiness(snapshot = {}) {
  const bridge = snapshot.bridge?.state || 'stopped';
  const online = role => ['online', 'verified', 'connected'].includes(snapshot.accounts?.[role]?.connectionState);
  const pending = role => ['connecting', 'checking', 'reconnecting', 'verifying', 'pending'].includes(snapshot.accounts?.[role]?.connectionState) || ['starting', 'launching'].includes(snapshot.accounts?.[role]?.processState);
  const result = (label, kind, dot, detail, mirror, ready = false) => ({ label, kind, dot, detail, mirror, ready });
  if (snapshot.preview === true) return result('离线界面演示', 'warning', '', '离线界面示例，连接操作均已停用。', '离线界面演示 · 示例数据');
  if (bridge === 'starting') return result('中转启动中', 'pending', 'pending', '正在启动中转，启动完成且所选账号在线后才会回复。', '本地记录 · 中转启动中');
  if (bridge === 'stopping') return result('中转停止中', 'pending', 'pending', '正在停止中转，聊天即将暂停。', '本地记录 · 中转停止中');
  if (bridge === 'error') return result('中转需检查', 'error', 'error', '中转发生错误，聊天已暂停；请查看运行日志并重新启动。', '本地记录 · 聊天已暂停');
  if (bridge === 'running') {
    if (!online('codex')) return result(pending('codex') ? 'QQ入口连接中 · 已暂停' : 'QQ入口离线 · 已暂停', 'warning', 'pending', 'Codex 小号负责接收群消息，入口恢复在线前不会处理新消息。', '本地记录 · 聊天已暂停');
    if(snapshot.settings?.activeRoles?.length===1)return result('QQ聊天已就绪','success','online','当前为单助手模式。','正在同步 QQ 群记录',true);
    if (!online('dsh')) return result(pending('dsh') ? 'DSH连接中 · 已暂停' : 'DSH离线 · 已暂停', 'warning', 'pending', 'DSH 小号尚未在线，双账号聊天已暂停；请恢复 DSH 连接。', '本地记录 · 聊天已暂停');
    return result('QQ聊天已就绪', 'success', 'online', '两个小号在线，中转正在运行；可在 QQ 群里直接对话。', '正在同步 QQ 群记录', true);
  }
  if(snapshot.settings?.activeRoles?.length===1)return result(pending('codex')?'小号连接中':'中转未启动','warning','pending',online('codex')?'当前助手已连接，请启动中转。':'请先连接当前助手的小号。','本地记录 · 中转未启动');
  if (online('codex') && online('dsh')) return result('中转未启动', 'warning', 'pending', '小号在线，启动中转后才会回复。', '本地记录 · 中转未启动');
  if (snapshot.connectionStartup?.state === 'starting' || pending('codex') || pending('dsh')) return result('小号连接中', 'pending', 'pending', '正在连接小号；两个账号在线且中转运行后才会回复。', '本地记录 · 中转未启动');
  return result('中转未启动', 'warning', '', snapshot.configured ? '先连接两个小号，再启动中转，才能在 QQ 群里对话。' : '先保存项目与小号设置，再连接两个账号并启动中转。', '本地记录 · 中转未启动');
}

export function taskStopAllowed(task, { bridgeState = 'stopped', activeTaskId = null } = {}) {
  if (!task?.id || activeTaskId && activeTaskId !== task.id || ['starting', 'stopping'].includes(bridgeState)) return false;
  if (task.status === 'awaiting-user') return true;
  return bridgeState === 'running' && isRunning(task) && activeTaskId === task.id;
}

export function taskPresentation(status) {
  return ({ running: ['执行中', 'pending'], inProgress: ['执行中', 'pending'], pending: ['等待执行', 'pending'],
    completed: ['已完成', 'success'], failed: ['失败', 'error'], interrupted: ['已停止', 'warning'],
    cancelled: ['已取消', 'neutral'], stopped: ['已结束', 'neutral'], expired: ['已过期', 'neutral'], 'awaiting-user': ['等待你决定', 'warning'] })[status] || ['状态未知', 'neutral'];
}

export function taskCompletionAllowed(task,{bridgeState='stopped',activeTaskId=null,approvals=[]}={}){
  return taskCanComplete(task) && /^[a-f0-9]{64}$/.test(task.completionToken||'') && !activeTaskId && !approvals.length && !['starting','stopping'].includes(bridgeState);
}

const FINISHED_RECORDS = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'stopped', 'expired']);
const FAILED_RECORDS = new Set(['failed', 'interrupted', 'cancelled', 'stopped', 'expired']);
export function taskRecordDeletionAllowed(task, { activeTaskId = null, approvals = [] } = {}) {
  return Boolean(task?.id && FINISHED_RECORDS.has(task.status) && task.id !== activeTaskId &&
    !asArray(approvals).some(request => request.taskId === task.id));
}
export function compactableTaskRecords(tasks, context) {
  return asArray(tasks).filter(task => task.mode === 'work' && FAILED_RECORDS.has(task.status) && taskRecordDeletionAllowed(task, context));
}

export function viewData(state = {}, options = {}) {
  const view = state.projectView || {};
  const topics = asArray(view.topics);
  const activeTopicId = view.activeTopicId || null;
  const allMessages = asArray(view.messages);
  const messageTopicId = Object.hasOwn(options, 'messageTopicId') ? options.messageTopicId : activeTopicId;
  return { topics, chatTopics: topics.filter(topic => topic.origin !== 'authorized-work'), activeTopicId, topic: topics.find(topic => topic.id === activeTopicId),
    messageTopicId, messages: messageTopicId ? allMessages.filter(item => (item.topicId || 'default') === messageTopicId) : allMessages,
    tasks: asArray(view.tasks), sessions: asArray(view.sessions), artifacts: asArray(view.artifacts), taskRecordLog: asArray(view.taskRecordLog) };
}

export function selectedTask(data, requestedId) {
  const explicit = data.tasks.find(task => task.id === requestedId);
  if (explicit) return explicit;
  const relevant = data.activeTopicId ? data.tasks.filter(task => task.topicId === data.activeTopicId) : data.tasks;
  return relevant.findLast(isRunning) || relevant.at(-1) || null;
}

const phaseLabels = { discuss: '讨论', plan: '起草计划', execute: '实施', review: '审阅', revise: '修正',light:'轻任务处理' };
const recordedStages = task => Array.isArray(task?.stages) ? task.stages : null;

export function taskSteps(task) {
  if (!task) return [];
  if(task.mode==='casual' && task.exchange) {
    const exchange=task.exchange,failed=FAILED_RECORDS.has(task.status);
    return [{label:'自主交流',state:failed?'failed':isRunning(task)?'current':'complete',
      detail:exchange.scheduling==='independent'?`${Object.entries(exchange.roleCalls||{}).map(([role,count])=>`${roleName(role)} ${count}/${exchange.roundLimit}`).join(' · ')} · ${isRunning(task)?'各自判断':'本段已收束'}`:`${exchange.roundIndex || 0} / ${exchange.roundLimit || 8} 轮 · ${isRunning(task)?'可发言或沉默':'本段已收束'}`}];
  }
  const stages = recordedStages(task);
  if (stages) {
    const index = Number.isSafeInteger(task.stageIndex) && task.stageIndex >= 0 ? task.stageIndex : null;
    return stages.flatMap((stage, position) => {
      if (!ROLES.includes(stage?.role) || !phaseLabels[stage?.phase]) return [];
      const label = `${roleName(stage.role)} ${phaseLabels[stage.phase]}`;
      if (stage.status === 'completed') return [{ label, state: 'complete', detail: '已完成' }];
      if (stage.status === 'skipped') return [{ label, state: '', detail: '已跳过' }];
      if (['failed', 'interrupted', 'cancelled'].includes(stage.status)) return [{ label, state: 'failed', detail: taskPresentation(stage.status)[0] }];
      if (stage.status === 'waiting') return [{ label, state: 'current', detail: '等待回应' }];
      if (stage.status === 'pending') return [{ label, state: '', detail: '等待中' }];
      if (task.status === 'completed') return [{ label, state: 'complete', detail: '已完成' }];
      if (index === null) return [{ label, state: '', detail: '待报告' }];
      if (position < index) return [{ label, state: 'complete', detail: '已完成' }];
      if (position === index) return [{ label, state: isRunning(task) ? 'current' : 'failed', detail: isRunning(task) ? '进行中' : taskPresentation(task.status)[0] }];
      return [{ label, state: '', detail: '等待中' }];
    });
  }
  // Retain recorded order for legacy tasks; it does not assign current work roles.
  const cooperative = task.kind === 'cooperate';
  const labels = cooperative ? [`${roleName('dsh')} 提案`, `${roleName('codex')} 实施`, `${roleName('dsh')} 审阅`] :
    asArray(task.roles).filter(role => ROLES.includes(role)).map(role => `${roleName(role)} ${task.mode === 'casual' ? '回复' : '处理'}`);
  const index = Number.isSafeInteger(task.stageIndex) && task.stageIndex >= 0 ? task.stageIndex : null;
  return labels.map((label, position) => {
    if (task.status === 'completed') return { label, state: 'complete', detail: '已完成' };
    if (index === null) return { label, state: '', detail: '待报告' };
    if (position < index) return { label, state: 'complete', detail: '已完成' };
    if (position === index) return { label, state: isRunning(task) ? 'current' : 'failed', detail: isRunning(task) ? '进行中' : taskPresentation(task.status)[0] };
    return { label, state: '', detail: '等待中' };
  });
}

export function agentInfo(task, role, sessions = []) {
  const row = task?.agents?.[role] || (task?.id ? sessions.findLast(item => item.role === role && item.taskId === task.id) : null) || {};
  const runtimeModel = row.modelSource === 'runtime' && typeof row.model === 'string' && row.model ? row.model : null;
  const configuredModel = row.configuredModel || (row.modelSource === 'configured' ? row.model : null);
  return { ...row, role, runtimeModel, configuredModel: configuredModel || null,
    sourceLabel: runtimeModel ? '模型来源：运行时回传' : row.modelSource === 'configured' ? '模型来源：本机配置' : '模型来源：未知',
    sessionId: row.sessionId || null,
    accessLabel: row.access === 'execute' ? '实施 · 项目内可写' : row.access === 'read-only'
      ? row.mode === 'casual' ? '闲聊 · 只读' : row.phase === 'review' ? '审阅 · 只读' : row.phase === 'discuss' ? '讨论 · 只读' : row.phase === 'plan' ? '起草计划 · 只读' : row.phase==='light'?'轻任务 · 媒体/只读':'本回合只读'
      : null,
    clientLabel: row.clientState === 'terminal' ? '客户端会话：终端独立'
      : role === 'dsh'
      ? row.clientState === 'verified' ? '客户端会话：DSH 原生已验证'
        : row.clientState === 'native' ? '客户端会话：DSH 原生（待你确认）'
        : row.clientState === 'unverified' ? '客户端会话：DSH 原生（待验证）'
        : '客户端会话：尚未关联'
      : row.clientState === 'verified' ? '客户端会话：已验证' : '客户端会话：待验证' };
}

export function agentPresentation(task, role, info = {}) {
  if (!task) return ['等待任务', 'neutral'];
  const stages = recordedStages(task);
  if (!asArray(task.roles).includes(role) && !stages?.some(stage => stage?.role === role) && !task.agents?.[role]) return ['未参与此任务', 'neutral'];
  if (stages && isRunning(task)) {
    const index = Number.isSafeInteger(task.stageIndex) && task.stageIndex >= 0 ? task.stageIndex : null;
    if (index === null) return ['阶段待报告', 'neutral'];
    const current = stages[index];
    if (current?.role === role && phaseLabels[current.phase]) {
      if (info.status === 'waiting' || current.status === 'waiting') return ['等待你回应', 'warning'];
      return [`正在${phaseLabels[current.phase]}`, 'pending'];
    }
    const next = stages.slice(index + 1).find(stage => stage?.role === role && phaseLabels[stage.phase] && !['completed', 'skipped'].includes(stage.status));
    if (next) return [`等待${phaseLabels[next.phase]}`, 'neutral'];
    return stages.slice(0, index).some(stage => stage?.role === role) ? ['本轮阶段已完成', 'neutral'] : ['等待分工', 'neutral'];
  }
  if (task.kind === 'cooperate' && isRunning(task) && Number.isSafeInteger(task.stageIndex)) {
    if (role === 'dsh') return task.stageIndex === 0 ? ['正在提案', 'pending'] : task.stageIndex === 1 ? ['等待审阅', 'pending'] : ['正在审阅', 'pending'];
    return task.stageIndex === 0 ? ['等待实施', 'neutral'] : task.stageIndex === 1 ? ['正在实施', 'success'] : ['实施已完成', 'neutral'];
  }
  return info.status && info.status !== 'unknown' ? taskPresentation(info.status) : ['状态待报告', 'neutral'];
}

export function elapsedLabel(task, now = Date.now()) {
  const started = Date.parse(task?.startedAt || '');
  const ended = task?.finishedAt ? Date.parse(task.finishedAt) : isRunning(task) ? now : NaN;
  if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) return '耗时未知';
  const seconds = Math.floor((ended - started) / 1000);
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, '0'));
  if (seconds >= 3600) parts.unshift(String(Math.floor(seconds / 3600)).padStart(2, '0'));
  return parts.join(':');
}

export function shortSessionId(value) {
  if (typeof value !== 'string' || !value) return '尚未记录';
  return value.length > 25 ? value.slice(0, 12) + '…' + value.slice(-8) : value;
}

export function approvalTiming(value, now = Date.now()) {
  const expires = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(expires)) return { expired: false, known: false, label: '有效期未知' };
  if (expires <= now) return { expired: true, known: true, label: '已到期' };
  const seconds = Math.ceil((expires - now) / 1000);
  const minutes = Math.floor(seconds / 60);
  return { expired: false, known: true, label: '剩余 ' + String(minutes).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0') };
}

export function approvalResponseAllowed(request, now = Date.now()) {
  const timing = approvalTiming(request?.expiresAt, now);
  return request?.type === 'approval' && typeof request.code === 'string' && Boolean(request.code) && timing.known && !timing.expired;
}

export function runtimePresentation(value = {}) {
  if (value.ok === true && typeof value.path === 'string' && value.path) return ['已找到程序', 'success'];
  if (value.ok === false) return ['尚未找到', 'warning'];
  return ['尚未检测', 'neutral'];
}

export function workflowPresentation(task) {
  const workflow = task?.workflow;
  if (!workflow || task.collaborationVersion !== 3) return null;
  const labels = {
    'light-running':['正在处理轻任务','pending'],'light-awaiting-input':['等你补充资料或要求','warning'],
    discussing: ['在群里公开讨论', 'pending'], 'awaiting-decision': ['由你决定下一步', 'warning'],
    drafting: ['正在起草计划', 'pending'], 'awaiting-plan-approval': ['计划等待你确认', 'warning'],
    executing: ['按已确认计划执行', 'pending'], reviewing: ['交叉检查结果', 'pending'],
    completed: ['本轮已完成', 'success'], interrupted: ['本轮已停止', 'neutral'],
    stopped: ['本轮已结束', 'neutral'], cancelled: ['本轮已取消', 'neutral'],
    failed: ['本轮失败', 'error'], expired: ['本轮已过期', 'neutral'],
  };
  const effectiveState = FINISHED_RECORDS.has(task.status) ? task.status : workflow.state;
  const roundLimit = Number.isSafeInteger(workflow.roundLimit) && workflow.roundLimit > 0 ? workflow.roundLimit : null;
  const turnsCompleted = Number.isSafeInteger(workflow.turnsCompleted) && workflow.turnsCompleted >= 0 ? workflow.turnsCompleted : 0;
  const draft = workflow.draft;
  const currentDraft = !FINISHED_RECORDS.has(task.status) && Boolean(draft?.id && draft.guidanceRevision === workflow.guidanceRevision && !draft.approvedAt);
  return { ...workflow, state: effectiveState, label: effectiveState === 'reviewing' && workflow.reviewKind === 'self' ? '单助手只读自查' : labels[effectiveState]?.[0] || '阶段待确认', kind: labels[effectiveState]?.[1] || 'neutral',
    ...(workflow.kind==='light'&&effectiveState==='completed'?{label:'轻任务已处理',kind:'success'}:{}),
    ...(task.completion?.kind==='user-confirmed'?{label:'你已确认完成',kind:'success'}:{}),
    workKind:workflow.kind==='light'?'light':'project',roundLimit, turnsCompleted, currentDraft, totalTurns: roundLimit,
    progressCompleted: Number.isSafeInteger(workflow.roundsCompleted) ? workflow.roundsCompleted : 0,
    progressLabel:workflow.kind==='light'?'按本次请求直接处理，不要求正式计划':Number.isSafeInteger(workflow.roundsCompleted) ? `自主交流 ${workflow.roundsCompleted} / ${roundLimit} 轮 · 防循环保护` : `历史公开回复 ${turnsCompleted} 次 · 不要求凑满轮数`,
  };
}

export function workflowActionAllowed(task, action, { bridgeState = 'stopped', activeTaskId = null } = {}) {
  const workflow = workflowPresentation(task);
  if (!workflow || bridgeState !== 'running' || activeTaskId && activeTaskId !== task.id || FINISHED_RECORDS.has(task.status)) return false;
  const idle = !activeTaskId;
  if(action==='light-input')return idle&&workflow.workKind==='light'&&workflow.state==='light-awaiting-input';
  if(action==='upgrade')return idle&&workflow.workKind==='light'&&workflow.state==='awaiting-decision';
  if (action === 'guide') return ['discussing', 'awaiting-decision', 'drafting', 'awaiting-plan-approval'].includes(workflow.state);
  if (action === 'pause') return workflow.state === 'discussing' && !workflow.pauseRequested;
  if (action === 'continue') return idle && ['awaiting-decision','interrupted'].includes(workflow.state);
  if (action === 'draft') return idle && ['awaiting-decision', 'awaiting-plan-approval'].includes(workflow.state);
  if (action === 'execute') return idle && workflow.state === 'awaiting-plan-approval' && workflow.currentDraft;
  return false;
}

export function eventText(event = {}) {
  if (typeof event.text === 'string' && event.text) return event.text;
  if (event.type === 'command') return event.command ? `命令：${event.command}` : '命令状态已更新';
  if (event.type === 'file') return event.path || asArray(event.changes).map(change => change.path).filter(Boolean).join('、') || '文件状态已更新';
  if (event.type === 'session') return event.sessionId ? '运行会话已记录' : '会话信息已更新';
  if (event.type === 'usage') return '用量信息已报告';
  if (event.type === 'status') return event.status || '运行状态已更新';
  if (event.type === 'plan') return '执行计划已更新';
  return '公开事件已更新';
}

export function scrollPositionAfterUpdate({ scrollTop, scrollHeight, clientHeight }, nextHeight, { follow = false, forceBottom = false } = {}) {
  const wasAtBottom = scrollHeight - scrollTop - clientHeight <= 70;
  return forceBottom || (follow && wasAtBottom) ? Math.max(0, nextHeight - clientHeight) : scrollTop;
}
