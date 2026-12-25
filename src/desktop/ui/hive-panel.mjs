import {icon,landscape} from './terminal-icons.mjs';
import {teamFor,taskState,partState,hiveTasks,isRunning,currentAssignments} from './hive-state.mjs';

const marks={done:'check-circle-2',working:'activity',waiting:'clock-3',error:'circle-alert',idle:'circle-dashed'};
const labelFor=(group,t)=> group?'蜂巢协作':'单人执行';

export function hivePanels({box,el,btn,row,info,face,name,stamp,feed,openTask}) {
 const chip=(label,tone)=>box('workState '+tone,icon(marks[tone]),el('span',label));
 const meter=(done,total)=>{
  const track=box('workMeter');
  track.setAttribute('aria-hidden','true');
  for(let i=0;i<total;i++)track.append(box('tick'+(i<done?' done':'')));
  return track;
 };
 const count=m=>m.total ? box('workCount',meter(m.done,m.total),el('span',m.done+' / '+m.total)) : null;
 const person=m=>box('workPerson',face(m.id),box('personText',el('b',name(m.id)),el('small',m.label)));
 const taskTitle=t=>el('b',t.goal || '未命名任务');
 const current=t=>t.mode==='hive'?teamFor(t):null;
 let dockedTask='';
 function syncRoom(root){
  for(const summary of root.querySelectorAll('.roomTasks .workSummary')){
   summary.classList.toggle('matchesDock',summary.dataset.work===dockedTask);
  }
 }
 function agentBrief(m,t) {
  const jump=btn('',()=>openTask(t.id,m.key),'workBrief');
  jump.dataset.seat=m.key;
  jump.title='查看'+name(m.id)+'的分工 · '+m.title;
  jump.append(person(m),box('briefJob',el('span',m.title),row(chip(m.status,m.tone),count(m))));
  return jump;
 }
 function watchProfiles(root) {
  const cards=[...root.querySelectorAll('[data-assignment]')];
  return feed.watch((rows,error)=>{
   const now=currentAssignments(rows);
   for(const node of cards) {
    const match=now.get(node.dataset.assignment);
    node.hidden=!match;
    if(!match){node.replaceChildren();continue}
    const {task,member,roles}=match;
    const label=roles.join(' / ');
    const role=member.kind==='lead'||member.kind==='review'?task.goal:member.title;
    const state=error?['未同步','error']:task.status==='reviewed'?taskState(task):[member.status,member.tone];
    const button=node.firstElementChild||btn('',()=>openTask(button.dataset.task,button.dataset.member),'assignmentLink');
    button.dataset.task=task.id;
    button.dataset.member=member.key;
    button.replaceChildren(icon('hexagon'),el('b',label),el('span',role),chip(...state),icon('chevron-right'));
    button.title=[task.goal,member.title,member.detail].filter(Boolean).join(' · ');
    if(!node.firstElementChild)node.append(button);
   }
  });
 }
 function summary(t,withTeam=false) {
  const team=current(t);
  const jump=btn('',()=>openTask(t.id),'workJump');
  jump.append(box('workJumpName',taskTitle(t),icon('arrow-up-right')),
   box('workJumpMeta',chip(...taskState(t)),count(team||{})));
  const desc=team?labelFor(team,t)+' · '+'总控 '+name(t.lead?.[0]||t.actor?.[0]):
    '单人执行 · '+name(t.actor?.[0]);
  jump.append(el('small',desc));
  const wrap=box('workSummary',jump);
  if(withTeam&&team){
   wrap.dataset.work=t.id;
   wrap.classList.toggle('matchesDock',t.id===dockedTask);
   wrap.append(box('briefList',...team.agents.map(m=>agentBrief(m,t))));
  }
  return wrap;
 }
 function monitor(host) {
  const toggle=el('button');
  toggle.className='workToggle';
  const panel=box('workPopover');
  panel.id='liveWorkPanel';
  panel.popover='auto';
  toggle.popoverTargetElement=panel;
  panel.setAttribute('role','region');
  panel.setAttribute('aria-label','蜂巢快览');
  toggle.setAttribute('aria-controls',panel.id);
  toggle.setAttribute('aria-expanded','false');
  const wide=matchMedia('(min-width: 1360px)');
  let pinned=false,wantsDock=false;
  const pin=btn('固定到右侧',()=>{wantsDock=!pinned;movePanel();if(!pinned)panel.showPopover()},'watchPin');
  const close=btn(icon('chevron-up'),collapse,'quiet');
  close.setAttribute('aria-label','收起快览');
  const heading=box('watchHead',el('h3','蜂巢快览'),pin,close);
  const pick=el('select');
  pick.setAttribute('aria-label','切换关注的蜂巢任务');
  const content=box('watchContent');
  const refresh=btn('刷新进度',()=>feed.refresh());
  const all=btn('打开任务中心',()=>openTask(''),'primary');
  panel.append(heading,pick,content,box('watchFoot',refresh,all));
  host.append(toggle,panel);
  let focused='',items=[],lastOptions='';
  const isOpen=()=>pinned||panel.matches(':popover-open');
  function collapse(){
   wantsDock=false;
   if(pinned){movePanel();toggle.focus({preventScroll:true})}
   else if(isOpen())panel.hidePopover();
  }
  function movePanel(){
   pin.hidden=!wide.matches;
   const next=wide.matches&&wantsDock;
   if(next===pinned)return;
   if(panel.matches(':popover-open'))panel.hidePopover();
   pinned=next;
   if(!next)dockedTask='';
   document.body.classList.toggle('workDocked',pinned);
   panel.classList.toggle('docked',pinned);
   pin.textContent=pinned?'取消固定':'固定到右侧';
   toggle.setAttribute('aria-expanded',String(pinned));
   if(pinned){
    toggle.popoverTargetElement=null;
    panel.removeAttribute('popover');
    document.body.append(panel);
    update();
    pin.focus({preventScroll:true});
   }else{
    host.append(panel);
    panel.popover='auto';
    toggle.popoverTargetElement=panel;
    content.replaceChildren();
    if(!wantsDock)focused='';
    update();
   }
  }
  movePanel();
  wide.addEventListener('change',movePanel);
  toggle.addEventListener('click',e=>{if(pinned){e.preventDefault();collapse()}});
  function details(){
   if(!isOpen())return;
   const before=content.scrollTop,hadFocus=content.contains(document.activeElement);
   const seat=document.activeElement?.dataset.seat;
   const chosen=items.find(t=>t.id===focused)||items[0];
   if(pinned&&dockedTask!==chosen?.id){
    dockedTask=chosen?.id||'';
    syncRoom(document);
   }
   const options=items.map(t=>[t.id,taskState(t)[0]+' · '+t.goal]);
   const key=JSON.stringify(options);
   if(key!==lastOptions) {
    pick.replaceChildren(...options.map(([id,label])=>new Option(label,id)));
    lastOptions=key;
   }
   pick.hidden=items.length<2;
   if(chosen){
    pick.value=chosen.id;
    if(pinned)focused=chosen.id;
   }else focused='';
   content.replaceChildren();
   if(feed.error)content.append(box('watchError','进度暂未同步，以下为上次读取结果。'));
   if(!chosen){content.append(info('暂无蜂巢任务，可在任务中心选择蜂巢协作。'));return}
   const team=teamFor(chosen);
   const jump=summary(chosen);
   content.append(jump,box('watchMembers',...team.agents.map(m=>agentBrief(m,chosen))),
    el('small','更新于 '+stamp(chosen.updated)+' · '+team.summary));
   content.scrollTop=before;
   if(hadFocus)([...content.querySelectorAll('[data-seat]')].find(n=>n.dataset.seat===seat)||jump.querySelector('button')).focus({preventScroll:true});
  }
  function update(){
   items=hiveTasks(feed.rows);
   const active=items.filter(isRunning);
   const top=items[0],status=top?taskState(top):[],team=top?teamFor(top):null;
   const total=team?.total&&top.status==='executing'?' '+team.done+' / '+team.total:'';
   const text=feed.error?'同步失败':!feed.ready?'同步中':!top?'暂无任务':active.length>1?active.length+' 项进行中':status[0]+total;
   const lead=active.length===1&&!feed.error?el('small','总控 '+name(top.lead?.[0]||top.actor?.[0])):null;
   toggle.replaceChildren(...[icon('hexagon'),el('span','蜂巢 · '+text),lead,icon('chevron-down')].filter(Boolean));
   toggle.dataset.tone=feed.error?'error':(status[1]||'idle');
   toggle.title=pinned?'收起右侧蜂巢快览':'查看终端蜂巢分工与进度';
   const nav=document.querySelector('nav [data-route="tasks"]');
   if(nav)nav.classList.toggle('working',active.length>0&&!feed.error);
   details();
  }
  pick.onchange=()=>{focused=pick.value;content.scrollTop=0;details()};
  panel.ontoggle=()=>{
   if(pinned)return;
   toggle.setAttribute('aria-expanded',String(isOpen()));
   if(isOpen()){
    // Open on the task being read. An explicitly pinned task stays independent.
    const selected=document.querySelector('section.tasks:not([inert]) .taskDetail')?.dataset.task;
    if(!focused&&selected&&items.some(t=>t.id===selected))focused=selected;
    update();
    void feed.refresh();
   }
   else{if(!wantsDock)focused='';content.replaceChildren()}
  };
  feed.watch(update);
  return {update,close(){if(!pinned&&isOpen())panel.hidePopover()}};
 }
 function connections(n,right,ready){
  const fork=box('workFork'+(right?' toReview':'')+(ready?' connected':''));
  fork.setAttribute('aria-hidden','true');
  if(!n)return fork;
  fork.style.setProperty('--members',String(n));
  for(let i=0;i<n;i++)fork.append(box('branch',box('joint')));
  return fork;
 }
 function view(t,team,{selected,onChoose,onShowJobs,mode}) {
  const graph=mode==='map';
  const tile=m=>{
   const expanded=m.key===selected;
   const button=btn('',()=>onChoose(expanded?'':m.key),'roleTile '+m.tone);
   button.dataset.member=m.key;
   button.title=name(m.id)+' · '+m.label+' · '+m.title+' · '+m.detail;
   button.setAttribute('aria-expanded',String(expanded));
   button.append(person(m),box('workDuty',el('b',m.title),el('small',m.detail)),
    box('workResult',chip(m.status,m.tone),count(m)),box('workChevron',icon(expanded?'chevron-down':'chevron-right')));
   return button;
  };
  const wrap=box('teamView');
  if(graph){
   const lanes=box('workLanes',...team.workers.map(tile));
   if(!team.workers.length)lanes.append(info('尚无执行者'));
   wrap.append(box('workMap',tile(team.lead),connections(team.workers.length,false,!!t.plan),lanes,
    connections(team.workers.length,true,!!t.review||t.status==='reviewing'),tile(team.review)));
  }else wrap.append(box('workRoster',...team.agents.map(tile)));
  const chosen=team.agents.find(m=>m.key===selected);
  if(chosen) {
   const m=chosen,detail=box('workExpanded');
   const heading=box('workExpansionHead',el('b',name(m.id)+' · '+m.label),chip(m.status,m.tone));
   detail.append(heading);
   if(m.kind==='worker'){
    if(!m.jobs.length)detail.append(info('本轮没有分配子任务。'));
    for(const s of m.jobs){
     const line=box('workJob',
      box('workLineText',el('b',s.title),el('small',[s.id,...(s.scope||[]),s.attempts?'尝试 '+s.attempts+' 次':''].filter(Boolean).join(' · '))),
      chip(...partState(t,s)));
     if(s.error&&s.status==='failed')line.append(box('workJobError',s.error));
     detail.append(line);
    }
    if(m.jobs.length)heading.append(btn(t.status==='pending'?'查看与调整分工':'查看子任务详情',()=>onShowJobs(m.id)));
   }else{
    const isLead=m.kind==='lead';
    detail.append(info(isLead?'总控负责只读规划，批准及验收由你决定。':
     team.selfCheck?'复核者也参与执行，本轮包含本人自查。':'复核者只读核对批准的计划与执行结果。'));
    const material=isLead?t.plan:t.review;
    if(material)detail.append(box('workText',material));
   }
   wrap.append(detail);
  }
  return wrap;
 }
 function hero(t,team,toggle,expanded,onExpand){
  const cap=box('workCap',icon('hexagon'),el('b','蜂巢协作'),chip(...taskState(t)));
  const long=t.goal.length>64||t.goal.split('\n').length>2;
  const goal=el('h2',t.goal);
  const reveal=btn('',()=>{expanded=!expanded;onExpand(expanded);updateGoal()},'quiet workGoalToggle');
  function updateGoal(){
   goal.classList.toggle('workGoalShort',long&&!expanded);
   reveal.textContent=expanded?'收起目标':'展开完整目标';
   reveal.setAttribute('aria-expanded',String(expanded));
  }
  if(long)updateGoal();
  const text=box('workHeroText',cap,goal,long?reveal:null,
   row(el('span','总控 · '+name(team.lead.id)),el('span',team.summary)));
  return box('workHero',landscape(),text,toggle);
 }
 return {monitor,summary,view,hero,chip,watchProfiles,syncRoom};
}
