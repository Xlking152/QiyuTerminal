import {splitReply} from './memory-broker/episodes.mjs';
import {loungeProfiles} from './memory-broker/lounge-profile.mjs';
import {AutonomousExchange,runIndependentExchange,stripExchangeControls} from './autonomous-exchange.mjs';
import {randomUUID} from 'node:crypto';
import {requireOk as check} from './extension-contracts.mjs';

import fs from 'node:fs';
import path from 'node:path';
import {containedPlainPath} from './backup-service.mjs';
import {artIntent,chooseArtist} from './image-intent.mjs';
import {drawOne,snapshot} from './native-drawing.mjs';
import {attachImage} from './native-images.mjs';
import {loungeImages} from './providers/attachments.mjs';
import {publicText} from './providers/telemetry.mjs';
import {chatWorkspaceDir,resetNativeThread} from './native-lounge.mjs';
import {MAX_RPGMAP_TOOL_CALLS_PER_TURN,runRpgmapToolLoop} from './desktop/rpg-lounge-context.mjs';

const limit=32*1024*1024;
function modelInput(text,files){
 if(!files.length)return {text};
 const attachments=files.filter(f=>f.mime.startsWith('image/')).map(f=>{
  const image=Object.freeze({id:f.id,type:'image',status:'downloaded',localPath:f.path});
  loungeImages.add(image);
  return image;
 });
 const refs=files.map(({name,mime,path})=>JSON.stringify({name,type:mime,path})).join('\n');
 return {text:[text,'附件（只读）',refs].filter(Boolean).join('\n'),attachments};
}

