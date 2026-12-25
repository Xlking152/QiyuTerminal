import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {nextPackedEntry,packedDshSource,DshNextArchive} from './dsh-next-runtime.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const packageEntry = ['node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'];

async function isFile(file) {
  try { return (await fs.stat(file)).isFile(); } catch { return false; }
}

function envValue(env, name) {
  const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

async function findInFolder(folder) {
  const packed=nextPackedEntry(folder);if(packed)return packed;
  const candidates = [path.join(folder, 'resources', 'app', ...packageEntry),
    path.join(folder, 'resources', 'app.asar.unpacked', ...packageEntry),
    path.join(folder, ...packageEntry), path.join(folder, 'lib', 'bin.js'), path.join(folder, 'bin.js')];
  for (const candidate of candidates) if (await isFile(candidate)) return candidate;
  return null;
}

async function runningNextExecutables() {
  try {
    // Only executable paths are read. Process arguments can contain secrets.
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique"],
    { timeout: 5000, windowsHide: true, maxBuffer: 8192 });
    return stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 20);
  } catch { return []; }
}

/** Locate NEXT's SDK source without running it; packed sources are prepared at launch. */
export async function findDshBin({ bin, env = process.env, cwd = projectRoot,
  platform = process.platform, desktopExecutables = runningNextExecutables } = {}) {
  const windows = platform === 'win32';
  const inspect = async candidate => {
    const packed=packedDshSource(candidate);
    if(packed){const archive=new DshNextArchive(packed.archive);try{return candidate;}finally{archive.close();}}
    let stat;
    try { stat = await fs.stat(candidate); } catch { return null; }
    if (stat.isDirectory()) return findInFolder(candidate);
    if (!stat.isFile()) return null;
    if (/^DSH NEXT\.exe$/i.test(path.basename(candidate))) return findInFolder(path.dirname(candidate));
    if (/^DSH Desktop\.exe$/i.test(path.basename(candidate))) throw new Error('已统一使用 DSH NEXT，请重新选择 NEXT 安装目录或 DSH NEXT.exe。');
    if (/\.(cmd|bat|ps1)$/i.test(candidate)) {
      return /^dsh\.(cmd|bat|ps1)$/i.test(path.basename(candidate)) ? findInFolder(path.dirname(candidate)) : null;
    }
    if (/\.[cm]?js$/i.test(candidate) || /\.exe$/i.test(candidate) || (!windows && !path.extname(candidate))) return candidate;
    return null;
  };
  if (bin != null && bin !== '') {
    if (typeof bin !== 'string' || !bin.trim() || /[\r\n\0"]/u.test(bin)) throw new Error('DSH_BIN 需要填写安装目录或程序文件路径，不能包含命令参数。');
    const command = bin.trim();
    if (path.isAbsolute(command) || /[\\/]/.test(command)) {
      const found = await inspect(path.resolve(cwd, command));
      if (found) return found;
    } else {
      for (const directory of (envValue(env, 'PATH') || '').split(windows ? ';' : path.delimiter)) {
        const folder = directory.trim().replace(/^"|"$/g, '');
        if (!folder || !path.isAbsolute(folder)) continue;
        for (const extension of windows && !path.extname(command) ? ['.exe', '.cmd', ''] : ['']) {
          const found = await inspect(path.join(folder, command + extension));
          if (found) return found;
        }
      }
    }
    throw new Error('DSH_BIN 指定的位置不存在或未找到 SDK；请选择 DSH NEXT 安装目录或 DSH NEXT.exe。');
  }

  const installations=[];
  for (const base of [envValue(env, 'LOCALAPPDATA') && path.join(envValue(env, 'LOCALAPPDATA'), 'Programs'), envValue(env, 'ProgramFiles')]) {
    if (base) installations.push(path.join(base,'DSH NEXT'));
  }
  for(const installation of installations){const found=await findInFolder(installation);if(found)return found;}
  if (windows) {
    for (const executable of await desktopExecutables()) {
      const found = await findInFolder(path.dirname(executable));
      if (found) return found;
    }
  }
  throw new Error('未找到 DSH NEXT 的 SDK。请在设置中选择 NEXT 安装目录或 DSH NEXT.exe；不会回退到旧 Desktop。');
}
