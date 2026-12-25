import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {containedPlainPath} from '../backup-service.mjs';
import {protectPrivatePathSync,writePrivateFileSync} from '../private-files.mjs';

const ENTRY='node_modules/@deepseek-ai/dsh/lib/bin.js';
const roots=['@deepseek-ai/dsh','@deepseek-ai/dsh-base','@deepseek-ai/dsh-sdk-app'];
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const validRelative=value=>typeof value==='string'&&value.length<1500&&!/[\\:\0]/.test(value)&&!value.split('/').some(part=>!part||part==='.'||part==='..');
const packageName=value=>/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(value);

/** Read installed application assets only. No code, credentials or model is run. */
export class DshNextArchive {
  constructor(file){
    this.file=path.resolve(file);containedPlainPath(path.dirname(this.file),this.file);
    this.fd=fs.openSync(this.file,'r');
    try{
      const size=fs.fstatSync(this.fd);this.bytes=size.size;
      const head=this.range(0,8),length=head.readUInt32LE(4);
      if(length<8||length>64*1024*1024||length+8>size.size)throw new Error('DSH NEXT 打包头无效。');
      const header=this.range(8,length),jsonLength=header.readUInt32LE(4);
      if(jsonLength>length-8)throw new Error('DSH NEXT 打包索引无效。');
      this.root=JSON.parse(header.subarray(8,8+jsonLength).toString('utf8'));
      this.offset=8+length;this.fingerprint=sha(Buffer.concat([Buffer.from(this.file),header]));
      const app=this.json('package.json');
      if(app.name!=='dsh-desktop-next')throw new Error('请选择 DSH NEXT 的安装目录或程序，不能使用旧 Desktop 打包文件。');
      this.appVersion=app.version;
      this.sdkVersion=this.json('node_modules/@deepseek-ai/dsh/package.json').version;
      if(!this.node(ENTRY))throw new Error('DSH NEXT 未包含可用 SDK 入口。');
    }catch(error){this.close();throw error;}
  }
  close(){if(this.fd!=null){fs.closeSync(this.fd);this.fd=null;}}
  range(offset,length){
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<0||offset+length>this.bytes)throw new Error('DSH NEXT 打包范围无效。');
    const buffer=Buffer.alloc(length);let read=0;
    while(read<length){const count=fs.readSync(this.fd,buffer,read,length-read,offset+read);if(!count)throw new Error('DSH NEXT 打包文件不完整。');read+=count;}
    return buffer;
  }
  node(relative){if(!validRelative(relative))throw new Error('DSH NEXT 资源路径无效。');return relative.split('/').reduce((item,key)=>item?.files?.[key],this.root);}
  read(relative){
    const item=this.node(relative);
    if(!item||item.files||item.link||!Number.isSafeInteger(item.size)||item.size<0||item.size>256*1024*1024)throw new Error('DSH NEXT 资源缺失或格式不支持。');
    let bytes;
    if(item.unpacked){const file=containedPlainPath(this.file+'.unpacked',path.join(this.file+'.unpacked',...relative.split('/')));if(!fs.statSync(file).isFile())throw new Error('DSH NEXT 外置资源无效。');bytes=fs.readFileSync(file);}
    else bytes=this.range(this.offset+Number(item.offset),item.size);
    if(bytes.length!==item.size||item.integrity?.hash&&sha(bytes)!==item.integrity.hash)throw new Error('DSH NEXT 资源校验失败，请修复客户端安装。');
    return bytes;
  }
  json(relative){const item=this.node(relative);if(!item||item.size>1024*1024)throw new Error('DSH NEXT 包说明无效。');return JSON.parse(this.read(relative).toString('utf8'));}
  resolvePackage(from,name){
    if(!packageName(name))throw new Error('DSH NEXT 依赖名称无效。');
    let directory=from;
    for(;;){if(path.posix.basename(directory)!=='node_modules'){const candidate=directory?directory+'/node_modules/'+name:'node_modules/'+name;if(this.node(candidate+'/package.json'))return candidate;}
      if(!directory)break;const parent=path.posix.dirname(directory);directory=parent==='.'?'':parent;}
    return null;
  }
  plan(){
    const packages=new Map(),queue=roots.map(name=>this.resolvePackage('',name));
    if(queue.some(value=>!value))throw new Error('DSH NEXT 缺少 SDK 必需组件。');
    while(queue.length){
      const directory=queue.shift();if(packages.has(directory))continue;
      const manifest=this.json(directory+'/package.json');packages.set(directory,manifest);
      const required=manifest.dependencies||{},optional={...manifest.peerDependencies,...manifest.optionalDependencies};
      for(const [name,isRequired]of [...Object.keys(required).map(name=>[name,true]),...Object.keys(optional).map(name=>[name,false])]){
        const dependency=this.resolvePackage(directory,name);if(dependency)queue.push(dependency);else if(isRequired&&!Object.hasOwn(manifest.optionalDependencies||{},name))throw new Error(`DSH NEXT 缺少运行依赖：${name}`);
      }
    }
    const files=new Set();
    const walk=(node,prefix)=>{for(const [name,item]of Object.entries(node.files||{})){if(name==='node_modules')continue;const relative=prefix+'/'+name;if(!validRelative(relative)||item.link)throw new Error('DSH NEXT 依赖包含不支持的资源链接。');if(item.files)walk(item,relative);else files.add(relative);}};
    for(const directory of packages.keys())walk(this.node(directory),directory);
    return {packages:[...packages.keys()],files:[...files].sort()};
  }
}

