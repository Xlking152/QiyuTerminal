import {workOverview} from '../../work-overview.mjs';

const stages = {
  drafting:['规划中','working'], pending:['待批准','waiting'], executing:['执行中','working'],
  reviewing:['复核中','working'], reviewed:['待验收','waiting'], completed:['已完成','done'],
  interrupted:['已中断','error']
};
const parts = {
  pending:['排队中','idle'], executing:['执行中','working'], done:['已完成','done'],
  failed:['失败','error'], skipped:['已跳过','idle']
};
export const isRunning = t => ['drafting','executing','reviewing'].includes(t.status);
export function taskState(t) {
  if (t.safeMode) return ['熔断暂停','error'];
  return stages[t.status] || ['状态未知','idle'];
}
export function partState(t,s) {
  if (s.status==='done' || s.status==='skipped' || s.status==='failed') return parts[s.status];
  if (t.status==='interrupted' || t.safeMode)
    return s.status==='executing'?['已中止','error']:['未启动','idle'];
  if (s.status==='pending') {
    if (!t.approved) return ['待批准','waiting'];
    if (s.attempts) return ['等待重试','waiting'];
  }
  return parts[s.status] || ['状态未知','idle'];
}
const role = (id,kind,label,title,detail,status,tone,extra={}) =>
  ({id,kind,label,title,detail,status,tone,key:kind+'-'+id,...extra});
export function teamFor(t) {
  const all=t.subtasks || [];
  const done=all.filter(s=>s.status==='done').length;
  const enabled=all.filter(s=>s.status!=='skipped');
  const total=enabled.length, remaining=total-done, skipped=all.length-total;
  const failed=enabled.filter(s=>s.status==='failed').length;
  const stopped=t.status==='interrupted'||t.safeMode;
  const planned=!!(t.hasPlan || t.plan || all.length);
  const reviewed=!!(t.hasReview || t.review || ['reviewed','completed'].includes(t.status));
  const leadId=t.lead?.[0]||t.actor?.[0], reviewerId=t.reviewer?.[0];
  const workerIds=[...new Set([...(t.workers||[]).map(w=>w[0]),...all.map(s=>s.assignee)].filter(Boolean))];
  const participants=new Set([leadId,...workerIds,reviewerId].filter(Boolean));
  const assigned=new Set(enabled.map(s=>s.assignee).filter(Boolean)).size;
  const lead=role(leadId,'lead','总控',
    planned ? (t.fallbackSingleSubtask?'单项执行方案':'已拆解 '+all.length+' 项子任务') : '拆解目标与工作范围',
    planned ? '分配给 '+assigned+' 位执行者'+(skipped?' · 跳过 '+skipped+' 项':'') : '只读规划',
    ...(planned?['已规划','done']:stopped?['已中断','error']:['规划中','working']));
  const workers=workerIds.map(id=>{
    const jobs=all.filter(s=>s.assignee===id), mine=jobs.filter(s=>s.status!=='skipped');
    const finished=mine.filter(s=>s.status==='done').length;
    const meta={jobs,done:finished,total:mine.length};
    const make=(title,detail,status,tone='idle')=>role(id,'worker','执行',title,detail,status,tone,meta);
    if (!mine.length) return jobs.length ? make('本轮任务全部跳过',jobs.length+' 项已跳过','已跳过') :
      make(planned?'本轮未分配任务':'等待拆解计划',stopped?'本轮已中断':'未参与执行','待命');
    const live=mine.find(s=>s.status==='executing'), bad=mine.find(s=>s.status==='failed');
    const pending=mine.filter(s=>s.status==='pending');
    const recent=mine.filter(s=>s.status==='done').sort((a,b)=>(b.completedAt||0)-(a.completedAt||0))[0];
    if (live&&!stopped) return make(live.title,
      live.attempts>1?'第 '+live.attempts+' 次尝试':pending.length?'下一项 · '+pending[0].title:
      recent?'上一项 · '+recent.title:'此人本轮最后一项','执行中','working');
    if (bad) return make(bad.title,(bad.attempts?'尝试 '+bad.attempts+' 次 · ':'')+'查看任务详情','失败','error');
    if (finished===mine.length) return make(recent?.title||'工作已完成','负责的 '+finished+' 项已交付','已交付','done');
    if (stopped) return make((live||pending[0])?.title || '执行中断',live?'该项已中止':'尚未开始剩余工作',t.safeMode?'已暂停':'已中断','error');
    const next=pending[0] || mine[0];
    if (!t.approved) return make(next.title,'已分配 '+mine.length+' 项，等待确认','待批准','waiting');
    return make(next.title,next.attempts?'上次尝试未成功':'等待调度 · 剩余 '+pending.length+' 项',...partState(t,next));
  });
  const selfCheck=enabled.some(s=>s.assignee===reviewerId);
  const reviewFailed=stopped&&(t.failedAt==='reviewing'||(!t.failedAt&&t.approved&&total>0&&done===total));
  const review=role(reviewerId,'review',selfCheck?'复核 · 含自查':'复核',
    reviewed?'已提交复核结果':'核对计划与执行结果',
    reviewed?(t.status==='completed'?'已通过人工验收':'等待你确认完成'):
    stopped?'本轮已中断':t.status==='reviewing'?'只读核对 '+total+' 项交付':remaining?'还有 '+remaining+' 项待完成':'等待交付',
    ...(reviewed?['已复核','done']:reviewFailed?['已中断','error']:t.status==='reviewing'?['复核中','working']:
      [stopped?'未开始':'待复核','idle']));
  const live=workers.filter(w=>w.tone==='working').length;
  const summary=t.status==='executing'&&!stopped ? (live?live+' 位助手正在'+(live>1?'并行':'')+'执行':'等待调度') :
    t.status==='pending'?'等待你批准计划':t.status==='reviewed'?'复核结束，等待你验收':taskState(t)[0];
  return {agents:[lead,...workers,review],lead,workers,review,all,summary,done,total,skipped,failed,people:participants.size,selfCheck};
}

