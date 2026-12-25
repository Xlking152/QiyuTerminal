import './native-entry.mjs';
import {readingRoom} from './reading-room.mjs';
import {safeStorage,shell,clipboard} from 'electron';
import {connectBridge,address} from './wire.mjs';
let detachOnly=false;
import { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage } from 'electron';
import fs from 'node:fs';
import { RELEASE } from '../version.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DesktopController } from './controller.mjs';
import { assistantName, setAssistantIdentities } from './ui/assistant-names.mjs';
import { protectPrivatePathSync } from '../private-files.mjs';
import { CONTROLLER_METHODS, trustedRenderer, prepareApprovalWindow } from './security.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(process.env.LOCALAPPDATA||app.getPath('appData'),'QiyuTerminal','Data');
const entry = path.join(directory, 'ui', 'terminal.html');
const smoke = process.argv.includes('--smoke');
const localData = path.join(root, '.local');
fs.mkdirSync(localData, { recursive: true, mode: 0o700 });
let endpoint;
if(!smoke){
  try{endpoint=address(root,{protectLocal:true})}
  catch{protectPrivatePathSync(localData)}
}else protectPrivatePathSync(localData);
const bootLog = path.join(localData, 'desktop-boot.log');
const traceBoot = message => {
  try {
    if (fs.existsSync(bootLog) && fs.statSync(bootLog).size > 64_000) fs.writeFileSync(bootLog, '');
    fs.appendFileSync(bootLog, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } catch {}
};
traceBoot('main loaded mode=' + (smoke ? 'smoke' : 'desktop'));
process.on('uncaughtException', () => traceBoot('uncaught exception'));
process.on('unhandledRejection', () => traceBoot('unhandled rejection'));
const desktopData = path.join(localData, smoke ? 'desktop-smoke' : 'desktop');
fs.mkdirSync(desktopData, { recursive: true });
app.setPath('userData', desktopData);
app.setName('栖羽终端');
if(process.argv.includes('--safe-graphics')) app.disableHardwareAcceleration();
let mainWindow;
let controller;
export let tray = null, trayMenu = null;
let quitting = false;
let closeChoiceOpen = false;
let lastKeepInBackground = true;
let disposing;
let disposed = false;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const smokeLog = message => { if (smoke) console.log(`DESKTOP_SMOKE ${message}`); };
const showMainWindow = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show(); mainWindow.focus();
  if(controller&&!smoke)void controller.getState().then(state=>{
    if(!disposed&&mainWindow&&!mainWindow.isDestroyed()&&mainWindow.isVisible())mainWindow.webContents.send('qq-terminal:state',controller.snapshot||state);
  }).catch(()=>traceBoot('state refresh unavailable'));
};
// An application-owned icon also works before any accounts or portraits exist.
const trayImage = () => {
  const marks = [
    '            o   ','          ooo   ','        ooooo   ','      ooooooo   ',
    '    ooooowooo   ','    oooowoooo   ','   oooowooo     ','   ooowooooo    ',
    '  ooowooooo     ','  oowooo        ','   wooooo       ','  woooo         ',
    ' woo            ',' w              ','w               ','                ',
  ];
  const bitmap = Buffer.alloc(16*16*4);
  for(let y=0;y<16;y++)for(let x=0;x<16;x++){
    const c=marks[y][x];
    if(c!==' ')bitmap.writeUInt32LE(c==='w'?0xffffffff:0xff399ec8,4*(y*16+x));
  }
  return nativeImage.createFromBitmap(bitmap,{width:16,height:16});
};
function exitDesktop(keepService){
  if(quitting)return;
  detachOnly=keepService;
  quitting=true;
  app.quit();
}
export function hideToTray(){
  if(!ensureTray()||!mainWindow||mainWindow.isDestroyed())return false;
  mainWindow.hide();
  return true;
}
const ensureTray = () => {
  if (smoke || tray) return Boolean(tray);
  const image = trayImage();
  if (!image) return false;
  try {
    tray = new Tray(image);
    tray.setToolTip('栖羽终端 · 后台运行');
    trayMenu=Menu.buildFromTemplate([
      { label: '打开终端', click: showMainWindow },
      { type: 'separator' },
      { id: 'detach', label: '仅退出界面', click: () => exitDesktop(true) },
      { id: 'stop', label: '停止并退出', click: () => exitDesktop(false) },
    ]);
    tray.setContextMenu(trayMenu);
    tray.on('double-click', showMainWindow);
    return true;
  } catch { tray = null; return false; }
};
const showCloseChoice = async () => {
  if (quitting || closeChoiceOpen || !mainWindow || mainWindow.isDestroyed()) return;
  closeChoiceOpen = true;
  try {
    const hasTray = ensureTray();
    const trayFirst = hasTray && lastKeepInBackground;
    const labels = ['仅退出界面', '停止并退出', '取消'];
    if(hasTray)labels.splice(trayFirst?0:1,0,'最小化到右下角托盘');
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      title: '关闭栖羽终端',
      message: '关闭窗口时要如何处理？',
      detail: (hasTray?'最小化后可从托盘恢复窗口。':'当前托盘不可用。')+
        '退出界面会停止托管的 QQ 实例，保留 Bridge。最小化到托盘可保持实例运行。停止并退出会关闭受管连接，未完成的任务会保留记录，重启后不会自动重跑。',
      buttons: labels,
      defaultId: 0,
      cancelId: labels.length - 1,
      noLink: true,
    });
    const choice = labels[result.response];
    if(choice==='仅退出界面')return exitDesktop(true);
    if (choice === '最小化到右下角托盘') {
      hideToTray();
      return;
    }
    if (choice === '停止并退出') {
      exitDesktop(false);
    }
  } finally {
    closeChoiceOpen = false;
  }
};

