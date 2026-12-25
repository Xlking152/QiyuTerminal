import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {pipeline} from 'node:stream/promises';
import {protectPrivatePathSync,writePrivateFileSync} from '../src/private-files.mjs';
import {DEFAULT_EMBEDDING_MODEL,EMBEDDING_RUNTIME_VERSION,EMBEDDING_MODEL_FILES,embeddingPaths,embeddingConfigHash,embeddingAvailability,assertManagedEmbeddingPath} from '../src/embedding-model.mjs';

const modelFiles=EMBEDDING_MODEL_FILES;
const args=process.argv.slice(2),rootIndex=args.indexOf('--root');
const root=path.resolve(rootIndex<0?path.join(path.dirname(fileURLToPath(import.meta.url)),'..'):args[rootIndex+1]||'');
const model=DEFAULT_EMBEDDING_MODEL,paths=embeddingPaths(root,model);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const childEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SystemRoot|WINDIR|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|COMSPEC|HTTPS_PROXY|HTTP_PROXY|NO_PROXY)$/i.test(key)));
function privateDirectory(directory){assertManagedEmbeddingPath(root,directory);fs.mkdirSync(directory,{recursive:true});protectPrivatePathSync(directory);}
function get(url,remaining=8,expectedDigest=null){
  const target=new URL(url);if(target.protocol!=='https:'||!/(?:^|\.)(?:huggingface\.co|hf\.co|xethub\.hf\.co)$/.test(target.hostname))throw new Error('模型下载重定向超出受信任来源。');
  return new Promise((resolve,reject)=>{const request=https.get(target,{headers:{'User-Agent':'AIChatRoom-local-model-installer/1','Accept-Encoding':'identity'}},response=>{const linked=String(response.headers['x-linked-etag']||'').replaceAll('"','');if(/^[a-f0-9]{64}$/.test(linked))expectedDigest=linked;if([301,302,303,307,308].includes(response.statusCode)){response.resume();if(!response.headers.location||remaining<1)return reject(new Error('模型下载重定向无效。'));get(new URL(response.headers.location,target).href,remaining-1,expectedDigest).then(resolve,reject);return;}if(response.statusCode!==200){response.resume();reject(new Error('模型文件下载失败，HTTP '+response.statusCode));return;}response.modelExpectedDigest=expectedDigest;resolve(response);});request.setTimeout(120000,()=>request.destroy(new Error('模型文件下载超时。')));request.on('error',reject);});
}
async function download(file,destination){
  const response=await get('https://huggingface.co/'+model.modelId+'/resolve/'+model.revision+'/'+file);
  const temporary=destination+'.download-'+randomUUID();let size=0;const hash=createHash('sha256');
  try{
    fs.writeFileSync(temporary,'',{flag:'wx',mode:0o600});response.on('data',bytes=>{size+=bytes.length;hash.update(bytes);if(size>200*1024*1024)response.destroy(new Error('模型文件超过本次允许大小。'));});
    await pipeline(response,fs.createWriteStream(temporary,{flags:'r+'}));
    if(!size)throw new Error('模型文件为空。');const digest=hash.digest('hex');
    const upstream=String(response.modelExpectedDigest||'');
    if(/^[a-f0-9]{64}$/.test(upstream)&&upstream!==digest)throw new Error('模型上游指纹校验失败。');
    fs.renameSync(temporary,destination);return {bytes:size,sha256:digest};
  }finally{if(fs.existsSync(temporary))fs.unlinkSync(temporary);}
}
async function installDependencies(){
  const packageFile=path.join(paths.runtime,'package.json'),lockFile=path.join(paths.runtime,'package-lock.json');
  const pkg={name:'aichatroom-local-embedding',version:'1.0.0',private:true,type:'module',engines:{node:'>=24'},dependencies:{'@huggingface/transformers':EMBEDDING_RUNTIME_VERSION}};
  if(fs.existsSync(packageFile)){
    const previous=fs.readFileSync(packageFile);if(previous.toString('utf8')!==JSON.stringify(pkg,null,2)+'\n')writePrivateFileSync(packageFile+'.before-'+Date.now(),previous);
  }
  writePrivateFileSync(packageFile,JSON.stringify(pkg,null,2)+'\n');
  const require=createRequire(import.meta.url);let npm;
  try{npm=require.resolve('npm/bin/npm-cli.js');}catch{
    const candidates=[path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js'),path.join(process.env.APPDATA||'','npm','node_modules','npm','bin','npm-cli.js')];npm=candidates.find(file=>fs.existsSync(file));
  }
  if(!npm)throw new Error('未找到本机npm入口；模型尚未准备，不改用全局安装。');
  const command=fs.existsSync(lockFile)?'ci':'install';
  const npmConfig=path.join(paths.runtime,'public-registry.npmrc');
  const globalConfig=path.join(paths.runtime,'empty-global.npmrc');
  writePrivateFileSync(npmConfig,'registry=https://registry.npmjs.org/\n');
  writePrivateFileSync(globalConfig,'');
  // Fetch the pinned public dependencies without ambient npm credentials or install scripts.
  const npmArgs=[npm,command,'--omit=dev','--ignore-scripts','--no-audit','--no-fund','--prefer-offline','--maxsockets=4','--fetch-retries=2','--fetch-timeout=180000','--userconfig',npmConfig,'--globalconfig',globalConfig,'--cache',path.join(paths.runtime,'npm-cache')];
  await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,npmArgs,{cwd:paths.runtime,env:childEnv(),windowsHide:true,stdio:['ignore','ignore','pipe']});
    let errorCode='';child.stderr.on('data',bytes=>{errorCode=String(bytes).match(/error code\s+([A-Z][A-Z0-9_]+)/i)?.[1]||errorCode;});
    child.once('error',()=>reject(new Error('无法启动本机依赖安装器。')));
    child.once('exit',code=>code===0?resolve():reject(new Error(`本机向量依赖下载失败（${errorCode||code}）。已保留受管目录，可在本机网络可用时继续准备。`)));
  });
  const installed=JSON.parse(fs.readFileSync(path.join(paths.runtime,'node_modules','@huggingface','transformers','package.json'),'utf8'));
  if(installed.version!==EMBEDDING_RUNTIME_VERSION)throw new Error('安装的向量运行依赖版本不匹配。');
  return {packageLockFingerprint:sha(fs.readFileSync(lockFile))};
}
async function install(){
  if(!fs.existsSync(path.join(root,'src','private-files.mjs')))throw new Error('目标不是已确认的终端程序目录。');
  const current=embeddingAvailability(root,model,{verify:true});if(current.installed)return {installed:true,alreadyInstalled:true,model:current.model,dimensions:current.dimensions};
  privateDirectory(paths.runtime);privateDirectory(paths.modelBase);privateDirectory(paths.modelDirectory);
  const dependency=await installDependencies();const rows=[];
  for(const file of modelFiles){const destination=assertManagedEmbeddingPath(paths.modelBase,path.join(paths.modelDirectory,file));fs.mkdirSync(path.dirname(destination),{recursive:true});const bytes=await download(file,destination);rows.push({file:path.relative(paths.modelBase,destination).replaceAll('\\','/'),...bytes});}
  const config=JSON.parse(fs.readFileSync(path.join(paths.modelDirectory,'config.json'),'utf8'));
  if(!Number.isSafeInteger(config.hidden_size)||config.hidden_size<=0)throw new Error('下载的模型缺少有效维度配置。');
  const manifest={schema:1,createdAt:new Date().toISOString(),configHash:embeddingConfigHash(model),model,runtimeVersion:EMBEDDING_RUNTIME_VERSION,dimensions:config.hidden_size,files:rows,...dependency};
  if(fs.existsSync(paths.manifest))writePrivateFileSync(paths.manifest+'.before-'+Date.now(),fs.readFileSync(paths.manifest));
  writePrivateFileSync(paths.manifest,JSON.stringify(manifest,null,2)+'\n');
  const verified=embeddingAvailability(root,model,{verify:true});if(!verified.installed)throw new Error(verified.reason);
  return {installed:true,model:verified.model,revision:verified.revision,dimensions:verified.dimensions,downloadedBytes:rows.reduce((sum,row)=>sum+row.bytes,0),modelExecuted:false,indexBuilt:false};
}
if(args.includes('--install'))install().then(value=>console.log(JSON.stringify(value))).catch(error=>{console.error(String(error.message||'本机向量模型准备失败。'));process.exitCode=1;});
else{const status=embeddingAvailability(root,model,{verify:args.includes('--verify')});console.log(JSON.stringify({model:status.model,status:status.status,installed:status.installed,dimensions:status.dimensions,reason:status.reason,modelExecuted:false,indexBuilt:false}));}
