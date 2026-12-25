import { randomBytes } from 'node:crypto';
import {stripSoulControls} from './soul-memory.mjs';
import { AutonomousExchange, stripExchangeControls,runIndependentExchange } from './autonomous-exchange.mjs';
import { stripCollaborationControl } from './collaboration-plan.mjs';
import { DEFAULT_DISCUSSION_ROUNDS, MAX_WORKFLOW_STAGES, MAX_PLAN_CHARACTERS, parseDiscussionRounds } from './collaboration-settings.mjs';
import { parseDiscussionReadiness } from './discussion-readiness.mjs';
import { closeTaskRecord, closeTaskSessions, isTaskTerminal } from './task-lifecycle.mjs';
import { replyMetadata } from './reply-metadata.mjs';
import { taskTimeoutError } from './task-timeout.mjs';
import { accountIssueFrom } from './account-issue.mjs';
import { messageMetadata } from './message-context.mjs';
import {lightTaskInstructions,lightTaskResult,naturalPlanResult} from './light-task.mjs';
import {parseWorkProposal,conversationalQuestion} from './work-entry.mjs';
import {wantsImageEdit} from './reply-media.mjs';
import {ensureTaskTitle} from './task-title.mjs';

const ROLES = ['codex', 'dsh'];
const name = role => role === 'codex' ? 'Codex' : 'DSH';
const bounded = (value, max = 8000) => String(value ?? '').slice(0, max);
const statesForGuidance = new Set(['discussing', 'awaiting-decision', 'drafting', 'awaiting-plan-approval']);

// An absent callback/binding must keep the legacy session fallback available.
export function usesManagedDshSession(coordinator, role, { mode, access, topicId }) {
  if (role !== 'dsh' || typeof coordinator.nativeCursor !== 'function') return false;
  return coordinator.nativeCursor({ role, mode, access, topicId: topicId || coordinator.room?.activeTopicId }) != null;
}

/** User-owned discussion and planning gates; assistant output never selects execution. */
export class GuidedWorkflow {
  constructor(coordinator, { discussionRounds = DEFAULT_DISCUSSION_ROUNDS } = {}) {
    this.coordinator = coordinator;
    this.discussionRounds = parseDiscussionRounds(discussionRounds);

    this.queuedDraft = null;
    this.pendingFollowup = null;
    this.focusedTaskId = null;
    this.focusedRole = null;
  }

  initialize(task, firstRole) {
    task.collaborationVersion = 3;
    task.stages = [];
    task.roles = [];
    task.workflow = { state: 'discussing', firstRole, participants: this.coordinator.groupRoles(), roundLimit: this.discussionRounds, turnsCompleted: 0,
      pauseRequested: false, guidanceRevision: 0, guidance: [], decision: null, draft: null };
  }

  task(taskId) {
    const c = this.coordinator;
    const task = c.store.state.tasks.find(item => item.id === taskId && c.inTopic(item));
    if (!task || task.collaborationVersion !== 3 || !task.workflow) throw new Error('该任务不属于当前主题的讨论与计划流程。');
    return task;
  }

  latest() {
    return this.coordinator.store.state.tasks.findLast(task => this.coordinator.inTopic(task) && task.collaborationVersion === 3 &&
      !isTaskTerminal(task) && task.workflow && statesForGuidance.has(task.workflow.state));
  }
  latestLight(){return this.coordinator.store.state.tasks.findLast(task=>this.coordinator.inTopic(task)&&task.workflow?.kind==='light'&&!isTaskTerminal(task)&&['light-awaiting-input','awaiting-decision'].includes(task.workflow.state));}
  continueLight(task,text,source,role){
    const c=this.coordinator;if(c.active)throw new Error('当前回合尚未结束。');
    if(role&&role!==task.workflow.firstRole)c.workEntries.reassignLight(task,role);
    task.workflow.guidanceRevision++;task.workflow.guidance.push({text,time:new Date(c.now()).toISOString(),sourceMessageId:String(source.id)});
    task.inputMedia=[...new Map([...(task.inputMedia||[]),...c.workSourceMedia(source,text)].map(row=>[row.id,row])).values()];
    c.append('work','user',text,{taskId:task.id,sourceMessageId:String(source.id),...messageMetadata(source)});c.save();
    return this.start(task,source,(signal,origin)=>this.runLight(task,signal,origin));
  }
  async runLight(task,signal,source){
    task.workflow.state='light-running';
    task.workflow.mediaInputMissing=task.workflow.target==='image'&&wantsImageEdit(task.prompt)&&!this.coordinator.attachmentsFor('work',task.workflow.firstRole,'read-only',task).some(row=>row.type==='image'&&row.status!=='unavailable');
    task.workflow.lightProfile='light-'+task.workflow.target+(task.workflow.mediaInputMissing?'-question':'');
    const result=await this.stage(task,task.workflow.firstRole,'light',signal,source,lightTaskInstructions(task.workflow.target)+(task.workflow.mediaInputMissing?'\n本机没有找到可提交的原图。本回合只澄清并请用户引用/补发原图，不生成替代画面，状态用needs-input。':''));
    const state=result.light?.status||'unavailable';task.lightResult=result.light;
    if(state==='needs-input'){this.hold(task,'light-awaiting-input','等待补充本次轻任务的资料或要求。');return;}
    if(state==='needs-project'){this.hold(task,'awaiting-decision','需要项目操作；等待你决定是否起草具体计划。');return;}
    task.status=state==='complete'?'completed':'failed';task.workflow.state=state==='complete'?'completed':'interrupted';task.stage=state==='complete'?(result.light.evidence?.video?'视频材料已处理，读取范围以附件记录为准。':'轻任务已处理；产物及发送状态已归档。'):'轻任务未完成：'+(result.light?.detail||'当前没有可核验的工具结果。');
    if(state!=='complete')task.error=result.light?.detail||'原生能力未接通或资料不足，没有自动重跑。';this.coordinator.save();
  }

