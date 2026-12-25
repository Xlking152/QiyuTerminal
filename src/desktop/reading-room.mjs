import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {containedPlainPath} from '../backup-service.mjs';
import {writePrivateFileSync} from '../private-files.mjs';

export function readingRoom(root,{dialog,shell,window,profiles}){
 const area=path.join(root,'.local','reading-room');
 containedPlainPath(root,area);fs.mkdirSync(area,{recursive:true});
 const index=path.join(area,'folders.json');
 const load=()=>fs.existsSync(index)?JSON.parse(fs.readFileSync(containedPlainPath(root,index),'utf8')):[];
 const save=rows=>writePrivateFileSync(index,JSON.stringify(rows));
 const fail=()=>{throw Error('目录不存在、已变化或不在授权范围内')};
 function validate(p){
  if(!path.isAbsolute(p)||!(/^[a-z]:\\/i.test(p))||path.parse(p).root===p)fail();
  const real=fs.realpathSync.native(p);
  if(real.toLowerCase()!==p.toLowerCase()||!fs.statSync(real).isDirectory())fail();
  for(let d=p;path.dirname(d)!==d;d=path.dirname(d))if(fs.lstatSync(d).isSymbolicLink())fail();
  return real
 }
 const hidden=n=>n.startsWith('.')||['记忆资料','node_modules','$recycle.bin','system volume information'].includes(n.toLowerCase());
 const entries=p=>fs.readdirSync(p,{withFileTypes:true}).filter(x=>!hidden(x.name)&&!x.isSymbolicLink()&&(x.isFile()||x.isDirectory()));
 function locate(r,sub=[]){
  if(!r||!Array.isArray(sub)||sub.some(n=>typeof n!=='string'||hidden(n)||!n||/[\\/:]/.test(n)))fail();
  const base=validate(r.path),st=fs.statSync(base,{bigint:true});
  if(r.stamp!==String(st.dev)+'/'+st.ino)fail();
  return validate(containedPlainPath(base,path.join(base,...sub),{allowRoot:true}))
 }
 function descriptor(p,mounted){
  const st=fs.statSync(p,{bigint:true});
  return {id:randomUUID(),stamp:String(st.dev)+'/'+st.ino,path:p,mounted,grants:{},version:1,name:path.basename(p)}
 }
 function register(rows,p,mounted){
  p=validate(p);
  if(rows.some(r=>r.path.toLowerCase()===p.toLowerCase()))throw Error('该目录已经登记');
  const row=descriptor(p,mounted);
  save([...rows,row]);return row.id
 }
 return async v=>{
  if(v.operation==='mount'){
   const pick=await dialog.showOpenDialog(window(),{title:'挂载本机共享目录 · 默认禁止助手访问',properties:['openDirectory']});
   if(pick.canceled)return null;
   const dir=validate(pick.filePaths[0]);
   if(dir.toLowerCase().includes('\\.local\\')||dir.split('\\').some(hidden)||dir.toLowerCase()===root.toLowerCase())fail();
   return register(load(),dir,true)
  }
  if(v.operation==='list'&&!v.id&&!fs.existsSync(index)){
   const defaults=[];
   for(const name of ['项目文档','架构与接口规范','规则与工作流手册','提示词资料库','团队书单与摘录','素材与立绘库','历史归档资料']){
    const p=path.join(area,name);
    if(fs.existsSync(p))continue;
    fs.mkdirSync(p);defaults.push(descriptor(p,false))
   }
   save(defaults)
  }
  const rows=load(),r=rows.find(x=>x.id===v.id);
  if(v.operation==='list'){
   if(!v.id)return rows.map(x=>{try{return {...x,count:entries(locate(x)).length}}catch{return {...x,missing:true}}});
   const dir=locate(r,v.sub);
   return entries(dir).map(x=>({name:x.name,file:x.isFile(),path:path.join(dir,x.name)})).sort((a,b)=>Number(a.file)-Number(b.file)||a.name.localeCompare(b.name,'zh'))
  }
  if(v.operation==='mkdir'){
   const n=v.name?.trim();
   if(!n||n.length>100||hidden(n)||/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(n)||/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n))throw Error('请输入有效的文件夹名称');
   if(v.id&&(!r||r.mounted))throw Error('本地挂载只浏览，请在资源管理器中创建');
   const dest=path.join(r?locate(r,v.sub):area,n);
   fs.mkdirSync(dest);return r?r.id:register(rows,dest,false)
  }
  if(!r||v.version!==r.version)fail();
  if(v.operation==='open'){
   const problem=await shell.openPath(locate(r,v.sub));if(problem)fail();return true
  }
  if(!v.confirm)fail();
  if(v.operation==='remove'){
   if(!r.mounted){
    const dir=locate(r);
    if(path.dirname(dir)!==area||fs.readdirSync(dir).length)throw Error('只可删除空的共享文件夹');
    fs.rmdirSync(dir)
   }
   save(rows.filter(x=>x!==r));return true
  }
  if(v.operation==='grant'){
   const ids=(await profiles()).map(x=>x.id);
   if(!ids.includes(v.actor)||!['none','read','write'].includes(v.mode)||JSON.stringify(load())!==JSON.stringify(rows))fail();
   locate(r);
   r.grants[v.actor]=v.mode;r.version++;save(rows);return true
  }
  fail()
 }
}
