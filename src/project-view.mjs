import { MAX_WORKFLOW_STAGES, MAX_DISCUSSION_ROUNDS } from './collaboration-settings.mjs';
import { taskCompletionToken } from './task-completion.mjs';
import {describeTaskResume} from './task-resume.mjs';
import { qqAuthorMetadata } from './qq-identity.mjs';
import { publicQqSticker } from './qq-stickers.mjs';
import {taskTitle} from './task-title.mjs';

const ROLES = ['codex', 'dsh'];
const MODES = ['casual', 'work'];
const TYPES = new Set(['session', 'message', 'command', 'file', 'plan', 'usage', 'status']);
const text = (value, max = 6000) => typeof value === 'string' ? value.slice(0, max) : null;
const excerpt = (value, max = 6000) => typeof value === 'string' && value.length > max ? `${value.slice(0, max)}\n[显示摘录已截断]` : text(value, max);
const identifier = (value, max = 4096) => typeof value === 'string' && value.length <= max ? value : null;
const knownSource = value => ['runtime', 'configured'].includes(value) ? value : null;
const PHASES = ['discuss', 'plan', 'execute', 'review', 'revise','light'];
const WORKFLOW_STATES = ['discussing', 'awaiting-decision', 'drafting', 'awaiting-plan-approval', 'executing', 'reviewing', 'completed', 'interrupted','light-running','light-awaiting-input'];
const publicUsage = value => value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
  .filter(([key, amount]) => /^[\w]{1,50}$/.test(key) && Number.isFinite(amount)).slice(0, 24)) : null;

const modelFields = ['configuredModel', 'requestedModel', 'confirmedModel', 'model',
  'configuredReasoningEffort', 'requestedReasoningEffort', 'confirmedReasoningEffort', 'reasoningEffort'];