  preferredAuthor(task) {
    const available = this.coordinator.groupRoles().filter(role => !task?.workflow?.participants?.length || task.workflow.participants.includes(role));
    return [task?.workflow?.draft?.author, task?.workflow?.decision?.author, task?.workflow?.firstRole].find(role => available.includes(role)) || available[0];
  }

  setDiscussionRounds(value) {
    const rounds = parseDiscussionRounds(value);
    this.discussionRounds = rounds;
    const task = this.latest();
    if (task && !this.coordinator.active && task.workflow.state === 'awaiting-decision') {
      task.workflow.roundLimit = rounds;
      this.coordinator.save();
    }
    return rounds;
  }

  source(task, source) {
    return { botRole: 'codex', userId: this.coordinator.ownerId, groupId: this.coordinator.groupId,
      topicId: task.topicId, ...(source || {}), taskId: task.id };
  }

  start(task, source, run) {
    const c = this.coordinator;
    if (c.active) throw new Error('当前有任务运行，请等待当前回复结束或先停止。');
    const controller = new AbortController();
    const active = { task, controller };
    c.active = active;
    task.status = 'running';
    delete task.finishedAt;
    delete task.error;
    c.save();
    const origin = this.source(task, source);
    c.job = this.run(task, controller, origin, run).finally(() => {
      if (c.active === active) {
        c.active = null;
        this.queuedDraft = null;
        this.pendingFollowup = null;
        this.focusedTaskId = null;
        this.focusedRole = null;
        // The final save happens before the live marker is cleared. Publish
        // again so the desktop does not keep showing a finished call as active.
        try { Promise.resolve(c.onChange?.()).catch(() => {}); } catch {}
        queueMicrotask(()=>{void c.drainCasual?.().catch(()=>{});});
        c.workEntries?.schedule(c.groupId);
      }
    });
    return { taskId: task.id, state: task.workflow.state };
  }

  async run(task, controller, source, operation) {
    const c = this.coordinator;
    // One continuous operation shares a wall-clock budget, including queueing,
    // native setup and approval waits. Execution plus review uses the work budget.
    const work = task.workflow.state === 'executing';
    const budget = work ? c.workTimeoutMs : c.timeoutMs;
    const timer = setTimeout(() => controller.abort(taskTimeoutError(budget, { work })), budget);
    try {
      await operation(controller.signal, source);
      await this.drainUserFollowups(task, controller.signal, source);
    }
    catch (error) {
      const signal = controller.signal;
      if (task.status !== 'stopped') {
        const accountBlocked = await c.handleAccountIssue(error, task, source);
        if (!accountBlocked) task.status = signal.aborted ? 'interrupted' : 'failed';
        task.workflow.state = 'interrupted';
        task.workflow.pauseRequested = false;
        if (task.stages[task.stageIndex]?.status === 'running') task.stages[task.stageIndex].status = task.status;
        if (!accountBlocked) task.error = String((signal.aborted ? signal.reason : error)?.message || '本阶段未完成。');
        const failedStage=task.stages[task.stageIndex],executionDone=failedStage?.phase==='review'&&task.stages.some(stage=>stage.phase==='execute'&&stage.status==='completed');
        task.stage = executionDone?'实施阶段已完成；'+name(failedStage.role)+' 的只读审阅未完成。'+task.error:failedStage?.role?`${name(failedStage.role)} ${{plan:'只读起草',review:'只读审阅',discuss:'只读讨论',execute:'实施',light:'轻任务处理'}[failedStage.phase]||'本阶段'}未完成：${task.error}`:task.error;
        if (!accountBlocked) await c.deliver(failedStage?.role||task.workflow.firstRole||'codex', `【终端提示】${task.stage}\n进度和已完成的操作已保存，本次不会自动重跑。`, source);
      }
    } finally {
      clearTimeout(timer);
      ensureTaskTitle(task,c.store.state.tasks);
      c.clearTaskPending(task.id);
      if(task.exchange?.status==='running'){task.exchange.status='finished';task.exchange.stopReason=controller.signal.aborted?'stopped':task.status==='failed'?'failed':'paused';}
      if (task.status !== 'running' && task.status !== 'stopped') task.finishedAt = new Date(c.now()).toISOString();
      c.save();
      if (!controller.signal.aborted) controller.abort(new Error('本阶段已结束。'));
    }
  }

