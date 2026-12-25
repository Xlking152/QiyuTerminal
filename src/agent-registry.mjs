import {publicText} from './providers/telemetry.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {requireOk,isId} from './extension-contracts.mjs';
import {MemoryService} from './memory-service.mjs';
import {chatWorkspaceDir} from './native-lounge.mjs';

export class AgentAdapters extends Map {
 register(a){
  requireOk(isId(a.id)&&!this.has(a.id)&&a.host===1&&['api','cli','mcp','http','ws','managed'].includes(a.protocol)
   &&Array.isArray(a.capabilities)&&a.capabilities.every(x=>typeof x==='string')&&typeof a.label==='string','适配器声明无效或重复');
  this.set(a.id,Object.freeze({...a,capabilities:Object.freeze([...a.capabilities])}));
  return this;
 }
 describe(){
  return [...this.values()].map(({id,protocol,label,capabilities,create,requirements=[],onboarding,warmUp=false,nativeMemory='unverified'})=>
   ({id,protocol,label,capabilities,requirements,...(onboarding?{onboarding}:{}),...(warmUp?{warmUp:true}:{}),nativeMemory,available:typeof create==='function'}));
 }
}
function field(value,max=100){
 requireOk(typeof value==='string'&&value.length<=max&&!/[\r\n\0]/.test(value),'请核对输入长度和格式');
 return value.trim();
}
 export class AgentRegistry{
 #apiKeys=new WeakMap();
 constructor({host,root,adapters,seeds=[],config=()=>({}),allowed=()=>true,idle=()=>{},idleTtlMs=0,autoCompactTokens=80_000,autoWarmUp=false}){
  Object.assign(this,{host,root,adapters,config,allowed,idle,idleTtlMs,autoCompactTokens,autoWarmUp});
  this.db=host.db;
  host.participant=(id,scope,activity)=>{
   if(!this.active(id)||!this.checks.get(id)?.capabilities.includes('activity'))return false;
   const adapter=this.adapters.get(this.current(this.profile(id))?.adapterId);
   return adapter?.present?.({id,scope,activity})===true;
  };
  this.db.exec('CREATE TABLE IF NOT EXISTS agent_profiles(id TEXT PRIMARY KEY, record TEXT NOT NULL)');
  this.checks=new Map();this.busy=new Map();this.queues=new Map();
  this.pool=new Map();this.threadOwners=new Map();this.compacting=new Map();
  this.quotaCache=new Map();this.externalChatVerified=new Map();
  this.db.exec('CREATE TABLE IF NOT EXISTS agent_calls(key TEXT PRIMARY KEY,status TEXT NOT NULL,created INTEGER NOT NULL)');
  this.legacy=new Map(seeds.map(s=>[s.id,s]));
  for(const {id,adapterId,name='',display=false} of seeds)if(!this.read(id)){
   const binding=adapterId?{id:randomUUID(),adapterId,model:'',environment:'原有环境',legacy:true}:null;
   this.save({id,name,enabled:!display,display,bindings:binding?[binding]:[],selected:binding?.id||null,revision:1});
  }
 }
 read(id){return JSON.parse(this.db.prepare('SELECT record FROM agent_profiles WHERE id=?').get(id)?.record||'null')}
 save(p){this.db.prepare('INSERT INTO agent_profiles VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record').run(p.id,JSON.stringify(p))}
 ids(){return this.db.prepare('SELECT id FROM agent_profiles ORDER BY rowid').all().map(r=>r.id)}
 profile(id){
  const p=typeof id==='string'&&this.read(id);
  requireOk(p&&p.id===id,'助手不存在');
  return p;
 }
 current(p){return p.bindings.find(b=>b.id===p.selected)}
 active(id){
  const p=typeof id==='string'&&this.read(id);
  return Boolean(p?.enabled&&!p.display&&this.allowed(id));
 }
 view(p,identities={}){
  const b=this.current(p),adapter=this.adapters.get(b?.adapterId),check=this.checks.get(p.id);
  return {...p,originalAdapter:this.legacy.get(p.id)?.adapterId,active:!!(p.enabled&&!p.display&&this.allowed(p.id)),legacy:this.legacy.has(p.id)&&!p.display,
   label:p.name||identities[p.id]?.name||b?.model||adapter?.label||'本地助手',
   catalog:b&&!b.legacy?this.host.read('profile.'+p.id,'catalog.'+b.id):null,probeDetail:check?.detail||'',
   quota:this.quotaCache.get(p.id)||null,
   canCompact:check?.canCompact===true,verified:check?.ok===true,capabilities:check?.capabilities||[],status:p.display?'未接入':!p.enabled?'已停用':!b?'未接入':!adapter?.create?'待适配':check?.ok?'授权已核验':check?'检查未通过':'待检查'};
 }
 snapshot(identities){
  return {profiles:this.db.prepare('SELECT record FROM agent_profiles ORDER BY rowid').all().map(row=>this.view(JSON.parse(row.record),identities)),adapters:this.adapters.describe()};
 }
 async _dropPoolEntry(entry,expectedRunId=entry?.runId){
  if(!entry)return false;
  const current=this.pool.get(entry.key);
  if(!current||current!==entry||(expectedRunId&&current.runId!==expectedRunId))return false;
  this.pool.delete(entry.key);
  clearTimeout(entry.timer);
  for(const [tid,owner] of this.threadOwners){
   const ownerKey=typeof owner==='string'?owner:owner?.key;
   const ownerRunId=typeof owner==='string'?null:owner?.runId;
   if(ownerKey===entry.key&&(!ownerRunId||ownerRunId===entry.runId))this.threadOwners.delete(tid);
  }
  try{await entry.client.close?.()}catch{}
  return true;
 }
 _touchPoolEntry(entry){
  if(!entry)return;
  const current=this.pool.get(entry.key);
  if(current!==entry||current.runId!==entry.runId)return;
  clearTimeout(entry.timer);
  if(this.idleTtlMs>0){
   entry.timer=setTimeout(()=>{
    const live=this.pool.get(entry.key);
    if(live===entry&&live.runId===entry.runId&&!entry.inUse)void this._dropPoolEntry(entry,entry.runId);
   },this.idleTtlMs);
   entry.timer.unref?.();
  }
 }
 async evict(id,channelType=null){
  const targets=[...this.pool.values()].filter(e=>(!id||e.profileId===id)&&(!channelType||e.channelType===channelType));
  await Promise.allSettled(targets.map(e=>this._dropPoolEntry(e,e.runId)));
 }
 isCompacting(id){return this.compacting.has(id)}
 supportsWarmUp(id){
  const p=this.read(id),b=p&&this.current(p);
  if(!b||!this.active(id))return false;
  const a=this.adapters.get(b.adapterId);
  return Boolean(a?.create&&(a.warmUp===true||b.adapterId==='builtin.codex-desktop'));
 }
 warmUpAll({onStatus=()=>{}}={}){
  const jobs=[];
  for(const id of this.ids()){
   if(!this.supportsWarmUp(id))continue;
   jobs.push(this.warmUp(id,{onStatus:s=>onStatus({id,...s})}).catch(()=>false));
  }
  return Promise.allSettled(jobs);
 }
 warmUp(id,{onStatus=()=>{}}={}){
  if(!this.active(id)||this.busy.has(id))return Promise.resolve(false);
  const p=this.profile(id),b=this.current(p);
  if(!b||!this.supportsWarmUp(id))return Promise.resolve(false);
  const config=this.config()||{};
  const cwd=config.chatWorkspace?chatWorkspaceDir(config,'owner-'+id):(config.workspace||'');
  if(!cwd)return Promise.resolve(false);
  const isDesktopCodex=b.adapterId==='builtin.codex-desktop';
  const poolKey=isDesktopCodex?JSON.stringify([id,b.id,'owner-chat']):JSON.stringify([id,b.id,'owner-chat',cwd]);
  if(this.pool.has(poolKey))return Promise.resolve(true);
  return this.enqueue(id,async()=>{
   const latest=this.read(id),cur=latest&&this.current(latest);
   if(!latest||!this.active(id)||!cur||cur.id!==b.id||latest.revision!==p.revision||this.pool.has(poolKey))return false;
   const latestCfg=this.config()||{};
   const latestCwd=latestCfg.chatWorkspace?chatWorkspaceDir(latestCfg,'owner-'+id):(latestCfg.workspace||cwd);
   if(!latestCwd)return false;
   const providerConfig=isDesktopCodex
    ?{...latestCfg,workspace:latestCwd,chatCwd:latestCwd,qqMode:true,allowMemories:true}
    :{...latestCfg,workspace:latestCwd,chatCwd:latestCwd};
   const client=this.provider(latest,cur,providerConfig);
   if(typeof client.warmUp!=='function'){await client.close?.().catch(()=>{});return false}
   const entry={runId:randomUUID(),key:poolKey,profileId:id,bindingId:cur.id,channelType:'owner-chat',revision:latest.revision,client,externalChatVerified:false,inUse:true,timer:null};
   this.pool.set(poolKey,entry);
   try{
    onStatus({phase:'started'});
    const res=await client.warmUp();
    const live=this.pool.get(poolKey);
    if(res?.ok&&live===entry&&live.runId===entry.runId&&this.read(id)?.revision===latest.revision){
     entry.inUse=false;
     this._touchPoolEntry(entry);
     onStatus({phase:'ready'});
     return true;
    }
    await this._dropPoolEntry(entry,entry.runId);
    onStatus({phase:'failed'});
    return false;
   }catch{
    await this._dropPoolEntry(entry,entry.runId);
    onStatus({phase:'failed'});
    return false;
   }
  }).catch(()=>false);
 }
 scheduleAutoCompact(id,{roomId,conversationKey,chatCwd,channelType='lounge',sessionOptions,usage,threshold=this.autoCompactTokens,force=false,onStatus=()=>{}}={}){
  const tokens=Number(usage?.totalTokens)||0;
  if(!force&&(!Number.isFinite(threshold)||threshold<=0||tokens<threshold))return false;
  const check=this.checks.get(id);
  if(!this.active(id)||!check?.canCompact)return false;
  const lockKey=id+':'+(conversationKey||roomId||'default');
  if(this.compacting.get(id)?.lockKey===lockKey)return false;
  const record={lockKey,roomId,conversationKey,startedAt:Date.now()};
  this.compacting.set(id,record);
  setImmediate(()=>{
   void (async()=>{
    try{
     onStatus({phase:'started',tokens});
     const res=await this.invoke(id,{operation:'compact',roomId,conversationKey,chatCwd,channelType,sessionOptions,source:'auto-compact-'+randomUUID(),capability:'compact',timeout:240000});
     onStatus({phase:'done',compacted:res?.compacted===true,tokens});
    }catch(error){
     onStatus({phase:'failed',error:publicText(error?.message,180)||'自动压缩失败'});
    }finally{
     if(this.compacting.get(id)===record)this.compacting.delete(id);
    }
   })();
  });
  return true;
 }
 warmUpGroup(id,cwd,{onStatus=()=>{}}={}){
  if(!this.active(id)||this.busy.has(id)||!cwd)return Promise.resolve(false);
  const p=this.profile(id),b=this.current(p);
  if(!b||!this.supportsWarmUp(id))return Promise.resolve(false);
  const isDesktopCodex=b.adapterId==='builtin.codex-desktop';
  const isAgy=b.adapterId==='local.agy';
  const poolKey=isDesktopCodex?JSON.stringify([id,b.id,'group-chat']):JSON.stringify([id,b.id,'group-chat',cwd]);
  if(this.pool.has(poolKey))return Promise.resolve(true);
  return this.enqueue(id,async()=>{
   const latest=this.read(id),cur=latest&&this.current(latest);
   if(!latest||!this.active(id)||!cur||cur.id!==b.id||latest.revision!==p.revision||this.pool.has(poolKey))return false;
   const latestCfg=this.config()||{};
   const providerConfig=isDesktopCodex
    ?{...latestCfg,workspace:cwd,chatCwd:cwd,qqMode:true,allowMemories:false}
    :isAgy
     ?{...latestCfg,workspace:cwd,chatCwd:cwd,qqMode:true,isolateCustomizations:true}
     :{...latestCfg,workspace:cwd,chatCwd:cwd};
   const client=this.provider(latest,cur,providerConfig);
   if(typeof client.warmUp!=='function'){await client.close?.().catch(()=>{});return false}
   const verifiedKey=id+':'+cur.id;
   const entry={runId:randomUUID(),key:poolKey,profileId:id,bindingId:cur.id,channelType:'group-chat',revision:latest.revision,client,externalChatVerified:this.externalChatVerified.get(verifiedKey)===true,inUse:true,timer:null};
   this.pool.set(poolKey,entry);
   try{
    onStatus({phase:'started'});
    const res=await client.warmUp();
    const live=this.pool.get(poolKey);
    if(res?.ok&&live===entry&&live.runId===entry.runId&&this.read(id)?.revision===latest.revision){
     entry.inUse=false;
     this._touchPoolEntry(entry);
     onStatus({phase:'ready'});
     return true;
    }
    await this._dropPoolEntry(entry,entry.runId);
    onStatus({phase:'failed'});
    return false;
   }catch{
    await this._dropPoolEntry(entry,entry.runId);
    onStatus({phase:'failed'});
    return false;
   }
  }).catch(()=>false);
 }
 cancel(id){
  this.busy.get(id)?.abort();this.checks.delete(id);
  for(const k of this.externalChatVerified.keys())if(k.startsWith(id+':'))this.externalChatVerified.delete(k);
  void this.evict(id);
 }
 enqueue(id,job){
  const previous=this.queues.get(id)||Promise.resolve();
  const run=previous.catch(()=>{}).then(job);
  this.queues.set(id,run);
  const done=()=>{if(this.queues.get(id)===run)this.queues.delete(id)};
  run.then(done,done);
  return run;
 }
 provider(p,b,config){
  const a=this.adapters.get(b?.adapterId);
  requireOk(this.active(p.id)&&a?.create,'未启用或待适配');
  return a.create({profileId:p.id,binding:b,root:this.root,config});
 }
 async invoke(id,{operation='probe',roomId,conversationKey,chatCwd,channelType,sessionOptions,source,capability,payload,signal,timeout,apiKey,onQueued,onProgress}={}){
  const p=this.profile(id),b=this.current(p);
  requireOk(b&&this.active(id),'请先启用并选择接入');
  const login=operation==='login',a=this.adapters.get(b.adapterId),probe=operation==='probe'||login;
  if(login)requireOk(!b.legacy&&b.adapterId==='builtin.codex'&&!this.busy.has(id),'请先选择空闲的独立 Codex 绑定');
  requireOk(a?.create&&(!probe||a.capabilities.includes('probe')),'此接入待适配');
  timeout??=login?180000:probe&&b.adapterId==='builtin.dsh'?90000:probe?45000:20000;
  requireOk(Number.isSafeInteger(timeout)&&timeout>0&&timeout<=240000);
  let key;
  if(!probe){
   requireOk(typeof source==='string'&&source.length&&source.length<=180&&(operation==='compact'?capability==='compact'&&a.nativeSession&&this.checks.get(id)?.canCompact:a.capabilities.includes(capability)&&this.checks.get(id)?.capabilities.includes(capability))&&a.invoke,'未核验的能力或重复来源');
   key=createHash('sha256').update(JSON.stringify([id,source])).digest('hex');
   requireOk(this.db.prepare("INSERT OR IGNORE INTO agent_calls VALUES(?,'reserved',?)").run(key,Date.now()).changes===1,'重复来源，已处理或结果未知');
  }
  if(operation!=='compact'&&this.compacting.has(id)){
   try{onQueued?.('后台正在压缩上下文，新消息已排队等待…')}catch{}
  }
  const pending=this.enqueue(id,async()=>{
   requireOk(this.profile(id).revision===p.revision,'旧绑定已取消');
   const abort=new AbortController();
   const scope=AbortSignal.any([abort.signal,AbortSignal.timeout(timeout),...(signal?[signal]:[])]);
   scope.throwIfAborted();
   const config=this.config();
   const qq=operation==='qq'&&['builtin.codex-desktop','local.agy'].includes(b.adapterId);
   if(qq)requireOk(payload.externalChat===true&&payload.sandbox?.current()&&payload.allowed(),'QQ 沙箱已关闭');
   const isDesktopCodex=b.adapterId==='builtin.codex-desktop';
   const isAgy=b.adapterId==='local.agy';
   const isPrivateScope=sessionOptions?.privateChat===true||conversationKey==='owner-private';
   const isManagedChat=isDesktopCodex&&(
    operation==='qq'||
    (operation==='chat'&&payload?.chatMode!=='codex')||
    (operation==='compact'&&['lounge','qq','managed-chat','owner-chat','group-chat'].includes(channelType||'lounge'))
   );
   const isWarmPrivateChat=!isDesktopCodex&&a?.warmUp===true&&isPrivateScope&&['chat','qq','compact'].includes(operation);
   const effectiveChannel=isManagedChat?(isPrivateScope?'owner-chat':'group-chat'):isWarmPrivateChat?'owner-chat':(isAgy&&!isPrivateScope&&['chat','qq'].includes(operation)?'group-chat':(channelType||(operation==='qq'?'qq':operation==='work'?'work':(operation==='chat'&&payload?.chatMode==='codex'?'lounge-codex':'lounge'))));
   const effectiveCwd=qq?payload.sandbox.cwd:operation==='work'?payload.directory:(chatCwd||config.workspace||'');
   const poolable=!probe&&['chat','qq','compact'].includes(operation)&&(a?.warmUp===true||['builtin.codex-desktop','builtin.codex','builtin.dsh','local.agy'].includes(b.adapterId));
   const poolKey=poolable?(isManagedChat?JSON.stringify([id,b.id,effectiveChannel]):JSON.stringify([id,b.id,effectiveChannel,effectiveCwd])):null;
   let poolEntry=poolKey?this.pool.get(poolKey):null;
   if(poolEntry&&poolEntry.revision!==p.revision){await this._dropPoolEntry(poolEntry,poolEntry.runId);poolEntry=null}
   let client;
   if(poolEntry){
    clearTimeout(poolEntry.timer);
    poolEntry.inUse=true;
    client=poolEntry.client;
   }else{
    const providerConfig=isManagedChat?{...config,workspace:effectiveCwd,chatCwd:effectiveCwd,qqMode:true,allowMemories:isPrivateScope}
     :isAgy?{...config,workspace:effectiveCwd,chatCwd:effectiveCwd,qqMode:operation==='qq',isolateCustomizations:!isPrivateScope}
     :operation==='work'?{...config,workspace:payload.directory}
     :chatCwd?{...config,workspace:chatCwd,chatCwd}
     :config;
    client=this.provider(p,b,providerConfig);
    if(poolKey){
     poolEntry={runId:randomUUID(),key:poolKey,profileId:id,bindingId:b.id,channelType:effectiveChannel,revision:p.revision,client,externalChatVerified:false,inUse:true,timer:null};
     this.pool.set(poolKey,poolEntry);
    }
   }
   this.busy.set(id,abort);
   let closed,failed=false,keepWarmOnFail=false;
   const close=()=>closed??=Promise.resolve().then(()=>poolEntry?this._dropPoolEntry(poolEntry,poolEntry.runId):client.close?.()).catch(()=>{});
   scope.addEventListener('abort',close,{once:true});
   try{
    const cancelled=new Promise((_,reject)=>scope.addEventListener('abort',()=>{
     if(scope.reason?.name==='TimeoutError'){
      const diag=publicText(client.timeoutDiagnostic?.(),180);
      reject(Object.assign(Error('调用超时（'+Math.round(timeout/1000)+'秒'+(diag?'，'+diag:'')+'）'),{name:'TimeoutError'}));
     }else reject(scope.reason);
    },{once:true}));
    if(login){
     await Promise.race([cancelled,client.loginIfNeeded(scope)]);
     scope.throwIfAborted();
     timeout=20000;
    }
    const api=b.adapterId==='local.api';
    if(operation==='qq'){
     requireOk(capability==='text'&&payload.allowed(),'群聊已停止');
     if(!api&&(!qq||b.adapterId==='local.agy')){
      const verifiedKey=id+':'+b.id;
      const alreadyVerified=poolEntry?.externalChatVerified||this.externalChatVerified.get(verifiedKey)===true;
      if(!alreadyVerified){
       const report=await Promise.race([cancelled,client.probeExternalChat?.()]);
       requireOk(report?.ok&&report.toolsDisabled&&['builtin.dsh','local.agy'].includes(b.adapterId),'未核验无工具闲聊');
       this.externalChatVerified.set(verifiedKey,true);
       if(poolEntry)poolEntry.externalChatVerified=true;
      }else if(poolEntry){
       poolEntry.externalChatVerified=true;
      }
     }
     scope.throwIfAborted();requireOk(payload.allowed(),'群聊已停止');
    }
    if(api)requireOk(probe||['chat','qq'].includes(operation)&&roomId&&capability==='text','模型 API 仅支持文本聊天');
    const auth=api?{apiKey:probe?apiKey:this.#apiKeys.get(this.checks.get(id))}:{};
    if(operation==='chat')payload?.assertContext?.();
    const wantSession=!probe&&(['chat','compact'].includes(operation)||(operation==='qq'&&payload?.persistent===true))&&(roomId||conversationKey)&&a.nativeSession;
    const session=wantSession?a.nativeSession(this.db,id,b.id,roomId||conversationKey,client,scope,{...(sessionOptions||{}),...(conversationKey?{conversationKey}:{}),...(effectiveCwd?{cwd:effectiveCwd}:{})}) : undefined;
    // Hand off an active native writer cleanly if this persistent thread was last held by another channel pool.
    if(session?.sessionId&&poolKey){
     const previousOwner=this.threadOwners.get(session.sessionId);
     const prevKey=typeof previousOwner==='string'?previousOwner:previousOwner?.key;
     const prevRunId=typeof previousOwner==='string'?null:previousOwner?.runId;
     if(prevKey&&prevKey!==poolKey){
      const other=this.pool.get(prevKey);
      if(other&&(!prevRunId||other.runId===prevRunId))await this._dropPoolEntry(other,other.runId);
     }
    }
    const progressCb=typeof onProgress==='function'?onProgress:typeof payload?.onProgress==='function'?payload.onProgress:undefined;
    const result=await Promise.race([cancelled,probe?client.probe({signal:scope,timeout,...auth}):a.invoke(client,{id,operation,capability,payload,signal:scope,cwd:effectiveCwd,...auth,...(session?{session}:{}),...(progressCb?{onProgress:progressCb}:{})})]);
    scope.throwIfAborted();
    requireOk(this.profile(id).revision===p.revision,'运行绑定发生变化');
    if(!probe){
     const activeThread=result?.sessionId||session?.sessionId;
     if(activeThread&&poolKey&&poolEntry)this.threadOwners.set(activeThread,{key:poolKey,runId:poolEntry.runId});
     return result;
    }
    const ok=result?.ok===true;
    const capabilities=ok?a.capabilities.filter(x=>x==='probe'||result.capabilities?.includes(x)&&b.rules?.[x]!==false&&(x!=='execute'||b.rules?.read!==false)):[];
    const detail=publicText(ok?result.catalog?.warning:result?.detail,300)||(ok?'':'客户端未返回失败原因');
    if(result.catalog&&!b.legacy&&(ok||result.catalog.signedOut&&b.adapterId==='builtin.codex')){
     const slot='catalog.'+b.id;
     if(result.catalog.models.length)this.host.save('profile.'+id,slot,result.catalog);
    }
    if(result?.quota)this.quotaCache.set(id,result.quota);
    this.checks.set(id,{ok,capabilities,detail,canCompact:capabilities.includes('text')&&result.canCompact===true});
    if(api&&ok)this.#apiKeys.set(this.checks.get(id),apiKey);
    if(ok&&this.autoWarmUp&&this.supportsWarmUp(id)&&capabilities.includes('text')){
     setImmediate(()=>void this.warmUp(id));
    }
    return {ok,capabilities,detail};
   }catch(error){failed=true;keepWarmOnFail=error?.keepWarmProcess===true;throw error}
   finally{
    scope.removeEventListener('abort',close);
    try{
     if(poolEntry){
      const live=this.pool.get(poolEntry.key);
      if(live===poolEntry&&live.runId===poolEntry.runId){
       poolEntry.inUse=false;
       if((failed&&!keepWarmOnFail)||scope.aborted)await close();
       else this._touchPoolEntry(poolEntry);
      }
     }else{
      await close();
     }
    }finally{this.busy.delete(id)}
   }
  });
  if(probe)return pending;
  const finish=status=>this.db.prepare('UPDATE agent_calls SET status=? WHERE key=?').run(status,key);
  try{const value=await pending;finish('returned');return value}
  catch(error){finish('failed-or-unknown');throw error}
 }
 async manage(v){
  const op=v.operation;
  if(op==='list')return this.snapshot();
  if(op==='quota')return this.readQuota(v);
  if(op==='create'){
   const name=field(v.name||'',24);
   const p={id:randomUUID(),revision:1,name,enabled:false,bindings:[],selected:null};
   if(v.adapterId)this.bind(p,v);
   requireOk(name||p.selected,'请填写名称或选择适配器');
   this.save(p);return this.view(p);
  }
  const p=this.profile(v.id);
  if(op==='apiProbeData'){
   const b=this.current(p),sealed=b&&this.host.read('profile.'+p.id,'key.'+b.id);
   requireOk(v.revision===p.revision&&b?.adapterId==='local.api'&&sealed,'请先保存 API 配置');
   return {url:b.url,sealed,bindingId:b.id}
  }
  if(op==='configure'){
   requireOk(p.revision===v.revision&&!this.legacy.has(p.id)&&!this.busy.has(p.id),'请刷新档案或等待当前任务完成');
   const adapterId=field(v.adapterId),model=field(v.model||''),effort=field(v.effort);
   requireOk(['low','medium','high','xhigh'].includes(effort)||adapterId==='local.api'&&effort==='default');
   const api=adapterId==='local.api';
   requireOk(api||this.adapters.has(adapterId)||adapterId==='local.agy','未登记适配器');
   let url='';
   if(api){
    const u=new URL(v.url);
    requireOk((u.protocol==='https:'||u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname))&&!u.username&&!u.password&&!u.search&&!u.hash&&model,'请填写 HTTPS 服务地址与模型');
    url=u.href.replace(/\/+$/,'')
   }
   let b=p.bindings.find(x=>x.id===v.bindingId&&x.adapterId===adapterId&&(!api||x.url===url));
   if(!b)b={id:randomUUID(),adapterId,environment:adapterId==='builtin.codex-desktop'?'原生账号 · 独立会话':'独立环境'};
   if(api){
    const params=v.params===undefined?{}:v.params;
    const ranges={temperature:[0,2],top_p:[0,1],max_tokens:[1,1000000],max_completion_tokens:[1,1000000]};
    requireOk(params&&typeof params==='object'&&!Array.isArray(params)&&!(params.max_tokens&&params.max_completion_tokens)&&
     Object.entries(params).every(([k,n])=>Object.hasOwn(ranges,k)&&Number.isFinite(n)&&n>=ranges[k][0]&&n<=ranges[k][1]&&(!k.startsWith('max_')||Number.isInteger(n))),'请核对模型参数名称、范围和令牌上限');
    b.params=params;
    const slot='key.'+b.id;
    requireOk(v.sealed||this.host.read('profile.'+p.id,slot),'新地址需要单独填写密钥');
    if(v.sealed)this.host.save('profile.'+p.id,slot,v.sealed);
    b.url=url
   }
   b.model=model;b.effort=effort;
   b.rules=Object.fromEntries(['text','memory','read','execute'].map(k=>[k,v.rules?.[k]===true]));
   if(api)b.rules={text:b.rules.text,memory:false,read:false,execute:false};
   else if(adapterId==='local.agy'||adapterId==='builtin.codex-desktop')b.rules={text:b.rules.text,memory:false,read:b.rules.read,execute:b.rules.execute};
   if(!p.bindings.includes(b))p.bindings.push(b);
   p.selected=b.id;p.revision++;this.cancel(p.id);this.save(p);return true
  }
  if(op==='artwork'){
   requireOk(!this.legacy.has(p.id)&&['avatar','art'].includes(v.kind));
   const slot='image.'+v.kind;
   if(v.value===undefined)return this.host.read('profile.'+p.id,slot);
   requireOk(v.revision===p.revision&&typeof v.value==='string'&&v.value.length<1800000&&/^data:image\/webp;base64,[a-zA-Z0-9+/]+=*$/.test(v.value),'图片格式或大小无效');
   this.host.save('profile.'+p.id,slot,v.value);
   return true;
  }
  if(op==='memory'||op==='notes'||op==='withdraw'){
   return MemoryService.localProfile(this,v);
  }
  requireOk(v.revision===p.revision,'档案已变化，请刷新');
  if(op==='probe'||op==='login'||op==='apiVerify'){
   const binding=this.current(p);
   if(op==='apiVerify'||binding?.adapterId==='local.api')
    requireOk(op==='apiVerify'&&binding?.adapterId==='local.api'&&binding.id===v.bindingId&&binding.url&&v.apiKey,'请先保存配置并核验模型 API');
   if(op==='login')requireOk(this.current(p)?.adapterId==='builtin.codex'&&!this.current(p).legacy&&!this.busy.has(p.id),'请先选择空闲的独立 Codex 绑定');
   if(this.current(p)?.legacy)this.idle();
   this.checks.delete(p.id);
   try{return await this.invoke(p.id,op==='apiVerify'?{operation:'probe',apiKey:v.apiKey}:{operation:op})}
   catch(error){
    const b=this.current(p),seconds=op==='login'?180:b?.adapterId==='builtin.dsh'?90:op==='probe'?45:20;
    const reason=error?.name==='TimeoutError'?(op==='login'?'登录与核验超过 ':'连接测试超过 ')+seconds+' 秒，请检查客户端启动及 SDK 准备进度':error?.name==='AbortError'?'连接检查已取消':publicText(error?.message,240)||'客户端未返回错误说明';
    const detail=(this.adapters.get(b?.adapterId)?.label||'本机助手')+' · '+reason;
    if(this.profile(p.id).revision===p.revision)this.checks.set(p.id,{ok:false,detail,capabilities:[]});
    return {ok:false,detail,capabilities:[]}
   }
  }
  if(this.legacy.has(p.id)&&!p.display)this.idle();
  if(op==='edit'){
   requireOk(!this.legacy.has(p.id)||p.display,'请在私人藏书室编辑');
   p.name=field(v.name,24);
   if(v.bio!==undefined)p.bio=field(v.bio,500);
  }else if(op==='enable'||op==='disable'){
   requireOk(!p.display,'仅展示档案尚未接入');p.enabled=op==='enable';
  }else if(op==='bind'){
   requireOk(!p.display,'仅展示档案尚未接入');this.bind(p,v);
  }else if(op==='select'||op==='unbind'){
   const b=p.bindings.find(x=>x.id===v.bindingId);
   requireOk(b,'绑定不存在');
   if(op==='select')p.selected=b.id;
   else{
    if(!b.legacy)this.host.save('profile.'+p.id,'catalog.'+b.id,null);
    if(b.adapterId==='local.api')this.host.save('profile.'+p.id,'key.'+b.id,null);
    p.bindings=p.bindings.filter(x=>x!==b);
    if(p.selected===b.id)p.selected=null;
   }
  }else throw Error('未知的助手操作');
  this.cancel(p.id);p.revision++;this.save(p);
  return this.view(p);
 }
 bind(p,v){
  requireOk(this.adapters.has(v.adapterId),'未登记的适配器');
  const b={id:randomUUID(),adapterId:v.adapterId,model:field(v.model||''),environment:field(v.environment||'独立环境',48)};
  if(v.adapterId==='builtin.codex-desktop')b.environment='原生账号 · 独立会话';
  if(this.legacy.get(p.id)?.adapterId===v.adapterId&&!p.bindings.some(x=>x.legacy)&&v.restore===true){
   b.legacy=true;b.environment='原有环境';b.model='';
  }
  p.bindings.push(b);p.selected??=b.id;
 }
 async readQuota({id,force=false}={}){ 
  const targetIds=id?[id]:this.ids().filter(pid=>this.active(pid));
  const out={};
  const now=Date.now();
  await Promise.all(targetIds.map(async pid=>{
   const p=this.read(pid);
   const b=p&&this.current(p);
   if(!p||!b||!this.active(pid))return;
   if(!['builtin.codex-desktop','builtin.codex','local.agy'].includes(b.adapterId))return;
   const existing=this.quotaCache.get(pid);
   if(!force&&existing&&existing.ok&&now-(existing.fetchedAt||0)<60_000&&existing.level!=='critical'){
    out[pid]={...existing,cached:true};
    return;
   }
   const pooled=[...this.pool.values()].find(e=>e.profileId===pid&&e.bindingId===b.id&&!e.inUse);
   if(pooled&&typeof pooled.client?.readQuota==='function'){
    try{
     const snap=await pooled.client.readQuota({force});
     this.quotaCache.set(pid,snap);
     out[pid]=snap;
     return;
    }catch{}
   }
   let client;
   try{
    client=this.provider(p,b,this.config());
    if(typeof client.readQuota!=='function')return;
    const snap=await client.readQuota({force});
    this.quotaCache.set(pid,snap);
    out[pid]=snap;
   }catch(error){
    const snap={provider:b.adapterId==='local.agy'?'agy':'codex',ok:false,level:'unknown',summary:publicText(error?.message,120)||'额度读取失败',items:[],fetchedAt:Date.now(),cached:false};
    this.quotaCache.set(pid,snap);
    out[pid]=snap;
   }finally{
    await client?.close?.().catch(()=>{});
   }
  }));
  return id?(out[id]||null):{quotas:out};
 }
 close(){for(const abort of this.busy.values())abort.abort();void this.evict()}
}
