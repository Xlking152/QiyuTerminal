import {showCatalog} from './extension-catalog.mjs';
import {icon,landscape} from './terminal-icons.mjs';
import {createLoungeTimeline,messageTime,responseBody,roomTime,sameChatTurn} from './lounge-message.mjs';
import {activityFor,createWorkFeed,hiveTasks,partState,taskState,teamFor} from './hive-state.mjs';
import {hivePanels} from './hive-panel.mjs';
import {artIntent,nativeEngine} from '../../image-intent.mjs';
import {assistantName,setAssistantIdentities} from './assistant-names.mjs';
import {foldAgyModels,unpackAgySelection,resolveAgySaveModel} from './agy-models.mjs';
import {runBatchProbes,runStaggeredQqStart} from './batch-start.mjs';
import {CAMPS,createRpgAdapter,getCardResources,getRulesetSchema,loadRpgState,parseRpgText,saveRpgState} from './rpg-store.mjs';
import {openArchiveSessionModal,renderRpgRichBody,renderRpgWorkbench,resolveLoungeCard} from './rpg-panel.mjs';
const api=window.qiyu;
const $=s=>document.querySelector(s);
const pages={bridge:'连接之桥',soul:'私人藏书室',knowledge:'公共阅览室',lounge:'休息大厅',tasks:'任务',memory:'记忆中心',extensions:'扩展与服务',inbox:'定向收件箱',settings:'设置'};
const icons={bridge:'waypoints',soul:'book-heart',knowledge:'library-big',lounge:'messages-square',
 tasks:'panels-top-left',memory:'brain',extensions:'blocks',inbox:'inbox',settings:'settings-2'};
let state,route='bridge',key='',generation=0,timer,dispose;
const drafts=new Map(),fileDrafts=new Map(),loungeRuns=new Map(),roomQueues=new Map();
let updateInactiveRoom;
function readData(file){
 return new Promise((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>resolve(reader.result);
  reader.onerror=()=>reject(Error('附件无法读取，请重新选择'));
  reader.readAsDataURL(file);
 });
}
function fileLabel(file){
 const size=file.size<1024?file.size+' B':file.size<1048576?(file.size/1024).toFixed(1)+' KB':(file.size/1048576).toFixed(1)+' MB';
 const label=box('fileLabel',el('b',file.name),el('small',size));
 label.title=file.name;
 return label;
}
const fileIcon=f=>box('fileIcon',(/\.(\w{1,8})$/.exec(f.name)?.[1]||'FILE').toUpperCase().slice(0,4));

