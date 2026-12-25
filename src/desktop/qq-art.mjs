import {createHash} from 'node:crypto';
import {imagesTurn,runStar} from '../native-images.mjs';
import {artIntent,nativeEngine} from '../image-intent.mjs';

export function qqArtIntent({text,mentions=[],segments},a,label,g){
 if(segments||!a||g&&(!['private','standard','public'].includes(g.privacy)||!g.speakers.includes(a.id)))return;
 const intent=artIntent(text,[{name:label,id:a.id}]);
 if(!intent||g&&(mentions.length?(!g.mention||mentions.length!==1||mentions[0]!==a.qq):!intent.named.includes(a.id)))return;
 return intent;
}
export function qqEngineAllowed(engine,adapter,g){
 if(g&&!['private','standard','public'].includes(g.privacy))return false;
 return !!engine&&nativeEngine(adapter)===engine;
}
export async function qqArt({intent,a,g,u,client,agents,lock,q,signal,current,source}){
 const revision=agents.profile(a.id).revision,privacy=g?.privacy;
 const {engine,prompt}=intent;
 const permitted=()=>qqEngineAllowed(engine,agents.current(agents.profile(a.id))?.adapterId,g);
 if(!permitted())return;
 const valid=()=>!signal.aborted&&current()&&g?.privacy===privacy&&(!g||g.speakers.includes(a.id))&&permitted()&&q.owner===u&&q.toolLock.mode==='manual'&&
  agents.active(a.id)&&agents.profile(a.id).revision===revision&&agents.current(agents.profile(a.id))?.id===a.binding;
 function verify(){if(!valid())throw Error('本次绘画授权已失效')}
 if(!valid()||g&&!(await client.groupMembership(g.id,{fresh:true})).joined)return;
 const sandbox=lock.session({group:g?.id||'主人私聊',user:u,owner:q.owner,patrol:false,policy:q.toolLock,signal,allowed:valid});
 const name={images:'原生 Images',star:'反重力 · Nano Banana'}[engine];
 const target=g?{groupId:g.id}:{userId:u};
 const delivery=async data=>{
  verify();
  if(g&&!(await client.groupMembership(g.id,{fresh:true})).joined)return;
  verify();await client.send({...target,...data,canSend:valid});
  return data.text;
 };
 try{
  if(!name||!prompt||!await sandbox.approve({tool:'绘画并发图 · '+name,summary:'将本条文字提交给'+name+
    '。图片发回'+(g?(g.privacy==='private'?'私密群 ':'普通群 ')+g.id:'本人私聊')+'。\n'+prompt,valid}))return;
  let image;
  try{
   verify();
   if(g&&!(await client.groupMembership(g.id,{fresh:true})).joined)return;
   verify();
   const key='qq-art-'+createHash('sha256').update(source).digest('hex');
   if(engine==='star')image=await runStar({agents,prompt,signal,verify,source:key,artist:a.id});
   else{
    const visual=imagesTurn(verify);
    await agents.invoke(a.id,{operation:'art',chatCwd:sandbox.cwd,source:key,capability:'text',timeout:235000,signal,
     payload:{visual,text:'按以下文字生成一张图。仅使用本次指定的绘画工具。\n'+prompt}});
    image=visual.output();
   }
   if(!image?.bytes?.length||image.bytes.length>20*1024*1024)throw Error('无可发送图片');
  }catch{
   return await delivery({text:'终端提示 · '+name+' 未能交付可核验的图片。'+'请在终端检查对应账号和回执。'});
  }
  return await delivery({text:'原生绘画 · '+name,images:[{data:image.bytes.toString('base64')}]});
 }finally{sandbox.close()}
}
