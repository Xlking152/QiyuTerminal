import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {containedPlainPath} from '../backup-service.mjs';

export const defaultLock=()=>({mode:'manual',ownerOnly:true});
const denied='当前为 QQ 群聊，禁止使用本机工具。请直接用纯文字回复。';
const response=(success=false,text=denied)=>({success,contentItems:[{type:'inputText',text}]});
// No user-supplied shell, path or program is executed. Approved commands
// are implemented by the broker, scoped to this one ephemeral directory.
function plan(cwd,files,args){
 if(!args||Object.keys(args).sort().join(',')!=='action,name,text')return;
 const {action,name,text}=args;
 if(typeof name!=='string'||typeof text!=='string'||text.length>1200||/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text))return;
 if(action==='command'){
  if(!['pwd','dir','echo'].includes(name)||name!=='echo'&&text)return;
  return {tool:'命令',summary:name+' '+text,run:()=>name==='pwd'?'.':name==='dir'?[...files.keys()].join('\n')||'空目录':text}
 }
 if(!['read','write'].includes(action)||!/^[a-zA-Z0-9_-]{1,48}\.txt$/.test(name)||/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name)||action==='read'&&text)return;
 const target=()=>containedPlainPath(cwd,path.join(cwd,name));
 return {tool:action==='read'?'读取文本':'写入文本',summary:name+(text?'\n'+text:''),run(){
  if(action==='read'){
   if(!files.has(name))throw Error();
   return files.get(name)
  }
  if(files.has(name)){
   if(fs.lstatSync(target()).nlink!==1||fs.readFileSync(target(),'utf8')!==files.get(name))throw Error();
   fs.unlinkSync(target())
  }
  fs.writeFileSync(target(),text,{flag:'wx',mode:0o600});files.set(name,text);
  return '已写入本轮临时文件'
 }}
}

export function qqLock(root,emit,{timeout=30000}={}){
 const queue=new Map();
 function decide(id,accept){
  const entry=queue.get(id);
  if(!entry)return false;
  entry.finish(accept===true&&Date.now()<entry.expires);
  return true
 }
 function session({group,user,owner,patrol,policy,allowed,signal,cwd:fixedCwd}={}){
  let cwd,ephemeralDir=false;
  if(fixedCwd){
   cwd=containedPlainPath(root,fixedCwd);
   fs.mkdirSync(cwd,{recursive:true,mode:0o700});
  }else{
   const parent=containedPlainPath(root,path.join(root,'.local','qq-sandbox'));
   fs.mkdirSync(parent,{recursive:true,mode:0o700});
   cwd=fs.mkdtempSync(path.join(parent,'turn-'));
   ephemeralDir=true;
  }
  const files=new Map();
  const identity=fs.lstatSync(cwd,{bigint:true});
  let closed=false,busy=false;
  function current(){
   if(closed||signal.aborted||!allowed())return false;
   const now=fs.lstatSync(containedPlainPath(root,cwd),{bigint:true});
   return now.isDirectory()&&now.ino===identity.ino&&now.dev===identity.dev
  }
  async function approve({tool='工具操作',summary='',valid=()=>true}={}){
   if(busy||policy.mode!=='manual'||policy.ownerOnly&&(patrol||!owner||user!==owner))return false;
   busy=true;
   try{
    if(!current()||!valid())return false;
    const id=randomUUID(),expires=Date.now()+timeout;
    const accepted=await new Promise(resolve=>{
     const reject=()=>decide(id,false),timer=setTimeout(reject,timeout);
     const finish=yes=>{
      clearTimeout(timer);signal.removeEventListener('abort',reject);queue.delete(id);
      resolve(yes);emit({id,closed:true})
     };
     queue.set(id,{finish,expires,cwd});signal.addEventListener('abort',reject,{once:true});
     try{emit({id,expires,group,user,tool,summary,patrol})}catch{reject()}
    });
    return accepted&&Date.now()<expires&&current()&&valid();
   }catch{return false}finally{busy=false}
  }
  async function call(args,valid=()=>true){
   if(busy||policy.mode!=='manual'||policy.ownerOnly&&(patrol||!owner||user!==owner))return response();
   busy=true;
   try{
    const op=plan(cwd,files,args);
    if(!op||!current()||!valid())return response();
    const id=randomUUID(),expires=Date.now()+timeout;
    const accepted=await new Promise(resolve=>{
     const reject=()=>decide(id,false),timer=setTimeout(reject,timeout);
     const finish=yes=>{
      clearTimeout(timer);signal.removeEventListener('abort',reject);queue.delete(id);
      resolve(yes);emit({id,closed:true})
     };
     queue.set(id,{finish,expires,cwd});signal.addEventListener('abort',reject,{once:true});
     try{emit({id,expires,group,user,tool:op.tool,summary:op.summary,patrol})}catch{reject()}
    });
    if(!accepted||Date.now()>=expires||!current()||!valid())return response();
    return response(true,op.run())
   }catch{return response()}finally{busy=false}
  }
  function cancel(){
   for(const [id,item] of queue)if(item.cwd===cwd)decide(id,false)
  }
  function close(){
   if(closed)return;
   cancel();
   try{
    if(fs.lstatSync(containedPlainPath(root,cwd),{bigint:true}).ino!==identity.ino)return;
    for(const [name,data] of files){
     const dest=containedPlainPath(cwd,path.join(cwd,name)),stat=fs.lstatSync(dest);
     if(stat.isFile()&&stat.nlink===1&&stat.size===Buffer.byteLength(data)&&fs.readFileSync(dest,'utf8')===data)fs.unlinkSync(dest)
    }
    if(ephemeralDir)fs.rmdirSync(cwd)
   }catch{/* Unknown files are never removed recursively. */}finally{closed=true}
  }
  return {cwd,call,approve,current,cancel,close}
 }
 return {session,decide}
}