function detectMentions(text,candidates,agents){
 const raw=String(text||'');
 if(!raw.includes('@'))return [];
 const escape=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
 const entries=candidates.map(id=>{
  const profile=agents.read?.(id);
  const label=String(profile?.name||(profile?agents.view?.(profile)?.label:'')||'').trim();
  return label?{id,label}:null;
 }).filter(Boolean).sort((a,b)=>b.label.length-a.label.length);
 const hits=new Set();
 for(const {id,label} of entries){
  const re=new RegExp('(?<![A-Za-z0-9._%+-])@'+escape(label)+'(?=$|[\\s,，。！!？?：:；;、@])','u');
  if(re.test(raw))hits.add(id);
 }
 return candidates.filter(id=>hits.has(id));
}
export function createLounge(host,agents,dir,{getRpgContext,callRpgmapTool}={}){
 const {db}=host;
 const uploads=new Map();
 function stage(key,offset,data){
  check(dir&&typeof data==='string'&&data.length<=1500000&&/^[a-zA-Z0-9+/]*={0,2}$/.test(data),'附件分块无效');
  if(offset===0){
   check(uploads.has(key)||uploads.size<3,'待发送附件过多，请稍后重试');
   clearTimeout(uploads.get(key)?.timer);
   uploads.set(key,{parts:[],size:0});
  }
  const batch=uploads.get(key),part=Buffer.from(data,'base64');
  check(batch&&batch.size===offset&&offset+part.length<=limit,'附件已超时或超过 32 MB，请重新发送');
  batch.parts.push(part);
  batch.size+=part.length;
  clearTimeout(batch.timer);
  batch.timer=setTimeout(()=>uploads.delete(key),120000).unref();
  return batch.size;
 }
 function filePath(room,id,name){
  return containedPlainPath(dir,path.join(dir,'attachments',room,id,name));
 }
 function save(room,requestId,text,files){
  const key=room+':'+requestId,batch=uploads.get(key);
  const saved=[];
  db.exec('BEGIN IMMEDIATE');
  try{
   check(db.prepare('INSERT OR IGNORE INTO room_requests(room,request) VALUES(?,?)').run(room,requestId).changes===1,'该请求已提交，请查看会话记录');
   const seq=add(room,'user',text).lastInsertRowid;
   if(files.length){
    check(batch&&files.every(f=>Number.isSafeInteger(f?.size)&&f.size>=0)&&files.reduce((sum,f)=>sum+f.size,0)===batch.size,'附件不完整，请重新发送');
    const bytes=Buffer.concat(batch.parts);
    let start=0;
    for(const {name,size,type} of files){
     check(typeof name==='string'&&name.length<=180&&!/[\\/:*?"<>|\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)&&name.trim(),'请检查文件名或缩短名称');
     const id=randomUUID(),local=filePath(room,id,name);
     const ext=path.extname(name).slice(1).toLowerCase();
     const image=/^(png|jpe?g|webp|gif)$/.test(ext);
     const mime=image?'image/'+(ext==='jpg'?'jpeg':ext):typeof type==='string'&&/^(application|text|audio|video)\/[\w.+-]{1,96}$/.test(type)?type:ext==='md'?'text/markdown':ext==='txt'?'text/plain':'application/octet-stream';
     fs.mkdirSync(path.dirname(local),{recursive:true});
     fs.writeFileSync(local,bytes.subarray(start,start+size),{flag:'wx',mode:0o600});
     start+=size;
     saved.push({id,name,size,mime,path:local});
     db.prepare('INSERT INTO lounge_files VALUES(?,?,?,?,?,?,?)').run(id,room,seq,name,size,mime,local);
    }
   }
   db.prepare('UPDATE room_requests SET seq=? WHERE room=? AND request=?').run(seq,room,requestId);
   db.exec('COMMIT');
   return {seq,files:saved};
  }catch(e){
   db.exec('ROLLBACK');
   for(const f of saved)try{fs.unlinkSync(f.path)}catch{}
   throw e;
  }finally{clearTimeout(batch?.timer);uploads.delete(key)}
 }

 db.exec(`CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY,title TEXT,members TEXT,created INTEGER);
 CREATE TABLE IF NOT EXISTS desktop_group_members(room TEXT,profile TEXT,binding TEXT,PRIMARY KEY(room,profile));
 CREATE TABLE IF NOT EXISTS desktop_rooms(room TEXT PRIMARY KEY,profile TEXT,binding TEXT);
 CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY,room TEXT,author TEXT,body TEXT,created INTEGER);
 CREATE TABLE IF NOT EXISTS lounge_files(id TEXT PRIMARY KEY,room TEXT,seq INTEGER,name TEXT,size INTEGER,mime TEXT,path TEXT);
 CREATE INDEX IF NOT EXISTS lounge_file_seq ON lounge_files(room,seq);
 CREATE TABLE IF NOT EXISTS lounge_seen(room TEXT,profile TEXT,binding TEXT,seq INTEGER NOT NULL,PRIMARY KEY(room,profile,binding));
 CREATE TABLE IF NOT EXISTS room_requests(room TEXT,request TEXT,seq INTEGER,result TEXT,PRIMARY KEY(room,request));
 CREATE INDEX IF NOT EXISTS room_seq ON messages(room,seq);`);
 const profiles=loungeProfiles(db,agents);
 const running=new Map();
 const desktopRoom=id=>db.prepare('SELECT * FROM desktop_rooms WHERE room=?').get(id);
 function desktopBinding(id){
  const b=agents.current(agents.profile(id));
  return b?.adapterId==='builtin.codex-desktop'?b.id:null;
 }
 function bindingMismatchFor(roomId,members){
  if(members.length===1){
   const p=members[0];
   if(!agents.active(p))return false;
   return (desktopRoom(roomId)?.binding??null)!==desktopBinding(p);
  }
  return members.some(p=>agents.active(p)&&(db.prepare('SELECT binding FROM desktop_group_members WHERE room=? AND profile=?').get(roomId,p)?.binding??null)!==desktopBinding(p));
 }
 async function syncRoomBinding(roomId,members){
  check(!running.has(roomId),'请先停止当前回复后再同步绑定');
  db.exec('BEGIN IMMEDIATE');
  try{
   if(members.length===1){
    const p=members[0];
    check(agents.active(p),'请先启用该助手并选择有效接入');
    const cur=desktopBinding(p);
    db.prepare('DELETE FROM desktop_rooms WHERE room=?').run(roomId);
    if(cur)db.prepare('INSERT INTO desktop_rooms VALUES(?,?,?)').run(roomId,p,cur);
    db.prepare('DELETE FROM lounge_seen WHERE room=? AND profile=?').run(roomId,p);
   }else{
    db.prepare('DELETE FROM desktop_group_members WHERE room=?').run(roomId);
    for(const p of members){
     if(!agents.active(p))continue;
     const cur=desktopBinding(p);
     if(cur)db.prepare('INSERT INTO desktop_group_members VALUES(?,?,?)').run(roomId,p,cur);
     db.prepare('DELETE FROM lounge_seen WHERE room=? AND profile=?').run(roomId,p);
    }
   }
   db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e}
  for(const p of members)await agents.evict?.(p);
  return {id:roomId,desktop:!!desktopRoom(roomId),bindingMismatch:bindingMismatchFor(roomId,members)};
 }
 const rows=(room,before=Number.MAX_SAFE_INTEGER)=>db.prepare('SELECT * FROM messages WHERE room=? AND seq<? ORDER BY seq DESC LIMIT 80').all(room,before).reverse();
 const add=(room,user,text)=>db.prepare('INSERT INTO messages(room,author,body,created) VALUES(?,?,?,?)').run(room,user,text,Date.now());
 return async function lounge({operation,id,title,members,text="",attachments=[],fileId,offset,data,target,keys,stamp,automatic,journal,before,roundLimit=1,chatMode='codex',requestId=randomUUID(),confirm=false,revision,revisions={}},notify=()=>{}){
  if(operation==='list')return db.prepare('SELECT *, (SELECT coalesce(nullif(body,\'\'),(SELECT group_concat(name,\'、\') FROM lounge_files WHERE seq=messages.seq)) FROM messages WHERE room=rooms.id ORDER BY seq DESC LIMIT 1) preview, (SELECT max(created) FROM messages WHERE room=rooms.id) latest FROM rooms ORDER BY coalesce(latest,created) DESC').all().map(r=>{
   const list=JSON.parse(r.members);
   return {...r,desktop:!!desktopRoom(r.id),bindingMismatch:bindingMismatchFor(r.id,list),members:list};
  });
  if(operation==='search'){
   check(typeof text==='string'&&text.length<=300);
   return db.prepare('SELECT DISTINCT room FROM messages WHERE instr(lower(body),lower(?))>0').all(text).map(x=>x.room)
  }
  if(operation==='create'){
   check(Array.isArray(members)&&members.length&&new Set(members).size===members.length&&members.every(x=>agents.active(x)),'请选择已启用助手');
   check(typeof title==='string'&&title.trim()&&title.length<=96);
   const key=randomUUID();
   const desktops=members.filter(desktopBinding);
   for(const p of desktops)check(confirm===true&&agents.profile(p).revision===(members.length===1?revision:revisions[p]),'请重新核对原生账号和会话成员');
   db.exec('BEGIN IMMEDIATE');
   try{
    for(const p of desktops){
     const table=members.length===1?'desktop_rooms':'desktop_group_members';
     db.prepare('INSERT INTO '+table+' VALUES(?,?,?)').run(key,p,desktopBinding(p));
    }
    db.prepare('INSERT INTO rooms VALUES(?,?,?,?)').run(key,title.trim(),JSON.stringify(members),Date.now());
    db.exec('COMMIT');
   }catch(e){db.exec('ROLLBACK');throw e}
   return key;
  }
  const room=db.prepare('SELECT * FROM rooms WHERE id=?').get(id);
  check(room,'会话不存在');
  const roomMembers=JSON.parse(room.members);
  if(operation==='delete'){
   check(confirm===true,'请确认删除会话');
   check(!running.has(id),'请先停止当前回复后再删除会话');
   const isPrivate=roomMembers.length===1;
   db.exec('BEGIN IMMEDIATE');
   try{
    for(const p of roomMembers){
     // Keep shared owner-private thread intact when deleting a direct room; retire room-specific slots.
     resetNativeThread(db,{profile:p,conversationKey:id,roomId:id});
    }
    db.prepare('DELETE FROM messages WHERE room=?').run(id);
    db.prepare('DELETE FROM lounge_files WHERE room=?').run(id);
    db.prepare('DELETE FROM lounge_seen WHERE room=?').run(id);
    db.prepare('DELETE FROM room_requests WHERE room=?').run(id);
    db.prepare('DELETE FROM desktop_rooms WHERE room=?').run(id);
    db.prepare('DELETE FROM desktop_group_members WHERE room=?').run(id);
    db.prepare('DELETE FROM lounge_grants WHERE room=?').run(id);
    db.prepare('DELETE FROM lounge_contexts WHERE room=?').run(id);
    db.prepare('DELETE FROM rooms WHERE id=?').run(id);
    db.exec('COMMIT');
   }catch(e){db.exec('ROLLBACK');throw e}
   if(dir){
    try{
     const folder=containedPlainPath(dir,path.join(dir,'attachments',id));
     if(fs.existsSync(folder))fs.rmSync(folder,{recursive:true,force:true});
    }catch{}
   }
   if(!isPrivate){for(const p of roomMembers)await agents.evict?.(p)}
   return {deleted:true,id};
  }
  if(operation==='syncBinding'){
   check(confirm===true,'请确认同步绑定');
   return syncRoomBinding(id,roomMembers);
  }
  if(operation==='memoryPreview'||operation==='memoryGrant'){
   check(roomMembers.includes(target)&&agents.active(target),'请选择本会话的有效助手');
   if(roomMembers.length===1&&!running.has(id)&&bindingMismatchFor(id,roomMembers)){
    await syncRoomBinding(id,roomMembers);
   }
   const pinned=desktopRoom(id)||db.prepare('SELECT binding FROM desktop_group_members WHERE room=? AND profile=?').get(id,target);
   check((pinned?.binding??null)===desktopBinding(target),'请恢复原生账号绑定或先同步当前绑定');
   if(operation==='memoryPreview')return profiles.preview(room,target);
   check(!running.has(id),'请先停止当前回复再修改授权');
   return profiles.save(room,target,{keys,stamp,automatic,journal,confirm})
  }
  if(operation==='stop'){
   const current=running.get(id);
   current?.abort();
   return !!current;
  }
  if(operation==='resetThread'){
   const list=JSON.parse(room.members);
   check(list.includes(target)&&!running.has(id),'请先停止当前回复并核对成员');
   const b=agents.current(agents.profile(target));
   const isPrivate=list.length===1;
   const retired=resetNativeThread(db,{profile:target,binding:b?.id,conversationKey:isPrivate?'owner-private':id,roomId:id});
   // Keep warm pooled provider alive so resetting a thread never triggers a 2-minute cold process restart.
   return {reset:true,retired};
  }
  if(operation==='history')return rows(id,before);
  check(typeof requestId==='string'&&/^[a-zA-Z0-9_-]{8,80}$/.test(requestId),'请求编号无效');
  if(operation==='receipt'){
   const message=db.prepare('SELECT m.* FROM messages m JOIN room_requests r ON m.room=r.room AND m.seq=r.seq WHERE r.room=? AND r.request=?').get(id,requestId);
   return message?{message,files:db.prepare('SELECT id,seq,name,size,mime FROM lounge_files WHERE room=? AND seq=? ORDER BY rowid').all(id,message.seq)}:null;
  }
  if(operation==='files')return db.prepare('SELECT id,seq,name,size,mime FROM lounge_files WHERE room=? ORDER BY seq DESC,rowid').all(id);
  if(operation==='resolveFile'){
   const f=db.prepare('SELECT * FROM lounge_files WHERE room=? AND id=?').get(id,fileId);
   check(f&&filePath(id,f.id,f.name)===f.path&&fs.existsSync(f.path)&&fs.statSync(f.path).isFile(),'附件已移动或不存在');
   return f.path;
  }
  if(operation==='stage')return stage(id+':'+requestId,offset,data);
  if(operation==='compact'){
   const membersNow=roomMembers;
   check(confirm===true&&membersNow.includes(target)&&agents.profile(target).revision===revision&&!running.has(id),'请重新核对会话与档案');
   if(membersNow.length===1&&bindingMismatchFor(id,membersNow)){
    await syncRoomBinding(id,membersNow);
   }
   const personal=profiles.resolve(room,target);
   const isPrivate=membersNow.length===1;
   const conversationKey=isPrivate?'owner-private':id;
   const chatCwd=chatWorkspaceDir(agents.config?.(),isPrivate?'owner-'+target:'lounge-'+id);
   const control=new AbortController();running.set(id,control);
   try{return await agents.invoke(target,{operation:'compact',roomId:id,conversationKey,chatCwd,channelType:'lounge',sessionOptions:{conversationKey,privateChat:isPrivate},payload:{assertContext:personal?.verify},source:'compact-'+id+'-'+requestId,capability:'compact',timeout:240000,signal:control.signal})}
   finally{running.delete(id)}
  }
  const membersHere=roomMembers;
  let migratedPrivate=false;
  if(membersHere.length===1&&agents.active(membersHere[0])&&!running.has(id)&&bindingMismatchFor(id,membersHere)){
   await syncRoomBinding(id,membersHere);
   migratedPrivate=true;
  }
  const desktop=desktopRoom(id);
  if(desktop){
   check(membersHere.length===1&&desktop.profile===membersHere[0]&&agents.active(desktop.profile)&&desktopBinding(desktop.profile)===desktop.binding,'请恢复原生账号绑定后再使用该会话');
   if(operation==='desktopThread'){
    check(!running.has(id),'请等待当前回复完成');
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_lounge'").get())return null;
    profiles.resolve(room,desktop.profile);
    const chatCwd=chatWorkspaceDir(agents.config?.(),'owner-'+desktop.profile);
    const cfg=agents.config?.()||{};
    const client=agents.provider(agents.profile(desktop.profile),agents.current(agents.profile(desktop.profile)),chatCwd?{...cfg,workspace:chatCwd,chatCwd}:cfg);
    for(const slot of ['owner-private',id]){
     const scope=JSON.stringify([desktop.profile,desktop.binding,slot,client.cwd,client.home]);
     const found=db.prepare('SELECT thread FROM native_lounge WHERE scope=?').get(scope)?.thread;
     if(found)return found;
    }
    return null;
   }
   check(['chat','codex'].includes(chatMode),'不支持的对话模式');
   if(!migratedPrivate)check(roundLimit===1&&revision===agents.profile(desktop.profile).revision,'请刷新档案，桌面仅支持单次回应');
   else roundLimit=1;
  }
  check(operation==='send'&&typeof text==='string'&&Array.isArray(attachments)&&attachments.length<=8&&(text.trim()||attachments.length)&&text.length<=8000,'消息无效');
  check(!target||membersHere.includes(target),'助手不在本会话');
  const intent=artIntent(text,membersHere.map(p=>{
   const profile=agents.read?.(p);
   return {id:p,name:profile?.name||profile&&agents.view?.(profile)?.label};
  }));
  if(intent){
   check(!intent.blocked,'此请求要求离线处理，未发送给原生绘画服务');
   check(!attachments.length,'原生绘画使用本轮文字，请移除附件后重试');
   check(!running.has(id)&&!bindingMismatchFor(id,membersHere),'请等待回复结束并核对会话绑定');
   const candidates=membersHere.map(p=>{
    const ready=agents.active(p)&&agents.checks.get(p)?.capabilities.includes('text');
    return {id:p,ready,adapter:ready&&agents.current(agents.profile(p))?.adapterId};
   });
   const {artist,engine,prompt}=chooseArtist(intent,candidates,target);
   const actor=snapshot(agents,artist);
   const event=detail=>{try{notify({room:id,requestId,chatMode:'visual',...detail})}catch{}};
   const control=new AbortController(),signal=control.signal;
   const current=()=>!signal.aborted&&running.get(id)===control&&!bindingMismatchFor(id,membersHere);
   running.set(id,control);
   try{
    const {seq}=save(id,requestId,text.trim(),[]);
    const message=n=>db.prepare('SELECT * FROM messages WHERE room=? AND seq=?').get(id,n);
    event({kind:'accepted',message:message(seq),skipped:[],files:[]});
    event({kind:'started',profile:artist});
    let outcome;
    try{
     const {image,detail}=await drawOne({actor,engine,prompt,agents,source:'art-'+id+'-'+seq,signal,current});
     check(current(),'绘画已停止');
     const outputId=add(id,artist,detail).lastInsertRowid;
     const files=[attachImage(image,{filePath,room:id,db},outputId,'随手画')];
     outcome={id:artist,status:'sent',outputId,files};
    }catch(e){outcome={id:artist,status:signal.aborted?'stopped':'failed',reason:publicText(e.message,200)}}
    event({kind:'finished',profile:artist,...outcome,message:outcome.outputId?message(outcome.outputId):null});
    db.prepare('UPDATE room_requests SET result=? WHERE room=? AND request=?').run(JSON.stringify([outcome]),id,requestId);
    return [outcome];
   }finally{running.delete(id)}
  }
  const selected=[],results=[];
  const event=detail=>{try{notify({room:id,requestId,...detail})}catch{}};
  for(const p of target?[target]:membersHere){
   const pinned=desktop||db.prepare('SELECT binding FROM desktop_group_members WHERE room=? AND profile=?').get(id,p);
   const verified=agents.checks.get(p);
   const reason=!agents.active(p)?'未启用或不可用':
    (pinned?.binding??null)!==desktopBinding(p)?'原生账号绑定已变化，请先点击「同步当前绑定」或新建会话':
    !verified?'尚未核验连接':!verified.capabilities.includes('text')?'文本能力未通过核验':'';
   if(reason)results.push({id:p,status:'skipped',reason});
   else selected.push(p);
  }
  if(!selected.length){
   if(membersHere.length===1)check(false,results[0].reason);
   return results;
  }
  check(Number.isInteger(roundLimit)&&roundLimit>=1&&roundLimit<=30);
  check(!running.has(id),'本会话仍在响应，可先停止');
  const control=new AbortController();
  running.set(id,control);
  try{
  const {seq,files}=save(id,requestId,text.trim(),attachments);
  const message=n=>db.prepare('SELECT * FROM messages WHERE room=? AND seq=?').get(id,n);
  event({kind:'accepted',message:message(seq),skipped:results.slice(),files:files.map(({path,...f})=>({...f,seq})),...(migratedPrivate?{migrated:true,desktop:!!desktop}:{})});
  const mentioned=!target&&membersHere.length>1?detectMentions(text,selected,agents):[];
  const initialRecipients=mentioned.length?mentioned:selected;
  const activeRoles=mentioned.length&&roundLimit===1?mentioned:selected;
  const priority=target?[target]:mentioned;
  const exchange=new AutonomousExchange({scope:{mode:'casual',conversationId:id},roles:activeRoles,priority,initialRecipients,roundLimit,sourceMessageIds:[seq]});
  await runIndependentExchange(exchange,{signal:control.signal,roles:()=>activeRoles,invoke:async turn=>{
   const p=turn.role;
   event({kind:'started',profile:p});
   let outcome;
   try{
    control.signal.throwIfAborted();
    const binding=agents.current(agents.profile(p));
    const native=!!agents.adapters?.get(binding?.adapterId)?.nativeSession;
    // Snapshot before dispatch: a peer finishing during this call is still unread.
    const first=turn.round===1;
    const until=first?seq:Number(turn.peerOutputId);
    check(Number.isSafeInteger(until),'缺少新消息');
    const personal=profiles.resolve(room,p,text,{freeChat:roundLimit>1,persistent:native});
    const seen=native?db.prepare('SELECT seq FROM lounge_seen WHERE room=? AND profile=? AND binding=?').get(id,p,binding.id)?.seq:null;
    const after=native?(seen??seq-1):0;
    const recent=db.prepare(`SELECT author,body FROM messages WHERE room=? AND seq>? AND seq<=?
      AND (?=0 OR (author<>? AND author<>'user') OR seq=?) ORDER BY seq DESC LIMIT 12`)
      .all(id,after,until,Number(native),p,seq).reverse();
    const context=recent.map(({author,body})=>{
     const label=author==='user'?'用户':author===p?'你':agents.read?.(author)?.name||'助手'+(membersHere.indexOf(author)+1);
     return label+'：'+(body||'（附件）');
    });
    while(context.length>1&&context.join('\n').length>12000)context.shift();
    const prompt=first&&recent.length===1?text.trim():context.join('\n');
    const isPrivate=membersHere.length===1;
    // Keep user bubbles completely pure: zero machine prefix on direct chats.
    const cleanPrompt=isPrivate&&native?text.trim():prompt;
    const externalHint=!personal&&!native&&(membersHere.length>1||roundLimit>1)?exchange.instructions(turn):'';
    const payload=modelInput(cleanPrompt,first?files:[]);
    const rpgCtx=typeof getRpgContext==='function'?getRpgContext(id):null;
    const rpgSystem=rpgCtx?.injected&&rpgCtx.systemContext?rpgCtx.systemContext:'';
    if(!native){
     const system=[personal?.system,rpgSystem,externalHint].filter(Boolean).join('\n\n');
     if(system)payload.system=system;
    }
    if(personal)payload.assertContext=personal.verify;
    if(desktop)payload.chatMode=chatMode;
    const conversationKey=isPrivate?'owner-private':id;
    const chatCwd=chatWorkspaceDir(agents.config?.(),isPrivate?'owner-'+p:'lounge-'+id);
    const nativeSystemContext=[personal?.system,rpgSystem].filter(Boolean).join('\n\n');
    const sessionOptions={conversationKey,privateChat:isPrivate,title:isPrivate?'栖羽终端 · 私聊':'栖羽终端 · '+room.title.slice(0,24),...(native&&nativeSystemContext?{systemContext:nativeSystemContext}:{})};
    let streamUnlocked=isPrivate,lastDelta='';
    const onProgress=raw=>{
     if(control.signal.aborted||typeof raw!=='string')return;
     if(rpgCtx?.hasMcpTools && ('```rpgmap-tool'.startsWith(raw.trimStart().toLowerCase()) || /^\s*```rpgmap-tool/i.test(raw)))return;
     if(!raw||raw===lastDelta)return;
     lastDelta=raw;
     if(!streamUnlocked){
      const trimmed=raw.trimStart();
      if(!trimmed)return;
      if('[SILENT]'.startsWith(trimmed)||trimmed.startsWith('[SILENT]'))return;
      if(trimmed.length<12)return;
      streamUnlocked=true;
     }
     event({kind:'delta',profile:p,text:raw});
    };
    const timeout=desktop?240000:native?180000:85000;
    const source=id+'-'+seq+'-'+turn.round;
    const invoke=(step=0,turnPayload=payload)=>agents.invoke(p,{
     operation:'chat',roomId:id,conversationKey,chatCwd,channelType:'lounge',sessionOptions,
     signal:control.signal,capability:'text',source:step?source+'-rpgmap-'+step:source,
     timeout,payload:turnPayload,onQueued:detail=>event({kind:'queued',profile:p,detail}),onProgress
    });
    const followUps=[];
    const useRpgLoop=rpgCtx?.injected&&rpgCtx.hasMcpTools&&typeof callRpgmapTool==='function';
    const result=useRpgLoop
     ?await runRpgmapToolLoop({
       initialPrompt:payload.text,
       maxCalls:MAX_RPGMAP_TOOL_CALLS_PER_TURN,
       signal:control.signal,
       callTool:(name,args)=>callRpgmapTool(name,args,{roomId:id,grantId:rpgCtx.mcpGrantId}),
       onToolEvent:info=>event({...info,profile:p}),
       invoke:async(nextText,step)=>{
        if(!step)return invoke();
        personal?.verify();
        // Native threads keep the earlier turn. Stateless adapters need the request
        // and the prior public results. Never resubmit the original attachments.
        if(!native)followUps.push(nextText);
        const nextPayload={...payload,text:native?nextText:[payload.text,...followUps].join('\n\n')};
        delete nextPayload.attachments;
        return invoke(step,nextPayload);
       },
      })
     :await invoke();
    control.signal.throwIfAborted();
    personal?.verify();
    check(typeof result?.text==='string'&&result.text.length<=32000);
    if(native)db.prepare('INSERT INTO lounge_seen VALUES(?,?,?,?) ON CONFLICT(room,profile,binding) DO UPDATE SET seq=max(seq,excluded.seq)').run(id,p,binding.id,until);
    // Old clients may still emit a control block. Only the scheduler controls continuation.
    const clean=splitReply(result.text);
    const decision=exchange.parse(stripExchangeControls(clean.text),turn);
    const outputId=decision.text?add(id,p,decision.text).lastInsertRowid:null;
    if(outputId&&personal){
     try{personal.log.save(clean.actions,seq,outputId,decision.text)}
     catch{event({kind:'memoryError',profile:p})}
    }
    exchange.record(turn,decision,{sent:!!outputId,outputId});
    outcome={id:p,outputId,status:outputId?'sent':'silent',...(result?.timings?{timings:result.timings}:{})};
    if(outputId&&native&&result?.usage){
     agents.scheduleAutoCompact?.(p,{roomId:id,conversationKey,chatCwd,channelType:desktop&&chatMode==='codex'?'lounge-codex':(isPrivate?'owner-chat':'group-chat'),sessionOptions,usage:result.usage,onStatus:status=>event({kind:'compact',profile:p,...status})});
    }
   }catch(error){
    const aborted=control.signal.aborted;
    const reason=aborted?'已停止':publicText(error?.message,200)||'模型调用失败';
    outcome={id:p,status:aborted?'stopped':'failed',reason};
    exchange.failRole(p);
   }
   results.push(outcome);
   event({kind:'finished',profile:p,chatMode,files:outcome.files,status:outcome.status,...(outcome.reason?{reason:outcome.reason}:{}),...(outcome.timings?{timings:outcome.timings}:{}),message:outcome.outputId?message(outcome.outputId):null});
  }});
  db.prepare('UPDATE room_requests SET result=? WHERE room=? AND request=?').run(JSON.stringify(results),id,requestId);
  return results;
  }finally{running.delete(id)}
 };
}
