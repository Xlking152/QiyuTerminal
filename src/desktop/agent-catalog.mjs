import {isArtGrant,agyFile} from '../native-images.mjs';
import {publicText} from '../providers/telemetry.mjs';
import {chatApi} from '../providers/chat-api.mjs';
import {nativeLounge} from '../native-lounge.mjs';
import {homedir} from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {CodexProvider} from '../providers/codex.mjs';
import {DshProvider} from '../providers/dsh.mjs';
import {AgyProvider} from '../providers/agy.mjs';
import {AgentRegistry,AgentAdapters} from '../agent-registry.mjs';
import {containedPlainPath} from '../backup-service.mjs';

const channelBindings=new Map([['codex','builtin.codex'],['dsh','builtin.dsh']]);
const adapters=new AgentAdapters();
adapters.register({
 id:'local.agy',label:'反重力 (AGY)',host:1,protocol:'managed',
 warmUp:true,
 requirements:['本机 Antigravity CLI (agy)','官方 Google 账号授权'],
 capabilities:['probe','text','read','execute'],
 nativeSession:(db,profile,binding,room,client,signal,options)=>nativeLounge(db,profile,binding,room,client,signal,'agy',options),
 invoke(client,{operation,capability,payload,signal,session,cwd,onProgress}){
  if(operation==='art'){
   const v=payload.visual;
   if(!isArtGrant(v)||v.engine!=='star'||capability!=='text'||client.qqMode||!client.isolateCustomizations)throw Error('未授权反重力绘画调用');
   v.verify();
   const start=Date.now();
   return client.run({cwd,signal,prompt:payload.text,mode:'casual',access:'read-only'}).then(async answer=>{
    v.verify();
    return {image:await agyFile(client.home,answer.sessionId,start)};
   });
  }
  if(capability==='execute'&&operation!=='work')throw Error('AGY 受控执行仅限任务中心审批后使用');
  const isWorkExecute=operation==='work'&&capability==='execute';
  const owned=session?.ownedConversation;
  if(owned&&payload?.assertContext){
   session={...session,ownedConversation:{...owned,assertCurrent(){owned.assertCurrent();payload.assertContext()}}};
  }
  const progress=typeof onProgress==='function'?onProgress:typeof payload?.onProgress==='function'?payload.onProgress:undefined;
  return client.run({
   ...session,cwd,signal,
   externalChat:payload.externalChat===true,
   qqSandbox:payload.sandbox||undefined,
   qqAllowed:payload.allowed||undefined,
   ...(payload.system?{system:payload.system}:{}),
   ...(progress?{onProgress:progress}:{}),
   ...(typeof payload?.onPermissionAudit==='function'?{onPermissionAudit:payload.onPermissionAudit}:{}),
   mode:capability==='text'?'casual':'work',
   access:isWorkExecute?'execute':'read-only',
   prompt:payload.text,
   attachments:payload.attachments??[],
  });
 },
 create({binding,root,config}){
  const cwd=config.chatCwd||config.workspace;
  if(cwd&&!fs.existsSync(cwd)&&(path.resolve(cwd)===path.resolve(root,'workspace')||config.chatCwd&&path.resolve(cwd)===path.resolve(config.chatCwd))){
   fs.mkdirSync(cwd,{recursive:true});
  }
  const client=new AgyProvider({
   cwd,
   bin:config.agy?.bin||process.env.AGY_BIN||'agy',
   ...(config.agy?.home?{home:config.agy.home}:{}),
   model:binding.model||undefined,
   reasoningEffort:binding.effort||undefined,
   qqMode:Boolean(config.qqMode||config.qqSandbox),
   qqSandbox:config.qqSandbox||null,
   isolateCustomizations:Boolean(config.isolateCustomizations),
  });
  const probe=client.probe.bind(client);
  client.probe=async({signal,timeout}={})=>{
   const r=await probe({signal,timeout});
   if(signal?.aborted||!r.ok)return r;
   const models=(r.localModels||[])
    .filter(x=>typeof x?.id==='string'&&/^[^\s\x00-\x1f]{1,100}$/.test(x.id))
    .slice(0,160)
    .map(x=>({id:x.id,name:publicText(x.name,120)||x.id,isDefault:x.isDefault===true}));
   const catalog={
    models,
    signedOut:false,
    defaultModel:models.find(m=>m.isDefault)?.id||'',
    ...(models.length?{}:{warning:'客户端未返回可用模型名称，可留空使用默认模型'}),
   };
   return {...r,catalog,canCompact:false,capabilities:Array.isArray(r.capabilities)?r.capabilities:['text','read','execute']};
  };
  return client;
 },
});
for(const [role,id] of [...channelBindings,['codex','builtin.codex-desktop']]){
 const desktop=id==='builtin.codex-desktop';
 adapters.register({id,label:desktop?'Codex · 原生账号':role==='codex'?'Codex':'DSH NEXT',host:1,protocol:'managed',
  onboarding:!desktop&&role==='codex'?'codex-home':undefined,
  warmUp:desktop,
  requirements:['本机客户端','官方账号授权'],capabilities:['probe','text','read','execute'],
  nativeSession:(db,profile,binding,room,client,signal,options)=>nativeLounge(db,profile,binding,room,client,signal,role,options),
  invoke(client,{operation,capability,payload,signal,session,cwd,onProgress}){
   if(desktop){
    if(operation!=='work'&&['read','execute'].includes(capability))throw Error('原生账号的读写与执行能力仅限任务中心审批后使用');
    const isDesktopWork=operation==='work'&&['read','execute'].includes(capability);
    const approvedArt=operation==='art'&&isArtGrant(payload?.visual)&&capability==='text';
    if(!approvedArt&&!isDesktopWork&&(!session?.ownedConversation&&!client.qqMode||!['text','compact'].includes(capability)))throw Error('原生账号仅支持已绑定的对话');
   }
   const owned=session?.ownedConversation;
   if(owned&&payload?.assertContext){
    session={...session,ownedConversation:{...owned,assertCurrent(){owned.assertCurrent();payload.assertContext()}}}
   }
   if(capability==='compact')return compactBound(client,session,signal,cwd);
   if(payload?.visual){
    if(!desktop||client.qqMode||capability!=='text'||operation!=='art'||!isArtGrant(payload.visual)||payload.visual.engine!=='images')throw Error('原生绘画绑定已失效');
    const visual=payload.visual;
    const worker=new CodexProvider({cwd,visual,home:client.home,bin:client.bin,model:client.model,
      reasoningEffort:client.reasoningEffort,sessionStorage:'desktop-bridge'});
    return (async()=>{
     try{
      const answer=await worker.run({...session,cwd,signal,prompt:payload.text,plainChat:true,mode:'casual',access:'read-only'});
      return {text:await visual.capture(answer,client.home),timings:answer.timings};
     }finally{await worker.close()}
    })()
   }
   const isDesktopWork=desktop&&operation==='work';
   const qqSandbox=desktop&&client.qqMode&&!isDesktopWork?payload?.sandbox:undefined;
   const plainChat=desktop&&!isDesktopWork&&(!!qqSandbox||payload?.chatMode!=='codex');
   const progress=typeof onProgress==='function'?onProgress:typeof payload?.onProgress==='function'?payload.onProgress:undefined;
   const streamHooks=progress?{
    onProgress:value=>{
     if(typeof value==='string'&&!/^(?:Codex|DSH) 正在/.test(value))progress(value);
    },
    onEvent:ev=>{
     if(ev?.type==='message'&&ev.status==='inProgress'&&typeof ev.text==='string')progress(ev.text);
    },
   }:{};
   return client.run({...session,cwd,signal,qqSandbox,externalChat:payload.externalChat===true,...(role==='dsh'&&payload.externalChat?{qqAllowed:payload.allowed}:{}),...(payload.system?{system:payload.system}:{}),...streamHooks,mode:capability==='text'?'casual':'work',access:capability==='execute'?'execute':'read-only',prompt:payload.text,attachments:payload.attachments??[],plainChat,onApproval:async()=>false})
  },
  create({profileId,binding,root,config}){
   const options={cwd:config.chatCwd||config.workspace,...config[role]};
   if(!binding.legacy){
    const dir=containedPlainPath(root,path.join(root,'.local',role,'agents',profileId,binding.id));
    if(binding.model)options.model=binding.model;
    if(binding.effort)options.reasoningEffort=binding.effort;
    if(!fs.existsSync(options.cwd)&&(path.resolve(options.cwd)===path.resolve(root,'workspace')||config.chatCwd&&path.resolve(options.cwd)===path.resolve(config.chatCwd)))fs.mkdirSync(options.cwd,{recursive:true});
    if(desktop)Object.assign(options,{model:binding.model||undefined,reasoningEffort:binding.effort||'medium',home:path.join(homedir(),'.codex'),sessionStorage:'desktop-bridge'});
    else if(role==='codex')Object.assign(options,{home:dir,sessionStorage:'terminal'});
    else Object.assign(options,{storageRoot:root,runtimeCacheRoot:path.join(root,'.local','dsh-next-runtime'),dshHome:dir,sessionStoreRoot:path.join(dir,'native-sessions')});
   }
   if(desktop&&(config.qqMode||config.qqSandbox))Object.assign(options,{cwd:config.qqSandbox?.cwd||config.chatCwd||options.cwd,qqMode:true,allowMemories:config.allowMemories===true,...(config.qqSandbox?{qqSandbox:config.qqSandbox}:{})});
   const client=role==='codex'?new CodexProvider(options):new DshProvider(options);
   if(!binding.legacy){
    const probe=client.probe.bind(client);
    client.probe=async({signal,timeout}={})=>{
     const started=Date.now();
     if(role==='dsh'&&timeout)client.requestTimeoutMs=timeout;
     const r=await probe({includeLocalCatalog:role==='codex'});
     if(signal?.aborted||(!r.ok&&!r.localModels?.length))return r;
     const catalog={models:[],defaultModel:role==='dsh'?config.dsh.model:''};
     // The catalog is optional. A slow list must not invalidate a successful handshake.
     const budget=Math.min(15500,(timeout||45000)-(Date.now()-started)-500);
     let timer;
     try{
      const metadata=async()=>{
       const list=r.localModels||await client.getModelOptions();
       const models=list.filter(x=>typeof x?.id==='string'&&/^[^\s\x00-\x1f]{1,100}$/.test(x.id)).slice(0,160)
        .map(x=>({id:x.id,name:publicText(x.name,120)||x.id,isDefault:x.isDefault===true}));
       const native=r.ok&&role==='codex'&&!binding.model?await client.getNativeModelSettings().catch(()=>null):null;
       return {models,signedOut:!r.ok,defaultModel:role==='codex'?native?.model||models.find(m=>m.isDefault)?.id||'':catalog.defaultModel};
      };
      if(budget<=0)throw Error('连接已核验，剩余时间不足以查询模型目录');
      Object.assign(catalog,await Promise.race([metadata(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('原生模型目录读取超时')),budget)})]));
      if(!catalog.models.length)catalog.warning='客户端未返回可用模型名称';
     }catch(error){catalog.warning=publicText(error.message,160)||'原生目录读取失败'}
     finally{clearTimeout(timer)}
     return {...r,catalog,canCompact:typeof client.compactConversation==='function'&&client.persistentConversations===1&&(role==='codex'||r.sessionCompaction===true),capabilities:r.ok&& (role==='codex'||client.capabilities?.sessionPolicy===1&&client.capabilities?.sessionAccessControl===1&&r.persistenceReady===true)?['text','read',...(desktop||role==='dsh'&&client.capabilities?.approvalBridge===1&&client.capabilities?.sessionAccessControl===1?['execute']:[])]:[]}};
   }
   return client;
  }});
}
export function createAgents(host,backend,root){
 return new AgentRegistry({host,root,adapters:new AgentAdapters(adapters).register(chatApi),config:()=>backend.config()});
}
export async function compactBound(client,session,signal,cwd){
 const id=session?.sessionId;
 if(!id||!session.persistentConversation)throw Error('尚无既有原生会话');
 session.ownedConversation.assertCurrent();
 const result=await client.compactConversation(id,{signal,cwd});
 signal.throwIfAborted();
 session.ownedConversation.assertCurrent();
 if((result.threadId??result.sessionId)!==id)throw Error('原生会话编号不一致');
 return {compacted:result.compacted===true};
}
