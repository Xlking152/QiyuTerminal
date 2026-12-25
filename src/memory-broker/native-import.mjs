import {libraryTables} from '../role-library-schema.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {containedPlainPath} from '../backup-service.mjs';
import {libraryHash} from '../role-memory-library.mjs';

const kinds=new Set(['experience','learning','owner-facts','preferences','core','understanding']);
const formal=kind=>!['experience','learning'].includes(kind);
export function initializeLibrarySources(db){db.exec(libraryTables);}

/** Snapshot selected generated memories only; never read transcripts or auth/config. */
export class NativeMemoryImport{
 constructor({root,core,now=Date.now}){Object.assign(this,{root,core,now});this.previews=new Map();initializeLibrarySources(core.data.db);}
 home(){
  const saved=this.core.data.getSetting('codex-desktop-native-home',null);
  const home=path.resolve(typeof saved==='string'?saved:path.join(os.homedir(),'.codex'));
  if(!fs.existsSync(home)||!fs.statSync(home).isDirectory())throw new Error('未找到本机 Codex 个人资料目录，请核对当前用户的客户端安装。');
  if(home.toLowerCase()===path.resolve(this.root,'.local','codex-terminal').toLowerCase())throw new Error('不能把QQ受管原生会话当作桌面个性化来源。');
  containedPlainPath(home,path.join(home,'AGENTS.md'));return home;
 }
 scan(){
  const home=this.home(),files=[],issues=[];let bytes=0,visited=0;
  const inspect=file=>{if(++visited>5000)throw new Error('原生资料文件过多，请先在Codex核对范围。');const stat=fs.lstatSync(file);if(stat.isSymbolicLink()){issues.push({source:path.relative(home,file),reason:'目录联接或符号链接，未读取'});return;}if(!stat.isFile())return;const source=path.relative(home,file).split(path.sep).join('/');if(!/\.(md|txt)$/i.test(file)){issues.push({source,reason:'暂不支持的格式，未解析'});return;}if(stat.size>512*1024||bytes+stat.size>16*1024*1024){issues.push({source,reason:'超过单文件或总量上限，未读取'});return;}bytes+=stat.size;const text=fs.readFileSync(containedPlainPath(home,file),'utf8').replace(/^\uFEFF/,'');if(!text.trim())return;if(!this.core.policy.inspect(text,{context:'memory'}).allowed){issues.push({source,reason:'未通过本机内容规则，未纳入'});return;}files.push({file,source,text:this.core.policy.redact(text),fingerprint:libraryHash(text)});};
  const walk=directory=>{if(!fs.existsSync(directory))return;containedPlainPath(home,directory);if(fs.lstatSync(directory).isSymbolicLink())throw new Error('原生记忆目录不能是目录联接。');for(const entry of fs.readdirSync(directory,{withFileTypes:true})){const file=path.join(directory,entry.name);if(entry.isSymbolicLink()){issues.push({source:path.relative(home,file),reason:'目录联接或符号链接，未读取'});continue;}if(entry.isDirectory())walk(file);else inspect(file);}};
  for(const name of ['AGENTS.md','AGENTS.override.md']){const file=path.join(home,name);if(fs.existsSync(file))inspect(file);}
  for(const name of ['memories','memories_v2'])walk(path.join(home,name));
  return {home,files,issues};
 }
 preview(){
  for(const [id,p]of this.previews)if(p.expiresAt<=this.now())this.previews.delete(id);
  const scan=this.scan(),items=[];
  for(const file of scan.files)for(let offset=0;offset<file.text.length;offset+=4000){const content=file.text.slice(offset,offset+4000).trim();if(!content)continue;const sourceKey=libraryHash([scan.home,file.source,offset]),fingerprint=libraryHash(content),id=libraryHash([sourceKey,file.fingerprint]),duplicates=this.core.data.db.prepare('SELECT payload FROM native_memory_imports WHERE source_key=?').all(sourceKey).map(r=>JSON.parse(r.payload));
   items.push({id,source:file.source,sourceKey,fingerprint,fileFingerprint:file.fingerprint,file:file.file,offset,content,title:file.source.split('/').pop().replace(/\.[^.]+$/,'').slice(0,75)+' · '+(Math.floor(offset/4000)+1),duplicate:duplicates.some(d=>d.fingerprint===fingerprint),conflict:duplicates.some(d=>d.fingerprint!==fingerprint),prior:duplicates.map(d=>({id:d.result?.id,version:d.result?.version,kind:d.kind})),suggestedKind:/^AGENTS(?:\.override)?\.md$/i.test(file.source)?'core':'learning'});
  }
  if(this.previews.size>=5)this.previews.delete(this.previews.keys().next().value);
  const value={id:randomUUID(),home:scan.home,expiresAt:this.now()+600000,items,issues:scan.issues,files:scan.files.length};this.previews.set(value.id,value);return this.page({previewId:value.id});
 }
 page({previewId,offset=0}){const p=this.previews.get(previewId);if(!p||p.expiresAt<=this.now())throw new Error('原生资料预览已过期，请重新读取。');if(!Number.isSafeInteger(offset)||offset<0)throw new Error('预览分页无效。');return {previewId:p.id,expiresAt:p.expiresAt,total:p.items.length,files:p.files,issues:p.issues.slice(0,100),issueCount:p.issues.length,items:p.items.slice(offset,offset+20).map(({file,...item})=>item),nextOffset:offset+20<p.items.length?offset+20:null,notice:'只纳入选中的已有文本；正式资料仍待确认，不修改原文件。内容变化时应重新预览。'};}
 source({id,role,text,title,sourceKind='native',upstream,sourceKey,fingerprint}){
  const group=this.core.data.getGroup(this.core.data.mainGroupId),value={id,libraryRole:role,sourceKind,title,upstream,sourceKey,origin:sourceKind==='native'?'codex-native-import':'role-share',role:sourceKind==='native'?'user':'codex',text,groupId:group.id,generation:group.generation,fingerprint:fingerprint||libraryHash([id,text]),expiresAt:upstream?.expiresAt??null,createdAt:this.now(),time:new Date(this.now()).toISOString(),memoryEligible:true,qqMessageIds:[],locations:[]};
  const old=this.core.data.db.prepare('SELECT payload,deleted_at FROM role_library_sources WHERE id=?').get(id);if(old?.deleted_at)throw new Error('此来源已删除，不能重复导入恢复。');if(old&&JSON.parse(old.payload).fingerprint!==value.fingerprint)throw new Error('来源编号内容冲突。');if(!old)this.core.data.db.prepare('INSERT INTO role_library_sources(id,payload,deleted_at) VALUES(?,?,NULL)').run(id,JSON.stringify(value));return value;
 }
 import({previewId,items,confirm}){
  const p=this.previews.get(previewId);if(confirm!==true||!p||p.expiresAt<=this.now()||p.home!==this.home())throw new Error('请重新预览并明确确认本次原生资料纳入。');
  if(!Array.isArray(items)||!items.length||items.length>20||new Set(items.map(i=>i.id)).size!==items.length)throw new Error('一次选择1–20个不同的原生资料片段。');
  const selections=items.map(input=>{const entry=p.items.find(i=>i.id===input.id);if(!entry||!kinds.has(input.kind))throw new Error('纳入条目或类型无效。');const file=containedPlainPath(p.home,entry.file),stat=fs.lstatSync(file);if(!stat.isFile()||stat.size>512*1024)throw new Error('原生文件类型或大小已变化，请重新预览。');const current=fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'');if(libraryHash(current)!==entry.fileFingerprint)throw new Error('原生文件已变化，请重新预览。');return {entry,kind:input.kind};});
  const results=[];
  for(const {entry,kind}of selections){const operationId=libraryHash([entry.sourceKey,entry.fingerprint,kind]),existing=this.core.data.db.prepare('SELECT payload FROM native_memory_imports WHERE id=?').get(operationId);if(existing){results.push({...JSON.parse(existing.payload).result,alreadyApplied:true});continue;}
   const source=this.source({id:'native-src-'+operationId.slice(0,32),role:'codex',text:entry.content,title:entry.source,sourceKey:entry.sourceKey,fingerprint:libraryHash([entry.sourceKey,entry.fingerprint])});
   const ctx={role:'codex',groupId:source.groupId,generation:source.generation,projectId:'',topicId:'native-import',mode:'casual',access:'read-only',profile:'default',origin:'codex-native-import',allowedSources:[this.core.soul.archive.source(source)],visibility:'owner',operation:{id:'native-'+operationId,digest:libraryHash({kind,content:entry.content})}};
   let result;
   if(formal(kind)){const change=this.core.soul.proposeChange({role:['owner-facts','preferences'].includes(kind)?'owner':'codex',cardKind:kind,title:entry.title,content:entry.content,sourceIds:[source.id],expectedVersion:0},ctx);result={id:change.id,version:change.version,status:change.status||'pending',kind};}
   else result=this.core.soul.remember({kind,title:entry.title,content:entry.content,sourceIds:[source.id]},ctx);
   this.core.data.db.prepare('INSERT INTO native_memory_imports(id,source_key,fingerprint,payload) VALUES(?,?,?,?)').run(operationId,entry.sourceKey,entry.fingerprint,JSON.stringify({kind,fingerprint:entry.fingerprint,result:{id:result.id,version:result.version,status:result.status||'saved'}}));results.push({id:result.id,version:result.version,status:result.status||'saved'});
  }
  return {results,notice:'已纳入所选记忆；正式资料仅生成候选，原生文件未改动。'};
 }
}
