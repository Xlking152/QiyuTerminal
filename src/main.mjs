import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DesktopController} from './desktop/controller.mjs';

export async function terminalCommand(controller,args,root,print=console.log){
 await controller.getState();
 if(args[0]==='--stop'){await controller.dispose();print('Bridge 已停止');return}
 if(args.length&&!['--status','--doctor'].includes(args[0]))throw Error('请在扩展与服务管理 QQ Connector');
 const call=operation=>controller.manageData({action:'plugins',operation});
 const q=(await call('list')).includes('qq')?await call('state'):null;
 print('Bridge 已连接 · QQ Connector '+(!q?'未安装':!q.enabled?'停用':q.accounts.filter(a=>a.online).length+'/'+q.accounts.length+' 在线'))
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
 const controller=new DesktopController({root});
 try{await terminalCommand(controller,process.argv.slice(2),root)}
 catch(error){console.error(error?.message||'无法完成本机操作。');process.exitCode=1}
 finally{controller.detach()}
}
