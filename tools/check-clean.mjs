import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
const tmp=process.argv[5]||fs.mkdtempSync(path.join(process.env.TEMP,'qiyu-check-'));
const upgrade=process.argv[6]==='resume';
const src=path.resolve(process.argv[2]),dir=process.argv[3]==='installed'?src:path.join(tmp,'app');
if(dir!==src)fs.cpSync(src,dir,{recursive:true});
const evidence=path.resolve(process.argv[4]||path.join(path.dirname(src),'evidence'));fs.mkdirSync(evidence,{recursive:true});
const child=spawn(path.join(dir,'QiyuTerminal.exe'),['--remote-debugging-port=0',...(process.env.QIYU_TEST_SOFTWARE==='1'?['--disable-gpu','--safe-graphics']:[])],{cwd:tmp,windowsHide:true,env:{SystemRoot:process.env.SystemRoot,USERPROFILE:tmp,APPDATA:tmp,LOCALAPPDATA:tmp,TEMP:tmp,TMP:tmp,PATH:[path.join(process.env.SystemRoot,'System32'),path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0')].join(';')},stdio:['ignore','ignore','pipe','pipe','pipe']});
let ws;const ready=new Promise((ok,fail)=>{
 const timer=setTimeout(()=>fail(Error('调试接口未就绪')),15000);
 child.stderr.on('data',buf=>{
 const url=buf.toString().match(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-z0-9-]+/)?.[0];
 if(url){ws=new WebSocket(url);ws.onopen=()=>{clearTimeout(timer);ok()};ws.onmessage=e=>receive(e.data+'\0')}
 });
});
let buffer='',id=0;
const pending=new Map();
function receive(text){
 buffer+=text;
 while(buffer.includes('\0')){
 const end=buffer.indexOf('\0'),msg=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
 const cb=pending.get(msg.id);if(cb){pending.delete(msg.id);cb(msg)}
 }
}
child.stderr.on('data',buf=>{const t=buf.toString();if(/FATAL|Cannot find|Uncaught|SyntaxError/.test(t))console.log(t.match(/FATAL:[a-zA-Z0-9_./\\():]+|Cannot find|Uncaught|SyntaxError/g))});
child.on('exit',code=>console.log('exit',code));
function rpc(method,params={},sessionId){
 return new Promise((ok,fail)=>{
 const seq=++id,t=setTimeout(()=>fail(Error('Timeout '+method)),18000);
 pending.set(seq,msg=>{clearTimeout(t);if(msg.error)fail(Error(msg.error.message));else ok(msg.result)});
 ws.send(JSON.stringify({id:seq,method,params,sessionId}));
 });
}
let server;
try{
 await ready;await delay(4500);
 const targets=(await rpc('Target.getTargets')).targetInfos;
 const page=targets.find(t=>t.type==='page'&&t.url.endsWith('/terminal.html'));
 assert.ok(page,'terminal window');
 const {sessionId}=await rpc('Target.attachToTarget',{targetId:page.targetId,flatten:true});
 const run=async expression=>{
 const r=await rpc('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);
 if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||'renderer');
 return r.result.value;
 };
 const snapshot=await run('qiyu.getState().then(s=>[s.service,s.profiles.length,s.extensions.length])');
 console.log('start',snapshot);
 if(upgrade){
  assert.deepEqual(snapshot,['connected',2,1]);
  assert.deepEqual(await run('qiyu.getState().then(s=>s.extensions.map(e=>[e.id,e.installed,e.running,e.enabled]))'),[['example.echo',false,false,false]]);
  assert.deepEqual(await run('qiyu.manageData({action:"external",operation:"list"})'),[]);
 }else assert.deepEqual(snapshot,['connected',0,0]);
 const screenshot=async name=>fs.writeFileSync(path.join(evidence,name+'.png'),Buffer.from((await rpc('Page.captureScreenshot',{},sessionId)).data,'base64'));
 await screenshot('bridge');
 const cmd=(action,operation,opts={})=>run('qiyu.manageData('+JSON.stringify({action,operation,...opts})+')');
 const profiles=upgrade?await run('qiyu.getState().then(s=>s.profiles)'):[];
 if(!upgrade)for(const name of ['测试一','测试二']){
 const p=await cmd('agents','create',{name,adapterId:'builtin.codex'});
 profiles.push(await cmd('agents','enable',{id:p.id,revision:p.revision}));
 }
 const id1=profiles[0].id;
 if(!upgrade)await cmd('agents','memory',{id:id1,content:'测试笔记',confirm:true});
 assert.equal((await cmd('agents','notes',{id:profiles[1].id})).length,0);
 const [note]=await cmd('agents','notes',{id:id1});assert.equal(note.content,'测试笔记');
 if(upgrade&&fs.existsSync(path.join(dir,'resources/service/src/native-lounge.mjs'))){
  await cmd('agents','memory',{id:id1,content:'验收关联',category:'工程经验',parent:{id:note.id,version:note.version},confirm:true});
  const linked=(await cmd('agents','notes',{id:id1})).find(n=>n.content==='验收关联');
  assert.equal(linked.parent.id,note.id);
  assert.equal((await cmd('agents','notes',{id:profiles[1].id})).length,0);
 }
 const pair={sender:id1,recipient:profiles[1].id};
 if(!upgrade){
 const msg=await cmd('inbox','preview',{...pair,summary:'测试摘要'});
 await cmd('inbox','confirm',{...pair,id:msg.previewId,confirm:true});
 }
 assert.equal((await cmd('inbox','list',pair)).length,1);
 const project=await run('qiyu.getState().then(s=>s.localProject)');
 if(!upgrade){
 const data=await cmd('knowledge','preview',{title:'测试项目',summary:'摘要',source:'本机',project});
 await cmd('knowledge','confirm',{key:data.key,confirm:true,project});
 await cmd('lounge','create',{title:'测试大厅',members:profiles.map(p=>p.id)});
 }
 assert.equal((await cmd('knowledge','list',{project})).length,1);
 assert.equal((await cmd('lounge','list')).length,1);
 console.log('profiles, notes, inbox, knowledge, lounge verified');
 for(let i=0;i<9;i++){
 await run('document.querySelectorAll("nav button")['+i+'].click()');await delay(250);
 assert.equal(await run('document.querySelector("output").textContent'),'');
 assert.ok(await run('document.querySelector("section").innerText.length'));
 if([1,2,3,5,7].includes(i))await screenshot('page-'+i);
 if(i===1&&upgrade&&await run('qiyu.getState().then(s=>s.adapters.some(a=>a.onboarding==="codex-home"))')){
   await run('Array.from(document.querySelectorAll("section button")).find(b=>b.innerText==="身份档案").click()');
   await delay(450);
   const login=await run('document.querySelector("details textarea").value');
   assert.ok(login.includes(id1)&&login.includes(profiles[0].selected)&&login.includes('codex login'));
   await screenshot('profile');
   console.log('Codex login instructions verified');
 }
 if(i===5){
 await run('Array.from(document.querySelectorAll("section button")).find(b=>b.innerText==="三维星图").click()');
 await delay(1500);
 const gl=await run('!!document.querySelector("canvas")?.getContext("webgl2")');
 console.log('webgl2',gl);
 await screenshot('graph')
 if(upgrade&&fs.existsSync(path.join(dir,'resources/service/src/native-lounge.mjs'))){
  assert.ok(gl);
  for(const mode of ['二维','时间线']){
   await run('Array.from(document.querySelectorAll("section button")).find(b=>b.innerText==="'+mode+'").click()');
   await delay(200);
   if(mode==='二维')assert.ok(await run('!!document.querySelector("canvas")?.getContext("2d")'));
   else assert.ok(await run('document.querySelector("section").innerText.includes("验收关联")'));
   await screenshot(mode==='二维'?'map':'timeline');
  }
  console.log('linked notes and fallback verified');
 }
 }
 }
 server=spawn(process.execPath,['examples/echo.mjs'],{windowsHide:true,stdio:['ignore','pipe','ignore']});
 await once(server.stdout,'data');
 const manifest=JSON.parse(fs.readFileSync('examples/echo.qiyuext'));
 const invoke=(operation,v={})=>run('qiyu.manageData('+JSON.stringify({action:'external',operation,...v})+')');
 await invoke('install',{manifest});
 const [{id,digest}]=await invoke('list'),opt={id,digest};
 await invoke('enable',opt);
 const input={text:crypto.randomUUID()};
 assert.deepEqual(await invoke('call',{...opt,tool:'echo',input}),input);
 assert.equal((await invoke('list'))[0].event.ref,'echo.received');
 await run('document.querySelectorAll("nav button")[6].click()');await delay(400);
 assert.ok(await run('document.querySelector("section").innerText.includes("Echo")'));
 await screenshot('extension');
 await invoke('disable',opt);
 await invoke('uninstall',opt);
 assert.deepEqual(await invoke('list'),[]);
 console.log('pages and external lifecycle verified');
}finally{
 server?.kill();
 if(child.exitCode===null&&ws)await rpc('Browser.close').catch(()=>{});ws?.close();if(child.exitCode===null)setTimeout(()=>child.kill(),5000).unref();
 console.log('isolated test root',tmp);
}
