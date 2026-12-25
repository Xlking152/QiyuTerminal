import {nativeEngine,artIntent} from '../image-intent.mjs';
import {qqArtIntent,qqArt,qqEngineAllowed} from './qq-art.mjs';
import {runtimePool,inspectRuntime,freePort,validPort} from './qq-runtime.mjs';
import {episodes,initEpisodes,splitReply,prune} from '../memory-broker/episodes.mjs';
import {qqProfile,qqGroupMessage,qqPrivateMessage} from '../memory-broker/qq-profile.mjs';
import {defaultLock,qqLock} from './qq-lock.mjs';
import {OneBotBot} from '../onebot.mjs';
import {requireOk as check} from '../extension-contracts.mjs';
import {publicText} from '../providers/telemetry.mjs';
import {chatWorkspaceDir,resetNativeThread} from '../native-lounge.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,randomInt} from 'node:crypto';

const valid=x=>typeof x==='string'&&/^[1-9]\d{4,14}$/.test(x);
const sec=ms=>(ms/1000).toFixed(1)+'s';
function timingTag(result){
 const t=result?.timings;
 if(!t||!Number.isFinite(t.totalMs))return '';
 const mode=t.reusedProcess?(t.reusedThread?'热连接/热线程':'热连接/新线程'):'冷启动';
 const prep=(t.readyMs||0)+(t.accountMs||0)+(t.threadMs||0)+(t.quotaMs||0);
 return '，耗时 '+sec(t.totalMs)+'（'+mode+' · 准备 '+sec(prep)+' · 模型 '+sec(t.modelMs||0)+'）';
}
const lists=['groupsAllow','groupsDeny','usersAllow','usersDeny'];
const privacyLevels={private:'私密 / 工作群（严格单群隔离）',standard:'普通群 · 仅本群独立',public:'普通群 · 共享公开群记忆'};
const defaults=()=>({toolLock:defaultLock(),enabled:false,muted:false,owner:'',accounts:[],groups:[],groupsAllow:[],groupsDeny:[],usersAllow:[],usersDeny:[]});
const policy=()=>({speakers:[],interval:0,skip:true,mention:true,directOwner:false,cooldown:3,gate:false,start:'23:00',end:'08:00',mirror:false,muted:false,privacy:'standard'});
const allowDirectOwner=g=>g.privacy==='private'&&g.directOwner!==false;
export function closed(g,now=new Date()){
 const time=now.toTimeString().slice(0,5);
 return g.gate&&(g.start<g.end?time>=g.start&&time<g.end:time>=g.start||time<g.end)
}
const CODE_TTL_MS=10*60*1000;
function parseOwnerTaskCommand(rawText){
 const text=String(rawText??'').trim();
 if(!text)return null;
 if(/^\/task\s+status$/i.test(text))return {kind:'status'};
 const draftMatch=/^\/(task|hive)\s+([\s\S]+)$/i.exec(text);
 if(draftMatch){
  const mode=draftMatch[1].toLowerCase()==='hive'?'hive':'single';
  let rest=draftMatch[2].trim();
  let dir='';
  const dirQuoted=/(?:^|\s)--dir\s+(?:"([^"]+)"|'([^']+)')(?=\s|$)/.exec(rest);
  if(dirQuoted){
   dir=(dirQuoted[1]||dirQuoted[2]||'').trim();
   rest=rest.replace(dirQuoted[0],' ').trim();
  }else{
   const dirPlain=/(?:^|\s)--dir\s+(\S+)(?=\s|$)/.exec(rest);
   if(dirPlain){
    dir=dirPlain[1].trim();
    rest=rest.replace(dirPlain[0],' ').trim();
   }
  }
  if(!rest)return {kind:'invalid',message:'请在 /'+draftMatch[1].toLowerCase()+' 后填写任务目标'};
  return {kind:'draft',mode,goal:rest.slice(0,4000),dir};
 }
 const okMatch=/^(?:\/ok|确认)\s+(\d{6})$/i.exec(text);
 if(okMatch)return {kind:'ok',code:okMatch[1]};
 if(/^\/ok(?:\s|$)/i.test(text))return {kind:'invalid',message:'短码格式无效，请输入 /ok <6位数字短码>'};
 const cancelMatch=/^\/cancel\s+(\d{6})$/i.exec(text);
 if(cancelMatch)return {kind:'cancel',code:cancelMatch[1]};
 if(/^\/cancel(?:\s|$)/i.test(text))return {kind:'invalid',message:'短码格式无效，请输入 /cancel <6位数字短码>'};
 return null;
}

