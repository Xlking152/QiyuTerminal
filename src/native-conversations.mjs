import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyOf = s => [s.role,s.groupId,s.projectId,s.kind,s.generation].join(':');
const titleOf = kind => kind === 'casual' ? '闲聊' : '工作';
const samePath = (a,b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = path.resolve(a), right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
};
const sessionId = kind => `qq-${kind === 'casual' ? 'casual' : 'work'}-${randomUUID()}`;
const publicState = state => ['materializing', 'ready', 'quarantined'].includes(state) ? state : 'ready';

/** Application-owned binding registry; never opens a client's private database. */
export class NativeConversations {
  constructor({data,now=Date.now}) {
    Object.assign(this,{data,now});
    this.active = new Map();
    data.db.exec(`CREATE TABLE IF NOT EXISTS native_projects(scope TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_conversations(scope TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_retired(session_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_archive_queue(session_id TEXT PRIMARY KEY,payload TEXT NOT NULL);`);
  }
  projectKey(s) { return [s.role,s.groupId,s.projectId].join(':'); }
  project(s) { const row=this.data.db.prepare('SELECT payload FROM native_projects WHERE scope=?').get(this.projectKey(s));return row?JSON.parse(row.payload):null; }
  bindProject(s) {
    if(!['codex','dsh'].includes(s.role)||!this.data.getGroup(s.groupId)||!s.projectId||!s.nativeProjectId||!path.isAbsolute(s.workspace||'')) throw new Error('原生项目绑定信息不完整。');
    const prior=this.project(s);
    if(prior && (prior.nativeProjectId!==s.nativeProjectId||!samePath(prior.workspace,s.workspace))) this.invalidate({...s,reason:'原生项目绑定改变'});
    const value={role:s.role,groupId:String(s.groupId),projectId:s.projectId,workspace:path.resolve(s.workspace),
      nativeProjectId:s.nativeProjectId,label:s.label,status:'bound',boundAt:prior?.boundAt||this.now(),
      association:s.association||prior?.association||'explicit',
      nativeRoot:s.nativeRoot??prior?.nativeRoot??null,
      verifiedAt:s.verifiedAt??prior?.verifiedAt??null,
      materializedAt:s.materializedAt??prior?.materializedAt??null};
    this.data.db.prepare('INSERT INTO native_projects(scope,payload) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET payload=excluded.payload').run(this.projectKey(s),JSON.stringify(value)); return value;
  }
  get(s) { const row=this.data.db.prepare('SELECT payload FROM native_conversations WHERE scope=?').get(keyOf(s));return row?JSON.parse(row.payload):null; }
  put(s) { this.data.db.prepare('INSERT INTO native_conversations(scope,payload) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET payload=excluded.payload').run(keyOf(s),JSON.stringify(s));return s; }
  adopt(s) {
    if(!this.project(s)||!['casual','work'].includes(s.kind)||!s.sessionId)throw new Error('不能绑定未归属原生项目的会话。');
    if(this.get(s))throw new Error('已有常用会话，不覆盖原绑定。');
    if(this.snapshot().bindings.some(x=>x.sessionId===s.sessionId))throw new Error('该原生会话已经绑定其他角色、群、项目或聊天类型，不能复用。');
    if(this.data.db.prepare('SELECT 1 FROM native_retired WHERE session_id=?').get(s.sessionId))throw new Error('该原生会话已因资料撤回、到期或更换而废止。请使用新的空白会话，不能重新加载旧上下文。');
    return this.put({...s,version:1,state:'ready',token:randomUUID(),createdAt:this.now(),contexts:{},cursors:{}});
  }
  enqueue(row,reason) {
    if(!row?.sessionId)return;
    this.data.db.prepare('INSERT OR IGNORE INTO native_retired(session_id,payload) VALUES(?,?)').run(row.sessionId,JSON.stringify({role:row.role,reason,time:this.now()}));
    this.data.db.prepare('INSERT OR IGNORE INTO native_archive_queue(session_id,payload) VALUES(?,?)').run(row.sessionId,JSON.stringify({role:row.role,groupId:row.groupId,projectId:row.projectId,sessionId:row.sessionId,kind:row.kind,reason,time:this.now()}));
  }
  invalidate({role,groupId,projectId,reason='资料范围已变化'}) {
    for(const raw of this.data.db.prepare('SELECT scope,payload FROM native_conversations').all()) {
      const row=JSON.parse(raw.payload);
      if(role&&row.role!==role||groupId&&row.groupId!==String(groupId)||projectId&&row.projectId!==projectId)continue;
      this.active.get(raw.scope)?.abort(new Error('已加载资料被撤回或已到期。'));
      this.enqueue(row,reason);this.data.db.prepare('DELETE FROM native_conversations WHERE scope=?').run(raw.scope);
    }
  }
  snapshot() { return {projects:this.data.db.prepare('SELECT payload FROM native_projects').all().map(x=>JSON.parse(x.payload)),
    bindings:this.data.db.prepare('SELECT payload FROM native_conversations').all().map(x=>JSON.parse(x.payload)),pendingArchives:this.data.db.prepare('SELECT COUNT(*) AS count FROM native_archive_queue').get().count}; }
  async flushArchives(provider,scope) {
    for(const raw of this.data.db.prepare('SELECT session_id,payload FROM native_archive_queue').all()) {
      const row=JSON.parse(raw.payload);if(row.role!==scope.role||row.groupId!==scope.groupId||row.projectId!==scope.projectId)continue;
      if(typeof provider.archiveOwnedThread!=='function')throw new Error('当前原生运行时不支持归档旧会话，已保留原日志和队列。');
      await provider.archiveOwnedThread(row.sessionId,`历史·${titleOf(row.kind)}·${row.sessionId.slice(0,8)}`);
      this.data.db.prepare('DELETE FROM native_archive_queue WHERE session_id=?').run(raw.session_id);
    }
  }
  dshRoot(scope) {
    if(scope.role!=='dsh'||typeof scope.nativeRoot!=='string'||!path.isAbsolute(scope.nativeRoot))throw new Error('DSH 原生会话库路径未配置或无效。');
    return path.resolve(scope.nativeRoot);
  }
  _updateProject(scope,patch) {
    const prior=this.project(scope);if(!prior)return null;
    const value={...prior,...patch};
    this.data.db.prepare('UPDATE native_projects SET payload=? WHERE scope=?').run(JSON.stringify(value),this.projectKey(scope));
    return value;
  }
  ensureDshPair(scope,{materializing=false,expiresAt=null}={}) {
    if(scope.role!=='dsh')throw new Error('只有 DSH 可以创建原生双会话。');
    const group=this.data.getGroup(scope.groupId);
    if(!group)throw new Error('群尚未配置，不能创建 DSH 原生会话。');
    if(scope.generation!==undefined&&group.generation!==scope.generation)throw new Error('群资料代次已改变，不能复用旧原生会话。');
    if(!scope.projectId||!path.isAbsolute(scope.workspace||''))throw new Error('DSH 原生项目工作目录无效。');
    const root=this.dshRoot(scope);
    if(expiresAt!=null&&expiresAt<=this.now())throw new Error('本轮资料已到期，未创建 DSH 原生会话。');
    const prior=this.project(scope);
    if(prior) {
      if(prior.association&&prior.association!=='shared-session-store')throw new Error('该范围已有非共享会话库的原生项目记录，请先停用或轮换。');
      if(prior.nativeRoot&&!samePath(prior.nativeRoot,root))throw new Error('DSH 原生会话库已变化；请先在项目设置停用或轮换，不能静默换库。');
    }
    this.data.db.exec('BEGIN IMMEDIATE');
    try {
      const project=this.bindProject({...scope,nativeProjectId:prior?.nativeProjectId||`dsh-workspace:${scope.projectId}`,
        label:scope.label,association:'shared-session-store',nativeRoot:root});
      const pairs={};
      for(const kind of ['casual','work']) {
        const key={...scope,kind};
        let row=this.get(key);
        if(row) {
          if(row.nativeRoot&&!samePath(row.nativeRoot,root))throw new Error('已保存的 DSH 原生会话属于另一会话库，请先轮换。');
          if(!row.nativeRoot){row={...row,nativeRoot:root};this.put(row);}
          pairs[kind]=row;continue;
        }
        let nextId=sessionId(kind);
        const used = value => this.snapshot().bindings.some(row => row.sessionId === value) ||
          Boolean(this.data.db.prepare('SELECT 1 FROM native_retired WHERE session_id=?').get(value));
        while(used(nextId)) nextId=sessionId(kind);
        row=this.put({role:'dsh',groupId:String(scope.groupId),projectId:scope.projectId,kind,generation:scope.generation,
          sessionId:nextId,nativeRoot:root,version:1,state:materializing?'materializing':'ready',token:randomUUID(),
          createdAt:this.now(),expiresAt:expiresAt??null,contexts:{},cursors:{},materializedAt:null,verifiedAt:null});
        pairs[kind]=row;
      }
      this.data.db.exec('COMMIT');
      return {project,casual:pairs.casual,work:pairs.work};
    } catch(error) {
      try{this.data.db.exec('ROLLBACK');}catch{}
      throw error;
    }
  }
  markDshMaterialized(scope, ids=[]) {
    const now=this.now(), accepted=new Set(ids.map(item=>typeof item==='string'?item:item?.sessionId).filter(Boolean));
    for(const kind of ['casual','work']) {
      const row=this.get({...scope,kind});
      if(!row||!accepted.has(row.sessionId))continue;
      row.materializedAt??=now;row.state='ready';this.put(row);
    }
    const rows=['casual','work'].map(kind=>this.get({...scope,kind}));
    if(rows.every(row=>row?.materializedAt))this._updateProject(scope,{materializedAt:now});
  }
  markDshUsed(scope, id) {
    const row=this.get(scope);
    if(!row||row.sessionId!==id)throw new Error('原生会话编号意外改变。');
    row.materializedAt??=this.now();row.state='ready';row.usedAt??=this.now();this.put(row);
    return row;
  }
  markDshVerified(scope) {
    const now=this.now();
    for(const kind of ['casual','work']) {
      const row=this.get({...scope,kind});
      if(row){row.verifiedAt=now;this.put(row);}
    }
    this._updateProject(scope,{verifiedAt:now});
  }
  rotateDshScope(scope,reason='主人轮换原生会话') {
    for(const key of this.active.keys())if(key.startsWith(`dsh:${scope.groupId}:${scope.projectId}:`))throw new Error('DSH 仍有运行中的回合，不能轮换原生会话。');
    this.invalidate({role:'dsh',groupId:scope.groupId,projectId:scope.projectId,reason});
    this._updateProject(scope,{nativeRoot:path.resolve(scope.nativeRoot),verifiedAt:null,materializedAt:null});
    return this.ensureDshPair(scope,{materializing:true,expiresAt:scope.expiresAt??null});
  }
  async run(provider,input,task,scope) {
    if(scope.role!=='codex'&&scope.role!=='dsh')return provider.run(input);
    if(scope.role==='dsh'&&!scope.nativeRoot)return provider.run(input); // Native mode is opt-in; legacy adapter unchanged.
    const group=this.data.getGroup(scope.groupId);
    if(!group?.enabled||group.generation!==scope.generation)throw new Error('群资料代次已改变，旧会话不可用。');
    const assertPlan=()=>{
      const draft=task.workflow?.draft;
      if(input.access==='execute'&&(!draft?.approvedAt||draft.executor!==scope.role||draft.guidanceRevision!==task.workflow.guidanceRevision||task.workflow.state!=='executing'||input.workflow?.phase!=='execute'||input.workflow.taskId!==task.id))throw new Error('尚无本批次确切计划的有效主人确认，不能执行。');
    };
    assertPlan();
    if(scope.role==='dsh') {
      if(!provider.nativeMode||!provider.nativeSessionsRoot)throw new Error('DSH 原生模式配置尚未生效，请重启中转后再试。');
      if(!samePath(provider.nativeSessionsRoot,scope.nativeRoot))throw new Error('DSH provider 原生会话库与当前范围不一致，已拒绝启动。');
      this.ensureDshPair(scope,{expiresAt:scope.expiresAt??null});
    }
    const project=this.project(scope);
    if(!project||project.status!=='bound'||!samePath(project.workspace,scope.workspace))throw new Error(scope.role==='codex'
      ? '此群和项目尚未绑定 Codex 原生项目。请先在项目设置完成原生会话绑定，避免生成散落对话。'
      : '此群和项目尚未建立 DSH 原生工作区绑定，已拒绝启动。');
    if(scope.role==='dsh'&&(!project.nativeRoot||!samePath(project.nativeRoot,scope.nativeRoot)))throw new Error('DSH 原生会话库与项目绑定不一致，请先停用或轮换。');
    // Generation and expiry are authoritative independently of topic caches.
    let binding=this.get(scope);
    const provenance=task.agents?.[scope.role]?.provenance||{};
    const manifest=(provenance.memories||[]).map(n=>`${n.author}:${n.id}@${n.version}`);
    const security=digest({rules:provenance.rulesRevision,personalVersion:scope.personalVersion});
    if(binding && (binding.expiresAt!=null&&binding.expiresAt<=this.now() || binding.security&&binding.security!==security || (binding.memories||[]).some(n=>scope.isMemoryValid && !scope.isMemoryValid(n)))) {
      this.invalidate({...scope,reason:'资料到期、撤回或安全范围改变'});binding=null;
    }
    for(const raw of this.data.db.prepare('SELECT payload FROM native_conversations').all()) {
      const old=JSON.parse(raw.payload);
      if(old.role===scope.role&&old.groupId===scope.groupId&&old.projectId===scope.projectId&&old.generation!==scope.generation){this.enqueue(old,'旧数据代次');this.data.db.prepare('DELETE FROM native_conversations WHERE scope=?').run(keyOf(old));}
    }
    await this.flushArchives(provider,scope);
    if(!binding?.sessionId) throw new Error(scope.role==='dsh'
      ? '此范围需要新的 DSH 原生会话；已停止本轮，不会自动新建。'
      : '此范围需要绑定新的原生“闲聊 / 工作”会话。请在 Codex 原生项目中准备两条会话，再到项目设置确认编号；暂不创建散落会话或启动推理。');
    if(binding.state==='materializing')throw new Error('DSH 原生会话关联自检尚未完成，请先在项目设置重试或轮换。');
    if(binding.state==='quarantined')throw new Error('原生会话权限复位尚未确认，请先在客户端停止任务并在项目设置轮换。');
    if(scope.role==='dsh'&&(!binding.nativeRoot||!samePath(binding.nativeRoot,scope.nativeRoot)))throw new Error('DSH 原生会话属于另一会话库，请先轮换。');
    const token=binding.token;
    if(this.active.has(keyOf(scope)))throw new Error('该原生会话仍有未结束回合，不能并发接管。');
    const controller=new AbortController();this.active.set(keyOf(scope),controller);
    const stop=()=>controller.abort(input.signal?.reason);
    input.signal?.addEventListener('abort',stop,{once:true});if(input.signal?.aborted)stop();
    let expiryTimer;
    const deadline=Math.min(binding.expiresAt??Infinity,scope.expiresAt??Infinity);
    const expire=()=>{if(deadline<=this.now())this.invalidate({...scope,reason:'原生已加载资料到期'});
      else if(Number.isFinite(deadline)){expiryTimer=setTimeout(expire,Math.min(deadline-this.now(),2_147_483_647));expiryTimer.unref?.();}};
    expire();
    const assertCurrent=()=>{
      assertPlan();
      const row=this.get(scope),current=this.data.getGroup(scope.groupId);
      if(!row||row.token!==token||current?.generation!==scope.generation||!current?.enabled||row.expiresAt!=null&&row.expiresAt<=this.now())throw new Error('原生会话绑定已失效，拒绝旧调用或迟到回写。');
      return row;
    };
    // Reconfirm the owned ID before inference; ordinary failure keeps this binding.
    const onNativeSession=sessionId=>{const row=assertCurrent();if(row.sessionId&&row.sessionId!==sessionId)throw new Error('原生会话编号意外改变。');row.sessionId=sessionId;row.security=security;row.memories=[...new Set([...(row.memories||[]),...manifest])];
      if(scope.role==='dsh'){row.materializedAt??=this.now();row.state='ready';}
      row.expiresAt=Math.min(row.expiresAt??Infinity,scope.expiresAt??Infinity);if(!Number.isFinite(row.expiresAt))row.expiresAt=null;this.put(row);};
    try {
      const live=()=>{try{assertCurrent();return !controller.signal.aborted;}catch{return false;}};
      const result=await provider.run({...input,signal:controller.signal,sessionId:binding.sessionId||undefined,
        onEvent:event=>{if(live())input.onEvent?.(event);},onProgress:value=>{if(live())input.onProgress?.(value);},
        onApproval:request=>live()?input.onApproval?.(request):false,
        onQuestion:request=>live()?input.onQuestion?.(request):null,
        ownedConversation:{role:scope.role,groupId:scope.groupId,projectId:scope.projectId,kind:scope.kind,generation:scope.generation,workspace:scope.workspace,title:titleOf(scope.kind),materialized:Boolean(binding.materializedAt),assertCurrent,onNativeSession}});
      assertCurrent();
      if(scope.role==='dsh') {
        if(!result||result.sessionId!==binding.sessionId)throw new Error('DSH 原生会话编号意外改变，拒绝回写。');
        const row=assertCurrent();row.materializedAt??=this.now();row.state='ready';row.usedAt??=this.now();row.security=security;
        row.memories=[...new Set([...(row.memories||[]),...manifest])];
        row.expiresAt=Math.min(row.expiresAt??Infinity,scope.expiresAt??Infinity);if(!Number.isFinite(row.expiresAt))row.expiresAt=null;this.put(row);
        result.nativeMode=true;
        result.clientState=this.project(scope)?.verifiedAt?'verified':'native';
      }
      return result;
    } catch(error) {
      const row=this.get(scope);
      if(row?.token===token){row.lastFailureAt=this.now();if(error.nativePolicyUnsafe)row.state='quarantined';this.put(row);}throw error;
    } finally {clearTimeout(expiryTimer);input.signal?.removeEventListener('abort',stop);if(this.active.get(keyOf(scope))===controller)this.active.delete(keyOf(scope));}
  }
}