export function publicModelMetadata(value = {}) {
  const result = {};
  for (const key of modelFields) if (text(value[key], 500)) result[key] = text(value[key], 500);
  if (knownSource(value.modelSource)) result.modelSource = value.modelSource;
  if (['runtime', 'requested', 'configured', 'client-managed'].includes(value.reasoningEffortSource)) result.reasoningEffortSource = value.reasoningEffortSource;
  return result;
}
export function publicProvenance(value) {
  if (!value || typeof value !== 'object') return null;
  const result = { ...publicModelMetadata(value) };
  for (const key of ['role', 'groupId', 'topicId', 'scope', 'mode', 'access', 'phase', 'time', 'timezone', 'rulesRevision']) {
    if (text(value[key], 256)) result[key] = text(value[key], 256);
  }
  result.memories = (Array.isArray(value.memories) ? value.memories : []).slice(0, 100).map(note => ({
    author: text(note?.author, 32), id: identifier(note?.id, 256), version: Number.isSafeInteger(note?.version) ? note.version : null,
    scope: ['main', 'group', 'project', 'global'].includes(note?.scope) ? note.scope : null,
    personaCore:note?.personaCore===true,
  })).filter(note => note.id);
  result.references = (Array.isArray(value.references) ? value.references : []).slice(0, 100).map(note => ({
    author: text(note?.author, 32), id: identifier(note?.id, 256), version: Number.isSafeInteger(note?.version) ? note.version : null,
  })).filter(note => note.id);
  for(const field of ['soulRecords','summaryVersions'])result[field]=(Array.isArray(value[field])?value[field]:[]).filter(row=>text(row?.id,200)?.startsWith(value.role+'-')&&Number.isSafeInteger(row.version)).slice(0,40).map(row=>({id:identifier(row.id,200),version:row.version}));
  if(typeof value.retrievalTraceWarning==='string')result.retrievalTraceWarning=text(value.retrievalTraceWarning,100);
  if(/^retrieval-[a-f0-9-]{36}$/.test(value.retrievalTraceId||''))result.retrievalTraceId=value.retrievalTraceId;
  result.historySources=(Array.isArray(value.historySources)?value.historySources:[]).filter(row=>/^(?:arc-|private-arc-(?:codex|dsh)-)[a-f0-9]+$/.test(row?.id||'')).slice(0,40).map(row=>({id:identifier(row.id,200),fingerprint:text(row.fingerprint,64)}));
  result.profileCards=(Array.isArray(value.profileCards)?value.profileCards:[]).filter(row=>row?.role==='owner'||row?.role===value.role).slice(0,40).map(row=>({id:identifier(row.id,200),version:row.version,role:row.role,kind:text(row.kind,40)}));
  if(value.scope==='main'){
    for(const key of ['personalVersion','understandingVersion','understandingOmitted'])if(Number.isSafeInteger(value[key])&&value[key]>=0)result[key]=value[key];
    for(const key of ['personalTruncated','personalLegacy','personalBlocked','memoryTruncated'])result[key]=value[key]===true;
    const author=value.role==='codex'?'Codex':value.role==='dsh'?'DSH':null;
    result.understandings=(Array.isArray(value.understandings)?value.understandings:[]).filter(row=>row?.author===author&&text(row.id,200)?.startsWith(value.role+'-m')).slice(0,100).map(row=>({author,id:identifier(row.id,200),version:row.version,entryId:identifier(row.entryId,200),entryVersion:row.entryVersion,personaCore:row.personaCore===true}));
  }
  const states = Array.isArray(value.attachmentReadStates) ? value.attachmentReadStates : value.attachments;
  if (Array.isArray(states)) result.attachments = states.slice(0, 64).map(item => ({ id: identifier(item?.id, 256), status: text(item?.status, 100), reason: text(item?.detail || item?.reason, 500) }));
  return result;
}
function publicAttachment(value = {}) {
  const result = {};
  for (const key of ['id', 'groupId', 'messageId', 'type', 'status', 'readStatus', 'path', 'error', 'name', 'forwardId', 'originGroupId','generatedBy','origin','nativeItemId','stickerId']) {
    if (text(value[key], key === 'path' ? 4096 : 500)) result[key] = text(value[key], key === 'path' ? 4096 : 500);
  }
  if (!result.name && text(value.filename, 500)) result.name = text(value.filename, 500);
  if(value.sticker===true)result.sticker=true;
  const qqSticker = publicQqSticker(value.qqSticker);
  if(qqSticker)result.qqSticker=qqSticker;
  if(value.canReadOnDemand===true)result.canReadOnDemand=true;
  for (const key of ['size', 'createdAt', 'expiresAt']) if (Number.isFinite(value[key])) result[key] = value[key];
  if(text(value.sourceMediaId,200))result.sourceMediaId=text(value.sourceMediaId,200);
  if(Number.isFinite(value.videoTimestampSeconds))result.videoTimestampSeconds=value.videoTimestampSeconds;
  if(value.analysis&&['unread','partial','failed'].includes(value.analysis.status))result.analysis={status:value.analysis.status,detail:text(value.analysis.detail,600),
    frameIds:(Array.isArray(value.analysis.frameIds)?value.analysis.frameIds:[]).map(id=>text(id,200)).filter(Boolean).slice(0,8)};
  if (value.readStates && typeof value.readStates === 'object') result.readStates = Object.fromEntries(ROLES.filter(role => value.readStates[role]).map(role => {
    const state = typeof value.readStates[role] === 'string' ? { status: value.readStates[role] } : value.readStates[role];
    return [role, { status: ['submitted', 'unread', 'failed'].includes(state.status) ? state.status : 'unread', detail: text(state.detail || state.reason, 500) }];
  }));
  return result;
}
function publicContent(value = {}, depth = 0, budget = { nodes: 100 }) {
  if (!value || typeof value !== 'object' || depth > 4 || budget.nodes-- <= 0) return null;
  const result = {};
  for (const key of ['id', 'status', 'error', 'senderId', 'senderName', 'originGroupId', 'forwardId']) if (text(value[key], 500)) result[key] = text(value[key], 500);
  if (typeof value.text === 'string') result.text = excerpt(value.text, 24000);
  if (Number.isFinite(value.timestamp)) result.timestamp = value.timestamp;
  if (Array.isArray(value.unsupported)) result.unsupported = value.unsupported.slice(0, 30).map(item => text(item, 500)).filter(Boolean);
  if (value.truncated === true) result.truncated = true;
  if (Array.isArray(value.attachments)) result.attachments = value.attachments.slice(0, 20).map(publicAttachment);
  if (Array.isArray(value.forwards)) result.forwards = value.forwards.slice(0, 20).map(item => publicContent(item, depth + 1, budget)).filter(Boolean);
  if (Array.isArray(value.nodes)) result.nodes = value.nodes.slice(0, 80).map(item => publicContent(item, depth, budget)).filter(Boolean);
  return result;
}
export function publicMessageDetails(value = {}) {
  const history=value.historySource?.kind==='qq-history'?{kind:'qq-history',ingressRole:ROLES.includes(value.historySource.ingressRole)?value.historySource.ingressRole:null,
    groupId:identifier(value.historySource.groupId),projectId:identifier(value.historySource.projectId),messageId:identifier(value.historySource.messageId),detailsLoaded:value.historySource.detailsLoaded===true,
    importedAt:Number.isFinite(value.historySource.importedAt)?value.historySource.importedAt:null,archiveOnly:true}:null;
  return { ...qqAuthorMetadata(value), historySource:history, messageSeq:identifier(value.messageSeq), links: (Array.isArray(value.links) ? value.links : []).slice(0,2).map(link => ({ type: 'bilibili', id: text(link.id,20), url: /^https:\/\/www\.bilibili\.com\/video\/BV[0-9A-Za-z]{10}\/$/.test(link.url || '') ? link.url : null, title: text(link.title,300), status: text(link.status,40), detail: text(link.detail,600) })),
    attachments: (Array.isArray(value.attachments) ? value.attachments : []).slice(0, 20).map(publicAttachment),
    reply: publicContent(value.reply), forwards: (Array.isArray(value.forwards) ? value.forwards : []).slice(0, 20).map(item => publicContent(item)).filter(Boolean),
    contentStatus: value.contentStatus ? { truncated: value.contentStatus.truncated === true,
      unsupported: (Array.isArray(value.contentStatus.unsupported) ? value.contentStatus.unsupported : []).slice(0, 30).map(item => text(item, 500)).filter(Boolean) } : null,
    provenance: publicProvenance(value.provenance), ...publicModelMetadata(value) };
}

