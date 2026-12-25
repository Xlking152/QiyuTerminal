const control=/<qq-light-status>\s*([\s\S]*?)\s*<\/qq-light-status>/gi;
export const lightTaskInstructions=target=>`本次是终端所有者已具体交办的轻任务（${target}），没有项目写入许可，也无需列出正式计划。用本人已确认角色资料和可用记忆形成判断与表达；可直接使用本次原生媒体/只读检索能力处理，缺关键信息就自然追问。不用统一接单句，不强制先发一句话或额外审阅。需要代码、脚本、安装依赖或扩大范围时停下询问。结果须依据实际工具回传，图片缺真实产物不能说改好了，搜索链接不等于看过视频。末尾可用不发到QQ的 <qq-light-status>{"status":"complete或needs-input或needs-project或unavailable","detail":"简短公开状态"}</qq-light-status> 说明收尾。该标记不增加权限。`;
export function lightTaskResult(result,target,{missingOriginal=false}={}){
  const raw=String(result.text||''),blocks=[...raw.matchAll(control)];
  let status=null,detail='',error=null;
  if(blocks.length)try{if(blocks.length!==1||blocks[0][1].length>2000)throw new Error();const p=JSON.parse(blocks[0][1]);if(!p||Object.keys(p).some(k=>!['status','detail'].includes(k))||!['complete','needs-input','needs-project','unavailable'].includes(p.status)||p.detail!=null&&typeof p.detail!=='string')throw new Error();status=p.status;detail=String(p.detail||'').slice(0,500);}catch{error='轻任务状态标记无效，没有额外调用模型修复。';}
  const text=raw.replace(control,'').replace(/<qq-light-status\b[\s\S]*$/gi,'').trim();
  const image=(result.attachments||[]).some(row=>row.origin==='native-image-generation'&&row.status==='downloaded');
  const video=(result.attachmentReadStates||[]).some(row=>row.type==='video'&&/submitted/.test(row.status||'')&&!/failed|unread|not/.test(row.status));
  const search=result.searchEvidence?.verified===true;
  const complete=target==='image'?image:target==='video'?video:target==='search'?search:status==='complete'&&Boolean(text);
  if(complete&&(!status||status==='complete'))status='complete';
  else if(status==='complete')return {text:'',status:'unavailable',detail:'未取得与任务对应的真实产物或读取证据；未采信模型的完成声明。',error:'没有可核验的完成证据。'};
  else if(!status){
    if(target!=='other'&&/(?:改好了|画好了|已(?:经)?完成|生成成功|处理完成|制作完成)/u.test(text)&&!/(?:没有|尚未|还没|未能|无法|不能|失败|缺少|未完成|没(?:有)?完成)/u.test(text))return {text:'',status:'unavailable',detail:'未取得真实产物或读取证据，未发布模型的完成声明。',error:'没有可核验的完成证据。'};
    status=target==='other'||missingOriginal?'needs-input':'unavailable';
  }
  return {text,status,detail,error,evidence:{image,video,search},searchEvidence:result.searchEvidence||null};
}
const planTag=/<qq-plan>\s*([\s\S]*?)\s*<\/qq-plan>/gi;
export const stripTaskControls=value=>String(value||'').replace(control,'').replace(planTag,'').replace(/<qq-(?:light-status|plan)\b[\s\S]*$/gi,'').trim();
export function naturalPlanResult(value){
  const raw=String(value||''),blocks=[...raw.matchAll(planTag)],text=raw.replace(planTag,'').replace(/<qq-plan\b[\s\S]*$/gi,'').trim();
  if(!blocks.length)return {text,plan:text,publicScope:text,structured:false};
  try{
    if(blocks.length!==1||blocks[0][1].length>14000)throw new Error();const p=JSON.parse(blocks[0][1]);
    if(!p||Object.keys(p).some(key=>!['plan','publicScope'].includes(key))||typeof p.plan!=='string'||!p.plan.trim()||p.plan.length>6000||typeof p.publicScope!=='string'||!p.publicScope.trim()||p.publicScope.length>3000||!text.includes(p.publicScope))throw new Error();
    return {text,plan:p.plan.trim(),publicScope:p.publicScope.trim(),structured:true};
  }catch{return {text,plan:null,publicScope:null,error:'具体计划与已公开范围未通过核对，请重新起草；没有启动实施。'};}
}
