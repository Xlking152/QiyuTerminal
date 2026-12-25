import path from 'node:path';
import {randomUUID} from 'node:crypto';

const key=s=>[s.role,s.groupId,s.projectId,s.generation,s.mode,s.access,s.topicId||'default',s.profile||'default'].join(':');
/** Runtime-only cursors. SQLite remains the sole durable conversation archive. */
export class TerminalConversations {
  constructor({data,now=Date.now,settingsFor,bindings,seed}){Object.assign(this,{data,now,settingsFor,bindings,seed});this.entries=new Map();this.pendingCloses=new Set();}
  persistent(scope){return scope.mode==='casual'&&scope.access!=='execute'&&(scope.role==='codex'||scope.role==='dsh'&&this.data.getSetting('dsh-durable-version',0)===1);}
  registerProvider(role,provider){
    if(role!=='dsh'||provider?.persistentConversations!==1)return;
    const expected=path.resolve(this.data.root||this.bindings.root,'.local','dsh','native-sessions');
    if(provider.nativeMode||provider.persistenceContractVersion!==1||!provider.sessionStoreRoot||path.resolve(provider.sessionStoreRoot)!==expected)throw new Error('DSH持久适配的版本或私有目录未核对，未启用。');
    this.data.setSetting('dsh-durable-version',1);
  }
  alive(entry){
    const child=entry?.provider?.child;
    return Boolean(entry?.sessionId&&child&&child===entry.child&&child.exitCode==null&&child.signalCode==null&&!child.killed&&
      (entry.role!=='codex'||entry.provider.terminalThreads?.has(entry.sessionId)));
  }
  entry(scope,{proposedVersion}={}) {
    const id=key(scope),signature=JSON.stringify(this.settingsFor(scope.role));let entry=this.entries.get(id);
    if(entry && (entry.sessionId&&!this.alive(entry)&&!entry.active || entry.signature!==signature || entry.expiresAt!=null&&entry.expiresAt<=this.now() ||
      proposedVersion&&entry.version&&entry.version!==proposedVersion)) {
      this.retire(id,entry);entry=null;
    }
    if(!entry){entry={...scope,token:randomUUID(),signature,seq:0,version:null,managedCharacters:0,sourceRefs:[],autoDependencies:[],createdAt:this.now()};this.entries.set(id,entry);}
    return entry;
  }
  cursor(scope,{seq,version,proposedVersion}={}) {
    if(this.bindings&&this.persistent(scope))return this.bindings.cursor(scope,{seq,version});
    const entry=this.entry(scope,{proposedVersion});
    if(seq!==undefined&&this.alive(entry)){entry.seq=seq;if(version)entry.version=version;}
    return {seq:entry.seq,version:entry.version,token:entry.token};
  }
  retire(id,entry){
    const needsClose=this.alive(entry)||entry.active;
    entry.compactionController?.abort(new Error('上下文范围已变化，压缩中止。'));
    if(this.entries.get(id)===entry)this.entries.delete(id);entry.active?.abort(new Error('终端上下文已失效。'));
    if(!entry.provider||!needsClose)return;
    // One adapter may hold several isolated read-only contexts. Retiring an old
    // context must not interrupt a different context's in-flight reply.
    if([...this.entries.values()].some(other=>other.provider===entry.provider&&other.active))this.pendingCloses.add(entry.provider);
    else {this.pendingCloses.delete(entry.provider);void entry.provider.close().catch(()=>{});}
  }
  invalidate(scope={}){
    this.bindings?.invalidate(scope,scope.reason);
    for(const[id,entry]of this.entries)if(!scope.role||entry.role===scope.role) {
      if(scope.groupId&&entry.groupId!==String(scope.groupId)||scope.projectId&&entry.projectId!==scope.projectId)continue;
      if(scope.mode&&entry.mode!==scope.mode||scope.topicId&&entry.topicId!==scope.topicId||scope.access&&entry.access!==scope.access)continue;
      if(scope.profile&&entry.profile!==scope.profile)continue;
      this.retire(id,entry);
    }
  }
  async run(provider,input,task,scope){
    const scoped={...scope,mode:input.mode,access:input.access,topicId:task.topicId||'default',profile:input.lightTask?input.lightProfile||'light-'+input.lightTarget:'default'};
    const assertPlan=()=>{
      if(input.mode==='casual'&&input.access!=='read-only')throw new Error('闲聊上下文不能获得工作权限。');
      if(input.lightTask&&(input.mode!=='work'||input.access!=='read-only'||task.workflow?.kind!=='light'||task.authorization?.kind!=='light-request'))throw new Error('轻任务必须使用本次请求授权和独立只读处理上下文。');
      const draft=task.workflow?.draft;
      if(input.access==='execute'&&(!draft?.approvedAt||draft.executor!==scope.role||draft.guidanceRevision!==task.workflow.guidanceRevision||
        task.workflow.state!=='executing'||input.workflow?.phase!=='execute'||input.workflow.taskId!==task.id))throw new Error('需要本批次有效计划的主人确认，才能执行。');
    };
    assertPlan();
    if(path.resolve(provider.cwd)!==path.resolve(scope.workspace))throw new Error('终端上下文目录不匹配。');
    if(scope.role==='codex'&&provider.terminalMode!==true||scope.role==='dsh'&&provider.nativeMode)throw new Error('终端独立上下文配置未生效，请重启 QQ 终端。');
    if(this.bindings&&this.persistent(scoped)){
      if(provider.persistentConversations!==1)throw new Error('该角色尚未接通持久原生会话，未用新临时会话代替。');
      return this.bindings.run(provider,input,task,scoped,{seed:this.seed});
    }
    const entry=this.entry(scoped),id=key(scoped);
    if(input.contextLease && input.contextLease!==entry.token)throw new Error('模型设置或上下文已变化，请重新发送本条消息；不会以缺失的历史启动或自动重试。');
    if(entry.active)throw new Error('这一份终端上下文仍在处理上一轮。');
    const controller=new AbortController();entry.active=controller;entry.provider=provider;
    entry.expiresAt=Math.min(entry.expiresAt??Infinity,scope.expiresAt??Infinity);if(!Number.isFinite(entry.expiresAt))entry.expiresAt=null;
    const stop=()=>controller.abort(input.signal?.reason);input.signal?.addEventListener('abort',stop,{once:true});if(input.signal?.aborted)stop();
    const current=()=>{
      assertPlan();const group=this.data.getGroup(scope.groupId);
      if(this.entries.get(id)!==entry||!group?.enabled||group.generation!==scope.generation||entry.expiresAt!=null&&entry.expiresAt<=this.now())throw new Error('群或终端上下文已失效，拒绝旧回调。');
      if(controller.signal.aborted)throw controller.signal.reason;return true;
    };
    const live=()=>{try{return current();}catch{return false;}};
    let timer;
    if(Number.isFinite(entry.expiresAt)){
      timer=setTimeout(()=>controller.abort(new Error('已加载资料到期，终端上下文已停止。')),Math.min(Math.max(0,entry.expiresAt-this.now()),2147483647));timer.unref?.();
    }
    try {
      current();
      const result=await provider.run({...input,sessionId:entry.sessionId,signal:controller.signal,
        onEvent:event=>{if(live())input.onEvent?.(event);},onProgress:value=>{if(live())input.onProgress?.(value);},
        onApproval:request=>live()?input.onApproval?.(request):false,onQuestion:request=>live()?input.onQuestion?.(request):null});
      current();entry.sessionId=result.sessionId;entry.child=provider.child;
      entry.managedCharacters+=(input.prompt?.length||0)+(result.text?.length||0);
      entry.sourceRefs=[...new Map([...entry.sourceRefs,...(scope.sourceRefs||[])].map(ref=>[ref.id,ref])).values()];
      entry.autoDependencies=[...new Map([...entry.autoDependencies,...(scope.autoDependencies||[])].map(ref=>[ref.id,ref])).values()];
      if(result.contextWindowUsage?.source==='runtime-window')entry.contextWindowUsage=result.contextWindowUsage;
      return {...result,clientState:'terminal'};
    }catch(error){if(error?.code!=='EXCHANGE_SUPERSEDED')this.retire(id,entry);throw error;}
    finally{clearTimeout(timer);input.signal?.removeEventListener('abort',stop);entry.active=null;const pendingClose=this.pendingCloses.delete(provider);if(input.access==='execute'||pendingClose)await provider.close();}
  }
  cleanup(){this.bindings?.cleanup();for(const[id,entry]of this.entries)if(entry.expiresAt!=null&&entry.expiresAt<=this.now()||this.data.getGroup(entry.groupId)?.generation!==entry.generation)this.retire(id,entry);}
  close(){this.bindings?.close();for(const[id,entry]of this.entries)this.retire(id,entry);}
}
