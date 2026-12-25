import {episodes,initEpisodes} from './episodes.mjs';
import {randomUUID} from 'node:crypto';
import {chatProfile} from './chat-profile.mjs';
import {requireOk as check} from '../extension-contracts.mjs';

const trusted=new Set(['builtin.codex-desktop','builtin.codex','builtin.dsh','local.api','local.agy']);

export function loungeProfiles(db,agents){
 initEpisodes(db);
 db.exec(`CREATE TABLE IF NOT EXISTS lounge_grants(room TEXT,profile TEXT,binding TEXT,refs TEXT,PRIMARY KEY(room,profile,binding));
 CREATE TABLE IF NOT EXISTS lounge_contexts(room TEXT,profile TEXT,binding TEXT,identity TEXT,keys_json TEXT,PRIMARY KEY(room,profile,binding));`);
 function access(room,id,optional=false){
  const b=agents.current(agents.profile(id));
  if(!trusted.has(b?.adapterId)||!agents.read){
   check(optional,'该接入不支持大厅记忆');
   return null
  }
  const tuple=[room.id,id,b.id],single=JSON.parse(room.members).length===1;
  const row=db.prepare('SELECT refs FROM lounge_grants WHERE room=? AND profile=? AND binding=?').get(...tuple);
  const memoryGrants={[id]:row?JSON.parse(row.refs):[]};
  const profile=chatProfile(db,agents,{id,binding:b.id},{id:room.id,memoryGrants},single?'private':'group',single&&!row);
  return {tuple,profile,single,native:!!agents.adapters.get(b.adapterId)?.nativeSession}
 }
 // Keep the old thread reserved, but never resume it with reduced permissions.
 function sync(tuple,ctx,single=false){
  const old=db.prepare('SELECT * FROM lounge_contexts WHERE room=? AND profile=? AND binding=?').get(...tuple);
  const keys=JSON.stringify(ctx.keys);
  if(old?.identity===ctx.identity&&old.keys_json===keys)return;
  if(old&&(old.identity!==ctx.identity||JSON.parse(old.keys_json).some(k=>!ctx.keys.includes(k)))){
   const [room,id,binding]=tuple;
   if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_lounge'").get()){
    const slots=single?[room,'owner-private']:[room];
    for(const slot of slots){
     db.prepare(`UPDATE native_lounge SET scope=json_array('retired',?,scope)
      WHERE json_extract(scope,'$[0]')=? AND json_extract(scope,'$[1]')=? AND json_extract(scope,'$[2]')=?`).run(randomUUID(),id,binding,slot)
    }
   }
   db.prepare('DELETE FROM lounge_seen WHERE room=? AND profile=? AND binding=?').run(...tuple);
   void agents.evict?.(id);
  }
  db.prepare('INSERT OR REPLACE INTO lounge_contexts VALUES(?,?,?,?,?)').run(...tuple,ctx.identity,keys)
 }
 function personalLog(room,id,a,ctx,input,{allowExtract=true}={}){
  return episodes(db,{channel:a.single?'private':'group',room:room.id,profile:id,identity:ctx.episodeScope,allowExtract},input)
 }
 function memoryContext(ctx){
  const parts=[];
  const bio=typeof ctx.soul?.bio==='string'?ctx.soul.bio.trim():'';
  if(bio)parts.push('人设参考：'+bio);
  const list=Array.isArray(ctx.memory)?ctx.memory.filter(n=>n&&typeof n.content==='string'&&n.content.trim()):[];
  if(list.length){
   parts.push('相关记忆：\n'+list.map(n=>'- '+(n.title?n.title+'：':'')+n.content.trim()+(n.origin?'（'+n.origin+'）':'')).join('\n'));
  }
  return parts.join('\n\n');
 }
 function resolve(room,id,input,{freeChat=false,persistent}={}){
  const a=access(room,id,true);
  if(!a)return null;
  const isPersistent=persistent??a.native;
  const ctx=a.profile.resolve();
  // Persistent native private chats rely on native memory/threads, skipping per-turn extraction rules.
  const allowExtract=!(isPersistent&&a.single);
  const log=personalLog(room,id,a,ctx,input,{allowExtract});
  if(a.native)sync(a.tuple,{...ctx,keys:[...ctx.keys,...log.items.map(n=>n.id)]},a.single);
  const silentHint=!a.native&&(!a.single||freeChat)
   ?'无需补充时只回复 [SILENT]。'
   :'';
  const memCtx=memoryContext(ctx);
  const peerNames=a.single?[]:JSON.parse(room.members).filter(m=>m!==id).map(m=>String(agents.read?.(m)?.name||'').trim()).filter(Boolean);
  const peerLine=peerNames.length?'当前同房其他成员：'+peerNames.join('、')+'。':'';
  const bridgeNote='房间内多成员由栖羽终端桥接调度，日常对话无需调用 list_agents 查询成员。';
  const baseLine=a.native
   ?(a.single?'':peerLine+bridgeNote)
   :('你正在休息大厅'+(a.single?'私聊':'群聊，'+peerLine+bridgeNote)+'，称呼按日常习惯自然决定。');
  const system=[
   baseLine,
   silentHint,
   memCtx,
   log.recallHint,
   log.extractHint,
  ].filter(Boolean).join('\n\n');
  // Keep user bubble completely pure: no machine header or empty JSON shells prepended to user input.
  return {system,prefix:'',log,verify:()=>check(ctx.current()&&log.current(),'助手资料或记忆已变更，请重新发送')}
 }
 return {
  resolve,
  preview(room,id){
   const a=access(room,id);
   const {items,stamp,enabled}=personalLog(room,id,a,a.profile.resolve());
   return {...a.profile.preview(),episodes:{items,stamp,enabled}}
  },
  save(room,id,v){
   const a=access(room,id),{tuple,profile,single}=a;
   check(single||!v.automatic,'群聊需逐条授权');
   const refs=profile.grant(v);
   db.exec('BEGIN IMMEDIATE');
   try{
    if(v.journal)personalLog(room,id,a,profile.resolve()).configure({...v.journal,confirm:v.confirm});
    if(refs===null)db.prepare('DELETE FROM lounge_grants WHERE room=? AND profile=? AND binding=?').run(...tuple);
    else db.prepare('INSERT OR REPLACE INTO lounge_grants VALUES(?,?,?,?)').run(...tuple,JSON.stringify(refs));
    resolve(room,id);
    db.exec('COMMIT');
    return true
   }catch(error){db.exec('ROLLBACK');throw error}
  }
 }
}
