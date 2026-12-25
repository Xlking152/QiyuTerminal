import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {workPlanHash} from './work-entry.mjs';
import {requireOk as check} from './extension-contracts.mjs';
import {projectOperationScope} from './project-permissions.mjs';
import {publicText} from './providers/telemetry.mjs';
import {workOverview} from './work-overview.mjs';

const MAX_HIVE_WORKERS=3;
const MAX_HIVE_SUBTASKS=12;
const MAX_SUBTASK_ATTEMPTS=2;
const CIRCUIT_BREAKER_FAILURES=2;

function workspace(dir){
 const resolved=fs.realpathSync.native(dir);
 check(path.isAbsolute(dir)&&resolved===dir&&path.dirname(dir)!==dir&&fs.statSync(dir).isDirectory(),'项目目录无效或已经变化');
 return resolved;
}

function normalizeScopeEntry(entry){
 if(typeof entry!=='string')return '.';
 let norm=entry.trim().replaceAll('\\','/');
 if(!norm||norm==='.'||norm==='./'||norm==='/')return '.';
 if(path.isAbsolute(norm)||/^[A-Za-z]:\//.test(norm)||norm.includes('\0'))return '.';
 norm=norm.replace(/^\.\//,'').replace(/\/+$/,'').replace(/\/{2,}/g,'/');
 if(!norm||norm.split('/').some(seg=>seg==='..'||seg===''))return '.';
 return process.platform==='win32'?norm.toLowerCase():norm;
}

export function normalizeScope(scope){
 const list=Array.isArray(scope)?scope:typeof scope==='string'?[scope]:[];
 const clean=[...new Set(list.map(normalizeScopeEntry).filter(Boolean))];
 if(!clean.length||clean.includes('.'))return ['.'];
 return clean.slice(0,16);
}

export function scopesOverlap(scopeA,scopeB){
 const a=normalizeScope(scopeA),b=normalizeScope(scopeB);
 for(const x of a){
  if(x==='.')return true;
  for(const y of b){
   if(y==='.')return true;
   if(x===y||x.startsWith(y+'/')||y.startsWith(x+'/'))return true;
  }
 }
 return false;
}

function sanitizeSubtaskId(raw,fallback){
 const clean=String(raw||'').trim().replace(/[^A-Za-z0-9_-]/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'').slice(0,40);
 return clean||fallback;
}

function extractDraftJson(rawText){
 const text=String(rawText||'').trim();
 if(!text)return null;
 const candidates=[];
 for(const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)){
  candidates.push(m[1].trim());
 }
 if(text.startsWith('{')||text.startsWith('['))candidates.push(text);
 for(let i=candidates.length-1;i>=0;i--){
  try{
   const parsed=JSON.parse(candidates[i]);
   if(parsed&&(Array.isArray(parsed)||Array.isArray(parsed.subtasks)))return parsed;
  }catch{}
 }
 return null;
}

export function parseHiveDraft(rawText,workers,goal){
 const workerIds=workers.map(w=>w[0]);
 const text=String(rawText||'').trim();
 const fallback=()=>({
  plan:text||goal,
  fallbackSingleSubtask:true,
  subtasks:[{
   id:'sub-1',
   title:(String(goal||'').trim().slice(0,60)||'总任务实施'),
   assignee:workerIds[0],
   scope:['.'],
   prompt:(text||goal).slice(0,8000),
   status:'pending',
   attempts:0,
   result:'',
   error:'',
   permissionLog:[],
  }],
 });
 const parsed=extractDraftJson(text);
 const rawList=Array.isArray(parsed)?parsed:Array.isArray(parsed?.subtasks)?parsed.subtasks:null;
 if(!rawList||!rawList.length)return fallback();
 const usedIds=new Set();
 const subtasks=[];
 for(let i=0;i<rawList.length&&subtasks.length<MAX_HIVE_SUBTASKS;i++){
  const item=rawList[i];
  if(!item||typeof item!=='object')continue;
  const title=String(item.title||item.name||'').trim().slice(0,120);
  const prompt=String(item.prompt||item.instruction||item.description||title).trim().slice(0,8000);
  if(!title&&!prompt)continue;
  let id=sanitizeSubtaskId(item.id,'sub-'+(i+1));
  while(usedIds.has(id))id=sanitizeSubtaskId(id+'-'+(i+1),'sub-'+(i+1)+'-'+usedIds.size);
  usedIds.add(id);
  const assignee=workerIds.includes(item.assignee)?item.assignee:workerIds[subtasks.length%workerIds.length];
  const scope=normalizeScope(item.scope??item.paths??item.files);
  subtasks.push({
   id,
   title:title||prompt.slice(0,60),
   assignee,
   scope,
   prompt:prompt||title,
   status:'pending',
   attempts:0,
   result:'',
   error:'',
   permissionLog:[],
  });
 }
 if(!subtasks.length)return fallback();
 const strippedPlan=text.replace(/```(?:json)?\s*[\s\S]*?```/gi,'').trim();
 const planText=typeof parsed?.plan==='string'&&parsed.plan.trim()?parsed.plan.trim():(strippedPlan||text);
 return {plan:planText.slice(0,100000),fallbackSingleSubtask:false,subtasks};
}

function summarizeHiveResults(subtasks){
 return subtasks.map(s=>{
  const header=`[${s.id}] ${s.title}（负责：${s.assignee} · 范围：${(s.scope||['.']).join(', ')} · 状态：${s.status}）`;
  if(s.status==='skipped')return header+'\n已由人类勾选跳过';
  const body=s.result||s.error||'无输出';
  const denied=(s.permissionLog||[]).filter(e=>e?.decision==='deny');
  const auditNote=denied.length?`\n[边界守卫拦截 ${denied.length} 次：${denied.map(e=>e.reason).filter(Boolean).slice(0,3).join('；')}]`:'';
  return header+'\n'+body+auditNote;
 }).join('\n\n---\n\n').slice(0,100000);
}

export function localWork({db},agents,{notify=()=>{}}={}){
 db.exec('CREATE TABLE IF NOT EXISTS local_tasks(id TEXT PRIMARY KEY, record TEXT NOT NULL)');
 const epoch=randomUUID(),running=new Map();
 const read=id=>JSON.parse(db.prepare('SELECT record FROM local_tasks WHERE id=?').get(id)?.record||'null');
 const save=t=>{t.updated=Date.now();db.prepare('INSERT OR REPLACE INTO local_tasks VALUES(?,?)').run(t.id,JSON.stringify(t));return t};
 const emit=(type,t,extra={})=>{
  try{
   notify({type,taskId:t.id,batch:t.batch,mode:t.mode||'single',status:t.status,updated:t.updated,safeMode:t.safeMode===true,...extra});
  }catch{}
 };
 for(const {record} of db.prepare('SELECT record FROM local_tasks').all()){
  const t=JSON.parse(record);
  if(t.kind && t.kind!=='work')continue;
  if(['drafting','executing','reviewing','pending'].includes(t.status)){
   const subtasks=Array.isArray(t.subtasks)?t.subtasks.map(s=>s.status==='executing'?{...s,status:'failed',error:s.error||'服务重启中断'}:s):undefined;
   save({...t,status:'interrupted',...(subtasks?{subtasks}:{})});
  }
 }
 const verify=(id,capability)=>{
  const p=agents.profile(id);
  check(agents.active(id)&&agents.checks.get(id)?.capabilities.includes(capability),'请先核验助手工作能力');
  return [id,p.revision,agents.current(p).id];
 };
 const signature=t=>workPlanHash({
  id:t.batch,
  text:t.plan,
  publicScope:JSON.stringify(
   t.mode==='hive'
    ?[epoch,t.id,t.goal,t.dir,'hive',t.lead||t.actor,t.workers||[t.actor],t.reviewer,(t.subtasks||[]).map(s=>({
      id:s.id,
      title:s.title,
      assignee:s.assignee,
      scope:normalizeScope(s.scope),
      prompt:s.prompt,
      skipped:s.status==='skipped',
     }))]
    :[epoch,t.id,t.goal,t.dir,t.actor,t.reviewer]
  ),
  guidanceRevision:t.revision,
  executor:(t.mode==='hive'?(t.lead||t.actor):t.actor)[0],
 });
 async function stage(t,phase,signal){
  const [id,revision,binding]=phase==='review'?t.reviewer:t.actor;
  const cap=phase==='execute'?'execute':'read';
  check(JSON.stringify(verify(id,cap))===JSON.stringify([id,revision,binding]),'运行绑定已更改');
  let prompt;
  if(phase==='draft'&&t.mode==='hive'){
   const workerLines=(t.workers||[]).map(w=>{
    const label=agents.read?.(w[0])?.name||w[0];
    return `- ${w[0]}（${label}）`;
   }).join('\n');
   prompt=[
    '你是蜂巢协作的总控规划者（Lead）。请只读审视当前目标目录，不要修改任何文件。',
    '目标：'+t.goal,
    '可用执行助手（assignee 必须从以下 ID 中选择）：\n'+workerLines,
    '请先输出人类可读的总体执行方案，然后在回复末尾附上一个 ```json 代码块，格式如下：',
    '{"plan":"总体方案简述","subtasks":[{"id":"sub-1","title":"子任务标题","assignee":"<workerId>","scope":["相对路径或目录"],"prompt":"交给该助手的具体执行指令"}]}',
    '尽量按互不重叠的目录或文件拆分子任务以便安全并发；不确定范围时填 ["."]。最多拆解 '+MAX_HIVE_SUBTASKS+' 个子任务。',
   ].join('\n\n');
  }else if(phase==='review'&&t.mode==='hive'){
   prompt='你是独立只读复核者（Reviewer）。请只读核对各子任务实际产出与目标目录文件，给出核验证据、风险与未完成项。\n目标 '+t.goal+'\n总方案 '+(t.plan||'')+'\n子任务汇总\n'+(t.result||'');
  }else{
   prompt=({draft:'只读核对现有工程，起草具体执行计划，不实施。',execute:'仅实施已确认计划。超出范围时停止。',review:'只读核对结果和实际文件，报告证据与未完成项。'})[phase]+'\n目标 '+t.goal+'\n计划 '+(t.plan||'')+'\n执行记录 '+(t.result||'');
  }
  const onPermissionAudit=phase==='execute'?entry=>{
   t.permissionLog=[...(t.permissionLog||[]),entry].slice(-100);
   save(t);
   emit('permission-audit',t,{entry});
  }:undefined;
  const r=await agents.invoke(id,{
   operation:'work',
   source:t.batch+'-'+phase,
   capability:cap,
   signal,
   timeout:240000,
   payload:{
    directory:workspace(t.dir),
    text:prompt,
    ...(onPermissionAudit?{onPermissionAudit}:{}),
   },
  });
  check(typeof r.text==='string'&&r.text.trim()&&r.text.length<=100000,'工作未返回有效结果');
  if(phase==='execute'&&Array.isArray(r.permissionLog)&&r.permissionLog.length&&!onPermissionAudit){
   t.permissionLog=r.permissionLog.slice(-100);
  }else if(phase==='execute'&&Array.isArray(r.permissionLog)&&r.permissionLog.length&&!(t.permissionLog||[]).length){
   t.permissionLog=r.permissionLog.slice(-100);
  }
  return r.text;
 }

 async function executeSubtask(t,subtask,workerTuple,signal){
  const [id,revision,binding]=workerTuple;
  check(JSON.stringify(verify(id,'execute'))===JSON.stringify([id,revision,binding]),'执行助手绑定已更改');
  const scopeText=(subtask.scope||['.']).join(', ');
  const prompt=[
   `你是蜂巢协作子任务执行者。仅在已批准任务目录内修改你负责的范围（${scopeText}），严禁越界或执行破坏性命令。`,
   '总目标：'+t.goal,
   '子任务 ID：'+subtask.id,
   '子任务标题：'+subtask.title,
   '负责范围：'+scopeText,
   '执行指令：'+subtask.prompt,
  ].join('\n');
  let sawCallbackLog=false;
  const onPermissionAudit=entry=>{
   sawCallbackLog=true;
   subtask.permissionLog=[...(subtask.permissionLog||[]),entry].slice(-50);
   save(t);
   emit('permission-audit',t,{subtaskId:subtask.id,entry});
  };
  const r=await agents.invoke(id,{
   operation:'work',
   source:`${t.batch}-sub-${subtask.id}-a${subtask.attempts}`,
   capability:'execute',
   signal,
   timeout:240000,
   payload:{
    directory:workspace(t.dir),
    text:prompt,
    onPermissionAudit,
   },
  });
  if(Array.isArray(r?.permissionLog)&&r.permissionLog.length&&!sawCallbackLog){
   subtask.permissionLog=[...(subtask.permissionLog||[]),...r.permissionLog].slice(-50);
  }
  check(typeof r?.text==='string'&&r.text.trim()&&r.text.length<=100000,'子任务未返回有效结果');
  return r.text;
 }

 async function runHiveSubtasks(t,ctrl){
  const workerMap=new Map((t.workers||[]).map(w=>[w[0],w]));
  const queue=t.subtasks.filter(s=>s.status==='pending');
  const inFlight=new Map();
  const busyWorkers=new Set();
  t.consecutiveFailures=0;
  let safeModeError=null;

  const canSchedule=s=>{
   if(busyWorkers.has(s.assignee))return false;
   for(const active of inFlight.values()){
    if(scopesOverlap(s.scope,active.subtask.scope))return false;
   }
   return true;
  };

  while((queue.length>0||inFlight.size>0)&&!safeModeError&&!ctrl.signal.aborted){
   // Dispatch every currently non-conflicting pending subtask concurrently.
   for(let i=0;i<queue.length;){
    const s=queue[i];
    if(!canSchedule(s)){i++;continue}
    queue.splice(i,1);
    const workerTuple=workerMap.get(s.assignee);
    s.attempts=(s.attempts||0)+1;
    s.status='executing';
    s.startedAt=Date.now();
    s.error='';
    busyWorkers.add(s.assignee);
    save(t);
    emit('subtask-started',t,{subtaskId:s.id,assignee:s.assignee,scope:s.scope,attempt:s.attempts,subtask:{...s}});
    const promise=(async()=>{
     try{
      if(!workerTuple)throw new Error('未找到对应的执行助手绑定');
      const text=await executeSubtask(t,s,workerTuple,ctrl.signal);
      if(safeModeError)return {id:s.id,ok:false,aborted:true};
      s.status='done';
      s.result=text;
      s.error='';
      s.completedAt=Date.now();
      t.consecutiveFailures=0;
      save(t);
      emit('subtask-done',t,{subtaskId:s.id,assignee:s.assignee,subtask:{...s}});
      return {id:s.id,ok:true};
     }catch(error){
      const aborted=ctrl.signal.aborted&&Boolean(safeModeError||error?.name==='AbortError');
      if(aborted){
       if(s.status==='executing'){
        s.status='failed';
        s.error=safeModeError?'已随 Safe Mode 熔断中止':'任务已停止';
       }
       return {id:s.id,ok:false,aborted:true};
      }
      if(Array.isArray(error?.permissionLog)&&error.permissionLog.length){
       s.permissionLog=[...(s.permissionLog||[]),...error.permissionLog].slice(-50);
      }
      s.error=publicText(error?.message,240)||'子任务执行失败';
      t.consecutiveFailures=(t.consecutiveFailures||0)+1;
      if(t.consecutiveFailures>=CIRCUIT_BREAKER_FAILURES){
       s.status='failed';
       s.completedAt=Date.now();
       t.safeMode=true;
       t.safeModeReason=`连续失败达到 ${CIRCUIT_BREAKER_FAILURES} 次，已触发 Safe Mode 熔断暂停（已完成子任务记录已保留）`;
       t.failedAt='executing';
       t.status='interrupted';
       safeModeError=new Error(t.safeModeReason);
       save(t);
       emit('subtask-failed',t,{subtaskId:s.id,assignee:s.assignee,safeMode:true,error:s.error,subtask:{...s}});
       emit('safe-mode',t,{reason:t.safeModeReason,consecutiveFailures:t.consecutiveFailures});
       ctrl.abort(safeModeError);
       return {id:s.id,ok:false,safeMode:true};
      }
      if(s.attempts<MAX_SUBTASK_ATTEMPTS&&!ctrl.signal.aborted){
       s.status='pending';
       save(t);
       emit('subtask-failed',t,{subtaskId:s.id,assignee:s.assignee,retrying:true,attempt:s.attempts,error:s.error,subtask:{...s}});
       queue.unshift(s);
       return {id:s.id,ok:false,retrying:true};
      }
      s.status='failed';
      s.completedAt=Date.now();
      save(t);
      emit('subtask-failed',t,{subtaskId:s.id,assignee:s.assignee,retrying:false,error:s.error,subtask:{...s}});
      return {id:s.id,ok:false};
     }finally{
      busyWorkers.delete(s.assignee);
      inFlight.delete(s.id);
     }
    })();
    inFlight.set(s.id,{subtask:s,promise});
   }

   if(!inFlight.size){
    if(queue.length&&!safeModeError&&!ctrl.signal.aborted){
     throw new Error('蜂巢调度无法分配剩余子任务，请检查子任务指派与目录范围');
    }
    break;
   }
   await Promise.race([...inFlight.values()].map(x=>x.promise));
  }

  if(inFlight.size){
   await Promise.allSettled([...inFlight.values()].map(x=>x.promise));
  }
  if(safeModeError)throw safeModeError;
  if(ctrl.signal.aborted)throw ctrl.signal.reason||Object.assign(new Error('任务已停止'),{name:'AbortError'});
  const failed=t.subtasks.filter(s=>s.status==='failed');
  if(failed.length){
   throw new Error(`存在 ${failed.length} 个未完成子任务，已暂停进入复核`);
  }
 }

 return async v=>{
  if(v.operation==='list'){
   const rows=db.prepare('SELECT record FROM local_tasks ORDER BY rowid DESC LIMIT 100').all();
   const scoped=v.overview===true&&typeof v.roomId==='string'&&v.roomId.length>0;
   return rows.flatMap(({record})=>{
    const task=JSON.parse(record);
    if(task.kind && task.kind!=='work')return [];
    if(scoped)return task.roomId===v.roomId?[{...workOverview(task),dir:task.dir}]:[];
    return [v.overview===true?workOverview(task):task];
   });
  }
  if(v.operation==='stop'){running.get(v.id)?.abort();return true}
  let t=read(v.id||'');
  check(!t?.kind||t.kind==='work','当前任务类型不支持工程操作');
  if(v.operation==='delete'){
   check(v.confirm===true&&t&&t.batch===v.batch&&t.status===v.status&&!running.has(t.id),'任务已变化或正在运行');
   db.prepare('DELETE FROM local_tasks WHERE id=?').run(t.id);
   emit('task-removed',t,{status:'removed'});return true;
  }
  if(v.operation==='complete'){
   check(t?.status==='reviewed'&&t.batch===v.batch);
   const saved=save({...t,status:'completed'});
   emit('task-completed',saved);
   return saved;
  }
  if(v.operation==='updateSubtasks'){
   check(t&&t.mode==='hive'&&t.status==='pending'&&t.batch===v.batch&&!running.has(t.id),'仅待确认的蜂巢任务可调整子任务');
   if(v.hash!==undefined)check(t.hash===v.hash,'计划已变化，请刷新后再调整');
   check(Array.isArray(v.subtasks),'子任务调整参数无效');
   const workerIds=new Set((t.workers||[]).map(w=>w[0]));
   const patches=new Map();
   for(const p of v.subtasks){
    check(p&&typeof p.id==='string','子任务编号无效');
    patches.set(p.id,p);
   }
   t.subtasks=t.subtasks.map(s=>{
    const patch=patches.get(s.id);
    if(!patch)return s;
    const next={...s};
    if(patch.assignee!==undefined){
     check(workerIds.has(patch.assignee),'子任务负责人必须是本次蜂巢执行助手');
     next.assignee=patch.assignee;
    }
    if(typeof patch.skipped==='boolean'){
     next.status=patch.skipped?'skipped':'pending';
    }
    return next;
   });
   t.revision=(t.revision||1)+1;
   t.hash=signature(t);
   save(t);
   emit('subtasks-updated',t,{hash:t.hash,subtasks:t.subtasks});
   return t;
  }
  const draft=v.operation==='draft';
  if(draft){
   check(typeof v.goal==='string'&&v.goal.trim()&&v.goal.length<=4000);
   const roomId=typeof v.roomId==='string'&&db.prepare('SELECT 1 FROM rooms WHERE id=?').get(v.roomId)?v.roomId:null;
   if(v.mode==='hive'){
    const rawWorkers=Array.isArray(v.workers)?[...new Set(v.workers.filter(x=>typeof x==='string'&&x.trim()))]:[];
    check(rawWorkers.length>=1&&rawWorkers.length<=MAX_HIVE_WORKERS,`蜂巢模式请选择 1~${MAX_HIVE_WORKERS} 位执行助手`);
    const lead=verify(v.lead||v.actor,'read');
    const workers=rawWorkers.map(id=>verify(id,'read'));
    const reviewer=verify(v.reviewer||lead[0],'read');
    t={
     id:randomUUID(),
     mode:'hive',
     revision:1,
     batch:randomUUID(),
     roomId,
     goal:v.goal.trim(),
     dir:workspace(v.dir),
     actor:lead,
     lead,
     workers,
     reviewer,
     subtasks:[],
     consecutiveFailures:0,
     safeMode:false,
     status:'drafting',
    };
   }else{
    const actor=verify(v.actor,'read'),reviewer=verify(v.reviewer||v.actor,'read');
    t={id:randomUUID(),mode:'single',revision:1,batch:randomUUID(),roomId,goal:v.goal.trim(),dir:workspace(v.dir),actor,reviewer,status:'drafting'};
   }
  }else{
   check(v.operation==='execute'&&v.confirm===true&&t?.status==='pending'&&v.hash===signature(t)&&t.hash===v.hash,'计划过期或未经确认');
   workspace(t.dir);
   for(const id of running.keys()){
    const other=read(id);
    check(projectOperationScope(other.dir,[t.dir])==='external'&&projectOperationScope(t.dir,[other.dir])==='external','项目忙碌');
   }
   if(t.mode==='hive'){
    const enabled=(t.subtasks||[]).filter(s=>s.status!=='skipped');
    check(enabled.length>0,'至少保留 1 个启用的子任务');
    const needed=new Set(enabled.map(s=>s.assignee));
    for(const w of t.workers||[]){
     if(!needed.has(w[0]))continue;
     check(JSON.stringify(verify(w[0],'execute'))===JSON.stringify(w),'执行助手绑定已改变或缺少执行能力');
    }
    check(JSON.stringify(verify(t.reviewer[0],'read'))===JSON.stringify(t.reviewer),'复核者绑定已改变');
   }else{
    check(JSON.stringify(verify(t.actor[0],'execute'))===JSON.stringify(t.actor)&&JSON.stringify(verify(t.reviewer[0],'read'))===JSON.stringify(t.reviewer),'绑定已改变');
   }
   t.status='executing';t.approved=Date.now();
  }
  if(draft)t.created=Date.now();
  const ctrl=new AbortController();running.set(t.id,ctrl);save(t);
  emit(draft?'draft-started':'stage-changed',t);
  try{
   if(draft){
    if(t.mode==='hive'){
     const rawDraft=await stage(t,'draft',ctrl.signal);
     const parsed=parseHiveDraft(rawDraft,t.workers,t.goal);
     t.plan=parsed.plan;
     t.subtasks=parsed.subtasks;
     t.fallbackSingleSubtask=parsed.fallbackSingleSubtask;
    }else{
     t.plan=await stage(t,'draft',ctrl.signal);
    }
    t.hash=signature(t);t.status='pending';t.plannedAt=Date.now();
    const saved=save(t);
    emit('draft-ready',saved,{hash:saved.hash});
    return saved;
   }else{
    if(t.mode==='hive'){
     await runHiveSubtasks(t,ctrl);
     t.result=summarizeHiveResults(t.subtasks);
    }else{
     t.result=await stage(t,'execute',ctrl.signal);
    }
    t.status='reviewing';t.reviewStartedAt=Date.now();save(t);
    emit('stage-changed',t);
    t.review=await stage(t,'review',ctrl.signal);
    t.status='reviewed';t.reviewedAt=Date.now();
    const saved=save(t);
    emit('task-reviewed',saved);
    return saved;
   }
  }catch(error){
   if(!t.safeMode){
    t.failedAt=t.status;
    t.status='interrupted';
    t.error=publicText(error?.message,240)||'任务执行中断';
   }
   save(t);
   emit('task-interrupted',t,{safeMode:t.safeMode===true,error:t.error||t.safeModeReason});
   throw error;
  }finally{running.delete(t.id)}
 };
}
