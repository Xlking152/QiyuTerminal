import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute=promisify(execFile);
const root=fileURLToPath(new URL('../',import.meta.url));
export function findMediaBinary(name,configured) {
  const executable=name+(process.platform==='win32'?'.exe':'');
  const candidates=configured?[configured]:[path.join(root,'.local','media-tools','ffmpeg',executable),
    ...(process.env.PATH||'').split(path.delimiter).filter(Boolean).map(directory=>path.join(directory,executable))];
  return candidates.find(file=>{try{return path.isAbsolute(file)&&!/[\r\n\0]/.test(file)&&fs.lstatSync(file).isFile()&&!fs.lstatSync(file).isSymbolicLink();}catch{return false;}});
}
export function mediaChildEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key])=>['PATH','SYSTEMROOT','WINDIR','TEMP','TMP','USERPROFILE','LOCALAPPDATA'].includes(key.toUpperCase())));
}
export async function runLocalMedia(file,args,{maxBuffer=8*1024**2,timeout=20000}={}) {
  return execute(file,args,{windowsHide:true,shell:false,encoding:'buffer',maxBuffer,timeout,env:mediaChildEnvironment()});
}
