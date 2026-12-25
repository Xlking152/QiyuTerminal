import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes,createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {containedPlainPath} from '../backup-service.mjs';
import {protectPrivatePathSync} from '../private-files.mjs';
import {requireOk as check} from '../extension-contracts.mjs';
import {publicText} from '../providers/telemetry.mjs';

const host='127.0.0.1';
const read=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
export const validPort=p=>Number.isInteger(p)&&p>=1024&&p<=65535;
export function freePort(accounts,start=3080,extra=[]){
 const used=new Set([...accounts.flatMap(a=>[a.port,a.webPort]),...extra]);
 while(used.has(start))start++;
 check(validPort(start),'没有可分配的端口');
 return start
}

// Adapter for the CLI distribution's standalone Node entry. No dependence
// on the randomized launcher filename or its shared working directory.
export function inspectRuntime(root){
 check(typeof root==='string'&&path.isAbsolute(root)&&!root.startsWith('\\\\'),'请选择本机协议端根目录');
 const bin=containedPlainPath(root,path.join(root,'bin'));
 check(fs.existsSync(bin),'未找到协议端 bin 目录');
 for(const dir of fs.readdirSync(bin,{withFileTypes:true})){
  if(!dir.isDirectory())continue;
  const base=containedPlainPath(root,path.join(bin,dir.name));
  const file=s=>containedPlainPath(base,path.join(base,s));
  if(!['package.json','default_config.json','webui/index.html','chunks'].every(s=>fs.existsSync(file(s))))continue;
  const pkg=read(file('package.json'));
  if(!/^[\w.-]+\.m?js$/.test(pkg.main)||!fs.existsSync(file(pkg.main)))continue;
  const ws=read(file('default_config.json')).ob11?.connect?.find(c=>c.type==='ws');
  if(!ws||!fs.readFileSync(file(pkg.main),'utf8').includes('--no-manager'))continue;
  for(const chunk of fs.readdirSync(file('chunks')).filter(n=>n.endsWith('.js'))){
   const source=fs.readFileSync(file('chunks/'+chunk),'utf8');
   const ob=source.match(/ob11["']?\s*:\s*["'](@[\w.-]+\/plugin-onebot11)["']/)?.[1];
   const nt=source.match(/["']builtin:nt-protocol["']\s*:\s*["'](@[\w.-]+\/plugin-nt-protocol)["']/)?.[1];
   if(ob&&nt)return {entry:file(pkg.main),index:fs.readFileSync(file('webui/index.html'),'utf8'),version:pkg.version,ob,nt}
  }
 }
 throw Error('未识别支持独立数据目录、WebUI 和 OneBot 11 的 CLI 包')
}

function write(file,data){
 const temp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
 fs.writeFileSync(temp,JSON.stringify(data,null,2),{flag:'wx',mode:0o600});
 fs.renameSync(temp,file)
}
export function prepare(root,a,spec,{rotateToken=false}={}){
 const key=createHash('sha256').update(JSON.stringify([a.id,a.qq])).digest('hex').slice(0,24);
 const cwd=containedPlainPath(root,path.join(root,'.local','qq-instances',key));
 if(!fs.existsSync(cwd)){fs.mkdirSync(cwd,{recursive:true});protectPrivatePathSync(cwd)}
 const data=path.join(cwd,'data'),dir=containedPlainPath(cwd,path.join(data,'instances','default'));
 fs.mkdirSync(dir,{recursive:true});
 const settings=containedPlainPath(dir,path.join(dir,'settings.json'));
 const plugins=containedPlainPath(dir,path.join(dir,'plugins.json'));
 const prevSettingsText=fs.existsSync(settings)?fs.readFileSync(settings,'utf8').replace(/^\uFEFF/,''):'';
 const config=prevSettingsText?JSON.parse(prevSettingsText):{};
 const nextSettings={...config,webui:{...config.webui,enable:true,host,port:a.webPort}};
 delete nextSettings.ob11;
 const prevPluginsText=fs.existsSync(plugins)?fs.readFileSync(plugins,'utf8').replace(/^\uFEFF/,''):'';
 const store=prevPluginsText?JSON.parse(prevPluginsText):{version:1,entries:[]};
 if(!Array.isArray(store.entries))store.entries=[];
 const active=store.entries.filter(e=>e.name===spec.ob);
 check(active.length<=1,'请在协议端中仅保留一个 OneBot 11 插件');
 const entry=active[0]??{id:randomBytes(4).toString('hex'),name:spec.ob,disabled:true};
 if(!active.length)store.entries.push(entry);
 const prevConnect=Array.isArray(entry.config?.connect)?entry.config.connect:[];
 const prevWs=prevConnect.find(c=>c&&c.type==='ws');
 const existingToken=typeof prevWs?.token==='string'&&/^[0-9a-f]{64}$/i.test(prevWs.token)?prevWs.token:'';
 const token=!rotateToken&&existingToken?existingToken:randomBytes(32).toString('hex');
 const nextWs={type:'ws',enable:true,host,port:a.port,token,messageFormat:'array',heartInterval:60000,reportSelfMessage:false,reportOfflineMessage:false,debug:false};
 const nextConnect=prevConnect.some(c=>c&&c.type==='ws')?prevConnect.map(c=>c&&c.type==='ws'?nextWs:c):[nextWs,...prevConnect];
 entry.config={...entry.config,connect:nextConnect};
 const nextSettingsJson=JSON.stringify(nextSettings,null,2);
 if(!prevSettingsText||prevSettingsText!==nextSettingsJson)write(settings,nextSettings);
 const nextPluginsJson=JSON.stringify(store,null,2);
 if(!prevPluginsText||prevPluginsText!==nextPluginsJson)write(plugins,store);
 return {cwd,data,token,reusedToken:Boolean(!rotateToken&&existingToken),args:[spec.entry,'--no-manager','--instance','default','--webui-port',String(a.webPort),'--plugin',spec.nt,'--plugin',spec.ob,'--ntqq-mode=direct']}
}

// The hidden helper joins a kill-on-close job BEFORE launching Node.
// Bridge EOF and helper termination both release the entire job.
const supervisor=String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OwnedJob {
 [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr a,string n);
 [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr j,int c,IntPtr p,int n);
 [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
 public static void Join(){
  IntPtr job=CreateJobObject(IntPtr.Zero,null);
  int size=IntPtr.Size==8?144:112;
  IntPtr info=Marshal.AllocHGlobal(size);
  Marshal.Copy(new byte[size],0,info,size);
  Marshal.WriteInt32(info,16,0x2000);
  if(job==IntPtr.Zero||!SetInformationJobObject(job,9,info,size)||!AssignProcessToJobObject(job,System.Diagnostics.Process.GetCurrentProcess().Handle))throw new Exception("job");
  Marshal.FreeHGlobal(info);
 }
}
'@
[OwnedJob]::Join()
$pipe=[IO.StreamReader]::new([Console]::OpenStandardInput())
$closed=$pipe.ReadLineAsync()
if($closed.IsCompleted){exit 0}
$info=[Diagnostics.ProcessStartInfo]::new($env:INSTANCE_NODE,$env:INSTANCE_ARGS)
$info.UseShellExecute=$false
$info.CreateNoWindow=$true
$info.RedirectStandardInput=$true
$info.WorkingDirectory=$env:INSTANCE_CWD
$child=[Diagnostics.Process]::Start($info)
$child.StandardInput.Close()
while(!$closed.IsCompleted -and !$child.WaitForExit(150)){}
`;
function launch({cwd,data,args}){
 check(process.platform==='win32','仅支持 Windows CLI 托管');
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|pathext|windir|systemroot|comspec|temp|tmp|userprofile|appdata|localappdata|programfiles.*|programdata|homedrive|homepath|username|processor_architecture|os)$/i.test(k)));
 Object.assign(env,{INSTANCE_NODE:process.execPath,INSTANCE_CWD:cwd,INSTANCE_ARGS:args.map(v=>'"'+v+'"').join(' '),
  LLBOT_DATA_DIR:data,LLBOT_WEBUI_HOST:host,LLBOT_WEBUI_PORT:args[5]});
 const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
 const child=spawn(ps,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(supervisor,'utf16le').toString('base64')],{cwd,env,windowsHide:true,stdio:['pipe','ignore','pipe']});
 child.stdin.on('error',()=>{});
 return child
}
function formatStderrTail(raw){
 const lines=String(raw||'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean).slice(-3);
 if(!lines.length)return '';
 return publicText(lines.join(' | '),280)||'';
}
export function matchesWebUi(statusCode,contentType,body,expectedIndex){
 if(statusCode!==200||typeof body!=='string'||!body.trim())return false;
 const trimmed=body.trim(),expected=String(expectedIndex||'').trim();
 if(expected&&trimmed===expected)return true;
 const htmlExpected=/<!doctype\s+html|<html[\s>]/i.test(expected);
 if(!htmlExpected)return false;
 if(contentType&&!/html/i.test(contentType))return false;
 if(!/<!doctype\s+html|<html[\s>]/i.test(trimmed))return false;
 const title=expected.match(/<title[^>]*>([^<]{1,120})<\/title>/i)?.[1]?.trim();
 if(title){
  const got=trimmed.match(/<title[^>]*>([^<]{1,120})<\/title>/i)?.[1]?.trim();
  if(!got||got.toLowerCase()!==title.toLowerCase())return false;
 }
 return /luckylillia|llbot|plugin-shared|<div\s+id=["'](?:root|app)["']|type=["']importmap["']/i.test(trimmed);
}
function available(port){
 return new Promise((resolve,reject)=>{
  const server=net.createServer();
  server.on('error',()=>reject(Error('本机端口 '+port+' 已被占用或不可用')));
  server.listen({host,port,exclusive:true},()=>server.close(resolve))
 })
}
function ready(port,index){
 return new Promise(resolve=>{
  const req=http.get({host,port,path:'/',agent:false},res=>{
   let html='';
   res.setEncoding('utf8');
   res.on('data',chunk=>{html+=chunk;if(html.length>262144)req.destroy()});
   res.once('end',()=>resolve(matchesWebUi(res.statusCode,res.headers?.['content-type']||'',html,index)));
   res.once('close',()=>resolve(false));
   res.once('error',()=>resolve(false))
  });
  req.once('error',()=>resolve(false));
  req.setTimeout(1500,()=>req.destroy())
 })
}
export function runtimePool(root,onEnd){
 const jobs=new Map(),errors=new Map(),tails=new Map();
 async function stop(id){
  errors.delete(id);tails.delete(id);
  const job=jobs.get(id);
  if(!job)return;
  job.stopping=true;
  job.child.stdin.end();
  const timer=setTimeout(()=>job.child.kill(),1800);
  try{await job.done}finally{clearTimeout(timer)}
 }
 async function start(folder,a,{rotateToken=false}={}){
  if(jobs.has(a.id))return;
  check(validPort(a.port)&&validPort(a.webPort)&&a.port!==a.webPort,'请核对实例端口');
  const spec=inspectRuntime(folder);
  await Promise.all([available(a.port),available(a.webPort)]);
  check(!jobs.has(a.id),'实例正在启动');
  const plan=prepare(root,a,spec,{rotateToken}),child=launch(plan);
  errors.delete(a.id);tails.delete(a.id);
  const job={child,web:false,token:plan.token,index:spec.index,stderrTail:''};
  jobs.set(a.id,job);
  let stderrBuf='';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data',chunk=>{
   stderrBuf=(stderrBuf+chunk).slice(-2048);
   const tail=formatStderrTail(stderrBuf);
   if(tail)job.stderrTail=tail;
  });
  job.done=new Promise(resolve=>{
   child.once('error',()=>{});
   child.once('close',()=>{
    jobs.delete(a.id);
    const tail=formatStderrTail(stderrBuf);
    if(tail)tails.set(a.id,tail);
    if(!job.stopping)errors.set(a.id,tail?'实例意外退出：'+tail:'实例意外退出，请检查协议端、运行环境及实例日志');
    onEnd(a.id);resolve()
   })
  });
  void (async()=>{
   while(jobs.get(a.id)===job&&!job.stopping){
    job.web=await ready(a.webPort,spec.index);
    if(job.web)break;
    await delay(450,undefined,{ref:false})
   }
  })()
 }
 return {start,stop,async page(a){
   const job=jobs.get(a.id);
   check(job?.web&&await ready(a.webPort,job.index)&&jobs.get(a.id)===job&&!job.stopping,'WebUI 未就绪，请稍后重试或重启实例');
   return a.webPort
  },all:()=>Promise.all([...jobs.keys()].map(stop)),busy:()=>jobs.size>0,
  get:id=>jobs.get(id),state(id){
   const j=jobs.get(id);
   const stderrTail=j?.stderrTail||tails.get(id)||undefined;
   return {running:!!j,webReady:!!j?.web&&!j.stopping,runtimeError:errors.get(id),...(stderrTail?{stderrTail}:{})}
  }}
}
