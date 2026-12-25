import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {requireOk} from './extension-contracts.mjs';
import {containedPlainPath} from './backup-service.mjs';

export function chatWorkspaceDir(config,scopeName='shared'){
 const base=config?.chatWorkspace;
 if(!base||typeof base!=='string')return config?.workspace;
 const safe=String(scopeName||'shared').replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,64)||'shared';
 const dir=containedPlainPath(base,path.join(base,safe));
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 return dir;
}

export function resetNativeThread(db,{profile,binding,conversationKey,roomId}={}){
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_lounge'").get())return false;
 const keys=[...new Set([conversationKey,roomId].filter(Boolean))];
 let changed=0;
 for(const k of keys){
  const r=db.prepare(`UPDATE native_lounge SET scope=json_array('retired',?,scope)
   WHERE json_extract(scope,'$[0]')=? AND (? IS NULL OR json_extract(scope,'$[1]')=?) AND json_extract(scope,'$[2]')=?`).run(randomUUID(),profile,binding||null,binding||null,k);
  changed+=r.changes;
 }
 if(roomId&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lounge_seen'").get()){
  db.prepare('DELETE FROM lounge_seen WHERE room=? AND profile=? AND (? IS NULL OR binding=?)').run(roomId,profile,binding||null,binding||null);
 }
 return changed>0;
}

// Only the trusted adapter sees this binding. Never accept thread IDs from IPC.
export function nativeLounge(db,profile,binding,room,client,signal,role='codex',options={}){
 const workspace=options.cwd||client.cwd;
 const slot=options.conversationKey||room;
 const key=JSON.stringify([profile,binding,slot,workspace,client.home]);
 db.exec('CREATE TABLE IF NOT EXISTS native_lounge(scope TEXT PRIMARY KEY, thread TEXT UNIQUE NOT NULL)');
 if(client.desktopBridge&&!options.skipDesktopCheck){
  const row=db.prepare('SELECT profile,binding FROM desktop_rooms WHERE room=?').get(room)
   ??db.prepare('SELECT profile,binding FROM desktop_group_members WHERE room=? AND profile=?').get(room,profile);
  requireOk(row?.profile===profile&&row.binding===binding,'未授权的桌面会话');
 }
 const read=()=>db.prepare('SELECT thread FROM native_lounge WHERE scope=?').get(key)?.thread;
 let thread=read();
 // Seamless upgrade: inherit an existing direct-room thread into the shared owner-private slot.
 if(!thread&&slot==='owner-private'&&room&&room!==slot){
  const legacyKey=JSON.stringify([profile,binding,room,workspace,client.home]);
  const legacyThread=db.prepare('SELECT thread FROM native_lounge WHERE scope=?').get(legacyKey)?.thread;
  if(legacyThread){
   db.prepare('UPDATE native_lounge SET scope=? WHERE scope=?').run(key,legacyKey);
   thread=legacyThread;
  }
 }
 function assertCurrent(){
  signal.throwIfAborted();
  if(!options.skipRoomCheck){
   const members=db.prepare('SELECT members FROM rooms WHERE id=?').get(room);
   requireOk(members&&JSON.parse(members.members).includes(profile),'会话绑定已变更');
  }
  requireOk(read()===thread,'会话绑定已变更');
 }
 assertCurrent();
 const defaultTitle=slot==='owner-private'?'栖羽终端 · 私聊':
  slot.startsWith('qq-group:')?'栖羽终端 · QQ群 '+slot.slice(9):
  client.desktopBridge?'栖羽终端 · '+room.slice(0,8):'栖羽终端 · 原生闲聊';
 const baseSystem=options.privateChat===true
  ?'你正在通过栖羽终端与对方自由聊天，按你的原生记忆和日常习惯自然交流即可，不需要套话。'
  :'这是栖羽终端的群聊，按日常习惯自然接话即可；无需插话时只回 [SILENT]。';
 const systemContext=typeof options.systemContext==='string'?options.systemContext.trim():'';
 const loungeSystem=options.loungeSystem??(systemContext?[baseSystem,systemContext].join('\n\n'):baseSystem);
 return {sessionId:thread,persistentConversation:true,ownedConversation:{
  loungeSystem,
  systemContext,
  privateChat:options.privateChat===true,
  role,kind:'casual',workspace,title:options.title||defaultTitle,assertCurrent,
  onSessionInvalidated(badId){
   if(!thread||badId&&badId!==thread)return;
   db.prepare("UPDATE native_lounge SET scope=json_array('retired',?,scope) WHERE scope=?").run(randomUUID(),key);
   thread=undefined;
  },
  onNativeSession(id){
   assertCurrent();
   requireOk(typeof id==='string'&&id.length>0&&(!thread||thread===id),'原生会话不匹配');
   if(!thread){
    db.prepare('INSERT INTO native_lounge VALUES(?,?)').run(key,id);
    thread=id;
   }
  }
 }};
}
