import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {containedPlainPath} from './backup-service.mjs';
import {protectPrivatePathSync,writePrivateFileSync} from './private-files.mjs';

const roles=['codex','dsh'],running=new Map(),fileName=/^[a-f0-9]{64}\.(?:png|jpg|webp)$/;
const home=root=>path.join(root,'.local','role-avatars');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
function index(root){const file=containedPlainPath(root,path.join(home(root),'index.json'));if(!fs.existsSync(file))return {};if(fs.statSync(file).size>32768)throw new Error('头像记录无效。');return JSON.parse(fs.readFileSync(file,'utf8'));}
function save(root,value){fs.mkdirSync(home(root),{recursive:true,mode:0o700});protectPrivatePathSync(home(root));writePrivateFileSync(path.join(home(root),'index.json'),JSON.stringify(value));}
function format(bytes){if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return ['png','image/png'];if(bytes[0]===255&&bytes[1]===216)return ['jpg','image/jpeg'];if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP')return ['webp','image/webp'];throw new Error('请选择 PNG、JPEG 或 WebP 头像。');}
export function importRoleAvatar(root,{role,sourceFile,expectedQq}){
  if(!roles.includes(role)||typeof sourceFile!=='string'||!path.isAbsolute(sourceFile))throw new Error('头像角色或图片路径无效。');
  const stat=fs.lstatSync(sourceFile);if(!stat.isFile()||stat.isSymbolicLink()||stat.size<16||stat.size>8*1024*1024)throw new Error('头像须为不超过8MiB的普通图片文件。');
  const bytes=fs.readFileSync(sourceFile),[extension]=format(bytes),hash=digest(bytes),name=hash+'.'+extension;
  fs.mkdirSync(home(root),{recursive:true,mode:0o700});protectPrivatePathSync(home(root));
  const target=containedPlainPath(home(root),path.join(home(root),name));if(!fs.existsSync(target))writePrivateFileSync(target,bytes);
  const value=index(root);value[role]={file:name,hash,expectedQq:String(expectedQq||''),updatedAt:Date.now(),qqState:'pending'};save(root,value);return roleAvatarInfo(root);
}
export function roleAvatarInfo(root){let value;try{value=index(root);}catch{return {};}return Object.fromEntries(roles.filter(role=>fileName.test(value?.[role]?.file||'')).map(role=>[role,{url:`qqavatar://${role}/${value[role].hash}`,hash:value[role].hash,qqState:value[role].qqState||'pending',qqError:value[role].qqError||null,updatedAt:value[role].updatedAt}]));}
export function roleAvatarBytes(root,role,hash){
  if(!roles.includes(role)||!/^[a-f0-9]{64}$/.test(hash))throw new Error('头像不存在。');
  const row=index(root)[role];if(!row||row.hash!==hash||!fileName.test(row.file))throw new Error('头像已变化。');
  const file=containedPlainPath(home(root),path.join(home(root),row.file)),stat=fs.statSync(file);if(!stat.isFile()||stat.size>8*1024*1024)throw new Error('头像文件无效。');
  const bytes=fs.readFileSync(file);if(digest(bytes)!==hash)throw new Error('头像文件校验失败。');return {bytes,mime:format(bytes)[1]};
}
export async function syncRoleAvatar(root,role,bot,{retry=false}={}){
  if(!roles.includes(role))throw new Error('头像角色无效。');
  const key=path.resolve(root)+':'+role;if(running.has(key))return running.get(key);
  const row=index(root)[role];if(!row)return {state:'unset'};
  if(!retry&&row.qqState!=='pending')return {state:row.qqState};
  if(!bot?._verified||bot.role!==role||String(bot.expectedQq)!==row.expectedQq)throw new Error('对应 QQ 尚未完成在线身份核对，头像保留待同步。');
  const operation=(async()=>{
    const write=patch=>{const value=index(root);if(value[role]?.hash!==row.hash)return;Object.assign(value[role],patch);save(root,value);};
    const {bytes}=roleAvatarBytes(root,role,row.hash);write({qqState:'updating',qqError:null});
    try{await bot.setAvatar(bytes);write({qqState:'submitted',qqError:null,submittedAt:Date.now()});return {state:'submitted'};}
    catch(error){const reason=`QQ头像接口未完成${Number.isInteger(error.code)?'（代码'+error.code+'）':''}，可在连接后重试或使用 QQ 自带设置。`;write({qqState:'failed',qqError:reason});throw new Error(reason);}
  })();running.set(key,operation);try{return await operation;}finally{if(running.get(key)===operation)running.delete(key);}
}