/** Keep only the provider's documented public fields, never raw frames/tool arguments. */
export function publicProviderEvent(event) {
  if (!event || !TYPES.has(event.type)) return null;
  const result = { type: event.type, ...publicModelMetadata(event) };
  for (const field of ['id', 'sessionId', 'model', 'configuredModel', 'status']) {
    const value = ['id', 'sessionId'].includes(field) ? identifier(event[field]) : text(event[field], 500);
    if (value !== null) result[field] = value;
  }
  if (knownSource(event.modelSource)) result.modelSource = event.modelSource;
  for (const [field, max] of [['text', 6000], ['command', 4000], ['path', 1500]]) {
    const value = field === 'path' ? identifier(event[field], 32_768) : excerpt(event[field], max);
    if (value !== null) result[field] = value;
  }
  if (Array.isArray(event.changes)) result.changes = event.changes.slice(0, 8).filter(change => change && identifier(change.path, 32_768) !== null)
    .map(change => ({ path: change.path, kind: text(change.kind, 100), diff: excerpt(change.diff, 6000) }));
  if (event.usage && typeof event.usage === 'object') result.usage = publicUsage(event.usage);
  return result;
}

function sessionRow(value = {}) {
  return {
    role: ROLES.includes(value.role) ? value.role : null,
    mode: MODES.includes(value.mode) ? value.mode : null,
    access: ['read-only', 'execute'].includes(value.access) ? value.access : null,
    phase: PHASES.includes(value.phase) ? value.phase : null,
    sessionId: identifier(value.sessionId), taskId: identifier(value.taskId), topicId: identifier(value.topicId),
    model: text(value.model, 500), modelSource: knownSource(value.modelSource), configuredModel: text(value.configuredModel, 500),
    ...publicModelMetadata(value),
    status: text(value.status, 100) || 'unknown',
    clientState: ['unverified', 'verified', 'native', 'terminal', 'unlinked'].includes(value.clientState) ? value.clientState
      : value.role === 'codex' ? 'unverified' : value.role === 'dsh' ? 'unlinked' : null,
  };
}

function eventRow(event) {
  const result = publicProviderEvent(event);
  if (!result) return null;
  return { ...result, role: ROLES.includes(event.role) ? event.role : null,
    time: text(event.time, 100), stageIndex: Number.isSafeInteger(event.stageIndex) ? event.stageIndex : null };
}

