import fs from 'node:fs';
import path from 'node:path';
import {loadConfig} from '../config.mjs';
import {readDatabaseScope} from './presets.mjs';
import {workspaceRoot} from '../directory-layout.mjs';

const valid=id=>/^[1-9]\d*$/.test(id)&&Number.isSafeInteger(Number(id));

// The control ledger owns the historical binding. A channel may corroborate
// it, but cannot assign the archives to a different account. A locally
// authenticated prior binding can survive removal of the channel settings.
export function readTerminalConfig(root, saved, authority) {
 const env={...process.env,CHAT_WORKSPACE:workspaceRoot(root),...saved};
 let config,problem=null;
 try {config=loadConfig(env)}
 catch {
   const core=Object.fromEntries(Object.entries(env).filter(([k])=>!/^(QQ_|ONEBOT_)/i.test(k)));
   config=loadConfig(core);
   problem='渠道配置无效，请在连接设置中核对。';
 }
 const component=config.onebot;
 const ownerId=String(env.QQ_OWNER_ID??'').trim();
 const groupId=String(env.QQ_GROUP_ID??'').trim();
 const absent=!ownerId&&!groupId;
 const complete=valid(ownerId)&&valid(groupId);
 let binding=null,blocked=false;
 const file=path.join(root,'.local','databases','control.sqlite');
 if(fs.existsSync(file)){
  try {
    const prior=readDatabaseScope(root);
    if(!prior){
      if(authority?.pinned())blocked=true;
      else if(complete)binding={ownerId,mainGroupId:groupId};
    }else{
    const match=ownerId===prior.ownerId&&groupId===prior.mainGroupId;
    if(match||absent&&authority?.recognizes(prior)){
      binding=prior;
      if(match)authority?.remember(prior);
    }else blocked=true;
    }
  }catch {blocked=true;binding=null}
 }else if(authority?.pinned())blocked=true;
 else if(complete)binding={ownerId,mainGroupId:groupId};
 if(blocked)problem='本机资料归属与当前设置不一致或暂时无法验证。原资料保持封存。';
 if(problem||!complete||blocked)component.ready=false;
 // Keep the original IDs for legacy consumers, never synthesize a QQ ID.
 component.ownerId=binding?.ownerId||'';
 component.groupId=binding?.mainGroupId||'';
 config.library={ownerId:component.ownerId,groupId:component.groupId,
    bound:Boolean(binding),blocked,source:binding?(absent?'ledger':'local'):'unbound'};
 config.channelProblem=problem;
 config.projectRoot=root;
 config.dataDir=path.join(root,'.local');
 config.chatWorkspace=path.join(root,'chat-workspace');
 config.codex.home=path.join(config.dataDir,'codex-terminal');
 config.dsh.storageRoot=root;
 config.dsh.runtimeCacheRoot=path.join(config.dataDir,'dsh-next-runtime');
 config.dsh.dshHome=path.join(config.dataDir,'dsh');
 config.agy={
  bin:String(env.AGY_BIN??'').trim()||'agy',
  ...(String(env.AGY_HOME??'').trim()?{home:path.resolve(String(env.AGY_HOME).trim())}:{}),
 };
 return config;
}

export function libraryConfig(backend) {
 if(backend.restoring)throw Error('本机资料正在恢复，请等待完成。');
 const config=backend.config();
 if(!config.library?.bound)throw Error('尚未绑定本机资料归属。');
 return config;
}

export function localAuthority(host,proof){
 const fingerprint=v=>proof('local-library:'+JSON.stringify([v.ownerId,v.mainGroupId]));
 return {
   pinned:()=>Boolean(host.read('core','library')),
   recognizes:v=>host.read('core','library')===fingerprint(v),
   remember(v){
     const prior=host.read('core','library'),digest=fingerprint(v);
     if(prior&&prior!==digest)throw Error('历史归属不一致');
     if(!prior)host.save('core','library',digest);
   }
 };
}

