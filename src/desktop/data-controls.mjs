import {libraryAction} from './ui/library-actions.mjs';
import {createCodexCopy,checkCodexCopy} from '../codex-checkpoint.mjs';
import {readRetrievalTrace} from '../retrieval-adapter.mjs';
import { createAppServices } from '../app-services.mjs';
import { groupView } from './group-view.mjs';
import path from 'node:path';
import { acquireRuntimeLock } from '../runtime-lock.mjs';
import fs from 'node:fs';
import { managedMediaPath } from '../backup-service.mjs';
import { previewLiveRestore, commitLiveRestore } from '../live-restore.mjs';
import { writePersistentEnv,saveDesktopPreferences } from './presets.mjs';
import { bindNativePair, setDshNative, disableDshNative, rotateDshPair, verifyDshPair } from './native-controls.mjs';
import {createConversationArchive,cleanupConversationArchives} from '../conversation-archive.mjs';
import {importRoleAvatar} from '../role-avatars.mjs';
import {assistantIdentityInfo,readIdentityChanges,saveAssistantIdentity,importAssistantPortrait,setAssistantPortrait,removeAssistantPortrait,addIdentityChange,removeIdentityChange} from '../assistant-identity.mjs';

import {externalGroupWorkspace} from '../external-workspace.mjs';
import {suggestedWorkKind} from '../work-entry.mjs';
import {manageMediaCleanup} from './media-cleanup.mjs';
import {privateView,privateRole,privateStickers} from './private-controls.mjs';
import {privateDataAction} from './private-actions.mjs';
import {memoryServiceStatus} from '../memory-broker/terminal-bridge.mjs';
import {withMemoryMaintenance} from '../memory-broker/maintenance.mjs';
import {resolveCodexCommand} from '../providers/codex-command.mjs';


function mediaFile(backend, services, { groupId, id }) {
  const media = services.data.getMedia({ groupId, id });
  if (!media?.path || media.status !== 'downloaded') throw new Error('此媒体不存在、已过期或未保存。');
  const file = managedMediaPath(backend.root, groupId, media.path);
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error('媒体文件不存在或类型无效。');
  return { media, file, stat };
}
function identityMedia(backend, services, config, role, asset) {
  const groupId = String(config.onebot.groupId);
  const directory = path.join(backend.root, '.local', 'media', groupId, 'permanent');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, 'identity-' + role + '-' + asset.hash + '.' + asset.extension);
  const source = path.join(backend.root, '.local', 'assistant-identities', 'portraits', asset.file);
  if (path.resolve(source) !== path.resolve(target) && !fs.existsSync(target)) fs.copyFileSync(source, target);
  return services.data.registerMedia({ id: 'identity-' + role + '-' + asset.hash, groupId, type: 'image', status: 'downloaded',
    path: target, size: asset.size, mimeType: asset.mime, hash: asset.hash, filename: 'identity-' + role + '.' + asset.extension,
    origin: 'assistant-identity', createdAt: new Date().toISOString() });
}
function setPortraitFromMedia(backend, services, config, role, mediaId) {
  if (!['codex', 'dsh'].includes(role)) throw new Error('立绘角色无效。');
  const { file } = mediaFile(backend, services, { groupId: String(config.onebot.groupId), id: mediaId });
  const asset = importAssistantPortrait(backend.root, { role, sourceFile: file });
  const media = identityMedia(backend, services, config, role, asset);
  setAssistantPortrait(backend.root, { role, portrait: { ...asset, mediaId: media.id, updatedAt: Date.now() } });
  return backend.getState();
}
function setAvatarFromMedia(backend, services, config, role, mediaId) {
  if (!['codex', 'dsh'].includes(role)) throw new Error('头像角色无效。');
  const { file } = mediaFile(backend, services, { groupId: String(config.onebot.groupId), id: mediaId });
  importRoleAvatar(backend.root, { role, sourceFile: file, expectedQq: config.onebot.bots[role].expectedQq });
  return backend.getState();
}

