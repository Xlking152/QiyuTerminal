import {randomUUID} from 'node:crypto';
import {createInbox} from './memory-broker/inbox.mjs';

// The trusted local window may publish a bounded excerpt. No path, external
// link or role database is ever dereferenced, and no prompt is constructed.
export function createLocalExchange({host,scope,project,dual,participants:registered,now=Date.now}){
 const participants=registered||(()=>dual()?['codex','dsh']:[]);
 const owner=scope(),db=host.db,previews=new Map();
 const ensure=(ok,message)=>{if(!ok)throw Error(message)};
 const text=(value,max)=>{
  ensure(typeof value==='string'&&value.trim()&&value.length<=max&&!value.includes('\0'),'请核对摘要、标题及来源');
  return value.trim();
 };
 const same=()=>ensure(scope()===owner,'资料归属变化，请重启服务');
 const schema=`CREATE TABLE IF NOT EXISTS shared_excerpts(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, version INTEGER NOT NULL,
  title TEXT, source TEXT, summary TEXT, changed INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS shared_project ON shared_excerpts(owner,project,changed DESC)`;
 db.exec(schema);
 const find=id=>db.prepare('SELECT id,project,version,title,source,summary,changed FROM shared_excerpts WHERE owner=? AND id=? AND revoked=0').get(owner,id);
 const permissions=row=>host.read(owner,'grant:'+row.id+':'+row.version)||{};
 const resolve=(ref,summary,recipient)=>{
  if(ref.id.startsWith('local:'))return {allowed:ref.version===1,version:1};
  const row=find(ref.id);
  return {allowed:!!row&&row.summary===summary&&(!registered||!!permissions(row)[recipient]),version:row?.version};
 };
 const boxes=new Map(),legacy=new Map([['codex','dsh'],['dsh','codex']]);
 function boxFor(sender,recipient){
  const key=legacy.get(sender)===recipient?sender:'pair:'+JSON.stringify([sender,recipient]);
  if(!boxes.has(key))boxes.set(key,createInbox({
   sender,recipient,now,
   canConfirm:ref=>ref.id.startsWith('local:')||find(ref.id)?.project===project(),
   storage:{read:()=>host.read(owner,key),save:rows=>host.save(owner,key,rows)},resolveAuthorized:resolve
  }));
  return boxes.get(key);
 }
 for(const {k} of db.prepare('SELECT k FROM state WHERE id=?').all(owner)){
  if(legacy.has(k))boxFor(k,legacy.get(k));
  else if(k.startsWith('pair:'))boxFor(...JSON.parse(k.slice(5)));
 }
 const refreshSources=()=>{for(const box of boxes.values())box.invalidateSources()};
 function inbox(v){
  same();
  const ids=participants(),to=(registered?v.recipient:null)??legacy.get(v.sender);
  ensure(ids.length>=2,'需启用双助手');
  ensure(ids.includes(v.sender)&&ids.includes(to)&&v.sender!==to,'无效投递方向');
  const box=boxFor(v.sender,to);
  switch(v.operation){
   case 'list':return box.recipient.list();
   case 'history':return box.recipient.history().map(m=>({...m,archived:host.read(owner,'archive:'+m.id)===true}));
   case 'archive':{
    ensure(box.recipient.history().some(m=>m.id===v.id),'未知投递');
    host.save(owner,'archive:'+v.id,v.archived===true);return true;
   }
   case 'preview':{
    if(v.sourceRef){
     const row=find(v.sourceRef.id);
     ensure(row&&row.project===project()&&row.version===v.sourceRef.version&&(!registered||permissions(row)[v.sender]==='write'&&permissions(row)[to]),'资料已更新或不属于当前项目');
     return box.sender.preview({sourceRef:row,summary:row.summary,kind:'knowledge-summary'});
    }
    return box.sender.preview({sourceRef:{id:'local:'+randomUUID(),version:1},summary:v.summary,kind:v.kind});
   }
   case 'confirm':return box.sender.confirm({previewId:v.id,confirm:v.confirm});
   case 'revoke':return box.sender.revoke(v.id);
   case 'decide':return box.recipient.decide(v.id,v.status);
   default:throw Error('未知收件操作');
  }
 }
 function knowledge(v){
  same();
  const current=project();
  ensure(current&&current===v.project,'项目已切换，请刷新资料');
  if(v.operation==='list'){
   const rows=db.prepare('SELECT id,version,title,source,summary,changed FROM shared_excerpts WHERE owner=? AND project=? AND revoked=0 ORDER BY changed DESC,rowid DESC LIMIT 200').all(owner,current);
   const shares=new Map();
   if(participants().length>=2)for(const box of boxes.values())for(const m of box.recipient.list()){
    const list=shares.get(m.sourceRef.id)||[];
    list.push({id:m.id,sender:m.sender,recipient:m.recipient,status:m.status,version:m.sourceRef.version});
    shares.set(m.sourceRef.id,list);
   }
   return rows.map(row=>({...row,grants:permissions(row),shares:shares.get(row.id)||[]}));
  }
  for(const [id,p] of previews)if(p.expires<=now())previews.delete(id);
  if(v.operation==='preview'){
   const row=v.id?find(v.id):null;
   ensure(!v.id||row&&row.project===current&&row.version===v.version,'原版本已变化');
   const grants={};
   if(registered){
    for(const [id,mode] of Object.entries(v.grants??(row?permissions(row):{}))){
     ensure((participants().includes(id)||row&&permissions(row)[id]===mode)&&['read','write'].includes(mode),'助手已停用或授权无效');
     grants[id]=mode;
    }
    if(v.actor)ensure(row&&participants().includes(v.actor)&&permissions(row)[v.actor]==='write'&&JSON.stringify(grants)===JSON.stringify(permissions(row)),'仅允许已授权助手更新摘要');
   }
   const item={grants,id:row?.id||'knowledge:'+randomUUID(),project:current,version:(row?.version||0)+1,
    title:text(v.title,100),source:text(v.source,300),summary:text(v.summary,4000)};
   const key=randomUUID();
   if(previews.size>=32)previews.delete(previews.keys().next().value);
   previews.set(key,{item,expires:now()+300000});
   return {...item,key};
  }
  ensure(v.confirm===true,'需主人确认');
  if(v.operation==='confirm'){
   const item=previews.get(v.key)?.item;
   ensure(item&&item.project===current,'预览已过期或项目发生变化');
   previews.delete(v.key);
   const {id,title,source,summary,version,grants}=item;
   const prior=find(id);
   if(registered)for(const [k,mode] of Object.entries(grants))ensure(participants().includes(k)||prior&&permissions(prior)[k]===mode,'请重新核对授权');
   db.exec('SAVEPOINT excerpt');try{
   if(version===1)db.prepare('INSERT INTO shared_excerpts(id,owner,project,version,title,source,summary,changed) VALUES (?,?,?,?,?,?,?,?)')
    .run(id,owner,current,version,title,source,summary,now());
   else{
    const result=db.prepare('UPDATE shared_excerpts SET version=?,title=?,source=?,summary=?,changed=? WHERE id=? AND owner=? AND project=? AND version=? AND revoked=0')
     .run(version,title,source,summary,now(),id,owner,current,version-1);
    ensure(result.changes===1,'资料已变化，请重新预览');refreshSources();
   }
   if(registered)host.save(owner,'grant:'+id+':'+version,grants);
   db.exec('RELEASE excerpt');
   }catch(e){db.exec('ROLLBACK TO excerpt; RELEASE excerpt');throw e}
   return {id,version};
  }
  if(v.operation==='revoke'){
   const result=db.prepare('UPDATE shared_excerpts SET title=NULL,summary=NULL,source=NULL,revoked=1,changed=? WHERE owner=? AND project=? AND id=? AND version=? AND revoked=0')
    .run(now(),owner,current,v.id,v.version);
   ensure(result.changes===1,'原版本已变化');refreshSources();
   return {revoked:true};
  }
  throw Error('未知本机资料操作');
 }
 return {inbox,knowledge};
}
