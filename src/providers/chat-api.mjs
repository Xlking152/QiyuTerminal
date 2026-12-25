// Keys live only for the verified binding. Never use a client account or retry a billed turn.
async function request(binding,apiKey,signal,body){
 if(!apiKey||!binding.url||!binding.model)throw Error('请先保存并核验模型 API');
 let response;
 try{
  response=await fetch(binding.url+(body?'/chat/completions':'/models'),{
   method:body?'POST':'GET',redirect:'error',signal,
   headers:{Authorization:'Bearer '+apiKey,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},
   body:body?JSON.stringify(body):undefined
  });
 }catch{
  signal.throwIfAborted();
  throw Error('无法连接模型 API');
 }
 if(!response.ok){
  await response.body?.cancel();
  throw Error('模型 API 请求失败（HTTP '+response.status+'）');
 }
 return response;
}

export const chatApi={
 id:'local.api',label:'模型 API',host:1,protocol:'api',capabilities:['probe','text'],
 create:({binding})=>({
  binding,
  async probe({apiKey,signal}){
   const response=await request(binding,apiKey,AbortSignal.any([signal,AbortSignal.timeout(10000)]));
   await response.body?.cancel();
   return {ok:true,capabilities:['text']};
  }
 }),
 async invoke({binding},{payload,apiKey,signal}){
  const messages=[];
  if(typeof payload.system==='string'&&payload.system.trim())messages.push({role:'system',content:payload.system.trim()});
  messages.push({role:'user',content:payload.text});
  const body={...binding.params,model:binding.model,messages,stream:false};
  if(payload.externalChat)for(const key of ["tools","tool_choice","functions","function_call"])delete body[key];
  if(binding.effort&&binding.effort!=='default')body.reasoning_effort=binding.effort;
  const response=await request(binding,apiKey,signal,body);
  const data=await response.json();
  const text=data?.choices?.[0]?.message?.content;
  if(typeof text!=='string'||!text.trim())throw Error('模型 API 未返回文本');
  return {text};
 }
};
