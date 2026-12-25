import {noteTables,roleTables,ensurePersonaCore,sourceTables,libraryTables} from './role-library-schema.mjs';
import {relationSchema} from './memory-relations.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {containedPlainPath} from './backup-service.mjs';
import {protectPrivatePathSync} from './private-files.mjs';

const label=Buffer.from('Qiyu.Codex.logical.v1');
const tables=['notes','revisions','soul_entries','soul_entry_revisions','soul_cards','soul_card_links','soul_changes','role_memory_deletions','qiyu_relations_v1'];
const control={
 desktop_memory_sources:"deleted_at IS NULL AND json_extract(payload,'$.retained')=1 AND json_extract(payload,'$.desktopRole')='codex'",
 role_library_sources:"id GLOB 'native-src-*' AND deleted_at IS NULL AND json_extract(payload,'$.libraryRole')='codex'",
 shared_memory_tombstones:"role='codex'",role_library_withdrawals:"role='codex'"
};
function protect(bytes,reverse=false){
 const command="Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd());[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::"+(reverse?'Unprotect':'Protect')+"($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))";
 const result=spawnSync(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NonInteractive','-NoProfile','-Command',command],{windowsHide:true,input:bytes.toString('base64'),encoding:'utf8'});
 if(result.status!==0||!result.stdout.trim())throw new Error('Windows 密钥保护不可用。');
 return Buffer.from(result.stdout.trim(),'base64');
}
function seal(clear){
 const key=randomBytes(32),iv=randomBytes(12);
 try{
  const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(label);
  const body=Buffer.concat([cipher.update(clear),cipher.final()]);
  return JSON.stringify([protect(key),iv,cipher.getAuthTag(),body].map(b=>b.toString('base64')));
 }finally{key.fill(0)}
}
function unpack(file){
 const [wrapped,iv,tag,body]=JSON.parse(fs.readFileSync(file,'utf8')).map(s=>Buffer.from(s,'base64'));
 const key=protect(wrapped,true);
 try{
  const decipher=createDecipheriv('aes-256-gcm',key,iv);decipher.setAAD(label);decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body),decipher.final()]);
 }finally{key.fill(0)}
}
// Two in-memory databases mirror the approved private/control boundary. All
// names and column lists are derived from the shipped schema. The archive
// supplies only values, never a SQL statement or an identifier.
export function rehearseCodexTables(data){
 if(data?.format!==label.toString()||!Array.isArray(data.tables?.notes)||
    !Array.isArray(data.tables?.soul_entries))throw Error('备份格式无效。');
 const role=new DatabaseSync(':memory:'),ledger=new DatabaseSync(':memory:');
 try{
  for(const db of [role,ledger])db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; BEGIN');
  role.exec(noteTables);ensurePersonaCore(role);role.exec(roleTables);role.exec(relationSchema);
  ledger.exec(sourceTables);ledger.exec(libraryTables);
  let records=0;
  for(const [name,rows] of Object.entries(data.tables)){
   const shared=Object.hasOwn(control,name);
   if(!tables.includes(name)&&!shared||!Array.isArray(rows))throw Error('未知备份范围。');
   const db=shared?ledger:role;
   const columns=db.prepare('PRAGMA table_info('+name+')').all().map(c=>c.name);
   const insert=db.prepare('INSERT INTO '+name+' ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
   const values=(row)=>{
    if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(c=>!columns.includes(c)))throw Error('备份字段不兼容。');
    return columns.map(c=>{
     if(Object.hasOwn(row,c))return row[c];
     if(name==='notes'&&c==='persona_core')return 0;
     throw Error('备份缺少必要字段。');
    });
   };
   for(const row of rows)insert.run(...values(row));
   const where=shared?control[name]:name==='notes'?"role='codex'":'1';
   const total=db.prepare('SELECT COUNT(*) AS n FROM '+name+' WHERE '+where).get().n;
   if(total!==rows.length)throw Error('备份归属或来源不符。');
   if(columns.includes('payload')&&db.prepare('SELECT 1 FROM '+name+' WHERE NOT json_valid(payload) LIMIT 1').get())throw Error('来源内容格式无效。');
   let n=0;
   for(const row of db.prepare('SELECT * FROM '+name+' ORDER BY rowid').iterate()){
    const from=values(rows[n++]);
    if(columns.some((c,i)=>row[c]!==from[i]))throw Error('隔离恢复后字段不一致。');
   }
   if(n!==rows.length)throw Error('隔离恢复后记录数不一致。');
   records+=n;
  }
  for(const db of [role,ledger]){
   db.exec('COMMIT');
   if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())throw Error('恢复完整性校验未通过。');
  }
  return {verified:true,counts:{records,databases:2},schemaVerified:true,liveWrite:false};
 }finally{role.close();ledger.close()}
}

export function checkCodexCopy(root,directory){
 const base=containedPlainPath(root,path.join(root,'.local','codex-checkpoints'));
 const file=containedPlainPath(base,path.join(directory,'memory.aes'));
 let clear;
 try{
  clear=unpack(file);
  return {directory,...rehearseCodexTables(JSON.parse(clear.toString()))};
 }catch{
  // No decrypted row, SQL parameter or decryption detail is returned to IPC.
  throw Error('栖羽专项副本未通过解密、归属或隔离恢复核对。运行库未改动。');
 }finally{clear?.fill(0)}
}
export function createCodexCopy(root){
 const safe=relative=>containedPlainPath(root,path.join(root,relative));
 const db=new DatabaseSync(safe('记忆资料/Codex/记忆.sqlite'),{readOnly:true});
 try{
  if(!fs.statSync(safe('.local/databases/control.sqlite')).isFile())throw new Error('控制库未就绪。');
  db.prepare('ATTACH DATABASE ? AS ctl').run(safe('.local/databases/control.sqlite'));
  db.exec('PRAGMA query_only=ON;BEGIN');
  const data={format:label.toString(),createdAt:new Date().toISOString(),tables:{}};
  for(const name of [...tables,...Object.keys(control)]){
   const shared=Object.hasOwn(control,name),schema=shared?'ctl':'main';
   if(!db.prepare("SELECT 1 FROM "+schema+".sqlite_schema WHERE type='table' AND name=?").get(name))continue;
   data.tables[name]=db.prepare('SELECT * FROM '+schema+'.'+name+(shared?' WHERE '+control[name]:'')).all();
  }
  db.exec('COMMIT');
  const base=safe('.local/codex-checkpoints');
  fs.mkdirSync(base,{recursive:true});protectPrivatePathSync(base);
  const directory=path.join(base,randomUUID());fs.mkdirSync(directory);
  const clear=Buffer.from(JSON.stringify(data));
  try{fs.writeFileSync(path.join(directory,'memory.aes'),seal(clear),{flag:'wx'})}finally{clear.fill(0)}
  return checkCodexCopy(root,directory);
 }finally{db.close()}
}
