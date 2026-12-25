import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {openPrivateDatabase} from '../sqlite-store.mjs';
import {noteTables,ensurePersonaCore} from '../role-library-schema.mjs';
import {requireOk} from '../extension-contracts.mjs';

// Called only by the owner endpoint after resolving a registered local profile.
export function profileMemory(root,id,v){
 requireOk(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)&&v.id===id,'档案归属无效');
 const db=openPrivateDatabase(path.join(root,'.local','profiles',id,'notes.sqlite'));
 try{
  db.exec(noteTables);
  ensurePersonaCore(db);
  if(v.operation==='notes')return db.prepare("SELECT id,version,title,content,sources,updated_at FROM notes WHERE role=? AND status='confirmed' ORDER BY updated_at DESC,id LIMIT 100 OFFSET ?").all(id,Number.isSafeInteger(v.offset)&&v.offset>=0?v.offset:0).map(({sources,...note})=>{
   const [origin,link]=JSON.parse(sources);
   const parent=link&&db.prepare("SELECT id,version FROM notes WHERE role=? AND id=? AND version=? AND status='confirmed'").get(id,link.id,link.version);
   return {...note,origin:origin?.id,parent:parent||null};
  });
  const now=Date.now();
  requireOk(v.confirm===true,'待主人确认');
  if(v.operation==='withdraw'){
   const r=db.prepare("UPDATE notes SET status='withdrawn',version=version+1,content='',updated_at=? WHERE role=? AND id=? AND version=? AND status='confirmed'").run(now,id,v.noteId,v.version);
   requireOk(r.changes===1,'请核对来源、归属和版本');
  }else{
   requireOk(v.operation==='memory'&&typeof v.content==='string'&&v.content.trim()&&v.content.length<=4000,'请核对内容');
   const category=v.category??'补充记忆';
   requireOk(['补充记忆','重要经历','自我理解','工程经验','长期知识'].includes(category));
   const sources=[v.receipt||{id:'local:'+randomUUID(),version:1}];
   if(v.receipt&&db.prepare("SELECT 1 FROM notes WHERE role=? AND id=?").get(id,'receipt:'+v.receipt.id))return {ok:true};
   if(v.parent){
    const other=db.prepare("SELECT id,version FROM notes WHERE role=? AND id=? AND version=? AND status='confirmed'").get(id,v.parent.id,v.parent.version);
    requireOk(other,'关联来源已变化');
    sources.push(other);
   }
   db.prepare(`INSERT INTO notes(id,version,role,status,scope,group_id,project_id,title,content,sources,owner_related,created_at,updated_at,confirmed_at)
   VALUES(?,1,?,'confirmed','local-profile','','',?,?, ?,1,?,?,?)`).run(v.receipt?'receipt:'+v.receipt.id:randomUUID(),id,category,v.content.trim(),JSON.stringify(sources),now,now,now);
  }
  return {ok:true};
 }finally{db.close()}
}
