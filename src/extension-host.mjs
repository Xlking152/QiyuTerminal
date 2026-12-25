import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {checkManifest,checkLocalPackage,checkUpgrade,fingerprint,checkEvent,requireOk,isReference,policies} from './extension-contracts.mjs';

// Only first-party bindings supplied by the composition root can run code.
// A stored declaration, including an enabled one, is never an import path.
export class Host extends EventEmitter{
 constructor(file=':memory:',bindings=new Map()){
  super();
  this.bindings=bindings;
  this.live=new Map();
  this.pending=new Map();
  this.stopping=new Set();
  this.unfinished=new Set();
  this.operations=new Set();
  this.faults=new Set();
  this.db=new DatabaseSync(file);
  this.db.exec("CREATE TABLE IF NOT EXISTS packages(id TEXT PRIMARY KEY,manifest TEXT,enabled INTEGER,installed INTEGER);CREATE TABLE IF NOT EXISTS state(id TEXT,k TEXT,v TEXT,PRIMARY KEY(id,k))");
 }

 get(id){return this.db.prepare('SELECT * FROM packages WHERE id=?').get(id)}
 // Verify the same origin boundary during installation and cold restore.
 // Only an application-supplied binding can grant executable capabilities.
 registration(manifest){
  const binding=this.bindings.get(manifest?.id);
  if(binding)return checkManifest(manifest,binding);
  return JSON.stringify(checkLocalPackage(manifest,manifest?.id));
 }
 declaration(record){
  const m=JSON.parse(record.manifest);
  requireOk(m.id===record.id);
  this.registration(m);
  return m;
 }
 // Accept a bundled version advance only when the previous record agrees
 // with every other field of the authenticated, shipping declaration.
 upgrade(id){
  try{
   const row=this.get(id),b=this.bindings.get(id);
   if(!row?.installed||this.live.has(id)||this.pending.has(id)||this.stopping.has(id)||this.unfinished.has(id)||!b)return null;
   const old=JSON.parse(row.manifest);
   checkManifest({...old,version:b.manifest.version},b);
   checkUpgrade(old,b.manifest);
   return b.manifest.version;
  }catch{return null}
 }
 list(){
  return this.db.prepare('SELECT * FROM packages ORDER BY rowid').all().map(r=>{
   const status={activation:this.live.get(r.id)?.activation,enabled:!!r.enabled,installed:!!r.installed,running:this.live.has(r.id),fault:this.faults.has(r.id)};
   try{return {...this.declaration(r),...status,fingerprint:fingerprint(r.manifest)}}
   catch{
    const upgrade=this.upgrade(r.id);
    if(upgrade)return {...JSON.parse(r.manifest),...status,running:false,upgrade};
    return {id:r.id,...status,running:false,fault:true,dependencies:[],slots:[],permissions:[],capabilities:[]}
   }
  });
 }
 slots(){
  return this.list().filter(m=>m.running).flatMap(m=>m.slots.map(slot=>({id:m.id,type:m.type,slot})));
 }
 save(id,k,v){
  const raw=JSON.stringify(v);
  requireOk(raw!==undefined&&Buffer.byteLength(raw)<=2*1024*1024,'存储条目过大');
  this.db.prepare('INSERT OR REPLACE INTO state VALUES(?,?,?)').run(id,k,raw);
 }
 read(id,k){return JSON.parse(this.db.prepare('SELECT v FROM state WHERE id=? AND k=?').get(id,k)?.v??'null')}
 install(m,update=false){
  const raw=this.registration(m),old=this.get(m.id);
  requireOk(!this.pending.has(m.id)&&!this.stopping.has(m.id)&&!this.unfinished.has(m.id)&&!old?.enabled&&!!old?.installed===update,'先停用扩展并核对安装状态');
  if(old)checkUpgrade(JSON.parse(old.manifest),m,!update);
  if(update&&this.bindings.has(m.id)&&!this.bindings.get(m.id).external)requireOk(this.upgrade(m.id)===m.version,'内置版本或权限不匹配');
  const seen=new Set(),active=new Set([m.id]);
  const visit=d=>{
   requireOk(!active.has(d),'依赖环');
   if(seen.has(d))return;
   const dependency=this.get(d);
   requireOk(dependency?.installed&&!this.stopping.has(d),'依赖未安装或正在停止');
   active.add(d);
   for(const sub of this.declaration(dependency).dependencies)visit(sub);
   active.delete(d);seen.add(d);
  };
  m.dependencies.forEach(visit);
  this.db.prepare('INSERT OR REPLACE INTO packages VALUES(?,?,0,1)').run(m.id,raw);
  this.faults.delete(m.id);
  this.emit('lifecycle',{id:m.id,phase:update?'updated':'registered'});
  return fingerprint(raw);
 }

