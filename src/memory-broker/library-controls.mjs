import {randomUUID} from 'node:crypto';
import {libraryPage,libraryHash,libraryRecords} from '../role-memory-library.mjs';
import {generalLearning} from '../memory-policy.mjs';
import {NativeMemoryImport} from './native-import.mjs';

import {Relations,available,validRelations,neighborhood} from '../memory-relations.mjs';
export class RoleLibraryControls{
 constructor(service){this.service=service;this.core=service.core;this.now=service.now;this.native=new NativeMemoryImport({root:service.root,core:this.core,now:this.now});this.previews=new Map();}
 state(){const raw=this.core.data.db.prepare("SELECT payload FROM role_library_state WHERE id='codex'").get();return raw?JSON.parse(raw.payload):{version:2};}
 changed(result,origin){if(result?.role==='dsh')return;const before=this.state(),value={...before,version:2,revision:(before.revision||0)+1,lastSaved:{at:this.now(),origin,id:result?.id||result?.entry?.id||result?.candidate?.id||null,recordVersion:result?.version||result?.entry?.version||null}};this.core.data.db.prepare("INSERT INTO role_library_state(id,payload) VALUES('codex',?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload").run(JSON.stringify(value));this.service.onInvalidate({configurationOnly:true,memoryChanged:true});}
 read(origin,version,scope='owner'){const before=this.state(),value={...before,[origin==='codex-desktop'?'desktopRead':'qqRead']:{at:this.now(),version,scope,libraryRevision:before.revision||0}};this.core.data.db.prepare("INSERT INTO role_library_state(id,payload) VALUES('codex',?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload").run(JSON.stringify(value));}
 withdrawal(id){const card=id==='legacy-personal'?{role:'owner',version:this.core.data.getPersonal().version}:this.core.soul.card(id);if(!card)return;this.core.data.db.prepare('INSERT INTO role_library_withdrawals(id,role,min_version,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET min_version=MAX(role_library_withdrawals.min_version,excluded.min_version),created_at=excluded.created_at').run(id,card.role,card.version,this.now());}
 preview(input){
  if(input.target==='dsh')throw new Error('跨助手收件适配器待接入，不能直接写入接收方记忆。');
  if(['edit-note','delete-note'].includes(input.target)){
   const record=libraryRecords(this.core.soul,{role:'codex',audience:'owner-ui'}).find(r=>r.id===input.id&&r.libraryType==='note');
   if(!record||record.version!==input.version)throw new Error('正式记忆版本已变化。');
   const content=input.target==='edit-note'?this.core.soul.checked(String(input.content||'').trim()):record.content,title=input.target==='edit-note'?this.core.soul.checked(String(input.title||record.title).trim()):record.title;
   if(!content||content.length>12000||!title||title.length>100)throw new Error('记忆标题或正文长度无效。');
   const p={previewId:randomUUID(),id:record.id,version:record.version,recordType:'note',target:input.target,summary:content,title,before:record.content,expiresAt:this.now()+300000};this.previews.set(p.previewId,p);return {...p,notice:input.target==='delete-note'?'删除后不再召回；已关联的角色核心或理解也会失效。':'确认准确版本后更新本人正式笔记，不自动扩大范围或更新主人资料。'};
  }
  const entry=this.core.soul.entry(input.id,'codex'),card=this.core.soul.card(input.id,{roles:['codex']}),record=entry||(card?.kind==='core'?card:null);
  if(!record||record.version!==input.version||entry&&!this.core.soul.valid(entry)||!entry&&record.state!=='confirmed')throw new Error('请选择当前有效版本的GPT记忆或角色核心。');
  if(!['owner','general','source-private'].includes(input.target))throw new Error('共享目标无效。');
  if(!entry&&!['owner','general'].includes(input.target))throw new Error('角色核心只支持本人范围或明确允许外群使用。');
  const summary=record.content;
  if(!summary||summary.length>6000)throw new Error('摘要为空或过长。');
  if(input.target==='general'&&entry){const sourceRows=[...new Set(entry.sourceRefs.map(r=>r.groupId))].flatMap(groupId=>this.core.soul.archive.sourcesFor({role:'codex',groupId,audience:'owner-ui',ids:entry.sourceRefs.filter(r=>r.groupId===groupId).map(r=>r.id)}));if(!generalLearning(record.title+'\n'+summary,sourceRows))throw new Error('标题或正文包含个人、群关系信息，请先编辑为不含私密信息的知识再申请跨群。');}
  for(const [id,p]of this.previews)if(p.expiresAt<=this.now())this.previews.delete(id);
  const value={previewId:randomUUID(),id:record.id,version:record.version,recordType:entry?'entry':'card',target:input.target,summary,title:record.title,sourceHash:libraryHash(record.sourceRefs||record.sources||[]),expiresAt:this.now()+300000};
  this.previews.set(value.previewId,value);return {...value,before:record.content,notice:input.target==='general'?'确认后外群可读取此版本标题与正文；来源原文不对外开放。':input.target==='source-private'?'仅限原入口使用，已退出的客户端不会自动加载。QQ 主群与本人私聊共用原生上下文，客户端中已有的历史仍保留。':'确认后按选定范围供本人使用，不能抹除客户端既有历史。'};
 }
 confirm({previewId,confirm}){
  const p=this.previews.get(previewId);if(confirm!==true||!p||p.expiresAt<=this.now())throw new Error('共享范围预览已过期，请重新核对。');
  if(p.target==="dsh")throw new Error("跨助手旧预览已停用。");
  if(p.result)return {...p.result,alreadyApplied:true};
  if(p.recordType==='note'){
   const db=this.core.soul.db('codex'),record=db.prepare("SELECT * FROM notes WHERE id=? AND version=? AND status='confirmed'").get(p.id,p.version);
   if(!record||record.expires_at&&record.expires_at<=this.now())throw new Error('正式记忆版本已变化或到期。');
   db.exec('BEGIN IMMEDIATE');try{
    if(p.target==='delete-note'){db.prepare("UPDATE notes SET status='deleted',version=version+1,title='已删除',content='',sources='[]',persona_core=0,updated_at=? WHERE id=? AND version=?").run(this.now(),p.id,p.version);db.prepare('DELETE FROM revisions WHERE note_id=?').run(p.id);db.prepare('INSERT OR REPLACE INTO role_memory_deletions(id,version,created_at) VALUES(?,?,?)').run(p.id,p.version,this.now());}
    else{db.prepare('INSERT OR IGNORE INTO revisions(note_id,version,content,updated_at) VALUES(?,?,?,?)').run(p.id,p.version,record.content,record.updated_at);db.prepare('UPDATE notes SET title=?,content=?,version=version+1,updated_at=? WHERE id=? AND version=?').run(p.title,p.summary,this.now(),p.id,p.version);}
    db.exec('COMMIT');
   }catch(error){db.exec('ROLLBACK');throw error;}
   if(p.target==='delete-note')this.core.data.db.prepare('INSERT OR REPLACE INTO shared_memory_tombstones(id,role,version,created_at) VALUES(?,?,?,?)').run(p.id,'codex',p.version,this.now());
   this.core.memory.exportIndex('codex');this.service.invalidate({role:'codex',recordId:p.id,reason:p.target==='delete-note'?'delete':'update'});p.result={id:p.id,role:'codex',version:p.version+1,deleted:p.target==='delete-note'};this.changed(p.result,'owner-library');return p.result;
  }
  const record=p.recordType==='entry'?this.core.soul.entry(p.id,'codex'):this.core.soul.card(p.id,{roles:['codex']});
  if(!record||record.version!==p.version||p.recordType==='entry'&&!this.core.soul.valid(record)||p.recordType==='card'&&record.state!=='confirmed'||libraryHash(record.sourceRefs||record.sources||[])!==p.sourceHash)throw new Error('正文、来源或版本已变化，旧确认失效。');
  let result;
  {
   const value={...record,version:record.version+1,updatedAt:this.now()};
   if(p.recordType==='entry'){value.visibility=p.target;delete value.generalApproval;if(p.target==='general'){value.generalApproval={actorId:this.core.data.ownerId,version:value.version,at:this.now(),previewId:p.previewId};if(record.kind==='learning'&&record.sourceRefs.every(ref=>!ref.desktopRole&&!ref.privateRole&&!ref.libraryRole&&this.core.data.getGroup(ref.groupId)?.kind==='temporary')){value.portable=true;value.expiresAt=null;value.retiredDependencies=record.dependencies||[];value.dependencies=(record.dependencies||[]).filter(ref=>this.core.soul.entry(ref.id,'codex')?.portable);}}}
   else value.scope=p.target==='general'?'global':'main';
   const db=this.core.soul.db('codex');db.exec('BEGIN IMMEDIATE');try{
    if(p.recordType==='entry'){db.prepare('INSERT OR IGNORE INTO soul_entry_revisions(id,version,payload) VALUES(?,?,?)').run(record.id,record.version,JSON.stringify(record));db.prepare('UPDATE soul_entries SET version=?,payload=?,updated_at=?,expires_at=? WHERE id=? AND version=?').run(value.version,JSON.stringify(value),value.updatedAt,value.expiresAt??null,record.id,record.version);}
    else{db.prepare('INSERT OR IGNORE INTO soul_card_revisions(id,version,payload) VALUES(?,?,?)').run(record.id,record.version,JSON.stringify(record));db.prepare('UPDATE soul_cards SET version=?,payload=? WHERE id=? AND version=?').run(value.version,JSON.stringify(value),record.id,record.version);}
    db.exec('COMMIT');
   }catch(error){db.exec('ROLLBACK');throw error;}
   if(p.recordType==='entry')this.core.soul.invalidateDerived('codex',record.id);
   this.service.invalidate({role:'codex',recordId:record.id,reason:'visibility'});result={id:value.id,role:'codex',version:value.version};
  }
  p.result={id:result.id,role:result.role,version:result.version};this.changed(p.result,'owner-library');return p.result;
 }
 expireShares(){
  const rows=this.core.data.db.prepare("SELECT id,payload FROM role_library_sources WHERE deleted_at IS NULL").all();let changed=false;
  for(const raw of rows){const row=JSON.parse(raw.payload);if(row.upstream&&!this.core.soul.archive.validateLibrarySource(row)){this.core.data.db.prepare('UPDATE role_library_sources SET payload=?,deleted_at=? WHERE id=?').run(JSON.stringify({id:row.id,deleted:true}),this.now(),row.id);changed=true;}}
  if(changed)this.service.onInvalidate({role:'dsh',groupId:this.core.data.mainGroupId,reason:'shared-source-revoked'});
 }
 cleanup(){for(const [id,value]of this.previews)if(value.expiresAt<=this.now())this.previews.delete(id);for(const [id,value]of this.native.previews)if(value.expiresAt<=this.now())this.native.previews.delete(id);}
 dispatch(method,input){
  if(method==='relation-neighbors'){
   if(input.role!=='codex')throw new Error('当前角色不支持星图。');
   const now=this.now(),rows=libraryRecords(this.core.soul,{role:'codex',audience:'owner-ui',graph:true});
   return neighborhood(rows,validRelations(this.core.soul.db('codex'),rows,now),input,now);
  }
  if(method==='library-page'){
   const page=libraryPage(this.core.soul,input);
   if(page.role==='codex'){
    const db=this.core.soul.db('codex');
    page.canLink=available(db);
    if(page.canLink)page.edges=validRelations(db,page.records,this.now());
   }
   return page;
  }
  if(method==='relation-preview'||method==='relation-confirm'){
   if(input.role!=='codex')throw new Error('仅当前助手支持。');
   this.relations??=new Relations(this.core.soul.db('codex'),()=>libraryRecords(this.core.soul,{role:'codex',audience:'owner-ui'}),this.now);
   if(method==='relation-preview')return this.relations.preview(input);
   if(input.confirm!==true)throw new Error('需要确认本次预览。');
   const result=this.relations.confirm(input.previewId);
   this.service.onInvalidate({configurationOnly:true,memoryChanged:true});
   return result;
  }
  if(method==='library-detail'){const record=libraryRecords(this.core.soul,{role:input.role||'codex',audience:'owner-ui'}).find(r=>r.id===input.id);if(!record)throw new Error('记录不存在或已失效。');return record;}
  if(method==='library-sources'){
   const role=input.role||'codex',entry=this.core.soul.entry(input.id,role);
   if(!entry){const note=libraryRecords(this.core.soul,{role,audience:'owner-ui'}).find(r=>r.id===input.id);if(!note)throw new Error('记录已失效。');return {text:(note.sources||[]).join('\n')||'此正式笔记未保存可展开的来源。'};}
   if(!this.core.soul.valid(entry))throw new Error('记录来源已失效。');
   const rows=[...new Set(entry.sourceRefs.map(r=>r.groupId))].flatMap(groupId=>this.core.soul.archive.sourcesFor({role,groupId,audience:'owner-ui',ids:entry.sourceRefs.filter(r=>r.groupId===groupId).map(r=>r.id)}));
   const dependencies=[...(entry.dependencies||[]),...(entry.formalDependencies||[])];
   return {text:[dependencies.length?'实际资料依赖：\n'+dependencies.map(ref=>`${ref.role||role}:${ref.id}@${ref.version}`).join('\n'):'',rows.map(row=>this.core.soul.archive.render(row,12000)).join('\n\n')||'没有当前可展开的来源。'].filter(Boolean).join('\n\n')};
  }
  if(method==='library-preview')return this.preview(input);
  if(method==='library-confirm')return this.confirm(input);
  if(method==='native-preview')return this.native.preview();
  if(method==='native-preview-page')return this.native.page(input);
  if(method==='native-import'){const result=this.native.import(input);this.changed(result.results?.at(-1),'codex-native-import');return result;}
  throw new Error('未知的本人记忆管理操作。');
 }
}
