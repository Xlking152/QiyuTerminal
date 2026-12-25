import {detectWorkflowIntent,ownerWorkflowText} from './workflow-intent.mjs';

/** Only messages explicitly tied to the current task can update its workflow. */
export function conversationRoute(input,{task,replyToTask=false}={}){
  const text=typeof input==='string'&&input.length<=8000?ownerWorkflowText(input):'';
  const chat={kind:'chat',intent:{action:'guide'}};
  if(!task||!text||/[?？]|(?:吗|对吧|对不对|行不行|好不好)[。！!]*$/u.test(text)||/^(?:如果|假如|假设|要是|比如|例如|引用|转述|为什么|为何|怎么|怎样|如何|是不是|是否)/u.test(text))return chat;
  const mentionsId=[task.id,task.workItemId].some(id=>id&&text.includes(id));
  const scope=/(?:当前|本次|本轮|这个|这项|这份)(?:的)?(?:任务|计划|方案)/u;
  if(!replyToTask&&!mentionsId&&!scope.test(text))return chat;
  const intent=detectWorkflowIntent(input);
  if(intent.action!=='guide')return {kind:'followup',intent};
  const command=text.replace(/^(?:请|现在|先)\s*/u,'');
  if(/^(?:开始|继续)?执行/u.test(command)&&/任务|计划|方案/u.test(command))return {kind:'followup',intent:{action:'request-execution'}};
  if(/^(?:停止|结束|取消)/u.test(command)&&/任务/u.test(command))return {kind:'followup',intent:{action:'end'}};
  if(/^(?:请|帮我|补充|优先|按(?:照)?|给(?:本次|当前|这个|这项)|(?:当前|本次|这个|这项|这份)(?:任务|计划|方案)[，,：:]?\s*(?:还要|需要|改为|补充|优先))/u.test(text))return {kind:'followup',intent};
  return chat;
}