 async enable(id,grants=[]){
  const record=this.get(id);
  requireOk(record?.installed);
  requireOk(!this.stopping.has(id)&&!this.unfinished.has(id),'请先完成停用');
  if(this.live.has(id))return;
  if(this.pending.has(id))return this.pending.get(id).job;
  const m=this.declaration(record),b=this.bindings.get(id);
  requireOk(m.permissions.every(p=>b?.allowed?.includes(p)&&grants.includes(p))
    &&m.dependencies.every(d=>this.live.has(d)),'权限或依赖不足');
  const run={m,b,activation:randomUUID(),abort:new AbortController(),seen:new Set()};
  const signal=run.abort.signal;
  // No file, memory or IPC handle is passed to a declaration. Even the
  // first-party storage facade can only address its own namespace.
  const storage={
   read:k=>{signal.throwIfAborted();requireOk(isReference(k));return this.read(id,'extension:'+k)},
   save:(k,v)=>{signal.throwIfAborted();requireOk(isReference(k));this.save(id,'extension:'+k,v)}
  };
  this.pending.set(id,run);
  run.job=Promise.resolve().then(async()=>{
   try{
    signal.throwIfAborted();
    await b?.initialize?.({id,storage,signal});
    signal.throwIfAborted();
    await b?.start?.(signal);
    signal.throwIfAborted();
    requireOk(m.dependencies.every(d=>this.live.has(d)),'依赖已停用');
    this.db.prepare('UPDATE packages SET enabled=1 WHERE id=?').run(id);
    if(m.type==='Activity'){
     const previous=this.read(id,'session');
     if(previous)this.save(id,'session',{...previous,paused:true});
    }
    this.live.set(id,run);this.faults.delete(id);
    this.emit('lifecycle',{id,phase:'started'});
   }catch(e){
    const interrupted=signal.aborted;
    run.abort.abort();this.live.delete(id);
    try{await b?.stop?.()}catch{this.unfinished.add(id);this.faults.add(id)}
    if(!interrupted)this.faults.add(id);
    this.db.prepare('UPDATE packages SET enabled=0 WHERE id=?').run(id);
    throw e;
   }finally{this.pending.delete(id)}
  });
  return run.job;
 }
 async restore(grants=new Map()){
  const remaining=new Map(this.list().filter(m=>m.installed&&m.enabled).map(m=>[m.id,m]));
  // A failed or missing implementation cannot block unrelated packages.
  for(;;){
   const next=[...remaining.values()].find(m=>m.dependencies.every(d=>this.live.has(d)));
   if(!next)break;
   remaining.delete(next.id);
   if(next.upgrade){
    this.db.prepare('UPDATE packages SET enabled=0 WHERE id=?').run(next.id);
    continue;
   }
   try{await this.enable(next.id,grants.get(next.id)||[])}
   catch{this.faults.add(next.id)}
  }
  for(const id of remaining.keys())this.faults.add(id);
 }
 async stop(id,remove=false){
  requireOk(this.get(id)?.installed,'扩展未安装');
  requireOk(!this.stopping.has(id),'正在停用扩展');
  requireOk(!this.list().some(m=>m.id!==id&&(remove?m.installed:m.running||this.pending.has(m.id)||this.stopping.has(m.id)||this.unfinished.has(m.id))&&m.dependencies.includes(id)),'仍有依赖');
  this.stopping.add(id);
  try{
   const pending=this.pending.get(id),run=this.live.get(id);
   this.live.delete(id);
   run?.abort.abort();
   pending?.abort.abort();
   this.db.prepare('UPDATE packages SET enabled=0 WHERE id=?').run(id);
   if(pending)await pending.job.catch(()=>{});
   if(run||this.unfinished.has(id)){
    this.unfinished.add(id);
    await (run?.b??this.bindings.get(id))?.stop?.();
    this.unfinished.delete(id);
   }
   if(remove){
    await this.bindings.get(id)?.uninstall?.();
    this.db.prepare('UPDATE packages SET installed=0 WHERE id=?').run(id);
   }
   this.faults.delete(id);
   this.emit('lifecycle',{id,phase:remove?'uninstalled':'stopped'});
  }catch(error){this.faults.add(id);throw error}
  finally{this.stopping.delete(id)}
 }

