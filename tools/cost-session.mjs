// Test-only entry copied next to a clean source tree by verify-cost.mjs.
import {app,BrowserWindow} from 'electron';
import {readFileSync,existsSync,writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const root=fileURLToPath(new URL('../',import.meta.url));
if(!existsSync(path.join(root,'test.only'))||existsSync(path.join(root,'.env'))||process.env.QQ_TERMINAL_NO_PREWARM!=='1'){
 app.exit(3);throw Error('Requires a fresh test root');
}
const result={version:process.versions.electron};
const save=()=>writeFileSync(path.join(root,'cost.json'),JSON.stringify(result,null,2));
const sample=async pid=>{
 const ids=[...new Set([...app.getAppMetrics().map(m=>m.pid),pid])];
 assert(ids.every(i=>Number.isSafeInteger(i)&&i>0));
 const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',
  'Get-Process -Id '+ids.join(',')+' -ErrorAction SilentlyContinue | Select-Object Id,CPU,WorkingSet64 | ConvertTo-Json -Compress'],
  {windowsHide:true,timeout:10000});
 const rows=JSON.parse(stdout);
 assert(rows.some(r=>r.Id===pid)&&rows.some(r=>r.Id===process.pid));
 return {rows,at:Date.now()};
};
const until=async predicate=>{
 for(let i=0;i<500;i++){const r=await predicate();if(r)return r;await wait(30)}
 throw Error('test state not ready');
};
async function measure(module){
 const win=await until(()=>{
  const w=BrowserWindow.getAllWindows()[0];
  return w&&!w.isDestroyed()&&!w.webContents.isLoading()&&w.webContents.getURL().endsWith('index.html')?w:null;
 });
 const prefs=win.webContents.getLastWebPreferences();
 assert(prefs.sandbox&&prefs.contextIsolation&&!prefs.nodeIntegration);
 const read=()=>win.webContents.executeJavaScript('window.qqTerminal.getState()');
 const state=await read();
 assert.equal(state.configured,false);
 result.firstStateMs=Date.now()-Number(process.env.QIYU_BENCH_START);
 result.service=!!state.coreReady?'standalone':'child';
 result.sandbox=true;
 const pid=state.coreReady?JSON.parse(readFileSync(path.join(root,'.local/qiyu-host/server.lock'))).pid:module.sampleChild();
 result.readMs=[];
 for(let i=0;i<10;i++){const start=performance.now();await read();result.readMs.push(Number((performance.now()-start).toFixed(2)))}
 save();
 await wait(1200);
 const before=await sample(pid);
 await wait(10000);
 const after=await sample(pid);
 result.intervalMs=after.at-before.at;
 const fixed=n=>Number(n.toFixed(2));
 const cpu=row=>Math.max(0,row.CPU-(before.rows.find(r=>r.Id===row.Id)?.CPU||0));
 const service=after.rows.find(r=>r.Id===pid);
 result.processCount=after.rows.length;
 result.stablePids=after.rows.length===before.rows.length&&after.rows.every(row=>before.rows.some(r=>r.Id===row.Id));
 result.serviceMiB=fixed(service.WorkingSet64/1048576);
 result.serviceCpuMs=fixed(cpu(service)*1000);
 result.sumMiB=fixed(after.rows.reduce((n,r)=>n+r.WorkingSet64,0)/1048576);
 result.sumCpuMs=fixed(after.rows.reduce((n,r)=>n+cpu(r),0)*1000);
 result.idleCorePercent=fixed(result.sumCpuMs/result.intervalMs*100);
 assert.equal((await read()).configured,false);
 result.completed=true;
 save();
}
const timeout=setTimeout(()=>{result.timeout=true;save();app.quit()},60000);timeout.unref();
import('../src/desktop/main.mjs').then(measure).catch(e=>{
 result.error=e.name;result.location=e.stack?.split('\n')[1]?.slice(-92);save();
}).finally(()=>app.quit());
