import {privateRole} from './private-controls.mjs';
import {SqliteScopedStore} from '../sqlite-store.mjs';
import path from 'node:path';
import { acquireRuntimeLock } from '../runtime-lock.mjs';
import { createProjectStore, projectDescriptor } from '../project-storage.mjs';
import { createScopedStore, readGroupStates } from '../sqlite-store.mjs';
import { closeTaskRecord, closeTaskSessions, taskCanEnd, taskCanComplete, completeTaskRecord, isTaskTerminal } from '../task-lifecycle.mjs';
import { taskCompletionToken } from '../task-completion.mjs';
import { workItemId, groupWorkItems } from '../work-items.mjs';
import { applicationServices } from './data-controls.mjs';

const id = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\r\n\0]/.test(value);
const topic = value => value || null;

/** End the displayed, owned task, including a saved plan without a live bridge. */
export function stopTask(backend,input){return changeTask(backend,input,false);}
export function completeTask(backend,input){return changeTask(backend,input,true);}

async function changeTask(backend, input, complete) {
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) throw new Error('任务操作格式无效。');
  if(complete && (!input || !/^[a-f0-9]{64}$/.test(input.completionToken||'') || !Number.isSafeInteger(input.groupGeneration)))throw new Error('请从当前任务卡片确认完成，先刷新任务内容。');
  if (backend.disposed || ['starting', 'stopping'].includes(backend.state.bridge.state)) throw new Error('中转正在启动或停止，请稍后再结束任务。');
  const config = backend.libraryConfig?.()??backend.configured();
  const groupId = backend.selectedGroupId || config.onebot.groupId;
  const services = applicationServices(backend, config);
  const group = services.data.getGroup(groupId);
  if (!group) throw new Error('所选群不属于本机配置。');
  if(complete && input.groupGeneration!==group.generation)throw new Error('群资料代次已改变，请刷新任务后再确认完成。');
  if (input && input.groupId !== groupId) throw new Error('所选群已改变，请重新查看任务。');
  backend.updateProjectView();
  const view = backend.state.projectView;
  if (input && (!id(input.taskId) || !/^[a-f0-9]{20}$/.test(input.projectId || '') ||
      !(input.topicId === null || typeof input.topicId === 'string'))) throw new Error('请指定要结束的任务及其群、项目和话题。');
  if (input && Object.hasOwn(input, 'viewTopicId') && topic(input.viewTopicId) !== topic(view.activeTopicId)) throw new Error('所选话题已改变，请重新查看任务。');
  const candidate = input
    ? view.tasks.find(task => task.id === input.taskId && (task.projectId || backend.state.project?.id) === input.projectId)
    : view.tasks.find(task => task.id === backend.state.bridge.task?.id) || view.tasks.findLast(task => taskCanEnd(task) && topic(task.topicId) === topic(view.activeTopicId));
  if (!candidate) {
    if (input) throw new Error('任务已移除或不属于当前群和项目，请刷新列表。');
    backend.log('当前没有运行或等待决定的任务。'); return backend.getState();
  }
  if (input && topic(input.topicId) !== topic(candidate.topicId)) throw new Error('任务话题不匹配，请重新查看任务。');
  const projectId = input?.projectId || candidate.projectId || backend.state.project?.id;
  const mainProject = projectDescriptor(config);
  if (group.kind === 'main' && projectId !== mainProject.id) throw new Error('所选项目已改变，请重新查看任务。');
  const scope = group.kind === 'main' ? null : readGroupStates(config, { groupId, now: backend.now }).find(row => row.projectId === projectId);
  const workspace = group.kind === 'main' ? config.workspace : scope?.state.project?.workspace;
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || projectDescriptor({ ...config, workspace }).id !== projectId) throw new Error('任务的工作目录关联无效。');
  const scopedConfig = { ...config, workspace, onebot: { ...config.onebot, groupId } };
  const runtime = backend.room?.groupRuntime;
  const privateId=backend.selectedConversationId,privateOwner=privateRole(config,privateId);
  const bindings = privateOwner ? [runtime?.privateChats?.get(privateId)].filter(Boolean) : group.kind === 'main'
    ? [{ store: backend.store || backend.room?.coordinator?.store, coordinator: backend.room?.coordinator }]
    : [runtime?.works?.get(groupId), runtime?.chats?.get(groupId)].filter(Boolean);
  const binding = bindings.find(row => row.store && !row.store.closed && (privateOwner?row.store.conversationId===privateId:row.store.groupId===groupId) && row.store.projectId === projectId);
  // Only this bridge or a successfully held shared lock can own record writes.
  const lock = backend.room ? null : acquireRuntimeLock(path.join(config.dataDir, 'bridge.lock'));
  let store = binding?.store, ownsStore = false;
  try {
    if (!store) {
      store = privateOwner ? new SqliteScopedStore({...scopedConfig,conversationId:privateId},{kind:'private',privateRole:privateOwner,generation:group.generation,now:backend.now}) : group.kind === 'main' ? createProjectStore(scopedConfig) : createScopedStore(scopedConfig, {
        groupId, kind: group.kind, generation: group.generation, retentionDays: group.retentionDays, now: backend.now,
      });
      ownsStore = true;
    }
    const task = store.state.tasks.find(row => row.id === candidate.id);
    if (!task || topic(task.topicId) !== topic(candidate.topicId)) throw new Error('任务记录已变化，请刷新后重试。');
    const coordinator = binding?.coordinator;
    if(complete){
      if(!privateOwner&&store.generation!==group.generation)throw new Error('群资料已更新，请刷新任务后重试。');
      const item=groupWorkItems(store.state.tasks).find(item=>item.id===workItemId(task));
      if(!item || item.latest.id!==task.id)throw new Error('已有更新的工作批次，请核对总任务最新结果再确认完成。');
      const liveBindings=bindings.filter(row=>row.store && !row.store.closed && row.store.projectId===projectId);
      if(liveBindings.some(row=>row.active || row.coordinator?.active || row.coordinator?.casualActive || row.coordinator?.getPendingRequests?.().length))throw new Error('该项目仍在运行或等待操作审批，请先停止或处理完，再确认完成。');
      if(task.completion?.kind==='user-confirmed' && task.completion.requestToken===input.completionToken)return backend.getState();
      if(taskCompletionToken(task)!==input.completionToken)throw new Error('任务内容或阶段已变化，请刷新并核对最新结果后再确认完成。');
      if(!taskCanComplete(task) || item.attempts.some(row=>['running','inProgress','pending','waiting','awaiting-approval'].includes(row.status)))throw new Error('任务仍在运行、已过期或状态未知，请先结束运行并刷新。');
      completeTaskRecord(task,{now:backend.now(),requestToken:input.completionToken});
      for(const member of item.attempts){
        if(member!==task && closeTaskRecord(member,{now:backend.now()}))member.stage='你已确认此总任务完成，本批次已收尾；历史记录与产物保留。';
        closeTaskSessions(store.state,member.id);coordinator?.clearTaskPending?.(member.id);
        if(coordinator?.guided){
          const guided=coordinator.guided;
          if(guided.pendingFollowup?.taskId===member.id)guided.pendingFollowup=null;
          if(guided.queuedDraft?.taskId===member.id)guided.queuedDraft=null;
          if(guided.focusedTaskId===member.id){guided.focusedTaskId=null;guided.focusedRole=null;}
        }
      }
      if(coordinator)coordinator.save();else store.save();
      for(const topicId of new Set(item.attempts.map(member=>member.topicId||'default')))services.terminal?.invalidate({groupId,projectId,mode:'work',topicId});
      if(group.kind!=='main'){
        for(const grant of services.data.listGrants())if(grant.groupId===groupId && grant.status==='consumed' &&
          item.attempts.some(member=>member.sourceMessageId===grant.runId) && projectDescriptor({...config,workspace:grant.workspace}).id===projectId)services.data.finishGrant(grant.id);
        const work=runtime?.works?.get(groupId);if(work?.store===store)await runtime.finishWorkIfDone(work);
      }
      backend.log(`任务 ${task.id}：你已确认总任务完成；已有阶段与产物保留，旧审批不再使用。`);
      return backend.getState();
    }
    if (isTaskTerminal(task)) return backend.getState();
    if (!taskCanEnd(task)) throw new Error('任务状态尚未确认，请刷新后重试。');
    if (coordinator?.active && coordinator.active.task.id !== task.id && coordinator?.casualActive?.task.id!==task.id) throw new Error('另一个任务正在运行，不能将它当作此任务停止。');
    if (binding && binding === runtime?.chats?.get(groupId) && binding.active) {
      if (binding.activeTask?.id !== task.id || !runtime.stopChatTask?.({ groupId, projectId, taskId: task.id })) {
        throw new Error('该群当前聊天任务已改变，请刷新后重试。');
      }
    } else if (task.collaborationVersion === 3 && coordinator?.guided && coordinator.inTopic(task)) {
      if (group.kind !== 'main' && backend.room?.controlGroup) {
        await backend.room.controlGroup({ action: 'workflow', groupId, workflow: { taskId: task.id, action: 'end' } });
      } else await coordinator.controlWorkflow({ taskId: task.id, action: 'end' });
    } else if (coordinator?.casualActive?.task.id === task.id) {
      coordinator.stopCasual(task.id);closeTaskRecord(task,{now:backend.now()});closeTaskSessions(store.state,task.id);coordinator.save();
    } else if (coordinator?.active?.task.id === task.id) {
      coordinator.stop();
      closeTaskRecord(task, { now: backend.now() }); closeTaskSessions(store.state, task.id);
      coordinator.clearTaskPending?.(task.id); coordinator.save();
    }
    else {
      closeTaskRecord(task, { now: backend.now() });
      closeTaskSessions(store.state, task.id);
      if (coordinator) coordinator.save(); else store.save();
    }
    // A finished external run cannot reuse its consumed grant; quota stays used.
    if (group.kind !== 'main' && isTaskTerminal(task)) for (const grant of services.data.listGrants()) {
      if (grant.groupId === groupId && grant.status === 'consumed' && grant.runId === task.sourceMessageId &&
          projectDescriptor({ ...config, workspace: grant.workspace }).id === projectId) services.data.finishGrant(grant.id);
    }
    backend.log(`任务 ${task.id}：已结束本轮任务；已有记录和项目文件保留。`);
  } finally { if (ownsStore) store?.close(); lock?.release(); }
  return backend.getState();
}
