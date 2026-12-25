import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {containedPlainPath} from '../backup-service.mjs';
import {protectPrivatePathSync,writePrivateFileSync} from '../private-files.mjs';
import {openPrivateDatabase} from '../sqlite-store.mjs';
import {processIsAlive} from '../runtime-lock.mjs';

export const serviceDirectory=root=>containedPlainPath(root,path.join(root,'.local','memory-service'));
export function memoryMaintenanceActive(root){
 const journal=path.join(root,'.local','restore-journal.json');if(fs.existsSync(journal)){const value=JSON.parse(fs.readFileSync(containedPlainPath(root,journal),'utf8'));if(!value.committed&&!value.rolledBack)return true;}
 const file=path.join(serviceDirectory(root),'maintenance.json');if(!fs.existsSync(file))return false;
 const value=JSON.parse(fs.readFileSync(containedPlainPath(root,file),'utf8'));if(!Number.isSafeInteger(value.pid)||!value.id)throw new Error('记忆维护标记需要在终端检查。');
 if(processIsAlive(value.pid))return true;fs.unlinkSync(file);return false;
}
export function serviceIdentity(root){
 const file=containedPlainPath(root,path.join(root,'.local','databases','control.sqlite'));if(!fs.existsSync(file))throw new Error('请先在终端保存主人与主群设置。');
 const db=openPrivateDatabase(file,{readOnly:true});try{const value=JSON.parse(db.prepare("SELECT payload FROM settings WHERE key='identity'").get()?.payload||'{}');if(!/^[1-9]\d*$/.test(value.ownerId||'')||!/^[1-9]\d*$/.test(value.mainGroupId||''))throw new Error('本机主人尚未配置。');return value;}finally{db.close();}
}
export function prepareService(root){
 if(memoryMaintenanceActive(root))throw new Error('记忆资料正在维护或待终端完成回滚，未启动服务。');
 const identity=serviceIdentity(root),directory=serviceDirectory(root);fs.mkdirSync(directory,{recursive:true});protectPrivatePathSync(directory);const file=path.join(directory,'credentials.json');
 if(!fs.existsSync(file)){
  writePrivateFileSync(file,JSON.stringify({version:1,...identity,terminal:randomBytes(32).toString('hex')}));
 }
 const credentials=readServiceCredentials(root);if(credentials.ownerId!==identity.ownerId||credentials.mainGroupId!==identity.mainGroupId)throw new Error('记忆服务与当前主人绑定不同，请在终端检查；没有覆盖旧绑定。');
 return credentials;
}
export function readServiceCredentials(root){
 const file=containedPlainPath(root,path.join(serviceDirectory(root),'credentials.json'));
 if(!fs.existsSync(file))throw new Error('请先在终端完成本机记忆配对。');
 const value=JSON.parse(fs.readFileSync(file,'utf8'));
 if(value.version!==1||!/^[a-f0-9]{64}$/.test(value.terminal||''))throw new Error('本机记忆配对信息无效。');
 // Never reissue, use or overwrite old client fields that may be present on disk.
 return {version:value.version,ownerId:value.ownerId,mainGroupId:value.mainGroupId,terminal:value.terminal};
}
export function servicePipe(root){const id=createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex').slice(0,32);return process.platform==='win32'?'\\\\.\\pipe\\aichatroom-memory-'+id:path.join(serviceDirectory(root),'memory.sock');}
export function equalSecret(a,b){return typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));}