  async drainUserFollowups(task, signal, source) {
    for (;;) {
      if (signal.aborted) throw signal.reason;
      const draft = this.queuedDraft;
      if (draft?.taskId === task.id) {
        this.queuedDraft = null;
        this.pendingFollowup = null;
        this.focusedTaskId = null;
        this.focusedRole = null;
        const latest = task.workflow.guidance.at(-1)?.text;
        const direction = latest && draft.guidanceRevision !== task.workflow.guidanceRevision
          ? `${draft.text}\n\n指定起草后用户又补充了要求；有冲突时以最新引导为准：\n${latest}` : draft.text;
        await this.draft(task, draft.role, direction, signal, draft.source || source);
        continue;
      }
      const followup = this.pendingFollowup;
      if (followup?.taskId !== task.id) return;
      this.pendingFollowup = null;
      await this.focusedReply(task, followup.role, signal, followup.source || source);
    }
  }

  respondToGuidance(task, source, role) {
    const c = this.coordinator;
    if (!statesForGuidance.has(task.workflow.state)) throw new Error('当前阶段不接受讨论引导。');
    const author = ROLES.includes(role) ? role : null;
    if (c.active) {
      if (c.active.task.id !== task.id) throw new Error('另一个任务正在运行，不能操作旧任务。');
      if (c.active.controller.signal.aborted) return { taskId: task.id, state: task.workflow.state, queued: false };
      // A live initial discussion already forwards guidance to the next speaker.
      // A finished discussion can still be delivering its last control notice.
      if (this.focusedTaskId === task.id || task.workflow.state === 'awaiting-decision' && task.stages.at(-1)?.phase === 'discuss') {
        this.pendingFollowup = { taskId: task.id, role: author, source: this.source(task, source), guidanceRevision: task.workflow.guidanceRevision };
        return { taskId: task.id, state: task.workflow.state, queued: true };
      }
      if (task.workflow.state === 'discussing') {
        this.pendingFollowup = {taskId:task.id,role:author,source:this.source(task,source),guidanceRevision:task.workflow.guidanceRevision};
        return {taskId:task.id,state:task.workflow.state,queued:true};
      }
      return { taskId: task.id, state: task.workflow.state, queued: false };
    }
    return this.start(task, source, (signal, origin) => this.focusedReply(task, author, signal, origin));
  }

  async focusedReply(task, role, signal, source) {
    this.focusedTaskId=task.id;this.focusedRole=role;
    return this.discuss(task,signal,source,{priority:role?[role]:[]});
  }

