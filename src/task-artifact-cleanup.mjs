import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const sha = value => createHash('sha256').update(value).digest('hex');
const forbidden = /^(?:\.git|\.local|\.env(?:\..*)?|node_modules|记忆资料|credentials?|auth\.json)$/i;
const privateExtension = /\.(?:sqlite(?:-wal|-shm)?|db|pem|key|pfx|p12|cmd|bat|ps1|vbs)$/i;
const limit = 64 * 1024 * 1024;
const equalPath = (a,b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Only individual files below the explicitly associated workspace. */
function plainFile(workspace, value) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f]/.test(value)) throw new Error('文件路径无效。');
  const root = path.resolve(workspace), file = path.resolve(root,value), relative = path.relative(root,file);
  if (!relative || relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative) || relative.includes(':') ||
    relative.split(/[\\/]/).some(part=>forbidden.test(part)) || privateExtension.test(file)) throw new Error('不属于可清理的普通产物。');
  let ancestor = file;
  for (;;) {
    if (fs.lstatSync(ancestor).isSymbolicLink()) throw new Error('不清理符号链接或目录联接。');
    const parent = path.dirname(ancestor); if (parent === ancestor) break; ancestor = parent;
  }
  if (!equalPath(fs.realpathSync(file),file) || !equalPath(fs.realpathSync(root),root)) throw new Error('实际路径与项目不一致。');
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('不清理目录、共享链接或超过64MB的文件。');
  return {file,stat};
}
function fingerprint(workspace, value) {
  const {file,stat} = plainFile(workspace,value);
  return { path: file, bytes:stat.size, sha256:sha(fs.readFileSync(file)) };
}

/** Capture only paths explicitly reported as created, never tool diffs/text. */
export function captureTaskArtifacts(task, workspace) {
  const created = new Set();
  for (const event of task.events || []) if (event.type === 'file') {
    for (const change of event.changes || []) if (['add','added','create','created'].includes(String(change.kind).toLowerCase())) created.add(change.path);
  }
  let budget = limit;
  return [...created].slice(0,40).flatMap(file=>{try{
    const {stat} = plainFile(workspace,file); if(stat.size>budget)return [];
    const ref=fingerprint(workspace,file); budget-=ref.bytes; return [ref];
  }catch{return [];}});
}
const key = (workspace,file) => path.resolve(workspace,file).toLowerCase();
export function cleanupCandidates(logs, allLogs, tasks, workspace) {
  const selected = new Set(logs.map(row=>row.taskId));
  const otherPaths = new Set(allLogs.filter(row=>!selected.has(row.taskId)).flatMap(row=>(row.artifacts || []).map(file=>key(workspace,file.path))));
  for (const task of tasks || []) for (const event of task.events || []) if(event.type==='file') {
    for(const change of event.changes || [])if(typeof change.path==='string')otherPaths.add(key(workspace,change.path));
  }
  const files = new Map(); let skipped = 0;
  for(const row of logs)for(const ref of row.artifacts || []) {
    try {
      if(files.size>=100)throw new Error('单次最多清理100个文件。');
      if(otherPaths.has(key(workspace,ref.path)))throw new Error('仍被其它任务引用。');
      const current=fingerprint(workspace,ref.path);
      if(current.sha256!==ref.sha256 || current.bytes!==ref.bytes)throw new Error('产物在清理记录后已改变。');
      files.set(key(workspace,current.path),{...current,id:sha(current.path+'\0'+current.sha256).slice(0,32)});
    }catch { skipped++; }
  }
  return {files:[...files.values()],skipped};
}

export function removeConfirmedArtifact(workspace, expected) {
  const current=fingerprint(workspace,expected.path);
  if(current.sha256!==expected.sha256 || current.bytes!==expected.bytes)throw new Error('选中的产物内容已改变，未删除，请重新预览。');
  // Target has just been resolved, checked inside the workspace and verified as
  // a plain single file. No recursive delete or path inferred from its name.
  fs.unlinkSync(current.path);
}
