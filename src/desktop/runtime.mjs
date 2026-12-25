import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { protectPrivatePathSync, writePrivateFileSync } from '../private-files.mjs';

const marker = 'qq-ai-chatroom-desktop-runtime';
const manifestName = '.chatroom-runtime.json';
function hashFile(file) {
  const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024),fd=fs.openSync(file,'r');
  try {let count;while((count=fs.readSync(fd,buffer,0,buffer.length,null))>0)hash.update(buffer.subarray(0,count));}
  finally {fs.closeSync(fd);}
  return hash.digest('hex');
}
function inventory(root) {
  const files=[];
  function visit(directory) {
    if(fs.lstatSync(directory).isSymbolicLink())throw new Error('桌面运行时目录不能是目录联接。');
    for(const entry of fs.readdirSync(directory,{withFileTypes:true})) {
      if(entry.isSymbolicLink())throw new Error('桌面运行时不能包含符号链接。');
      const file=path.join(directory,entry.name);
      if(entry.isDirectory())visit(file);
      else if(entry.isFile()&&path.relative(root,file)!==manifestName)files.push({name:path.relative(root,file).split(path.sep).join('/'),size:fs.statSync(file).size,sha256:hashFile(file)});
    }
  }
  visit(root);return files.sort((a,b)=>a.name.localeCompare(b.name,'en'));
}
function plainDirectory(directory) {
  let current=path.resolve(directory);
  for(;;){if(fs.existsSync(current)&&fs.lstatSync(current).isSymbolicLink())throw new Error('桌面运行缓存路径不能包含目录联接。');const parent=path.dirname(current);if(parent===current)break;current=parent;}
}
function ownedChild(root,name) {
  const file=path.resolve(root,name),relative=path.relative(root,file);
  if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw new Error('桌面运行缓存目标超出指定目录。');
  plainDirectory(file);return file;
}

/** Deploy only public runtime binaries; profiles, credentials and databases stay put. */
export function desktopRuntime(packageDir,{env=process.env}={}) {
  const pkg=JSON.parse(fs.readFileSync(path.join(packageDir,'package.json'),'utf8'));
  const version=pkg.version;
  if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('桌面运行时版本无效。');
  const relativeExecutable=fs.readFileSync(path.join(packageDir,'path.txt'),'utf8').trim();
  if(process.platform==='win32'&&relativeExecutable!=='electron.exe')throw new Error('本地 Electron 运行时路径异常。');
  const source=path.join(packageDir,'dist'),sourceExecutable=path.join(source,relativeExecutable);
  if(!fs.statSync(sourceExecutable).isFile())throw new Error('本地 Electron 运行时缺少可执行文件。');
  if(process.platform!=='win32')return {version,executable:sourceExecutable,cached:false};
  const files=inventory(source),serialized=JSON.stringify(files),fingerprint=createHash('sha256').update(serialized).digest('hex');
  const cacheRoot=path.join(env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'AIChatRoom','desktop-runtimes');
  plainDirectory(cacheRoot);fs.mkdirSync(cacheRoot,{recursive:true,mode:0o700});protectPrivatePathSync(cacheRoot);
  const target=ownedChild(cacheRoot,`${version}-${process.arch}-${fingerprint.slice(0,16)}`);
  if(fs.existsSync(target)) {
    const metadataFile=path.join(target,manifestName);
    let metadata;try{metadata=JSON.parse(fs.readFileSync(metadataFile,'utf8'));}catch{}
    if(metadata?.app!==marker||metadata.fingerprint!==fingerprint)throw new Error('桌面运行缓存的归属记录异常；未覆盖现有目录。');
    if(JSON.stringify(inventory(target))===serialized)return {version,executable:path.join(target,relativeExecutable),cached:true};
    // Preserve damaged application-owned binaries for rollback; never delete profiles.
    const quarantine=ownedChild(cacheRoot,`${path.basename(target)}.quarantine-${randomUUID()}`);
    fs.renameSync(ownedChild(cacheRoot,path.basename(target)),quarantine);
  }
  const staging=ownedChild(cacheRoot,`${path.basename(target)}.prepare-${process.pid}-${randomUUID()}`);
  fs.mkdirSync(staging,{mode:0o700});fs.cpSync(source,staging,{recursive:true,errorOnExist:true,force:false});
  if(JSON.stringify(inventory(staging))!==serialized)throw new Error('桌面运行文件复制校验失败；没有启用不完整缓存。');
  writePrivateFileSync(path.join(staging,manifestName),JSON.stringify({app:marker,version,arch:process.arch,fingerprint,files},null,2));
  try {
    // On Windows newly copied binaries may still have a short-lived open handle.
    for(let i=0;;i++){
      try{fs.renameSync(ownedChild(cacheRoot,path.basename(staging)),ownedChild(cacheRoot,path.basename(target)));break}
      catch(error){
        if(i===12||!['EPERM','EBUSY','EACCES'].includes(error.code)||fs.existsSync(target))throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,80*(i+1));
      }
    }
  }
  catch(error) {
    // A second click may have completed the same immutable deployment first.
    if(!fs.existsSync(target)||JSON.stringify(inventory(target))!==serialized)throw error;
  }
  return {version,executable:path.join(target,relativeExecutable),cached:true};
}
