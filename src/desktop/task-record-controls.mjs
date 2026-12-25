import {privateRole} from './private-controls.mjs';
import {SqliteScopedStore} from '../sqlite-store.mjs';
import {qqAuthorMetadata} from '../qq-identity.mjs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { acquireRuntimeLock } from '../runtime-lock.mjs';
import { createProjectStore, projectDescriptor } from '../project-storage.mjs';
import { createScopedStore, readGroupStates } from '../sqlite-store.mjs';
import { applicationServices } from './data-controls.mjs';
import { mergeWorkItems } from '../work-items.mjs';
import { cleanupCandidates, removeConfirmedArtifact } from '../task-artifact-cleanup.mjs';
import { resetChatContexts } from '../chat-records.mjs';
import {invalidateConversationArchive} from '../conversation-archive.mjs';
import {manageTaskResume} from './task-resume-controls.mjs';

const TERMINAL = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'stopped', 'expired']);
const COMPACTABLE = new Set(['failed', 'interrupted', 'cancelled', 'stopped', 'expired']);

/** All inputs come from the local UI; project paths are resolved from owned records. */
export async function manageTaskRecords(backend, input = {}) {
  if(['preview-resume','resume'].includes(input.action))return manageTaskResume(backend,input);
  const config = input.action==='continue'||!backend.libraryConfig?backend.configured():backend.libraryConfig();
  if (!['delete', 'compact-failed', 'merge', 'continue', 'preview-purge', 'purge-logs', 'preview-chat-cleanup', 'delete-chat-records'].includes(input.action)) throw new Error('不支持的任务记录操作。');
  const selectedGroup = backend.selectedGroupId || config.onebot.groupId;
  const groupId = String(input.groupId || selectedGroup);
  if (groupId !== selectedGroup) throw new Error('所选群已改变，请重新查看任务并确认。');
  const data = applicationServices(backend, config).data;
  const group = data.getGroup(groupId);
  if (!group) throw new Error('该群不属于本机配置。');
  const privateId=backend.selectedConversationId,privateOwner=privateRole(config,privateId);
  const currentProject = projectDescriptor(config);
  if (input.action === 'continue') {
    if (input.projectId && input.projectId !== currentProject.id) throw new Error('所选项目已改变，请重新查看总任务。');
    if (group.kind !== 'main') throw new Error('外群续作需要重新申请和授权新批次；不能复用已消耗授权，完成后可归入原总任务。');
    if (!backend.room?.coordinator) throw new Error('请先启动中转，再继续总任务。');
    await (privateOwner?backend.room.privateChats.byId(privateId).coordinator:backend.room.coordinator).continueWorkItem(String(input.taskId || ''), undefined, String(input.text || ''), input.role);
    return backend.getState();
  }
  const projectId = String(input.projectId || currentProject.id);
  if (!/^[a-f0-9]{20}$/.test(projectId)) throw new Error('任务项目编号无效。');
  if (group.kind === 'main' && projectId !== currentProject.id) throw new Error('所选项目已改变，请重新查看任务并确认。');
  const preview = input.action === 'purge-logs' ? backend.taskPurgePreviews?.get(input.previewId) : null;
  if (input.action === 'purge-logs' && (!preview || preview.groupId !== groupId || preview.conversationId!==(privateId||null)||preview.projectId !== projectId ||
    backend.now()-preview.at > 5*60_000 || input.confirm !== true)) throw new Error('清理预览已失效，请重新预览并确认。');
  const ids = preview?.taskIds || (input.action === 'delete' ? [input.taskId] : input.taskIds);
  const chatAction=['preview-chat-cleanup','delete-chat-records'].includes(input.action);
  if (!chatAction && (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => typeof id !== 'string' || !id || id.length > 200))) {
    throw new Error('请选择当前列表中要清理的任务，单次最多100项。');
  }
  const taskIds = [...new Set(ids || [])];
  const scopes = privateOwner?[]:readGroupStates(config, { groupId, now: backend.now });
  const scope = scopes.find(item => item.projectId === projectId);
  if (!scope && group.kind !== 'main') throw new Error('找不到该群的项目执行记录。');
  const workspace = group.kind === 'main' ? config.workspace : scope.state.project?.workspace;
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || projectDescriptor({ ...config, workspace }).id !== projectId) {
    throw new Error('任务的工作目录关联无效，未清理记录。');
  }
  const scopedConfig = { ...config, workspace, onebot: { ...config.onebot, groupId } };
  const bindings = [];
  const add = (store, coordinator, busy = false) => {
    if (store && !store.closed && (privateOwner?store.conversationId===privateId:store.groupId===groupId) && store.projectId === projectId && !bindings.some(item => item.store === store)) bindings.push({ store, coordinator, busy });
  };
  if(!privateOwner)add(backend.store, backend.room?.coordinator);
  const runtime = backend.room?.groupRuntime;
  if(privateOwner){const chat=runtime?.privateChats?.get(privateId);add(chat?.store,chat?.coordinator);}
  add(runtime?.chats?.get(groupId)?.store, runtime?.chats?.get(groupId)?.coordinator, Boolean(runtime?.chats?.get(groupId)?.active || runtime?.chats?.get(groupId)?.job));
  add(runtime?.works?.get(groupId)?.store, runtime?.works?.get(groupId)?.coordinator, Boolean(runtime?.works?.get(groupId) && !runtime.works.get(groupId).coordinator));
  for (const binding of bindings) {
    if (binding.busy || binding.coordinator?.active || binding.coordinator?.casualActive || binding.coordinator?.getPendingRequests?.().length) {
      throw new Error('这个群的项目仍在运行或等待操作审批，请先等待或停止，再清理记录。');
    }
  }
  // A separate CLI process must not be mistaken for an offline interrupted job.
  const lock = backend.room ? null : acquireRuntimeLock(path.join(config.dataDir, 'bridge.lock'));
  let store = bindings[0]?.store;
  let ownedStore = false;
  try {
    if (!store) {
      store = privateOwner ? new SqliteScopedStore({...scopedConfig,conversationId:privateId},{kind:'private',privateRole:privateOwner,generation:group.generation,now:backend.now}) : group.kind === 'main' ? createProjectStore(scopedConfig) : createScopedStore(scopedConfig, {
        groupId, kind: group.kind, generation: group.generation, retentionDays: group.retentionDays, now: backend.now,
      });
      ownedStore = true;
      // Persist crash recovery under the runtime lock before SQL validates status.
      store.save();
    }
    if(chatAction) {
      const previews=backend.chatCleanupPreviews ||= new Map();
      const saved=input.action==='delete-chat-records'?previews.get(input.previewId):null;
      if(input.action==='delete-chat-records'&&(!saved||saved.conversationId!==(privateId||null)||backend.now()-saved.at>5*60_000||saved.groupId!==groupId||saved.projectId!==projectId||
        saved.topicId!==input.topicId||input.confirm!==true||typeof input.resetContext!=='boolean'))throw new Error('聊天清理预览已失效，请重新选择并确认。');
      const topicId=saved?.topicId||input.topicId||'default';
      if(typeof topicId!=='string'||!store.state.onebot?.topics?.some(row=>row.id===topicId))throw new Error('所选话题不存在，请刷新。');
      for(const binding of bindings)binding.coordinator?.save?.();
      store.save();
      const messageIds=saved?.messageIds||input.messageIds;
      const plan=store.previewChatCleanup({messageIds,topicId});
      if(input.action==='preview-chat-cleanup') {
        for(const [key,value]of previews)if(backend.now()-value.at>5*60_000)previews.delete(key);
        if(previews.size>=5)previews.delete(previews.keys().next().value);
        const previewId=randomUUID();previews.set(previewId,{at:backend.now(),groupId,conversationId:privateId||null,projectId,topicId,messageIds,digest:plan.digest});
        return backend.publicValue({previewId,groupId,projectId,topicId,projectName:store.state.project?.name||projectId.slice(0,8),
          topicTitle:store.state.onebot.topics.find(row=>row.id===topicId)?.title||topicId,groupName:group.name||'当前群',messageCount:plan.messages.length,questionCount:plan.questionCount,
          transcriptCount:plan.transcripts.length,casualTaskCount:plan.casualTasks.length,workTaskCount:plan.workTasks.length,mediaCount:plan.mediaCount,
          messages:plan.messages.map(row=>({id:row.id,role:row.value.role,...qqAuthorMetadata(row.value),time:row.value.time,text:String(row.value.text||'（附件消息）').slice(0,100)}))});
      }
      if(saved.digest!==plan.digest)throw new Error('聊天内容或关联任务已变化，请重新预览。');
      previews.delete(input.previewId);
      if(groupId===config.onebot.groupId)applicationServices(backend,config).memoryHistory?.pause(config.onebot.ownerId);
      const resetContext=config.sessionStorage==='terminal'||input.resetContext;
      if(config.sessionStorage==='terminal')applicationServices(backend,config).terminal.invalidate({groupId,projectId,...(privateOwner?{role:privateOwner}:{})});
      else if(input.resetContext)applicationServices(backend,config).native.invalidate({groupId,projectId,reason:'用户选择清理聊天并重置上下文'});
      const result=store.deleteChatRecords({messageIds,topicId,expectedDigest:saved.digest,resetContext});
      try{await applicationServices(backend,config).soul?.cleanup();}catch(error){applicationServices(backend,config).memoryServiceError=applicationServices(backend,config).policy.redact(String(error.message)).slice(0,500);backend.log('聊天清理已保存；记忆派生记录清理待服务恢复，已删除来源不会重新进入检索。','system','error');}
      invalidateConversationArchive(backend.root,{groupId,projectId});
      for(const binding of bindings)if(binding.store!==store){if(resetContext)resetChatContexts(binding.store.state);binding.store.save();}
      backend.log(`已清理 ${result.questionCount} 轮对话、${result.messageCount} 条聊天存档及 ${result.casualTaskCount} 项关联闲聊详情；后续从保留记录重建终端上下文，不自动重跑。`);
      return backend.getState();
    }
    if (input.action === 'merge') {
      const result = mergeWorkItems(store.state, taskIds, input.targetTaskId || taskIds[0]);
      store.save(); backend.log(`已归并为一个总任务，保留 ${result.batches} 个原始执行批次及其审批归属。`);
      return backend.getState();
    }
    if (input.action === 'preview-purge' || input.action === 'purge-logs') {
      const allLogs = store.state.taskRecordLog || [];
      const logs = allLogs.filter(row=>taskIds.includes(row.taskId));
      if (logs.length !== taskIds.length) throw new Error('简短日志已改变或不属于所选群和项目，请刷新。');
      // Only path references are examined for sharing; no other group's text
      // is returned to the UI or included in a model context.
      const otherLogs = [], tasks = [...(store.state.tasks || [])];
      for (const other of data.listGroups()) for (const item of readGroupStates(config,{groupId:other.id,now:backend.now})) {
        if(other.id === groupId && item.projectId === projectId) continue;
        if(path.resolve(item.state.project?.workspace || '.').toLowerCase() !== path.resolve(workspace).toLowerCase()) continue;
        tasks.push(...(item.state.tasks || []));
        otherLogs.push(...(item.state.taskRecordLog || []).map(row=>({...row,taskId:'other:'+other.id+':'+row.taskId})));
      }
      const busyWorkspace = tasks.some(task=>!TERMINAL.has(task.status));
      const candidates = cleanupCandidates(logs,[...allLogs,...otherLogs],tasks,workspace);
      if(busyWorkspace) { candidates.skipped += candidates.files.length; candidates.files = []; }
      const digest = createHash('sha256').update(JSON.stringify(logs)).digest('hex');
      if(input.action === 'preview-purge') {
        const id = randomUUID(); backend.taskPurgePreviews ||= new Map();
        for(const [key,value] of backend.taskPurgePreviews)if(backend.now()-value.at>5*60_000)backend.taskPurgePreviews.delete(key);
        if(backend.taskPurgePreviews.size>=5)backend.taskPurgePreviews.delete(backend.taskPurgePreviews.keys().next().value);
        backend.taskPurgePreviews.set(id,{at:backend.now(),groupId,conversationId:privateId||null,projectId,workspace,taskIds,digest,files:candidates.files});
        return {previewId:id,groupId,projectId,logCount:logs.length,
          untrackedCount:logs.filter(row=>!Array.isArray(row.artifacts)||!row.artifacts.length).length,
          skippedFiles:candidates.skipped,files:candidates.files.map(({id,path,bytes})=>({id,path,bytes}))};
      }
      if(preview.digest !== digest || preview.workspace !== workspace) throw new Error('清理范围已改变，请重新预览。');
      const fileIds = input.artifactIds;
      if(!Array.isArray(fileIds) || fileIds.length>100 || fileIds.some(id=>typeof id!=='string') || new Set(fileIds).size!==fileIds.length) throw new Error('请选择预览中的具体产物。');
      const files = fileIds.map(id=>{
        const expected=preview.files.find(file=>file.id===id);
        const current=candidates.files.find(file=>file.id===id);
        if(!expected || !current || expected.sha256!==current.sha256)throw new Error('产物已改变、仍在使用或不属于预览，未执行清理。');
        return current;
      });
      // One confirmation is consumed once, including partial filesystem failures.
      backend.taskPurgePreviews.delete(input.previewId);
      let removed = 0;
      try {
        for(const file of files){removeConfirmedArtifact(workspace,file);removed++;}
        store.purgeTaskRecordLogs(taskIds,{now:backend.now});
      } catch(error) {
        backend.log(`本次已删除 ${removed} 个选定产物；清理未完成，请刷新核对剩余记录并重新预览。`,'system','error');
        throw new Error(`清理未完成；已删除 ${removed} 个选定产物，请刷新后重新预览。`,{cause:error});
      }
      for (const binding of bindings) if (binding.store !== store) binding.store.save();
      backend.log(`已完全清除 ${logs.length} 条任务简短日志及 ${removed} 个你选定的产物；仅保留防重复处理标记。`);
      return backend.getState();
    }
    for (const id of taskIds) {
      const task = store.state.tasks.find(task => task.id === id);
      if (!task) throw new Error('任务已清理或不属于当前群和项目，请刷新列表。');
      if (!TERMINAL.has(task.status)) throw new Error('运行中或等待你决定的任务不能删除，请先结束该任务。');
      if (input.action === 'compact-failed' && (task.mode !== 'work' || !COMPACTABLE.has(task.status))) throw new Error('批量清理只处理当前项目的失败、中断或已过期工作记录。');
    }
    // Flush delayed public events before pruning native references in the same store.
    for (const binding of bindings) binding.coordinator?.save?.();
    const result = store.deleteTaskRecords(taskIds, { failedOnly: input.action === 'compact-failed', now: backend.now });
    applicationServices(backend, config).native.invalidate({groupId,projectId,reason:'用户删除了已加载的任务资料'});
    applicationServices(backend,config).terminal.invalidate({groupId,projectId});
    invalidateConversationArchive(backend.root,{groupId,projectId});
    // Multiple open views of the same project must all receive tombstone pruning.
    for (const binding of bindings) if (binding.store !== store) binding.store.save();
    backend.log(`已清理 ${result.deletedCount} 项任务执行记录；保留精简日志，项目文件未删除。`);
  } finally {
    if (ownedStore) store?.close();
    lock?.release();
  }
  return backend.getState();
}

