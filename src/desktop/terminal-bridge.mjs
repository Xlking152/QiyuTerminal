import {pluginCenter} from './plugin-center.mjs';
import {archiveStore} from './archive-store.mjs';
import path from 'node:path';
import {openBridge,serveBridge} from './bridge-server.mjs';
import {nonce} from './wire.mjs';
import {Host} from '../extension-host.mjs';
import {containedPlainPath} from '../backup-service.mjs';
import {createAgents} from './agent-catalog.mjs';
import {readTerminalConfig} from './library-scope.mjs';
import {createLocalExchange} from '../local-exchange.mjs';
import {externalPackages} from '../external-packages.mjs';
import {localWork} from '../local-work.mjs';
import {createSoulSync} from './soul-sync.mjs';
import {createHandoffWatcher} from './handoff-watcher.mjs';
import {createLounge} from '../lounge.mjs';
import {publicText} from '../providers/telemetry.mjs';
import {createRpgHostApi} from './rpg-host-api.mjs';

const transport=openBridge();
const {root,dir,clients}=transport;
const host=new Host(containedPlainPath(dir,path.join(dir,'registry.sqlite')));
const localId=host.read('core','localId')||nonce();
host.save('core','localId',localId);
const agents=createAgents(host,{config:()=>readTerminalConfig(root,{})},root);
agents.autoWarmUp=true;
setTimeout(()=>{
 void agents.warmUpAll?.();
},2000).unref?.();
let handoff;
const work=localWork(host,agents,{notify:event=>{
 for(const send of clients)send({type:'channel',event:{work:event}});
 void handoff?.onWorkEvent?.(event)?.catch?.(()=>{});
}});
handoff=createHandoffWatcher(host,agents,work,root,{notify:event=>{
 for(const send of clients)send({type:'channel',event:{handoff:event}});
}});
const soul=createSoulSync(host,agents,root);
const external=externalPackages(host,agents);
const plugins=pluginCenter(host,agents,undefined,qqApproval=>{
 for(const send of clients)send({type:'channel',event:{qqApproval}})
},{work});
const exchange=createLocalExchange({
 host,scope:()=> 'local:'+localId,project:()=>localId,
 participants:()=>agents.ids().filter(id=>agents.active(id))
});
const source=nonce();
let revision=0;
function state(){
 return {service:'connected',coreReady:true,configured:false,settings:{},bridge:{state:'ready'},
  localProject:localId,snapshot:{source,revision:++revision},
  startupPreferences:{keepInBackground:host.read('core','display')?.keepInBackground??true},
  ...agents.snapshot(),extensions:host.list(),extensionSlots:host.slots()};
}
function publish(){
 const event={type:'state',state:state()};
 for(const send of clients)send(event);
}
function candidateNotes(v){
 const p=agents.profile(v.id);
 if(!agents.active(p.id))return [];
 const results=[];
 for(const sender of agents.ids().filter(id=>id!==p.id&&agents.active(id))){
  for(const x of exchange.inbox({operation:'history',sender,recipient:p.id})){
   if(x.status!=='candidate'||!x.summary||x.archived)continue;
   const key='candidate:'+x.id;
   if(host.read(p.id,key))continue;
   results.push({id:x.id,sender,title:'定向收件',content:x.summary,origin:x.sourceRef.id,version:x.sourceRef.version,updated_at:Date.parse(x.createdAt),candidate:true});
  }
 }
 return results;
}
async function manageAgent(v){
 if(v.operation==='candidates')return candidateNotes(v);
 if(!['admit','discard'].includes(v.operation))return agents.manage(v);
 const n=candidateNotes(v).find(n=>n.id===v.noteId&&n.content===v.content&&n.version===v.version);
 if(!n||v.confirm!==true||agents.profile(v.id).revision!==v.revision)throw Error('请重新核对候选来源与版本');
 if(v.operation==='discard')return exchange.inbox({operation:'decide',sender:n.sender,recipient:v.id,id:n.id,status:'declined'});
 await agents.manage({operation:'memory',id:v.id,content:n.content,confirm:true,category:'补充记忆',receipt:{id:n.id,version:n.version,source:n.origin,sender:n.sender}});
 host.save(v.id,'candidate:'+n.id,true);
 return true;
}
const rpgHost=createRpgHostApi({dir});
const handleRpgmap=rpgHost.handleRpgmap;
const handlers=new Map([
 ['plugins',plugins.manage],['archive',archiveStore(host.db)],['agents',v=>manageAgent({...v,receipt:undefined})],['external',v=>external.manage(v)],
 ['work',work],['handoff',handoff.manage],['soul',soul],['lounge',createLounge(host,agents,dir,{getRpgContext:roomId=>rpgHost.getLoungeContext(roomId),callRpgmapTool:rpgHost.callRpgmapTool})],
 ['knowledge',exchange.knowledge],['inbox',exchange.inbox],
 ['rpg',rpgHost.handleRpg],
 ['rpgmap',handleRpgmap],
 ['display',v=>{
   if(typeof v.keepInBackground!=='boolean'||v.operation!=='save')throw Error('窗口设置无效');
   host.save('core','display',{keepInBackground:v.keepInBackground});
   return true;
 }]
]);
host.on('event',event=>{for(const send of clients)send({type:'channel',event})});
const pending=new Set();
serveBridge(transport,{
 sanitize:e=>publicText(e?.message,300)||'本机操作失败',
 prepare({method,params},send){
  if(method==='getState')return {immediate:true,run:state};
  if(method==='dispose')return {run:async()=>{
   handoff.stop();await plugins.stop();agents.close();
   await external.close();
   await Promise.allSettled([...pending]);
   host.db.close();
  }};
  if(method==='manageData'&&params?.action==='qqToolDecision')
   return {immediate:true,run:()=>plugins.decide(params.id,params.accept)};
  const handle=handlers.get(params?.action);
  if(method!=='manageData'||!handle)return null;
  // AgentRegistry serializes these calls per profile. Page reads must not queue behind them.
  const connection=params.action==='agents'&&['login','probe','apiVerify','quota'].includes(params.operation);
  const emergency=params.action==='plugins'&&params.operation==='mute'&&params.value===true;
  return {immediate:emergency||['lounge','work','handoff','soul','rpg','rpgmap'].includes(params.action)||connection,run:async()=>{
   const call=Promise.resolve().then(()=>params.action==='lounge'
    ?handle(params,progress=>send({type:'channel',event:{lounge:progress}}))
    :handle(params));
   pending.add(call);
   try{
    const result=await call;
    if(['display','agents','external'].includes(params.action)&&!['list','notes','artwork','memory','withdraw'].includes(params.operation))publish();
    return result;
   }finally{pending.delete(call)}
  }};
 }
});