  async stage(task, role, phase, signal, source, instructions, {exchange,turn} = {}) {
    const c = this.coordinator;
    if (signal.aborted) throw signal.reason;
    await c.ensureGroupRole(role);
    if (signal.aborted) throw signal.reason;
    if (task.stages.length >= MAX_WORKFLOW_STAGES) throw new Error('本任务记录已到阶段上限，请建立新任务。');
    const access = phase === 'execute' ? 'execute' : 'read-only';
    const sessions = access === 'read-only' ? c.room.discussionSessions : c.room.sessions.work;
    const cursors = access === 'read-only' ? c.room.discussionCursors : c.room.cursors.work;
    const index = task.stages.length;
    task.status = 'running';
    delete task.finishedAt;
    const stage = { role, phase, status: 'running' };
    task.stages.push(stage); task.roles.push(role); task.stageIndex = index;
    task.stage = `${name(role)} ${{ discuss: '正在群里讨论', plan: '正在起草计划', execute: '正在执行已确认计划', review: '正在检查结果',light:'正在处理轻任务' }[phase]}`;
    c.beginTurn(task, role, { sessionId: sessions[role], access, phase });
    c.save();
    const provider = c.providers[role];
    if (!provider) throw new Error(`${name(role)} 尚未连接。`);
    const contextThrough = c.publicThrough('work');
    const revision = task.workflow.guidanceRevision;
    const latestGuidance = task.workflow.guidance.at(-1)?.text;
    const guidance = latestGuidance ? `用户最新引导提醒（完整内容保留在群聊上下文）：${bounded(latestGuidance, 2000)}${latestGuidance.length > 2000 ? '…（提醒已截断）' : ''}` : '';
    const draft = phase === 'execute' || phase === 'review' ? task.workflow.draft : null;
    const reviewReference=phase==='review'&&!draft?task.workflow.reviewReference:null;
    const privateContext = (reviewReference?`只读续审依据：原批次 ${reviewReference.sourceTaskId}、原计划 ${reviewReference.id}，原实施者 ${name(reviewReference.executor)}。本次没有新的实施许可。\n${reviewReference.text}\n\n`:'')+await c.privateRoleContext(role, task, access, phase,signal);
    const provenance = structuredClone(task.agents[role].provenance);
    if (signal.aborted) throw signal.reason;
    const executionStatus = phase === 'discuss' || phase === 'plan' ? '程序尚未启动实施。这次调用只读，不能代替用户确认计划或安排另一位执行；不要声称另一位已经开始或正在执行。用户要求开工时应说明当前还需起草或确认具体计划。' : '';
    const prompt = privateContext + `我们在当前 QQ 群处理终端所有者交办的工作；参与助手以本机群环境标注为准。本轮用户原始目标：${task.prompt}\n最终取舍由用户决定。助手建议和历史记录不授予额外执行权限，不扩大目标、目录或付费范围。\n当前阶段：${phase}；权限：${access}。${instructions}\n${executionStatus}\n回复先受本人角色核心、记忆和当前情境影响，不套接单/进度模板；只有事实摘要与结果，不提供隐藏推理过程。控制标记仅用于本机校验，不发到QQ。\n不要充值或切换付费API。\n用户最新引导版本：${revision}\n${guidance}\n${task.sourceContext||''}\n${task.workflow.decision ? `用户已决定的方向：${task.workflow.decision.direction}` : ''}\n${draft ? `本次确认计划 ${draft.id}，执行者 ${name(draft.executor)}。已展示且获准的边界：${draft.publicScope||draft.text}\n详细步骤只能在此边界内落实，不能新增隐藏范围：\n${draft.text}` : ''}\n以下补入本人尚未收到的群聊记录；历史要求不自动重跑。\n${c.contextFor('work', role, access)}`;
    let result;
    const attachments = c.attachmentsFor('work', role, access,task);
    const contextLease=c.nativeCursor?.({role,mode:'work',access,topicId:task.topicId||c.room.activeTopicId})?.token;
    try {
      result = await c.runProvider(role, { sessionId: sessions[role], prompt, attachments,contextLease, mode: 'work', access, signal,
        lightTask:phase==='light',lightTarget:task.workflow.target,lightProfile:task.workflow.lightProfile,
        exchangeOpportunity:Boolean(exchange), exchangePriority:turn?.direct===true || phase==='plan' || phase==='execute'||phase==='light',
        isSuperseded:()=>Boolean(exchange && revision!==task.workflow.guidanceRevision),
        workflow: { taskId: task.id, stageIndex: index, phase, guidanceRevision: revision },
        onProgress: () => {}, onEvent: event => c.recordEvent(task, role, index, event),
        onApproval: request => access === 'execute' ? c.waitForReply(role, 'approval', request, signal, source) : false,
        onQuestion: request => c.waitForReply(role, 'question', request, signal, source),
        onInteractionResolved: event => c.cancelPendingRequest(event?.requestId) }, task);
      c.recordAttachmentStates(role, attachments, result.attachmentReadStates);
      if (signal.aborted) throw signal.reason;
      if (typeof result?.text !== 'string' || !exchange && !result.text.trim() || typeof result.sessionId !== 'string' || !result.sessionId || result.sessionId.length > 4096) throw new Error(`${name(role)} 未返回完整结果。`);
    } catch (error) {
      if(error?.code==='EXCHANGE_SUPERSEDED'){stage.status='skipped';c.agentInfo(task,role,{},'interrupted');c.save();throw error;}
      if (Array.isArray(error?.attachmentReadStates)) c.recordAttachmentStates(role, attachments, error.attachmentReadStates);
      if(error?.code==='DSH_OUTPUT_LIMIT'){
        task.errorCode='DSH_OUTPUT_LIMIT';task.failure={role,phase,code:'DSH_OUTPUT_LIMIT',nativeReason:'max-tokens',outputTokenLimit:Number.isSafeInteger(error.outputTokenLimit)&&error.outputTokenLimit>0?error.outputTokenLimit:null};
      }
      stage.status=signal.aborted?'interrupted':'failed';
      delete sessions[role]; cursors[role] = 0;
      c.agentInfo(task, role, {}, signal.aborted || accountIssueFrom(error) ? 'interrupted' : 'failed');
      throw error;
    }
    const soulBlocks=(result.text.match(/```aichatroom-soul[^\r\n]*\r?\n[\s\S]*?```/gi)||[]).join('\n');
    result={...result,text:c.acceptTaskTitle(role,task,stripSoulControls(result.text),{sessionId:result.sessionId})};
    const reclassify=phase==='plan'&&task.entryId?parseWorkProposal(result.text):null;
    const switchToLight=reclassify?.proposal?.kind==='light'&&reclassify.proposal.goal===task.prompt;
    const answerOnly=switchToLight&&reclassify.proposal.target==='other'&&conversationalQuestion(task.prompt);
    const light=phase==='light'?lightTaskResult(result,task.workflow.target,{missingOriginal:task.workflow.mediaInputMissing}):null;
    const plan=phase==='plan'&&!switchToLight?naturalPlanResult(result.text):null;
    if(plan?.error)throw new Error(plan.error);
    if(plan&&c.contextPolicy){const safePlan=c.contextPolicy(plan.plan),safeScope=c.contextPolicy(plan.publicScope);if(safePlan==null||safeScope==null)throw new Error('计划未通过当前本机内容规则，未保存或启动实施。');plan.plan=safePlan;plan.publicScope=safeScope;}
    if(light?.error&&!light.text)result={...result,text:'【终端提示】'+light.detail};
    else if(light)result={...result,text:light.text||'【终端提示】本次没有可发布的轻任务结果。'};
    else if(plan)result={...result,text:plan.text};
    else if(switchToLight)result={...result,text:reclassify.text};
    if(switchToLight&&!answerOnly){
      // A routing decision is not a public reply. Transfer this opportunity
      // before publishing, so the light result cannot answer a second time.
      cursors[role]=contextThrough;c.commitNativeCursor(role,task,contextThrough,access);
      c.agentInfo(task,role,{...result,...replyMetadata(result,provenance),access,phase},'completed');
      stage.status='completed';stage.delivery='internal';c.save();
      return {text:result.text,sent:false,revision,reclassify:reclassify.proposal};
    }
    const readiness = parseDiscussionReadiness(result.text, { taskId: task.id, stageIndex: index, guidanceRevision: revision });
    const decision=exchange?exchange.parse(readiness.text,turn):null;
    if(decision?.error)c.recordEvent(task,role,index,{type:'status',id:`${task.id}:${index}:exchange-control`,status:'completed',text:decision.error});
    if(decision?.action==='silent') {
      if(soulBlocks)await c.processModelOutput(role,soulBlocks,task,source);
      if (!usesManagedDshSession(c, role, { mode: 'work', access, topicId: task.topicId })) sessions[role] = result.sessionId;
      cursors[role]=contextThrough;c.commitNativeCursor(role,task,contextThrough,access);
      c.agentInfo(task,role,{...result,...replyMetadata(result,provenance),access,phase},'completed');
      stage.status='completed';c.save();
      return {text:'',output:null,sent:false,revision,decision,readyForDecision:decision.readyForDecision||readiness.readyForDecision};
    }
    if(!exchange&&(!stripExchangeControls(readiness.text)||stripExchangeControls(readiness.text)==='[SILENT]'))throw new Error('本阶段没有返回可核对的公开正文，不会自动重跑。');
    const text = await c.processModelOutput(role, stripCollaborationControl(decision?decision.text:stripExchangeControls(readiness.text))+'\n'+soulBlocks, task, source);
    if(plan){
      // The fallback plan is the final public answer. Parsing an earlier copy
      // can otherwise retain private control blocks after they were removed
      // from the message, or let a hidden scope be confirmed by an old reply.
      const published=text.trim();
      if(!published||published.startsWith('【终端提示】'))throw Error('没有可确认的公开计划，请重新起草。');
      if(!plan.structured){
        plan.plan=published;
        plan.publicScope=published;
      }else{
        const checked=c.publicEventText?c.publicEventText(plan.plan):plan.plan;
        if(typeof checked!=='string'||checked.trim()!==plan.plan.trim()||!published.includes(plan.publicScope)){
          throw Error('技术计划与最终可见范围不一致，未生成可执行版本。');
        }
      }
      plan.text=published;
    }
    if (signal.aborted) throw signal.reason;
    if(!text.trim()&&!result.attachments?.length){
      if(!exchange)throw new Error('本阶段没有可核对的公开结果，未自动重跑。');
      decision.action='silent';decision.newInformation=false;
      if (!usesManagedDshSession(c, role, { mode: 'work', access, topicId: task.topicId })) sessions[role] = result.sessionId;
      cursors[role]=contextThrough;c.commitNativeCursor(role,task,contextThrough,access);stage.status='completed';
      c.agentInfo(task,role,{...result,...replyMetadata(result,provenance),access,phase},'completed');c.save();
      return {text:'',output:null,sent:false,revision,decision,readyForDecision:decision.readyForDecision||readiness.readyForDecision};
    }
    const metadata = replyMetadata(result, provenance);
    c.agentInfo(task, role, { ...result, ...metadata, access, phase }, 'completed');
    const output = { role, text, sessionId: result.sessionId, usage: result.usage ?? null, stageIndex: index, phase, access,
      ...metadata, delivery: 'pending' };
    task.outputs.push(output);
    const row = c.append('work', role, text, { taskId: task.id, sourceMessageId: task.sourceMessageId, delivery:'pending', ...structuredClone(metadata) });
    if (!usesManagedDshSession(c, role, { mode: 'work', access, topicId: task.topicId })) sessions[role] = result.sessionId;
    // Guidance arriving during a model call was not in its input. Keep it unread.
    cursors[role] = row.seq === contextThrough + 1 ? row.seq : contextThrough;
    c.commitNativeCursor(role, task, cursors[role], access);
    stage.status = 'completed';
    c.save();
    const sent = await c.deliver(role, text, source, { taskId: task.id,mode:'work', output, signal });
    if (signal.aborted) throw signal.reason;
    row.delivery=output.delivery || (sent?'sent':'failed');
    return { text, output, sent:sent && output.delivery!=='truncated', revision, decision,light,plan,answerOnly,reclassify:switchToLight&&!answerOnly?reclassify.proposal:null, readyForDecision: phase === 'discuss' && (decision?.readyForDecision||readiness.readyForDecision) };
  }

