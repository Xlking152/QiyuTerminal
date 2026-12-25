import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readImageFile,decodeImageResult} from './image-files.mjs';
import {containedPlainPath} from './backup-service.mjs';
import {requireOk as check} from './extension-contracts.mjs';
import {chatWorkspaceDir} from './native-lounge.mjs';

const grants=new WeakSet();
export const isArtGrant=v=>grants.has(v);
function grantArt(turn){grants.add(turn);return turn}

export function imagesTurn(verify){
 let image;
 return grantArt({
  engine:'images',verify,output:()=>image,
  instructions:'只调用原生 image_generation 生成一张用户要求的图片。只使用本轮文字，不调用其他工具，不读取本机资料。由终端接收图片。',
  async capture(answer,home){
   verify();
   const item=answer.generatedImages?.find(x=>x.status==='completed');
   check(item,'原生 Images 没有返回完成的图片。请检查生图额度。');
   image=item.result?decodeImageResult(item.result):await readImageFile(item.savedPath,[path.join(home,'generated_images')]);
   verify();
   return '原生 Images 已生成图片。';
  }
 });
}

// A text link, title or arbitrary path from a model is never an image receipt.
export async function agyFile(home,sessionId,started){
 check(/^[0-9a-f-]{36}$/i.test(sessionId),'反重力未提供本轮会话编号');
 const dir=containedPlainPath(home,path.join(home,'brain',sessionId));
 const candidates=fs.readdirSync(dir,{withFileTypes:true}).filter(x=>x.isFile()&&/\.(png|jpe?g|webp)$/i.test(x.name))
  .map(x=>path.join(dir,x.name)).filter(p=>{
   const stat=fs.lstatSync(p);
   return stat.nlink===1&&stat.birthtimeMs>=started-1000&&stat.mtimeMs>=started-1000;
  });
 check(candidates.length===1,candidates.length?'反重力返回多张候选图，需手动选择':'反重力未返回本轮新图片');
 return readImageFile(candidates[0],[dir]);
}
export async function runStar({agents,prompt,signal,verify,source,artist}){
 const available=agents.ids().filter(id=>(!artist||id===artist)&&agents.active(id)&&agents.current(agents.profile(id))?.adapterId==='local.agy'&&agents.checks.get(id)?.capabilities.includes('text'));
 check(available.length===1,'请先启用并核验反重力档案。');
 const id=available[0],revision=agents.profile(id).revision;
 const visual=grantArt({engine:'star',verify(){
  verify();signal.throwIfAborted();
  check(agents.active(id)&&agents.profile(id).revision===revision,'反重力绑定已变更');
 }});
 const cfg=agents.config();
 const chatCwd=chatWorkspaceDir(cfg,'art-'+randomUUID());
 check(cfg.chatWorkspace&&chatCwd,'缺少独立绘画目录');
 const result=await agents.invoke(id,{operation:'art',chatCwd,source,signal,capability:'text',timeout:235000,
  payload:{visual,text:prompt+'\n请仅使用内置 Nano Banana 原生生图能力生成一张图。不可用时停止，不运行命令、脚本、外部服务或其他工具。'}});
 visual.verify();
 return result.image;
}
export function attachImage(image,{filePath,room,db},seq,label){
 const id=randomUUID(),name=label+'-'+id.slice(0,8)+'.'+image.extension;
 const target=filePath(room,id,name),size=image.bytes.length,mime=image.mimeType;
 fs.mkdirSync(path.dirname(target),{recursive:true});
 fs.writeFileSync(target,image.bytes,{flag:'wx',mode:0o600});
 db.prepare('INSERT INTO lounge_files VALUES(?,?,?,?,?,?,?)').run(id,room,seq,name,size,mime,target);
 return {id,name,size,mime,seq};
}
