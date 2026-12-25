import {spawnSync} from 'node:child_process';
import {cpSync,appendFileSync,mkdtempSync,readFileSync,existsSync,writeFileSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {protectPrivatePathSync} from '../src/private-files.mjs';
import assert from 'node:assert/strict';
const source=fileURLToPath(new URL('../../',import.meta.url));
const base=path.join(source,'.qiyu-restore-check/host20/local');
mkdirSync(base,{recursive:true});protectPrivatePathSync(base);
const root=mkdtempSync(path.join(base,'entry-')),app=path.join(root,'聊天工具');
console.log(path.basename(root));
for(const part of ['QiyuTerminal.cmd','聊天工具/desktop.vbs','聊天工具/src','聊天工具/node_modules/ws','聊天工具/node_modules/electron']){
 cpSync(path.join(source,part),path.join(root,part),{recursive:true});
}
// Test-only observer. Leave CMD, VBS, launcher, preload, and runtime intact.
const entry=path.join(app,'src/desktop/main.mjs');
const text=readFileSync(entry,'utf8');
assert(text.includes("process.env.LOCALAPPDATA||app.getPath('appData')"));
writeFileSync(entry,text.replace("process.env.LOCALAPPDATA||app.getPath('appData')","process.env.TEMP"));
appendFileSync(entry,`
if(primaryInstance)void(async()=>{
 for(let i=0;i<300;i++){
  await pause(100);
  if(!trayMenu||!mainWindow?.isVisible()||mainWindow.webContents.isLoading())continue;
  const ready=await mainWindow.webContents.executeJavaScript("window.qiyu.getState().then(s=>s.service==='connected'&&s.profiles.length===0&&s.extensions.length===0&&document.querySelectorAll('nav button').length===9&&document.querySelector('section').innerText.includes('添加助手')&&!window.qqTerminal)").catch(()=>false);
  if(!ready)continue;
  fs.appendFileSync(path.join(process.cwd(),'observed.txt'),process.versions.electron+'\\n');
  break;
 }
 if(trayMenu)trayMenu.items.find(x=>x.id==='stop').click();
 else await exitDesktop(false);
})();
`);
const tmp=path.join(root,'temp');mkdirSync(tmp);
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(systemroot|windir|path|pathext|comspec|programfiles.*|programdata|localappdata|lang|username|homedrive|homepath)$/i.test(k)));
Object.assign(env,{HOME:tmp,USERPROFILE:tmp,TEMP:tmp,TMP:tmp,APPDATA:tmp,QIYU_TEST_SILENT:'1',QQ_TERMINAL_NO_PREWARM:'1'});
const read=file=>existsSync(path.join(app,file))?readFileSync(path.join(app,file),'utf8'):'';
const results=[];
for(let i=1;i<=5;i++){
 const started=Date.now();
 const cmd=spawnSync(process.env.ComSpec,['/d','/c','QiyuTerminal.cmd'],{cwd:root,env,windowsHide:true,timeout:10000});
 assert.equal(cmd.status,0);
 let pass=false;
 for(let j=0;j<240;j++){
  await wait(200);
  if((read('observed.txt').match(/45\.1\.0/g)||[]).length===i&&
   (read('.local/desktop-launch.log').match(/electron exited version=45\.1\.0 attempt=1 code=0/g)||[]).length===i&&
   !existsSync(path.join(tmp,'QiyuTerminal/Data/.local/qiyu-host/server.lock'))){pass=true;break}
 }
 results.push({i,pass,cycleMs:Date.now()-started});
 writeFileSync(path.join(root,'entry.json'),JSON.stringify(results));
 assert(pass);
}
console.log(results);