function ownedSender(event) {
  return mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame && trustedRenderer(event.senderFrame.url, entry);
}

async function cleanExit() {
  if (!disposing) disposing = (async () => {
    try { if(detachOnly){
      try{if(controller?.child)await controller.manageData({action:'plugins',operation:'runtimeShutdown'})}
      finally{controller?.detach()}
    }else await controller?.dispose(); } finally { disposed = true; }
  })();
  return disposing;
}

smokeLog('initializing');
const primaryInstance = app.requestSingleInstanceLock();
traceBoot('single instance lock=' + primaryInstance);
if (!primaryInstance) { traceBoot('secondary instance quit'); app.quit(); }
else {
  smokeLog('instance acquired');
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.show(); mainWindow?.focus();
  });
  app.on('before-quit', event => {
    quitting = true;
    if (disposed) return;
    event.preventDefault();
    cleanExit().catch(() => {}).finally(() => app.quit());
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(async () => {
    traceBoot('app ready');
    smokeLog('ready');
    if (smoke) process.env.QQ_TERMINAL_NO_PREWARM = '1';
    controller = new DesktopController({root, ...(app.isPackaged?{nodeBin:path.join(process.resourcesPath,'runtime','node.exe')}:{}),forkProcess:(...args)=>{args[0]=path.join(app.isPackaged?path.join(process.resourcesPath,'service'):path.resolve(directory,'../..'),'src','desktop','terminal-bridge.mjs');args[1]=[];const prepared=endpoint;endpoint=undefined;return connectBridge(...args,prepared)}});
    // Start only the local pipe while the sandboxed renderer is loading.
    if(!smoke)try{controller.connect()}catch{traceBoot('bridge handshake deferred')}
    const folders=readingRoom(root,{dialog,shell,window:()=>mainWindow,profiles:async()=>(await controller.getState()).profiles});
    ipcMain.handle('qq-terminal:invoke', async (event, method, params) => {
      if (!ownedSender(event)) throw new Error('此页面不能操作本机连接终端。');
      if(!['getState','manageData'].includes(method))throw Error('Unsupported method');
      if (smoke && method !== 'getState') {smokeLog('blocked '+method+' '+String(params?.action||''));throw new Error('离线界面验证不执行账号、文件或模型操作。');}
      if (smoke && method === 'getState') return {service:'offline',profiles:[],adapters:[],extensions:[]};
      if(method==='manageData'&&params?.action==='plugins'){
       if(params.operation==='runtimePath'){
        const parent=path.resolve(directory,'../../../qqruntime');
        const local=!app.isPackaged&&fs.existsSync(parent)?fs.readdirSync(parent,{withFileTypes:true})
          .filter(d=>d.isDirectory()&&fs.existsSync(path.join(parent,d.name,'bin'))).map(d=>path.join(parent,d.name)):[];
        let selected=params.discover===true&&local.length===1?local[0]:null;
        if(!selected){
         const result=await dialog.showOpenDialog(mainWindow,{title:'选择协议端根目录（含 bin）',properties:['openDirectory'],defaultPath:local.length===1?local[0]:parent});
         if(result.canceled)return false;
         selected=result.filePaths[0]
        }
        const folder=fs.realpathSync.native(selected);
        const consent=await dialog.showMessageBox(mainWindow,{type:'question',title:'托管本机协议端',message:'使用此目录启动助手 QQ 实例？',
         detail:folder+'\n启动时将运行该目录的程序，由协议端按需联网安装并信任 NTQQ、OneBot 11 插件及其依赖。请只选择可信的协议端。每个实例使用独立的本机数据目录。',buttons:['取消','使用此目录'],defaultId:0,cancelId:0});
        if(consent.response!==1)return false;
        return controller.manageData({action:'plugins',operation:'runtimePath',folder})
       }
       if(params.operation==='runtimePage'){
        const port=await controller.manageData({action:'plugins',operation:'runtimePage',id:params.id});
        if(!Number.isInteger(port)||port<1024||port>65535)throw Error('WebUI 端口无效');
        await shell.openExternal('http://127.0.0.1:'+port+'/');
        return true
       }
      }
      if(method==='manageData'&&params?.action==='desktopChat'){
       if(params.operation==='open'){
        const thread=await controller.manageData({action:'lounge',operation:'desktopThread',id:params.id});
        if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(thread))throw Error('请先在此桌面会话发送第一条消息。');
        await shell.openExternal('codex://threads/'+thread);
       }else throw Error('不支持的桌面操作');
       return true;
      }
      if(method==='manageData'&&params?.action==='lounge'&&['openFile','locateFile','thumbnail'].includes(params.operation)){
       const file=await controller.manageData({action:'lounge',operation:'resolveFile',id:params.id,fileId:params.fileId});
       if(params.operation==='thumbnail'){
        if(!/\.(png|jpe?g|webp|gif)$/i.test(file))throw Error('不支持预览');
        const thumb=await nativeImage.createThumbnailFromPath(file,{width:360,height:260});
        if(thumb.isEmpty())throw Error('无法预览');
        return thumb.toDataURL();
       }
       if(params.operation==='locateFile'){shell.showItemInFolder(file);return true}
       if(!/\.(pdf|png|jpe?g|webp|gif|bmp|txt|md|log|json|csv|docx|xlsx|pptx|mp3|mp4|wav)$/i.test(file)){
        shell.showItemInFolder(file);
        throw Error('已定位附件，请确认文件安全后手动打开');
       }
       if(await shell.openPath(file))throw Error('无法打开，请定位后选择应用');
       return true;
      }
      if(method==='manageData'&&params?.action==='folders')return folders(params);
      if(method==='manageData'&&params?.action==='copyPath'){
       if(typeof params.path!=='string'||params.path.length>4096)throw Error('路径无效');
       clipboard.writeText(params.path);return true;
      }
      if(method==='manageData'&&params?.action==='agents'&&params.operation==='configure'){
       const {secret,...clean}=params;params=clean;delete params.sealed;
       if(secret){
        if(!safeStorage.isEncryptionAvailable())throw Error('系统加密不可用');
        params.sealed=safeStorage.encryptString(secret).toString('base64')
       }
      }
      if(method==='manageData'&&params?.action==='agents'&&params.operation==='apiProbe'){
       const data=await controller.manageData({...params,operation:'apiProbeData'});
       const answer=await dialog.showMessageBox(mainWindow,{message:'仅检查已保存的模型列表接口？',detail:data.url+' /models · 使用本档案密钥，不发起推理',buttons:['取消','检查'],cancelId:0,defaultId:0});
       if(answer.response!==1)return false;
       const apiKey=safeStorage.decryptString(Buffer.from(data.sealed,'base64'));
       return controller.manageData({action:'agents',operation:'apiVerify',id:params.id,revision:params.revision,apiKey,bindingId:data.bindingId});
      }
      if(['apiProbeData','apiVerify'].includes(params?.operation))throw Error('仅允许本机受管核验');
      if(method==='manageData'&&params?.action==='rpgmap'&&params.operation==='pickExe'){
        const chosen=await dialog.showOpenDialog(mainWindow,{title:'选择 RPGmap.exe 可执行文件',properties:['openFile'],filters:[{name:'RPGmap 可执行文件',extensions:['exe']}]});
        if(chosen.canceled||!chosen.filePaths?.[0])return {canceled:true,exePath:''};
        return {canceled:false,exePath:fs.realpathSync.native(chosen.filePaths[0])};
      }
      if(method==='manageData'&&!['agents','work','handoff','soul','lounge','external','knowledge','inbox','display','archive','plugins','rpg','rpgmap'].includes(params?.action))throw Error('Unsupported action');
      if(method==='manageData'&&params.action==='work'){
        if(params.operation==='draft'){
          const chosen=await dialog.showOpenDialog(mainWindow,{title:'选择本次任务的工作目录',properties:['openDirectory']});
          if(chosen.canceled)return null;
          params={...params,dir:fs.realpathSync.native(chosen.filePaths[0])};
        }
        if(params.operation==='execute'){
          const tasks=await controller.manageData({action:'work',operation:'list'});
          const t=tasks.find(t=>t.id===params.id&&t.status==='pending'&&t.hash===params.hash);
          if(!t)throw Error('计划已失效');
          // Keep the immutable ID beside the display name in the native approval.
          const profiles=controller.snapshot?.profiles||[];
          setAssistantIdentities({},profiles);
          const participant=id=>profiles.some(p=>p.id===id)?assistantName(id)+' ('+id+')':id;
          const detailLines=t.mode==='hive'
            ?[
              '模式：蜂巢协作（Hive）',
              '目录：'+t.dir,
              '总控：'+participant(t.lead?.[0]||t.actor[0]),
              '执行助手：'+(t.workers||[]).map(w=>participant(w[0])).join('、'),
              '复核者：'+participant(t.reviewer?.[0]||t.actor[0]),
              '子任务：'+(t.subtasks||[]).map(s=>`[${s.status==='skipped'?'跳过':'执行'}] ${s.title} -> ${participant(s.assignee)} (${(s.scope||['.']).join(', ')})`).join('\n'),
              '计划：'+t.plan,
              '哈希：'+t.hash,
            ]
            :[t.dir,t.actor[0],t.plan,t.hash];
          const result=await dialog.showMessageBox(mainWindow,{type:'warning',buttons:['取消','确认执行'],defaultId:0,cancelId:0,message:t.goal,detail:detailLines.join('\n')});
          if(result.response!==1)return null;
          params={...params,confirm:true};
        }
      }
      if (CONTROLLER_METHODS.has(method)) return controller[method](params);
      throw new Error('不支持的终端操作。');
    });
    traceBoot('IPC registered');
    mainWindow = new BrowserWindow({
      width: 1500, height: 960, minWidth: 1024, minHeight: 640,
      title: `栖羽终端 ${RELEASE}`, backgroundColor: '#102330', autoHideMenuBar: true,
      show: !smoke,
      webPreferences: { preload: path.join(directory, 'clean-preload.cjs'), nodeIntegration: false,
        contextIsolation: true, sandbox: true, webSecurity: true, offscreen: smoke },
    });
    traceBoot('window created');
    let recovering = false;
    mainWindow.webContents.on('render-process-gone', () => {
      traceBoot('renderer exited');
      if (smoke || quitting || recovering || mainWindow.isDestroyed()) return;
      recovering = true;
      mainWindow.loadFile(entry).catch(() => traceBoot('renderer recovery failed'));
    });
    mainWindow.webContents.on('did-fail-load', (_event, code) => traceBoot('page failed code=' + Number(code)));
    mainWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event, url) => { if (!trustedRenderer(url, entry)) event.preventDefault(); });
    mainWindow.on('close', event => {
      if (quitting || smoke) return;
      event.preventDefault();
      void showCloseChoice();
    });
    // Decisions originate only in this native dialog. qqToolDecision is
    // deliberately absent from the renderer's manageData allowlist.
    const questions=new Map();
    async function reviewQQ(r){
     if(r.closed){questions.get(r.id)?.abort();return}
     if(!mainWindow||mainWindow.isDestroyed()||!trustedRenderer(mainWindow.webContents.getURL(),entry)||questions.has(r.id))return;
     const control=new AbortController(),remaining=r.expires-Date.now();
     if(remaining<=0)return;
     questions.set(r.id,control);
     const timer=setTimeout(()=>control.abort(),remaining);
     let accept=false;
     const releaseWindow=prepareApprovalWindow(mainWindow);
     try{
      const targetLabel=String(r.group||'').startsWith('主人私聊')?'渠道 '+r.group:'群号 '+r.group;
      const choice=await dialog.showMessageBox(mainWindow,{type:'warning',title:'栖羽终端 · QQ 工具审批',
       message:r.tool?.startsWith('绘画并发图')?'允许本次绘画并发回原会话？':'仅允许本次沙箱操作？',detail:targetLabel+'    触发者 QQ '+r.user+(r.patrol?'（巡检）':'')+'\n工具 '+r.tool+'\n30 秒未确认自动拒绝。结果可能发送至该 QQ 会话。\n\n操作摘要\n'+r.summary,
       buttons:['拒绝','允许'],defaultId:0,cancelId:0,signal:control.signal});
      accept=choice.response===1&&!control.signal.aborted&&Date.now()<r.expires;
     }finally{
      clearTimeout(timer);questions.delete(r.id);
      releaseWindow(questions.size>0);
      if(!control.signal.aborted)await controller.manageData({action:'qqToolDecision',id:r.id,accept})
     }
    }
    controller.on('channel',event=>{
      if(event?.qqApproval)void reviewQQ(event.qqApproval).catch(()=>{});
      if(event?.lounge&&mainWindow&&!mainWindow.isDestroyed()&&trustedRenderer(mainWindow.webContents.getURL(),entry))
       mainWindow.webContents.send('qiyu:lounge',event.lounge);
      if(event?.work&&mainWindow&&!mainWindow.isDestroyed()&&trustedRenderer(mainWindow.webContents.getURL(),entry))
       mainWindow.webContents.send('qiyu:work',event.work);
      if(event?.handoff&&mainWindow&&!mainWindow.isDestroyed()&&trustedRenderer(mainWindow.webContents.getURL(),entry))
       mainWindow.webContents.send('qiyu:handoff',event.handoff);
    });
    controller.on('state', state => {
      lastKeepInBackground = state?.startupPreferences?.keepInBackground !== false;
      if (lastKeepInBackground) ensureTray();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('qq-terminal:state', state);
    });
    await mainWindow.loadFile(entry);
    traceBoot('page loaded');
    if(!smoke){lastKeepInBackground=controller.snapshot?.startupPreferences?.keepInBackground!==false;ensureTray()}
    const ready = await mainWindow.webContents.executeJavaScript("typeof window.qiyu?.getState === 'function'");
    traceBoot('preload IPC ready=' + ready);
    if (!ready) throw new Error('终端安全接口未就绪。');
    if (smoke) {
      const count=await mainWindow.webContents.executeJavaScript("document.querySelectorAll('nav button').length");
      if(count!==9)throw Error('Missing navigation');
      smokeLog('terminal navigation ready');
      await cleanExit(); app.exit(process.exitCode || 0);
    }
  }).catch(() => {
    console.error('桌面终端初始化失败，请重新打开。');
    process.exitCode = 1;
    cleanExit().catch(() => {}).finally(() => app.quit());
  });
}
