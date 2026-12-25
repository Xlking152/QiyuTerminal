import fs from 'node:fs';
import path from 'node:path';
const qqTool={
 name:'qq_operation',description:'仅可申请本轮沙箱目录内的受限文本文件操作或固定命令。命令限 pwd、dir、echo 文本。拒绝后直接文字回答。',
 inputSchema:{type:'object',properties:{action:{type:'string',enum:['command','read','write']},name:{type:'string'},text:{type:'string'}},required:['action','name','text'],additionalProperties:false}
};

// Explicitly disable the native execution surfaces. "untrusted" alone
// may allow reads and simple commands without ever asking the client.
const features=['shell_tool','unified_exec','view_image','goals','multi_agent','multi_agent_v2','apps','plugins','image_generation','js_repl','hooks','memories','send_message_to_user_async','enable_mcp_apps','code_mode','request_permissions_tool','skill_mcp_dependency_install','plugin_discovery_prefetch'];
const settings={...Object.fromEntries(features.map(k=>['features.'+k,false])),web_search:'disabled',project_doc_max_bytes:0,notify:[]};
export const qqArgs=Object.entries(settings).flatMap(([key,value])=>['-c',key+'='+JSON.stringify(value)]);
export function qqLaunchArgs(home,{allowMemories=false}={}){
 const base=allowMemories?Object.entries(settings).filter(([key])=>key!=='features.memories').flatMap(([key,value])=>['-c',key+'='+JSON.stringify(value)]):qqArgs;
 const extra=['-c','check_for_update_on_startup=false'];
 if(typeof home==='string'&&home){
  try{
   const file=path.join(home,'config.toml');
   if(fs.existsSync(file)){
    const raw=fs.readFileSync(file,'utf8');
    const seen=new Set();
    for(const match of raw.matchAll(/^\s*\[mcp_servers\.([a-z0-9_-]+)\]\s*$/gim)){
     const key=match[1];
     if(seen.has(key))continue;
     seen.add(key);
     extra.push('-c','mcp_servers.'+key+'.enabled=false','-c','mcp_servers.'+key+'.required=false');
    }
   }
  }catch{}
 }
 return [...base,...extra];
}
export function qqThread(config,cwd,{ephemeral=true,privateChat=false,allowMemories=false,extraSystem=''}={}){
 if(!config||typeof config!=='object')throw Error('无法核对 QQ 运行配置');
 const requiredOff=['shell_tool','unified_exec','view_image','hooks','apps','plugins','multi_agent','image_generation','js_repl',...(allowMemories?[]:['memories'])];
 if(config.web_search!=='disabled'||requiredOff.some(k=>config.features?.[k]!==false))throw Error('QQ 工具禁用配置未生效');
 const fixed={...settings};
 if(allowMemories)delete fixed['features.memories'];
 for(const key of Object.keys(config.mcp_servers||{})){
  if(!/^[a-z0-9_-]+$/i.test(key))throw Error('无法安全禁用 MCP');
  fixed['mcp_servers.'+key+'.enabled']=false;
  fixed['mcp_servers.'+key+'.required']=false
 }
 const baseInstruction=privateChat
  ?'你正在通过栖羽终端与对方自由聊天，按你的原生记忆和日常习惯自然交流即可，不需要套话。'
  :'当前为 QQ 群聊，按日常习惯自然用纯文字回复即可；勿泄露私聊与私密工作群内容。';
 const extra=typeof extraSystem==='string'?extraSystem.trim():'';
 const developerInstructions=extra?(privateChat?[baseInstruction,extra].join('\n\n'):extra):baseInstruction;
 return {cwd,ephemeral:ephemeral===true,config:fixed,environments:[],runtimeWorkspaceRoots:[cwd],
  approvalPolicy:'untrusted',approvalsReviewer:'user',sandbox:'read-only',
  dynamicTools:[qqTool],selectedCapabilityRoots:[],useSearchMcp:false,
  developerInstructions}
}
export function verifyQQThread(result,cwd,home,expectedProvider='openai',{ephemeral=true,allowLegacyNever=false}={}){
 const sources=result.instructionSources??[];
 const bad=result.thread?.ephemeral!==(ephemeral===true)?'ephemeral'
  :result.modelProvider!==expectedProvider?'modelProvider'
  :!(result.approvalPolicy==='untrusted'||(allowLegacyNever&&result.approvalPolicy==='never'))?'approvalPolicy'
  :(result.sandbox?.type!=='readOnly'||result.sandbox.networkAccess===true)?'sandbox'
  :path.resolve(result.cwd)!==path.resolve(cwd)?'cwd'
  :sources.some(file=>!home||!['AGENTS.md','AGENTS.override.md'].some(n=>path.resolve(home,n)===path.resolve(file)))?'instructionSources'
  :'';
 if(bad)throw Error('QQ 会话隔离核对失败（'+bad+'）');
}
