import {randomUUID} from 'node:crypto';
import {chatWorkspaceDir} from './native-lounge.mjs';
import {imagesTurn,runStar} from './native-images.mjs';
import {nativeEngine} from './image-intent.mjs';
import {requireOk as check} from './extension-contracts.mjs';

export function snapshot(agents,id){
 const p=agents.profile(id),b=agents.current(p);
 check(b&&agents.active(id)&&agents.checks.get(id)?.capabilities.includes('text'),'请先核验绘画助手');
 return [id,p.revision,b.id,b.adapterId];
}
export function unchanged(agents,record){
 try{return JSON.stringify(snapshot(agents,record[0]))===JSON.stringify(record)}catch{return false}
}

export async function drawOne({agents,actor,engine,prompt,signal,current,source}){
 const verify=()=>{signal.throwIfAborted();check(current()&&unchanged(agents,actor),'原生绘画权限或绑定已变化')};
 verify();
 check(prompt?.trim(),'请提供绘画描述');
 check(engine===nativeEngine(actor[3]),'不能代用其他助手的原生引擎');
 if(engine==='star'){
  const image=await runStar({agents,prompt,signal,verify,source,artist:actor[0]});
  verify();check(image?.bytes,'未取得可核验图片');
  return {image,detail:'反重力原生回图 · 已请求 Nano Banana，具体模型版本未核验'};
 }
 check(engine==='images','缺少原生绘画能力');
 const config=agents.config();
 check(config.chatWorkspace,'缺少独立绘画目录');
 const visual=imagesTurn(verify);
 await agents.invoke(actor[0],{operation:'art',chatCwd:chatWorkspaceDir(config,'art-'+randomUUID()),source,signal,capability:'text',timeout:235000,payload:{visual,text:prompt}});
 verify();check(visual.output(),'未取得原生 Images 回图');
 return {image:visual.output(),detail:'原生 Images'};
}
