import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {openPrivateDatabase} from '../sqlite-store.mjs';
import {requireOk} from '../extension-contracts.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const maxSize=24000;

// Group dispatch reads only authorized references. A private conversation
// may auto-select confirmed supplements, never candidates or native history.
function notes(db,root,id,group,refs,channel){
 const ids=source=>refs?.filter(r=>r.source===source).map(r=>r.id);
 const local=ids('local'),imported=ids('import'),rows=[];
 if(root&&(!local||local.length)&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)){
  const file=path.join(root,'.local','profiles',id,'notes.sqlite');
  if(fs.existsSync(file)){
   const store=openPrivateDatabase(file,{readOnly:true});
   try{
    const sql=`SELECT id,version,title,content,sources FROM notes
      WHERE role=? AND scope='local-profile' AND group_id='' AND project_id=''
      AND status='confirmed' AND confirmed_at IS NOT NULL AND (expires_at IS NULL OR expires_at>?)
      AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY updated_at DESC,id`;
    const filter=local?JSON.stringify(local):null;
    for(const n of store.prepare(sql).all(id,Date.now(),filter,filter)){
     const [origin,parent]=JSON.parse(n.sources);
     if(!origin?.id)continue;
     if(parent&&!store.prepare("SELECT 1 FROM notes WHERE role=? AND id=? AND version=? AND status='confirmed' AND (expires_at IS NULL OR expires_at>?)").get(id,parent.id,parent.version,Date.now()))continue;
     rows.push({...n,source:'local',shared:!!origin.sender})
    }
   }finally{store.close()}
  }
 }
 if((!imported||imported.length)&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_archive'").get()){
  const filter=imported?JSON.stringify(imported):null;
  const sql=`SELECT a.id,a.version,a.revision,a.scope,a.source AS sources,a.original,
    (SELECT payload FROM library_edits e WHERE e.id=a.id AND e.revision<=a.revision ORDER BY revision DESC LIMIT 1) AS edit
    FROM library_archive a WHERE kind='memory' AND profile=? AND json_extract(original,'$.origin')='补充记忆'
    AND (expires IS NULL OR expires>?) AND (? IS NULL OR a.id IN (SELECT value FROM json_each(?)))
    ORDER BY changed DESC,a.id`;
  for(const r of db.prepare(sql).all(id,Date.now(),filter,filter)){
   const original=JSON.parse(r.original);
   if(original.groupId&&String(original.groupId)!==group)continue;
   const privateLike=channel==='private'||channel==='qq-private';
   if(/source-private|私聊/.test(r.scope)||!privateLike&&/desktop-private/.test(r.scope))continue;
   // Unknown migration scopes must never become automatic private grants.
   if(channel!=='qq'){
    const allowed=r.scope==='local-profile'||privateLike&&r.scope==='desktop-private';
    if(!allowed||original.groupId||original.group_id||original.projectId||original.project_id)continue
   }
   const scoped=r.scope.match(/(?:群聊|外群|group)\D*(\d{5,15})/i);
   if(scoped&&scoped[1]!==group)continue;
   const {title,content}=r.edit?JSON.parse(r.edit):original;
   rows.push({id:r.id,version:r.version,revision:r.revision,title,content,source:'import',sources:[r.sources,r.scope]})
  }
 }
 return rows.filter(n=>typeof n.content==='string'&&n.content.trim()&&typeof n.title==='string')
}

export function chatProfile(db,agents,a,g,channel='qq',automatic=false){
 const p=agents.read(a.id),b=agents.current(agents.profile(a.id));
 requireOk(p&&b&&a.binding===b.id,'请重新核对助手与账号绑定');
 const soul={name:p.name||b.model||'助手',bio:p.bio||''};
 const scope=[g.id,a.id,a.qq,a.binding,b.adapterId,b.url,b.model];
 if(channel==='qq-private')scope.unshift('qq-private');
 else if(channel!=='qq')scope.unshift('lounge',channel);
 const refs=g.memoryGrants?.[a.id]||[];
 const read=selection=>notes(db,agents.root,a.id,g.id,selection,channel).map(n=>{
  const {id,source,version,title,content,revision,shared}=n;
  return {id,source,version,revision,shared,title,content,key:digest([scope,n])}
 });
 const keys=new Set(refs.map(r=>r.key));
 function withinBudget(items){
  let remaining=maxSize;
  return items.filter(n=>{
   const size=n.title.length+n.content.length;
   if(size>remaining)return false;
   remaining-=size;
   return true
  })
 }
 const selected=()=>automatic?withinBudget(read()):refs.length?read(refs).filter(n=>keys.has(n.key)):[];
 const stamp=digest([scope,soul,refs,automatic]);
 return {
  preview(){
   const available=read(),auto=new Set(withinBudget(available).map(n=>n.key));
   const items=available.map(n=>({...n,auto:auto.has(n.key),selected:(automatic?auto:keys).has(n.key)}));
   return {soul,stamp,items,maxSize,automatic,invalid:automatic?0:refs.length-items.filter(n=>n.selected).length}
  },
  grant(v){
   requireOk(v.confirm===true&&v.stamp===stamp&&Array.isArray(v.keys)&&new Set(v.keys).size===v.keys.length,'群聊或档案已变化，请重新预览');
   if(channel==='private'&&v.automatic===true)return null;
   const chosen=v.keys.length?read().filter(n=>v.keys.includes(n.key)):[];
   requireOk(chosen.length===v.keys.length,'记忆来源或版本已失效，请重新预览');
   requireOk(chosen.reduce((len,n)=>len+n.title.length+n.content.length,0)<=maxSize,'所选内容超过会话记忆预算，请减少勾选');
   return chosen.map(({source,id,version,revision,key})=>({source,id,version,revision,key}))
  },
  resolve(){
   const active=selected();
   const fingerprint=digest(active.map(n=>n.key));
   const memory=active.map(n=>({title:n.title,content:n.content,...(n.shared?{origin:'经确认的定向摘要，不是本人经历'}:{})}));
   return {soul,memory,episodeScope:digest(scope),identity:digest([scope,soul]),keys:active.map(n=>n.key),current(){
    const latest=agents.read(a.id),binding=agents.current(agents.profile(a.id));
    return latest?.revision===p.revision&&binding?.id===a.binding&&digest(selected().map(n=>n.key))===fingerprint
   }}
  }
 }
}