 async control(id,method,input){
  const r=this.live.get(id);
  requireOk(r&&r.b?.management?.has(method),'通信扩展已停用或未授权');
  const signal=r.abort.signal;
  signal.throwIfAborted();
  const result=await r.b.management.get(method)(structuredClone(input),signal);
  signal.throwIfAborted();
  return result;
 }
 async call(id,cap,input,timeout=3000,externalSignal){
  const r=this.live.get(id);
  requireOk(r&&!this.operations.has(id)&&r.m.capabilities.includes(cap)&&r.b?.actions?.has(cap),'未授权或忙碌');
  requireOk(Number.isSafeInteger(timeout)&&timeout>0,'超时范围无效');
  const signals=[r.abort.signal,AbortSignal.timeout(Math.min(r.b.deadline?.[cap]??30000,timeout))];
  if(externalSignal)signals.push(externalSignal);
  const signal=AbortSignal.any(signals);
  const payload=structuredClone(input);
  signal.throwIfAborted();
  this.operations.add(id);
  let cancel;
  const abort=new Promise((_,reject)=>{
   cancel=()=>reject(Error('操作已取消或超时'));
   signal.addEventListener('abort',cancel,{once:true});
  });
  // A caller timing out is not proof the adapter has stopped. Keep the
  // slot until actual completion, even if it ignores the abort signal.
  const operation=Promise.resolve().then(async()=>{
   signal.throwIfAborted();
   const value=await r.b.actions.get(cap)(payload,signal);
   signal.throwIfAborted();
   return structuredClone(value);
  }).finally(()=>{this.operations.delete(id)});
  try{return await Promise.race([operation,abort])}
  finally{signal.removeEventListener('abort',cancel)}
 }
 event(id,kind,ref,key=randomUUID(),range){
  const r=this.live.get(id);
  requireOk(r);
  checkEvent(kind,ref,key,range);
  if(r.seen.has(key))return false;
  r.seen.add(key);
  if(r.seen.size>2048)r.seen.delete(r.seen.values().next().value);
  const event={id,key,kind,ref};
  if(range)event.range=Object.freeze({...range});
  this.emit('event',Object.freeze(event));
  return true;
 }
 session(id,roles,policy,scope,budget=0){
  requireOk(this.live.get(id)?.m.type==='Activity'&&policies.includes(policy)&&isReference(scope)
   &&Number.isSafeInteger(budget)&&budget>=0&&Array.isArray(roles)&&roles.length&&roles.length===new Set(roles).size
   &&roles.every(r=>this.participant?this.participant(r,scope,id):['codex','dsh'].includes(r)),'活动范围、角色或预算无效');
  const sessionId=randomUUID();
  this.save(id,'session',{sessionId,roles,policy,scope,budget,index:0,paused:false,last:null,seen:[]});
  return sessionId;
 }
 active(id){
  const session=this.read(id,'session');
  requireOk(this.live.get(id)?.m.type==='Activity'&&session?.sessionId,'活动未就绪');
  return session;
 }
 turn(id,{key,scope,target,trigger=false,at=Date.now()}){
  const s=this.active(id);
  requireOk(s.scope===scope&&isReference(key)&&Number.isSafeInteger(at)&&at>=0);
  if(s.paused||s.seen.includes(key)||!s.budget)return [];
  const roles=({
   mention:s.roles.filter(x=>x===target),free:s.roles,turn:[s.roles[s.index%s.roles.length]],
   event:trigger===true?s.roles:[],observe:at-(s.time??-Infinity)>=60000?s.roles:[],silent:[]
  })[s.policy].filter(r=>!this.participant||this.participant(r,scope,id)).slice(0,s.budget);
  // A skipped observation must not become a new input after a timer tick.
  this.save(id,'session',{...s,seen:[...s.seen,key].slice(-512),
   ...(roles.length?{last:key,time:at,index:s.index+1,budget:s.budget-roles.length}:{})});
  return roles;
 }
 pause(id,paused=true){
  const s=this.active(id);requireOk(typeof paused==='boolean');
  this.save(id,'session',{...s,paused});
 }
 checkpoint(id,ref){
  const {sessionId,scope}=this.active(id);
  requireOk(isReference(ref));
  const key=randomUUID();
  this.save(id,'resume',{key,sessionId,scope,ref});
  return key;
 }
 resume(id,key,scope,confirmed=false){
  const s=this.active(id),point=this.read(id,'resume');
  requireOk(confirmed===true&&s.paused&&point?.key===key&&s.sessionId===point.sessionId
   &&s.scope===scope&&point.scope===scope,'请核对本次活动和检查点');
  // Only restore a reference. Current consent, remaining budget and cursor
  // always win over old checkpoints. A successful resume consumes the key.
  this.save(id,'resume',null);
  this.pause(id,false);
  return point.ref;
 }
}