  hold(task, state, label) {
    task.workflow.state = state; task.workflow.pauseRequested = false;
    task.status = 'awaiting-user'; task.stage = label;
    this.coordinator.save();
  }

  startDiscussion(task, source, {priority=[]}={}) {
    task.workflow.state = 'discussing'; task.workflow.pauseRequested = false;
    return this.start(task, source, (signal, origin) => this.discuss(task, signal, origin,{priority}));
  }

  async discuss(task,signal,source,{priority=[]}={}){
    const c=this.coordinator,workflow=task.workflow;
    workflow.state='discussing';workflow.pauseRequested=false;
    const exchange=new AutonomousExchange({scope:{groupId:c.groupId,projectId:c.store.projectId||c.store.state.project?.id||'',topicId:task.topicId,mode:'work',generation:c.scopeGeneration??0},roles:c.groupRoles(),priority,sourceMessageIds:[task.sourceMessageId,...workflow.guidance.map(row=>row.sourceMessageId).filter(Boolean)],roundLimit:workflow.roundLimit,inputVersion:workflow.guidanceRevision});
    task.exchange=exchange.state;workflow.roundsCompleted=0;workflow.participants=[...exchange.state.participants];
    if(!workflow.participants.length)throw new Error('本群没有已确认可调用的助手。');
    let origin=source;
    await runIndependentExchange(exchange,{
      signal,roles:()=>c.groupRoles(),canContinue:()=>!workflow.pauseRequested,
      subscribe:wake=>{this.discussionWake=wake;return()=>{if(this.discussionWake===wake)this.discussionWake=null;};},
      refresh:()=>{
        if(workflow.guidanceRevision===exchange.state.inputVersion)return;
        const followup=this.pendingFollowup?.taskId===task.id?this.pendingFollowup:null;
        origin=followup?.source||this.discussionLatestSource||origin;
        exchange.addInput(workflow.guidance.map(row=>row.sourceMessageId).filter(Boolean),followup?.role?[followup.role]:this.discussionLatestPriority||[],workflow.guidanceRevision);
        c.save();
      },
      invoke:async turn=>{
        workflow.roundsCompleted=exchange.state.roundIndex;c.save();
        const result=await this.stage(task,turn.role,'discuss',signal,{...origin},'公开讨论用户目标，只作分析和必要的只读检查，不能自行定案、起草或实施。可以回应对方、保留分歧，也可以沉默。\n'+exchange.instructions(turn),{exchange,turn});
        workflow.turnsCompleted++;
        exchange.record(turn,{...result.decision,readyForDecision:result.readyForDecision},{sent:result.sent,outputId:result.output?.messageId});
        if(this.pendingFollowup?.taskId===task.id&&result.revision>=this.pendingFollowup.guidanceRevision&&(!this.pendingFollowup.role||this.pendingFollowup.role===turn.role))this.pendingFollowup=null;
        c.save();
      },
      onError:async(error,turn)=>{
        if(signal.aborted)return;
        const account=await c.handleAccountIssue(error,task,origin);
        if(account){task.accountIssues={...task.accountIssues,[turn.role]:task.accountIssue};task.status='running';}
        const message=account?'本人账号已暂停，等待终端所有者处理。':String(error?.message||'本轮讨论未完成').replace(/\s+/g,' ').slice(0,400);
        task.roleErrors={...task.roleErrors,[turn.role]:message};
        c.agentInfo(task,turn.role,{},'failed');const index=task.stages.findLastIndex(stage=>stage.role===turn.role&&stage.phase==='discuss');c.recordEvent(task,turn.role,Math.max(0,index),{type:'status',id:`${task.id}:${turn.role}:discussion-error`,status:'failed',text:message});
        exchange.record(turn,{action:'silent',newInformation:false,error:message},{sent:false});c.save();
      }
    });
    if(signal.aborted)throw signal.reason;
    if(Object.values(exchange.state.roleStops).includes('send-failed')){this.pendingFollowup=null;this.queuedDraft=null;throw new Error('有公开回复发送失败或不完整，已保存结果，不会自动重跑。');}
    if(this.queuedDraft?.taskId===task.id||this.pendingFollowup?.taskId===task.id)return;
    const reason=exchange.state.stopReason;
    this.hold(task,'awaiting-decision',reason==='round-limit'?'已到本人自动接话保护上限，等待你决定；可主动继续讨论。':reason==='membership-changed'?'本群参与者发生变化，讨论已停止，等待你决定。':'本段独立讨论已结束，等待你决定方向和起草者。');
  }