function notice(t,global=false){const d=!global&&[...document.querySelectorAll('dialog[open]')].at(-1);if(d){const a=d.querySelector('.feedback')||box('feedback');a.textContent=t;d.append(a);return}const v=$('output');v.hidden=false;v.textContent=t;v.title='点击关闭提示';v.onclick=()=>{clearTimeout(timer);v.hidden=true};clearTimeout(timer);timer=setTimeout(()=>v.hidden=true,5200)}
function el(tag,...children){const n=document.createElement(tag);n.append(...children.filter(c=>c!=null));return n}
function box(name,...args){const n=el('div',...args);n.className=name;return n}
const row=(...a)=>box('row',...a),card=(...a)=>el('article',...a),title=t=>el('h3',t),info=t=>el('p',t);
function btn(name,action,cls=''){
 const n=el('button',name);n.className=cls;n.onclick=async()=>{if(n.dataset.busy)return;n.dataset.busy='1';try{await action()}catch(e){notice(e.message)}finally{delete n.dataset.busy}};return n
}
const field=(name,value='',type='input')=>Object.assign(el(type),{placeholder:name,value:value??'',title:name});
function select(items,current){const n=el('select');if(!items.length)n.add(new Option('暂无可选项',''));for(const [id,label] of items)n.add(new Option(label,id,false,id===current));return n}
const request=(action,operation,v={})=>api.manageData({...v,action,operation}).catch(e=>{
 throw Error(e.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/,''))
});
const agent=(operation,p,v)=>request('agents',operation,{id:p?.id,revision:p?.revision,...v});
const ext=(op,m,v)=>request('external',op,{id:m?.id,digest:m?.digest,...v});
const go=(r=route,id=key,member='')=>render(r,id,member).catch(e=>notice(e.message));
const link=(label,r,id='')=>btn(label,()=>go(r,id));
const name=id=>state.profiles.some(p=>p.id===id)?assistantName(id):'未绑定';
const stamp=t=>t?new Date(t).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'时间未记录';
const badge=(text,cls='')=>box('badge '+cls,text);
const heading=(t,...actions)=>box('heading',title(t),row(...actions));
const labeled=(t,n)=>el('label',el('small',t),n);
const line=(t,...v)=>box('line',info(t),...v);
const hero=(t,d,...actions)=>box('hero banner',landscape(route),box('bannerCopy',el('h1',t),info(d)),row(...actions));
const empty=(t,d,...actions)=>box('empty',box('orb','✧'),title(t),info(d),row(...actions));
const locked=(n,reason)=>{if(reason){n.disabled=true;n.title=reason}return n};
function tabs(options,current,onchange){
 const bar=box('tabs');
 for(const [id,label] of options){
  const b=btn(label,async()=>{await onchange(id);for(const item of bar.children)item.classList.toggle('active',item===b)},id===current?'active':'');
  bar.append(b)
 }
 return bar
}
function toggle(label,checked,change){
 const n=Object.assign(el('input'),{type:'checkbox',checked});
 n.onchange=async()=>{try{await change?.(n.checked)}catch(e){n.checked=!n.checked;notice(e.message)}};
 return Object.assign(el('label',n,label),{className:'toggle'})
}
function face(id){
 const p=state.profiles.find(a=>a.id===id);
 const n=box('face',p?Array.from(name(id))[0]:id==='user'?'我':'♧');
 if(p){n.dataset.face=p.id;
  n.dataset.hue=String(Array.from(p.id).reduce((n,c)=>(31*n+c.codePointAt(0))%4,0));
  n.append(image(p,'avatar'));n.classList.toggle('online',p.verified&&!checking.has(id))}return n
}
const workFeed=createWorkFeed({
 load:()=>request('work','list',{overview:true}),
 listen:notify=>api.onWork?.(notify)
});
const openTask=(id,member='')=>{taskTab='all';return go('tasks',id,member)};
function assignment(id){
 const slot=box('assignment');
 slot.dataset.assignment=id;
 slot.hidden=true;
 return slot;
}
const hive=hivePanels({box,el,btn,row,info,face,name,stamp,feed:workFeed,openTask});
const monitor=hive.monitor($('#workMonitor'));
let watchingWork=false;
function watchWork(){
 if(watchingWork)return;
 watchingWork=true;
 void workFeed.start();
 const resync=()=>{if(!document.hidden)void workFeed.refresh()};
 window.addEventListener('focus',resync);
 document.addEventListener('visibilitychange',resync);
 // Reconcile a missed final notification if a connection was interrupted.
 setInterval(()=>{if(workFeed.error||workFeed.rows.some(t=>['drafting','executing','reviewing'].includes(t.status)))resync()},20000);
}
function modal(t,...children){
 const d=el('dialog');d.append(heading(t,btn('×',()=>d.close())),...children.filter(c=>c!=null));document.body.append(d);
 d.onclose=()=>d.remove();d.showModal();return d
}
function ask(t,desc,action,label='确认删除'){
 const d=modal(t,info(desc),row(btn('取消',()=>d.close()),btn(label,async()=>{await action();d.close()},label.includes('删除')?'danger':'primary')))
}
let activeMenu=null;
function closeActiveMenu(restoreFocus=false){
 if(!activeMenu)return;
 const current=activeMenu;
 activeMenu=null;
 current.cleanup();
 current.pop.remove();
 current.trigger.setAttribute('aria-expanded','false');
 current.trigger.classList.remove('isOpen');
 if(restoreFocus&&current.trigger.isConnected)current.trigger.focus();
}
function moreMenu(items,{label='⋯',title='更多操作',align='right',cls=''}={}){
 const list=(items||[]).filter(Boolean);
 // Trim leading/trailing/duplicate separators
 const clean=[];
 for(const item of list){
  const isSep=item==='---'||item.separator;
  if(isSep){if(clean.length&&!clean.at(-1).separator)clean.push({separator:true});continue}
  clean.push(item);
 }
 if(clean.at(-1)?.separator)clean.pop();
 if(!clean.some(x=>!x.separator))return null;
 const trigger=el('button',label);
 trigger.type='button';
 trigger.className=('moreTrigger '+cls).trim();
 trigger.title=title;
 trigger.setAttribute('aria-label',title);
 trigger.setAttribute('aria-haspopup','menu');
 trigger.setAttribute('aria-expanded','false');
 const open=()=>{
  const pop=box('moreMenu');
  pop.setAttribute('role','menu');
  const buttons=[];
  for(const entry of clean){
   if(entry.separator){const sep=box('menuSep');sep.setAttribute('role','separator');pop.append(sep);continue}
   const b=el('button');
   b.type='button';
   b.className='moreItem'+(entry.danger?' isDanger':'');
   b.setAttribute('role','menuitem');
   if(entry.title)b.title=entry.title;
   if(entry.disabled){b.disabled=true;b.setAttribute('aria-disabled','true')}
   if(entry.icon)b.append(box('moreIcon',entry.icon));
   const textWrap=box('moreText',el('span',entry.label));
   if(entry.desc)textWrap.append(el('small',entry.desc));
   b.append(textWrap);
   b.onclick=async e=>{
    e.stopPropagation();
    if(b.disabled||entry.disabled)return;
    closeActiveMenu(false);
    try{await entry.action?.()}catch(err){notice(err.message)}
   };
   pop.append(b);
   if(!b.disabled)buttons.push(b);
  }
  document.body.append(pop);
  // Measure & clamp within viewport with automatic flip above when needed
  const r=trigger.getBoundingClientRect();
  const pr=pop.getBoundingClientRect();
  const vw=window.innerWidth,vh=window.innerHeight,pad=8,gap=6;
  let left=align==='left'?r.left:r.right-pr.width;
  if(left<pad)left=pad;
  if(left+pr.width>vw-pad)left=Math.max(pad,vw-pr.width-pad);
  let top=r.bottom+gap;
  if(top+pr.height>vh-pad&&r.top-gap-pr.height>=pad)top=r.top-pr.height-gap;
  if(top+pr.height>vh-pad)top=Math.max(pad,vh-pr.height-pad);
  pop.style.left=Math.round(left)+'px';
  pop.style.top=Math.round(top)+'px';
  const onPointerDown=e=>{if(!pop.contains(e.target)&&!trigger.contains(e.target))closeActiveMenu(false)};
  const onKeyDown=e=>{
   if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeActiveMenu(true);return}
   if(e.key==='Tab'){closeActiveMenu(false);return}
   if(!buttons.length)return;
   const idx=buttons.indexOf(document.activeElement);
   if(e.key==='ArrowDown'){e.preventDefault();buttons[(idx+1)%buttons.length].focus()}
   else if(e.key==='ArrowUp'){e.preventDefault();buttons[(idx<=0?buttons.length:idx)-1].focus()}
   else if(e.key==='Home'){e.preventDefault();buttons[0].focus()}
   else if(e.key==='End'){e.preventDefault();buttons.at(-1).focus()}
  };
  const onScroll=e=>{if(pop.contains(e.target))return;closeActiveMenu(false)};
  const onResize=()=>closeActiveMenu(false);
  document.addEventListener('pointerdown',onPointerDown,true);
  document.addEventListener('keydown',onKeyDown,true);
  window.addEventListener('scroll',onScroll,true);
  window.addEventListener('resize',onResize);
  activeMenu={trigger,pop,cleanup(){
   document.removeEventListener('pointerdown',onPointerDown,true);
   document.removeEventListener('keydown',onKeyDown,true);
   window.removeEventListener('scroll',onScroll,true);
   window.removeEventListener('resize',onResize);
  }};
  trigger.setAttribute('aria-expanded','true');
  trigger.classList.add('isOpen');
  requestAnimationFrame(()=>{if(activeMenu?.pop===pop)pop.classList.add('open')});
 };
 trigger.onclick=e=>{
  e.stopPropagation();
  if(activeMenu?.trigger===trigger){closeActiveMenu(false);return}
  closeActiveMenu(false);
  open();
 };
 trigger.onkeydown=e=>{
  if((e.key==='ArrowDown'||e.key==='ArrowUp')&&activeMenu?.trigger!==trigger){
   e.preventDefault();closeActiveMenu(false);open();
   requestAnimationFrame(()=>activeMenu?.pop.querySelector('.moreItem:not(:disabled)')?.focus());
  }
 };
 return trigger;
}
const plugins=(operation,v)=>request('plugins',operation,v);
let taskRoom='',taskTab='all';
function theme(){
 const snow=localStorage.theme==='snow';
 document.body.classList.toggle('snow',snow);
 const switcher=$('aside .themeButton');
 if(switcher)switcher.replaceChildren(icon(snow?'moon':'sun'),el('span',snow?'切换夜蓝':'切换雪蓝'));
 for(const button of document.querySelectorAll('[data-color-mode]')){
  const active=button.dataset.colorMode===(snow?'snow':'night');
  button.classList.toggle('active',active);button.setAttribute('aria-pressed',String(active));
 }
}
function settingsPage(out){
 const colors=box('appearanceChoices');
 for(const [id,text,mark] of [['snow','雪蓝','sun'],['night','夜蓝','moon']]){
  const b=btn('',()=>{localStorage.theme=id;theme()},'appearanceChoice '+id);
  b.dataset.colorMode=id;b.append(landscape(),icon(mark),el('b',text));
  colors.append(b);
 }
 const tray=state.startupPreferences?.keepInBackground!==false;
 const trayButton=btn(tray?'改为优先退出界面':'改为优先最小化到托盘',async()=>{
  await request('display','save',{keepInBackground:!tray});
  if(out.isConnected&&route==='settings')await go()
 });
 out.append(box('settingsTitle',el('h1','外观与偏好'),info('配色和窗口行为保存在本机。')),
  card(heading('外观'),colors),
  card(title('关闭窗口'),line(tray?'优先最小化到托盘':'优先退出界面',trayButton),
   info('仅退出界面会保留独立 Bridge。需要停止服务时请选择「停止并退出」。')),
  card(heading('备份与维护',link('扩展与服务','extensions')),info('停止并退出后，可备份 %LOCALAPPDATA%\\QiyuTerminal\\Data。原工程数据单独保留。')));
}
theme();
const avatarRequests=new WeakMap();
function image(p,kind){
 const img=Object.assign(el('img'),{className:kind,hidden:true});
 img.alt=kind==='art'?name(p.id)+'的立绘':'';
 if(p.legacy||p.originalAdapter)return img;
 const promise=(kind==='avatar'&&avatarRequests.get(p))||agent('artwork',p,{kind}).catch(e=>{
  avatarRequests.delete(p);
  if(img.isConnected)notice(e.message);
 });
 if(kind==='avatar')avatarRequests.set(p,promise);
 promise.then(value=>{if(value){img.src=value;img.hidden=false}});
 return img;
}
function libraryPortrait(p){
 if(p.legacy||p.originalAdapter)return null;
 const art=image(p,'art');
 const view=btn('',()=>{
  if(art.hidden){pick(p,'art');return}
  const d=modal(name(p.id)+' · 立绘',Object.assign(el('img'),{src:art.src,alt:art.alt,className:'portraitFull'}),
   btn('更换立绘',()=>{d.close();pick(p,'art')}));
 },'portraitSlot');
 view.append(art,box('portraitPlaceholder',icon('feather'),el('span','添加立绘')));
 view.setAttribute('aria-label',name(p.id)+'的立绘');
 return view;
}
function pick(p,kind){
 const input=el('input');input.type='file';input.accept='image/png,image/webp,image/jpeg';
 input.onchange=async()=>{try{
 const file=input.files[0];if(!file||file.size>8000000)throw Error('图片需小于 8 MB');
 const bmp=await createImageBitmap(file),c=el('canvas'),s=Math.min(1,(kind==='avatar'?200:960)/Math.max(bmp.width,bmp.height));
 c.width=bmp.width*s;c.height=bmp.height*s;c.getContext('2d').drawImage(bmp,0,0,c.width,c.height);bmp.close();
 await agent('artwork',p,{kind,value:c.toDataURL('image/webp',.88)});go();
 }catch(e){notice(e.message)}};input.click()
}
const visibleAdapters=()=>state.adapters.filter(a=>a.id!=='builtin.codex').sort((a,b)=>Number(b.id==='builtin.codex-desktop')-Number(a.id==='builtin.codex-desktop'));
const binding=p=>p.bindings.find(b=>b.id===p.selected);
const engine=p=>state.adapters.find(a=>a.id===binding(p)?.adapterId)?.label||({'local.api':'模型 API','local.agy':'反重力 (AGY)'})[binding(p)?.adapterId]||p.engine||'未绑定';
function modelLabel(catalog,id){
 const item=catalog?.models?.find(x=>x.id===id);
 return item?.name||id
}
const levels=[['low','低'],['medium','中'],['high','高'],['xhigh','极高']];
const modelText=p=>{
 const b=binding(p),catalog=p.catalog;
 const chosen=b?.model||catalog?.defaultModel;
 return [engine(p),modelLabel(catalog,chosen)||(b?'客户端默认':''),b?.effort].filter(Boolean).join(' / ')
};
const checking=new Set();
let bridgeBatchRunning=false;
function connectionLabel(node,p,kind='status'){
 node.dataset.connection=p.id;
 node.dataset.kind=kind;
 updateLabel(node,p);
 return node;
}
function updateLabel(node,p){
 const pending=checking.has(p.id);
 const status=pending?'检查中…':p.status;
 node.dataset.tone=pending?'working':p.verified?'done':p.enabled?'waiting':'idle';
 if(node.dataset.kind==='channel')node.textContent='授权通道 · '+(!pending&&p.verified?'已连接':status);
 else if(node.dataset.kind==='online')node.textContent=!pending&&p.verified?'在线':status;
 else node.textContent=status;
}
function syncConnections(out){
 const profiles=new Map(state.profiles.map(p=>[p.id,p]));
 for(const node of out.querySelectorAll('[data-face]')){
  const id=node.dataset.face;
  node.classList.toggle('online',!!profiles.get(id)?.verified&&!checking.has(id));
 }
 for(const node of out.querySelectorAll('[data-connection]')){
  const p=profiles.get(node.dataset.connection);
  if(p)updateLabel(node,p);
 }
 for(const button of out.querySelectorAll('[data-probe]')){
  const id=button.dataset.probe;
  button.disabled=checking.has(id);
  button.textContent=button.disabled&&button.dataset.label==='连接测试'
    ?(profiles.get(id)&&binding(profiles.get(id))?.adapterId==='builtin.dsh'?'检查中 · 最多 90 秒':'检查中…')
    :button.dataset.label;
 }
 out.updateProfiles?.();
}
let starTarget;
function stars(id){starTarget=id;return go('memory',id)}
const quotaSupported=a=>['builtin.codex-desktop','builtin.codex','local.agy'].includes(binding(a)?.adapterId);
function quotaStatusBar(onlyId='',hideUntilChecked=false){
 const bar=box('quotaBar'+(onlyId?' compact':''));
 const list=box('quotaList');
 const updated=el('small','');
 const targets=()=>state.profiles.filter(a=>a.active&&quotaSupported(a)&&(!onlyId||a.id===onlyId));
 function draw(){
  const items=targets();
  bar.hidden=!items.length||(hideUntilChecked&&!items.some(p=>p.quota));
  if(!items.length)return;
  let latestAt=0;
  list.replaceChildren(...items.map(a=>{
   const q=a.quota;
   if(q?.fetchedAt&&q.fetchedAt>latestAt)latestAt=q.fetchedAt;
   const level=q?.ok?(q.level||'normal'):'unknown';
   const text=q?.summary||'点击刷新查看额度';
   const pill=box('quotaPill level-'+level,box('quotaDot'),el('b',name(a.id)),el('span',text));
   if(q?.items?.length)pill.title=q.items.map(i=>i.label+': 剩余 '+i.remainingPercent+'%'+(i.resetAt?'（重置 '+stamp(i.resetAt)+'）':'')).join('\n');
   return pill;
  }));
  updated.textContent=latestAt?'上次刷新 '+stamp(latestAt):'60s 缓存 · 按需刷新';
 }
 const refresh=btn('↻ 刷新额度',async()=>{
  const res=await request('agents','quota',onlyId?{id:onlyId,force:true}:{force:true});
  if(onlyId){
   const live=state.profiles.find(x=>x.id===onlyId);
   if(live&&res)live.quota=res;
  }else if(res?.quotas){
   for(const [pid,snap] of Object.entries(res.quotas)){
    const live=state.profiles.find(x=>x.id===pid);
    if(live)live.quota=snap;
   }
  }
  draw();
  notice('额度状态已刷新');
 },'quiet quotaRefresh');
 bar.append(list,updated,refresh);
 draw();
 return bar;
}
async function probeProfile(p){
 if(!binding(p))throw Error('请先保存当前配置');
 if(!p.enabled)throw Error('请先启用助手');
 if(checking.has(p.id))return notice('连接检查进行中');
 checking.add(p.id);syncConnections($('section'));
 const started=Date.now(),isApi=binding(p).adapterId==='local.api';
 try{
  const result=await agent(isApi?'apiProbe':'probe',p);
  notice([name(p.id),result?.ok?(isApi?'模型列表接口可达':'已连接'):result===false?'已取消':'检查未通过',((Date.now()-started)/1000).toFixed(1)+' 秒',result?.detail].filter(Boolean).join(' · '));
 }finally{
  try{
   const next=await api.getState();
   const fresh=next.profiles.find(x=>x.id===p.id),live=state.profiles.find(x=>x.id===p.id);
   if(fresh&&live&&live.revision===fresh.revision&&live.selected===fresh.selected)Object.assign(live,fresh);
  }finally{
   checking.delete(p.id);
   const page=$('section');
   if(!page.inert)page.refreshProbe?.(p.id);
   syncConnections(page);
  }
 }
}
function profileView(out){
 const p=state.profiles.find(x=>x.id===key);
 const adapters=select(visibleAdapters().map(a=>[a.id,a.label])),model=field('模型名称，可留空'),label=field('助手名称，默认使用接入名称',p?.name);
 if(key==='new'){
  out.append(hero('添加助手','创建独立档案后，可在档案中设置模型、头像、立绘和可用权限。'),
   card(title('基本信息'),labeled('助手名称',label),box('grid pair',labeled('选择接入',adapters),labeled('模型名称',model)),
    row(btn('创建独立档案',async()=>{
     const created=await agent('create',null,{name:label.value,model:model.value,adapterId:adapters.value});await go('soul',created.id)
    },'primary'),link('返回藏书室','soul'))));
  return;
 }
 if(p)return profileDetail(out,p,label);
 const home=route==='bridge';
 async function runBridgeBatch(targets,{autoEnable=false}={}){
  if(bridgeBatchRunning)return notice('批量启动正在进行中…');
  const skipped=[],eligible=[];
  for(const item of targets){
   if(item.display){skipped.push(name(item.id)+'（仅展示）');continue}
   if(!binding(item)){skipped.push(name(item.id)+'（未绑定接入）');continue}
   if(checking.has(item.id)){skipped.push(name(item.id)+'（检查中）');continue}
   if(!item.enabled&&!autoEnable){skipped.push(name(item.id)+'（已停用）');continue}
   eligible.push({...item});
  }
  if(!eligible.length){
   notice('当前没有可启动的助手'+(skipped.length?'（已跳过：'+skipped.slice(0,4).join('、')+'）':''),true);
   return;
  }
  bridgeBatchRunning=true;
  const pending=new Set(eligible.map(item=>item.id));
  for(const id of pending)checking.add(id);
  syncConnections(out);
  let okCount=0,retriedCount=0;const fails=[];
  try{
   const summary=await runBatchProbes({
    items:eligible,
    retryDelayMs:800,
    probeOne:async item=>{
     const live=state.profiles.find(x=>x.id===item.id);
     if(!live||live.selected!==item.selected||live.revision!==item.revision)return {cancelled:true,detail:'档案已变化，请刷新'};
     if(!live.enabled&&autoEnable){
      const enabled=await agent('enable',live);
      if(!enabled?.enabled||enabled.selected!==item.selected)return {cancelled:true,detail:'启用状态已变化'};
      Object.assign(item,enabled);
      Object.assign(live,enabled);
     }
     const isApi=binding(live)?.adapterId==='local.api';
     const res=await agent(isApi?'apiProbe':'probe',live);
     if(live.revision===item.revision&&live.selected===item.selected){
      live.verified=!!res?.ok;
      live.status=res?.ok?'授权已核验':res===false?'已取消':'检查未通过';
      live.capabilities=res?.capabilities||[];
     }
     if(res?.ok)return {ok:true};
     return res===false?{ok:false,cancelled:true,detail:'已取消'}:{ok:false,detail:res?.detail||'检查未通过'};
    },
    onItemDone:item=>{
     pending.delete(item.id);checking.delete(item.id);
     if(out.isConnected)syncConnections(out);
    },
   });
   okCount=summary.okCount;
   retriedCount=summary.retriedCount;
   for(const f of summary.fails)fails.push(name(f.item.id)+'（'+f.detail+'）');
  }finally{
   for(const id of pending)checking.delete(id);
   bridgeBatchRunning=false;
   try{
    const at=generation,next=await api.getState();
    if(at===generation){
     for(const live of state.profiles){
      const fresh=next.profiles.find(p=>p.id===live.id);
      if(fresh&&live.revision===fresh.revision&&live.selected===fresh.selected)Object.assign(live,fresh);
     }
    }
   }catch{}
   syncConnections($('section'));
  }
  const parts=['批量核验完成：成功 '+okCount+' 个'+(retriedCount?'（含重试成功 '+retriedCount+' 个）':'')];
  if(fails.length)parts.push('失败 '+fails.length+' 个（'+fails.slice(0,3).join('；')+(fails.length>3?'…':'')+'）');
  if(skipped.length)parts.push('跳过 '+skipped.length+' 个（'+skipped.slice(0,3).join('、')+(skipped.length>3?'…':'')+'）');
  notice(parts.join('，'),true);
 }
 function openBridgeSelectStart(){
  const bound=state.profiles.filter(x=>!x.display&&binding(x));
  const unbound=state.profiles.filter(x=>!x.display&&!binding(x));
  if(!bound.length)return modal('选择启动助手',info('暂无已绑定接入的助手，请先在档案中配置接入。'));
  const checks=bound.map(item=>[item,Object.assign(el('input'),{type:'checkbox',checked:item.enabled&&!item.verified&&!checking.has(item.id)})]);
  const d=modal('选择启动助手',
   info('默认勾选已启用且尚未核验的助手；若勾选已停用助手，将先自动启用再核验。'),
   ...checks.map(([item,cb])=>line(name(item.id)+' · '+engine(item)+(item.enabled?'':'（已停用）'),info(item.status),cb)),
   unbound.length?info('尚未绑定接入（跳过）：'+unbound.map(x=>name(x.id)).join('、')):null,
   row(btn('取消',()=>d.close()),btn('启动已选',()=>{
    const picked=checks.filter(([,cb])=>cb.checked).map(([item])=>item);
    d.close();
    if(!picked.length)return notice('未选择任何助手');
    void runBridgeBatch(picked,{autoEnable:true}).catch(e=>notice(e.message,true));
   },'primary')));
 }
 const heroEnd=home
  ?box('heroActions row',btn('全部启动',()=>runBridgeBatch(state.profiles,{autoEnable:false}),'primary'),btn('选择启动',openBridgeSelectStart),link('＋ 添加助手','soul','new'))
  :box('heroActions row',btn('＋ 添加助手',()=>go('soul','new'),'primary'),link('连接之桥','bridge'));
 const stats=box('profileStats');
 const heroText=box('heroCopy',box('overline',icon(icons[route]),home?'QIYU BRIDGE':'SOUL LIBRARY'),el('h1',pages[route]),stats);
 out.append(box('hero heroFlex',landscape(route),heroText,heroEnd));
 if(home)out.append(quotaStatusBar());
 const grid=box(home?'grid bridgeProfiles':'grid profiles');
 const search=field('搜索助手、模型或身份资料'),status=select([['','全部状态']]);
 const reset=btn('清空筛选',()=>{search.value=status.value='';filter()});
 const count=el('small'),switchMode=btn('列表视图',()=>{
  const single=grid.classList.toggle('single');
  switchMode.textContent=single?'卡片视图':'列表视图';switchMode.setAttribute('aria-pressed',String(single))
 });
 const toolbar=box('profileToolbar',row(title(home?'助手与连接':'助手档案'),count),box('profileFilters',search,status,switchMode));
 const noMatches=empty('没有匹配的助手','请更换关键词或状态。',reset);
 const entries=[];
 const caps={probe:'连接核验',text:'对话',memory:'记忆',read:'只读',execute:'受控执行',imageGeneration:'绘图',image:'图像'};
 const profileStatus=p=>checking.has(p.id)?'检查中':p.status;
 const filter=()=>{
  const q=search.value.trim().toLowerCase();
  let visible=0;
  for(const {id,item} of entries){
   const a=state.profiles.find(x=>x.id===id);
   item.hidden=!a||!!(status.value&&status.value!==profileStatus(a))||![name(id),a.bio,engine(a),modelText(a),a.status].join(' ').toLowerCase().includes(q);
   if(!item.hidden)visible++;
  }
  noMatches.hidden=visible>0||!entries.length;
  count.textContent=visible===entries.length?visible+' 位':visible+' / '+entries.length+' 位';
 };
 search.oninput=filter;status.onchange=filter;
 out.append(toolbar,grid,noMatches);
 for(const a of state.profiles){
  const chips=box('row modelChips'),access=box('profileAccess');
  const main=box('bridgeCardTop',face(a.id),box('clip',title(name(a.id)),el('small',engine(a))),connectionLabel(badge('','bridgeStatusPill'),a));
  const test=btn('连接测试',()=>probeProfile(state.profiles.find(x=>x.id===a.id)),'quickProbe');
  const about=info(a.bio||'暂未填写身份介绍');
  about.className='profileBio';about.title=a.bio||'';
  const item=home
   ?card(main,chips,access,assignment(a.id),box('bridgeCardFoot',link('身份资料','soul',a.id),btn('记忆星图',()=>stars(a.id)),test))
   :card(box('libraryCardMain',box('libraryMeta',main,about,chips,access),libraryPortrait(a)),
     assignment(a.id),box('bridgeCardFoot',link('查看档案','soul',a.id),link('管理记忆','memory',a.id),btn('记忆星图',()=>stars(a.id))));
  item.className=home?'bridgeCard':'libraryCard';
  const update=p=>{
   const b=binding(p),chosen=b?.model||p.catalog?.defaultModel;
   const model=modelLabel(p.catalog,chosen)||(b?'客户端默认':'未绑定模型');
   const effort=levels.find(([id])=>id===b?.effort)?.[1]||b?.effort||'默认';
   const modelTag=badge(model,'modelChip isEngine');modelTag.title=model;
   chips.replaceChildren(modelTag,badge('推理 · '+effort,'modelChip isEffort'));
   test.disabled=checking.has(p.id)||!p.enabled||!b||p.display;
   test.textContent=checking.has(p.id)?'检查中…':'连接测试';
   test.title=!b?'请先绑定接入':!p.enabled?'请先在档案启用助手':'仅检查当前连接，不调用模型';
   const verified=!checking.has(p.id)&&p.verified;
   const labels=verified?[...new Set((p.capabilities||[]).map(c=>caps[c]||c))]:[];
   const msg=checking.has(p.id)?'正在检查接入':!p.enabled?'助手已停用':!b?'请绑定接入':verified?'未返回能力列表':'连接测试后显示可用能力';
   access.replaceChildren(...(labels.length?[icon('shield-check'),el('span',labels.join(' · '))]:[el('small',msg)]));
  };
  entries.push({item,id:a.id,update});grid.append(item);
 }
 if(!entries.length){
  toolbar.hidden=true;heroEnd.querySelectorAll('button').forEach(b=>{if(b.textContent.includes('启动'))b.disabled=true});
  grid.append(empty('添加第一位助手','可选择本机客户端、已登记的适配器或模型 API。',link('添加助手','soul','new'),link('查看适配器','extensions','models')));
 }
 out.updateProfiles=()=>{
  const all=state.profiles;
  const ok=all.filter(p=>p.verified&&p.active&&!checking.has(p.id)).length;
  const enabled=all.filter(p=>p.enabled&&!p.display).length;
  stats.replaceChildren(...(home?[box('serviceDot'+(state.service==='connected'?' connected':'')),el('span',state.service==='connected'?'本机服务已连接':'本机服务未连接'),el('span',ok+' / '+all.length+' 位已核验')]:
    [el('span',all.length+' 份独立档案'),el('span',enabled+' 位已启用'),el('span','身份、立绘与补充记忆')]));
  const prior=status.value;
  status.replaceChildren(new Option('全部状态',''),...Array.from(new Set(all.map(profileStatus)),s=>new Option(s,s,false,s===prior)));
  for(const e of entries){const live=all.find(a=>a.id===e.id);if(live)e.update(live)}
  filter();
 };
 out.updateProfiles();
 const stopProfiles=hive.watchProfiles(out);
 dispose=stopProfiles;
 if(home){
  const adaptersList=card(heading('接入与服务',link('适配器与模型','extensions','models')),
   box('adapterList',...visibleAdapters().map(a=>box('adapterLine',icon('blocks'),el('b',a.label),
    hive.chip(a.available?'已就绪':'待接入',a.available?'done':'idle')))),
   row(btn('＋ 注册适配器',()=>go('extensions','import')),link('扩展与服务','extensions'),link('备份与维护','settings')));
  const recentList=box('recentList');
  const recent=card(heading('最近任务',btn('查看全部',()=>openTask(''))),recentList);
  out.append(box('grid pair bridgeLower',recent,adaptersList));
  const stopRecent=workFeed.watch((items,failed)=>{
   recentList.replaceChildren(...(items.length?items.slice(0,4).map(t=>hive.summary(t)):[info(failed?'暂时无法同步任务':'暂无本机任务')]));
  });
  dispose=()=>{stopProfiles();stopRecent()};
 }
}
async function profileDetail(out,p,label){
 const profileGeneration=generation;
 const current=binding(p),bio=field('身份介绍',p.bio,'textarea');
 const edit=(op,v={})=>async()=>{await agent(op,p,v);await go()};
 const editor=()=>modal('编辑档案',labeled('助手名称',label),labeled('身份资料',bio),btn('保存档案',()=>edit('edit',{name:label.value,bio:bio.value})(),'primary'));
 const notes=(await Promise.all([agent('notes',p),archive('memory',p.id)])).flat();
 if(profileGeneration!==generation)return;
 const runtime=card(),options=box('stack');
 const agents=[['builtin.codex-desktop','Codex','◈'],['builtin.dsh','DSH','▤'],[state.adapters.find(a=>/agy|antigravity/i.test(a.label))?.id||'local.agy','反重力 (AGY)','◒']];
 const preferred=id=>!id||id==='builtin.codex'?'builtin.codex-desktop':id;
 let adapter=preferred(current?.adapterId),selected=adapter===current?.adapterId?current:p.bindings.find(b=>b.adapterId===adapter);
 function probeButton(label,action){
  const button=btn(label,action);
  button.dataset.probe=p.id;button.dataset.label=label;
  button.disabled=checking.has(p.id);
  if(button.disabled&&label==='连接测试')button.textContent='检查中…';
  return button;
 }
 const test=async()=>{
  if(!current||adapter!==current.adapterId||current.id!==selected?.id)throw Error('请先保存当前配置');
  await probeProfile(p);
 };
 const login=()=>{
 if(adapter==='builtin.codex-desktop')return modal('Codex · 原生账号',info('在桌面客户端登录 ChatGPT，再返回点连接测试。无需复制授权文件。'));
 if(adapter==='local.agy')return modal('反重力 (AGY) · 官方 CLI',info('请在本机终端运行 agy login 完成 Google 官方订阅账号授权，再返回点连接测试。严格走官方通道，无需反代。'));
 return modal('登录环境',info(adapter==='builtin.dsh'?'请在 DSH NEXT 完成官方登录，再返回核验连接。':'请保存绑定并使用对应客户端的官方授权。'));
 };
 function pickAdapter(id,b){adapter=id;selected=b||p.bindings.find(x=>x.adapterId===id);draw()}
 function draw(){
 const desktop=adapter==='builtin.codex-desktop',api=adapter==='local.api',isAgy=adapter==='local.agy',model=field('模型名称',selected?.model),url=field('https://…/v1',selected?.url),secret=field(selected?'••••••••（留空保留原密钥）':'API Key');
 secret.type='password';secret.autocomplete='off';
 const catalog=selected&&selected.id===current?.id?p.catalog:null;
 const folded=isAgy?foldAgyModels(catalog?.models||[]):[];
 const unpacked=isAgy?unpackAgySelection(selected?.model||'',selected?.effort||'medium',folded):null;
 const models=isAgy
  ?new Map(folded.map(f=>[f.id,f.name]))
  :new Map((catalog?.models||[]).map(m=>[m.id,m.name===m.id?m.name:m.name+' · '+m.id]));
 if(!isAgy&&selected?.model&&!models.has(selected.model))models.set(selected.model,selected.model+'（已保存）');
 const defaultName=modelLabel(catalog,catalog?.defaultModel);
 const choiceValue=isAgy?unpacked.familyId:(selected?.model||'');
 const choice=select([['',defaultName?defaultName+'（客户端默认）':'客户端默认'],...models,['custom','自定义模型…']],choiceValue);
 choice.title=isAgy?'模型家族 · 自动匹配推理档位并保存真实模型 ID':'模型类型 · 显示原生名称，保存模型 ID';
 if(isAgy&&unpacked.isCustom)model.value=unpacked.customModel;
 if(!api)model.hidden=!(isAgy&&unpacked.isCustom);

 const params=field('可选，如 {"temperature":0.7,"max_tokens":2048}',selected?.params?JSON.stringify(selected.params):'');
 let effort=isAgy?unpacked.effort:(selected?.effort||(api?'default':'medium'));
 const effortNote=el('small','');
 effortNote.hidden=true;
 const levelsBar=tabs(api?[['default','默认'],...levels]:levels,effort,v=>{effort=v;save.textContent=effort===selected?.effort?'保存配置':'保存配置 · 档位待保存'});
 function syncAgyEfforts(){
  if(!isAgy)return;
  const family=choice.value;
  const entry=folded.find(f=>f.id===family);
  const btns=[...levelsBar.querySelectorAll('button')];
  const keys=levels.map(([k])=>k);
  if(entry&&!entry.hasEfforts){
   btns.forEach(b=>{b.disabled=true;b.title='该模型固定内置档位';b.classList.remove('active')});
   effortNote.textContent='该模型固定内置档位，无需单独选择。';
   effortNote.hidden=false;
   return;
  }
  effortNote.hidden=true;
  const allowed=entry?.hasEfforts?Object.keys(entry.efforts):keys;
  if(!allowed.includes(effort))effort=allowed.includes('medium')?'medium':(allowed[0]||effort);
  btns.forEach((b,i)=>{
   const k=keys[i];
   const ok=allowed.includes(k);
   b.disabled=!ok;
   b.title=ok?'':'该模型不支持此推理档位';
   b.classList.toggle('active',ok&&k===effort);
  });
 }
 if(!api){
  choice.onchange=()=>{
   model.hidden=choice.value!=='custom';
   if(!model.hidden)model.focus();
   syncAgyEfforts();
  };
 }
 syncAgyEfforts();
 const rules={text:true,memory:true,read:true,execute:true,...selected?.rules};
 const save=btn('保存配置',async()=>{
 let options;
 if(api&&params.value.trim()){
  try{options=JSON.parse(params.value)}catch{throw Error('请填写有效的 JSON 参数')}
 }
 const resolved=isAgy?resolveAgySaveModel(choice.value,effort,model.value,folded):{model:api||choice.value==='custom'?model.value:choice.value,effort};
 await agent('configure',p,{params:options,adapterId:adapter,bindingId:selected?.id,model:resolved.model,effort:resolved.effort,rules,url:api?url.value:'',secret:api?secret.value:''});
 secret.value='';await go();notice('配置已保存，请重新核验连接')
 },'primary');
 const more=()=>modal('更多 Agent',...visibleAdapters().map(a=>btn(a.label,()=>{pickAdapter(a.id);document.querySelector('dialog')?.close()})),link('注册适配器','extensions','import'));
 const modelGroup=box('configGroup',
  box('configGroupHead',el('b','模型与推理档位'),el('small',api?'OpenAI 兼容接口':'原生目录联动')),
  box('grid pair',labeled(api?'模型名称':'模型类型',api?model:choice),labeled('推理档位',box('',levelsBar,effortNote))));
 if(api)modelGroup.append(labeled('可选参数 · temperature / top_p / max_tokens / max_completion_tokens',params),info('默认档位不传 reasoning_effort。连接测试只请求 /models，聊天时向所填地址发送会话上下文和附件信息。'));
 if(desktop)modelGroup.append(info('自动使用本机 Codex 的 ChatGPT 账号。休息大厅与 QQ 保持原有只读与沙箱锁；可在下方按需开启任务中心单人/Hive 审批下只读与受控执行。请勿同时在两端发送。'));
 if(adapter==='local.agy')modelGroup.append(info('通过本机官方 Antigravity CLI (agy) 连接 Google 订阅账号，支持持久长对话、只读工作流、任务中心审批下受控执行（休息大厅/QQ 保持只读聊天）与 60s 缓存额度状态条。'));
 if(desktop&&current?.adapterId==='builtin.codex')modelGroup.append(info('保存后使用原生账号，旧绑定和历史会话保留。'));
 if(!api&&(adapter.startsWith('builtin.')||adapter==='local.agy'))modelGroup.append(el('small',catalog?.models?.length?
  (catalog.signedOut?'客户端目录 · 尚未登录，账号可用性待核验':p.verified&&!p.probeDetail?'已读取原生模型目录':'上次读取的客户端目录 · 可重新测试刷新')+' · '+catalog.models.length+' 个模型':'连接测试后显示此绑定的原生模型目录。'));
 if(!api)modelGroup.append(model);
 const taskScoped=isAgy||desktop;
 const ruleLabels={text:'对话',memory:'记忆读写',read:taskScoped?'文件读取（仅任务中心）':'文件读取',execute:taskScoped?'受控执行（仅任务中心审批）':'工具调用'};
 const ruleKeys=taskScoped?['text','read','execute']:Object.keys(rules);
 const permGroup=box('configGroup isPerm',
  box('configGroupHead',el('b',taskScoped?'任务中心专属权限':'通道与工具权限'),taskScoped?badge('大厅 / QQ 保持只读与安全锁','permScopeBadge'):badge('绑定权限','permScopeBadge isSoft')),
  !api?box('ruleGrid',...ruleKeys.map(k=>box('ruleCard',toggle(ruleLabels[k],rules[k],value=>rules[k]=value))))
   :box('stack',box('ruleCard',toggle('对话',rules.text,value=>rules.text=value)),info('密钥由系统加密保存。向已核验的 API 助手发消息会调用实际模型，可能产生费用。')));
 const stateBtn=btn(p.enabled?'停用助手':'启用助手',edit(p.enabled?'disable':'enable'),p.enabled?'quiet runtimeToggleOff':'');
 const actionBar=box('runtimeActions',...[save,probeButton('连接测试',test),api||desktop?null:probeButton('登录环境',login),stateBtn].filter(Boolean));
 options.replaceChildren(
  tabs([[false,'Agent 接入'],[true,'模型 API 接入']],api,v=>pickAdapter(v?'local.api':preferred(current?.adapterId==='local.api'?null:current?.adapterId))),
  api?box('grid pair',labeled('Base URL',url),labeled('API Key',secret)):box('agents',...agents.map(([id,t,i])=>{
   const button=btn('',()=>pickAdapter(id),adapter===id?'active':'');
   button.append(box('glyph',i),box('',el('b',t),el('small',state.adapters.some(a=>a.id===id)?id===current?.adapterId?p.status:'可配置':'待注册')));return button}),btn('＋ 更多 Agent',more)),
  modelGroup,
  permGroup,
  actionBar);
 }
 draw();
 const detail=box('prose');
 let edited=false;
 options.addEventListener('input',()=>edited=true);
 options.addEventListener('click',e=>{if(e.target.closest('.tabs,.agents'))edited=true});
 out.refreshProbe=id=>{
  if(id!==p.id)return;
  detail.hidden=!p.probeDetail;
  detail.replaceChildren(title(p.verified?'模型目录提示':'检查未通过'),info(p.probeDetail||''));
  if(!edited&&adapter===current?.adapterId&&selected?.id===current?.id)draw();
 };
 detail.hidden=!p.probeDetail;
 if(p.probeDetail)detail.append(title(p.verified?'模型目录提示':'检查未通过'),info(p.probeDetail));
 const managedBindings=p.bindings.filter(b=>b.adapterId!=='builtin.codex');
 runtime.append(title('⬡　运行环境与权限'),detail,options,el('details',el('summary','管理已有绑定（'+managedBindings.length+'）'),...managedBindings.map(b=>line((b.id===p.selected?'✓ ':'')+b.adapterId+' '+(b.id===p.selected?modelLabel(p.catalog,b.model||p.catalog?.defaultModel)||'客户端默认':b.model||'客户端默认'),btn('选择',edit('select',{bindingId:b.id})),btn('解绑',()=>ask('解除绑定？','保留历史记录与档案。',edit('unbind',{bindingId:b.id}),'确认解绑'),'danger')))));
 const about=notes.find(x=>x.title==='自我理解'),events=notes.filter(x=>x.title==='重要经历');
 const artworkMenu=moreMenu([
  {label:'更换头像',icon:'◎',desc:'自动缩放至 200px · PNG / JPG / WebP',action:()=>pick(p,'avatar')},
  {label:'更换立绘',icon:'▣',desc:'自动缩放至 960px · 展示于档案背景',action:()=>pick(p,'art')}
 ],{title:'外观与立绘'});
 const heroProbe=probeButton('连接测试',test);heroProbe.classList.add('primary');
 runtime.className='profileRuntime';
 out.append(box('hero profileHero',landscape('soul'),face(p.id),box('profileHeroBody',row(el('h1',name(p.id)),connectionLabel(badge(''),p)),info(modelText(p)),row(...[
  btn('编辑档案',editor),
  btn('接入与权限',()=>runtime.scrollIntoView({block:'start'})),
  btn('同步导出 SOUL.md',async()=>{
   const res=await request('soul','export',{id:p.id});
   notice('已同步导出 SOUL.md（'+res.length+' 字）：'+res.filePath,true);
  }),
  btn('复制精炼 SOUL',async()=>{
   const res=await request('soul','preview',{id:p.id});
   await request('copyPath','copy',{path:res.markdown});
   notice('已复制精炼 SOUL.md（'+res.length+' 字），可粘贴至 Gemini 客户端个性化',true);
  }),
  heroProbe,
  btn('记忆星图',()=>stars(p.id)),
  p.legacy||p.originalAdapter?null:artworkMenu
 ].filter(Boolean)))),
 box('profileGrid',box('stack',card(title('身份资料'),info(p.bio||'尚未填写身份介绍'),assignment(p.id),line('助手名称',name(p.id)),line('模型与版本',modelText(p)),line('状态',connectionLabel(badge(''),p)),line('档案版本','v'+p.revision),line('所属空间','私人藏书室 / Soul 档案')),
 quotaStatusBar(p.id),card(heading('补充记忆',link('管理记忆','memory',p.id)),...notes.slice(0,5).map(n=>box('excerpt',el('b',n.title),info(n.content.slice(0,95)))),notes.length?null:info('尚无补充记忆'))),
 box('stack',box('bioPanel',image(p,'art'),card(title('自我理解'),info(about?.content||p.bio||'在记忆中心确认自我理解后展示。')),card(heading('重要经历',link('查看全部','memory',p.id)),...events.slice(0,3).map(n=>info(stamp(n.updated_at||n.changed)+'　'+n.content.slice(0,70))),events.length?null:info('尚未记录重要经历'))),runtime)))
 dispose=hive.watchProfiles(out);
}
function profileDialog(id,data,caption,saveGrant,single=false){
  const log=data.episodes,remove=new Set();
  const enabled=Object.assign(el('input'),{type:'checkbox',checked:log.enabled});
  const records=el('details',el('summary','本会话自动经历与观察 · '+log.items.length+' 条'),
   el('label',enabled,' 自动提取并加载本助手的会话记录'),
   info('仅限当前会话和绑定，保留 30 天，最近 6 条随消息发送给模型。关闭并保存会清空这些记录。正式笔记仍需在记忆中心确认。'));
  const entries=box('qNotes');
  for(const n of log.items){
   const mark=Object.assign(el('input'),{type:'checkbox'});
   mark.onchange=()=>mark.checked?remove.add(n.id):remove.delete(n.id);
   entries.append(box('qNote',el('label',mark,' 删除 · '+stamp(n.created)+' · '+(n.kind==='experience'?'经历':'观察')),info(n.body)))
  }
  records.append(entries);
  const selected=new Set(data.items.filter(n=>n.selected).map(n=>n.key));
  const auto=Object.assign(el('input'),{type:'checkbox',checked:single&&data.automatic});
  auto.onchange=()=>{
   if(auto.checked){selected.clear();for(const n of data.items)if(n.auto)selected.add(n.key)}
   drawNotes()
  };
  const list=box('qNotes'),count=info(''),search=field('搜索标题或内容');
  const chosen=()=>data.items.filter(n=>selected.has(n.key));
  const save=btn(single?'保存私聊设置':'确认本群授权',async()=>{
   const changed=enabled.checked!==log.enabled||remove.size;
   if(changed&&(!enabled.checked||remove.size)&&!confirm('确认删除'+(enabled.checked?remove.size+' 条':'本会话全部')+'自动记录？原聊天消息仍保留。'))return;
   const journal=changed?{episodeStamp:log.stamp,remove:[...remove],enabled:enabled.checked}:undefined;
   await saveGrant({stamp:data.stamp,keys:[...selected],confirm:true,journal,...(single?{automatic:auto.checked}:{})});
   d.close();notice('已更新 '+name(id)+' 的会话记忆授权')
  },'primary');
  function update(){
   const chars=chosen().reduce((sum,n)=>sum+n.title.length+n.content.length,0);
   count.textContent='已选 '+selected.size+' 条 · '+chars+' / '+data.maxSize+' 字';
   save.disabled=chars>data.maxSize
  }
  function drawNotes(){
   const needle=search.value.trim().toLowerCase();
   const hits=data.items.filter(n=>(n.title+' '+n.content).toLowerCase().includes(needle));
   list.replaceChildren(...hits.map(n=>{
    const check=Object.assign(el('input'),{type:'checkbox',checked:selected.has(n.key),disabled:auto.checked});
    check.onchange=()=>{if(check.checked)selected.add(n.key);else selected.delete(n.key);update()};
    const source=n.source==='import'?'迁入副本':n.shared?'已确认收件':'本机笔记';
    return box('qNote',el('label',check,el('b',n.title),el('small',source+' · v'+n.version+(n.revision?' · 修订 '+n.revision:''))),info(n.content))
   }));
   if(!hits.length)list.append(info(needle?'没有匹配的记忆':'暂无可授权的补充记忆。可在记忆中心添加并确认。'));
   update()
  }
  search.oninput=drawNotes;
  const d=modal(name(id)+' · Soul 与记忆',
   info(caption),
   box('qNote',el('b','Soul · 自动加载身份资料'),info(data.soul.bio||'身份资料为空，当前仅使用助手名称。')),
   ...(single?[el('label',auto,' 自动加载本人有效补充记忆（含后续确认的版本）'),info('资料会发送给绑定模型。取消自动加载可手动选择当前版本，清除勾选后不加载正式补充笔记。')]:[info('勾选内容将交给此助手的绑定模型，可能体现在本群公开回复里。只授权当前版本，改版后需重新勾选。')]),
   ...(data.invalid?[info(data.invalid+' 条旧授权已失效，不再加载。')]:[]),
   records,search,list,count,row(btn('清除勾选',()=>{auto.checked=false;selected.clear();drawNotes()}),btn('取消',()=>d.close()),save));
  d.classList.add('qNoteDialog');drawNotes()
 }