/** Pure read model: navigation cannot send QQ messages or invoke a provider. */
export function projectViewFromState(state = {}) {
  const room = state.onebot || {};
  const topics = (Array.isArray(room.topics) ? room.topics : []).map(topic => ({
    id: identifier(topic.id), title: text(topic.title, 120), createdAt: text(topic.createdAt, 100), updatedAt: text(topic.updatedAt, 100),
    ...(topic.origin === 'authorized-work' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(topic.grantId || '') ? { origin: 'authorized-work' } : {}),
  })).filter(topic => topic.id);
  const tasks = (Array.isArray(state.tasks) ? state.tasks : []).map(task => {
    const agents = Object.fromEntries(ROLES.filter(role => task.agents?.[role]).map(role => [role, sessionRow({ ...task.agents[role], role })]));
    return {
      id: identifier(task.id), title: taskTitle(task.title, 120) || taskTitle(task.prompt), prompt: excerpt(task.prompt, 24_000),
      titleSummary:task.titleSummary?{source:task.titleSummary.source==='assistant'?'assistant':'request-excerpt',role:ROLES.includes(task.titleSummary.role)?task.titleSummary.role:null,taskId:identifier(task.titleSummary.taskId),at:text(task.titleSummary.at,100)}:null,
      promptTruncated: typeof task.prompt === 'string' && task.prompt.length > 24_000,
      workItemId: identifier(task.workItemId || task.id), workItemTitle: taskTitle(task.workItemTitle, 120), continuedFrom: identifier(task.continuedFrom),
      projectId: identifier(state.project?.id, 64),
      entryId:identifier(task.entryId,100),entryVersion:Number(task.entryVersion)||null,workEntryError:excerpt(task.workEntryError,500),
      workEntryErrorCode:identifier(task.workEntryErrorCode,80),workEntryIds:(task.workEntryIds||[]).map(id=>identifier(id,100)).filter(Boolean).slice(0,12),
      lightResult:task.lightResult?{status:text(task.lightResult.status,50),detail:excerpt(task.lightResult.detail,1000),evidence:task.lightResult.evidence||null}:null,
      completionToken:task.mode==='work'?taskCompletionToken(task):null,
      resumeInfo:describeTaskResume(task,{tasks:state.tasks}),
      resume:task.resume?{sourceTaskId:identifier(task.resume.sourceTaskId,200),strategy:text(task.resume.strategy,40),label:text(task.resume.label,200),notice:text(task.resume.notice,500),confirmedAt:text(task.resume.confirmedAt,100)}:null,
      completion:task.completion?.kind==='user-confirmed'?{kind:'user-confirmed',source:'local-ui',confirmedAt:text(task.completion.confirmedAt,100),previousStatus:text(task.completion.previousStatus,100)}:null,
      ...(task.exchange ? { exchange: {
        version: 1, id: identifier(task.exchange.id,100), roundIndex: Number(task.exchange.roundIndex)||0,
        roundLimit: Number(task.exchange.roundLimit)||0, calls: Number(task.exchange.calls)||0,
        status:text(task.exchange.status,80), stopReason:text(task.exchange.stopReason,100),
        decisions:(task.exchange.decisions||[]).slice(-60).map(row=>({role:ROLES.includes(row.role)?row.role:null,round:Number(row.round)||0,action:text(row.action,20),sent:row.sent===true,error:text(row.error,200)})),
      } } : {}),
      mode: text(task.mode, 100), kind: text(task.kind, 100), roles: Array.isArray(task.roles) ? task.roles.filter(role => ROLES.includes(role)) : [],
      ...([2, 3].includes(task.collaborationVersion) ? { collaborationVersion: task.collaborationVersion } : {}),
      ...(Array.isArray(task.stages) ? { stages: task.stages.slice(0, MAX_WORKFLOW_STAGES).filter(stage => ROLES.includes(stage?.role) && PHASES.includes(stage.phase)).map(stage => ({
        role: stage.role, phase: stage.phase, goal: excerpt(stage.goal, 1000), status: text(stage.status, 100),
      })) } : {}),
      ...(task.collaborationVersion === 3 && task.workflow ? { workflow: {
        kind:task.workflow.kind==='light'?'light':'project',target:text(task.workflow.target,40),
        state: WORKFLOW_STATES.includes(task.workflow.state) ? task.workflow.state : 'interrupted',
        firstRole: ROLES.includes(task.workflow.firstRole) ? task.workflow.firstRole : null,
        pauseRequested: task.workflow.pauseRequested === true,
        roundLimit: Number.isInteger(task.workflow.roundLimit) && task.workflow.roundLimit >= 1 && task.workflow.roundLimit <= MAX_DISCUSSION_ROUNDS ? task.workflow.roundLimit : null,
        turnsCompleted: Number.isSafeInteger(task.workflow.turnsCompleted) && task.workflow.turnsCompleted >= 0 ? task.workflow.turnsCompleted : 0,
        roundsCompleted: Number.isSafeInteger(task.workflow.roundsCompleted) && task.workflow.roundsCompleted >= 0 ? task.workflow.roundsCompleted : null,
        guidanceRevision: Number.isSafeInteger(task.workflow.guidanceRevision) && task.workflow.guidanceRevision >= 0 ? task.workflow.guidanceRevision : 0,
        participants: (Array.isArray(task.workflow.participants) ? task.workflow.participants : []).filter(role => ROLES.includes(role)),
        reviewKind: ['self','cross'].includes(task.workflow.reviewKind) ? task.workflow.reviewKind : null,
        guidance: (Array.isArray(task.workflow.guidance) ? task.workflow.guidance : []).slice(-30).map(item => ({
          text: excerpt(item.text, 4000), time: text(item.time, 100), sourceMessageId: identifier(item.sourceMessageId),
        })),
        decision: task.workflow.decision ? { author: ROLES.includes(task.workflow.decision.author) ? task.workflow.decision.author : null,
          direction: excerpt(task.workflow.decision.direction, 6000), time: text(task.workflow.decision.time, 100) } : null,
        draft: task.workflow.draft ? { id: identifier(task.workflow.draft.id, 256), author: ROLES.includes(task.workflow.draft.author) ? task.workflow.draft.author : null,
          text: excerpt(task.workflow.draft.text, 24_000),publicScope:excerpt(task.workflow.draft.publicScope,6000), createdAt: text(task.workflow.draft.createdAt, 100),
          guidanceRevision: Number.isSafeInteger(task.workflow.draft.guidanceRevision) ? task.workflow.draft.guidanceRevision : null,
          executor: ROLES.includes(task.workflow.draft.executor) ? task.workflow.draft.executor : null,
          approvedAt: text(task.workflow.draft.approvedAt, 100),
        } : null,
      } } : {}),
      ...(task.collaborationVersion === 2 && task.collaboration ? { collaboration: {
        plan: task.collaboration.plan ? {
          id: identifier(task.collaboration.plan.id, 256), proposer: ROLES.includes(task.collaboration.plan.proposer) ? task.collaboration.plan.proposer : null,
          acceptedBy: Array.isArray(task.collaboration.plan.acceptedBy) ? [...new Set(task.collaboration.plan.acceptedBy.filter(role => ROLES.includes(role)))] : [],
          steps: (Array.isArray(task.collaboration.plan.steps) ? task.collaboration.plan.steps : []).slice(0, 2).filter(step => ROLES.includes(step?.role)).map(step => ({ role: step.role, goal: excerpt(step.goal, 1000) })),
        } : null,
        revisions: task.collaboration.revisions === 1 ? 1 : 0, fixes: task.collaboration.fixes === 1 ? 1 : 0,
        review: task.collaboration.review && ['pass', 'needs-fix', 'needs-user'].includes(task.collaboration.review.verdict) ? {
          verdict: task.collaboration.review.verdict, goal: excerpt(task.collaboration.review.goal, 1000),
        } : null,
      } } : {}),
      status: text(task.status, 100) || 'unknown', stage: text(task.stage, 300), stageIndex: Number.isSafeInteger(task.stageIndex) ? task.stageIndex : null, error: excerpt(task.error, 2000),
      failure:task.failure?.code==='DSH_OUTPUT_LIMIT'?{code:'DSH_OUTPUT_LIMIT',role:ROLES.includes(task.failure.role)?task.failure.role:null,phase:PHASES.includes(task.failure.phase)?task.failure.phase:null,nativeReason:'max-tokens',outputTokenLimit:Number.isSafeInteger(task.failure.outputTokenLimit)&&task.failure.outputTokenLimit>0?task.failure.outputTokenLimit:null}:null,
      startedAt: text(task.startedAt, 100), finishedAt: text(task.finishedAt, 100),
      topicId: identifier(task.topicId), sourceMessageId: identifier(task.sourceMessageId),
      handoff: task.handoff && typeof task.handoff === 'object' ? {
        target: excerpt(task.handoff.target, 2000), createdAt: text(task.handoff.createdAt, 100),
        sources: (Array.isArray(task.handoff.sources) ? task.handoff.sources : []).slice(-8).map(source => ({
          seq: Number.isSafeInteger(source.seq) ? source.seq : null, sourceMessageId: identifier(source.sourceMessageId),
          role: text(source.role, 100), text: excerpt(source.text, 900),
        })),
      } : null,
      outputs: (Array.isArray(task.outputs) ? task.outputs : []).map(output => ({
        role: ROLES.includes(output.role) ? output.role : null, text: excerpt(output.text, 24_000), usage: publicUsage(output.usage),
        stageIndex: Number.isSafeInteger(output.stageIndex) ? output.stageIndex : null,
        phase: PHASES.includes(output.phase) ? output.phase : null,
        access: ['read-only', 'execute'].includes(output.access) ? output.access : null,
        sessionId: identifier(output.sessionId), model: text(output.model, 500), modelSource: knownSource(output.modelSource),
        configuredModel: text(output.configuredModel, 500), messageId: identifier(output.messageId), delivery: text(output.delivery, 100) || 'unknown',
        ...publicMessageDetails(output),
      })),
      events: (Array.isArray(task.events) ? task.events : []).map(eventRow).filter(Boolean), agents,
    };
  });
  const rawMessages = Array.isArray(room.messages) ? room.messages : MODES.flatMap(mode =>
    (room.transcripts?.[mode] || []).map(row => ({ ...row, id: `legacy:${mode}:${row.seq}`, mode,
      delivery: row.role === 'user' ? 'received' : 'unknown' })));
  const messages = rawMessages.map(row => ({
    id: identifier(row.id), projectId: identifier(state.project?.id,64), role: text(row.role, 100), text: excerpt(row.text, 24_000), time: text(row.time, 100),
    mode: MODES.includes(row.mode) ? row.mode : null, taskId: identifier(row.taskId), topicId: identifier(row.topicId),
    sourceMessageId: identifier(row.sourceMessageId), delivery: text(row.delivery, 100) || 'unknown',
    ...publicMessageDetails(row),
  }));
  const sessions = (Array.isArray(room.sessionsInfo) ? room.sessionsInfo : []).map(sessionRow);
  const addLegacySessions = (modes, topicId = null) => {
    for (const mode of MODES) for (const role of ROLES) {
      const sessionId = modes?.[mode]?.[role];
      if (typeof sessionId !== 'string' || !sessionId || sessions.some(row => row.role === role && row.mode === mode && row.topicId === topicId && row.sessionId === sessionId)) continue;
      sessions.push(sessionRow({ role, mode, sessionId, topicId }));
    }
  };
  if (room.topicStates && typeof room.topicStates === 'object') {
    for (const [topicId, topic] of Object.entries(room.topicStates)) addLegacySessions(topic.sessions, topicId);
  } else addLegacySessions(room.sessions);
  const artifacts = new Map();
  for (const task of tasks) for (const event of task.events) {
    if (event.type !== 'file') continue;
    const changes = event.changes?.length ? event.changes : event.path ? [{ path: event.path }] : [];
    for (const change of changes) {
      const id = `${task.id}:${event.role || 'unknown'}:${change.path}`;
      const previous = artifacts.get(id);
      artifacts.set(id, { id, path: change.path, taskId: task.id, role: event.role, kind: change.kind || previous?.kind || null,
        diff: change.diff || previous?.diff || null, status: event.status || previous?.status || 'unknown' });
    }
  }
  const taskRecordLog = (Array.isArray(state.taskRecordLog) ? state.taskRecordLog : []).slice(-100).map(row => ({
    id: identifier(row.id), taskId: identifier(row.taskId), projectId: identifier(row.projectId || state.project?.id, 64),
    status: text(row.status, 100), summary: text(row.summary, 200), time: text(row.time || row.deletedAt, 100),
  }));
  return { topics, activeTopicId: identifier(room.activeTopicId), messages, tasks, sessions, taskRecordLog, artifacts: [...artifacts.values()] };
}