  async draft(task, role, direction, signal, source) {
    const workflow = task.workflow;
    workflow.state = 'drafting'; workflow.kind='project';workflow.pauseRequested = false; workflow.draft = null;
    workflow.decision = { author: role, direction, time: new Date(this.coordinator.now()).toISOString() };
    this.coordinator.save();
    const result = await this.stage(task, role, 'plan', signal, source,
      `用户已指定你起草计划。公开正文用本人风格自然说明准备改什么、影响哪里、需要用户决定什么，不套目标/范围/步骤/验收模板。末尾附不发到群里的 <qq-plan>{"plan":"供终端查看的完整技术计划，最多${MAX_PLAN_CHARACTERS}字","publicScope":"从公开正文原样摘取的具体改动与授权边界"}</qq-plan>。完整步骤不得超出公开范围；做不到清楚说明时请求用户在终端核对。只读起草，不实施、不说已开工。若你判断其实是无需项目写入的轻任务，可改为附 qq-work 标记：kind=light，goal严格原样使用本次原始目标，target如实填写，本机会核对后走轻任务，不要同时附qq-plan。写代码默认复杂工作。`);
    if (signal.aborted) throw signal.reason;
    if(result.answerOnly){task.mode='casual';task.kind='direct';task.status='completed';task.workflow.state='completed';task.stage='咨询已直接回复，未执行轻任务。';this.coordinator.workEntries.mark(task.entryId,'completed',{classification:'chat'});this.coordinator.save();return;}
    if(result.reclassify){this.coordinator.workEntries.reclassifyLight(task,role,result.reclassify.target);return this.runLight(task,signal,source);}
    if (result.revision !== workflow.guidanceRevision) {
      if (this.queuedDraft?.taskId === task.id) return;
      this.hold(task, 'awaiting-decision', '起草时收到新引导，旧稿不能执行，请重新指定起草。');
      await this.coordinator.deliver(role, `任务 ${task.id}\n起草期间收到新引导，本稿只供参考，不能执行。请在桌面终端按最新方向重新指定起草者。`, source);
      return;
    }
    if ((result.plan?.plan||result.text).length > MAX_PLAN_CHARACTERS || result.output.delivery === 'truncated') {
      this.hold(task, 'awaiting-decision', '计划超过可完整审核的长度，请指定起草者压缩计划后再确认。');
      await this.coordinator.deliver(role, `任务 ${task.id}\n计划超过完整投递范围（最多 ${MAX_PLAN_CHARACTERS} 个字符）或在 QQ 中被截断，不能进入确认执行。请在桌面终端要求起草者压缩成完整可审核的版本。`, source);
      return;
    }
    workflow.draft = { id: `draft-${randomBytes(6).toString('hex')}`, author: role, executor: role,
      text: result.plan?.plan||result.text,publicScope:result.plan?.publicScope||result.text, createdAt: new Date(this.coordinator.now()).toISOString(), guidanceRevision: result.revision };
    result.output.draftId = workflow.draft.id;
    this.hold(task, 'awaiting-plan-approval', '计划已起草，等待你确认后执行。');
    this.coordinator.workEntries?.bindPlan(this.coordinator,task,result.output);
  }

