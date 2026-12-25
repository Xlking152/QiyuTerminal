import {app,BrowserWindow} from 'electron';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
const root=fileURLToPath(new URL('../',import.meta.url)),out=path.join(root,'results'),mode=process.argv.at(-1);
const hash=text=>createHash('sha256').update(text).digest('hex');
if(!/^retention-\w+/.test(path.basename(root))||process.env.DESKTOP_ACCEPTANCE!=='retention'||process.env.QQ_TERMINAL_NO_PREWARM!=='1'||
  hash(fs.readFileSync(path.join(root,'.env')))!==fs.readFileSync(path.join(out,'test.only'),'utf8'))throw Error('Requires the isolated retention fixture');
const report={mode,done:false};
let ui;
const save=phase=>{report.phase=phase;fs.writeFileSync(path.join(out,mode+'.json'),JSON.stringify(report,null,2))};
const until=async f=>{for(let i=0;i<250;i++){if(await f())return;await wait(80)}throw Error('timeout')};
async function verify(){
try{
 save('entry');
 ui=await import('../src/desktop/main.mjs');
 let win;
 await until(()=>{win=BrowserWindow.getAllWindows()[0];return win&&!win.webContents.isLoading()&&win.webContents.getURL().endsWith('index.html')&&ui.trayMenu});
 const run=text=>win.webContents.executeJavaScript(text);
 const state=()=>run("window.qqTerminal.getState()");
 const act=op=>run("window.qqTerminal.manageData({action:'host',operation:'"+op+"'})");
 const check=s=>{
   assert(s.coreReady&&s.libraryReady&&s.service==='connected');
   assert(s.settings.ownerId==='12001'&&s.settings.groupId==='32001');
   assert(s.projectView.tasks.some(t=>t.id==='fixture-task'&&t.status==='completed'),'lost task');
   assert(s.projectView.messages.some(m=>m.text==='合成的授权历史'),'lost history');
   assert.equal(s.approvals.length,0);
   assert(Object.values(s.models).every(model=>model.ok!==true),'unexpected model');
 };
 save('initial-state');
 let s=await state();check(s);
 report.bridge=hash(s.snapshot.source).slice(0,14);
 report.project=hash(s.project.id).slice(0,14);
 if(mode==='remove'){
   assert(s.configured);
   save('disable');await act('disable');s=await act('uninstall');check(s);
   assert(!s.configured&&!s.extensions.some(e=>e.installed));
 }else if(mode==='cold'){
   assert(!s.extensions.some(e=>e.installed)&&!s.configured);
   save('four-spaces');
   if(win.isMinimized())win.restore();
   if(!win.isVisible())win.showInactive();
   await until(()=>run('Boolean(document.getElementById("bridge-status")?.textContent.includes("已连接"))'));
   for(const p of ['overview','conversation','preferences:personal','artifacts']){
     save('navigate-'+p);
     await run('document.querySelector(\'[data-main-nav="'+p+'"]\').click()');await wait(280);
     const page=p.includes(':')?'settings-pane-personal':'page-'+p;
     assert(await run("!document.getElementById('"+page+"').hidden&&document.getElementById('shell-error-panel').hidden"));
     if(p==='preferences:personal'){
       assert(await run('document.querySelectorAll("#soul-profile-host .soul-role-card").length===3 && document.querySelector(".star-profile")?.textContent.includes("未接入")'));
     }
     save('capture-'+p);
     const image=await win.webContents.capturePage();
     assert(!image.isEmpty());fs.writeFileSync(path.join(out,p.replace(':','-')+'.png'),image.toPNG());
   }
   save('memory-readiness');
   await run('document.querySelector(\'[data-main-nav="preferences:plugins"]\').click()');
   await run('document.getElementById("memory-refresh").click()');
   await until(()=>run('document.getElementById("memory-access")?.textContent==="仅本机终端"'));
   assert.equal((await state()).data.memoryService.libraryVersion,2);
   report.memoryService=true;
   await assert.rejects(run('window.qqTerminal.startBridge()'));
   check(await state());
   report.spaces=4;
 }else if(mode==='mismatch'){
   save('install');
   await act('install');s=await act('enable');check(s);assert(s.configured);
   await assert.rejects(run('window.qqTerminal.startBridge()'));
   s=await state();check(s);assert(s.bridge.state==='error');
   report.rejectedIdentity=true;
 }else if(mode==='restore'){
   save('recover');
   assert(s.configured);s=await run('window.qqTerminal.startBridge()');check(s);
   assert(s.bridge.state==='running'&&s.accounts.codex.connectionState==='online'&&s.accounts.dsh.connectionState==='online');
   report.connections=2;
   save('disable-live');
   s=await act('disable');check(s);assert(s.bridge.state==='stopped'&&!s.configured);
   await act('enable');check(await state());
 }else throw Error('unknown step');
 report.done=true;save('verified');
}catch(e){
 report.failure=e.code||e.name;
 report.reason=String(e.message).split('\n')[0].slice(0,140);
 report.at=e.stack?.match(/retention-session\.mjs:\d+/)?.[0];save(report.phase);
}finally{
 const item=ui?.trayMenu?.items.find(x=>x.id==='stop');if(item)item.click();else app.quit();
}
}
void verify().catch(()=>app.exit(2));
