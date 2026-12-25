import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { protectPrivatePathSync } from '../private-files.mjs';
import {packedDshSource,DshNextArchive} from '../providers/dsh-next-runtime.mjs';

const roles = ['codex', 'dsh'];
const protectedDirectories = new Set();
const location = root => path.join(path.resolve(root), '.local', 'desktop-presets', 'runtime-paths.json');
const canonical = root => process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
const setting = (settings, role) => String(settings?.[`${role}Bin`] || '').trim();
const validPath = value => typeof value === 'string' && value.length <= 32_768 && path.isAbsolute(value) && !/[\r\n\0]/.test(value);

function rejectLinks(file) {
  let current = path.resolve(file);
  for (;;) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('程序位置缓存路径不能包含目录联接或符号链接。');
    const parent = path.dirname(current); if (parent === current) return; current = parent;
  }
}

/** Display cache only. Launch permissions and runtime choices still come from .env. */
export function readRuntimePaths(root, settings) {
  const result = {};
  try {
    const file = location(root); rejectLinks(file);
    if (!fs.existsSync(file) || fs.statSync(file).size > 128 * 1024) return result;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value?.version !== 1 || value.applicationRoot !== canonical(root) || !value.roles || typeof value.roles !== 'object') return result;
    for (const role of roles) {
      const row = value.roles[role];
      if (row?.setting !== setting(settings, role) || !validPath(row.path)) continue;
      let exists = false;
      try {
        const packed=role==='dsh'?packedDshSource(row.path):null;
        if(packed){const archive=new DshNextArchive(packed.archive);archive.close();exists=true;}
        else exists = fs.statSync(row.path).isFile();
      } catch {}
      result[role] = { ok: exists, path: row.path, detail: exists
        ? '已恢复上次确认的程序位置；打开终端会自动复核，不需要重新选择。'
        : '已记住上次位置，但该文件已变化；自动查找会重新检查。' };
    }
  } catch { /* A corrupt display cache cannot replace or erase saved settings. */ }
  return result;
}

export function saveRuntimePaths(root, settings, reports) {
  const value = { version: 1, applicationRoot: canonical(root), roles: {} };
  for (const role of roles) {
    const report = reports?.[role];
    if (report?.ok === true && validPath(report.path)) value.roles[role] = {
      setting: setting(settings, role), path: report.path, checkedAt: new Date().toISOString(),
    };
  }
  const file = location(root); rejectLinks(file);
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!protectedDirectories.has(directory)) { protectPrivatePathSync(directory); protectedDirectories.add(directory); }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
