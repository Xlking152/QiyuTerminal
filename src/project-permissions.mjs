import fs from 'node:fs';
import path from 'node:path';

function canonical(value){
  let current=path.resolve(value),tail=[];
  while(!fs.existsSync(current)){const parent=path.dirname(current);if(parent===current)break;tail.unshift(path.basename(current));current=parent;}
  const real=fs.existsSync(current)?fs.realpathSync.native(current):current;
  const resolved=path.join(real,...tail);return process.platform==='win32'?resolved.toLowerCase():resolved;
}
export function projectOperationScope(workspace,paths=[]){
  if(!Array.isArray(paths)||!paths.length)return 'unknown';
  try{const root=canonical(workspace);return paths.every(value=>typeof value==='string'&&path.isAbsolute(value)&&!/[\0*?]/.test(value)&&(()=>{const relative=path.relative(root,canonical(value));return !relative||relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);})())?'project':'external';}
  catch{return 'unknown';}
}
export const PROJECT_EXECUTION_INSTRUCTIONS='本次已确认计划允许在当前项目工作目录内编辑文件、运行项目命令，无需为已获准的目录内常规操作重复申请。涉及目录外文件或扩大系统权限时，先清楚说明用途和实际路径，等待终端所有者本次审批；不要请求全盘权限或把工作目录当作任意 shell 命令的边界证明。具体计划仅接受本机已核验的终端所有者确认，可以来自终端或绑定当前确切计划的QQ确认；额外操作审批、继续与停止仍在桌面终端处理。历史只读阶段不否定当前已核验的实施权限，不输出旧斜杠教程或“收到指令”回执。';