export function pluginCenter(host,agents,Bot=OneBotBot,emit=()=>{},{work=null,now=Date.now}={}){
 const lock=qqLock(agents.root,emit);
 const {db}=host,ns='connector.qq',initial=['qq','rpg','movie','game'];
 let installed=host.read('core','catalog')??initial.slice(),q=host.read(ns,'matrix')??defaults();
 q.toolLock??=defaultLock();
 db.exec(`CREATE TABLE IF NOT EXISTS qq_archive(id TEXT PRIMARY KEY,g TEXT,u TEXT,t INTEGER,body TEXT,bot INTEGER);
 CREATE INDEX IF NOT EXISTS qq_time ON qq_archive(g,t);
 DELETE FROM state WHERE id='connector.qq' AND k IN ('config','log')`);
 for(const a of q.accounts)if(!a.webPort)a.webPort=freePort(q.accounts);
 for(const g of q.groups){
  if(!Object.hasOwn(privacyLevels,g.privacy))g.privacy='standard';
  if(typeof g.directOwner!=='boolean')g.directOwner=g.privacy==='private';
 }
 const runtime=runtimePool(agents.root,id=>{disconnect(id);tokens.delete(id)});
 initEpisodes(db);
 function journal(g,a,profile,input,sharedRooms=[],allowExtract=true){
  return episodes(db,{channel:'qq',room:g.id,profile:a.id,identity:profile.episodeScope,sharedRooms,allowExtract},input)
 }
 function forget(room=null,profile=null){
  const where=room===null?"channel IN ('qq','qq-private')":"channel='qq' AND room=?";
  const args=room===null?[profile,profile]:[room,profile,profile];
  for(const table of ['chat_episodes','episode_off'])
   db.prepare('DELETE FROM '+table+' WHERE '+where+' AND (? IS NULL OR profile=?)').run(...args)
 }
 const clients=new Map(),tokens=new Map(),rosters=new Map(),active=new Map(),last=new Map(),live=[],next=new Map(),pending=new Map(),groupSeen=new Map(),pendingCodes=new Map();
 const pruneCodes=()=>{const ts=now();for(const [k,v] of pendingCodes)if(ts>v.expiresAt)pendingCodes.delete(k)};
 function issueCode({ownerQq,taskId,batch,hash}){
  pruneCodes();
  let code='';
  for(let i=0;i<20;i++){
   const candidate=String(randomInt(0,1000000)).padStart(6,'0');
   if(!pendingCodes.has(candidate)){code=candidate;break}
  }
  if(!code)throw new Error('生成确认短码失败，请重试');
  pendingCodes.set(code,{code,ownerQq,taskId,batch,hash,expiresAt:now()+CODE_TTL_MS});
  return code;
 }
 function resolveRemoteDir(requested){
  const candidate=requested||agents.config?.()?.workspace||'';
  check(candidate&&path.isAbsolute(candidate),'请先配置默认工作目录或使用 --dir <绝对路径>');
  const resolved=fs.realpathSync.native(candidate);
  check(fs.statSync(resolved).isDirectory(),'目标目录不存在或不是文件夹');
  return resolved;
 }
 async function sendTaskReply(target,text){
  const client=target.client||clients.get(target.a?.id);
  if(!client||!target.a)return;
  const canSend=()=>q.enabled&&!q.muted&&valid(q.owner)&&clients.get(target.a.id)===client&&online(target.a.id)
   &&(!target.groupId||(group(target.groupId)?.privacy==='private'&&open(group(target.groupId),q.owner)));
  if(!canSend())return;
  const body=String(text||'').slice(0,1600);
  if(!body)return;
  await client.send({...(target.groupId?{groupId:target.groupId}:{userId:target.userId}),text:body,canSend}).catch(()=>{});
 }
 async function handleOwnerTaskCommand(cmd,target,u){
  if(!work||!valid(q.owner)||u!==q.owner||q.usersDeny.includes(u))return;
  if(target.groupId&&group(target.groupId)?.privacy!=='private')return;
  const scopeLabel=target.groupId?('群 '+target.groupId):'私聊';
  if(cmd.kind==='invalid'){await sendTaskReply(target,cmd.message);return}
  if(cmd.kind==='status'){
   try{
    const list=(await work({operation:'list'})).slice(0,3);
    if(!list.length){await sendTaskReply(target,'当前暂无本机任务记录。');return}
    const statusMap={pending:'待确认',reviewed:'待验收',completed:'已完成',drafting:'起草中',executing:'实施中',reviewing:'审阅中',interrupted:'已中断'};
    const lines=list.map((t,i)=>`${i+1}. [${t.mode==='hive'?'Hive':'单人'} · ${statusMap[t.status]||t.status}${t.safeMode?' · Safe Mode':''}] ${String(t.goal||'').slice(0,48)}`);
    await sendTaskReply(target,'最近任务状态：\n'+lines.join('\n'));
   }catch(e){
    await sendTaskReply(target,'查询任务状态失败：'+(publicText(e?.message,140)||'未知错误'));
   }
   return;
  }
  if(cmd.kind==='cancel'){
   pruneCodes();
   const entry=pendingCodes.get(cmd.code);
   if(!entry||entry.ownerQq!==u){await sendTaskReply(target,'未找到有效的待批短码。');return}
   pendingCodes.delete(cmd.code);
   try{await work({operation:'stop',id:entry.taskId})}catch{}
   try{
    const current=(await work({operation:'list'})).find(t=>t.id===entry.taskId);
    if(current?.status==='pending'&&current.batch===entry.batch){
     await work({operation:'delete',id:current.id,batch:current.batch,status:'pending',confirm:true});
    }
   }catch{}
   log(scopeLabel+' · 主人已作废待批短码并取消任务');
   await sendTaskReply(target,'已作废短码并取消对应待批任务。');
   return;
  }
  if(cmd.kind==='draft'){
   let dir;
   try{dir=resolveRemoteDir(cmd.dir)}catch(e){await sendTaskReply(target,'目录校验失败：'+(publicText(e?.message,140)||'目录无效'));return}
   const verifiedRead=agents.ids().filter(id=>agents.active(id)&&agents.checks.get(id)?.capabilities.includes('read'));
   const verifiedExec=agents.ids().filter(id=>agents.active(id)&&agents.checks.get(id)?.capabilities.includes('execute'));
   if(!verifiedRead.length){await sendTaskReply(target,'暂无已核验工作能力的助手，请先在终端完成连接测试。');return}
   await sendTaskReply(target,`已收到${cmd.mode==='hive'?'蜂巢（Hive）':'单人'}任务，正在只读起草计划…\n目录：${dir}`);
   try{
    let req;
    if(cmd.mode==='hive'){
     const lead=verifiedRead.includes(target.a.id)?target.a.id:verifiedRead[0];
     const workers=(verifiedExec.length?verifiedExec:verifiedRead).slice(0,3);
     const reviewer=verifiedRead.find(id=>id!==lead)||lead;
     req={operation:'draft',mode:'hive',actor:lead,lead,workers,reviewer,goal:cmd.goal,dir};
    }else{
     const actor=verifiedRead.includes(target.a.id)?target.a.id:(verifiedExec[0]||verifiedRead[0]);
     req={operation:'draft',mode:'single',actor,reviewer:'',goal:cmd.goal,dir};
    }
    const task=await work(req);
    const code=issueCode({ownerQq:u,taskId:task.id,batch:task.batch,hash:task.hash});
    const subSummary=task.mode==='hive'&&Array.isArray(task.subtasks)
     ?'\n子任务（'+task.subtasks.length+'）：'+task.subtasks.slice(0,4).map(s=>s.title).join(' / ')+(task.subtasks.length>4?'…':'')
     :'';
    const planExcerpt=String(task.plan||'').replace(/\s+/g,' ').slice(0,420);
    log(scopeLabel+' · 主人远程派活已起草（'+(task.mode==='hive'?'Hive':'单人')+'，等待 6 位短码确认）');
    await sendTaskReply(target,[
     `【待确认计划 · ${task.mode==='hive'?'蜂巢 Hive':'单人'}】`,
     `目标：${task.goal.slice(0,120)}`,
     `目录：${task.dir}`,
     `计划摘要：${planExcerpt}${subSummary}`,
     `哈希：${String(task.hash||'').slice(0,12)}…`,
     `确认短码：${code}（10 分钟内有效，单次使用）`,
     `回复 /ok ${code} 或 确认 ${code} 启动执行；回复 /cancel ${code} 取消。`,
    ].join('\n'));
   }catch(e){
    log(scopeLabel+' · 主人远程起草失败：'+(publicText(e?.message,140)||'未知错误'));
    await sendTaskReply(target,'起草失败：'+(publicText(e?.message,180)||'未知错误'));
   }
   return;
  }
  if(cmd.kind==='ok'){
   pruneCodes();
   const entry=pendingCodes.get(cmd.code);
   if(!entry){await sendTaskReply(target,'短码无效、已使用或已过期，请重新发起 /task 或 /hive。');return}
   if(entry.ownerQq!==u)return;
   if(now()>entry.expiresAt){pendingCodes.delete(cmd.code);await sendTaskReply(target,'短码已过期，请重新发起 /task 或 /hive。');return}
   let task;
   try{task=(await work({operation:'list'})).find(t=>t.id===entry.taskId)}catch{}
   if(!task||task.status!=='pending'||task.batch!==entry.batch||task.hash!==entry.hash){
    pendingCodes.delete(cmd.code);
    await sendTaskReply(target,'计划哈希已变化或任务已不在待确认状态，短码已作废，请核对最新计划。');
    return;
   }
   // Burn one-time approval code immediately before execution to prevent replay.
   pendingCodes.delete(cmd.code);
   log(scopeLabel+' · 主人短码核验通过，开始执行任务');
   await sendTaskReply(target,'短码核验通过，正在执行已批准计划…');
   try{
    const finished=await work({operation:'execute',id:task.id,hash:task.hash,confirm:true});
    const resExcerpt=String(finished?.result||'').replace(/\s+/g,' ').slice(0,480);
    const revExcerpt=String(finished?.review||'').replace(/\s+/g,' ').slice(0,480);
    await sendTaskReply(target,[
     `【任务已执行并完成只读复核】`,
     `状态：${finished?.status||'reviewed'}`,
     `结果摘要：${resExcerpt||'无'}`,
     `复核摘要：${revExcerpt||'无'}`,
     '请在终端任务中心查看完整输出并点击「确认完成任务」。',
    ].join('\n'));
   }catch(e){
    let latest=null;
    try{latest=(await work({operation:'list'})).find(t=>t.id===task.id)}catch{}
    if(latest?.safeMode){
     const doneCount=(latest.subtasks||[]).filter(s=>s.status==='done').length;
     await sendTaskReply(target,`⚠ 已触发 Safe Mode 熔断暂停：${latest.safeModeReason||e.message}\n已完成子任务（${doneCount} 项）记录已保留，请在终端检查。`);
    }else{
     await sendTaskReply(target,'任务执行中断：'+(publicText(e?.message,200)||'未知错误'));
    }
   }
  }
 }
 let logs=host.read(ns,'events')||[],msgSeq=0;
 const context=new Map();
 const log=text=>{logs=[{time:Date.now(),text},...logs].slice(0,120);host.save(ns,'events',logs)};
 const agentLabel=id=>publicText(agents.read?.(id)?.name,32)||id.slice(0,8);
 const group=id=>q.groups.find(g=>g.id===id);
 const account=id=>q.accounts.find(a=>a.id===id);
 const accountByQq=u=>q.accounts.find(a=>a.qq===u);
 const online=id=>clients.get(id)?.status.state==='online';
 const joined=(id,g)=>online(id)&&rosters.get(id)?.some(r=>r.id===g);
 // A successful lounge text probe does not establish no-tool QQ access.
 function speechBlock(a){
  const b=agents.ids().includes(a.id)&&agents.current(agents.profile(a.id));
  if(!b||b.id!==a.binding)return '请重新配置绑定';
  if(!['builtin.codex-desktop','builtin.dsh','local.api','local.agy'].includes(b.adapterId))return '此接入不支持群聊安全锁';
  if(!agents.checks.get(a.id)?.capabilities.includes('text'))return '请先核验文本能力';
  return ''
 }
 function cancel(g){
  for(const [key,c] of active)if(!g||c.group===g){c.abort();active.delete(key)}
  if(g){pending.delete(g);for(const k of groupSeen.keys())if(k.startsWith(g+'/'))groupSeen.delete(k)}
  else{pending.clear();groupSeen.clear()}
 }
 function save(g){
  cancel(g);if(g)context.delete(g);else context.clear();host.save(ns,'matrix',q);
  for(let i=live.length-1;i>=0;i--)if(!group(live[i].g)?.mirror||!q.groupsAllow.includes(live[i].g)||q.groupsDeny.includes(live[i].g)||q.usersDeny.includes(live[i].u))live.splice(i,1)
 }
 function disconnect(id){
  const bot=clients.get(id);clients.delete(id);rosters.delete(id);context.delete('private:'+id);bot?.stop();
  for(const k of groupSeen.keys())if(k.endsWith('/'+id))groupSeen.delete(k);
  for(const c of active.values())if(c.id===id)c.abort();
  void agents.evict?.(id,'qq');
 }
 function stop(){
  cancel();for(const id of clients.keys())disconnect(id);
  tokens.clear();context.clear();live.length=0;next.clear();last.clear();dropNotice.clear();pendingCodes.clear();
  void agents.evict?.(null,'qq');
 }
 async function refresh(id){
  const client=clients.get(id);
  check(online(id),'请先登录并连接');
  let rows;
  try{rows=await client._rpc('get_group_list',{})}catch(e){if(client===clients.get(id))rosters.delete(id);throw e}
  check(client===clients.get(id)&&online(id)&&Array.isArray(rows),'群列表未核验');
  const list=rows.filter(x=>valid(String(x.group_id))).map(x=>({id:String(x.group_id),name:String(x.group_name||x.group_id).slice(0,80),count:Number(x.member_count)||0}));
  rosters.set(id,list);
  for(const r of list)if(group(r.id))Object.assign(group(r.id),r);
  host.save(ns,'matrix',q)
 }
 async function connect(a,token){
  check(q.enabled&&a,'请先启用插件并绑定账号');
  if(token)tokens.set(a.id,token);
  check(tokens.get(a.id),'请在配置中输入本次运行的 Token');
  disconnect(a.id);
  const bot=new Bot({role:a.id,expectedQq:a.qq,ownerQq:q.owner,endpoint:'ws://127.0.0.1:'+a.port,token:tokens.get(a.id),
   ...(runtime.get(a.id)?{reconnectMaxMs:4000}:{}),
   onStatus:s=>{
    if(clients.get(a.id)!==bot)return;
    if(s.state!=='online'){rosters.delete(a.id);for(const c of active.values())if(c.id===a.id)c.abort()}
    log('WS :'+a.port+' · '+({online:'已登录',connecting:'正在连接',error:'账号或认证失败',reconnecting:'等待重连'}[s.state]||'已断开'));
    if(s.state==='online'&&!s.event)void refresh(a.id).then(()=>{
     if(clients.get(a.id)!==bot||!online(a.id))return;
     const cfg=agents.config?.();
     for(const g of q.groups){
      if(g.privacy==='private'&&g.speakers.includes(a.id)&&allowed(g,q.owner)){
       const cwd=cfg?.chatWorkspace?chatWorkspaceDir(cfg,'qq-group-'+g.id):cfg?.workspace;
       if(cwd)void agents.warmUpGroup?.(a.id,cwd);
      }
     }
    }).catch(()=>log('群列表核验失败'))
   },
   onGroupChange:e=>{if(clients.get(a.id)===bot&&e.userId===a.qq){rosters.delete(a.id);cancel(e.groupId);return refresh(a.id)}},
   onMessage:m=>{
    if(clients.get(a.id)!==bot)return;
    if(m.channel==='private'){receivePrivate(a,m);return}
    if(joined(a.id,m.groupId))receive(m,a)
   }
  });
  clients.set(a.id,bot);
  check(await bot.start()&&clients.get(a.id)===bot,'连接未就绪，请核对登录、Token 和端口')
 }
 const allowed=(g,u)=>q.enabled&&g&&q.groupsAllow.includes(g.id)&&!q.groupsDeny.includes(g.id)&&!q.usersDeny.includes(u)&&(q.owner===u||!q.usersAllow.length||q.usersAllow.includes(u));
 const open=(g,u)=>allowed(g,u)&&!q.muted&&!g.muted&&(u===q.owner||!closed(g));
 function record(id,g,u,t,body,bot){
  if(!db.prepare('INSERT OR IGNORE INTO qq_archive VALUES(?,?,?,?,?,?)').run(id,g.id,u,t,body,+bot).changes)return false;
  if(g.mirror){live.push({g:g.id,u,t,body,name:g.name});if(live.length>60)live.shift()}
  return true
 }
 function remember(id,u,t,body,bot=false,source,senderName=''){
  const rows=(context.get(id)||[]).filter(r=>r.t>=Date.now()-300000);
  rows.push({u,t,body,bot,source,senderName,seq:++msgSeq});context.set(id,rows.slice(-30))
 }
 const dropNotice=new Map();
 const logDropped=(key,text)=>{const now=Date.now();if(now-(dropNotice.get(key)||0)<30000)return;dropNotice.set(key,now);log(text)};
 function publicArtist(a,engine){
  const chosen=q.artists?.[engine];
  if(chosen)return chosen.id===a.id&&chosen.qq===a.qq&&chosen.binding===a.binding;
  const eligible=q.accounts.filter(x=>agents.ids().includes(x.id)&&nativeEngine(agents.current(agents.profile(x.id))?.adapterId)===engine);
  return eligible.length===1&&eligible[0]===a;
 }
 function tryArt(m,a,g,source){
  if(!a||m.userId!==q.owner)return false;
  const intent=qqArtIntent(m,a,agents.read?.(a.id)?.name,g);
  if(!intent)return false;
  if(!agents.ids().includes(a.id))return true;
  const adapter=agents.current(agents.profile(a.id))?.adapterId;
  if(intent.engine==='native')intent.engine=nativeEngine(adapter);
  if(!qqEngineAllowed(intent.engine,adapter,g))return true;
  const u=m.userId,client=clients.get(a.id),scope=g?.id||'private:'+a.id,key='art:'+scope+'/'+a.id,privacy=g?.privacy;
  const current=()=>q.owner===u&&q.enabled&&!q.muted&&!q.usersDeny.includes(u)&&account(a.id)===a&&clients.get(a.id)===client&&online(a.id)&&!speechBlock(a)&&
   (!g||group(g.id)===g&&g.privacy===privacy&&(privacy==='private'||publicArtist(a,intent.engine))&&g.speakers.includes(a.id)&&open(g,u)&&joined(a.id,g.id));
  if(!current()||q.toolLock.mode!=='manual'||active.has(key))return true;
  const control=Object.assign(new AbortController(),{group:scope,id:a.id});
  active.set(key,control);
  void qqArt({intent,a,g,u,client,agents,lock,q,current,source,signal:control.signal}).then(sent=>{
   if(!sent||!current())return;
   record(randomUUID(),g||{id:scope},a.qq,Date.now(),sent,true);
   log('原生绘画 · 已回传至原会话');
  }).catch(()=>log('原生绘画 · 授权失效或发送未确认，未重试')).finally(()=>{if(active.get(key)===control)active.delete(key)});
  return true;
 }
 function receive(m,receiverAccount=null){
  const {groupId:id,userId:u,timestamp:t,mentions}=m,g=group(id);
  if(m.channel!=='group'||!valid(u)||accountByQq(u))return;
  if(!allowed(g,u)){
   const reason=!q.enabled?'插件未启用':!g?'群未添加至管理列表':q.groupsDeny.includes(g.id)?'群在黑名单中':!q.groupsAllow.includes(g.id)?'群尚未加入白名单（请打开「允许群聊」）':q.usersDeny.includes(u)?'发送者在黑名单中':'发送者不在用户白名单中';
   logDropped('g:'+id+':'+reason,id+' · 已拦截群消息（'+reason+'）');
   return;
  }
  if(t<Date.now()-300000||t>Date.now()+30000)return;
  const text=m.text.slice(0,4000),body=(mentions.map(x=>'@'+x).join(' ')+' '+text).trim()||'[非文本消息]';
  const source=[id,u,m.id,t].join('/');
  if(!record(source,g,u,t,body,false))return;
  if(u===q.owner&&['/静音','/恢复'].includes(text)&&!mentions.length&&!m.segments){
   g.muted=text==='/静音';save(id);log(id+' '+text);return
  }
  if(!open(g,u)){
   const reason=q.muted?'全局静音中':g.muted?'本群已静音':'门禁时段内';
   logDropped('go:'+id+':'+reason,id+' · 已拦截群消息（'+reason+'）');
   return;
  }
  {
   const chosen=q.accounts.filter(a=>qqArtIntent(m,a,agents.read?.(a.id)?.name,g));
   if(chosen.length){
    if(chosen.length===1&&u===q.owner)tryArt(m,chosen[0],g,source);
    return;
   }
   if(artIntent(text,q.accounts.map(a=>({id:a.id,name:agents.read?.(a.id)?.name}))))return;
  }
  remember(id,u,t,body,false,source,m.senderName||'');
  if(work&&g.privacy==='private'&&u===q.owner&&!mentions.length){
   const cmd=parseOwnerTaskCommand(text);
   if(cmd){
    const speaker=receiverAccount||q.accounts.find(x=>joined(x.id,id));
    if(speaker)void handleOwnerTaskCommand(cmd,{a:speaker,client:clients.get(speaker.id),groupId:g.id},u);
    return;
   }
  }
  const targets=q.accounts.filter(a=>mentions.includes(a.qq));
  if(targets.length){
   if(g.mention)for(const a of targets)void reply(g,a,u,body,false,context.get(id).at(-1));
   return
  }
  const called=q.accounts.filter(a=>{
   const label=agents.read?.(a.id)?.name;
   return label&&(text===label||['，',',',' ','！','!','？','?','：',':'].some(mark=>text.startsWith(label+mark)))
  });
  if(called.length){for(const a of called)void reply(g,a,u,body,false,context.get(id).at(-1));return}
  if(u===q.owner&&allowDirectOwner(g)){
   const speakers=q.accounts.filter(a=>g.speakers.includes(a.id));
   if(speakers.length){for(const a of speakers)void reply(g,a,u,body,false,context.get(id).at(-1));return}
  }
  if(g.interval)pending.set(id,{u,t,body,source})
 }
 async function reply(g,a,u,body,patrol,human){
  const k=g.id+'/'+a.id,c=new AbortController(),client=clients.get(a.id);
  let profile,notes;
  const ok=()=>!c.signal.aborted&&account(a.id)===a&&group(g.id)===g&&open(g,u)&&(!patrol||!closed(g))&&g.speakers.includes(a.id)&&clients.get(a.id)===client&&joined(a.id,g.id)&&!speechBlock(a)&&(!profile||profile.current())&&(!notes||notes.current());
  const cooling=()=>u!==q.owner&&Date.now()-(last.get(k)||0)<g.cooldown*1000;
  if(!ok()||cooling()){
   if(!patrol&&g.speakers.includes(a.id)){
    const reason=cooling()?'冷却中':speechBlock(a)||(!joined(a.id,g.id)?'未在群内或未登录':!open(g,u)?'门禁或静音中':'状态未就绪');
    log(g.id+' · 跳过 '+agentLabel(a.id)+'（'+reason+'）');
   }
   return;
  }
  if(active.has(k)){if(u!==q.owner)return;active.get(k).abort()}
  active.set(k,Object.assign(c,{group:g.id,id:a.id}));
  let sandbox;
  const label=agentLabel(a.id);
  try{
   if(!(await client.groupMembership(g.id)).joined||!ok())return;
   const allRows=(context.get(g.id)||[]).filter(r=>r.t>=Date.now()-300000&&(r.bot||allowed(g,r.u)));
   const adapterId=agents.current(agents.profile(a.id))?.adapterId;
   const isCodex=adapterId==='builtin.codex-desktop';
   const isAgy=adapterId==='local.agy';
   const isApi=adapterId==='local.api';
   const cfg=agents.config?.();
   const hasChatWorkspace=Boolean(cfg?.chatWorkspace);
   const persistent=!isApi&&(!isCodex||hasChatWorkspace);
   const lastSeq=groupSeen.get(k)||0;
   const unreadRows=persistent?allRows.filter(r=>r.seq>lastSeq&&!(r.bot&&r.u===a.qq)):allRows;
   const maxSeq=allRows.at(-1)?.seq||0;
   profile=qqProfile(db,agents,a,g).resolve();
   const privacy=Object.hasOwn(privacyLevels,g.privacy)?g.privacy:'standard';
   const sharedRooms=privacy==='public'?q.groups.filter(x=>x.id!==g.id&&x.privacy==='public').map(x=>x.id):[];
   // Extract episodes into system layer for public shared groups or stateless API; keep private/standard native groups clean.
   const allowExtract=privacy==='public'||isApi;
   notes=journal(g,a,profile,body.replace(/^(@\d+\s*)+/,''),sharedRooms,allowExtract);
   const built=qqGroupMessage(profile,g.id,unreadRows.length?unreadRows:(human?[human]:[]),u,body,patrol,{
    persistent,privacy,recallHint:notes.recallHint,extractHint:notes.extractHint,senderName:human?.senderName||'',botQq:a.qq,peerNames:q.accounts.filter(x=>x.id!==a.id&&g.speakers.includes(x.id)).map(x=>publicText(agents.read?.(x.id)?.name,32)).filter(Boolean),
   });
   const timeout=isCodex||persistent?180000:85000;
   const conversationKey='qq-group:'+g.id;
   const groupCwd=hasChatWorkspace?chatWorkspaceDir(cfg,'qq-group-'+g.id):cfg?.workspace;
   if(isCodex||isAgy){
    sandbox=lock.session({...(hasChatWorkspace?{cwd:groupCwd}:{}),group:g.id,user:u,owner:q.owner,patrol,policy:q.toolLock,signal:c.signal,allowed:ok})
   }
   const sessionOptions={conversationKey,privateChat:false,skipRoomCheck:true,skipDesktopCheck:true,title:'栖羽终端 · QQ群 '+g.id,...(built.system?{systemContext:built.system}:{})};
   log(g.id+' · 开始调用 '+label+'（超时 '+Math.round(timeout/1000)+'s）…');
   const result=await agents.invoke(a.id,{operation:'qq',roomId:'qq-'+g.id,conversationKey,chatCwd:sandbox?.cwd||groupCwd,channelType:'qq',sessionOptions,source:randomUUID(),capability:'text',timeout,signal:c.signal,payload:{text:built.text,...(!persistent&&built.system?{system:built.system}:{}),externalChat:true,persistent,allowed:ok,sandbox},onQueued:msg=>log(g.id+' · '+label+'：'+msg)});
   const {text:answer,actions}=splitReply(result?.text);
   if(!answer||answer==='[SILENT]'){if(maxSeq>lastSeq&&ok())groupSeen.set(k,maxSeq);if(!patrol)log(g.id+' · '+label+' 选择沉默或无正文，未发送');return}
   if(!ok()||cooling()||!(await client.groupMembership(g.id)).joined||!ok()){log(g.id+' · '+label+' 发送前状态变化，已取消发送');return}
   const sent=answer.slice(0,1700);
   await client.send({groupId:g.id,text:sent,canSend:ok});
   if(maxSeq>lastSeq)groupSeen.set(k,maxSeq);
   log(g.id+' · send_group_msg 已发送（'+label+'，'+sent.length+' 字'+timingTag(result)+'）');
   if(ok()){
    if(!patrol&&human&&!g.skip&&g.interval&&!closed(g)){human.followup=true;(human.except??=[]).push(a.id)}
    const replyId=randomUUID();
    last.set(k,Date.now());record(replyId,g,a.qq,Date.now(),sent,true);remember(g.id,a.qq,Date.now(),sent,true);
    try{notes.save(actions,human?.source,replyId,sent)}catch{log(g.id+' · 本轮经历未保存')}
    if(persistent&&result?.usage){
     agents.scheduleAutoCompact?.(a.id,{roomId:'qq-'+g.id,conversationKey,chatCwd:sandbox?.cwd||groupCwd,channelType:'qq',sessionOptions,usage:result.usage,onStatus:s=>{
      if(s.phase==='started')log(g.id+' · '+label+' 后台自动压缩上下文已启动…');
      else if(s.phase==='done')log(g.id+' · '+label+(s.compacted?' 后台自动压缩已完成':' 后台压缩未执行'));
      else if(s.phase==='failed')log(g.id+' · '+label+' 后台自动压缩未完成：'+s.error);
     }});
    }
   }
  }catch(error){
   if(c.signal.aborted){log(g.id+' · '+label+' 本轮回复已中断')}
   else{
    const detail=publicText(error?.message,180);
    log(g.id+' · '+label+' 失败：'+(detail||'安全策略、连接或回复未通过核验'));
   }
  }
  finally{sandbox?.close();if(active.get(k)===c)active.delete(k)}
 }
 function receivePrivate(a,m){
  const {userId:u,timestamp:t}=m;
  if(m.channel!=='private'||!valid(u)||accountByQq(u))return;
  if(!valid(q.owner)){logDropped('p:no-owner','私聊 · 已拦截（未设置最高权限 QQ）');return}
  if(u!==q.owner){logDropped('p:non-owner','私聊 · 已拦截（非最高权限 QQ 私聊）');return}
  if(!q.enabled||q.muted||q.usersDeny.includes(u)){
   log('私聊 · 已拦截（'+(!q.enabled?'插件未启用':q.muted?'全局静音中':'主人 QQ 在黑名单中')+'）');
   return;
  }
  if(t<Date.now()-300000||t>Date.now()+30000){
   log('私聊 · 已忽略（消息时间超出 5 分钟窗口）');
   return;
  }
  const text=m.text.slice(0,4000),body=text.trim()||'[非文本消息]';
  const privateKey='private:'+a.id,source=[privateKey,u,m.id,t].join('/');
  if(!db.prepare('INSERT OR IGNORE INTO qq_archive VALUES(?,?,?,?,?,?)').run(source,privateKey,u,t,body,0).changes)return;
  if(work&&u===q.owner){
   const cmd=parseOwnerTaskCommand(text);
   if(cmd){
    log('私聊 · 收到主人远程任务指令（'+cmd.kind+'）');
    void handleOwnerTaskCommand(cmd,{a,client:clients.get(a.id),userId:u},u);
    return;
   }
  }
  if(tryArt(m,a,null,source))return;
  log('私聊 · 收到主人消息（'+body.length+' 字），准备调用 '+agentLabel(a.id));
  remember(privateKey,u,t,body,false,source);
  void replyPrivate(a,u,body,context.get(privateKey).at(-1))
 }
 async function replyPrivate(a,u,body,human){
  const privateKey='private:'+a.id,k=privateKey+'/'+a.id,c=new AbortController(),client=clients.get(a.id);
  const label=agentLabel(a.id);
  let profile,notes;
  const ok=()=>!c.signal.aborted&&q.enabled&&!q.muted&&valid(q.owner)&&u===q.owner&&!q.usersDeny.includes(u)&&account(a.id)===a&&clients.get(a.id)===client&&online(a.id)&&!speechBlock(a)&&(!profile||profile.current())&&(!notes||notes.current());
  if(!ok()){
   const reason=speechBlock(a)||(!online(a.id)?'QQ 未在线':q.muted?'全局静音中':!q.enabled?'插件未启用':'账号或主人绑定已变化');
   log('私聊 · 已拦截（'+label+'：'+reason+'）');
   return;
  }
  if(active.has(k))active.get(k).abort();
  active.set(k,Object.assign(c,{group:privateKey,id:a.id}));
  let sandbox;
  try{
   const rows=(context.get(privateKey)||[]).filter(r=>r.t>=Date.now()-300000);
   const adapterId=agents.current(agents.profile(a.id))?.adapterId;
   const isCodex=adapterId==='builtin.codex-desktop';
   const isAgy=adapterId==='local.agy';
   const isApi=adapterId==='local.api';
   const cfg=agents.config?.();
   const hasChatWorkspace=Boolean(cfg?.chatWorkspace);
   const persistent=!isApi&&(!isCodex||hasChatWorkspace);
   profile=qqProfile(db,agents,a,{id:privateKey,memoryGrants:{}},'qq-private',true).resolve();
   // Persistent native private chats rely on native memory/threads: skip extraction prompt injection.
   notes=episodes(db,{channel:'qq-private',room:privateKey,profile:a.id,identity:profile.episodeScope,allowExtract:!persistent},body);
   const built=qqPrivateMessage(profile,u,rows,body,{persistent,recallHint:notes.recallHint,extractHint:notes.extractHint});
   const timeout=isCodex||persistent?180000:85000;
   const conversationKey='owner-private';
   const privateCwd=hasChatWorkspace?chatWorkspaceDir(cfg,'owner-'+a.id):cfg?.workspace;
   if(isCodex||isAgy){
    sandbox=lock.session({...(hasChatWorkspace?{cwd:privateCwd}:{}),group:'主人私聊('+u+')',user:u,owner:q.owner,patrol:false,policy:q.toolLock,signal:c.signal,allowed:ok})
   }
   const sessionOptions={conversationKey,privateChat:true,skipRoomCheck:true,skipDesktopCheck:true,title:'栖羽终端 · 私聊',...(built.system?{systemContext:built.system}:{})};
   log('私聊 · 开始调用 '+label+'（超时 '+Math.round(timeout/1000)+'s）…');
   const result=await agents.invoke(a.id,{operation:'qq',roomId:'qq-private-'+a.id,conversationKey,chatCwd:sandbox?.cwd||privateCwd,channelType:'qq',sessionOptions,source:randomUUID(),capability:'text',timeout,signal:c.signal,payload:{text:built.text,...(!persistent&&built.system?{system:built.system}:{}),externalChat:true,persistent,allowed:ok,sandbox},onQueued:msg=>log('私聊 · '+label+'：'+msg)});
   const {text:answer,actions}=splitReply(result?.text);
   if(!answer||answer==='[SILENT]'){log('私聊 · '+label+' 返回空内容或沉默，未发送');return}
   if(!ok()){log('私聊 · '+label+' 发送前状态变化，已取消发送');return}
   const sent=answer.slice(0,1700);
   await client.send({userId:u,text:sent,canSend:ok});
   log('私聊 · send_private_msg 已发送（'+label+'，'+sent.length+' 字'+timingTag(result)+'）');
   if(ok()){
    const replyId=randomUUID();
    db.prepare('INSERT OR IGNORE INTO qq_archive VALUES(?,?,?,?,?,?)').run(replyId,privateKey,a.qq,Date.now(),sent,1);
    remember(privateKey,a.qq,Date.now(),sent,true);
    try{notes.save(actions,human?.source,replyId,sent)}catch{log('私聊 · 本轮经历未保存')}
    if(persistent&&result?.usage){
     agents.scheduleAutoCompact?.(a.id,{roomId:'qq-private-'+a.id,conversationKey,chatCwd:sandbox?.cwd||privateCwd,channelType:'qq',sessionOptions,usage:result.usage,onStatus:s=>{
      if(s.phase==='started')log('私聊 · '+label+' 后台自动压缩上下文已启动…');
      else if(s.phase==='done')log('私聊 · '+label+(s.compacted?' 后台自动压缩已完成':' 后台压缩未执行'));
      else if(s.phase==='failed')log('私聊 · '+label+' 后台自动压缩未完成：'+s.error);
     }});
    }
   }
  }catch(error){
   if(c.signal.aborted){log('私聊 · '+label+' 本轮回复已中断（连接变化或新消息打断）')}
   else{
    const detail=publicText(error?.message,180);
    log('私聊 · '+label+' 失败：'+(detail||'安全策略、连接或回复未通过核验'));
   }
  }
  finally{sandbox?.close();if(active.get(k)===c)active.delete(k)}
 }
 function tick(now=Date.now()){
  for(const g of q.groups){
   if(closed(g)||q.muted||g.muted){next.delete(g.id);pending.delete(g.id);context.delete(g.id);continue}
   if(!g.interval||!g.speakers.some(id=>joined(id,g.id))){next.delete(g.id);pending.delete(g.id);continue}
   if(!next.has(g.id))next.set(g.id,now+g.interval*60000);
   if(now<next.get(g.id))continue;
   next.set(g.id,now+g.interval*60000);
   const m=pending.get(g.id);pending.delete(g.id);
   if(!m&&g.skip)continue;
   const recent=(context.get(g.id)||[]).filter(r=>r.t>=now-300000);
   // A relaxed patrol may consider one public answer to a human call.
   // Only successful direct replies create this opportunity. Never replay bot echoes.
   const trigger=m||recent.findLast(r=>r.followup);
   if(!trigger||now-trigger.t>300000||!open(g,trigger.u))continue;
   for(const r of recent)delete r.followup;
   for(const a of q.accounts)if(!trigger.except?.includes(a.id))void reply(g,a,trigger.u,trigger.body,true,trigger)
  }
 }
 let nextPrune=Date.now()+3600000;
 const timer=setInterval(()=>{
  tick();
  if(Date.now()>=nextPrune){
   nextPrune=Date.now()+3600000;
   try{prune(db)}catch{log('自动记录过期清理未完成')}
  }
 },1000);timer.unref();

 async function manage(v){
  const {operation:op,id,value}=v;
  if(v.token!==undefined)check(typeof v.token==='string'&&/^[\x21-\x7e]{0,1024}$/.test(v.token),'Token 格式无效');
  if(op==='list')return installed;
  if(op==='restore'||op==='remove'){
   check(initial.includes(id)&&v.confirm===true);
   if(op==='remove'&&id==='qq'){
    stop();await runtime.all();forget();q=defaults();logs=[];db.prepare("DELETE FROM state WHERE id='connector.qq'").run()
   }
   installed=initial.filter(x=>x===id?op==='restore':installed.includes(x));
   host.save('core','catalog',installed);return true
  }
  if(op==='mirror')return q.enabled?live.filter(x=>x.t>Date.now()-300000&&group(x.g)?.mirror&&(accountByQq(x.u)||allowed(group(x.g),x.u))):[];
  check(installed.includes('qq'),'请先添加 QQ Connector');
  const a=account(id),g=group(id);
  if(op==='runtimePath'){
   check(!runtime.busy(),'请先停止所有托管实例再更换协议端');
   const info=inspectRuntime(v.folder);
   q.runtimePath=v.folder;host.save(ns,'matrix',q);
   return info.version
  }
  if(op==='runtimeShutdown'){await runtime.all();return true}
  if(op==='runtimeStop'||op==='runtimeStart'||op==='runtimeRestart'||op==='runtimePage'){
   check(a,'请先绑定助手 QQ');
   if(op==='runtimePage'){
    return runtime.page(a)
   }
   if(op!=='runtimeStart'){
    disconnect(id);await runtime.stop(id);
    if(op==='runtimeStop')return true
   }
   check(q.enabled&&q.runtimePath,'请启用插件并选择协议端目录');
   check(agents.ids().includes(id)&&agents.current(agents.profile(id))?.id===a.binding,'请重新核对助手绑定');
   const running=runtime.get(id);
   if(!running){
    disconnect(id);
    await runtime.start(q.runtimePath,a);
   }
   if(!running||!clients.has(id)||clients.get(id).status.state==='error'){
    void connect(a,runtime.get(id).token).catch(()=>{})
   }
   return true
  }
  if(op==='state')return {...q,groups:q.groups.map(({memoryGrants,...visible})=>visible),logs,accounts:q.accounts.map(x=>({
   ...x,...runtime.state(x.id),connectionError:clients.get(x.id)?.status.state==='error'?clients.get(x.id).status.message:undefined,online:online(x.id),status:clients.get(x.id)?.status.state,roster:rosters.get(x.id),warning:speechBlock(x)
  }))};
  if(op==='resetThread'){
   const target=account(v.agent);
   check(target&&agents.ids().includes(target.id),'助手账号未绑定');
   const isPrivate=id==='private';
   check(isPrivate||g,'群聊不存在');
   const b=agents.current(agents.profile(target.id));
   const conversationKey=isPrivate?'owner-private':'qq-group:'+g.id;
   const retired=resetNativeThread(db,{profile:target.id,binding:b?.id,conversationKey});
   if(isPrivate)context.delete('private:'+target.id);
   else{context.delete(g.id);groupSeen.delete(g.id+'/'+target.id)}
   // Keep warm pooled provider alive: next turn gets sessionId=undefined and opens a fresh thread in ~120ms without triggering a 120s cold restart.
   log((isPrivate?'私聊':'群 '+g.id)+' · 已重置 '+agentLabel(target.id)+' 的持久对话线程'+(retired?'':'（当前无旧线程，下条消息直接新建）'));
   return {reset:true,retired};
  }
  if(op==='memoryPreview'||op==='memoryGrant'){
   const target=account(v.agent);
   check(g&&target&&agents.ids().includes(target.id),'群或助手已移除');
   const access=qqProfile(db,agents,target,g);
   const notes=journal(g,target,access.resolve());
   if(op==='memoryPreview')return {...access.preview(),episodes:{items:notes.items,stamp:notes.stamp,enabled:notes.enabled}};
   const selected=access.grant(v);
   if(v.journal)notes.configure({...v.journal,confirm:v.confirm});
   g.memoryGrants??={};
   if(selected.length)g.memoryGrants[target.id]=selected;else delete g.memoryGrants[target.id];
   const b=agents.current(agents.profile(target.id));
   resetNativeThread(db,{profile:target.id,binding:b?.id,conversationKey:'qq-group:'+g.id});
   await agents.evict?.(target.id,'qq');
   save(id);
   log('已更新群 '+id+' 的补充记忆授权 · '+selected.length+' 条');
   return true
  }
  if(op==='history'){
   const offset=Number.isSafeInteger(v.offset)&&v.offset>0?v.offset:0;
   return db.prepare(`SELECT * FROM (SELECT id,g,u,t,body,'live' kind FROM qq_archive
    UNION ALL SELECT id,scope,coalesce(json_extract(original,'$.userId'),json_extract(original,'$.author'),''),changed,json_extract(original,'$.body'),kind FROM library_archive
    WHERE kind IN ('message','session','task') AND (expires IS NULL OR expires>?)) ORDER BY t DESC,id LIMIT 51 OFFSET ?`).all(Date.now(),offset)
  }
  if(op==='erase'){
   check(v.confirm===true&&(id||v.all===true));
   const where=v.all===true?'':' AND id=?',params=v.all===true?[]:[id];
   db.exec('BEGIN IMMEDIATE');
   try{
    if(v.all===true)db.prepare("DELETE FROM chat_episodes WHERE channel IN ('qq','qq-private')").run();
    else db.prepare("DELETE FROM chat_episodes WHERE channel IN ('qq','qq-private') AND (source=? OR reply=?)").run(id,id);
    db.prepare('DELETE FROM qq_archive WHERE 1'+where).run(...params);
    const sql="FROM library_archive WHERE kind IN ('message','session','task')"+where;
    db.prepare('DELETE FROM library_edits WHERE id IN (SELECT id '+sql+')').run(...params);
    db.prepare('DELETE '+sql).run(...params);
    db.exec('COMMIT')
   }catch(e){db.exec('ROLLBACK');throw e}
   live.length=0;context.clear();cancel();return true
  }
  if(op==='artOwner'){
   check(['images','star'].includes(v.engine)&&v.confirm===true&&a&&agents.ids().includes(id)&&
    nativeEngine(agents.current(agents.profile(id))?.adapterId)===v.engine&&a.binding===agents.current(agents.profile(id)).id,'请核对原生画师绑定');
   q.artists??={};q.artists[v.engine]={id,qq:a.qq,binding:a.binding};
   save();return true;
  }
  if(op==='toolLock'){
   check(['manual','deny'].includes(v.mode)&&typeof v.ownerOnly==='boolean');
   q.toolLock={mode:v.mode,ownerOnly:v.ownerOnly}
  }else if(op==='toggle'){if(q.enabled){stop();await runtime.all()}q.enabled=!q.enabled}
  else if(op==='mute'){check(typeof value==='boolean');q.muted=value;if(q.muted){await agents.evict?.(null,'qq');await agents.evict?.(null,'group-chat')}}
  else if(op==='owner'){
   check(valid(value)&&!q.accounts.some(x=>x.qq===value)&&!q.usersDeny.includes(value)&&v.confirm===true,'请核对最高权限 QQ');
   q.owner=value;
   for(const bot of clients.values())bot.setOwnerQq?.(q.owner)
  }else if(op==='account'){
   check(agents.ids().includes(id)&&valid(v.qq)&&v.qq!==q.owner&&Number.isInteger(v.port)&&v.port>0&&v.port<=65535,'请核对档案、QQ 与本机端口');
   const webPort=v.webPort??a?.webPort??freePort(q.accounts,3080,[v.port]);
   check(validPort(webPort)&&v.port!==webPort&&!q.accounts.some(x=>x!==a&&(x.qq===v.qq||[x.port,x.webPort].some(p=>p===v.port||p===webPort))),'QQ、WS 或 WebUI 端口重复或无效');
   const binding=agents.current(agents.profile(id))?.id||null;
   if(a&&a.binding!==binding)check(v.confirm===true,'请重新核对助手绑定');
   if(a){disconnect(id);await runtime.stop(id);if(a.qq!==v.qq||a.port!==v.port||a.binding!==binding){forget(null,id);tokens.delete(id);for(const r of q.groups){r.speakers=r.speakers.filter(x=>x!==id);delete r.memoryGrants?.[id]}}}
   if(v.token)tokens.set(id,v.token);
   const updated={id,qq:v.qq,port:v.port,webPort,binding};
   if(a)q.accounts[q.accounts.indexOf(a)]=updated;else q.accounts.push(updated)
  }else if(op==='deleteAccount'){
   check(a&&v.confirm===true&&a.qq===v.qq);disconnect(id);await runtime.stop(id);tokens.delete(id);
   forget(null,id);q.accounts=q.accounts.filter(x=>x!==a);
   for(const r of q.groups){r.speakers=r.speakers.filter(x=>x!==id);delete r.memoryGrants?.[id]}
  }else if(op==='offline'){disconnect(id);return true}
  else if(op==='connect'){await connect(a,v.token);return true}
  else if(op==='refresh'||op==='reconnect'){
   const rows=q.accounts.filter(x=>op==='reconnect'||online(x.id));
   check(rows.length,'暂无可用账号');
   const results=await Promise.allSettled(rows.map(x=>op==='refresh'?refresh(x.id):connect(x)));
   const failed=results.filter(x=>x.status==='rejected').length;
   check(!failed,failed+' 个账号未完成，请核对登录和本次 Token');return true
  }else if(op==='addGroup'){
   check(valid(id)&&!g,'群号无效或已经添加');
   const r=[...rosters.values()].flat().find(x=>x.id===id);
   q.groups.push({...policy(),id,name:r?.name||String(v.name||id).slice(0,80),count:r?.count||0})
  }else if(op==='removeGroup'){
   check(g&&v.confirm===true);
   if(v.leave){
    check(q.accounts.length&&q.accounts.every(x=>online(x.id)&&rosters.has(x.id)),'请先连接并核验全部账号');
    g.muted=true;save(id);
    for(const x of q.accounts){
     const bot=clients.get(x.id);
     if((await bot.groupMembership(id,{fresh:true})).joined){
      await bot._rpc('set_group_leave',{group_id:Number(id),is_dismiss:false});
      bot.invalidateGroupMembership();rosters.set(x.id,(rosters.get(x.id)||[]).filter(r=>r.id!==id))
     }
    }
    db.prepare('DELETE FROM qq_archive WHERE g=?').run(id)
   }
   forget(id);q.groups=q.groups.filter(x=>x!==g);next.delete(id);
   for(const x of q.accounts){
    const b=agents.ids().includes(x.id)?agents.current(agents.profile(x.id)):null;
    resetNativeThread(db,{profile:x.id,binding:b?.id,conversationKey:'qq-group:'+id});
   }
   await agents.evict?.(null,'qq');
   await agents.evict?.(null,'group-chat');
   for(const key of lists.slice(0,2))q[key]=q[key].filter(x=>x!==id)
  }else if(op==='policy'){
   check(g&&Object.hasOwn(policy(),v.key));
   if(v.key==='speakers'){
    const a=account(v.agent);
    check(a&&typeof value==='boolean'&&(!value||joined(v.agent,id)),'助手不在群内');
    if(value){const reason=speechBlock(a);check(!reason,reason)}
    g.speakers=g.speakers.filter(x=>x!==v.agent);if(value)g.speakers.push(v.agent)
   }else{
    check(typeof value===typeof policy()[v.key]);
    if(v.key==='interval'){check([0,5,15,30,60].includes(value));next.delete(id)}
    if(v.key==='cooldown')check(Number.isInteger(value)&&value>=0&&value<=3600,'冷却范围 0–3600 秒');
    if(['start','end'].includes(v.key))check(/^([01]\d|2[0-3]):[0-5]\d$/.test(value),'时间无效');
    if(v.key==='privacy'){
     check(Object.hasOwn(privacyLevels,value),'隐私级别无效');
     g.directOwner=value==='private';
     log(id+' · 隐私级别已设为「'+privacyLevels[value]+'」（主人免 @ 直回：'+(g.directOwner?'已开启':'已关闭')+'）');
    }
    g[v.key]=value
   }
   save(id);return true
  }else if(op==='listItem'){
   check(lists.includes(v.key)&&valid(id)&&typeof value==='boolean','请输入有效号码');
   q[v.key]=q[v.key].filter(x=>x!==id);if(value)q[v.key].push(id);
   if(v.key.startsWith('users')){
    db.prepare(`DELETE FROM chat_episodes WHERE channel='qq' AND source IN (
     SELECT id FROM qq_archive WHERE bot=0 AND
      (u IN (SELECT value FROM json_each(?)) OR (? AND u<>? AND u NOT IN (SELECT value FROM json_each(?))))
    )`).run(JSON.stringify(q.usersDeny),q.usersAllow.length,q.owner,JSON.stringify(q.usersAllow))
   }
  }else throw Error('未知插件操作');
  save();log('已更新 · '+({toolLock:'Codex 工具安全锁',mute:q.muted?'全部静音':'解除静音',owner:'最高权限',toggle:q.enabled?'启用':'停用',account:'账号绑定',deleteAccount:'账号解绑',listItem:'黑白名单',addGroup:'添加群',removeGroup:'移除群'}[op]||'设置'));return true
 }
 return {manage,decide:lock.decide,stop(){clearInterval(timer);stop();return runtime.all()},tick}
}