export function applicationServices(backend, config = backend.config()) {
  if (backend.disposed) return null;
  if (!config.onebot.ownerId || !config.onebot.groupId) {
    const previous=backend.services;
    backend.services=null;
    backend.servicesKey=null;
    backend.selectedConversationId=null;
    backend.selectedGroupId=null;
    previous?.close();
    return null;
  }
  const key = [backend.root, config.onebot.activeRoles?.join(","), config.onebot.ownerId, config.onebot.groupId, config.workspace,
    config.dsh?.nativeEnabled === true, config.dsh?.nativeSessionsRoot || '', config.dsh?.defaultNativeSessionsRoot || ''].join('|');
  if (backend.servicesKey !== key) {
    backend.services?.close();
    backend.services = createAppServices(config, { now: backend.now, knownSecrets: backend.privateValues() });
    backend.services.workEntries.workspaceFor=groupId=>backend.formPreferences?.groupWorkspaces?.[groupId];
    const attached=backend.services;
    const notify=offline=>{
      if(backend.disposed||backend.services!==attached||backend.restoring)return;
      backend.state.memoryRevision=(backend.state.memoryRevision||0)+1;
      if(offline)attached.memoryServiceError='本机记忆服务已断开，下次请求时重连。';
      backend.publish();
    };
    attached.memoryBroker?.on('invalidate',()=>notify(false));
    attached.memoryBroker?.on('offline',()=>notify(true));
    attached.memoryBroker?.on('restored',()=>{
      attached.memoryServiceError=null;
      notify(false);
    });
    backend.servicesKey = key;
  }
  return backend.services;
}

export function dataSnapshot(backend, config = backend.config()) {
  const services = applicationServices(backend, config);
  if (!services) return { groups: [], selectedGroupId: null, memories: {}, candidates: [], rules: null, personal: null };
  const groups = services.data.listGroups();
  backend.selectedConversationId ||= services.data.getSetting('desktop-private-selection',null);
  if(config.onebot.activeRoles?.length===1&&backend.selectedConversationId!==('private:codex:'+config.onebot.ownerId))backend.selectedConversationId=null;
  if (!groups.some(group => group.id === backend.selectedGroupId)) backend.selectedGroupId = config.onebot.groupId;
  const groupSettingsId = groups.some(group => group.id === backend.formPreferences?.groupSettingsId) ? backend.formPreferences.groupSettingsId : backend.selectedGroupId;
  const roles=config.onebot.activeRoles||['codex','dsh'];
  const memories = Object.fromEntries(roles.map(role => [role, services.memory.snapshot({ role })]));
  return backend.publicValue({ groups: groups.map(group => ({ ...group,
    defaultWorkspace: group.kind === 'temporary' ? externalGroupWorkspace(backend.root, group.id) : null,
    preferredWorkspace: backend.formPreferences?.groupWorkspaces?.[group.id] || null,
    historySync: backend.room?.history?.summary(group.id) || services.data.historySyncStatus(group.id),
    quota: services.data.getUsage?.(group.id) })),
    groupSettingsId,
    selectedGroupId: backend.selectedGroupId,selectedConversationId:backend.selectedConversationId||null,
    privateConversations:roles.map(role=>({id:`private:${role}:${config.onebot.ownerId}`,role,label:role==='codex'?'与Codex私聊':'与DSH私聊'})),
    durableConversations:services.bindings.snapshot(),nativeSessionAudit:services.nativeSessionAudit||null,nativeCompaction:services.continuity?.lastNativeCompaction||null,memoryPolicy:services.data.getSetting('cross-group-memory-policy',{audience:'home-only',revision:0}),assistantIdentities:assistantIdentityInfo(backend.root),identityChanges:readIdentityChanges(backend.root),
    memoryService:{...memoryServiceStatus(backend.root),...(services.memoryServiceError?{lastError:services.memoryServiceError}:{})},
    externalPaused: services.data.externalPaused(), memories,workEntries:services.workEntries.snapshot(backend.selectedGroupId).filter(e=>(e.conversationId||null)===(backend.selectedConversationId||null)),
    stickers:backend.selectedConversationId?privateStickers(backend,config):services.replyMedia.list({groupId:backend.selectedGroupId}),
    rules: services.policy.snapshot(), personal: services.data.getPersonal({ groupId: config.onebot.groupId }),
    understandings:Object.fromEntries(roles.map(role=>[role,services.memory.personalUnderstanding({role,groupId:config.onebot.groupId})])),
    contextStatus:Object.fromEntries(roles.map(role=>[role,services.contextForDetails({role,groupId:config.onebot.groupId,detailed:false,recordRead:false}).provenance])),
    soul:services.soul.snapshot(backend.selectedGroupId||config.onebot.groupId),
    grants: services.data.listGrants(), runtime: backend.room?.getGroupRuntimeState?.() || null,
    cleanup: services.data.getCleanupStatus?.() || null,
    native: {projects:services.native.snapshot().projects,bindings:services.native.snapshot().bindings.map(
      ({role,groupId,projectId,kind,generation,sessionId,state,expiresAt,materializedAt,verifiedAt,usedAt,nativeRoot})=>({role,groupId,projectId,kind,generation,sessionId,state,expiresAt,materializedAt,verifiedAt,usedAt,nativeRoot})),
      dsh:{enabled:config.dsh?.nativeEnabled===true,root:config.dsh?.nativeSessionsRoot||null,
        defaultRoot:config.dsh?.defaultNativeSessionsRoot||null}} });
}

