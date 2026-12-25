import {randomUUID} from 'node:crypto';
import {applicationServices} from './data-controls.mjs';

/** Local owner confirmation. A preview is a stale-view guard, not execution permission. */
export async function manageTaskResume(backend,input){
  const config=backend.configured(),services=applicationServices(backend,config),runtime=backend.room?.groupRuntime;
  if(!runtime||runtime.closed||backend.state.bridge.state!=='running')throw new Error('请先启动中转，再从失败阶段继续。');
  const previews=backend.taskResumePreviews ||= new Map(),now=backend.now();
  for(const[key,value]of previews)if(value.expiresAt<=now)previews.delete(key);
  const saved=input.action==='resume'?previews.get(input.previewId):null;
  if(input.action==='resume'&&(!saved||input.confirm!==true||saved.epoch!==services.workEntries.epoch))throw new Error('续作预览已失效，请重新查看并确认。');
  const scope=saved||input,groupId=String(scope.groupId||''),group=services.data.getGroup(groupId);
  const conversationId=scope.conversationId||null;
  const checkView=()=>{
    backend.updateProjectView();
    if(saved&&saved.expiresAt<=backend.now())throw new Error('续作预览已到期，请重新核对。');
    if(backend.room?.groupRuntime!==runtime||runtime.closed||backend.state.bridge.state!=='running'||conversationId!==(backend.selectedConversationId||null)||groupId!==(backend.selectedGroupId||config.onebot.groupId)||services.data.getGroup(groupId)?.generation!==scope.groupGeneration||
      (backend.state.projectView.activeTopicId||'')!==(scope.viewTopicId||''))throw new Error('群、话题或资料代次已变化，请重新查看失败任务。');
  };
  if(!group||!Number.isSafeInteger(scope.groupGeneration)||!/^[a-f0-9]{20}$/.test(scope.projectId||''))throw new Error('请选择当前群、项目中的失败任务。');
  checkView();
  if(saved?.entryId)return {state:await backend.getState(),resumeEntryId:saved.entryId};
  const assertIdle=()=>{
    const c=runtime.workCoordinator(groupId,undefined,conversationId),chat=conversationId?null:runtime.chats.get(groupId);
    if(c?.active||c?.casualActive||c?.getPendingRequests?.().length||chat?.active||chat?.job||chat?.coordinator?.active||chat?.coordinator?.casualActive||chat?.coordinator?.getPendingRequests?.().length||runtime.works.has(groupId)||services.workEntries.ready(groupId))throw new Error('本群还有运行、排队或操作审批，请先处理，再续作失败任务。');
  };
  assertIdle();
  const workspace=services.workEntries.workspace(group),parentTaskId=saved?.parentTaskId||input.taskId;
  const request={groupId,conversationId,projectId:scope.projectId,parentTaskId,workspace,generation:scope.groupGeneration,resume:{sourceDigest:scope.sourceDigest,sourceTopicId:scope.topicId||'default'}};
  if(!/^[a-f0-9]{64}$/.test(scope.sourceDigest||''))throw new Error('失败阶段已改变，请刷新任务。');
  let checkpoint=runtime.resumeSource(request);
  if(input.action==='preview-resume'){
    if(previews.size>=10)previews.delete(previews.keys().next().value);
    const previewId=randomUUID();
    const preview={...request,groupGeneration:scope.groupGeneration,topicId:scope.topicId||'default',viewTopicId:scope.viewTopicId||'',sourceDigest:checkpoint.description.sourceDigest,epoch:services.workEntries.epoch,expiresAt:Math.min(now+5*60_000,checkpoint.task._expiresAt??Infinity)};
    previews.set(previewId,preview);
    return backend.publicValue({previewId,groupId,projectId:scope.projectId,taskId:parentTaskId,workspace,...checkpoint.description,availableRoles:conversationId?runtime.entryCoordinator(groupId,conversationId).groupRoles():runtime.presence.available(groupId),requiresNewQuota:group.kind==='temporary',quota:group.kind==='temporary'?services.data.getUsage(groupId):null,expiresAt:preview.expiresAt});
  }
  if(conversationId)runtime.privateRoleAssertion(runtime.entryCoordinator(groupId,conversationId).groupRoles()[0]);else await runtime.presence.get(groupId,{fresh:true});
  checkView();
  if(saved.entryId)return {state:await backend.getState(),resumeEntryId:saved.entryId};
  assertIdle();checkpoint=runtime.resumeSource(request);
  const available=conversationId?runtime.entryCoordinator(groupId,conversationId).groupRoles():runtime.presence.available(groupId);
  if(!['codex','dsh'].includes(input.role)||!available.includes(input.role))throw new Error('所选助手未确认在本对话且在线，请重新核对连接。');
  if(checkpoint.description.strategy==='delivery'&&input.role!==checkpoint.description.role)throw new Error('补发必须使用原回复账号，不能冒用另一位身份。');
  if(checkpoint.description.strategy!=='delivery')services.accounts.assert(input.role);
  if(group.kind==='main'){const c=runtime.entryCoordinator(groupId,conversationId);c.selectTopic(checkpoint.task.topicId||'default');saved.viewTopicId=c.room.activeTopicId;}
  const entry=services.workEntries.proposeResume({...request,role:input.role,actorId:config.onebot.ownerId});
  saved.entryId=entry.id;
  return {state:await backend.getState(),resumeEntryId:entry.id};
}
