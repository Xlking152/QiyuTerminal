import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {qqLock,defaultLock} from '../src/desktop/qq-lock.mjs';
import {prepareApprovalWindow} from '../src/desktop/security.mjs';
import {CodexProvider} from '../src/providers/codex.mjs';
import {qqArgs} from '../src/providers/qq-codex-policy.mjs';

const owner='900001',group='800001',op={action:'command',name:'dir',text:''};
function fixture(t,timeout){
 const root=fs.mkdtempSync(path.resolve('tools/.qq-lock-')),events=[],sessions=[];
 const lock=qqLock(root,r=>events.push(r),{timeout});
 const control=new AbortController();
 const open=(options={})=>{
  const q=lock.session({group,user:owner,owner,policy:defaultLock(),signal:control.signal,allowed:()=>true,...options});
  sessions.push(q);return q
 };
 t.after(()=>{
  control.abort();for(const s of sessions)s.close();
  fs.rmdirSync(path.join(root,'.local','qq-sandbox'));fs.rmdirSync(path.join(root,'.local'));fs.rmdirSync(root)
 });
 return {open,events,lock,control}
}
test('local decision only, expiry, rejection, revocation and per-turn empty sandbox',async t=>{
 const {open,events,lock,control}=fixture(t,55);
 const a=open(),b=open({user:'900002'});
 assert.deepEqual(fs.readdirSync(a.cwd),[]);assert.notEqual(a.cwd,b.cwd);
 assert.equal((await b.call(op)).success,false);
 assert.equal((await open({patrol:true}).call(op)).success,false);
 assert.equal((await open({policy:{mode:'deny',ownerOnly:false}}).call(op)).success,false);
 assert.equal((await a.call({...op,name:'powershell'})).success,false);
 assert.equal((await a.call({action:'read',name:'../private.txt',text:''})).success,false);
 assert.equal(events.length,0);
 const request=a.call(op),event=events[0];
 assert.equal(event.user,owner);assert.equal(event.group,group);assert.equal(event.tool,'命令');
 assert.equal(lock.decide('批准',true),false);
 assert.equal((await request).success,false);assert.equal(lock.decide(event.id,true),false);
 const write=a.call({action:'write',name:'test.txt',text:'one'});
 const token=events.at(-1).id;assert.ok(lock.decide(token,true));
 assert.equal((await write).success,true);assert.equal(lock.decide(token,true),false);
 assert.equal(fs.readFileSync(path.join(a.cwd,'test.txt'),'utf8'),'one');assert.deepEqual(fs.readdirSync(b.cwd),[]);
 const reject=a.call(op);lock.decide(events.at(-1).id,false);assert.equal((await reject).success,false);
 const pending=a.call(op);control.abort();assert.equal((await pending).success,false);
});
test('QQ Codex provider: isolated ephemeral thread, one approval, one public answer',async t=>{
 const {open,events,lock}=fixture(t);
 const q=open(),provider=new CodexProvider({cwd:q.cwd,home:q.cwd,sessionStorage:'desktop-bridge',qqSandbox:q});
 const features={};
 for(const opt of qqArgs)if(opt.startsWith('features.'))features[opt.split('.')[1].split('=')[0]]=false;
 provider._ensureReady=provider._checkAccount=provider._checkIncludedUsage=async()=>{};
 const replies=[];provider._send=p=>replies.push(p);
 provider._request=async(method,p)=>{
  if(method==='config/read')return {config:{features,web_search:'disabled',mcp_servers:{fixture:{}}}};
  if(method==='thread/start'){
   assert.equal(p.cwd,q.cwd);assert.deepEqual(fs.readdirSync(p.cwd),[]);
   assert.equal(p.config['mcp_servers.fixture.enabled'],false);
   assert.equal(p.ephemeral,true);assert.deepEqual(p.environments,[]);
   assert.equal(p.dynamicTools[0].name,'qq_operation');
   return {modelProvider:'openai',thread:{id:'T',ephemeral:true},cwd:q.cwd,approvalPolicy:'untrusted',sandbox:{type:'readOnly',networkAccess:false},model:'example'}
  }
  assert.equal(method,'turn/start');assert.deepEqual(p.environments,[]);
  const scope={threadId:'T',turnId:'A'};
  provider._receive({method:'turn/started',params:{...scope,turn:{id:'A'}}});
  await provider._serverRequest({method:'item/commandExecution/requestApproval',id:1,params:{...scope,command:'unrestricted'}});
  assert.equal(replies[0].result.decision,'decline');
  const work=provider._serverRequest({method:'item/tool/call',id:2,params:{...scope,tool:'qq_operation',callId:'C',arguments:op}});
  assert.equal(events[0].user,owner);assert.ok(events[0].expires-Date.now()>29000);
  lock.decide(events[0].id,true);await work;
  assert.equal(replies[1].result.success,true);
  provider._receive({method:'turn/completed',params:{...scope,turn:{id:'A',status:'completed',items:[{type:'agentMessage',id:'answer',phase:'final_answer',text:'hello'}]}}});
  return {turn:{id:'A'}}
 };
 const result=await provider.run({mode:'casual',access:'read-only',externalChat:true,plainChat:true,prompt:'test'});
 assert.equal(result.text,'hello')
});
test('prepareApprovalWindow restores and raises tray-hidden or minimized window, then releases top-most state',()=>{
 const ops=[];
 let visible=false,minimized=true,onTop=false;
 const win={
  isDestroyed:()=>false,
  isMinimized:()=>minimized,
  isVisible:()=>visible,
  isAlwaysOnTop:()=>onTop,
  restore:()=>{minimized=false;ops.push('restore')},
  show:()=>{visible=true;ops.push('show')},
  setAlwaysOnTop:(flag,level)=>{onTop=flag;ops.push(['top',flag,level])},
  moveTop:()=>ops.push('moveTop'),
  focus:()=>ops.push('focus'),
  flashFrame:flag=>ops.push(['flash',flag]),
 };
 const release=prepareApprovalWindow(win);
 assert.equal(visible,true);assert.equal(minimized,false);assert.equal(onTop,true);
 assert.deepEqual(ops,['restore','show',['top',true,'screen-saver'],'moveTop','focus',['flash',true]]);
 release(true);
 assert.equal(onTop,true);
 release(false);
 assert.equal(onTop,false);
 assert.deepEqual(ops.slice(-3),[['flash',false],['flash',false],['top',false,undefined]]);
});
test('CodexProvider timeoutDiagnostic reports current stage and sanitized upstream error',async()=>{
 const provider=new CodexProvider({cwd:process.cwd(),home:process.cwd(),sessionStorage:'desktop-bridge'});
 provider.stage='等待模型回复';
 provider.lastErrorText='上游断连 Bearer secret_999';
 const diag=provider.timeoutDiagnostic();
 assert.match(diag,/阶段：等待模型回复/);
 assert.match(diag,/上游断连/);
 assert.doesNotMatch(diag,/secret_999/);
});