export function selectedGroupView(backend, config) {
  if(backend.selectedConversationId)return privateView(backend,config);
  const groupId = backend.selectedGroupId;
  if (!groupId || groupId === config.onebot.groupId) return null;
  const services = applicationServices(backend, config);
  const group = services?.data.getGroup(groupId);
  if (!group) return null;
  const live = backend.room?.groupRuntime?.getProjectView?.(groupId);
  let offlineLock;
  if (!backend.room) {
    // Absence of this window's runtime is insufficient: a CLI bridge may own
    // these tasks. Only a successfully held runtime lock proves an offline read.
    try { offlineLock = acquireRuntimeLock(path.join(config.dataDir, 'bridge.lock')); } catch {}
  }
  try {
    return backend.publicValue(groupView(config, { groupId, now: backend.now, live, grants: services.data.listGrants(),
      recoverInterrupted: Boolean(offlineLock), activeTopicId: backend.groupTopics?.get(groupId) }));
  } finally { offlineLock?.release(); }
}

/** This endpoint is reachable only from the application's trusted local window. */
export async function manageData(backend, input = {}) {
  if(backend.restoring)throw Error('现用资料正在恢复，请等待完成。');
  const local=libraryAction(input.action)||input.action==='save-layout-preferences';
  if(!local&&backend.channelDisabled)throw Error('当前操作需要已启用的渠道');
  const config=local?backend.config():backend.configured();
  if(local&&input.action!=='save-layout-preferences'&&(!config.onebot.ownerId||!config.onebot.groupId))
    throw Error('尚未绑定本机资料归属。');
  if(input.action==='save-layout-preferences'){
    if(Object.keys(input).some(key=>!['action','sidebarWidth'].includes(key)))throw new Error('显示偏好只接受导航栏宽度。');
    saveDesktopPreferences(backend.root,{sidebarWidth:input.sidebarWidth},{ownerId:config.onebot.ownerId,groupId:config.onebot.groupId});
    backend.refreshConfig();backend.publish();return backend.getState();
  }
  backend.formPreferences ||= { groupSettingsId: null, groupWorkspaces: {}, backupDirectory: '' };
  const services = applicationServices(backend, config);
  const actorId = config.onebot.ownerId;
  const groupId = String(input.groupId || config.onebot.groupId);
  const privateAction=await privateDataAction(backend,services,config,input);if(privateAction.handled)return privateAction.value;
  switch (input.action) {
    case 'read-memory-retrieval-status':
    case 'save-memory-retrieval-settings':
    case 'preview-memory-retrieval':
    case 'list-memory-topic-associations':
    case 'change-memory-topic-association':
    case 'manage-memory-index': {
      const methods={'read-memory-retrieval-status':'retrieval-status','save-memory-retrieval-settings':'retrieval-settings','preview-memory-retrieval':'retrieval-preview','manage-memory-index':'retrieval-index','list-memory-topic-associations':'retrieval-topics','change-memory-topic-association':'retrieval-topic-change'};
      const {action,...values}=input;
      const result=await services.memoryBroker.call(methods[action],values);
      return backend.publicValue(result);
    }
    case 'read-natural-chat-settings':return services.naturalChat.settings();
    case 'save-natural-chat-settings':return services.naturalChat.save(input,actorId);
    case 'memory-service-status':
    case 'memory-service-restart': {
      if(input.action==='memory-service-restart'){
        if(input.confirm!==true)throw Error('重启记忆服务需要本机确认。');
        await withMemoryMaintenance(backend.root,async()=>({stopped:true}));
      }
      const state=await services.memoryBroker.call('status');
      if(state.libraryVersion!==2||state.access!=='terminal')
        throw Error('记忆服务仍为旧版，请在扩展与服务中重启。');
      services.memoryServiceError=null;
      backend.publish();
      return backend.getState();
    }
    case 'relation-neighbors':return backend.publicValue(await services.memoryBroker.call('relation-neighbors',{role:input.role,id:input.id,version:input.version,offset:input.offset}));
    case 'relation-preview':
    case 'relation-confirm': {
      const {role,from,to,type,evidence,remove,previewId,confirm}=input;
      return backend.publicValue(await services.memoryBroker.call(input.action,{role,from,to,type,evidence,remove,previewId,confirm}));
    }
    case 'list-role-memory':return backend.publicValue(await services.memoryBroker.call('library-page',{role:input.role||'codex',query:input.query||'',kind:input.kind||'',origin:input.origin||'',groupId:input.memoryGroupId||'',projectId:input.projectId||'',visibility:input.visibility||'',order:input.order||'desc',cursor:input.cursor||null,limit:input.limit||30}));
    case 'read-library-record':return backend.publicValue(await services.memoryBroker.call('library-detail',{role:input.role||'codex',id:input.id}));
    case 'read-library-sources':return backend.publicValue(await services.memoryBroker.call('library-sources',{role:input.role||'codex',id:input.id}));
    case 'preview-library-change':if(input.target==='dsh')throw new Error('跨助手收件待接入。');return backend.publicValue(await services.memoryBroker.call('library-preview',{id:input.id,version:input.version,target:input.target,summary:input.summary,title:input.title,content:input.content}));
    case 'confirm-library-change':{const result=await services.memoryBroker.call('library-confirm',{previewId:input.previewId,confirm:input.confirm});backend.publish();return backend.publicValue(result);}
    case 'preview-native-memory':return backend.publicValue(await services.memoryBroker.call('native-preview',{}));
    case 'page-native-memory':return backend.publicValue(await services.memoryBroker.call('native-preview-page',{previewId:input.previewId,offset:input.offset}));
    case 'import-native-memory':{const result=await services.memoryBroker.call('native-import',{previewId:input.previewId,items:input.items,confirm:input.confirm});backend.publish();return backend.publicValue(result);}
    case 'preview-desktop-memory-share':return backend.publicValue(await services.memoryBroker.call('preview-share',{id:input.id,version:input.version,summary:input.summary}));
    case 'confirm-desktop-memory-share':{const result=await services.memoryBroker.call('confirm-share',{previewId:input.previewId,confirm:input.confirm});backend.publish();return {...backend.publicValue(result),state:await backend.getState()};}

    case 'codex-login-instructions':{
      const launch=await resolveCodexCommand({bin:config.codex.bin,cwd:config.workspace});
      const quote=v=>"'"+String(v).replace(/'/g,"''")+"'";
      return {command:'$env:CODEX_HOME = '+quote(config.codex.home)+'; & '+[launch.file,...launch.args,'login'].map(quote).join(' '),home:config.codex.home};
    }
    case 'select-conversation':{
      if(!privateRole(config,input.conversationId))throw new Error('私聊不属于当前主人。');
      backend.selectedConversationId=input.conversationId;backend.selectedGroupId=config.onebot.groupId;services.data.setSetting('desktop-private-selection',input.conversationId);break;
    }
    case 'save-memory-policy':{
      if(!['home-only','owner-anywhere','members'].includes(input.audience))throw new Error('跨群经历分享档位无效。');
      const before=services.data.getSetting('cross-group-memory-policy',{audience:'home-only',revision:0}),order=['home-only','owner-anywhere','members'];
      if(before.audience!==input.audience){services.data.setSetting('cross-group-memory-policy',{audience:input.audience,revision:(before.revision||0)+1});if(order.indexOf(input.audience)<order.indexOf(before.audience))for(const group of services.data.listGroups().filter(g=>g.kind==='temporary'))services.terminal.invalidate({groupId:group.id});}break;
    }
    case 'retry-conversation-restore':{
      const row=services.bindings.read(String(input.bindingId));if(!row||row.status!=='blocked')throw new Error('会话状态已变化。');row.status=row.nativeId?'idle':'allocated';delete row.reason;services.bindings.put(row);break;
    }
    case 'preview-media-delete':
    case 'delete-media': return backend.publicValue(manageMediaCleanup(backend,services,config,input));
    case 'list-profile-cards': return backend.publicValue(services.soul.cards());
    case 'preview-profile-card-change': return backend.publicValue(await services.soul.previewChange({...input,actorId,groupId}));
    case 'confirm-profile-card-change': {
      const result=await services.soul.confirmChange({...input,actorId,groupId});backend.publish();return {...backend.publicValue(result),state:await backend.getState()};
    }
    case 'reject-profile-card-change': await services.soul.rejectChange({...input,actorId});break;
    case 'correct-soul-record':await services.soul.correct({...input,actorId});break;
    case 'delete-soul-record':await services.soul.remove({...input,actorId});break;
    case 'promote-observation-card':{
      const change=await services.soul.promoteObservation({...input,actorId});backend.publish();return {change:backend.publicValue(change),state:await backend.getState()};
    }
    case 'set-memory-retrieval-enabled':{
      services.soul.owner(actorId);if(typeof input.enabled!=='boolean')throw new Error('检索开关必须为布尔值。');
      services.data.setSetting('memory-retrieval-enabled',input.enabled);return {enabled:input.enabled};
    }
    case 'read-retrieval-trace':return backend.publicValue(readRetrievalTrace(services.soul,{id:input.id,actorId}));
    case 'read-soul-sources':return backend.publicValue(services.soul.readSources(input));
    case 'preview-memory-history':return backend.publicValue(services.memoryHistory.preview());
    case 'list-memory-history':return backend.publicValue(services.soul.archive.page(config.onebot.groupId,{before:input.before,limit:input.limit}));
    case 'start-memory-history':await services.memoryHistory.start({fingerprint:input.fingerprint,actorId});break;
    case 'pause-memory-history':services.memoryHistory.pause(actorId);break;
    case 'respond-work-entry':
      if(groupId!==(backend.selectedGroupId||config.onebot.groupId)||services.workEntries.get(input.requestId)?.groupId!==groupId)throw new Error('所选群或提议已改变，请重新核对。');
      if((services.workEntries.get(input.requestId)?.conversationId||null)!==(backend.selectedConversationId||null))throw new Error('提议的私聊或群聊来源已变化，请切回来源确认。');
      await services.workEntries.respondWorkEntry({requestId:input.requestId,version:Number(input.version),decision:input.decision,planner:input.planner||undefined,actorId});break;
    case 'propose-work-from-chat':{
      if(!backend.room?.groupRuntime)throw new Error('请先启动中转后，将所选聊天转入工作。');
      if(groupId!==(backend.selectedGroupId||config.onebot.groupId))throw new Error('所选群已经改变，请重新打开转工作入口。');
      const c=backend.room.groupRuntime.entryCoordinator(groupId,backend.selectedConversationId);
      if(input.sourceProjectId!==(c.store.projectId||backend.state.project?.id)||input.topicId!==c.room.activeTopicId)throw new Error('来源项目或话题与当前聊天入口不同，请切回来源话题再确认。');
      const messageIds=Array.isArray(input.sourceMessageIds)?input.sourceMessageIds.map(String).slice(0,12):[];
      if(!messageIds.length)throw new Error('请先选择有真实来源的群消息。');
      const source={id:messageIds.at(-1),...(backend.selectedConversationId?{channel:'private',conversationId:backend.selectedConversationId,botRole:privateRole(config,backend.selectedConversationId)}:{groupId}),userId:actorId};
      const goal=String(input.goal||'').trim(),hint=suggestedWorkKind(goal)||{kind:'project',target:'other'};
      services.workEntries.proposeWorkFromChat({coordinator:c,role:input.planner,proposal:{...hint,goal,planner:input.planner,sourceMessageIds:messageIds},task:{sourceMessageIds:messageIds},source,manual:true});break;
    }
    case 'save-sticker':await services.replyMedia.save({groupId,role:input.role,mediaId:input.mediaId,name:input.name,actorId});break;
    case 'remove-sticker':services.replyMedia.remove({groupId,role:input.role,id:input.id,actorId});break;
    case 'set-role-avatar': {
      const role=input.role;if(!['codex','dsh'].includes(role))throw new Error('头像角色无效。');
      importRoleAvatar(backend.root,{role,sourceFile:input.sourceFile,expectedQq:config.onebot.bots[role].expectedQq});
      return backend.getState();
    }
    case 'save-assistant-identity': {
      saveAssistantIdentity(backend.root,{role:input.role,name:input.name});
      backend.refreshConfig();backend.publish();return backend.getState();
    }
    case 'set-role-avatar-from-media': return setAvatarFromMedia(backend,services,config,input.role,input.mediaId);
    case 'set-role-portrait-from-media': return setPortraitFromMedia(backend,services,config,input.role,input.mediaId);
    case 'set-role-portrait-file': {
      if(!['codex','dsh'].includes(input.role))throw new Error('立绘角色无效。');
      const asset=importAssistantPortrait(backend.root,{role:input.role,sourceFile:input.sourceFile});
      let mediaId=null;
      // A local portrait must be usable even when the main media group is
      // temporarily unavailable. The media record is only needed for QQ send.
      try{mediaId=identityMedia(backend,services,config,input.role,asset).id;}catch{}
      setAssistantPortrait(backend.root,{role:input.role,portrait:{...asset,mediaId,updatedAt:Date.now()}});
      backend.refreshConfig();backend.publish();return backend.getState();
    }
    case 'remove-role-portrait': {
      removeAssistantPortrait(backend.root,input.role);backend.refreshConfig();backend.publish();return backend.getState();
    }
    case 'confirm-identity-change': {
      const change=readIdentityChanges(backend.root).find(row=>row.id===input.id);
      if(!change)throw new Error('身份候选已处理或失效。');
      for(const mediaId of [change.avatarMediaId,change.portraitMediaId].filter(Boolean)) mediaFile(backend,services,{groupId:String(config.onebot.groupId),id:mediaId});
      if(change.name)saveAssistantIdentity(backend.root,{role:change.role,name:change.name});
      if(change.avatarMediaId)await setAvatarFromMedia(backend,services,config,change.role,change.avatarMediaId);
      if(change.portraitMediaId)await setPortraitFromMedia(backend,services,config,change.role,change.portraitMediaId);
      removeIdentityChange(backend.root,change.id);backend.refreshConfig();backend.publish();return backend.getState();
    }
    case 'reject-identity-change': {
      removeIdentityChange(backend.root,input.id);backend.refreshConfig();backend.publish();return backend.getState();
    }
    case 'archive-folder':
    case 'diagnostic-entry': return createConversationArchive(backend,services,input);
    case 'bind-native-pair': return bindNativePair(backend,services,input);
    case 'set-dsh-native': return setDshNative(backend,services,input);
    case 'disable-dsh-native': return disableDshNative(backend,services);
    case 'rotate-dsh-pair': return rotateDshPair(backend,services,input);
    case 'verify-dsh-pair': return verifyDshPair(backend,services,input);
    case 'search-history': return backend.publicValue(services.data.searchHistory({ query: input.query || '',
      groupId: input.groupId || undefined, projectId: input.projectId || undefined, kind: input.kind || undefined, from: input.from || undefined,
      to: input.to || undefined, limit: 100 }));
    case 'list-media': return backend.publicValue(services.data.listMedia({ groupId: input.groupId || undefined,
      type: input.type || undefined, status: input.status || undefined, from: input.from || undefined, to: input.to || undefined, limit: 100, order: input.order || 'desc' }));
    case 'media-folder': {
      const { file } = mediaFile(backend, services, { groupId, id: input.id });
      return { path: file };
    }
    case 'media-preview': {
      const { media, file, stat } = mediaFile(backend, services, { groupId, id: input.id });
      if (media.type !== 'image') throw new Error('此媒体不能预览。');
      if (stat.size > 8 * 1024 * 1024) throw new Error('图片过大，请复制保存路径后查看。');
      const bytes = fs.readFileSync(file);
      const mime = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png'
        : bytes[0] === 255 && bytes[1] === 216 ? 'image/jpeg'
        : bytes.subarray(0, 3).toString() === 'GIF' ? 'image/gif'
        : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
      if (!mime) throw new Error('图片格式不支持安全预览。');
      return { id: media.id, path: media.path, dataUrl: `data:${mime};base64,${bytes.toString('base64')}` };
    }
    case 'codex-checkpoint': {
      if(backend.room)throw new Error('请先停止群聊中转。');
      const lock=acquireRuntimeLock(path.join(backend.root,'.local','bridge.lock'));
      try{
       return await withMemoryMaintenance(backend.root,()=>createCodexCopy(backend.root));
      }finally{lock.release();await services.memoryBroker.call('status')}
    }
    case 'backup': {
      if(config.onebot.activeRoles?.length===1)throw new Error('单助手模式请使用专属记忆备份。');
      if (backend.room) throw new Error('请先停止群聊中转，再创建一致备份。');
      // The backup service owns the explicit non-sensitive configuration allowlist.
      const report = await withMemoryMaintenance(backend.root,()=>services.data.createBackup({ config }));
      backend.formPreferences.backupDirectory = report.directory;
      return report;
    }
    case 'restore-check': {
      if (backend.room) throw new Error('请先停止群聊中转，再验证恢复。');
      if (typeof input.backupDir !== 'string' || !input.backupDir.trim()) throw new Error('请先创建备份或填写备份目录。');
      if(path.dirname(path.resolve(input.backupDir))===path.join(backend.root,'.local','codex-checkpoints'))return checkCodexCopy(backend.root,input.backupDir);
      if(config.onebot.activeRoles?.length===1)throw new Error('单助手模式仅核对专属记忆备份。');
      const destination = path.join(path.dirname(backend.root), `${path.basename(backend.root)}-restore-checks`,
        `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
      return services.data.restoreBackup({ backupDir: input.backupDir, destination });
    }
    case 'restore-preview': {
      if(config.onebot.activeRoles?.length===1)throw new Error('单助手模式禁止用全量包替换资料。');
      if(backend.room)throw new Error('请先停止中转，再预览现用资料恢复。');
      const preview=await withMemoryMaintenance(backend.root,()=>previewLiveRestore({root:backend.root,backupDir:input.backupDir,ownerId:actorId,mainGroupId:config.onebot.groupId}));
      backend.restorePreview=preview;
      return backend.publicValue({...preview,currentHash:undefined,sourceHash:undefined});
    }
    case 'restore-commit': {
      if(config.onebot.activeRoles?.length===1)throw new Error('单助手模式禁止用全量包替换资料。');
      if(backend.room)throw new Error('请先停止中转，再恢复现用资料。');
      if(input.confirmation!=='恢复现用资料'||!backend.restorePreview||input.previewId!==backend.restorePreview.id)throw new Error('请先预览当前备份，并输入“恢复现用资料”确认。');
      const preview=backend.restorePreview;backend.restorePreview=null;backend.restoring=true;
      backend.restoreJob=withMemoryMaintenance(backend.root,()=>commitLiveRestore({root:backend.root,preview,ownerId:actorId,mainGroupId:config.onebot.groupId,closeCurrent:()=>{
        backend.store?.close?.();backend.store=null;backend.storeProjectId=null;
        backend.services?.close();backend.services=null;backend.servicesKey=null;
      }}));
      try{return await backend.restoreJob;}
      finally{try{cleanupConversationArchives(backend.root,Infinity);}finally{backend.restoring=false;backend.servicesKey=null;backend.publish();}}
    }
    case 'media-settings': {
      if(backend.room)throw new Error('请先停止中转，再修改共享媒体解析程序。');
      const lock=acquireRuntimeLock(path.join(config.dataDir,'bridge.lock'));
      try {
        const env=backend.readEnv();
        for(const [key,value]of Object.entries({BILI_FFMPEG_BIN:input.ffmpegBin,BILI_PYTHON_BIN:input.pythonBin})) {
          if(typeof value!=='string'||/[\r\n\0]/.test(value)||value.length>1500)throw new Error('本地媒体程序路径无效。');
          if(value&&(!path.isAbsolute(value)||!fs.existsSync(value)||!fs.lstatSync(value).isFile()||fs.lstatSync(value).isSymbolicLink()))throw new Error('请选择已安装的程序文件，不能填写命令参数或目录联接。');
          env[key]=value;
        }
        if(typeof input.asrModel!=='string'||!input.asrModel.trim()||input.asrModel.length>1000||/[\r\n\0]/.test(input.asrModel))throw new Error('转写模型应为已准备好的本地模型名称或目录。');
        env.BILI_ASR_MODEL=input.asrModel.trim();writePersistentEnv(backend.root,env);
      }finally{lock.release();}
      return backend.getState();
    }
    case 'select-group':
      if (!services.data.getGroup(groupId)) throw new Error('此群尚未加入本机配置。');
      backend.selectedGroupId = groupId;
      backend.selectedConversationId=null;services.data.setSetting('desktop-private-selection',null);
      break;
    case 'select-group-settings':
      if (!services.data.getGroup(groupId)) throw new Error('此群尚未保存设置。');
      backend.formPreferences.groupSettingsId = groupId;
      break;
    case 'save-group-workspace': {
      const group = services.data.getGroup(groupId);
      if (!group || group.kind !== 'temporary') throw new Error('请选择已保存的外群。');
      const canonical = externalGroupWorkspace(backend.root, groupId);
      if (input.workspace != null && typeof input.workspace !== 'string') throw new Error('工作目录格式无效。');
      const selected = typeof input.workspace === 'string' ? input.workspace.trim() || canonical : canonical;
      if (selected.length > 4096 || /[\r\n\0]/.test(selected) || !path.isAbsolute(selected)) throw new Error('请填写本机绝对工作目录。');
      let workspace = path.resolve(selected);
      if (workspace.toLowerCase() !== canonical.toLowerCase()) {
        workspace = fs.realpathSync(workspace);
        if (!fs.statSync(workspace).isDirectory()) throw new Error('自定义工作目录不存在。');
      }
      backend.formPreferences.groupWorkspaces[groupId] = workspace;
      break;
    }
    case 'save-backup-directory': {
      if (typeof input.directory !== 'string') throw new Error('备份目录格式无效。');
      const directory = typeof input.directory === 'string' ? input.directory.trim() : '';
      if (directory && (directory.length > 4096 || /[\r\n\0]/.test(directory) || !path.isAbsolute(directory))) throw new Error('备份目录须为本机绝对路径。');
      backend.formPreferences.backupDirectory = directory ? path.resolve(directory) : '';
      break;
    }
    case 'save-group':
      if (backend.room?.controlGroup) await backend.room.controlGroup({ ...input, action: 'save', groupId, actorId });
      else services.data.saveGroup({ ...input, id: groupId, actorId });
      backend.formPreferences.groupSettingsId = groupId;
      break;
    case 'pause-chat':
    case 'pause-all':
      if (backend.room?.controlGroup) await backend.room.controlGroup({ ...input, groupId, actorId });
      else if (input.action === 'pause-all') services.data.setExternalPaused(input.paused !== false);
      else services.data.saveGroup({ id: groupId, chatEnabled: input.paused === false, actorId });
      break;
    case 'accept-work':
    case 'grant-work':
      if (!backend.room?.grantWork) throw new Error('请先启动中转，再授权该群的具体工作任务。');
      if(input.action==='accept-work'&&(!input.requestId||typeof input.requestId!=='string'))throw new Error('请选择明确的待处理工作请求。');
      { const grant = await backend.room.grantWork({ groupId, taskId: input.taskId, requestId: input.requestId,
        goal: input.goal, workspace: typeof input.workspace === 'string' && input.workspace.trim() ? input.workspace : backend.formPreferences.groupWorkspaces[groupId], actorId });
        backend.formPreferences.groupWorkspaces[groupId] = grant.workspace;backend.selectedGroupId=groupId;
        // The newly authorized batch owns a new topic; do not keep the old
        // inspected topic selected when its preparation completes.
        backend.groupTopics?.delete(groupId); }
      break;
    case 'reject-work':
      if(!backend.room?.rejectWork)throw new Error('请先启动中转，再拒绝工作请求。');
      if(typeof input.requestId!=='string'||!input.requestId)throw new Error('请选择明确的工作请求。');
      await backend.room.rejectWork({groupId,requestId:input.requestId,actorId});break;
    case 'workflow':
    case 'stop-work':
      if (!backend.room?.controlGroup) throw new Error('该群任务尚未运行。');
      await backend.room.controlGroup({ ...input, groupId, actorId });
      break;
    case 'save-rules':
      services.policy.save(input.rules || {}, { actorId });
      services.native.invalidate({reason:'主人调整了公共安全规则'});
      services.terminal.invalidate();
      if (backend.room?.groupRuntime?.stop) await backend.room.groupRuntime.stop();
      else backend.room?.coordinator?.stop();
      break;
    case 'save-personal': {
      if(groupId!==config.onebot.groupId)throw new Error('个人资料只能在主群范围保存。');
      const verdict = services.policy.inspect(String(input.text || ''), { context: 'memory' });
      if (!verdict.allowed) throw new Error(verdict.reason || '个人资料未通过本机内容规则。');
      await services.data.savePersonal({ text: services.policy.redact(String(input.text || '')), actorId, groupId, expectedVersion:input.expectedVersion });
      break;
    }
    case 'preview-personal-memory':
      return backend.publicValue(services.memory.previewPersonal({role:input.role,id:input.id,version:input.version,targetId:input.targetId||'',groupId,actorId}));
    case 'include-personal-memory': {
      const result=await services.memory.confirmPersonal({role:input.role,id:input.id,version:input.version,targetId:input.targetId||'',targetVersion:input.targetVersion,profileVersion:input.profileVersion,sharedProfileVersion:input.sharedProfileVersion,token:input.token,groupId,actorId});
      backend.publish();return {...backend.publicValue(result),state:await backend.getState()};
    }
    case 'confirm-memory': await services.memory.confirm({ id: input.id, version: input.version, actorId, allowCrossGroup: input.allowCrossGroup === true }); break;
    case 'set-persona-core': await services.memory.setPersonaCore({id:input.id,version:input.version,enabled:input.enabled===true,actorId});break;
    case 'promote-memory': await services.memory.promote({ id: input.id, version: input.version, actorId, scope: input.scope }); break;
    case 'reject-memory': await services.memory.reject({ id: input.id, actorId }); break;
    case 'read-memory': return services.memory.read({ role: input.role, id: input.id,
      groupId, projectId: input.projectId || backend.state.project?.id });
    case 'cleanup':
      if (backend.room?.cleanupGroups) await backend.room.cleanupGroups(); else await services.cleanup();
      break;
    default: throw new Error('不支持的资料管理操作。');
  }
  backend.publish();
  return backend.getState();
}