  addGuidance(task, text, source, role) {
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('引导内容需要 1 到 8000 个字符。');
    if (!statesForGuidance.has(task.workflow.state)) throw new Error('当前阶段不接受讨论引导。执行中需要改变方向时请先在终端停止。');
    const c = this.coordinator, workflow = task.workflow;
    workflow.guidanceRevision++;
    workflow.readyForDecision = {};
    workflow.guidance.push({ text: text.trim(), time: new Date(c.now()).toISOString(), sourceMessageId: source?.id == null ? null : String(source.id) });
    workflow.guidance = workflow.guidance.slice(-40);
    workflow.draft = null;
    if (workflow.state === 'awaiting-plan-approval') this.hold(task, 'awaiting-decision', '引导已更新，请按新方向重新起草计划。');
    c.append('work', 'user', text.trim(), { taskId: task.id, sourceMessageId: source?.id == null ? null : String(source.id), ...messageMetadata(source || {}),
      ...(source?.contextText ? { contextText: source.contextText } : {}), ...(source?.attachments ? { attachments: source.attachments } : {}),
      ...(source?.timestamp ? { time: new Date(source.timestamp).toISOString() } : {}) });
    c.save();this.discussionLatestSource=this.source(task,source);this.discussionLatestPriority=role?[role]:[...(source?c.selection(source).selected:[])];this.discussionWake?.();
  }

