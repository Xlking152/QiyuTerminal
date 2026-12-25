import {icon} from './terminal-icons.mjs';
import {loadRpgState,saveRpgState} from './rpg-store.mjs';

const built=[
 ['qq','QQ Connector','Connector','OneBot v11 · WS','messages-square','管理助手账号、群聊、发言权限与消息归档。'],
 ['rpg','跑团扩展','Activity','MCP','dices','管理战役、角色卡、先攻与大厅房间。'],
 ['movie','观影扩展','Activity','HTTP','film','影视内容管理与观影进度记录。'],
 ['game','GameAssistant','Capability','CLI','gamepad-2','游戏识别与辅助工具集成。']
];
let current='';
export function showCatalog(out,{catalog,all,qq,input,importing,state,plugins,ext,openQq,
 el,box,btn,link,go,card,hero,heading,info,badge,row,modal,ask,locked,tabs,name,face,chip}){
 const rpg=catalog.includes('rpg')?loadRpgState():null;
 const entries=[
  ...built.filter(([id])=>catalog.includes(id)).map(def=>({def})),
  ...all.map(m=>({m,def:[m.id,m.name,m.type,'WS','blocks',m.endpoint]}))
 ];
 const add=()=>modal('添加扩展',
  ...built.filter(([id])=>!catalog.includes(id)).map(([id,t])=>btn('＋ '+t,async()=>{
   await plugins('restore',{id,confirm:true});current=id;await go('extensions','')
  })),btn('导入 DIY 扩展',()=>input.click(),'primary'));
 const remove=(id,t,m)=>ask('删除 '+t+'？','停止服务并移除本机配置与注册项。保留独立档案和历史归档。',async()=>{
  if(m)await ext('uninstall',m);else await plugins('remove',{id,confirm:true});
  await go('extensions','')
 });
 const stateFor=({def:[id],m})=>{
  if(m)return m.running?['已连接','done']:['未连接','idle'];
  if(id==='qq')return !qq?['状态未知','error']:qq.enabled?['已启用','done']:['未启用','idle'];
  if(id==='rpg')return rpg.session.running?['已开启','done']:['已暂停','idle'];
  return ['待接入','idle'];
 };
 const list=box('pluginList'),pane=card();pane.className='pluginPane';
 const metric=(label,v)=>box('pluginMetric',el('small',label),el('b',String(v)));
 const fact=(label,v)=>box('pluginFact',el('small',label),el('span',String(v)));
 const mark=(glyph)=>box('pluginGlyph '+glyph,icon(glyph));
 const service=(glyph,t,desc,to,id='')=>{
  const b=btn('',()=>go(to,id),'serviceLink');
  b.append(mark(glyph),box('clip',el('b',t),el('small',desc)),icon('chevron-right'));
  return b;
 };
 function qqPreview(){
  if(!qq){pane.append(info('暂时无法读取账号状态，请刷新或进入管理页重试。'));return}
  const online=qq.accounts.filter(a=>a.online).length;
  const area=box('pluginScope');
  function view(key){
   area.replaceChildren();
   if(key==='accounts'){
    for(const a of qq.accounts){
     const label=a.warning?'待核对':a.online?'已登录':a.running?'连接中':'未登录';
     const tone=a.warning?'waiting':a.online?'done':a.running?'working':'idle';
     area.append(box('pluginAgent',face(a.id),box('clip',el('b',name(a.id)),
      el('small',a.roster?'已核对 '+a.roster.length+' 个群':'入群情况待核对')),chip(label,tone)));
    }
    if(!qq.accounts.length)area.append(info('暂无已配置账号，在管理页添加助手 QQ。'));
   }else if(key==='groups'){
    for(const g of qq.groups){
     const blocked=!qq.groupsAllow.includes(g.id)||qq.groupsDeny.includes(g.id);
     area.append(box('pluginAgent',mark('users-round'),box('clip',el('b',g.name),el('small',
      blocked?'群未放行':g.muted?'群已静音':'已设发言助手 '+g.speakers.length+' 位')),btn('分群设置',()=>openQq(g.id))));
    }
    if(!qq.groups.length)area.append(info('还没有添加群聊。'));
   }else{
    area.append(fact('最高权限账号',qq.owner?'已绑定':'未绑定'),fact('私聊范围','仅限本人'),
     fact('全局静音',qq.muted?'已开启':'已关闭'),fact('协议端',qq.runtimePath?'已配置':'未配置'),
     btn('查看名单与归档',()=>openQq(null,true)));
   }
  }
  pane.append(box('pluginMetrics',metric('已登录账号',online+' / '+qq.accounts.length),
    metric('管理的群聊',qq.groups.length),metric('已静音的群聊',qq.groups.filter(g=>g.muted).length)),
    tabs([['accounts','助手账号'],['groups','群聊'],['access','权限与归档']],'accounts',view),area);
  view('accounts');
 }
 function show(entry){
  const {def:[id,t,type,protocol,glyph,desc],m}=entry;
  current=id;
  for(const [index,b] of [...list.children].entries()){
   const chosen=entries[index]===entry;
   b.classList.toggle('active',chosen);b.setAttribute('aria-pressed',String(chosen));
  }
  const ready=id==='qq'||id==='rpg'||!!m;
  const enabled=m?m.running:id==='rpg'?rpg.session.running:id==='qq'&&qq?.enabled;
  const manage=()=>ready?go('extensions',id):modal(t,info(desc),info(protocol+' · 待接入，当前没有运行实例。'),btn('导入 DIY 扩展',()=>input.click()));
  async function toggle(){
   if(m){if(!m.running)return manage();await ext('disable',m)}
   else if(id==='qq')await plugins('toggle');
   else if(id==='rpg'){const d=loadRpgState();d.session.running=!d.session.running;saveRpgState(d)}
   else return;
   await go('extensions','');
  }
  const actions=row(btn(ready?m?'管理连接':'管理':'查看说明',manage,'primary'),
   id==='qq'?btn('配置',()=>openQq(null,true)):null,
   m&&!enabled?null:locked(btn(enabled?'停用':'启用',toggle),!ready?'待接入':id==='qq'&&!qq?'请先核对插件状态':''));
  pane.replaceChildren(box('pluginPaneHead',mark(glyph),box('clip',row(el('h2',t),chip(...stateFor(entry))),
   row(badge(type),badge(protocol),m?badge(m.version):null)),actions),info(desc));
  if(m){
   pane.append(box('pluginMetrics',metric('声明的工具',m.capabilities.length),metric('声明的权限',m.permissions.length),
    metric('连接状态',m.running?'已连接':'未连接')),heading('能力与权限'),
    fact('工具',m.capabilities.join('、')||'无'),fact('权限',m.permissions.join('、')||'无'),
    info(m.running?'按已批准的范围使用。可在管理页调用工具或停用连接。':'登记仅保存本机声明，连接前需要单独授权。'));
  }else if(id==='qq')qqPreview();
  else if(id==='rpg'){
   const s=rpg.session,campaign=rpg.campaigns.find(c=>c.id===s.campaignId);
   pane.append(box('pluginMetrics',metric('战役',rpg.campaigns.length),metric('角色卡',rpg.cards.length),
    metric('当前回合',s.round)),heading('当前战局'),fact('战役',campaign?.title||'未选择'),
    fact('数据来源',s.mode==='demo'?'本地演示':s.mode==='offline'?'本地战局':'本地战局与 MCP 配置'),fact('房间',s.boundRoomId?'已绑定':'未绑定'),
    row(link('打开跑团工作台','extensions','rpg'),link('进入大厅','lounge')));
  }else pane.append(box('pluginNotice',icon('info'),info('尚无可用实例，当前只保留扩展入口。')),
    btn('导入 DIY 扩展',()=>input.click()));
  pane.append(box('pluginPaneFoot',el('small',m?'本地登记的扩展':'内置扩展'),btn('删除',()=>remove(id,t,m),'danger')));
 }
 for(const entry of entries){
  const {def:[,t,type,,glyph]}=entry;
  const item=btn('',()=>show(entry),'pluginItem');
  item.append(mark(glyph),box('clip',el('b',t),el('small',type)),chip(...stateFor(entry)));
  list.append(item);
 }
 if(entries.length)show(entries.find(x=>x.def[0]===current)||entries[0]);
 else pane.append(heading('还没有扩展'),info('可从内置列表添加，或导入本机声明。'),btn('添加扩展',add,'primary'));
 const system=box('systemLinks',
  service('waypoints','Qiyu Bridge',state.service==='connected'?'本机通信已连接':'本机通信未连接','bridge'),
  service('brain','本地记忆服务','按档案检索与管理记忆','memory'),
  service('blocks','扩展宿主','适配器与模型','extensions','models'));
 out.replaceChildren(hero('扩展与服务',entries.length+' 个扩展 · '+entries.filter(e=>stateFor(e)[1]==='done').length+' 个已启用或连接',
  btn('刷新',()=>go()),btn('导入 DIY 扩展',()=>input.click()),btn('＋ 添加扩展',add,'primary')),input,
  box('pluginBrowser',box('pluginRail',heading('扩展插件',badge(String(entries.length))),list),pane),
  heading('核心服务'),system);
 if(importing)out.querySelector('.pluginBrowser').before(info('导入 .qiyuext 或 JSON 声明，登记 chat 能力后可作为助手适配器。'));
}