let qqFocus;
function openQq(group,access=false){
 qqFocus={group,access};
 return go('extensions',access?'qq-config':'qq');
}
async function qqDetail(out){
 const focus=qqFocus;
 qqFocus=null;
 const token=generation;
 let q=await plugins('state'),selected=focus?.group??q.groups[0]?.id,tab=0,query='',page=0,version=0,batchBusy=false;
 if(token!==generation)return;
 if(focus?.group||focus?.access)out.afterMount=()=>out.querySelector(focus.access?'.qSecurityCard':'.qColumns')?.scrollIntoView({block:'start'});
 out.classList.add('qqPanel');
 async function reload(){
  const n=++version,data=await plugins('state');
  if(n!==version)return;
  q=data;draw()
 }
 async function act(op,v={}){
  try{await plugins(op,v)}finally{await reload()}
 }
 function edit(t,fields,save,label='保存'){
  const d=modal(t,...fields,btn(label,async()=>{await save();d.close()},'primary'))
 }
 function owner(){
  const n=field('最高权限 QQ',q.owner);
  edit('绑定最高权限 QQ',[info('可穿透门禁与冷却，群内发送 /静音 或 /恢复。仅按真实账号核对。'),n],()=>act('owner',{value:n.value.trim(),confirm:true}))
 }
 async function selectRuntime(discover=false){
  const version=await plugins('runtimePath',{discover});
  if(!version)return false;
  await reload();notice('协议端已配置 · '+version);
  return true
 }
 async function launchAccount(id,open=false,restart=false,forceOpen=false){
  if(!q.runtimePath&&!await selectRuntime(true))return;
  if(!q.enabled)await act('toggle');
  await act(restart?'runtimeRestart':'runtimeStart',{id});
  if(!open){
   notice('正在静默启动并连接本地缓存登录态…');
   return;
  }
  notice('正在等待本机 WebUI…');
  for(let tries=0;tries<90;tries++){
   const data=await plugins('state'),a=data.accounts.find(x=>x.id===id);
   if(!a?.running)throw Error(a?.runtimeError||'实例已停止');
   if(a.online&&!forceOpen){
    await reload();
    notice('已通过本地缓存自动登录连接，无需打开 WebUI');
    return;
   }
   if(a.webReady){await plugins('runtimePage',{id});return}
   await new Promise(resolve=>setTimeout(resolve,800))
  }
  throw Error('WebUI 尚未就绪，请核对端口或稍后点击打开控制台')
 }
 async function batchSilentStart(targetIds){
  if(batchBusy)return notice('QQ 批量启动正在进行中…');
  if(!targetIds.length)return notice('暂无已配置的助手 QQ 账号');
  batchBusy=true;draw();
  let started=0,reconnected=0;const fails=[],skipped=[];
  try{
   if(!q.runtimePath&&!await selectRuntime(true))return;
   if(!q.enabled)await act('toggle');
   const eligible=[];
   for(const tid of targetIds){
    const a=q.accounts.find(x=>x.id===tid);
    if(!a||!a.qq||!a.port||!a.binding){skipped.push((a?name(tid):tid)+'（配置不完整）');continue}
    const p=state.profiles.find(x=>x.id===a.id);
    if(!p||binding(p)?.id!==a.binding){skipped.push(name(a.id)+'（绑定需重新核对）');continue}
    if(a.online){skipped.push(name(a.id)+'（已在线）');continue}
    eligible.push(a);
   }
   if(!eligible.length){
    notice('没有需要启动的 QQ 账号'+(skipped.length?'（已跳过：'+skipped.slice(0,4).join('、')+'）':''),true);
    return;
   }
   const summary=await runStaggeredQqStart({
    accounts:eligible,
    gapMs:1500,
    waitReadyMs:6000,
    retryDelayMs:1000,
    startOne:a=>plugins('runtimeStart',{id:a.id}),
    connectOne:a=>plugins('connect',{id:a.id}),
    readAccount:async id=>{
     const fresh=await plugins('state');
     return fresh?.accounts?.find(x=>x.id===id)||null;
    },
   });
   started=summary.started;
   reconnected=summary.reconnected;
   for(const f of summary.fails)fails.push(name(f.account.id)+'（'+f.detail+'）');
   const parts=['QQ 静默启动完成：已发起 '+started+' 个'+(reconnected?'，补连 '+reconnected+' 个':'')];
   if(fails.length)parts.push('失败 '+fails.length+' 个（'+fails.slice(0,3).join('；')+(fails.length>3?'…':'')+'）');
   if(skipped.length)parts.push('跳过 '+skipped.length+' 个（'+skipped.slice(0,3).join('、')+(skipped.length>3?'…':'')+'）');
   notice(parts.join('，'),true);
  }finally{
   batchBusy=false;
   await reload().catch(()=>{});
  }
 }
 function openQqSelectStart(){
  if(!q.accounts.length)return modal('选择启动 QQ 账号',info('暂无已配置的助手 QQ 账号，请先点击「＋ 添加助手 QQ」。'));
  const checks=q.accounts.map(a=>{
   const validCfg=Boolean(a.qq&&a.port&&a.binding);
   const p=state.profiles.find(x=>x.id===a.id);
   const bindOk=Boolean(p&&binding(p)?.id===a.binding);
   const status=a.online?'已在线':a.running?'运行中':'未启动';
   const note=!validCfg?'配置不完整':!bindOk?'绑定待核对':status;
   return [a,Object.assign(el('input'),{type:'checkbox',checked:!a.online&&validCfg&&bindOk}),note];
  });
  const missingProfiles=state.profiles.filter(p=>p.enabled&&!p.display&&!q.accounts.some(a=>a.id===p.id));
  const d=modal('选择启动 QQ 账号',
   info('默认勾选未在线账号，等待上一个进入 webReady/online（至少间隔 1.5s）后静默启动或自动补连（不弹 WebUI）。'),
   ...checks.map(([a,cb,note])=>line(name(a.id)+' · QQ '+a.qq,info(note),cb)),
   missingProfiles.length?info('尚未绑定 QQ（跳过）：'+missingProfiles.map(x=>name(x.id)).join('、')):null,
   row(btn('取消',()=>d.close()),btn('静默启动已选',()=>{
    const ids=checks.filter(([,cb])=>cb.checked).map(([a])=>a.id);
    d.close();
    if(!ids.length)return notice('未选择任何 QQ 账号');
    void batchSilentStart(ids).catch(e=>notice(e.message,true));
   },'primary')));
 }
 function batchStopAll(){
  const running=q.accounts.filter(a=>a.running);
  if(!running.length)return notice('当前没有运行中的 QQ 实例');
  ask('全部停止 QQ 实例？','将停止 '+running.length+' 个运行中的托管实例（'+running.map(a=>name(a.id)).join('、')+'），保留账号配置与登录缓存。',async()=>{
   if(batchBusy)return;
   batchBusy=true;draw();
   let okCount=0;const fails=[];
   try{
    const settled=await Promise.allSettled(running.map(a=>plugins('runtimeStop',{id:a.id})));
    for(let i=0;i<settled.length;i++){
     if(settled[i].status==='fulfilled')okCount++;
     else fails.push(name(running[i].id)+'（'+(settled[i].reason?.message||'停止失败')+'）');
    }
    notice('已停止 '+okCount+' 个 QQ 实例'+(fails.length?'，失败 '+fails.length+' 个（'+fails.slice(0,3).join('；')+'）':''),true);
   }finally{
    batchBusy=false;
    await reload().catch(()=>{});
   }
  },'确认全部停止');
 }
 function setup(a){
  const options=state.profiles.filter(p=>a?p.id===a.id:!q.accounts.some(x=>x.id===p.id)).map(p=>[p.id,name(p.id)]);
  if(!options.length)return modal('添加助手 QQ',info('请先在连接之桥添加可用档案。'));
  const profile=select(options,a?.id),number=field('QQ 号',a?.qq),token=field('本次 Bridge 运行有效，留空沿用');
  token.type='password';token.autocomplete='off';
  const used=new Set(q.accounts.flatMap(x=>[x.port,x.webPort]));
  let port=3001,web=3080;while(used.has(port))port++;
  while(used.has(web)||web===port)web++;
  const address=field('WS 端口',a?.port||port),webPort=field('WebUI 端口',a?.webPort||web);
  edit(a?'配置助手 QQ':'添加助手 QQ',[info('托管实例自动生成 WS 凭据。保存配置将停止当前实例，重新启动后生效。'),labeled('助手',profile),labeled('账号',number),labeled('本机 WS 端口',address),labeled('WebUI 端口',webPort),labeled('仅外接 WS 需要 Access Token',token)],async()=>{
   await act('account',{id:profile.value,qq:number.value.trim(),port:Number(address.value),webPort:Number(webPort.value),confirm:true,token:token.value.trim()});
  },'保存')
 }
 function addGroup(){
  const known=new Map(q.accounts.flatMap(a=>a.roster||[]).filter(r=>!q.groups.some(g=>g.id===r.id)).map(r=>[r.id,r.name+' · '+r.id]));
  const choice=select([['','手动输入群号'],...known],''),n=field('群号'),label=field('群名称（可选）');
  choice.onchange=()=>n.value=choice.value;
  edit('添加群',[info('从已加入群中选择或手动登记。另行加入群白名单并开启助手发言后生效。'),choice,n,label],async()=>{
   selected=n.value.trim();query='';await act('addGroup',{id:selected,name:label.value.trim()})
  })
 }
 function removeGroup(g){
  const choice=select([['local','仅本地移除记录'],['leave','退群并清除本地映射与缓存']],'local');
  edit('退群并清除 · '+g.name,[info('群号 '+g.id+'。退群会让所有已绑定且在群内的账号退出，并删除本群新归档。部分账号失败时不自动重试。'),choice],()=>act('removeGroup',{id:g.id,leave:choice.value==='leave',confirm:true}),'确认移除')
 }
 function accountCard(a){
  const id=a.id;
  const label=a.online?'已登录':a.connectionError?'核验失败':a.running?(a.webReady?'等待登录':'正在启动'):a.status==='reconnecting'?'等待重连':'未登录';
  const dotCls=a.online?'isOk':a.connectionError?'isErr':a.running||a.status==='reconnecting'?'isWarn':'';
  const badgeCls=a.online?'qOk':a.connectionError?'qErr':a.running?'qWait':'';
  const warning=a.runtimeError||a.connectionError||a.warning;
  const startBtn=btn('启动连接',()=>launchAccount(id,false),'primary');startBtn.title='启动并静默连接';
  const scanBtn=btn('扫码',()=>launchAccount(id,true,false,false),a.running?'primary':'');scanBtn.title='扫码登录（打开 WebUI）';
  const consoleBtn=btn('控制台',()=>launchAccount(id,true,false,true),a.online?'primary':'');consoleBtn.title='打开控制台';
  const primaryOps=a.online?[consoleBtn]:a.running?[scanBtn,consoleBtn]:[startBtn,scanBtn];
  const menu=moreMenu([
   a.running?{label:'重启实例',icon:'↻',action:()=>launchAccount(id,false,true)}:null,
   !a.online&&!a.running?{label:'打开控制台',icon:'◫',action:()=>launchAccount(id,true,false,true)}:null,
   {label:'重连 WS',icon:'⇄',action:()=>act('connect',{id})},
   {label:'重置私聊线程',icon:'↺',desc:'保留热连接与本地聊天归档',action:()=>ask('重置私聊持久线程？','将退休当前私聊原生线程编号，下条消息自动开启干净新线程（保留热连接与本地聊天归档）。',async()=>{await act('resetThread',{id:'private',agent:id});notice('已重置 '+name(id)+' 的私聊持久线程，下条消息将开启干净新线程',true)},'确认重置')},
   {label:'配置账号',icon:'⚙',action:()=>setup(a)},
   {separator:true},
   a.online||a.status?{label:'下线',icon:'○',danger:true,action:()=>act('offline',{id})}:null,
   a.running?{label:'停止实例',icon:'■',danger:true,action:()=>act('runtimeStop',{id})}:null,
   {label:'删除账号',icon:'✕',danger:true,action:()=>ask('删除助手 QQ？',name(id)+' · '+a.qq+' 将断开连接并清除账号配置与发言授权。保留助手档案和补充记忆。',()=>act('deleteAccount',{id,qq:a.qq,confirm:true}))}
  ],{title:name(id)+' · 更多操作'});
  const avatarWrap=box('qAvatarWrap',face(id),box('statusDot qStatusDot '+dotCls));
  const statusPill=badge(label,badgeCls);
  const metaLine=el('small','WS '+(a.port||'未配置')+' · WebUI '+(a.webPort||'未配置')+' · '+(a.running?'运行中':q.runtimePath?'已停止':'未托管'));
  metaLine.className='qMeta monoTag';
  return box('qAccount'+(a.online?' isOnline':a.connectionError?' isError':''),
   box('qAccountTop',avatarWrap,box('clip',title(name(id)),info('QQ: '+a.qq)),statusPill),
   metaLine,
   warning?box('qWarnNote',warning):null,
   box('qAccountOps',...[...primaryOps,menu].filter(Boolean)));
 }
 async function profileAccess(g,a){
  const target={id:g.id,agent:a.id};
  const data=await plugins('memoryPreview',target);
  if(!out.isConnected)return;
  profileDialog(a.id,data,g.name+'（'+g.id+'） · QQ '+a.qq,v=>act('memoryGrant',{...target,...v}))
 }
 function settings(g){
  if(!g)return card(title('分群设置'),info('添加群聊后，在这里设置助手、巡检和门禁。'));
  const set=(key,value,agent)=>act('policy',{id:g.id,key,value,agent});
  const sw=(label,k)=>toggle(label,g[k],v=>set(k,v));
  function input(k,type){
   const n=field(k,g[k]);n.type=type;n.onchange=()=>set(k,type==='number'?+n.value:n.value).catch(e=>notice(e.message));return n
  }
  const interval=select([0,5,15,30,60].map(x=>[x,x?'每 '+x+' 分钟查看最近 5 分钟':'关闭巡检']),g.interval);
  interval.onchange=()=>set('interval',+interval.value).catch(e=>notice(e.message));
  const curPrivacy=['private','standard','public'].includes(g.privacy)?g.privacy:'standard';
  const privacySelect=select([
   ['private','🔒 私密 / 工作群（严格单群隔离，不共享记忆）'],
   ['standard','💬 普通群 · 仅本群独立（不共享其他群经历）'],
   ['public','🌐 普通群 · 共享公开群记忆（与同档普通群互通公开经历）']
  ],curPrivacy);
  privacySelect.onchange=()=>set('privacy',privacySelect.value).catch(e=>notice(e.message));
  const privacyHint=curPrivacy==='private'
   ?'严格单群隔离：只加载本群获准记忆与本群经历，绝不引用其他群，也不会向任何其他群泄露本群内容。默认开启「主人免 @ 直回」。'
   :curPrivacy==='public'
    ?'公开群记忆共享：可自然参考本人已在其他「共享公开群记忆」普通群里记录的公开经历；主人私聊与私密/工作群始终绝对隔离，绝不外泄。'
    :'本群独立：仅参考本群获准记忆与本群经历，不与其他群互通；如需跨普通群记忆联动，可切换为「共享公开群记忆」。';
  const privacyBadge=curPrivacy==='private'?badge('🔒 私密工作群','qPrivPrivate'):curPrivacy==='public'?badge('🌐 公开共享','qPrivPublic'):badge('💬 普通独立','qPrivStd');
  return card(row(title('分群设置 · '+g.name),badge(g.id),privacyBadge,g.muted?btn('已静音 · 恢复',()=>set('muted',false),'danger'):null,!q.groupsAllow.includes(g.id)||q.groupsDeny.includes(g.id)?badge('群未放行'):null),
   info('隐私与记忆隔离级别（主人私聊始终绝对保密，绝不外泄至任何群）'),
   box('qPrivacyBox',privacySelect,el('small',privacyHint)),
   info('群内助手与发言开关'),box('qMembers',...q.accounts.map(a=>{
    const inside=a.roster?.some(r=>r.id===g.id);
    const t=toggle('',!!inside&&!a.warning&&g.speakers.includes(a.id),v=>{
     if(v&&!confirm('允许 '+name(a.id)+' 在群 '+g.id+' 自动调用当前绑定模型并公开发言？将提交本人 Soul 身份资料、本群授权记忆和最近 5 分钟的相关群消息，可能消耗额度。'))throw Error('已取消');
     return set('speakers',v,a.id)
    });
    t.firstChild.disabled=!inside||!!a.warning&&!g.speakers.includes(a.id);
    if(a.warning&&inside&&g.speakers.includes(a.id)){t.firstChild.indeterminate=true;t.firstChild.onchange=()=>set('speakers',false,a.id).catch(e=>notice(e.message))}
    const n=box('qMember',face(a.id),box('clip',el('b',name(a.id)),info(!a.roster?'待核验':inside?'在群内':'未入群')),t);
    n.title=a.warning||'';
    const memberMenu=moreMenu([
     {label:'重置本群线程',icon:'↺',desc:'开启干净新线程，保留热连接',action:()=>ask('重置本群持久线程？','将退休 '+name(a.id)+' 在群 '+g.id+' 的持久线程，下条消息自动开启干净新线程（保留热连接）。',async()=>{await act('resetThread',{id:g.id,agent:a.id});notice('已重置 '+name(a.id)+' 在群 '+g.id+' 的持久线程',true)},'确认重置')}
    ],{title:name(a.id)+' · 群内操作'});
    return box('qProfile',n,box('qProfileActs',btn('Soul 与记忆',()=>profileAccess(g,a)),memberMenu))
   })),info('定时巡检与主动回复'),row(interval,sw('无新消息跳过','skip')),g.skip?null:info('关闭后，最近五分钟内已答复的人类呼叫可供其他助手补充一轮。纯助手回传不触发。'),
   info('回复 @ 触发与发言规则'),row(sw('回复 @ 触发','mention'),curPrivacy==='private'?sw('主人免 @ 直回','directOwner'):null,toggle('发言冷却',!!g.cooldown,v=>set('cooldown',v?3:0)),input('cooldown','number'),'秒',sw('镜像到休息大厅','mirror')),
   row(sw('门禁','gate'),input('start','time'),'–',input('end','time'),el('small','仅最高权限可呼叫')))
 }
 function security(){
  const pane=box('stack');
  const bar=tabs([[0,'群白/黑名单'],[1,'QQ 白/黑名单'],[2,'消息归档/日志']],tab,n=>{tab=n;page=0;draw()});
  if(tab===2){
   const list=box('qHistory');
   pane.append(row(btn('刷新',reload),btn('清空旧归档',()=>ask('清空插件历史？','永久清除全部 QQ 消息、迁移会话和任务归档及其批注。保留 Soul、补充记忆与本地任务。',()=>act('erase',{all:true,confirm:true})),'danger')),list);
   plugins('history',{offset:page*50}).then(rows=>{
    list.append(...rows.slice(0,50).map(r=>box('qEntry',row(el('small',stamp(r.t)+' · '+r.g+' · '+r.u),btn('删除',()=>ask('删除这一条？','归档正文与批注将一并删除。',()=>act('erase',{id:r.id,confirm:true})),'danger')),info(r.body||'（无正文）'))),
     row(page?btn('上一页',()=>{page--;draw()}):null,rows.length>50?btn('下一页',()=>{page++;draw()}):null))
   }).catch(e=>notice(e.message));
   pane.append(title('运行日志'),box('qHistory',...q.logs.map(r=>info(stamp(r.time)+' · '+r.text))))
  }else for(const deny of [false,true]){
   const key=(tab?'users':'groups')+(deny?'Deny':'Allow');
   const item=(id,value)=>act('listItem',{id,key,value});
   const add=()=>{const n=field(tab?'QQ 号':'群号',tab?'':selected);edit('添加'+(deny?'黑':'白')+'名单',[n],()=>item(n.value.trim(),true))};
   pane.append(info((tab?'QQ':'群')+(deny?'黑名单 / 屏蔽':'白名单 / 允许')+(tab&&!deny?'（空时不限成员）':'')),row(...q[key].map(id=>{
    const b=btn((!tab&&q.groups.find(x=>x.id===id)?.name||id)+' ×',()=>item(id,false),'qPill');b.title=id+' · 删除';return b
   }),btn('＋ 添加',add)))
  }
  const lock=q.toolLock||{mode:'manual',ownerOnly:true};
  const mode=select([['manual','终端人工审批'],['deny','静默拒绝全部本机工具']],lock.mode);
  mode.onchange=()=>act('toolLock',{...lock,mode:mode.value}).catch(e=>notice(e.message));
  const securityLock=box('stack',row(title('Codex 工具安全锁'),mode),
   lock.mode==='manual'?toggle('仅主人 QQ 触发时弹终端审批，其他人直接拒绝',lock.ownerOnly,ownerOnly=>act('toolLock',{...lock,ownerOnly})):null,
   el('small','仅终端所有者可发起绘画。群内请点名对应助手，普通群需核对原生账号。每次生成并发回原会话前都需在终端审批。'));
  for(const [engine,label] of [['images','Images'],['star','Nano Banana']]){
   const choices=q.accounts.filter(a=>{
    const p=state.profiles.find(p=>p.id===a.id);
    return p&&nativeEngine(binding(p)?.adapterId)===engine;
   });
   if(!choices.length)continue;
   const saved=q.artists?.[engine];
   const active=saved?choices.find(a=>a.id===saved.id&&a.binding===saved.binding&&a.qq===saved.qq):choices.length===1?choices[0]:null;
   const pick=select([['','未指定 · 禁用'],...choices.map(a=>[a.id,name(a.id)+' · '+a.qq])],active?.id||'');
   pick.onchange=async()=>{
    if(!pick.value||!confirm('指定 '+name(pick.value)+' 为普通群唯一的 '+label+' 画师？')){pick.value=active?.id||'';return}
    try{await act('artOwner',{engine,id:pick.value,confirm:true})}catch(e){notice(e.message);pick.value=active?.id||''}
   };
   securityLock.append(row(el('small','普通群 · '+label+' 画师'),pick));
  }
  const secCard=card(title('黑白名单与安全规则'),bar,pane,securityLock,box('qLock','🔒 仅允许主人 QQ 私聊（其余全拦）· 不自动通过好友申请或同意进群'));
  secCard.className='qSecurityCard';
  return secCard
 }
 function draw(){
  const g=q.groups.find(x=>x.id===selected)||q.groups[0];selected=g?.id;
  const search=field('⌕　搜索群组名称 / ID…',query),groups=box('qList'),rules=security();
  function filter(){
   groups.replaceChildren(...q.groups.filter(x=>(x.name+x.id).toLowerCase().includes(query.toLowerCase())).map(x=>{
    const choose=btn('',()=>{selected=x.id;draw()},'qChoose');
    const pTag=x.privacy==='private'?'私密工作群':x.privacy==='public'?'公开共享':'普通独立';
    const pCls=x.privacy==='private'?'qPrivPrivate':x.privacy==='public'?'qPrivPublic':'qPrivStd';
    choose.append(box('qIcon',x.name.slice(0,1)),box('clip',title(x.name),row(badge(pTag,'qMiniTag '+pCls),el('small',x.id+' · '+(x.count||'—')+'人'))),box('qAvatars',...q.accounts.filter(a=>a.roster?.some(r=>r.id===x.id)).map(a=>{const f=face(a.id);f.title=name(a.id);return f})));
    const groupMenu=moreMenu([
     {label:'退群并清除',icon:'✕',danger:true,desc:'移除记录或退出群聊并清理缓存',action:()=>removeGroup(x)}
    ],{title:x.name+' · 群操作'});
    return box('qGroup '+(x===g?'chosen':''),choose,groupMenu)
   }));
   if(!groups.childNodes.length)groups.append(info(query?'无匹配群聊':'刷新后点击「添加群」选择已加入的群组。'))
  }
  search.oninput=()=>{query=search.value;filter()};filter();
  const onlineCount=q.accounts.filter(a=>a.online).length;
  const hasRunning=q.accounts.some(a=>a.running);
  const matrixMenu=moreMenu([
   {label:'协议端目录',icon:'▱',desc:q.runtimePath?'当前已配置，点击重新选择':'选择本机协议端根目录',action:()=>selectRuntime()},
   hasRunning?{separator:true}:null,
   hasRunning?{label:'全部停止',icon:'■',danger:true,disabled:batchBusy,action:batchStopAll}:null
  ],{title:'账号矩阵 · 更多操作'});
  const ownerBtn=btn('',owner,'qOwnerBtn');
  ownerBtn.append(box('statusDot '+(q.owner?'isOk':'isWarn')),el('span','最高权限 QQ'),el('b',q.owner||'点击绑定'));
  const enabledPill=btn('',()=>act('toggle'),'qStateBtn '+(q.enabled?'isOn':'isOff'));
  enabledPill.append(box('statusDot '+(q.enabled?'isOk':'')),el('span',q.enabled?'已启用':'未启用'));
  enabledPill.title=q.enabled?'点击停用 QQ 插件':'点击启用 QQ 插件';
  const muteBtn=btn(q.muted?'已静音 · 恢复':'静音',()=>act('mute',{value:!q.muted}),q.muted?'danger qMuteOn':'');
  muteBtn.title=q.muted?'点击解除全局静音':'一键全局静音';
  const topMenu=moreMenu([
   {label:'全部重连',icon:'↻',action:()=>act('reconnect')},
   {label:'查看日志',icon:'▤',action:()=>{tab=2;draw();out.querySelector('.qSecurityCard')?.scrollIntoView({block:'nearest'})}},
   {separator:true},
   {label:'协议端目录',icon:'▱',action:()=>selectRuntime()}
  ],{title:'QQ 网关 · 更多操作'});
  const runtimeHint=box('qRuntimeNote',el('b',q.runtimePath?'协议端':'提示'),el('span',q.runtimePath?q.runtimePath:'选择本机协议端根目录后，可独立启动并打开每位助手的登录界面。'),el('small',q.runtimePath?'首次进入 WebUI 请设置密码并扫码':'🔒 仅允许主人 QQ 私聊'));
  out.replaceChildren(box('hero qHero',landscape('extensions'),
   row(box('qLogo',icon('messages-square')),box('',row(el('h1','QQ Connector'),badge('v2.0'),badge('OneBot v11 · WS')),info('管理助手账号、群聊和发言权限'))),
   box('qTools',
    box('qToolsRow',ownerBtn,enabledPill,q.muted?muteBtn:null),
    box('qToolsRow qToolsSub',box('qLockMini','🔒 仅允许主人 QQ 私聊 · 不自动同意加好友/进群'),!q.muted?muteBtn:null,topMenu))),
   box('heading qMatrixHead',
    row(title('助手 QQ 账号矩阵'),badge('已登录 '+onlineCount+'/'+q.accounts.length,onlineCount>0?'qOk':'')),
    row(...[
     locked(btn(batchBusy?'启动中…':'全部启动',()=>batchSilentStart(q.accounts.map(a=>a.id)),'primary'),batchBusy?'批量操作进行中':(!q.accounts.length?'暂无已配置账号':'')),
     locked(btn('选择启动',openQqSelectStart),batchBusy?'批量操作进行中':(!q.accounts.length?'暂无已配置账号':'')),
     btn('＋ 添加助手 QQ',()=>setup()),
     matrixMenu
    ].filter(Boolean))),
   runtimeHint,
   box('qMatrix',...q.accounts.map(accountCard)),
   box('qColumns',card(box('heading',row(title('群聊名单'),badge(q.groups.length+' 个群组')),row(btn('＋ 添加群',addGroup),btn('↻ 刷新',()=>act('refresh')))),search,groups),box('stack',settings(g),rules)))
 }
 draw();
 const poll=setInterval(async()=>{
  if(!out.isConnected||$('dialog')||document.querySelector('.moreMenu')||out.querySelector('input:focus,select:focus'))return;
  const n=version;
  try{const data=await plugins('state');if(n===version&&JSON.stringify(q)!==JSON.stringify(data)&&!$('dialog')&&!document.querySelector('.moreMenu')&&!out.querySelector('input:focus,select:focus')){q=data;draw()}}catch{}
 },3500);
 dispose=()=>clearInterval(poll)
}
async function extensions(out){
 const token=generation;
 if(key==='models'){
 out.append(box('hero',el('h1','适配器与模型')),box('grid',...visibleAdapters().map(a=>card(title(a.label),info(a.protocol+' · '+(a.available?'已就绪':'待接入')),...state.profiles.filter(p=>binding(p)?.adapterId===a.id).map(p=>link(name(p.id)+' · '+modelText(p),'soul',p.id))))),link('＋ 注册适配器','extensions','import'));return}
 if(['qq','qq-config'].includes(key))return qqDetail(out);
 if(key==='rpg'){const rooms=await request('lounge','list').catch(()=>[]);renderRpgWorkbench(out,{state,rooms,el,box,row,card,title,info,btn,field,select,badge,heading,labeled,line,tabs,toggle,modal,ask,moreMenu,notice,name,face,go,request});return}
 const all=await ext('list'),m=all.find(x=>x.id===key);
 if(token!==generation)return;
 if(m){
 const connect=async()=>{
  if(m.running)await ext('disable',m);
  else{
   if(!confirm('允许连接 '+m.endpoint+' 并向其发送主动提交的工具参数？'))return;
   await ext('enable',m);
  }
  if(route==='extensions'&&key===m.id)await go();
 };
 const data=field('工具参数','{"text":"Hello"}','textarea'),tool=select(m.capabilities.map(x=>[x,x])),result=info('');
 out.classList.add('extensionDetail');
 const connectActions=row(btn(m.running?'停用':'授权连接',connect,m.running?'':'primary'));
 out.append(hero(m.name,m.version+' · '+m.type+' · '+(m.running?'已连接':'未连接'),link('扩展列表','extensions')),
  card(heading('连接与权限',connectActions),box('pluginFact',el('small','服务地址'),el('span',m.endpoint)),
   box('pluginFact',el('small','声明权限'),el('span',m.permissions.join('、')||'无')),
   box('pluginFact',el('small','工具'),el('span',m.capabilities.join('、')||'无')),
   el('details',el('summary','核对声明指纹'),el('small','SHA256　'+m.digest)),
   m.running?null:result));
 if(m.running){
  const tools=el('details',el('summary','调用工具'),labeled('工具',tool),labeled('工具参数 · JSON',data),
   btn('调用工具',async()=>{
    const answer=await ext('call',m,{tool:tool.value,input:JSON.parse(data.value)});
    const latest=(await ext('list')).find(x=>x.id===m.id);
    result.textContent=JSON.stringify(answer)+'　事件　'+(latest?.event?.ref||'无')
   }),result);
  out.append(tools);
 }
 const uninstall=btn('卸载',async()=>{if(confirm('卸载 '+m.name+'？')){await ext('uninstall',m);await go('extensions','')}},'danger');
 out.append(box('pluginPaneFoot',link('返回扩展列表','extensions'),uninstall));
 return}
 const input=el('input');input.type='file';input.accept='.qiyuext,.json';
 input.hidden=true;
 input.onchange=async()=>{try{
 const file=input.files[0];if(!file||file.size>16384)throw Error('请选择有效声明');
 const manifest=JSON.parse(await file.text());
 if(!confirm(JSON.stringify(manifest,null,2)+'\n确认登记？连接须另行授权。'))return;
 await ext('install',null,{manifest});await go('extensions',manifest.id)
 }catch(e){notice(e.message)}finally{input.value=''}};

 const catalog=await plugins('list');
 const qq=catalog.includes('qq')?await plugins('state').catch(()=>null):null;
 if(token!==generation)return;
 showCatalog(out,{catalog,all,qq,input,importing:key==='import',state,plugins,ext,openQq,
  el,box,btn,link,go,card,hero,heading,info,badge,row,modal,ask,locked,tabs,name,face,chip:hive.chip});
}
async function lounge(out){
 const loungeGeneration=generation;
 const [rooms,qqState]=await Promise.all([request('lounge','list'),plugins('state').catch(()=>null)]);
 if(generation!==loungeGeneration)return;
 const qqByProfile=new Map((qqState?.accounts||[]).map(a=>[a.id,a]));
 function qqLinkMeta(profileId){
  const acc=qqByProfile.get(profileId);
  const p=state.profiles.find(x=>x.id===profileId);
  const adapter=binding(p)?.adapterId;
  const persistent=['builtin.codex-desktop','builtin.codex','builtin.dsh','local.agy'].includes(adapter);
  if(acc?.online&&qqState?.enabled&&qqState?.owner)return {headTag:'QQ 私聊已互通',live:true};
  if(acc)return {headTag:'QQ 私聊待连接',live:false};
  return {headTag:persistent?'持久长对话':'本地私聊',live:false};
 }
 function tool(symbol,label,action,cls=''){
  const button=btn(icon(symbol),action,'loungeTool '+cls);
  button.title=label;
  button.setAttribute('aria-label',label);
  return button;
 }
 function copyButton(text,label='复制消息'){
  const button=tool('copy',label,async()=>{
   try{await navigator.clipboard.writeText(text)}
   catch{return notice('无法写入剪贴板，请选中内容后按 Ctrl+C 复制。')}
   button.replaceChildren(icon('check'));
   button.title='已复制';
   setTimeout(()=>{button.replaceChildren(icon('copy'));button.title=label},1400);
  },'copyMessage');
  return button;
 }
 const search=field('搜索会话'),side=box('roomSide');
 search.title='搜索会话、成员或消息';
 search.maxLength=300;
 search.setAttribute('aria-label','搜索会话、成员或消息');
 const shell=box('lounge',side,box('chatBody',info('正在打开会话…')),box('context'));
 shell.addEventListener('keydown',event=>{
  if(event.ctrlKey&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==='f'&&active?.find){
   event.preventDefault();
   active.find();
  }
 });
 // Remember layout only. These controls never change the room, recipient or chat mode.
 let reading=localStorage.getItem('qiyu.loungeReading')==='1';
 const panels={chat:true,reading:false};
 function syncLayout(){
  shell.classList.toggle('reading',reading);
  shell.classList.toggle('hideContext',!!active?.id&&!panels[reading?'reading':'chat']);
  active?.syncContext?.();
 }
 out.append(shell);
 const mirror=box('qMirror');
 async function showMirror(){
  const rows=await plugins('mirror');
  mirror.replaceChildren();
  if(rows.length)mirror.append(title('QQ 实时镜像'),...rows.slice(-10).reverse().map(r=>info(r.name+' · '+r.u+'　'+r.body)))
 }
 const mirrorTimer=setInterval(()=>showMirror().catch(()=>{}),3500);
 void showMirror().catch(()=>{});
 const panes=new Map(),items=new Map();
 let active,selection=0;
 const call=(op,v)=>request('lounge',op,v);
 const stopWorkUpdates=workFeed.watch((items,failed)=>active?.refreshWork?.(items,failed));
 // A reply may finish after navigation recreated only the room list. The
 // original pane is gone, so update just this room's local preview.
 updateInactiveRoom=(id,event)=>{
  const room=rooms.find(r=>r.id===id);
  if(!room)return;
  const message=event?.message;
  if(message&&(!room.latest||message.created>=room.latest)){
   room.latest=message.created;
   room.preview=message.body||event.files?.map(f=>f.name).join('、');
  }
  updateRoomRow(room);
 };
 dispose=()=>{
  updateInactiveRoom=null;
  stopWorkUpdates();
  clearInterval(mirrorTimer);
  for(const pane of panes.values())pane.release?.();
  panes.clear();
 };
 async function switchRoom(room,{forceRebuild=false}={}){
  const token=++selection;
  const id=room?.id;
  if(!forceRebuild&&active&&active.id===id)return;
  if(forceRebuild&&panes.has(id)){panes.get(id)?.release?.();panes.delete(id)}
  let pane=panes.get(id);
  if(!pane){
   const read=operation=>request('lounge',operation,{id});
   let data;
   try{
    data=room?await Promise.all([read('history'),read('files'),request('work','list',{overview:true,roomId:id}).catch(()=>[])]):[[],[],[]];
   }catch(error){
    if(token!==selection||generation!==loungeGeneration)return;
    if(!active)shell.children[1].replaceChildren(info('会话读取失败，请重新选择。'));
    throw error;
   }
   if(token!==selection||generation!==loungeGeneration)return;
   pane={id,body:box('chatBody'),right:box('context')};
   buildPane(room,pane,...data);
  }
  active?.savePosition?.();
  items.get(active?.id)?.querySelector('.roomItem')?.removeAttribute('aria-current');
  items.get(active?.id)?.classList.remove('active');
  items.get(id)?.classList.add('active');
  items.get(id)?.querySelector('.roomItem')?.setAttribute('aria-current','true');
  shell.children[1].replaceWith(pane.body);
  shell.children[2].replaceWith(pane.right);
  active=pane;key=id||'';
  syncLayout();
  if(workFeed.ready||workFeed.error)pane.refreshWork?.(workFeed.rows,workFeed.error);
  hive.syncRoom(pane.right);
  panes.delete(id);panes.set(id,pane);
  if(out.isConnected)pane.restorePosition?.();
  else out.afterMount=()=>pane.restorePosition?.();
  syncConnections(shell);
  // Keep in-flight conversations alive even when the user visits many rooms.
  for(const [old,view] of panes){
   if(panes.size<=6)break;
   if(view===active||loungeRuns.has(old))continue;
   view.release?.();panes.delete(old);
  }
 }
 function removeRoom(r){
  if(!r)return;
  if(loungeRuns.has(r.id))return notice('请先停止该会话正在进行的回复后再删除');
  const isPrivate=r.members.length===1;
  const desc='将删除「'+r.title+'」的本地聊天记录、附件与房间映射。\n不会删除助手档案、Soul 与正式记忆。'+(isPrivate?'\n（与 QQ 主人私聊共用的持久对话线程也会保留。）':'');
  ask('删除会话？',desc,async()=>{
   await call('delete',{id:r.id,confirm:true});
   if(generation!==loungeGeneration)return;
   const idx=rooms.findIndex(x=>x.id===r.id);
   if(idx>=0)rooms.splice(idx,1);
   panes.get(r.id)?.release?.();panes.delete(r.id);
   drafts.delete(r.id);fileDrafts.delete(r.id);roomQueues.delete(r.id);
   const wasActive=active?.id===r.id;
   if(wasActive){active=null;key=''}
   await drawRooms();
   if(wasActive){
    const next=rooms[idx]||rooms[idx-1]||rooms[0];
    await switchRoom(next);
   }
   notice('已删除会话「'+r.title+'」',true);
  },'确认删除');
 }
 function create(invite=false){
  const room=rooms.find(r=>r.id===active?.id);
  const checks=state.profiles.map(p=>[p,Object.assign(el('input'),{type:'checkbox',checked:invite&&room?.members.includes(p.id)&&p.active,disabled:!p.active})]);
  const text=field('会话名称',invite?room.title+' · 新群':'');
  const d=modal(invite?'邀请成员 · 新建独立会话':'新建会话',text,info(invite?'原私聊与旧消息保持独立。':'选择一位助手私聊，或选择多位建立本地群聊。'),
  ...checks.map(([p,n])=>line(name(p.id),info(p.status),n)),link('管理助手','soul'),btn('创建会话',async()=>{
   const members=checks.filter(x=>x[1].checked).map(x=>x[0].id);
   const native=checks.filter(([p,n])=>n.checked&&binding(p)?.adapterId==='builtin.codex-desktop').map(([p])=>p);
   const desktop=native[0],revisions=Object.fromEntries(native.map(p=>[p.id,p.revision]));
   if(desktop&&!confirm('使用本机 Codex 账号新建独立会话？本次消息和群聊上下文将保存在客户端，旧私聊不会转入。'))return;
   const title=text.value||members.map(name).join('、');
   const id=await call('create',{members,revisions,confirm:!!desktop,revision:desktop?.revision,title});
   d.close();
   if(generation!==loungeGeneration)return;
   const added={id,title,members,created:Date.now(),desktop:!!desktop&&members.length===1,bindingMismatch:false};
   rooms.unshift(added);search.value='';await drawRooms();await switchRoom(added)
  },'primary'))
 }
 const list=box('roomList');
 side.append(box('searchBar',box('roomQuery',icon('search'),search),tool('plus','新建会话',()=>create(),'newRoom')),list,mirror);
 function updateRoomRow(r){
  const item=items.get(r.id);
  if(!item)return;
  const time=item.querySelector('.clip small');
  const latest=r.latest||r.created;
  time.textContent=roomTime(latest);
  time.title=messageTime(latest).label;
  const preview=item.querySelector('.roomPreview');
  preview.replaceChildren();
  if(r.bindingMismatch)preview.append(el('strong','需同步 '));
  if(loungeRuns.has(r.id))preview.append(el('strong','回复中… '));
  else if(drafts.get(r.id)?.trim()||fileDrafts.get(r.id)?.length)preview.append(el('strong','[草稿] '));
  preview.append(r.preview||'还没有消息');
 }
 async function drawRooms(){
 const q=search.value.trim().toLowerCase(),matched=q?await call('search',{text:q}):[];
 if(q!==search.value.trim().toLowerCase())return;
 items.clear();list.replaceChildren();
 for(const [symbol,label,many] of [['user-round','私聊',false],['users-round','群聊',true]]){
  const group=rooms.filter(r=>(r.members.length>1)===many&&(matched.includes(r.id)||[r.title,...r.members.map(name)].join(' ').toLowerCase().includes(q)));
  list.append(box('roomListHeading',icon(symbol),title(label),badge(String(group.length))));
  for(const r of group){
   const itemWrap=box('roomRow '+(r.id===active?.id?'active':''));
   items.set(r.id,itemWrap);
   const openBtn=btn('',()=>{switchRoom(r).catch(e=>notice(e.message))},'roomItem');
   if(r.id===active?.id)openBtn.setAttribute('aria-current','true');
   const avatar=many?box('face groupFace',icon('users-round')):face(r.members[0]);
   const details=many?'群聊 · '+r.members.length+' 位成员':qqLinkMeta(r.members[0]).headTag;
   openBtn.title=r.title+' · '+details;
   const preview=el('p');preview.className='roomPreview';
   openBtn.append(avatar,box('clip',row(el('b',r.title),el('small')),preview));
   const delBtn=tool('x','删除会话 '+r.title,()=>removeRoom(r),'roomDel');
   itemWrap.append(openBtn,delBtn);
   updateRoomRow(r);
   list.append(itemWrap);
  }
  if(!group.length)list.append(info(q?'无匹配会话':'暂无'+label))
 }
 }
 search.oninput=()=>drawRooms().catch(e=>notice(e.message));await drawRooms();
 await switchRoom(rooms.find(r=>r.id===key)||rooms[0]);

 function buildPane(room,pane,history,files,tasks){
 const {body,right}=pane;
 const call=(op,v)=>request('lounge',op,{id:room?.id,...v});
 const isPrivate=!!room&&room.members.length===1;
 let rpgData=room?loadRpgState():null;
 const isRpgRoom=!!room&&rpgData?.session?.boundRoomId===room.id;
 const rpgCamp=isRpgRoom?(rpgData.campaigns.find(c=>c.id===rpgData.session.campaignId)||rpgData.campaigns[0]):null;
 const persistRpg=d=>{rpgData=saveRpgState(d);if(typeof request==='function')void request('rpg','saveState',{state:rpgData}).catch(()=>{});return rpgData};
 const rpgAdapter=isRpgRoom?createRpgAdapter(()=>rpgData,persistRpg,{request}):null;
 const rpgSyncedDiceKeys=new Set();
 async function syncRpgMessageDice(bodyText,authorId,dedupeKey){
  if(!isRpgRoom||!rpgAdapter||!bodyText)return;
  const keyStr=String(dedupeKey||'');
  if(keyStr&&rpgSyncedDiceKeys.has(keyStr))return;
  const resolved=resolveLoungeCard(bodyText,authorId,rpgData.cards,state,name);
  const diceSegs=parseRpgText(resolved.body).filter(s=>s.type==='dice');
  if(!diceSegs.length)return;
  if(keyStr)rpgSyncedDiceKeys.add(keyStr);
  const actorName=resolved.card?.name||resolved.speakerName||'系统';
  const ruleset=resolved.card?.ruleset||rpgCamp?.ruleset;
  for(const seg of diceSegs){
   const res=await rpgAdapter.rollAsync(seg.expr,actorName,{ruleset});
   if(res.ok){
    const tag=res.source==='rpgmap'?'[RPGmap 桌面同步] ':(res.fallback?'[本地回退] ':'[本地掷骰] ');
    notice(`🎲 ${tag}${actorName}：${res.summary}`);
   }
  }
  drawRpgContext();
 }
 const rpgCtxBox=isRpgRoom?card():null;
 let rpgBadgeEl=null;
 let rpgSpeakerSel=null;
 function drawRpgContext(){
  if(!isRpgRoom||!rpgCtxBox)return;
  const camp=rpgData.campaigns.find(c=>c.id===rpgData.session.campaignId)||rpgData.campaigns[0];
  const initList=(rpgData.session.initiative||[]).map(x=>({...x,card:rpgData.cards.find(c=>c.id===x.cardId)})).filter(x=>x.card);
  if(rpgData.session.activeTurnIndex>=initList.length)rpgData.session.activeTurnIndex=0;
  const speakerCards=rpgData.cards.filter(c=>c.inSession);
  const activeCard=speakerCards.find(c=>c.id===rpgData.session.activeSpeakerCardId)||speakerCards[0]||rpgData.cards[0];
  const mcpSt=rpgAdapter?.getStatus();
  if(rpgBadgeEl)rpgBadgeEl.replaceChildren(box('activity-dot'),`⚔ 跑团中 · ${camp?.title||'战局'} · 第${rpgData.session.round}轮${mcpSt?.connected?' · RPGmap 已连线':''}`);
  const initEl=box('rpgCtxInit',...initList.map((item,i)=>box('rpgCtxInitRow '+(i===rpgData.session.activeTurnIndex?'isCurrent':''),el('span',(i===rpgData.session.activeTurnIndex?'→ ':'')+(i+1)+'. '+item.card.name+' ('+(CAMPS[item.card.camp]?.short||'PC')+')'),el('b','先攻 '+item.score))));
  const cardBox=activeCard?box('rpgCtxCard',row(box('rpgAvatar rpgCtxAvatar camp-'+activeCard.camp,activeCard.avatarDataUrl?Object.assign(el('img'),{src:activeCard.avatarDataUrl,alt:activeCard.name}):el('span',(activeCard.name||'?')[0])),box('clip',el('b',activeCard.name),el('small',activeCard.title||getRulesetSchema(activeCard.ruleset).shortName))),...getCardResources(activeCard).slice(0,2).map(r=>{const pct=Math.max(0,Math.min(100,Math.round((r.current/Math.max(1,r.max))*100)));const fill=box('rpgBarFill tone-'+r.color);fill.style.width=pct+'%';return box('rpgBarRow',el('span',r.label),box('rpgBarTrack',fill),el('b',r.current+'/'+r.max))}),box('rpgCtxSwitch',...speakerCards.slice(0,5).map(c=>btn(c.name+(c.id===activeCard.id?' ★':''),()=>{rpgData.session.activeSpeakerCardId=c.id;saveRpgState(rpgData);if(rpgSpeakerSel)rpgSpeakerSel.value=c.id;drawRpgContext()},c.id===activeCard.id?'active':'')))):info('暂无入团角色卡');
  const mcpRow=mcpSt?row(badge(mcpSt.connected?`⛓ RPGmap 已连线 (${mcpSt.worldId||'world'})`:'⛓ RPGmap 未连接',mcpSt.connected?'rpgModeLive':''),toggle('同步桌面掷骰',mcpSt.syncDiceToRpgmap,v=>{rpgAdapter.setSyncDice(v);drawRpgContext()})):null;
  rpgCtxBox.className='rpgCtxPanel';
  rpgCtxBox.replaceChildren(title('当前战局状态'),mcpRow,el('small','先攻顺序'),initList.length?initEl:info('暂无先攻成员'),el('small','当前角色卡'),cardBox,el('small','GM 快捷操作'),row(btn('下一回合 →',()=>{if(!initList.length)return notice('暂无先攻成员');rpgData.session.activeTurnIndex=(rpgData.session.activeTurnIndex+1)%initList.length;if(rpgData.session.activeTurnIndex===0)rpgData.session.round+=1;saveRpgState(rpgData);drawRpgContext()},'primary'),btn('结团归档 Log',()=>openArchiveSessionModal({state,el,box,row,card,title,info,btn,field,select,badge,heading,labeled,line,tabs,toggle,modal,ask,moreMenu,notice,name,face,go,request},rpgData,d=>{rpgData=saveRpgState(d);drawRpgContext()}))),el('small','房规：'+getRulesetSchema(camp?.ruleset).name));
 }
 const soloId=isPrivate?room.members[0]:null;
 async function editMemory(target){
  const data=await call('memoryPreview',{target});
  if(right.isConnected)profileDialog(target,data,room.title+' · 休息大厅',v=>call('memoryGrant',{target,...v}),isPrivate)
 }
 const participants=room?state.profiles.filter(p=>room.members.includes(p.id)):state.profiles;
 const soloProfile=isPrivate?participants[0]:null;
 let work=room?tasks.filter(t=>t.roomId===room.id):[];
 const workDirs=new Map(work.map(t=>[t.id,t.dir]));
 const byMessage=Map.groupBy(files,f=>f.seq);
 function fileCard(f,inline=false){
  const act=operation=>call(operation,{fileId:f.id});
  const open=()=>act('openFile');
  const locate=btn('定位',()=>act('locateFile'));
  const card=box('fileCard',fileIcon(f),fileLabel(f),btn('打开',open),locate);
  if(inline&&f.mime.startsWith('image/')){
   const img=Object.assign(el('img'),{alt:f.name});
   const view=btn(img,open,'filePhoto');
   view.title='用系统应用打开 '+f.name;
   act('thumbnail').then(src=>{img.src=src;card.replaceChildren(view)}).catch(()=>{});
  }
  return card;
 }
 const related=card();
 function drawFiles(){
  const dirs=[...new Set(work.map(t=>workDirs.get(t.id)).filter(Boolean))];
  related.hidden=!files.length&&!dirs.length;
  related.replaceChildren(title(files.length?'相关文件 · '+files.length:'工作目录'),...files.map(f=>fileCard(f)),
   ...dirs.map(dir=>el('small',dir)));
 }
 drawFiles();
 const workCard=card(),workList=box('relatedWork');
 workCard.className='roomTasks';
 workCard.append(heading('关联任务',btn('任务中心',()=>openTask(''),'quiet')),workList);
 let lastWork='',dirVersion=0;
 pane.refreshWork=(rows,failed)=>{
  const next=room?rows.filter(t=>t.roomId===room.id):[];
  const signature=JSON.stringify([failed,next]);
  if(signature===lastWork)return;
  lastWork=signature;
  const changed=next.map(t=>t.id).join()!==work.map(t=>t.id).join();
  work=next;
  const first=hiveTasks(work)[0];
  const ordered=first?[first,...work.filter(t=>t.id!==first.id)]:work;
  const top=right.scrollTop;
  const focused=workList.querySelector('button:focus')?.dataset;
  const cards=ordered.slice(0,4).map(t=>{
   const panel=hive.summary(t,!!first&&t.id===first.id&&t.status!=='completed');
   for(const button of panel.querySelectorAll('button'))button.dataset.work=t.id;
   return panel;
  });
  workList.replaceChildren(...cards);
  workCard.hidden=!ordered.length&&!failed;
  if(failed)workList.prepend(info('任务进度暂未同步。'));
  if(focused)[...workList.querySelectorAll('button')].find(b=>b.dataset.work===focused.work&&b.dataset.seat===focused.seat)?.focus({preventScroll:true});
  if(ordered.length&&right.firstElementChild!==workCard&&!isRpgRoom)right.prepend(workCard);
  right.scrollTop=top;
  if(changed){
   const check=++dirVersion;
   drawFiles();
   if(room&&work.some(t=>!workDirs.has(t.id)))void request('work','list',{overview:true,roomId:room.id}).then(scoped=>{
    if(check!==dirVersion||generation!==loungeGeneration)return;
    for(const t of scoped)if(t.roomId===room.id&&t.dir)workDirs.set(t.id,t.dir);
    drawFiles();
   }).catch(()=>{});
  }
 };
 function participant(p){
  const id=p.id,adapter=binding(p)?.adapterId;
  const profile=link(name(id),'soul',id);
  profile.title='查看助手档案 · '+name(id);
  const status=connectionLabel(el('small'),p,'online');
  const native=['builtin.codex-desktop','builtin.codex','builtin.dsh','local.agy'].includes(adapter);
  const memory=room&&(native||adapter==='local.api')?btn('Soul 与记忆',()=>editMemory(id),'memberMemory'):null;
  const menu=room&&!isPrivate&&native?moreMenu([
   {label:'查看助手档案',icon:icon('user-round'),action:()=>go('soul',id)},
   {separator:true},
   {label:'重置线程',icon:'↺',danger:true,desc:'仅重置 '+name(id)+' 的群聊线程',action:()=>ask('重置原生持久线程？','将退休 '+name(id)+' 在当前群聊的持久线程编号，本地聊天记录保留。',async()=>{
    await call('resetThread',{target:id});
    notice('已重置 '+name(id)+' 的群聊持久线程',true);
   },'确认重置')}
  ],{title:name(id)+' 的群聊操作'}):null;
  return box('memberRow',face(id),box('memberText',profile,status),memory,menu);
 }
 const contextNote=!room?'创建会话后在这里查看成员和任务。'
  :room.desktop?'原生账号 · 随本次输入发送 Soul 与私聊可用记忆。请勿同时在两端发送。'
  :participants.some(p=>binding(p)?.adapterId==='local.api')?'模型 API 将收到 Soul、本会话可用记忆、近期消息及附件信息。'
  :isPrivate?'本地私聊默认加载有效补充记忆，可在成员设置中调整。':'本地群聊的补充记忆需按房间单独授权。';
 const contextCard=card(title('会话上下文'),info(contextNote));
 const members=card(title((room?'参与成员':'助手档案')+'（'+participants.length+'）'),
  ...participants.map(participant),btn(room?'＋ 邀请成员':'＋ 新建会话',()=>create(!!room),'wide'));
 right.append(contextCard,members,workCard,related);
 pane.refreshWork(work,false);
 if(!room){body.append(empty('开始一段本地对话','选择已启用的助手，创建私聊或本地群聊。',btn('＋ 新建会话',()=>create(),'primary'),link('私人藏书室','soul')));return}
 const summary=card();
 function updateSummary(){
  const latest=history.at(-1);
  summary.hidden=!latest;
  summary.replaceChildren(title('最近消息'),info((latest?.body||byMessage.get(latest?.seq)?.map(f=>f.name).join('、')||'').slice(0,150)));
 }
 updateSummary();right.append(summary);
 if(isRpgRoom&&rpgCtxBox){drawRpgContext();right.prepend(rpgCtxBox)}
 function bubble(r,previous){
 const me=r.author==='user',linked=byMessage.get(r.seq)||[];
 const convert=()=>{workGoal=r.body||linked.map(f=>f.name).join('、');taskRoom=room.id;return go('tasks','')};
 if(isRpgRoom){
  const resolved=resolveLoungeCard(r.body,r.author,rpgData.cards,state,name);
  const c=resolved.card;
  const campKey=c?.camp||'pc';
  const avatarEl=c?box('rpgAvatar rpgBubbleAvatar camp-'+campKey,c.avatarDataUrl?Object.assign(el('img'),{src:c.avatarDataUrl,alt:c.name}):el('span',(c.name||'?')[0])):face(r.author);
  const campBadge=c?badge(c.delegatedTo?`${CAMPS[campKey]?.badge||'NPC'} · ${name(c.delegatedTo)}代演`:(CAMPS[campKey]?.badge||'玩家'),'rpgCampBadge camp-'+campKey):null;
  const rich=renderRpgRichBody(resolved.body,{pureStoryMode:!!rpgData.session.pureStoryMode,el,box});
  const displayName=c?(c.title?`${c.name}（${CAMPS[campKey]?.short} · ${c.title}）`:c.name):resolved.speakerName;
  const item=box('bubble rpgBubble camp-'+campKey+(me?' mine':'')+(rich.classList.contains('isOocOnlyHidden')&&!linked.length?' isOocHidden':''),avatarEl,box('bubbleText',row(el('b',displayName),campBadge,el('small',stamp(r.created)),btn('转为任务',convert,'quiet')),box('message',rich,...linked.map(f=>fileCard(f,true)))));
  return item;
 }
 const {time,label}=messageTime(r.created);
 const grouped=sameChatTurn(previous,r);
 const clock=el('small',time);
 clock.title=label;
 const who=me?'我':name(r.author);
 const byline=me||grouped?null:box('chatAuthor',el('b',who),clock);
 const taskButton=tool('list-checks','转为任务',convert,'toTask');
 taskButton.append(el('span','转为任务'));
 const tools=box('messageTools',r.body?copyButton(r.body):null,taskButton);
 const text=me?r.body:responseBody(r.body||'',{el,box,copyButton});
 const content=box('message',text,...linked.map(f=>fileCard(f,true)));
 const item=box('bubble chatLine'+(me?' mine':'')+(grouped?' grouped':''),
  me||grouped?null:face(r.author),box('bubbleText',byline,content),box('lineAside',me||grouped?clock:null,tools));
 item.setAttribute('role','group');
 item.setAttribute('aria-label',who+' · '+label);
 return item;
 }
 const timeline=createLoungeTimeline({history,byMessage,bubble,loadOlder:before=>call('history',{before}),el,box,btn,tool,field,empty});
 const {searchBtn,findBar,stage,draw}=timeline;
 pane.find=timeline.search;
 const inviteBtn=tool('user-plus','邀请成员新建独立群聊',()=>create(true),'headAction');
 inviteBtn.setAttribute('aria-label','邀请成员');
 const canCompact=isPrivate&&soloProfile?.canCompact;
 const canResetThread=isPrivate&&soloProfile&&['builtin.codex-desktop','builtin.codex','builtin.dsh','local.agy'].includes(binding(soloProfile)?.adapterId);
 const soloQuotaBar=soloProfile?.active&&quotaSupported(soloProfile)?quotaStatusBar(soloId,true):null;
 const headMenu=moreMenu([
  soloQuotaBar?{label:'刷新额度',icon:'↻',desc:'查看当前助手的可用额度',action:()=>soloQuotaBar.querySelector('.quotaRefresh').click()}:null,
  canCompact?{label:'压缩上下文',icon:'⊟',desc:'同号压缩原生持久上下文，可能消耗额度',action:()=>ask('压缩原生上下文？','仅压缩 '+name(soloProfile.id)+' 在当前私聊的原生持久上下文，可能消耗模型额度。\n本地聊天记录与记忆全部保留。',async()=>{
   const live=state.profiles.find(x=>x.id===soloProfile.id)||soloProfile;
   const result=await call('compact',{target:soloProfile.id,revision:live.revision,confirm:true,requestId:crypto.randomUUID()});
   notice(result.compacted?'原生会话已同号压缩':'未执行压缩',true);
  },'确认压缩')}:null,
  canResetThread?{label:'重置线程',icon:'↺',desc:'清空底层持久线程，保留本地聊天记录',action:()=>ask('重置原生持久线程？','将退休 '+name(soloProfile.id)+' 当前私聊的持久线程编号（与 QQ 主人私聊共用线程会一并重置），本地聊天记录保留。',async()=>{
   await call('resetThread',{target:soloProfile.id});
   notice('已重置 '+name(soloProfile.id)+' 的持久线程，下条消息将开启干净新线程',true);
  },'确认重置')}:null,
  {label:'查看任务中心',icon:'▣',action:()=>openTask('')},
  {separator:true},
  {label:'删除会话',icon:'✕',danger:true,desc:'不删除助手档案与正式记忆',action:()=>removeRoom(room)}
 ],{title:'会话更多操作'});
 const rpgPureToggle=isRpgRoom?toggle('纯剧情模式',!!rpgData.session.pureStoryMode,v=>{rpgData.session.pureStoryMode=v;saveRpgState(rpgData);draw()}):null;
 if(rpgPureToggle)rpgPureToggle.classList.add('rpgHeadToggle');
 if(isRpgRoom){rpgBadgeEl=box('activity-badge is-rpg is-active',box('activity-dot'),`⚔ 跑团中 · ${rpgCamp?.title||'战局'} · 第${rpgData.session.round}轮`)}
 function changeLayout(change){
  const anchor=timeline.position();
  change();
  syncLayout();
  grow();
  timeline.restore(anchor);
 }
 const readSwitch=tool('book-open','专注阅读',()=>changeLayout(()=>{
  reading=!reading;
  localStorage.setItem('qiyu.loungeReading',reading?'1':'0');
 }),'headAction readSwitch');
 const readLabel=el('span');
 readSwitch.append(readLabel);
 const sideSwitch=tool('panel-right','会话侧栏',()=>changeLayout(()=>{
  const view=reading?'reading':'chat';
  panels[view]=!panels[view];
 }),'headAction contextSwitch');
 pane.syncContext=()=>{
  const closed=shell.classList.contains('hideContext');
  sideSwitch.setAttribute('aria-expanded',String(!closed));
  sideSwitch.title=closed?'展开成员、任务与相关资料':'收起成员、任务与相关资料';
  sideSwitch.setAttribute('aria-label',sideSwitch.title);
  readSwitch.setAttribute('aria-pressed',String(reading));
  readSwitch.setAttribute('aria-label',reading?'退出专注阅读':'专注阅读');
  readSwitch.title=reading?'退出专注阅读，恢复聊天布局':'专注阅读，展开长回复';
  readLabel.textContent=reading?'退出专注':'专注';
 };
 const headActions=[readSwitch,searchBtn,inviteBtn,sideSwitch,headMenu];
 const headLead=isPrivate?face(soloId):box('face groupFace',icon('users-round'));
 const meta=isPrivate?qqLinkMeta(soloId):null;
 const headingText=title(room.title);
 headingText.title=room.title;
 const details=isPrivate?[room.title===name(soloId)?'':name(soloId),soloProfile?modelText(soloProfile):''].filter(Boolean).join(' · ')
  :room.members.length+' 位成员 · '+room.members.map(name).join('、');
 const subline=info(details);
 subline.title=details;
 const headInfo=box('clip',box('headTitleRow',headingText,meta?badge(meta.headTag,'headKind '+(meta.live?'qqLive':'qqLink')):null),subline);
 const gameLine=isRpgRoom?box('gameLine',rpgBadgeEl,rpgPureToggle):null;
 const chatHead=box('chatHead',headLead,headInfo,box('headActions',...headActions),gameLine);
 let syncBanner=null;
 if(room.bindingMismatch){
  const syncText=isPrivate
   ?'检测到 '+name(soloId)+' 的账号绑定已更新，可直接发消息自动平滑续聊，或点击右侧同步当前绑定。'
   :'检测到部分成员的原生账号绑定已变化，请同步当前绑定后再继续群聊。';
  syncBanner=box('bindingBanner',
   info(syncText),
   row(
    btn('同步当前绑定并继续',async()=>{
     const updated=await call('syncBinding',{confirm:true});
     room.desktop=updated.desktop;room.bindingMismatch=updated.bindingMismatch;
     await drawRooms();
     await switchRoom(room,{forceRebuild:true});
     notice('已同步到当前有效绑定，可以继续对话');
    },'primary'),
    btn('删除会话',()=>removeRoom(room),'danger')
   ));
 }
 body.append(...[chatHead,soloQuotaBar,syncBanner,findBar,stage].filter(Boolean));
 const target=select([['','全体参与者'],...room.members.map(id=>[id,name(id)])]);
 const turns=select([['1','单次回应'],['8','自由接话 · 每人 ≤8 次']]);
 target.setAttribute('aria-label','选择接收消息的助手');
 turns.setAttribute('aria-label','选择接话次数');
 target.title='选择接收消息的助手';
 turns.title='自由接话时每位助手最多判断 8 次，可能消耗多次额度';
 if(room.desktop){
  right.prepend(card(title('Qiyu Connector'),info('专属会话 · '+room.id.slice(0,8)),btn('在桌面打开会话',()=>request('desktopChat','open',{id:room.id}))));
 }
 const draft=field('输入消息…',drafts.get(room.id),'textarea');
 draft.setAttribute('aria-label','输入消息');
 draft.title='Enter 发送 · Shift + Enter 换行';
 draft.oninput=()=>{
  const hadDraft=!!drafts.get(room.id)?.trim();
  if(draft.value)drafts.set(room.id,draft.value);
  else drafts.delete(room.id);
  if(hadDraft!==!!draft.value.trim())updateRoomRow(room);
 };
 const effectiveDesktop=isPrivate&&soloProfile&&binding(soloProfile)?.adapterId==='builtin.codex-desktop';
 const canSwitch=effectiveDesktop;
 const modeKey='qiyu.directMode.'+room.id;
 let directMode=canSwitch&&localStorage.getItem(modeKey)==='codex'?localStorage.getItem(modeKey):'chat';
 let requestId=crypto.randomUUID();
 draft.addEventListener('input',()=>requestId=crypto.randomUUID());
 const pending=[...(fileDrafts.get(room.id)||[])];
 if(pending.length)fileDrafts.set(room.id,pending);
 const picker=Object.assign(el('input'),{type:'file',multiple:true,hidden:true});
 const clip=tool('paperclip','添加附件',()=>picker.click(),'attachButton');
 clip.title='添加附件 · 多选、拖入或粘贴截图';
 const tray=box('fileTray');
 function previews(){
  updateRoomRow(room);
  tray.replaceChildren(...pending.map((f,i)=>{
   const remove=btn('×',()=>{
    if(current())return;
    pending.splice(i,1);
    if(!pending.length)fileDrafts.delete(room.id);
    requestId=crypto.randomUUID();previews();
   });
   remove.title='移除 '+f.name;
   const icon=fileIcon(f);
   if(/\.(png|jpe?g|webp|gif)$/i.test(f.name)){
    const img=el('img');
    img.onload=()=>icon.replaceChildren(img);
    readData(f).then(src=>img.src=src).catch(()=>{});
   }
   return box('fileChip',icon,fileLabel(f),remove);
  }));
 }
 function attach(list){
  if(current()||!list.length)return;
  const all=[...pending,...list];
  if(all.length>8||all.reduce((n,f)=>n+f.size,0)>32*1048576)return notice('每条消息最多 8 个附件，共 32 MB');
  pending.push(...list);
  fileDrafts.set(room.id,pending);
  requestId=crypto.randomUUID();previews();draft.focus();
 }
 previews();
 picker.onchange=()=>{attach([...picker.files]);picker.value=''};
 draft.onpaste=e=>{
  const images=[...e.clipboardData.files].filter(f=>f.type.startsWith('image/'));
  if(images.length){e.preventDefault();attach(images)}
 };
 let anchor=null,rightTop=0;
 pane.savePosition=()=>{
  anchor=timeline.position();
  rightTop=right.scrollTop;
 };
 pane.restorePosition=()=>{
  grow();timeline.restore(anchor);right.scrollTop=rightTop;
 };
 const progress=box('replyProgress');
 const queueBar=box('queueBar');
 const current=()=>loungeRuns.get(room.id);
 function clearStream(run,profileId){
  if(!run?.streams)return;
  const entry=run.streams.get(profileId);
  if(entry){entry.node.remove();run.streams.delete(profileId)}
 }
 function clearAllStreams(run){
  if(!run?.streams)return;
  for(const entry of run.streams.values())entry.node.remove();
  run.streams.clear();
 }
 function upsertStream(run,profileId,text){
  if(!run||!profileId||typeof text!=='string')return;
  let entry=run.streams.get(profileId);
  if(!entry){
   const textEl=box('message streamingText',text);
   const genTag=badge('生成中…','streamTag');
   const node=box('bubble chatLine streaming',face(profileId),box('bubbleText',box('chatAuthor',el('b',name(profileId)),genTag),textEl));
   node.dataset.stream=profileId;
   entry={node,textEl};
   run.streams.set(profileId,entry);
  }else{
   entry.textEl.textContent=text;
  }
  timeline.stream(entry.node);
 }
 function cancelQueued(qid){
  const q=roomQueues.get(room.id);
  if(!q)return;
  const idx=q.findIndex(x=>x.id===qid);
  if(idx>=0)q.splice(idx,1);
  if(!q.length)roomQueues.delete(room.id);
  drawQueue();
 }
 async function interruptWith(qid){
  const q=roomQueues.get(room.id);
  if(!q)return;
  const idx=q.findIndex(x=>x.id===qid);
  if(idx<0)return;
  const [picked]=q.splice(idx,1);
  const run=current();
  if(!run){
   if(!q.length)roomQueues.delete(room.id);
   drawQueue();
   await dispatch(picked);
   return;
  }
  q.unshift(picked);
  drawQueue();
  if(run.interrupting)return;
  run.interrupting=true;
  const stopped=await call('stop');
  if(!stopped&&!current()){
   const latest=roomQueues.get(room.id);
   const nowIdx=latest?.findIndex(x=>x.id===picked.id)??-1;
   if(nowIdx>=0){
    latest.splice(nowIdx,1);
    if(!latest.length)roomQueues.delete(room.id);
    drawQueue();
    await dispatch(picked);
   }
  }else if(stopped){
   notice('已软中断当前回复，准备发送插话…');
  }else{
   run.interrupting=false;
  }
 }
 function drawQueue(){
  const q=roomQueues.get(room.id)||[];
  if(!q.length){queueBar.replaceChildren();return}
  queueBar.replaceChildren(...[...q.slice(0,3).map((item,i)=>box('queueItem',
   badge('待发 '+(i+1),'queueIdx'),
   el('span',item.text.replace(/\s+/g,' ').slice(0,72)),
   btn('立即插话',()=>interruptWith(item.id),'queueAct primary'),
   btn('取消',()=>cancelQueued(item.id),'queueAct quiet')
  )),q.length>3?el('small','另有 '+(q.length-3)+' 条消息在排队'):null].filter(Boolean));
 }
 function showProgress(){
  const run=current();
  progress.replaceChildren(...[...(run?.waiting||[])].filter(id=>!run.streams.has(id)).map(id=>{
   const tool=run.toolProgress?.get(id);
   const status=tool?`工具 ${tool.step}/${tool.maxCalls} · ${String(tool.name).slice(0,36)} ${tool.ok?'已返回':'未成功'}`:'回复中…';
   return badge(name(id)+' · '+status,'replyChip');
  }));
  draft.readOnly=false;
  clip.disabled=!!run;
  sendLabel.textContent=run?'排队':'发送';
  send.title=run?'加入待发队列，可在队列中立即插话':'发送消息 · Enter';
  send.setAttribute('aria-label',run?'排队':'发送');
  stop.hidden=!run;
  updateRoomRow(room);
 }
 function skipped(list){
  if(list.length)notice('已跳过 '+list.map(x=>name(x.id)+'（'+x.reason+'）').join('、'));
 }
 function appendMessage(message){
  if(!timeline.push(message))return;
  updateSummary();
  room.latest=message.created;
  room.preview=message.body||byMessage.get(message.seq)?.map(f=>f.name).join('、');
  updateRoomRow(room);
 }
 function renderEvent(e){
  const run=current();
  if(e.kind==='delta'){
   if(run){
    const started=!run.streams.has(e.profile);
    upsertStream(run,e.profile,e.text);
    if(started)showProgress();
   }
   return;
  }
  if(e.kind==='done'){
   clearAllStreams(e.run||run);
   showProgress();drawQueue();
   return;
  }
  if(e.kind==='accepted'){
   if(!run?.fromQueue){
    pending.length=0;tray.replaceChildren();
    if(draft.value===run?.sentText){draft.value='';requestAnimationFrame(()=>{if(draft.isConnected)grow()})}
   }
   if(e.migrated){
    room.desktop=!!e.desktop;room.bindingMismatch=false;
    syncBanner?.remove();syncBanner=null;
    drawRooms().catch(()=>{});
    notice('已自动同步当前账号绑定并继续对话');
   }
   if(e.files.length&&!byMessage.has(e.message.seq)){
    byMessage.set(e.message.seq,e.files);files.unshift(...e.files);drawFiles();
   }
   skipped(e.skipped);
  }
  if(e.kind==='finished'&&e.profile){
   clearStream(run,e.profile);
   if(e.files?.length&&e.message&&!byMessage.has(e.message.seq)){
    byMessage.set(e.message.seq,e.files);files.unshift(...e.files);drawFiles();
   }
  }
  appendMessage(e.message);
  if(isRpgRoom&&e.chatMode!=='visual'&&e.kind==='finished'&&e.message?.body){
   void syncRpgMessageDice(e.message.body,e.message.author,'ai:'+(e.message.seq||Date.now())).catch(()=>{});
  }
  showProgress();
 }
 async function dispatch(queuedItem=null){
  if(current())return;
  const fromQueue=!!queuedItem;
  const before=fromQueue?queuedItem.text:draft.value;
  const recipient=fromQueue?queuedItem.target:(isPrivate?soloId:target.value);
  const roundLimit=fromQueue?queuedItem.roundLimit:(isPrivate?1:Number(turns.value));
  const modeValue=fromQueue?queuedItem.chatMode:(directMode);
  const usedFiles=fromQueue?[]:[...pending];
  if(!before.trim()&&!usedFiles.length)return;
  const intent=artIntent(before,participants.map(p=>({id:p.id,name:name(p.id)})));
  if(intent?.blocked)throw Error('已按离线要求停止，未将内容发送给原生绘画服务。');
  if(intent&&!intent.prompt)throw Error('请补充想画的内容');
  if(intent&&usedFiles.length)throw Error('原生绘画只使用文字，请先移除附件');
  const drawing=!!intent;
  const reqId=fromQueue?crypto.randomUUID():requestId;
  const run={requestId:reqId,waiting:new Set(),streams:new Map(),accepted:false,missed:[],fromQueue,sentText:before,interrupting:false,sendNext:dispatch};
  loungeRuns.set(room.id,run);
  const attachments=usedFiles.map(({name,size,type})=>({name,size,type}));
  const optimistic=box('bubble mine chatLine pending',box('bubbleText',el('small','发送中…'),box('message',[before,...attachments.map(f=>f.name)].filter(Boolean).join('\n'))));
  run.pendingNode=optimistic;
  timeline.stream(optimistic);
  showProgress();
  const unsubscribe=api.onLounge(e=>{
   if(e.room!==room.id||e.requestId!==run.requestId||current()!==run)return;
   if(e.kind==='accepted'){
    run.accepted=true;optimistic.remove();run.pendingNode=null;
    if(!run.fromQueue){fileDrafts.delete(room.id);if(drafts.get(room.id)===run.sentText)drafts.delete(room.id)}
   }
   if(e.kind==='memoryError')notice('本轮自动记录未保存，聊天消息已保留');
   if(e.kind==='queued'&&e.detail)notice(name(e.profile)+'：'+e.detail);
   if(e.kind==='compact'&&e.phase==='started')notice(name(e.profile)+' 已在后台异步压缩上下文…');
   if(e.kind==='compact'&&e.phase==='done'&&e.compacted)notice(name(e.profile)+' 后台自动压缩已完成');
   if(e.kind==='started'){run.toolProgress?.delete(e.profile);run.waiting.add(e.profile)}
   if(e.kind==='rpgmapTool'&&run.waiting.has(e.profile)){
    run.toolProgress??=new Map();
    run.toolProgress.set(e.profile,{name:e.name,step:e.step,maxCalls:e.maxCalls,ok:e.ok});
   }
   if(e.kind==='finished'){run.waiting.delete(e.profile);run.toolProgress?.delete(e.profile)}
   if(run.view)run.view(e);
   else{
    if(e.message)updateInactiveRoom?.(room.id,e);
    if(e.kind==='delta'||e.kind==='finished'){
     for(let i=run.missed.length-1;i>=0;i--)if(run.missed[i].kind==='delta'&&run.missed[i].profile===e.profile)run.missed.splice(i,1);
    }
    run.missed.push(e);
   }
  });
  run.view=generation===loungeGeneration?renderEvent:null;
  if(!run.view)updateInactiveRoom?.(room.id);
  try{
   let offset=0;
   for(const file of usedFiles){
    for(let i=0;i<file.size||i===0;i+=1048576){
     const data=(await readData(file.slice(i,i+1048576))).split(',')[1];
     offset=await call('stage',{requestId:reqId,offset,data});
    }
   }
   const liveSolo=isPrivate?state.profiles.find(p=>p.id===soloId):null;
   const activeSpk=isRpgRoom&&!drawing?rpgData.cards.find(c=>c.id===rpgData.session.activeSpeakerCardId):null;
   const sendText=isRpgRoom&&activeSpk&&before.trim()&&!/^\s*[\[\【]/.test(before)?`[${activeSpk.name}] ${before}`:before;
   if(isRpgRoom&&!drawing&&sendText){
    void syncRpgMessageDice(sendText,'user','user:'+reqId).catch(()=>{});
   }
   const status=await call('send',{requestId:reqId,attachments,chatMode:modeValue,revision:liveSolo?.revision,text:sendText,target:recipient,roundLimit});
   if(status.every(x=>x.status==='skipped')){
    if(run.view)skipped(status);
    return;
   }
   if(!run.accepted){
    if(!run.fromQueue){fileDrafts.delete(room.id);if(drafts.get(room.id)===run.sentText)drafts.delete(room.id)}
    if(run.view){
     const saved=await call('receipt',{requestId:reqId});
     if(saved)run.view?.({kind:'accepted',...saved,skipped:status.filter(x=>x.status==='skipped')});
     if(!drawing)for(const reply of await call('history'))if(reply.seq>(history.at(-1)?.seq??0))run.view?.({kind:'finished',message:reply});
    }
   }
   // The invoke response can arrive before the final IPC event. Recover only
   // this request's saved drawings, including their file metadata.
   if(drawing&&run.view&&status.some(x=>x.outputId&&!byMessage.has(x.outputId))){
    const replies=await call('history');
    for(const item of status){
     if(!item.outputId||byMessage.has(item.outputId))continue;
     const message=replies.find(m=>m.seq===item.outputId);
     if(message)run.view?.({kind:'finished',chatMode:'visual',profile:item.id,message,files:item.files});
    }
   }
   const failed=status.filter(x=>x.status==='failed');
   if(failed.length&&run.view){
    const details=failed.map(x=>name(x.id)+(x.reason?'（'+x.reason+'）':''));
    notice([...new Set(details)].join('、')+' 回复失败，消息已保留。');
   }
  }finally{
   unsubscribe();optimistic.remove();clearAllStreams(run);loungeRuns.delete(room.id);
   const q=roomQueues.get(room.id);
   const next=q?.shift();
   if(!q?.length)roomQueues.delete(room.id);
   if(run.view)run.view({kind:'done',run});
   else updateInactiveRoom?.(room.id);
   requestId=crypto.randomUUID();
   // The user can leave and rebuild the lounge while this request is running.
   // Deliver the queued item to the latest pane for the same room only.
   if(next)queueMicrotask(()=>{if(!current())void run.sendNext(next).catch(e=>notice(e.message,true))});
  }
 }
 const stop=tool('stop','停止当前会话回复',async()=>notice(await call('stop')?'已请求停止':'当前没有进行中的回复'),'stopReply');
 stop.append(el('span','停止'));
 const sendLabel=el('span','发送');
 const send=btn(sendLabel,async()=>{
  if(current()){
   const text=draft.value.trim();
   if(!text)return;
   let q=roomQueues.get(room.id);
   if(!q){q=[];roomQueues.set(room.id,q)}
   q.push({id:crypto.randomUUID(),text,target:isPrivate?soloId:target.value,roundLimit:isPrivate?1:Number(turns.value),chatMode:directMode,createdAt:Date.now()});
   draft.value='';drafts.delete(room.id);requestId=crypto.randomUUID();updateRoomRow(room);
   requestAnimationFrame(()=>{if(draft.isConnected)grow()});
   drawQueue();
   return;
  }
  // Non-blocking start so btn()'s busy guard never swallows follow-up queue clicks or Enter.
  void dispatch().catch(e=>notice(e.message,true));
 },'primary');
 send.classList.add('sendMessage');
 send.append(icon('arrow-up'));
 if(current()&&generation===loungeGeneration){
  current().view=renderEvent;
  current().sendNext=dispatch;
  if(current().pendingNode)timeline.stream(current().pendingNode);
  for(const {node} of current().streams.values())timeline.stream(node);
  for(const event of current().missed.splice(0))renderEvent(event);
 }
 drawQueue();showProgress();
 draft.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();send.click()}};
 function grow(){
  draft.rows=1;
  draft.rows=Math.min(6,Math.max(1,Math.ceil((draft.scrollHeight-12)/23)));
 }
 draft.addEventListener('input',grow);
 let modeBar=null;
 if(canSwitch){
  const hint=el('small');
  hint.setAttribute('aria-live','polite');
  const modes=tabs([['chat','纯聊天'],['codex','Codex']],directMode,value=>{
   if(current())throw Error('请等待当前回复结束或先停止');
   localStorage.setItem(modeKey,value);
   directMode=value;
   updateMode();
   draft.focus()
  });
  modeBar=box('chatModes',modes,hint);
  function updateMode(){
   modes.querySelectorAll('button').forEach((button,i)=>button.setAttribute('aria-pressed',String(directMode===['chat','codex'][i])));
   const saved=binding(soloProfile)?.effort||'medium';
   hint.textContent=(directMode==='chat'?'轻松聊天 · 关闭工作环境访问':'Codex · 只读对话')+' · 推理档位 '+(levels.find(([id])=>id===saved)?.[1]||saved);
   draft.placeholder=directMode==='chat'?'聊点什么…':'输入 Codex 消息…';
  }
  updateMode()
 }
 let rpgQuickBar=null;
 if(isRpgRoom){
  const spkCards=rpgData.cards.filter(c=>c.inSession);
  const spkOpts=[['','默认身份（不加马甲）'],...spkCards.map(c=>[c.id,`当前身份：${c.name} [${CAMPS[c.camp]?.short||'PC'}${c.title?' · '+c.title:''}]`])];
  rpgSpeakerSel=select(spkOpts,rpgData.session.activeSpeakerCardId||'');
  rpgSpeakerSel.className='rpgSpeakerSel';
  rpgSpeakerSel.onchange=()=>{rpgData.session.activeSpeakerCardId=rpgSpeakerSel.value;saveRpgState(rpgData);drawRpgContext()};
  const insertTpl=(tpl,cursorOffset=0)=>{
   const start=draft.selectionStart??draft.value.length,end=draft.selectionEnd??draft.value.length;
   const cur=draft.value;
   const sep=start>0&&!/\s$/.test(cur.slice(0,start))?' ':'';
   draft.value=cur.slice(0,start)+sep+tpl+cur.slice(end);
   const pos=start+sep.length+tpl.length-cursorOffset;
   draft.setSelectionRange(pos,pos);draft.focus();drafts.set(room.id,draft.value);grow();
  };
  rpgQuickBar=box('rpgQuickBar',rpgSpeakerSel,box('rpgQuickBtns',btn('# 动作',()=>insertTpl('# ')),btn('“” 对话',()=>insertTpl('“”',1)),btn('（）吐槽',()=>insertTpl('（）',1)),btn('.r 掷骰',()=>insertTpl('.r 1d100'))));
 }
 const artMenu=select([['','绘画'],['随手画','随手画 · 原生'],['Images','Images'],['NanoBanana','Nano Banana']]);
 artMenu.setAttribute('aria-label','选择原生绘画引擎');
 artMenu.onchange=()=>{
  if(!artMenu.value)return;
  draft.value='/'+artMenu.value+' '+draft.value.replace(/^\/(随手画|Images|NanoBanana)(?:\s+|$)/i,'');
  artMenu.value='';draft.dispatchEvent(new Event('input',{bubbles:true}));draft.focus();
 };
 const artChoice=el('label',icon('palette'),el('span','绘画'),icon('chevron-down'),artMenu);
 artChoice.className='artChoice';
 artChoice.title='选择原生绘画引擎';
 const sendHint=el('small','Enter 发送 · Shift + Enter 换行');
 const bar=box('composerBar'+(isPrivate?' isPrivate':''),clip,artChoice,
  isPrivate?sendHint:box('recipients',target,turns),stop,send);
 const compose=box('compose',modeBar,rpgQuickBar,picker,tray,box('fileInput',draft,bar));
 compose.ondragover=e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();compose.classList.add('fileHover')}};
 compose.ondragleave=e=>{if(!compose.contains(e.relatedTarget))compose.classList.remove('fileHover')};
 compose.ondrop=e=>{e.preventDefault();compose.classList.remove('fileHover');attach([...e.dataTransfer.files])};
 body.append(progress,queueBar,compose);
 pane.release=()=>{
  timeline.dispose();
  if(current()?.view===renderEvent)current().view=null;
 };
 }
}
let memoryMode='graph';
async function memory(out){
 const memoryGeneration=generation;
 const p=state.profiles.find(a=>a.id===key)||state.profiles[0];
 if(!p){out.append(hero('记忆中心','按助手分别查看记忆和知识关联。'),empty('暂无助手档案','添加助手后可以在这里管理补充记忆。',link('添加助手','soul','new')));return}
 const who=select(state.profiles.map(a=>[a.id,name(a.id)]),p.id);
 who.onchange=()=>go('memory',who.value);
 const [local,imported,candidates]=await Promise.all([agent('notes',p),archive('memory',p.id),agent('candidates',p)]);
 const notes=[...local,...candidates,...imported.map(x=>({...x,imported:true,updated_at:x.changed}))].sort((a,b)=>b.updated_at-a.updated_at);
 const layer=select([['','全部层级'],['native','原生记忆 · 已纳入'],['extra','补充记忆'],['candidate','候选记忆']]);
 const query=field('搜索记忆（标题、内容、来源）'),draft=field('仅保存本人确认的补充记忆','','textarea');
 const kinds=['补充记忆','重要经历','自我理解','工程经验','长期知识'].map(x=>[x,x]);
 const category=select(kinds),filter=select([['','全部分类'],...kinds]);
 const since=Object.assign(el('input'),{type:'date',title:'起始日期'});
 const until=Object.assign(el('input'),{type:'date',title:'截止日期'});
 const relate=select([['','不关联其他笔记'],...local.map(n=>[n.id,n.content.slice(0,24)+' · v'+n.version])]);
 const view=box('memoryBody'),detail=card(),count=info(''),order=select([['new','最新在前'],['old','最早在前']]),range=select([['','全部范围'],['local','本机笔记'],['import','原档迁入'],['inbox','定向收件']]);
 detail.className='memoryDetail';
 let focused,mode=starTarget===p.id?'graph':memoryMode;starTarget=null;
 const related=r=>notes.filter(n=>n.parent?.id===r.id||r.parent?.id===n.id);
 const type=r=>r.candidate?'candidate':r.origin==='原生资料纳入'?'native':'extra';
 const tag=r=>type(r)==='native'?'原生记忆 · 只读':r.candidate?'补充记忆 · 候选':'补充记忆 · 已确认';
 const del=r=>locked(btn('删除',()=>ask('删除记忆？',name(p.id)+' · '+r.title+' · v'+r.version+'\n'+r.content.slice(0,130),async()=>{
  if(r.imported)await request('archive','delete',{profile:p.id,id:r.id,revision:r.revision,confirm:true});
  else await agent(r.candidate?'discard':'withdraw',p,{noteId:r.id,version:r.version,content:r.content,confirm:true});
  memoryMode=mode;await go('memory',p.id)
 }),'danger'),type(r)==='native'&&'原生记忆只读，不可删除');
 function show(r){
 focused=r;
 const links=related(r);
 for(const item of view.querySelectorAll('[data-note]'))item.classList.toggle('chosen',item.dataset.note===r.id);
 const reveal=()=>{mode='list';draw();[...view.querySelectorAll('[data-note]')].find(b=>b.dataset.note===r.id)?.scrollIntoView({block:'center'})};
 detail.replaceChildren(...[row(box('noteArt',icon('brain')),box('clip',title(r.title),badge(tag(r)))),line('来源',r.imported?'私人藏书室 / '+r.scope:r.candidate?'定向收件 · '+name(r.sender):'本机确认'),line('时间',stamp(r.updated_at)),line('版本','v'+r.version),line('关联',links.length+' 条记忆'),row(...links.slice(0,4).map(n=>btn(n.title,()=>show(n)))),
 box('prose',title('▤　摘要'),info(r.content)),type(r)==='native'?info('原生记忆只读，不可删除'):r.imported?annotate(r,p.id):null,
 box('bottom',locked(btn('确认纳入',()=>ask('确认纳入补充记忆？',[name(p.id),name(r.sender),r.origin,'v'+r.version,r.content].join('\n'),async()=>{
 await agent('admit',p,{noteId:r.id,version:r.version,content:r.content,confirm:true});memoryMode=mode;await go('memory',p.id)
 },'确认纳入'),'primary'),!r.candidate&&'仅候选需要纳入'),btn('定位',reveal),btn('展开关联',()=>modal('关联记忆',...links.map(n=>btn(n.title+' · '+n.content.slice(0,45),()=>{show(n);document.querySelector('dialog')?.close()})),!links.length?info('暂无有效关联'):null)),del(r))].filter(Boolean))
 }
 function draw(){
 if(memoryGeneration!==generation)return;
 memoryMode=mode;dispose?.();dispose=null;
 const rows=notes.filter(r=>[r.title,r.content,r.origin].join(' ').toLowerCase().includes(query.value.toLowerCase())&&(!filter.value||filter.value===r.title)&&(!layer.value||type(r)===layer.value)&&(!range.value||range.value===(r.imported?'import':r.candidate?'inbox':'local'))&&(!since.value||r.updated_at>=Date.parse(since.value+'T00:00:00'))&&(!until.value||r.updated_at<=Date.parse(until.value+'T23:59:59.999')));
 if(order.value==='old')rows.reverse();
 count.textContent='共 '+rows.length+' 条记忆';
 switcher.replaceChildren(tabs([['list','☷ 列表'],['time','◷ 时间线'],['graph','✧ 星图']],mode,m=>{mode=m;draw()}));
 view.replaceChildren();detail.replaceChildren();
 if(!rows.length){view.append(empty('暂无匹配记忆',layer.value==='native'?'只显示已获授权纳入的原生映射。':'可更改筛选条件或新增补充记忆。',btn('新增补充记忆',()=>editor.open=true)));detail.append(title('记忆详情'),info('选择一条笔记查看来源、版本和关联。'));return}
 show(rows.includes(focused)?focused:rows[0]);
 if(mode==='graph'){
 const canvas=el('canvas');canvas.className='graph';
 const zoom=box('zoom',btn('⌖',()=>canvas.ondblclick?.()),btn('＋',()=>canvas.zoom?.(-.6)),btn('−',()=>canvas.zoom?.(.6)),btn('↻',()=>canvas.turn?.()));
 const ids=new Set(rows.map(n=>n.id)),edges=rows.filter(r=>ids.has(r.parent?.id)).length;
 view.append(canvas,zoom,box('legend','记忆星图（3D）　节点 '+rows.length+'　关联 '+edges+'　簇 '+(rows.length-edges),badge('● 补充'),badge('● 候选','gold'),badge('● 原生','violet')));
 const fail=()=>{if(canvas.isConnected){notice('三维不可用，已切换列表');mode='list';draw()}};
 canvas.addEventListener('webglcontextlost',fail,{once:true});
 import('./space.mjs').then(({graph})=>{if(memoryGeneration===generation&&canvas.isConnected)dispose=graph(canvas,rows,show)}).catch(fail);return}
 let date;
 for(const r of rows){
 const day=new Date(r.updated_at).toLocaleDateString();
 if(mode==='time'&&date!==day){date=day;view.append(title(day))}
 const item=card(heading(r.title,badge(tag(r))),info(r.content.slice(0,150)),row(el('small',stamp(r.updated_at)),btn('查看详情',()=>show(r)),del(r)));
 item.dataset.note=r.id;item.className='noteRow'+(r===focused?' chosen':'');item.onclick=e=>{if(!e.target.closest('button'))show(r)};view.append(item)
 }
 }
 const switcher=box(''),editor=el('details',el('summary','＋ 新增补充记忆'),draft,row(category,relate,btn('确认保存',async()=>{
 const n=local.find(x=>x.id===relate.value);
 if(confirm([name(p.id),category.value,draft.value,n?.content].filter(Boolean).join('\n'))){await agent('memory',p,{content:draft.value,category:category.value,parent:n&&{id:n.id,version:n.version},confirm:true});await go('memory',p.id)}
 },'primary')));
 const dates=box('row',since,until);dates.hidden=true;
 out.append(hero('记忆中心','原生记忆优先 · 统一管理补充记忆与知识关联。'),box('tools',face(p.id),who,query,btn('筛选 ⌄',()=>dates.hidden=!dates.hidden),switcher),box('tools',filter,layer,range,order,count,editor),dates,box('split',view,detail));
 for(const n of [query,layer,filter,range,order,since,until])n.oninput=draw;
 draw()
}
const archive=(kind,profile='',offset=0)=>request('archive','list',{kind,profile,offset});
function annotate(x,profile=''){
 if(profile||x.workspace){
 const t=field('标题',x.title),body=field(profile?'补充记忆':'项目目录（仅记录，不授予访问权）',profile?x.content:x.workspace,'textarea');
 return el('details',el('summary','编辑新版副本 · v'+x.revision),t,body,btn('预览修改',async()=>{
 if(confirm([profile?name(profile):'本机项目',x.scope+' · v'+x.revision,t.value,body.value].join('\n'))){
 await request('archive','edit',{id:x.id,profile,revision:x.revision,title:t.value,value:body.value,confirm:true});await go()}
 }))
 }
 const text=field('保存在新版的补充内容',x.annotation,'textarea');
 return el('details',el('summary',x.annotation?'编辑补充内容':'添加批注'),text,btn('保存到本机',async()=>{
 if(confirm('仅更新本机批注 · v'+x.revision+'\n'+text.value)){
 await request('archive','annotate',{id:x.id,profile,revision:x.revision,text:text.value,confirm:true});await go()}
 }))
}
async function knowledge(out){
 const call=(op,v)=>request('folders',op,v);
 const bar=box('tools explorer'),grid=box('folderGrid'),panel=card(),search=field('搜索文件夹或文件…'),crumbs=box('crumbs');
 let roots=[],path={id:'',sub:[]},selected,entries=[],back=[],forward=[],epoch=0;
 const current=()=>roots.find(r=>r.id===path.id);
 const top=()=>({id:'',sub:[]});
 const full=x=>x.id?{id:x.id,sub:[]}:{id:path.id,sub:[...path.sub,x.name]};
 const folder=()=>box('folderIcon',el('i'),el('i'),el('i'));
 async function move(next,record=true){
 if(record){back.push(path);forward=[]}
 path=next;search.value='';await load()
 }
 async function load(){
 const token=++epoch;
 const folders=await call('list'),rows=path.id?await call('list',path):folders;
 if(token!==epoch)return;
 roots=folders;entries=rows;selected=rows[0];
 crumbs.replaceChildren(btn('▱ 公共阅览室',()=>move(top())),'›',btn('全部共享目录',()=>move(top())));
 if(path.id)for(const [i,part] of [current().name,...path.sub].entries())crumbs.append('›',btn(part,()=>move({id:path.id,sub:path.sub.slice(0,i)})));
 draw()
 }
 async function open(x){
 if(!x||x.missing)return notice('目录不可用');
 if(x.file)return notice('请在资源管理器中打开文件');
 try{await move(full(x))}catch(e){path=back.pop()||top();notice(e.message);await load()}
 }
 function detail(x){
 const root=x?.id?x:current();
 panel.replaceChildren(title('ⓘ　文件夹详情'));
 if(!root){panel.append(empty('选择共享目录','挂载后默认禁止助手调用。',btn('挂载本地目录',mount)));return}
 const v={id:root.id,version:root.version},dir=x?.path||[root.path,...path.sub].join('\\');
 panel.append(row(folder(),box('clip',title(x?.name||root.name),badge(root.mounted?'本地挂载目录':'共享文件夹'))),line('本地路径',btn('复制',async()=>{await request('copyPath','copy',{path:dir});notice('路径已复制')})),info(dir),title('助手调用权限'),info(x?.id?'按根目录授权，默认禁止。':'继承自 '+root.name+'，修改将影响整个挂载。'));
 for(const p of state.profiles){
 const n=select([['write','读写'],['read','只读'],['none','禁止']],root.grants[p.id]||'none');
 n.onchange=async()=>{try{
 if(!confirm([root.path,name(p.id)+' · '+n.selectedOptions[0].text,'保存该目录的本机授权？'].join('\n')))return;
 await call('grant',{...v,actor:p.id,mode:n.value,confirm:true});root.grants[p.id]=n.value;root.version++;draw()
 }catch(e){notice(e.message)}finally{n.value=root.grants[p.id]||'none'}};
 panel.append(box('grant',face(p.id),el('b',name(p.id)),n))
 }
 const sub=x&&!x.id&&!x.file?[...path.sub,x.name]:path.sub;
 panel.append(box('stack',locked(btn('打开目录',()=>open(x),'primary'),(!x||x.file||root.missing)&&'请选择可用文件夹'),
 btn('在资源管理器打开',()=>call('open',{...v,sub})),
 x?.id?btn(root.mounted?'移除挂载':'删除文件夹',()=>ask(root.mounted?'移除挂载？':'删除空文件夹？',root.path+(root.mounted?' · 不删除磁盘文件':''),async()=>{await call('remove',{...v,confirm:true});await load()},root.mounted?'确认移除':'确认删除'),'danger'):btn('上一级',up)))
 }
 function draw(){
 const rows=entries.filter(x=>x.name.toLowerCase().includes(search.value.toLowerCase()));
 if(!rows.includes(selected))selected=rows[0];
 grid.replaceChildren();
 for(const x of rows){
 const b=el('button');b.className='folderTile'+(selected===x?' chosen':'');
 const modes=Object.values(x.grants||current()?.grants||{}),perm=modes.includes('write')?'读写':modes.includes('read')?'只读':'禁止';
 b.append(x.file?box('orb','▤'):folder(),el('b',x.name),info(x.id?x.missing?'不可用':(x.mounted?'本地挂载':'共享')+' · '+x.count+' 项 · '+perm:x.file?'文件':'文件夹'));
 b.onclick=()=>{selected=x;for(const tile of grid.children)tile.classList.toggle('chosen',tile===b);detail(x)};
 b.ondblclick=()=>open(x);b.onkeydown=e=>{if(e.key==='Enter')open(x)};grid.append(b)
 }
 if(!rows.length)grid.append(empty('这里还没有匹配项','创建一个共享文件夹，或挂载已有目录。',btn('＋ 挂载本地目录',mount)));
 detail(selected);
 prev.disabled=!back.length;next.disabled=!forward.length;parent.disabled=!path.id
 }
 async function mount(){const id=await call('mount');if(id){await move(top());selected=roots.find(x=>x.id===id);draw()}}
 function up(){if(path.id)return move(path.sub.length?{id:path.id,sub:path.sub.slice(0,-1)}:top())}
 function create(){
 const n=field('文件夹名称');
 const d=modal('新建共享文件夹',n,btn('创建',async()=>{const id=await call('mkdir',{...path,name:n.value});d.close();await load();selected=entries.find(x=>path.id?x.name===n.value:x.id===id);draw()},'primary'))
 }
 const prev=btn('←',()=>{if(back.length){forward.push(path);return move(back.pop(),false)}}),next=btn('→',()=>{if(forward.length){back.push(path);return move(forward.pop(),false)}}),parent=btn('↑',up);
 search.oninput=draw;
 bar.append(prev,next,parent,crumbs,search,tabs([[0,'⊞ 大图标'],[1,'☷ 列表']],0,x=>grid.classList.toggle('listView',!!x)),btn('＋ 新建文件夹',create),btn('＋ 挂载本地目录',mount,'primary'));
 const shared=el('details',el('summary','共享摘要与本机项目'));
 panel.className='folderDetail';
 out.append(hero('公共阅览室','多助手共享的内容与资料空间。',btn('共享资料',()=>{shared.open=true;shared.scrollIntoView()})),bar,box('explorerBody',grid,panel),shared);
 await load();await excerpts(shared)
}
async function excerpts(out){
 const call=(op,v)=>request('knowledge',op,{project:state.localProject,...v});
 const items=await call('list'),projects=await archive('project'),grid=box('grid pair'),editor=box('editor');
 const query=field('搜索共享知识、来源或授权助手'),scope=select([['','全部授权范围'],['read','只读'],['write','读写'],['none','未授权']]);
 const grantLabel=mode=>mode==='read'?'只读':'读写';
 function edit(x={}){
 const t=field('标题',x.title),source=field('来源',x.source),body=field('授权共享的摘要',x.summary,'textarea');
 const choices=state.profiles.map(p=>{
 const n=select([['','未授权'],['read','只读'],['write','读写']],x.grants?.[p.id]||'');
 if(!p.active)for(const o of n.options)o.disabled=!!o.value&&!o.selected;
 return [p,n]});
 editor.replaceChildren(card(title(x.id?'授权管理与资料编辑':'导入资料'),t,source,body,info('授权限本机摘要。停用的助手须先启用才能新增授权。'),
 ...choices.map(([p,n])=>row(info(name(p.id)),n)),row(btn('预览并确认',async()=>{
 const grants=Object.fromEntries(choices.filter(([,n])=>n.value).map(([p,n])=>[p.id,n.value]));
 const a=await call('preview',{id:x.id,version:x.version,title:t.value,summary:body.value,source:source.value,grants});
 if(confirm([a.title+' · v'+a.version,a.source,a.summary,...Object.entries(a.grants).map(([id,m])=>name(id)+' · '+grantLabel(m)),x.id?'旧版本相关投递将失效。':''].join('\n'))){await call('confirm',{key:a.key,confirm:true});await go()}
 },'primary'),btn('取消',()=>editor.replaceChildren()))));editor.scrollIntoView({block:'nearest'})
 }
 function draw(){
 grid.replaceChildren();
 for(const x of items){
 const grants=Object.entries(x.grants),tags=grants.map(([id,m])=>name(id)+' · '+grantLabel(m));
 if(scope.value&&(scope.value==='none'?grants.length:!grants.some(([,m])=>m===scope.value)))continue;
 if(![x.title,x.source,x.summary,...tags].join(' ').toLowerCase().includes(query.value.toLowerCase()))continue;
 grid.append(card(title(x.title),info(x.source+' · '+new Date(x.changed).toLocaleString()),row(...(tags.length?tags:['未授权']).map(t=>el('span',t))),
 el('details',el('summary','浏览文档'),info(x.summary)),row(btn('授权管理',()=>edit(x)),btn('撤回',async()=>{
 if(confirm('撤回此版本及相关投递？')){await call('revoke',{id:x.id,version:x.version,confirm:true});await go()}
 }))))
 }
 if(!grid.childElementCount)grid.append(info('暂无匹配的共享资料'))
 }
 out.append(box('hero',box('end',btn('＋ 导入资料',()=>edit())),el('small','QIYU KNOWLEDGE · 共享知识'),el('h1','公共阅览室'),info('管理项目文档、规则手册与共享资料，按助手设置授权范围。')),
 editor,row(query,scope,btn('切换列表',()=>grid.classList.toggle('single'))),grid,title('本机项目 · 目录不自动授权'),
 ...projects.map(x=>card(title(x.title),info(x.workspace),info(x.annotation),annotate(x))));query.oninput=scope.onchange=draw;draw()
}
async function inbox(out){
 const people=state.profiles.filter(a=>a.enabled).map(p=>[p.id,name(p.id)]);
 out.append(hero('定向收件箱','只分享你确认的摘要。纳入候选后，仍需在记忆中心单独确认。'));
 if(people.length<2){
  out.append(empty('需要两位已启用的助手','在私人藏书室启用发送方和接收方。',link('查看助手档案','soul')));
  return;
 }
 const from=select(people),to=select(people,people[1][0]),body=field('填写本次分享的摘要','','textarea'),list=card();
 const folders=select([['in','收件箱'],['sent','已发送'],['candidate','候选记忆'],['archived','归档'],['declined','拒收'],['revoked','撤回'],['expired','已过期']]);
 folders.setAttribute('aria-label','选择信箱');
 const detail=card(),pair=box('inboxPair'),rows=box('inboxRows'),count=badge('0 条');
 list.className='inboxList';detail.className='inboxDetail';list.append(row(folders,count),rows);
 const call=(op,v)=>request('inbox',op,{sender:from.value,recipient:to.value,...v});
 const compose=btn('预览摘要',async()=>{
  const x=await call('preview',{summary:body.value});
  if(confirm(name(x.sender)+' → '+name(x.recipient)+'\n'+x.summary)){await call('confirm',{id:x.previewId,confirm:true});body.value='';await refresh()}
 },'primary');
 let version=0;
 async function refresh(){
  const token=++version;
  rows.replaceChildren();count.textContent='0 条';
  detail.replaceChildren(title('消息详情'),info('选择消息查看分享内容与来源。'));
  pair.replaceChildren(face(from.value),el('b',name(from.value)),icon('chevron-right'),face(to.value),el('b',name(to.value)));
  compose.disabled=from.value===to.value;
  if(compose.disabled){rows.append(info('请选择不同的发送方和接收方。'));return}
  const messages=await call('history');
  if(token!==version)return;
  for(const x of messages.reverse()){
   const folder=folders.value;
   if(folder==='archived'?!x.archived:folder==='sent'?false:folder==='in'?x.archived||!['pending','read'].includes(x.status):folder!==x.status)continue;
   const decide=status=>async()=>{await call('decide',{id:x.id,status});await refresh()};
   const status=({pending:'未读',read:'已读',candidate:'候选',revoked:'撤回',expired:'过期',declined:'拒收'})[x.status]||'状态未知';
   const item=btn('',()=>{
    for(const n of rows.children)n.classList.toggle('active',n===item);
    detail.replaceChildren(row(title(name(x.sender)+' → '+name(x.recipient)),badge(status)),el('small',stamp(x.createdAt)),
     info(x.sourceRef?'定向授权 · '+x.sourceRef.id+' · v'+x.sourceRef.version:'无有效来源记录'),
     box('prose',info(x.summary||'正文已失效')),
     box('bottom',...(x.summary&&['pending','read'].includes(x.status)?[btn('纳入候选',decide('candidate'),'primary'),btn('拒收',decide('declined'))]:[]),
      btn(x.archived?'移出归档':'归档',async()=>{await call('archive',{id:x.id,archived:!x.archived});await refresh()}),
      ...(x.summary?[btn('撤回',async()=>{await call('revoke',{id:x.id});await refresh()},'danger')]:[])));
   },'inboxItem');
   item.append(row(badge(status),el('small',stamp(x.createdAt))),el('span',x.summary?.slice(0,90)||'正文已失效'));
   rows.append(item);
  }
  count.textContent=rows.childElementCount+' 条';
  if(!rows.childElementCount)rows.append(info('当前信箱没有消息。'));
 }
 folders.onchange=from.onchange=to.onchange=()=>refresh().catch(e=>notice(e.message));
 out.append(box('inboxLayout',card(title('定向投递'),pair,labeled('发送方',from),labeled('接收方',to),body,compose),list,detail));
 await refresh()
}
let workGoal='',workMode='single',hiveLead='',hiveReviewer='';
const hiveWorkers=new Set();
async function tasks(out,member=''){
 const tasksGeneration=generation;
 const call=(op,v)=>request('work',op,v);
 let [items,handoffs]=await Promise.all([call('list'),request('handoff','list').catch(()=>[])]);
 if(generation!==tasksGeneration)return;
 const running=t=>['drafting','executing','reviewing'].includes(t.status);
 const status={pending:'待确认',reviewed:'待验收',completed:'已完成',drafting:'起草中',executing:'实施中',reviewing:'审阅中',interrupted:'已中断'};
 const available=state.profiles.filter(p=>p.capabilities.includes('read'));
 const canExec=id=>state.profiles.some(p=>p.id===id&&p.capabilities.includes('execute'));
 for(const id of [...hiveWorkers])if(!available.some(p=>p.id===id))hiveWorkers.delete(id);
 if(!hiveWorkers.size&&available.length){
  const execFirst=available.find(p=>p.capabilities.includes('execute'))||available[0];
  if(execFirst)hiveWorkers.add(execFirst.id);
 }
 if(!available.some(p=>p.id===hiveLead))hiveLead=available[0]?.id||'';
 if(hiveReviewer&&!available.some(p=>p.id===hiveReviewer))hiveReviewer='';

 const actor=select([['','选择执行助手'],...state.profiles.map(p=>[p.id,name(p.id)+(available.includes(p)?'':' · '+p.status)])],available[0]?.id);
 for(const o of actor.options)if(o.value)o.disabled=!available.some(p=>p.id===o.value);
 const reviewer=select([['','执行者本人只读自查'],...available.map(p=>[p.id,name(p.id)+' · 只读审阅'])]);
 const leadSel=select([['','选择总控规划者'],...available.map(p=>[p.id,name(p.id)+' · 只读规划'])],hiveLead);
 leadSel.onchange=()=>{hiveLead=leadSel.value};
 const hiveRevSel=select([['','由总控只读复核'],...available.map(p=>[p.id,name(p.id)+' · 只读复核'])],hiveReviewer);
 hiveRevSel.onchange=()=>{hiveReviewer=hiveRevSel.value};
 const workerChecks=box('hiveWorkerPicker');
 function drawWorkerPicker(){
  if(!available.length){
   workerChecks.replaceChildren(info('暂无已核验可用助手，请先前往私人藏书室完成连接测试。'));
   return;
  }
  workerChecks.replaceChildren(...available.map(p=>{
   const cb=Object.assign(el('input'),{type:'checkbox',checked:hiveWorkers.has(p.id)});
   cb.onchange=()=>{
    if(cb.checked){
     if(hiveWorkers.size>=3){cb.checked=false;notice('蜂巢模式最多选择 3 位执行助手');return}
     hiveWorkers.add(p.id);
    }else hiveWorkers.delete(p.id);
   };
   const capTag=badge(p.capabilities.includes('execute')?'含受控执行':'仅只读',p.capabilities.includes('execute')?'subDone':'subPending');
   return el('label',cb,face(p.id),el('span',name(p.id)),capTag);
  }));
 }
 drawWorkerPicker();

 const goal=field('输入任务目标，起草与审阅阶段保持只读…',workGoal,'textarea');
 goal.oninput=()=>workGoal=goal.value;
 const createSingle=btn('▱  选择目录并起草',async()=>{
  if(!actor.value||!goal.value.trim())throw Error('请填写目标并先核验助手的只读能力');
  await draft({mode:'single',actor:actor.value,reviewer:reviewer.value});
 },'primary');
 const createHive=btn('▱  选择目录并拆解计划',async()=>{
  const picked=[...hiveWorkers].filter(id=>available.some(p=>p.id===id));
  if(!leadSel.value||!goal.value.trim())throw Error('请填写目标并选择已核验的总控规划者');
  if(!picked.length||picked.length>3)throw Error('蜂巢模式请选择 1~3 位已核验的执行助手');
  await draft({mode:'hive',actor:leadSel.value,lead:leadSel.value,workers:picked,reviewer:hiveRevSel.value});
 },'primary');
 async function draft(options){
  const text=goal.value,roomId=taskRoom;
  const t=await call('draft',{...options,goal:text,roomId});
  if(!t)return;
  if(generation!==tasksGeneration||!out.isConnected||goal.value!==text||taskRoom!==roomId){
   if(route!=='tasks'&&workGoal===text&&taskRoom===roomId)workGoal=taskRoom='';
   notice('计划已起草，可在任务中心核对。',true);
   return;
  }
  workGoal=taskRoom='';taskTab='all';
  await go('tasks',t.id);
 }
 const singleBox=box('taskForm',labeled('执行助手',actor),labeled('复核模式',reviewer),createSingle);
 const hiveBox=box('hiveForm',box('grid pair',labeled('总控规划者（Lead · 只读）',leadSel),labeled('复核助手（Reviewer · 只读）',hiveRevSel)),labeled('参与执行的助手（Workers · 1~3 位已核验助手）',workerChecks),row(info('先由总控只读拆解计划。你批准后，助手按目录范围执行，最后只读复核。'),createHive));
 const modeTabs=tabs([['single','单人执行'],['hive','蜂巢协作（Hive）']],workMode,m=>{workMode=m;syncModeForm()});
 function syncModeForm(){
  singleBox.hidden=workMode!=='single';
  hiveBox.hidden=workMode!=='hive';
  goal.placeholder=workMode==='hive'?'输入协作目标，总控将只读审视目录并拆解子任务…':'输入任务目标，起草与审阅阶段保持只读…';
 }
 syncModeForm();
 const origin=box('taskOrigin',icon('messages-square'),el('small','本任务将关联来源会话'),
  btn('取消关联',()=>{taskRoom='';origin.hidden=true},'quiet'));
 origin.hidden=!taskRoom;
 const form=card(heading('新建本机任务',available.length?null:link('去核验助手','soul')),modeTabs,origin,goal,singleBox,hiveBox);
 const list=box('taskList'),detail=card();detail.className='taskDetail';
 const bar=box('taskTabs');
 form.className='createTaskPanel';
 form.hidden=items.length>0&&(!workGoal||!!key);
 const leftCol=box('stack taskLeftCol',title('任务列表'),bar,list);
 const splitBox=box('split taskSplit',leftCol,detail);
 let selected=key,refreshPending=false,refreshing=false,wideBoard=false,hiveWorkerFilter='';
 const openDetails=new Set(),hiveViewByTask=new Map(),expandedMembers=new Map();
 if(key&&member)expandedMembers.set(key,member);
 function showForm(){
  form.hidden=false;formToggle.textContent='收起新建';origin.hidden=!taskRoom;
  formToggle.setAttribute('aria-expanded','true');
  goal.focus();form.scrollIntoView({block:'nearest'});
 }
 const newTaskLabel=()=>goal.value?'继续编辑草稿':'＋ 新建任务';
 const formToggle=btn(form.hidden?newTaskLabel():'收起新建',()=>{
  if(form.hidden)return showForm();
  form.hidden=true;formToggle.textContent=newTaskLabel();formToggle.setAttribute('aria-expanded','false');
 },'primary');
 formToggle.setAttribute('aria-expanded',String(!form.hidden));
 const syncWide=()=>{splitBox.classList.toggle('isWideBoard',wideBoard)};
 const toggleWideBtn=()=>{
  const b=btn(wideBoard?'◧ 恢复分栏':'◩ 展开看板',()=>{
   wideBoard=!wideBoard;
   syncWide();
   draw();
  },'wideBoardBtn');
  b.title=wideBoard?'恢复左侧任务列表分栏':'隐藏左侧列表，全宽展开任务看板';
  b.setAttribute('aria-pressed',String(wideBoard));
  return b;
 };
 const choose=t=>{
  if(selected!==t.id){wideBoard=false;hiveWorkerFilter='';syncWide()}
  selected=t.id;draw();
 };
 const del=t=>ask('删除任务？',t.goal+' · 仅删除本机任务记录，项目文件保留。',async()=>{
  await call('delete',{id:t.id,batch:t.batch,status:t.status,confirm:true});await go('tasks','')});
 const filters={all:()=>true,active:running,pending:t=>['pending','reviewed'].includes(t.status),done:t=>t.status==='completed'};
 function drawBar(){
  bar.replaceChildren(tabs(Object.keys(filters).map((id,i)=>[id,['全部','进行中','待确认','已完成'][i]+' '+items.filter(filters[id]).length]),taskTab,id=>{taskTab=id;draw()}));
 }
 function trackDetails(keyId,node){
  node.dataset.fold=keyId;
  node.open=openDetails.has(keyId);
  node.ontoggle=()=>{if(node.isConnected){if(node.open)openDetails.add(keyId);else openDetails.delete(keyId)}};
  return node;
 }
 const taskStatusCls=s=>({completed:'subDone',reviewed:'taskReviewed',executing:'subExecuting',drafting:'subExecuting',reviewing:'subExecuting',interrupted:'subFailed',pending:'taskPending'})[s]||'subPending';
 function phaseFlow(steps,activeIdx=-1,hasError=false){
  const rail=box('phaseFlow');
  rail.style.setProperty('--flow-steps',String(steps.length));
  steps.forEach(([label,ok],i)=>{
   const isCurrent=!ok&&i===activeIdx;
   const cls='flowStep'+(ok?' isDone':isCurrent?(hasError?' isErr':' isActive'):'');
   const dot=box('flowDot',ok?'✓':isCurrent&&hasError?'!':String(i+1));
   const node=box(cls,dot,el('span',label));
   node.title=label+(ok?' · 已完成':isCurrent?(hasError?' · 异常/中断':' · 当前阶段'):' · 待完成');
   rail.append(node);
  });
  return rail;
 }
 function flowActiveIndex(t,steps){
  if(t.status==='completed')return -1;
  if(t.status==='drafting')return 0;
  if(t.status==='pending')return 1;
  if(t.status==='executing')return 2;
  if(t.status==='reviewing')return 3;
  if(t.status==='reviewed')return 4;
  return steps.findIndex(([,ok])=>!ok);
 }
 function auditDetails(keyId,logs){
  if(!Array.isArray(logs)||!logs.length)return null;
  const denyCount=logs.filter(e=>e?.decision==='deny').length;
  const wrap=trackDetails(keyId,el('details',el('summary',`边界守卫日志（${logs.length} 条${denyCount?' · 拦截 '+denyCount+' 次':''}）`)));
  wrap.className='subAudit';
  for(const e of logs){
   const item=box('auditEntry '+(e.decision==='deny'?'isDeny':'isAllow'),
    row(badge(e.decision==='deny'?'已拦截':'已放行',e.decision==='deny'?'subFailed':'subDone'),el('b',e.tool||'工具操作'),el('small',stamp(e.at))),
    info((e.reason||'')+(e.summary?' · '+e.summary:'')));
   wrap.append(item);
  }
  return wrap;
 }
 function buildHiveTimeline(t,subtasks,enabledCount,doneCount){
  const leadId=(t.lead||t.actor)[0];
  const reviewerId=t.reviewer[0];
  const liveList=workFeed.events(t);
  const findAt=(type,subId)=>liveList.findLast(ev=>ev.type===type&&(!subId||ev.subtaskId===subId||ev.subId===subId))?.at||0;
  const entries=[];
  const push=item=>entries.push({seq:entries.length+1,...item});
  if(t.plan||t.status==='drafting'){
   const isDrafting=t.status==='drafting'&&!t.plan;
   push({
    who:leadId,whoName:name(leadId),role:'Lead',roleCls:'isLead',
    stateText:isDrafting?'规划中':'已拆解',stateCls:isDrafting?'subExecuting':'subDone',
    tone:isDrafting?'active':'done',
    title:isDrafting?'正在只读审视目录并拆解计划…':`拆解出 ${subtasks.length} 项子任务（启用 ${enabledCount} / 跳过 ${subtasks.length-enabledCount}）`,
    at:t.plannedAt||findAt('draft-ready')||(isDrafting?t.created:0),
    detail:t.plan?box('prose',info(t.plan)):null,
    detailLabel:'查看总体执行方案（哈希 '+String(t.hash||'').slice(0,12)+'…）',
    subId:''
   });
  }
  push({
   who:'user',whoName:'审批锁',role:'Owner',roleCls:'isOwner',
   stateText:t.approved?'已批准':t.status==='pending'?'待批准':'未进入',
   stateCls:t.approved?'subDone':t.status==='pending'?'taskPending':'subPending',
   tone:t.approved?'done':t.status==='pending'?'warn':'pending',
   title:t.approved?`已人工锁定计划哈希 ${String(t.hash||'').slice(0,12)}… 并授权按目录边界执行`:t.status==='pending'?'等待人工核对子任务与范围后点击「批准并启动蜂巢执行」':'尚未到达审批阶段',
   at:t.approvedAt||(typeof t.approved==='number'?t.approved:0),
   detail:null,
   subId:''
  });
  for(const s of subtasks){
   const logs=Array.isArray(s.permissionLog)?s.permissionLog:[];
   const denyCount=logs.filter(e=>e?.decision==='deny').length;
   const firstLine=text=>String(text||'').trim().split(/\r?\n/)[0]?.slice(0,96)||'';
   const [stepText,stepTone]=partState(t,s);
   const summary=s.status==='done'?(firstLine(s.result)||'已完成子任务执行')
    :s.status==='failed'?(firstLine(s.error)||'执行失败')
    :stepText==='已中止'?'本轮已中断，当前项已停止'
    :stepText==='未启动'?'本轮已中断，该项尚未执行'
    :stepText==='等待重试'?'上次尝试未完成，正在等待重试'
    :s.status==='executing'?'正在受控目录边界内执行…'
    :s.status==='skipped'?'已跳过，不参与本轮执行'
    :t.approved?'排队等待执行（按助手与目录边界自动并发/串行）':'已指派，待批准后启动';
   const evType=s.status==='done'?'subtask-done':s.status==='failed'?'subtask-failed':s.status==='executing'?'subtask-started':'';
   const bodyNodes=[
    s.result?box('subResult',info(s.result)):null,
    s.error?box('subError',info('错误：'+s.error)):null,
    box('subPrompt',el('small','执行指令'),info(s.prompt||'')),
    auditDetails(t.id+':stream:'+s.id+':audit',logs)
   ].filter(Boolean);
   push({
    who:s.assignee,whoName:name(s.assignee),role:'Worker',roleCls:'isWorker',
    stateText:stepText,
    stateCls:stepTone==='error'?'subFailed':stepTone==='idle'?'subPending':'sub'+s.status[0].toUpperCase()+s.status.slice(1),
    tone:s.status==='skipped'?'skip':({done:'done',working:'active',error:'err',waiting:'warn'})[stepTone]||'pending',
    title:`${s.id} · ${s.title}`,
    summary,
    scopes:s.scope||['.'],
    attempts:s.attempts||0,
    denyCount,
    at:s.completedAt||findAt(evType,s.id)||s.startedAt||s.updatedAt||0,
    detail:bodyNodes.length?box('subOutBody',...bodyNodes):null,
    detailLabel:s.result?'查看执行输出'+(denyCount?'与拦截日志':''):s.error?'查看失败原因':'查看子任务指令',
    subId:s.id,
    assignee:s.assignee
   });
  }
  if(t.safeMode||(!t.safeMode&&t.error)){
   push({
    who:'',whoName:'Safe Mode',role:'Guard',roleCls:'isGuard',
    stateText:t.safeMode?'熔断暂停':'已中断',stateCls:'subFailed',tone:'err',
    title:t.safeMode?'⚠ Safe Mode 自动熔断暂停':'任务执行中断',
    summary:(t.safeModeReason||t.error||'连续失败达到上限，已保留已完成结果')+(t.safeMode?'（已保留 '+doneCount+' 项完成记录）':''),
    at:findAt('safe-mode')||t.updated||0,
    detail:null,
    subId:''
   });
  }
  if(t.review||t.status==='reviewing'){
   const isRev=t.status==='reviewing'&&!t.review;
   push({
    who:reviewerId,whoName:name(reviewerId),role:'Reviewer',roleCls:'isReviewer',
    stateText:isRev?'复核中':'已复核',stateCls:isRev?'subExecuting':'subDone',
    tone:isRev?'active':'done',
    title:isRev?'正在只读复核全部执行结果…':'只读复核报告已提交',
    summary:isRev?'':String(t.review||'').trim().split(/\r?\n/)[0]?.slice(0,96)||'',
    at:t.reviewedAt||findAt('task-reviewed')||t.reviewStartedAt||0,
    detail:t.review?box('prose',info(t.review)):null,
    detailLabel:'查看完整复核报告',
    subId:''
   });
  }
  if(t.status==='reviewed'||t.status==='completed'){
   push({
    who:'user',whoName:'人工验收',role:'Owner',roleCls:'isOwner',
    stateText:t.status==='completed'?'已完成':'待验收',
    stateCls:t.status==='completed'?'subDone':'taskReviewed',
    tone:t.status==='completed'?'done':'active',
    title:t.status==='completed'?'任务已通过人工验收并归档':'已进入待验收态，请核对复核报告后确认完成',
    at:findAt('task-completed')||t.updated||0,
    detail:null,
    subId:''
   });
  }
  return entries;
 }
 function drawHiveDetail(t){
  const isPending=t.status==='pending';
  const subtasks=Array.isArray(t.subtasks)?t.subtasks:[];
  const team=teamFor(t);
  const {skipped:skippedCount,done:doneCount,failed:failedCount,total:enabledCount}=team;
  const workerIds=(t.workers||[]).map(w=>w[0]);
  if(hiveWorkerFilter&&!workerIds.includes(hiveWorkerFilter))hiveWorkerFilter='';
  const missingExecWorkers=[...new Set(subtasks.filter(s=>s.status!=='skipped').map(s=>s.assignee))].filter(id=>!canExec(id));
  const allowed=isPending&&enabledCount>0&&missingExecWorkers.length===0;
  const progress=Object.assign(el('progress'),{max:Math.max(1,enabledCount),value:doneCount});
  progress.setAttribute('aria-label','启用子任务完成进度');
  const phases=[['拆解计划',!!t.plan],['人工批准',!!t.approved],['分工执行',enabledCount>0&&doneCount===enabledCount],['只读复核',!!t.review||t.status==='reviewed'||t.status==='completed'],['人工验收',t.status==='completed']];
  const flow=phaseFlow(phases,flowActiveIndex(t,phases),t.status==='interrupted'||!!t.safeMode);
  const safeBanner=t.safeMode?box('safeModeBanner',el('b','⚠ Safe Mode 熔断暂停'),info((t.safeModeReason||'连续失败达到 2 次已自动熔断暂停')+'（已完成 '+doneCount+' 项已保留）')):null;
  const fallbackNote=t.fallbackSingleSubtask?info('总控未返回有效分工，本轮按单项计划展示。批准前请核对负责人和范围。'):null;
  const errorNote=!t.safeMode&&t.error?box('safeModeBanner',el('b','任务中断原因'),info(t.error)):null;

  const activeView=hiveViewByTask.get(t.id)||'map';
  const selectedMember=expandedMembers.get(t.id)||'';
  function switchHiveView(view,filter=''){
   hiveViewByTask.set(t.id,view);hiveWorkerFilter=filter;
   draw();
  }
  const teamPanel=activeView==='map'||activeView==='people'?hive.view(t,team,{
   mode:activeView,selected:selectedMember,
   onChoose:id=>{
    expandedMembers.set(t.id,id);draw();
    if(id)detail.querySelector('.workExpansionHead')?.scrollIntoView({block:'nearest'});
   },
   onShowJobs:id=>switchHiveView('board',id)
  }):null;
  const tally=subtasks.length?`已完成 ${doneCount} / ${enabledCount} 项子任务`+
   (skippedCount?' · 已跳过 '+skippedCount:'')+(failedCount?' · 失败 '+failedCount:''):
   t.status==='drafting'?'等待总控分配子任务':'未生成子任务';
  const summaryLine=box('hiveProgressBlock',box('hiveProgressMeta',el('span',tally),el('small',t.dir)),
   enabledCount?progress:null);

  // Filter subtasks by selected Worker seat
  const shownSubtasks=hiveWorkerFilter?subtasks.filter(s=>s.assignee===hiveWorkerFilter):subtasks;
  const grid=box('hiveGrid');
  for(const s of activeView==='board'?shownSubtasks:[]){
   const isSkipped=s.status==='skipped';
   const cardEl=box('subCard status-'+s.status);
   const head=box('subCardHead',
    row(face(s.assignee),box('clip',el('b',s.title),el('small',s.id+' · '+name(s.assignee)))),
    hive.chip(...partState(t,s)));
   const scopeRow=row(...(s.scope||['.']).map(p=>badge('▱ '+p,'scopeChip')),s.attempts>1?badge('尝试 '+s.attempts+'/2','attemptChip'):null);
   cardEl.append(head,scopeRow);
   if(isPending){
    const toggleCb=Object.assign(el('input'),{type:'checkbox',checked:!isSkipped});
    const assigneeSel=select(workerIds.map(id=>[id,name(id)+(canExec(id)?'':'（缺执行）')]),s.assignee);
    assigneeSel.setAttribute('aria-label',s.title+' · 执行助手');
    const applyPatch=async patch=>{
     const updated=await call('updateSubtasks',{id:t.id,batch:t.batch,hash:t.hash,subtasks:[{id:s.id,...patch}]});
     if(updated){
      const idx=items.findIndex(x=>x.id===updated.id);
      if(idx>=0)items[idx]=updated;
      drawBar();draw();
      notice('子任务已调整并重算哈希，请核对后批准执行');
     }
    };
    toggleCb.onchange=()=>applyPatch({skipped:!toggleCb.checked}).catch(e=>{toggleCb.checked=!toggleCb.checked;notice(e.message)});
    assigneeSel.onchange=()=>applyPatch({assignee:assigneeSel.value}).catch(e=>{assigneeSel.value=s.assignee;notice(e.message)});
    cardEl.append(box('subControls',el('label',toggleCb,isSkipped?'已跳过（勾选启用）':'启用执行'),assigneeSel));
   }
   const outBody=box('subOutBody',...[
    s.result?box('subResult',info(s.result)):null,
    s.error?box('subError',info('错误：'+s.error)):null,
    box('subPrompt',el('small','执行指令'),info(s.prompt||''))
   ].filter(Boolean));
   const outDetails=trackDetails(t.id+':'+s.id+':out',el('details',el('summary',s.result?'查看执行输出':s.error?'查看失败原因':'查看子任务指令'),outBody));
   outDetails.className='subFold';
   cardEl.append(outDetails);
   const auditEl=auditDetails(t.id+':'+s.id+':audit',s.permissionLog);
   if(auditEl)cardEl.append(auditEl);
   grid.append(cardEl);
  }
  if(activeView==='board'&&!shownSubtasks.length){
   grid.append(hiveWorkerFilter?empty('该助手暂无子任务','清除筛选可查看其他助手。',btn('显示全部',()=>switchHiveView('board'))):
    info(t.status==='drafting'?'总控正在拆解计划。':'这次没有生成子任务。'));
  }

  // Swarm Collaboration Board (Timeline stream)
  const timelineAll=activeView==='stream'?buildHiveTimeline(t,subtasks,enabledCount,doneCount):[];
  const timelineShown=hiveWorkerFilter?timelineAll.filter(e=>!e.assignee||e.assignee===hiveWorkerFilter):timelineAll;
  const streamBox=box('swarmStream');
  for(const ev of timelineShown){
   const rail=box('swarmRail',box('swarmSeq tone-'+ev.tone,'#'+ev.seq));
   const avatar=ev.who?face(ev.who):box('face swarmGuardFace','!');
   const head=box('swarmHead',
    avatar,
    el('b',ev.whoName),
    badge(ev.role,'swarmRole '+ev.roleCls),
    badge(ev.stateText,ev.stateCls),
    ev.attempts>1?badge('尝试 '+ev.attempts+'/2','attemptChip'):null,
    ev.denyCount?badge('拦截 '+ev.denyCount,'subFailed'):null,
    ev.at?el('small',stamp(ev.at)):null
   );
   const cardBody=box('swarmCard tone-'+ev.tone,head,el('p',ev.title));
   if(ev.summary)cardBody.append(el('small',ev.summary));
   if(ev.scopes?.length)cardBody.append(row(...ev.scopes.map(p=>badge('▱ '+p,'scopeChip'))));
   if(ev.detail){
    const det=trackDetails(t.id+':swarm:'+ev.seq+':'+(ev.subId||'stage'),el('details',el('summary',ev.detailLabel||'查看详情'),ev.detail));
    det.className='subFold';
    cardBody.append(det);
   }
   streamBox.append(box('swarmEntry',rail,cardBody));
  }

  const views=[['map','协作图'],['people','成员'],['board','子任务 · '+subtasks.length],['stream','动态']];
  const viewSwitch=tabs(views,activeView,v=>switchHiveView(v,['board','stream'].includes(v)?hiveWorkerFilter:''));
  for(const [index,button] of [...viewSwitch.children].entries()){
   button.dataset.view=views[index][0];
   button.setAttribute('aria-pressed',String(activeView===button.dataset.view));
   button.prepend(icon(['network','users-round','list-checks','activity'][index]));
  }
  const boardHead=box('hiveBoardHead',row(title('团队分工'),el('small',team.people+' 位助手')),viewSwitch);
  const viewPanel=box('hiveViews',boardHead);
  if(!teamPanel&&workerIds.length){
   const byWorker=select([['','全部执行助手'],...team.workers.map(w=>[w.id,name(w.id)+' · '+w.done+' / '+w.total])],hiveWorkerFilter);
   byWorker.setAttribute('aria-label','按执行助手筛选');
   byWorker.onchange=()=>switchHiveView(activeView,byWorker.value);
   viewPanel.append(box('workFilter',byWorker,hiveWorkerFilter?btn('清除筛选 ×',()=>switchHiveView(activeView),'filterResetBtn'):null));
  }
  const activity=activityFor(t,workFeed.events(t)).filter(e=>!hiveWorkerFilter||!e.worker||e.worker===hiveWorkerFilter);
  const eventLine=e=>box('hiveEvent',icon('activity'),el('small',new Date(e.at).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'})),
   el('span',(e.who?name(e.who)+' · ':'')+e.what));
  if(teamPanel)viewPanel.append(teamPanel);
  if(activeView==='board')viewPanel.append(grid);
  if(activeView==='stream'){
   const records=box('hiveEvents',...activity.map(eventLine));
   if(!activity.length)records.append(info('还没有带时间的任务记录。'));
   viewPanel.append(records,heading('协作白板',badge(timelineShown.length+' 项')),streamBox);
  }else if(activity.length){
   const last=eventLine(activity[0]);last.append(btn('查看动态',()=>switchHiveView('stream',hiveWorkerFilter),'quiet'));viewPanel.append(last);
  }
  if(isPending&&activeView!=='board')viewPanel.append(box('approvalReminder',
   info('批准前请核对计划、每项负责人和目录范围。'),btn('查看与调整分工',()=>switchHiveView('board'))));
  const runBtn=btn('批准并启动蜂巢执行',()=>{
   if(!allowed)return;
   notice('已提交审批弹窗，确认后看板将实时刷新…');
   void call('execute',{id:t.id,hash:t.hash,batch:t.batch}).then(res=>{
    if(res)notice('执行与只读复核结束，请核对结果后验收。',true);
    return refreshTasks();
   }).catch(e=>{
    notice(e.message,true);
    return refreshTasks();
   });
  },'primary');
  const stopBtn=btn('停止',async()=>{await call('stop',{id:t.id,batch:t.batch});notice('已发送停止信号')});
  const completeBtn=btn('确认完成任务',async()=>{await call('complete',{id:t.id,batch:t.batch});await refreshTasks()},'primary');
  const redraftBtn=btn('重新起草',()=>{
   workMode='hive';
   modeTabs.querySelectorAll('button').forEach((b,i)=>b.classList.toggle('active',i===1));
   syncModeForm();
   goal.value=workGoal=t.goal;
   taskRoom=t.roomId||'';
   hiveLead=available.some(p=>p.id===(t.lead||t.actor)[0])?(t.lead||t.actor)[0]:'';
   leadSel.value=hiveLead;
   hiveReviewer=t.reviewer[0]===(t.lead||t.actor)[0]?'':(available.some(p=>p.id===t.reviewer[0])?t.reviewer[0]:'');
   hiveRevSel.value=hiveReviewer;
   hiveWorkers.clear();
   for(const w of t.workers||[])if(available.some(p=>p.id===w[0]))hiveWorkers.add(w[0]);
   drawWorkerPicker();
   showForm();
   notice('已填入蜂巢配置，请重新选择目录并拆解计划。');
  });
  const lockReason=enabledCount===0?'至少保留 1 个启用子任务':missingExecWorkers.length?'请先核验执行能力：'+missingExecWorkers.map(name).join('、'):!isPending?'当前状态不可启动':'';
  detail.append(...[
   box('hiveHeadline',hive.hero(t,team,toggleWideBtn(),openDetails.has(t.id+':goal'),
    expanded=>expanded?openDetails.add(t.id+':goal'):openDetails.delete(t.id+':goal')),flow),
   safeBanner,errorNote,fallbackNote,summaryLine,
   viewPanel,
   t.plan?trackDetails(t.id+':plan',el('details',el('summary','查看总体执行方案（哈希 '+String(t.hash||'').slice(0,12)+'…）'),box('prose',info(t.plan)))):null,
   t.review?box('prose',title(team.selfCheck?'只读复核报告 · 含本人自查':'只读复核报告'),info(t.review)):null,
   box('bottom',
    running(t)?stopBtn:t.status==='reviewed'?completeBtn:locked(runBtn,lockReason),
    locked(redraftBtn,running(t)&&'请先停止'),
    locked(btn('删除任务',()=>del(t),'danger'),running(t)&&'请先停止'))
  ].filter(Boolean));
 }
 function draw(keepUnchanged=false){
  const oldTop=list.scrollTop,was=detail.dataset.task;
  const priorFocus=detail.contains(document.activeElement)?document.activeElement:null;
  const focusMember=priorFocus?.dataset?.member,focusView=priorFocus?.dataset?.view;
  const priorScroll=$('main').scrollTop;
  const eventScroll=detail.querySelector('.hiveEvents')?.scrollTop||0;
  const focusedFold=priorFocus?.closest('details')?.dataset.fold;
  const focusedFilter=priorFocus?.matches('.workFilter select');
  drawBar();
  const rows=items.filter(filters[taskTab]),t=rows.find(r=>r.id===selected)||rows[0];
  if(!t||selected!==t.id){wideBoard=false;hiveWorkerFilter='';syncWide()}
  if(t){
   selected=t.id;
  }
  list.replaceChildren();
  for(const x of rows){
   const group=x.mode==='hive'?teamFor(x):null;
   const rowMenu=moreMenu([
    {label:'查看详情',icon:'◎',action:()=>choose(x)},
    {separator:true},
    {label:'删除任务',icon:'✕',danger:true,disabled:running(x),title:running(x)?'请先停止任务':'删除任务记录',action:()=>del(x)}
   ],{title:'任务操作'});
   const folder=el('span',x.dir.split(/[\\/]/).filter(Boolean).at(-1)||x.dir);
   folder.title=x.dir;
   const metaRow=box('taskMetaRow',
    face((x.lead||x.actor)[0]),
    el('b',name((x.lead||x.actor)[0])),
    group?badge(group.total?'蜂巢 · '+group.done+' / '+group.total:'蜂巢','hiveBadge'):null,
    rowMenu,
    box('taskLocation',icon('folder'),folder,el('small',stamp(x.updated||x.approved)))
   );
   const open=btn(x.goal,()=>choose(x),'taskOpen');
   open.title=x.goal;open.setAttribute('aria-pressed',String(t===x));
   const b=card(box('taskRowHead',open,hive.chip(...taskState(x))),metaRow);
   b.className='taskRow '+(t===x?'chosen':'');b.onclick=e=>{if(!e.target.closest('button'))choose(x)};list.append(b)
  }
  list.scrollTop=oldTop;
  if(keepUnchanged&&t&&was===t.id)return;
  detail.replaceChildren();
  detail.dataset.task=t?.id||'';
  detail.classList.toggle('isHive',t?.mode==='hive');
  if(!t){
   list.append(empty('暂无匹配任务','起草后可在此跟踪进度。',btn('新建任务',showForm)));
   detail.append(empty('等待选择任务','确认具体计划后才可实施。'),phaseFlow(['起草','审阅批准','执行','复核','验收'].map(s=>[s,false]),-1));return}
  if(t.mode==='hive'){
   drawHiveDetail(t);
   if(was===t.id){
    const events=detail.querySelector('.hiveEvents');
    if(events&&eventScroll)events.scrollTop=eventScroll;
    if(focusedFold)[...detail.querySelectorAll('details')].find(d=>d.dataset.fold===focusedFold)?.querySelector('summary')?.focus({preventScroll:true});
    if(focusedFilter)detail.querySelector('.workFilter select')?.focus({preventScroll:true});
    if(focusMember||focusView)[...detail.querySelectorAll('[data-member],[data-view]')].find(b=>
     focusMember?b.dataset.member===focusMember:b.dataset.view===focusView)?.focus({preventScroll:true});
    if(out.isConnected)$('main').scrollTop=priorScroll;
   }
   return
  }
  const action=(label,op,cls)=>btn(label,async()=>{
   if(op==='execute'){
    notice('已提交审批弹窗，确认后开始执行…');
    void call(op,{id:t.id,hash:t.hash,batch:t.batch}).then(res=>{if(res)notice('任务执行与审阅完成',true);return refreshTasks()}).catch(e=>{notice(e.message,true);return refreshTasks()});
    return;
   }
   await call(op,{id:t.id,hash:t.hash,batch:t.batch});await refreshTasks();
  },cls);
  const phases=[['起草',!!t.plan],['审阅批准',!!t.approved],['执行',!!t.result],['复核',!!t.review],['验收',t.status==='completed']];
  const progress=Object.assign(el('progress'),{max:5,value:phases.filter(x=>x[1]).length});
  const allowed=t.status==='pending'&&canExec(t.actor[0]);
  const auditEl=auditDetails(t.id+':single:audit',t.permissionLog);
  detail.append(...[heading(t.goal,badge(status[t.status],taskStatusCls(t.status)),toggleWideBtn()),
   box('taskDirNote',el('b','目标目录'),el('span',t.dir)),
   phaseFlow(phases,flowActiveIndex(t,phases),t.status==='interrupted'),
   box('hiveProgressBlock',box('hiveProgressMeta',el('span',`阶段进度 ${phases.filter(x=>x[1]).length} / 5`),badge(name(t.actor[0]),'roleChip')),progress),
   ...[['具体计划',t.plan],['实施记录',t.result],['审阅记录',t.review]].filter(x=>x[1]).map(([s,v])=>box('prose',title(s),info(v))),
   auditEl,
   box('bottom',running(t)?action('停止','stop'):t.status==='reviewed'?action('确认完成任务','complete','primary'):locked(action('确认执行','execute','primary'),!allowed&&'需待确认计划及已核验的执行能力'),
   locked(btn('重新起草',()=>{workMode='single';modeTabs.querySelectorAll('button').forEach((b,i)=>b.classList.toggle('active',i===0));syncModeForm();goal.value=workGoal=t.goal;taskRoom=t.roomId||'';actor.value=available.some(p=>p.id===t.actor[0])?t.actor[0]:'';reviewer.value=t.actor[0]===t.reviewer[0]?'':t.reviewer[0];showForm();notice('已填入原目标，请重新选择目录并起草。')}),running(t)&&'请先停止'),locked(btn('删除任务',()=>del(t),'danger'),running(t)&&'请先停止'))].filter(Boolean))
 }
 async function refreshTasks(){
  if(refreshing){refreshPending=true;return}
  refreshing=true;
  try{
   const latest=await call('list');
   if(generation!==tasksGeneration||!out.isConnected||refreshPending)return;
   const before=items.find(t=>t.id===selected),after=latest.find(t=>t.id===selected);
   const unchanged=!!before&&!!after&&JSON.stringify(before)===JSON.stringify(after);
   items=latest;
   draw(unchanged);
  }catch(error){if(generation===tasksGeneration)notice('任务同步失败 · '+error.message)}
  finally{
   refreshing=false;
   if(refreshPending){refreshPending=false;void refreshTasks()}
  }
 }
 const handoffCard=card();
 handoffCard.className='handoffBox';
 function drawHandoffs(){
  handoffCard.hidden=!handoffs.length;
  if(!handoffs.length){handoffCard.replaceChildren();return}
  handoffCard.replaceChildren(
   heading('⇄　外部投递待确认（handoff · '+handoffs.length+'）',btn('↻ 扫描',async()=>{handoffs=await request('handoff','scan').catch(()=>handoffs);drawHandoffs()})),
   ...handoffs.map(h=>{
    const isDrafted=h.state==='drafted'&&h.taskId;
    const actions=box('handoffActs',...[
     isDrafted
      ?btn('查看草稿任务',()=>{taskTab='all';selected=h.taskId;hiveWorkerFilter='';draw()})
      :btn('载入并只读起草',async()=>{
       const res=await request('handoff','draft',{id:h.id});
       if(res?.task){selected=res.task.id;taskTab='all';wideBoard=false;hiveWorkerFilter='';syncWide()}
       await Promise.all([refreshTasks(),refreshHandoffs()]);
       notice('已只读起草外部投递单，请确认计划后再启动执行',true);
      },'primary'),
     btn('忽略归档',()=>ask('忽略该外部投递单？',(h.title||h.goal)+' · 将归档至 handoff/done/ 且不会执行。',async()=>{
      await request('handoff','ignore',{id:h.id});
      await refreshHandoffs();
      notice('已忽略并归档至 handoff/done/');
     },'确认忽略'),'quiet'),
    ].filter(Boolean));
    const bodyCol=box('handoffBody',
     row(badge(h.mode==='hive'?'蜂巢 Hive':'单人','hiveBadge'),badge(isDrafted?'已起草待批':'待确认',isDrafted?'subDone':'taskPending'),el('b',h.title||h.goal.slice(0,48)),el('small',h.source||'external')),
     info(h.goal),
     h.dir?el('small','目标目录 · '+h.dir):null);
    return box('handoffItem',bodyCol,actions);
   })
  );
 }
 async function refreshHandoffs(){
  try{
   const latest=await request('handoff','list');
   if(generation!==tasksGeneration||!out.isConnected)return;
   handoffs=Array.isArray(latest)?latest:[];
   drawHandoffs();
  }catch{}
 }
 drawHandoffs();
 let workTimer;
 const scheduleRefresh=()=>{
  if(generation!==tasksGeneration||!out.isConnected||workTimer)return;
  workTimer=setTimeout(()=>{workTimer=null;if(generation===tasksGeneration)void refreshTasks()},65);
 };
 const unsubscribeWork=workFeed.onSignal(ev=>{
  if(ev.type==='safe-mode')notice('蜂巢已熔断暂停，请查看任务详情。',true);
  scheduleRefresh();
 });
 // Compare with the mounted full record as well as listening to live signals. This
 // covers page changes during a lookup and reconnection after dropped notifications.
 const unsubscribeSnapshot=workFeed.watch((snapshots,failed)=>{
  if(!failed&&workFeed.ready&&(snapshots.length!==items.length||
    snapshots.some((s,i)=>s.id!==items[i]?.id||s.updated!==items[i]?.updated||s.batch!==items[i]?.batch)))scheduleRefresh();
 });
 const unsubscribeHandoff=api.onHandoff?.(()=>{
  if(generation!==tasksGeneration||!out.isConnected)return;
  void refreshHandoffs();
 });
 dispose=()=>{clearTimeout(workTimer);unsubscribeWork();unsubscribeSnapshot();unsubscribeHandoff?.()};
 const top=box('taskToolbar',box('taskToolbarTitle',el('h1','任务中心'),el('small','本机任务与已接管的协作')),
  row(btn('刷新任务',()=>{void workFeed.refresh();void refreshTasks();void refreshHandoffs()}),formToggle));
 out.append(top,handoffCard,form,splitBox);
 draw();
 out.afterMount=()=>{
  if(member)detail.querySelector('.workExpansionHead')?.scrollIntoView({block:'nearest'});
  const snapshot=workFeed.rows;
  if(workFeed.ready&&!workFeed.error&&(items.length!==snapshot.length||
    items.some((t,i)=>snapshot[i]?.id!==t.id||snapshot[i]?.updated!==t.updated)))scheduleRefresh();
 };
}
async function render(r,id,member){
 if(r==='lounge'&&route===r&&!id&&$('section.lounge:not([inert]) .chatBody .messages'))return;
 closeActiveMenu(false);
 for(const d of document.querySelectorAll('dialog'))d.remove();
 const token=++generation;dispose?.();dispose=null;
 const previous=$('section');
 previous.inert=true;
 try{
 route=r;key=id;
 monitor.close();
 const nav=$('nav');nav.replaceChildren();
 Object.keys(pages).forEach((k,i)=>{
  if(i===0||i===4)nav.append(el('small',i?'常用':'核心空间'));
  const text=k==='tasks'?'任务中心':pages[k];
  const b=btn('',()=>go(k,''),k===r?'active':'');
  b.append(icon(icons[k]),el('span',text));b.dataset.route=k;
  b.title=text;b.setAttribute('aria-label',text);
  if(k===r)b.setAttribute('aria-current','page');
  nav.append(b);
 });
 const header=$('#crumb');header.replaceChildren(icon(icons[r]),el('b',r==='tasks'?'任务中心':pages[r]));
 if(r==='soul'&&id)header.replaceChildren(link('私人藏书室','soul'),icon('chevron-right'),el('b',id==='new'?'添加助手':'助手档案'));
 if(r==='extensions'&&id)header.replaceChildren(link('扩展与服务','extensions'),icon('chevron-right'),el('b',id==='qq'||id==='qq-config'?'QQ Connector':id==='rpg'?'跑团扩展':id==='import'?'导入 DIY 扩展':id==='models'?'适配器与模型':'扩展详情'));
 if(!$('aside .themeButton'))$('footer').before(btn('',()=>{
  localStorage.theme=localStorage.theme==='snow'?'night':'snow';theme()
 },'themeButton'));
 theme();
 const out=el('section');out.className=r;
 const next=await api.getState();
 if(generation!==token)return;
 state=next;setAssistantIdentities({},state.profiles);
 const connected=state.service==='connected';
 $('footer').replaceChildren(box('serviceDot'+(connected?' connected':'')),el('span',connected?'本机 Bridge 已连接':'Bridge 未连接'),icon('signal'));
 watchWork();monitor.update();
 if(['bridge','soul'].includes(r))await profileView(out);
 else if(r==='settings')settingsPage(out);
 else if(r==='tasks')await tasks(out,member);
 else await ({extensions,lounge,memory,inbox,knowledge})[r](out);
 if(generation!==token)return;
 for(const h of out.querySelectorAll('.hero:not(:has(.bridgeLandscape))'))h.prepend(landscape(r));
 syncConnections(out);
 previous.replaceWith(out);
 theme();
 $('main').scrollTop=0;
 out.afterMount?.();
 }catch(error){
  if(generation!==token)return;
  const failure=el('section',card(title('页面未能加载'),info(error.message),btn('重新加载',()=>go(r,id))));
  $('section').replaceWith(failure);
 }
}
go();