  async control({ taskId, action, role, text, draftId } = {}, source) {
    const c = this.coordinator, task = this.task(taskId), workflow = task.workflow;
    if (!['guide', 'pause', 'continue', 'draft', 'execute', 'end','light-input'].includes(action)) throw new Error('不支持的讨论或计划操作。');
    if (c.active && c.active.task.id !== task.id) throw new Error('另一个任务正在运行，不能操作旧任务。');
    if (action === 'end') {
      const changed = closeTaskRecord(task, { now: c.now() });
      if (changed) {
        this.pendingFollowup = null; this.queuedDraft = null;
        this.focusedTaskId = null; this.focusedRole = null;
        c.clearTaskPending(task.id);
        closeTaskSessions({ onebot: c.room }, task.id);
        c.active?.controller.abort(new Error('用户已结束本轮任务。'));
        c.save();
      }
      return { taskId, state: workflow.state, ended: changed, status: task.status };
    }
    if(task.completion?.kind==='user-confirmed')throw new Error('该总任务已由你确认完成，旧计划和审批不能恢复；如需续作，请使用“继续此总任务”建立新批次。');
    if (['stopped', 'cancelled', 'expired'].includes(task.status)) throw new Error('本轮任务已结束，旧计划和操作不能恢复；如需继续，请创建新任务。');
    if(action==='light-input'){
      if(task.workflow.kind!=='light'||task.workflow.state!=='light-awaiting-input'||typeof text!=='string'||!text.trim()||text.length>8000)throw new Error('当前轻任务不在等待补充，或内容无效。');
      return this.continueLight(task,text.trim(),this.source(task,{id:'ui-light-'+randomBytes(8).toString('hex'),timestamp:c.now(),...source}),role);
    }
    if (action === 'guide') { this.addGuidance(task, text, source,role); return { taskId, state: workflow.state }; }
    if (action === 'pause') {
      if (workflow.state !== 'discussing') throw new Error('当前不在公开讨论阶段。');
      this.pendingFollowup = null; this.queuedDraft = null;
      workflow.pauseRequested = true; c.save();this.discussionWake?.();
      return { taskId, state: workflow.state };
    }
    if (action === 'draft') {
      if (!ROLES.includes(role)) throw new Error('请选择 Codex 或 DSH 起草计划。');
      if (!c.groupRoles().includes(role)) throw new Error('该助手未确认在本群且在线，不能指定起草。');
      if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('请写明你决定的方向，最多 8000 个字符。');
      if (c.active) {
        const phase = task.stages.at(-1)?.phase;
        const canQueue = phase === 'discuss' && ['discussing', 'awaiting-decision'].includes(workflow.state) || phase === 'plan' && ['drafting', 'awaiting-decision'].includes(workflow.state);
        if (c.active.controller.signal.aborted || !canQueue) throw new Error('请等待当前回复完成，再重新指定起草。');
        workflow.participants = [...new Set([...(workflow.participants || c.groupRoles()), role])];
        workflow.pauseRequested = true;
        this.queuedDraft = { taskId, role, text: text.trim(), guidanceRevision: workflow.guidanceRevision, source: this.source(task, source) }; c.save();
        return { taskId, state: 'drafting', queued: true };
      }
      if (!['awaiting-decision', 'awaiting-plan-approval', 'completed', 'interrupted'].includes(workflow.state)) throw new Error('当前阶段不能起草计划。');
      workflow.participants = [...new Set([...(workflow.participants || c.groupRoles()), role])];
      workflow.state = 'drafting'; workflow.draft = null;
      return this.start(task, source, (signal, origin) => this.draft(task, role, text.trim(), signal, origin));
    }
    if (c.active) throw new Error('请等待当前回复完成，再继续讨论或确认执行。');
    if (action === 'continue') {
      if (!['awaiting-decision', 'interrupted'].includes(workflow.state)) throw new Error('请先处理当前计划，或补充引导后再继续讨论。');
      if(role!==undefined&&(!ROLES.includes(role)||!c.groupRoles().includes(role)))throw new Error('指定助手未确认在本群且在线。');
      workflow.roundLimit=this.discussionRounds;
      workflow.draft = null;
      if(!source?.id){
        // A local continue click is new human input, not a timer replay of old turns.
        if(workflow.state==='interrupted')workflow.state='awaiting-decision';
        this.addGuidance(task,'用户在本机终端主动要求继续讨论。仅补充新信息或分歧；没有必要补充时可以沉默，不复述旧结论，不自动起草或实施。',this.source(task,source));
      }
      return this.startDiscussion(task, source,{priority:role?[role]:[]});
    }
    const draft = workflow.draft;
    if (workflow.state !== 'awaiting-plan-approval' || !draft || typeof draftId !== 'string' || draft.id !== draftId || draft.approvedAt || draft.guidanceRevision !== workflow.guidanceRevision) throw new Error('计划已失效、已确认或与当前引导不一致，请核对最新计划编号。');
    const executor = role || draft.author;
    if (!ROLES.includes(executor)) throw new Error('请选择 Codex 或 DSH 执行。');
    await c.ensureGroupRole(executor);
    if (c.active || workflow.state !== 'awaiting-plan-approval' || workflow.draft !== draft || draft.approvedAt || draft.guidanceRevision !== workflow.guidanceRevision) throw new Error('计划或任务状态已改变，请重新核对当前计划。');
    draft.executor = executor; draft.approvedAt = new Date(c.now()).toISOString();
    workflow.participants = [...new Set([...(workflow.participants || c.groupRoles()), executor])];
    workflow.state = 'executing';
    return this.start(task, source, async (signal, origin) => {
      await this.stage(task, executor, 'execute', signal, origin, '用户已经确认上述确切版本计划。仅执行计划及用户目标范围内的工作，并验证结果。需要额外权限时等待本次审批。');
      if (signal.aborted) throw signal.reason;
      workflow.state = 'reviewing'; c.save();
      const reviewer = c.groupRoles().find(speaker => speaker !== executor && (workflow.participants || ROLES).includes(speaker)) || executor;
      workflow.reviewKind = reviewer === executor ? 'self' : 'cross';
      await this.stage(task, reviewer, 'review', signal, origin, `${reviewer === executor ? '本群当前只有你可调用，进行单助手只读自查，不称为另一位的交叉审阅。' : ''}只读检查实际实施结果与用户确认的计划，公开说明已验证项、问题与建议。不要自行修正或安排更多执行；最终取舍交给用户。`);
      if (signal.aborted) throw signal.reason;
      workflow.state = 'completed'; task.status = 'completed'; task.stage = workflow.reviewKind === 'self' ? '实施与单助手自查已完成，未进行双助手交叉审阅。' : '实施与交叉检查已完成，后续取舍由你决定。';
      c.save();
    });
  }
}
