// Only the acceptance driver may run this against a fresh application root.
import {app, BrowserWindow} from 'electron';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
const mode=process.argv.at(-1);
const out=path.join(root,'results');
if(!existsSync(path.join(out,'test.only'))||existsSync(path.join(root,'.env'))||process.env.QQ_TERMINAL_NO_PREWARM!=='1'){console.error('Dedicated test directory required');app.exit(3);}
const result={mode,version:process.versions.electron,done:false,started:Date.now(),trayRestores:0};
const save=()=>writeFileSync(path.join(out,mode+'.json'),JSON.stringify(result,null,2));
const hash=x=>createHash('sha256').update(x).digest('hex').slice(0,12);
const until=async (action,label)=>{
 for(let i=0;i<220;i++){if(await action())return;await wait(75)}
 throw Error('timeout '+label)
};
let appModule;result.phase='entry';save();
let win;
async function capture(){
 for(let attempt=1;attempt<=3;attempt++){
  try{
   const image=await win.webContents.capturePage(undefined,{stayHidden:true});
   if(image.isEmpty())throw Error('empty native frame');
   return image;
  }catch(error){
   if(!/UnknownVizError|empty native frame/.test(error.message)||attempt===3)throw error;
   result.frameRetries=(result.frameRetries||0)+1;save();await wait(200);
  }
 }
}
async function inspect(){
 result.phase='window';save();
 await until(()=>{win=BrowserWindow.getAllWindows()[0];return win&&!win.isDestroyed()&&!win.webContents.isLoading()&&win.webContents.getURL().endsWith('index.html')},'load');
 const run=code=>win.webContents.executeJavaScript(code);
 const prefs=win.webContents.getLastWebPreferences();
 result.sandbox=prefs.sandbox===true&&prefs.contextIsolation===true&&!prefs.nodeIntegration&&prefs.webSecurity!==false;
 assert(result.sandbox);
 result.initiallyVisible=win.isVisible();
 assert(result.initiallyVisible,'Electron window must be shown by the native launcher');
 const state=()=>run("window.qqTerminal.getState()");
 const manage=payload=>run('window.qqTerminal.manageData('+JSON.stringify(payload)+')');
 const connector=op=>manage({action:'host',operation:op});
 result.phase='state';save();
 let s=await state();
 result.bridge=hash(s.snapshot.source);result.connected=s.service==='connected'&&s.coreReady;result.configured=!!s.configured;
 result.readyMs=Date.now()-result.started;
 assert(result.connected&&!s.configured);
 await until(()=>!!appModule.tray&&!appModule.tray.isDestroyed(),'tray');
 const {tray,trayMenu}=appModule;
 const items=trayMenu.items;
 assert(items.find(x=>x.id==='detach')&&items.find(x=>x.id==='stop'));
 if(mode==='detach'){
   assert(!s.extensions.some(x=>x.running));
   assert(!await run("!!document.querySelector('[data-live-slot=connection]')"));
   result.emptyStart=true;
   await until(()=>run("!!document.querySelector('#add-agent')"),'agent entry');
   await run("document.querySelector('#add-agent').click()");
   await until(()=>run("!!document.querySelector('#agent-manager input')"),'agent form');
   await run("document.querySelector('#agent-manager input').value='Fixture local';document.querySelector('#agent-manager section button').click()");
   await until(()=>run("document.querySelector('#agent-manager h2')?.textContent==='助手管理'"),'create profile');
   const agentAction=label=>run("[...document.querySelectorAll('#agent-manager button')].find(b=>b.textContent==="+JSON.stringify(label)+").click()");
   await agentAction('启用');
   await until(()=>run("document.querySelector('#agent-manager')?.textContent.includes('停用')"),'enable profile');
   const added=(await state()).profiles.find(p=>p.name==='Fixture local');
   assert(added.enabled&&!added.bindings.length);
   writeFileSync(path.join(out,'agents.png'),(await capture()).toPNG());
   await agentAction('停用');
   await until(()=>run("document.querySelector('#agent-manager')?.textContent.includes('启用')"),'disable profile');
   await agentAction('关闭');
   result.profile=true;
   for(let i=0;i<10;i++){
    assert(appModule.hideToTray());
    await until(()=>!win.isVisible(),'hide');
    tray.emit('double-click');
    await until(()=>win.isVisible()&&!win.isMinimized(),'restore');
    assert.equal(hash((await state()).snapshot.source),result.bridge);
    result.trayRestores++;
   }
   const testMsg={action:'inbox',sender:'codex'};
   const draft=await manage({...testMsg,operation:'preview',summary:'fixture A',kind:'knowledge-summary'});
   await manage({...testMsg,operation:'confirm',confirm:true,id:draft.id});
   assert.equal((await manage({...testMsg,operation:'list'})).length,1);
 }else if(mode==='rejoin'){
   assert.equal(result.bridge,JSON.parse(readFileSync(path.join(out,'detach.json'))).bridge);
   result.reattached=true;
   assert(s.profiles.some(p=>p.name==='Fixture local'&&!p.enabled));
   assert(!s.extensions.some(x=>x.running));
   await until(()=>run("document.documentElement.classList.contains('no-channel')"),'initial view');
   assert((await connector('enable')).extensions.some(x=>x.id==='qiyu.connector.qq'&&x.running));
   result.declared=(await state()).extensionSlots?.some(x=>x.slot==='connection');
   save();
   await until(()=>run("document.querySelector('[data-live-slot=connection]')&&!document.documentElement.classList.contains('no-channel')"),'mount channel');
   assert(!(await connector('disable')).extensions.some(x=>x.running));
   await until(()=>run("document.documentElement.classList.contains('no-channel')&&!document.querySelector('[data-live-slot=connection]')"),'detach channel');
   await assert.rejects(manage({action:'sync-qq-avatar',role:'codex'}));
   assert((await connector('enable')).extensions.some(x=>x.id==='qiyu.connector.qq'&&x.running));
   result.disabledGate=true;
   s=await connector('uninstall');
   assert(!s.extensions.find(x=>x.id==='qiyu.connector.qq').installed);
   result.uninstalled=true;
 }else if(mode==='offline'){
   assert(!s.extensions.some(x=>x.installed));
   assert.notEqual(result.bridge,JSON.parse(readFileSync(path.join(out,'detach.json'))).bridge);
   const testMsg={action:'inbox',sender:'codex'};
   const list=await manage({...testMsg,operation:'list'});
   assert.equal(list[0]?.summary,'fixture A');
   await manage({...testMsg,operation:'revoke',id:list[0].id});
   assert.equal((await manage({...testMsg,operation:'list'})).length,0);
   result.persistentInbox=true;
   await run("document.getElementById('open-inbox').click()");
   await until(()=>run("document.getElementById('inbox').open"),'inbox');
   win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
   win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
   await until(()=>run("!document.getElementById('inbox').open"),'keyboard');
   result.escape=true;
   for(const [n,nav] of ['overview','preferences:personal','artifacts','conversation'].entries()){
    await run('document.activeElement.blur()');
    for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode:String(n+1),modifiers:['control']});
    await until(()=>run('document.querySelector(\'[data-main-nav="'+nav+'"]\').getAttribute("aria-current")==="page"'),'shortcut-'+n);
   }
   result.shortcuts=4;
   result.phase='knowledge';save();
   await run('document.querySelector(\'[data-main-nav="artifacts"]\').click()');
   await until(()=>run('document.querySelector("#public-excerpts")?.getClientRects().length>0'),'public excerpts');
   const clickText=(selector,label)=>run('Array.from(document.querySelectorAll('+JSON.stringify(selector)+')).find(b=>b.textContent==='+JSON.stringify(label)+').click()');
   await clickText('#public-excerpts button','新增摘要');
   await run(`[...document.querySelectorAll('.knowledge-editor input,.knowledge-editor textarea')].forEach((f,i)=>f.value=['共享材料的版本约定','合成验收样例 · 第 1 节','确认当前版本后再投递，保留原始来源。'][i])`);
   await clickText('.knowledge-editor button','预览');
   await until(()=>run('document.querySelector(".knowledge-editor textarea")?.readOnly'),'preview');
   await clickText('.knowledge-editor button','确认保存此版本');
   await until(()=>run('document.querySelector("#public-excerpts details")?.textContent.includes("版本约定")'),'published');
   const knowledge={action:'knowledge',project:s.project.id};
   const [record]=await manage({...knowledge,operation:'list'});
   assert.equal(record.version,1);
   const share=await manage({...testMsg,operation:'preview',sourceRef:{id:record.id,version:record.version}});
   const receipt=await manage({...testMsg,operation:'confirm',confirm:true,id:share.id});
   assert.equal(receipt.summary,record.summary);
   await clickText('#public-excerpts button','刷新');
   await until(()=>run('document.querySelector("#public-excerpts details")?.textContent.includes("待处理")'),'shared receipt');
   await run('document.querySelector("#public-excerpts details").open=true');
   result.phase='inbox receipt';save();
   await run("document.getElementById('open-inbox').click()");
   await until(()=>run('!!document.querySelector("#inbox [data-receipt=read]")'),'inbox loaded');
   await run('document.querySelector("#inbox [data-receipt=read]").click()');
   await until(()=>run('document.querySelector("#inbox article header small")?.textContent==="已读"'),'inbox decision');
   await until(()=>run('document.querySelector("#public-excerpts details")?.textContent.includes("已读")'),'live receipt');
   const proofImage=await capture();
   assert(!proofImage.isEmpty());
   writeFileSync(path.join(out,'inbox.png'),proofImage.toPNG());
   await run("document.getElementById('inbox').close()");
   result.inboxReceipt=true;
   result.knowledge=true;result.phase='navigation';save();
   // A covered or minimized test window can otherwise suspend real rAFs.
   // This only applies to this synthetic driver, never the daily window.
   result.visibleBeforeMatrix=win.isVisible();
   result.minimizedBeforeMatrix=win.isMinimized();
   win.webContents.setBackgroundThrottling(false);
   if(win.isMinimized())win.restore();
   if(!win.isVisible())win.showInactive();
   result.matrix=[];
   for(const [w,h] of [[1024,680],[1280,720],[1440,900],[1920,1080]]){
    win.setContentSize(w,h);
    await wait(175);
    for(const theme of ['night','snow']){
     result.phase='navigation-'+theme+'-'+w;
     result.visible=win.isVisible();result.renderer=await run('document.visibilityState');save();
     const sample=await run('('+exercise.toString()+')('+JSON.stringify(theme)+')');
     result.matrix.push({...sample,w,h,theme});save();
     assert.equal(sample.clicks,80);assert.equal(sample.failures.length,0);
     if(w===1440){
       for(const page of ['overview','conversation','preferences:personal','artifacts','preferences:memories','preferences:plugins','work','preferences']){
        await run('document.querySelector(\'[data-main-nav="'+page+'"]\').click()');await wait(180);
        const image=await capture();
        assert(!image.isEmpty());
        writeFileSync(path.join(out,theme+'-'+page.replace(':','-')+'.png'),image.toPNG());
       }
     }
    }
   }
   result.phase='profile management';save();
   await run(`document.querySelector('[data-main-nav="preferences:personal"]').click()`);
   await until(()=>run('document.querySelector(".local-profile")?.textContent.includes("Fixture local")'),'profile card');
   await run('[...document.querySelectorAll(".local-profile button")].find(b=>b.textContent==="管理档案").click()');
   const step=async(label,after)=>{
    await run("[...document.querySelectorAll('#agent-manager button')].find(b=>b.textContent==="+JSON.stringify(label)+").click()");
    await until(()=>run("!!document.querySelector('#agent-manager input')&&("+after+")"),label);
   };
   await until(()=>run("!!document.querySelector('#agent-manager input')"),'profile loaded');
   await run("document.querySelector('#agent-manager input').value='Renamed'");
   await step('保存档案',"document.querySelector('#agent-manager select').selectedOptions[0].text.includes('Renamed')");
   const bindings=n=>"document.querySelectorAll('#agent-manager strong').length==="+n;
   await step('添加绑定',bindings(1));
   await run("document.querySelectorAll('#agent-manager input')[2].value='Other'");
   await step('添加绑定',bindings(2));
   await step('切换',"[...document.querySelectorAll('#agent-manager strong')].some(x=>x.textContent.startsWith('当前')&&x.textContent.includes('Other'))");
   await run("window.originalConfirm=window.confirm;window.confirm=()=>true;void 0");
   await step('解绑',bindings(1));
   await step('解绑',bindings(0));
   await step('本机补充记忆',"!!document.querySelector('#agent-manager textarea')");
   await run("document.querySelector('#agent-manager textarea').value='Synthetic note'");
   await step('确认保存',"document.querySelector('#agent-manager').textContent.includes('Synthetic note')");
   await step('撤回第 1 版',"!document.querySelector('#agent-manager').textContent.includes('Synthetic note')");
   await run("window.confirm=window.originalConfirm;document.querySelector('#agent-manager').close()");
   result.profileManagement=true;
   result.phase='display-only';save();
   await run(`document.querySelector('[data-main-nav="preferences:personal"]').click()`);
   await until(()=>run('document.querySelector(".star-profile")?.textContent.includes("未接入")'),'display-only card');
   await run(`(async()=>{
     const card=document.querySelector('.star-profile');
     for(const picker of card.querySelectorAll('input[type=file]')){
       const blob=await new Promise(r=>document.createElement('canvas').toBlob(r));
       const data=new DataTransfer();data.items.add(new File([blob],'fixture.png',{type:'image/png'}));
       picker.files=data.files;picker.dispatchEvent(new Event('change'));
     }
   })()`);
   await until(()=>run('document.querySelectorAll(".star-profile img").length===2'),'local images');
   assert(!(await state()).settings.activeRoles.includes('gemini'));
   result.displayOnly=true;
   result.phase='withdraw';
   await manage({...knowledge,operation:'revoke',id:record.id,version:1,confirm:true});
   assert.equal((await manage({...knowledge,operation:'list'})).length,0);
   assert.deepEqual(await manage({...testMsg,operation:'list'}),[]);
   assert(!await run("!!document.querySelector('[data-live-slot=connection]')"));
   result.withdrawn=true;
 }else if(mode==='reinstall'){
   assert(!s.extensions.some(x=>x.installed));
   await connector('install');
   s=await connector('enable');
   assert(s.extensions.some(x=>x.id==='qiyu.connector.qq'&&x.running));
   result.reinstalled=true;
 }else if(mode==='restart'){
   assert.notEqual(result.bridge,JSON.parse(readFileSync(path.join(out,'reinstall.json'))).bridge);
   assert(s.extensions.some(x=>x.id==='qiyu.connector.qq'&&x.running));
   assert.equal(s.bridge.state,'stopped');
   await run(`document.querySelector('[data-main-nav="preferences:personal"]').click()`);
   await until(()=>run('document.querySelectorAll(".star-profile img").length===2'),'local image restore');
   assert(s.profiles.some(p=>p.name==='Renamed'&&!p.bindings.length));
   result.displayRestored=true;
   await until(()=>run("document.querySelector('[data-live-slot=connection]')&&!document.getElementById('check-snowluma-update').disabled"),'restored channel view');
   result.restoredSlot=true;
   result.restarted=true;
 }else throw Error('invalid mode');
 result.done=true;save();
 items.find(x=>x.id===(mode==='detach'?'detach':'stop')).click();
}
async function exercise(theme){
 const el=id=>document.getElementById(id);
 const snow=theme==='snow';
 if(document.documentElement.classList.contains('snow')!==snow)el('theme').click();
 const bounded=async (p,label)=>{
  let timeout;
  try{return await Promise.race([p,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('waiting '+label)),6000)})])}
  finally{clearTimeout(timeout)}
 };
 await bounded(document.fonts.ready,'fonts');
 const buttons=[...document.querySelectorAll('[data-main-nav]')];
 const failures=[],times=[];
 if(document.documentElement.classList.contains('snow')!==snow)failures.push('theme');
 for(let i=0;i<10;i++)for(const b of buttons){
   const start=performance.now();
   b.click();
   const [name,sub]=b.dataset.mainNav.split(':');
   const page=el('page-'+name);
   const visible=page&&!page.hidden&&page.getClientRects().length>0;
   const panel=!sub||el('settings-pane-'+sub)&&!el('settings-pane-'+sub).hidden;
   const overflow=document.documentElement.scrollWidth-innerWidth;
   if(!visible||!panel||overflow>1||!el('shell-error-panel').hidden)failures.push([b.dataset.mainNav,!!visible,!!panel,overflow]);
   if(i===0){
    const basics=[...page.querySelectorAll('#extensions,#memory-service,.soul-role-grid,.soul-role-card,.star-profile,.knowledge')];
    for(const item of basics){
     if(!item.getClientRects().length)continue;
     if(item.scrollWidth>item.clientWidth+2)failures.push([b.dataset.mainNav,item.id||item.className,item.scrollWidth-item.clientWidth]);
    }
    if(['overview','preferences:plugins'].includes(b.dataset.mainNav)&&!page.querySelector('#extensions'))failures.push('host missing');
   }
   times.push(performance.now()-start);
   if(i===0)await bounded(new Promise(resolve=>requestAnimationFrame(resolve)),'frame '+b.dataset.mainNav);
 }
 return {viewport:[innerWidth,innerHeight],clicks:times.length,failures,p95:+times.sort((a,b)=>a-b)[75]?.toFixed(2)};
}
const guard=setTimeout(()=>{result.timeout=true;save();app.quit()},110000);guard.unref();
import('../src/desktop/main.mjs').then(m=>{appModule=m;return inspect()}).catch(async e=>{
 if(win&&!win.isDestroyed())try{
  result.view=await win.webContents.executeJavaScript(`({
    visibility:document.visibilityState,
    warning:document.getElementById('render-sync-warning')?.innerText,
    status:document.querySelector('.extension-state')?.textContent,
    online:!document.documentElement.classList.contains('no-channel'),
    mounted:!!document.querySelector('[data-live-slot=connection]'),
    title:document.getElementById('connection-startup-title')?.textContent,
    hasError:!document.getElementById('shell-error-panel')?.hidden
  })`);
 }catch{}
 result.failure=String(e.message).slice(0,160);result.at=e.stack?.split('\n')[1]?.trim()?.slice(-120);
 save();process.exitCode=2;app.quit();
});
