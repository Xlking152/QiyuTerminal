import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

async function isFile(file) {
  try { return (await fs.stat(file)).isFile(); } catch { return false; }
}

function envValue(env, name) {
  const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

async function findInFolder(folder, { windows }) {
  const name = windows ? 'agy.exe' : 'agy';
  for (const binFolder of [path.join(folder, 'bin'), folder]) {
    const direct = path.join(binFolder, name);
    if (await isFile(direct)) return { file: direct, args: [] };
  }
  return null;
}

/** Resolve one official Antigravity CLI (agy) launch command; never use a shell. */
export async function resolveAgyCommand({
  bin = 'agy',
  cwd,
  env = process.env,
  platform = process.platform,
  userHome = os.homedir(),
} = {}) {
  if (cwd != null) {
    try {
      if (!cwd || !(await fs.stat(cwd)).isDirectory()) throw new Error();
    } catch {
      throw new Error('AGY 工作目录不存在或不是文件夹，请检查项目设置中的工作目录。');
    }
  }
  const configured = typeof bin === 'string' && bin.trim() ? bin.trim() : (envValue(env, 'AGY_BIN') || 'agy').trim();
  if (!configured || /[\r\n\0"]/u.test(configured)) {
    throw new Error('AGY_BIN 需要填写安装目录或 agy 可执行文件路径，不能包含命令参数。');
  }
  const windows = platform === 'win32';
  const isDefault = /^agy(?:\.exe)?$/i.test(configured);
  const explicit = path.isAbsolute(configured) || /[\\/]/.test(configured);

  const inspect = async candidate => {
    if (!await isFile(candidate)) return null;
    if (windows && /\.(cmd|bat|ps1)$/i.test(candidate)) return null;
    return { file: candidate, args: [] };
  };

  if (explicit) {
    const candidate = path.resolve(cwd || process.cwd(), configured);
    let directory = false;
    try { directory = (await fs.stat(candidate)).isDirectory(); } catch {}
    if (directory) {
      const found = await findInFolder(candidate, { windows });
      if (found) return found;
    }
    const direct = await inspect(candidate);
    if (direct) return direct;
    throw new Error('AGY_BIN 指定的位置不存在或未找到 agy 可执行文件，请检查 Antigravity CLI 安装路径。');
  }

  const extensions = windows && !path.extname(configured) ? ['.exe', ''] : [''];
  for (const directory of (envValue(env, 'PATH') || '').split(windows ? ';' : path.delimiter)) {
    const folder = directory.trim().replace(/^"|"$/g, '');
    if (!folder || !path.isAbsolute(folder)) continue;
    for (const extension of extensions) {
      const found = await inspect(path.join(folder, configured + extension));
      if (found) return found;
    }
  }

  if (!isDefault) {
    throw new Error('未找到 AGY_BIN 配置的命令，请改填 agy 的完整可执行文件路径。');
  }

  if (windows) {
    const local = envValue(env, 'LOCALAPPDATA') || path.join(userHome, 'AppData', 'Local');
    const roots = [
      envValue(env, 'AGY_INSTALL_DIR'),
      path.join(local, 'agy', 'bin'),
      path.join(local, 'agy'),
      path.join(local, 'Programs', 'agy', 'bin'),
      path.join(local, 'Programs', 'Antigravity', 'bin'),
      path.join(userHome, '.local', 'bin'),
    ].filter(Boolean);
    for (const root of roots) {
      const found = await findInFolder(root, { windows });
      if (found) return found;
    }
  } else {
    const roots = [
      envValue(env, 'AGY_INSTALL_DIR'),
      path.join(userHome, '.local', 'bin'),
      '/usr/local/bin',
      '/opt/homebrew/bin',
    ].filter(Boolean);
    for (const root of roots) {
      const found = await findInFolder(root, { windows });
      if (found) return found;
    }
  }

  throw new Error('未找到本机 Antigravity CLI（agy）。请先在终端安装官方 CLI 并完成 agy login，或在 .env 中设置 AGY_BIN。');
}