export function hiveTasks(rows) {
  const rank=t=>isRunning(t)?0:t.status==='reviewed'?1:t.status==='pending'?2:t.status==='interrupted'?3:4;
  return rows.filter(t=>t.mode==='hive').sort((a,b)=>rank(a)-rank(b)||(b.updated||0)-(a.updated||0));
}

// An assistant can plan, execute and check a single batch. Pick the work in
// progress first, while retaining all of that person's roles on the card.
export function currentAssignments(rows) {
  const result=new Map();
  const priority={working:0,error:1,waiting:2,idle:3,done:4};
  for(const task of hiveTasks(rows)) {
    if(!isRunning(task)&&!['pending','reviewed'].includes(task.status))continue;
    const seats=teamFor(task).agents.filter(m=>m.id);
    for(const [id,roles] of Map.groupBy(seats,m=>m.id)){
      const member=roles.reduce((best,m)=>priority[m.tone]<priority[best.tone]?m:best);
      const previous=result.get(id);
      if(previous&&!(member.tone==='working'&&previous.member.tone!=='working'))continue;
      result.set(id,{task,member,roles:roles.map(r=>r.label)});
    }
  }
  return result;
}

// Persisted timestamps survive a page change. Older records may not have every stamp.
// Only add live retry notices for the same batch, without replaying prompt or tool data.
export function activityFor(t,events=[]) {
  const entries=[];
  const add=(at,who,what,worker)=>{
    if(typeof at==='number'&&at>0)entries.push({at,who,what,worker});
  };
  const seen=events.filter(e=>e.batch===t.batch&&e.taskId===t.id);
  const time=(type,subId)=>seen.findLast(e=>e.type===type&&(!subId||e.subtaskId===subId))?.at;
  const lead=t.lead?.[0]||t.actor?.[0];
  add(t.created||time('draft-started'),lead,'开始只读规划');
  add(t.plannedAt||time('draft-ready'),lead,'已提交分工计划');
  add(time('subtasks-updated'),null,'已调整子任务，计划版本已更新');
  add(t.approvedAt||t.approved,null,'计划已批准');
  for(const s of t.subtasks||[]) {
    if(s.status==='skipped')continue;
    for(const event of seen.filter(e=>e.subtaskId===s.id&&e.retrying)){
      add(event.at,s.assignee,'等待重试 · '+s.title,s.assignee);
    }
    add(s.startedAt||time('subtask-started',s.id),s.assignee,(s.attempts>1?'重试 · ':'开始 · ')+s.title,s.assignee);
    if(s.status==='done')add(s.completedAt||time('subtask-done',s.id),s.assignee,'完成 · '+s.title,s.assignee);
    if(s.status==='failed')add(s.completedAt||time('subtask-failed',s.id),s.assignee,'失败 · '+s.title,s.assignee);
  }
  add(t.reviewStartedAt,t.reviewer?.[0],'开始只读复核');
  add(t.reviewedAt||time('task-reviewed'),t.reviewer?.[0],'已提交复核结果，等待验收');
  if(t.status==='interrupted')add(t.updated,null,t.safeMode?'触发熔断，暂停执行':'任务已中断');
  if(t.status==='completed')add(t.updated,null,'已人工验收');
  return entries.reverse().sort((a,b)=>b.at-a.at);
}