export function packedDshSource(file){
  const absolute=path.resolve(file),match=absolute.match(/^(.*?\.asar)[\\/](.+)$/i);
  if(!match)return null;
  const relative=match[2].split(path.sep).join('/');if(relative!==ENTRY)throw new Error('DSH NEXT SDK 打包入口无效。');
  return {archive:match[1],relative};
}

export function nextPackedEntry(installation){
  const file=path.join(installation,'resources','app.asar');if(!fs.existsSync(file))return null;
  const archive=new DshNextArchive(file);try{return path.join(file,...ENTRY.split('/'));}finally{archive.close();}
}

const verifiedRuntimeCache = new Map();
const archiveFingerprintCache = new Map();
const protectedCacheRoots = new Set();

export function resetDshRuntimeCache(){
  verifiedRuntimeCache.clear();
  archiveFingerprintCache.clear();
  protectedCacheRoots.clear();
}

/** Materialize NEXT's own SDK dependency closure for ordinary Node; never copy accounts. */
export function prepareDshNextRuntime(source,{cacheRoot,forceVerify=false}={}){
  const packed=packedDshSource(source);if(!packed)return source;
  if(!cacheRoot||!path.isAbsolute(cacheRoot))throw new Error('DSH NEXT 缺少受管 SDK 运行目录。');
  if(!forceVerify){
    try{
      const archiveStat=fs.statSync(packed.archive);
      const fpEntry=archiveFingerprintCache.get(packed.archive);
      if(fpEntry&&fpEntry.size===archiveStat.size&&fpEntry.mtimeMs===archiveStat.mtimeMs){
        const directory=containedPlainPath(cacheRoot,path.join(cacheRoot,fpEntry.fingerprint.slice(0,24)));
        const cached=verifiedRuntimeCache.get(directory);
        if(cached&&cached.fingerprint===fpEntry.fingerprint){
          const mStat=fs.statSync(cached.manifestFile);
          const eStat=fs.statSync(cached.entryPath);
          if(mStat.isFile()&&mStat.size===cached.manifestSize&&mStat.mtimeMs===cached.manifestMtimeMs&&
             eStat.isFile()&&eStat.size===cached.entrySize&&eStat.mtimeMs===cached.entryMtimeMs){
            return cached.entryPath;
          }
          verifiedRuntimeCache.delete(directory);
        }
      }
    }catch{
      archiveFingerprintCache.delete(packed.archive);
    }
  }
  const archive=new DshNextArchive(packed.archive);
  try{
    const archiveStat=fs.statSync(packed.archive);
    archiveFingerprintCache.set(packed.archive,{size:archiveStat.size,mtimeMs:archiveStat.mtimeMs,fingerprint:archive.fingerprint});
    fs.mkdirSync(cacheRoot,{recursive:true,mode:0o700});
    if(!protectedCacheRoots.has(cacheRoot)){protectPrivatePathSync(cacheRoot);protectedCacheRoots.add(cacheRoot);}
    const directory=containedPlainPath(cacheRoot,path.join(cacheRoot,archive.fingerprint.slice(0,24))),manifestFile=path.join(directory,'manifest.json');
    if(fs.existsSync(directory)){
      const file=containedPlainPath(directory,manifestFile),manifest=JSON.parse(fs.readFileSync(file,'utf8'));
      if(manifest.format!=='qq-dsh-next-runtime'||manifest.fingerprint!==archive.fingerprint||manifest.status!=='complete'||manifest.entry!==ENTRY||!Array.isArray(manifest.files))throw new Error('DSH NEXT SDK 缓存不完整，未启动旧版或自动覆盖。');
      const entryPath=containedPlainPath(directory,path.join(directory,...ENTRY.split('/')));
      const cached=verifiedRuntimeCache.get(directory);
      const mStat=fs.statSync(file);
      const eStat=fs.existsSync(entryPath)?fs.statSync(entryPath):null;
      if(!forceVerify&&cached&&cached.fingerprint===archive.fingerprint&&eStat?.isFile()&&
         mStat.size===cached.manifestSize&&mStat.mtimeMs===cached.manifestMtimeMs&&
         eStat.size===cached.entrySize&&eStat.mtimeMs===cached.entryMtimeMs){
        return entryPath;
      }
      for(const row of manifest.files){if(!validRelative(row.path)||!/^node_modules\//.test(row.path)||!Number.isSafeInteger(row.bytes)||!/^[a-f0-9]{64}$/.test(row.sha256))throw new Error('DSH NEXT SDK 缓存清单无效。');const target=containedPlainPath(directory,path.join(directory,...row.path.split('/')));if(!fs.statSync(target).isFile()||fs.statSync(target).size!==row.bytes||sha(fs.readFileSync(target))!==row.sha256)throw new Error('DSH NEXT SDK 缓存校验失败，已阻止启动。');}
      const verifiedEntryStat=fs.statSync(entryPath);
      verifiedRuntimeCache.set(directory,{fingerprint:archive.fingerprint,manifestFile:file,manifestSize:mStat.size,manifestMtimeMs:mStat.mtimeMs,entryPath,entrySize:verifiedEntryStat.size,entryMtimeMs:verifiedEntryStat.mtimeMs});
      return entryPath;
    }
    const plan=archive.plan(),staging=containedPlainPath(cacheRoot,path.join(cacheRoot,archive.fingerprint.slice(0,24)+'.preparing-'+randomUUID()));
    fs.mkdirSync(staging,{recursive:false,mode:0o700});protectPrivatePathSync(staging);
    const manifest={format:'qq-dsh-next-runtime',status:'preparing',sourceArchive:archive.file,fingerprint:archive.fingerprint,clientVersion:archive.appVersion,sdkVersion:archive.sdkVersion,entry:ENTRY,packages:plan.packages,files:[]};
    writePrivateFileSync(path.join(staging,'manifest.json'),JSON.stringify(manifest));
    for(const relative of plan.files){
      const file=containedPlainPath(staging,path.join(staging,...relative.split('/'))),bytes=archive.read(relative);
      fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});
      manifest.files.push({path:relative,bytes:bytes.length,sha256:sha(bytes)});
    }
    writePrivateFileSync(path.join(staging,'package.json'),JSON.stringify({name:'qq-dsh-next-sdk-runtime',private:true,type:'module'}));
    manifest.status='complete';writePrivateFileSync(path.join(staging,'manifest.json'),JSON.stringify(manifest));
    // Publish only a complete cache. Incomplete staging stays isolated and is never executed.
    fs.renameSync(staging,directory);
    const entryPath=containedPlainPath(directory,path.join(directory,...ENTRY.split('/')));
    const mStat=fs.statSync(manifestFile),eStat=fs.statSync(entryPath);
    verifiedRuntimeCache.set(directory,{fingerprint:archive.fingerprint,manifestFile,manifestSize:mStat.size,manifestMtimeMs:mStat.mtimeMs,entryPath,entrySize:eStat.size,entryMtimeMs:eStat.mtimeMs});
    return entryPath;
  }finally{archive.close();}
}