// The Bridge is authoritative. Notifications invalidate an in-flight snapshot instead of
// mutating rows in place. Drop bodies, prompts, permission logs and obsolete batches.
export function createWorkFeed({load,listen}) {
  const views=new Set(), signals=new Set(), logs=new Map();
  let rows=[],pending=false,flight,version=0,started=false,error=false,off;
  function send(list,...args) {
    for(const fn of list)try{fn(...args)}catch(e){console.error('任务视图更新失败',e)}
  }
  function refresh() {
    pending=true;
    if(!flight)flight=Promise.resolve().then(async()=>{
      while(pending){
        pending=false;
        const token=version;
        try{
          const data=await load();
          if(token!==version)continue;
          const next=data.map(t=>Object.hasOwn(t,'hasPlan')?t:workOverview(t));
          const keys=new Set(next.map(t=>t.id));
          for(const [id,list] of logs){
            if(!keys.has(id)){logs.delete(id);continue}
            const current=next.find(t=>t.id===id);
            logs.set(id,list.filter(e=>e.batch===current.batch));
          }
          const changed=error||!started||JSON.stringify(rows)!==JSON.stringify(next);
          error=false;started=true;rows=next;
          if(changed)send(views,rows,error);
        }catch{
          if(token!==version)continue;
          error=true;send(views,rows,true);
        }
      }
    }).finally(()=>{flight=undefined;if(pending)void refresh()});
    return flight;
  }
  function onEvent(ev) {
    const id=ev?.taskId||ev?.id;
    if(!id||!ev.type)return;
    if(ev.type==='permission-audit'){
      send(signals,{taskId:id,type:ev.type,batch:ev.batch});
      return;
    }
    const event={taskId:id,type:ev.type,batch:ev.batch,status:ev.status,
      subtaskId:ev.subtaskId,assignee:ev.assignee,attempt:ev.attempt,retrying:ev.retrying===true,
      at:ev.updated||Date.now()};
    if(ev.type==='task-removed')logs.delete(id);
    else if(ev.batch){
      const list=logs.get(id)||[];
      list.push(event);
      logs.set(id,list.slice(-60));
    }
    version++;
    void refresh();
    send(signals,event);
  }
  return {
    start(){if(!off)off=listen?.(onEvent)||(()=>{});return refresh()},
    close(){off?.();off=null;views.clear();signals.clear();logs.clear()},
    refresh,
    watch(fn){views.add(fn);fn(rows,error);return ()=>views.delete(fn)},
    onSignal(fn){signals.add(fn);return ()=>signals.delete(fn)},
    events(t){return (logs.get(t.id)||[]).filter(e=>e.batch===t.batch)},
    get rows(){return rows},
    get ready(){return started},
    get error(){return error}
  };
}
