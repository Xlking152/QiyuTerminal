import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

async function isFile(file) {
  try { return (await fs.stat(file)).isFile(); } catch { return false; }
}

function envValue(env, name) {
  const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

async function npmLauncher(folder, nodeBin) {
  const entry = path.join(folder, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  return await isFile(entry) ? { file: nodeBin, args: [entry] } : null;
}

async function newestNative(folder, name) {
  let folders;
  try { folders = (await fs.readdir(folder, { withFileTypes: true })).filter(item => item.isDirectory()).slice(0, 100); }
  catch { return null; }
  const candidates = [];
  for (const child of folders) {
    const file = path.join(folder, child.name, name);
    try { const stat = await fs.stat(file); if (stat.isFile()) candidates.push({ file, time: stat.mtimeMs }); } catch {}
  }
  candidates.sort((a, b) => b.time - a.time || a.file.localeCompare(b.file));
  return candidates[0]?.file || null;
}

async function findInFolder(folder, { windows, nodeBin }) {
  const name = windows ? 'codex.exe' : 'codex';
  // Prefer the CLI under bin over the similarly named desktop application.
  for (const binFolder of [path.join(folder, 'bin'), folder]) {
    if (binFolder === folder && (await isFile(path.join(folder, 'resources', 'app.asar')))) continue;
    const direct = path.join(binFolder, name);
    if (await isFile(direct)) return { file: direct, args: [] };
    const native = await newestNative(binFolder, name);
    if (native) return { file: native, args: [] };
  }
  for (const entry of [path.join(folder, 'bin', 'codex.js'), path.join(folder, 'codex.js')]) {
    if (await isFile(entry)) return { file: nodeBin, args: [entry] };
  }
  return npmLauncher(folder, nodeBin);
}

/** Resolve one launch command before starting a process; never use a shell. */
export async function resolveCodexCommand({ bin = 'codex', cwd, env = process.env,
  platform = process.platform, nodeBin = process.execPath, userHome = os.homedir() } = {}) {
  try {
    if (!cwd || !(await fs.stat(cwd)).isDirectory()) throw new Error();
  } catch { throw new Error('Codex 工作目录不存在或不是文件夹，请检查项目设置中的工作项目目录。'); }
  if (typeof bin !== 'string' || !bin.trim() || /[\r\n\0"]/u.test(bin)) throw new Error('CODEX_BIN 需要填写安装目录或可执行文件路径，不能包含命令参数。');
  const command = bin.trim();
  const windows = platform === 'win32';
  const isDefault = /^codex(?:\.exe)?$/i.test(command);
  const explicit = path.isAbsolute(command) || /[\\/]/.test(command);
  const inspect = async candidate => {
    if (!await isFile(candidate)) return null;
    if (windows && /^codex\.exe$/i.test(path.basename(candidate)) &&
        await isFile(path.join(path.dirname(candidate), 'resources', 'app.asar'))) {
      return findInFolder(path.dirname(candidate), { windows, nodeBin });
    }
    if (/\.[cm]?js$/i.test(candidate)) return { file: nodeBin, args: [candidate] };
    if (windows && /\.(cmd|bat|ps1)$/i.test(candidate)) {
      return /^codex\.(cmd|bat|ps1)$/i.test(path.basename(candidate)) ? npmLauncher(path.dirname(candidate), nodeBin) : null;
    }
    return { file: candidate, args: [] };
  };
  if (explicit) {
    const candidate = path.resolve(cwd, command);
    let directory = false;
    try { directory = (await fs.stat(candidate)).isDirectory(); } catch {}
    if (directory) {
      const result = await findInFolder(candidate, { windows, nodeBin });
      if (result) return result;
    }
    // Selecting the desktop executable should find its bundled CLI, never start
    // the GUI with app-server arguments.
    if (windows && /^codex\.exe$/i.test(path.basename(candidate)) &&
        await isFile(path.join(path.dirname(candidate), 'resources', 'app.asar'))) {
      const result = await findInFolder(path.dirname(candidate), { windows, nodeBin });
      if (result) return result;
      throw new Error('所选 Codex 桌面程序旁未找到 CLI，请选择包含 codex.exe 的 bin 安装目录。');
    }
    const result = await inspect(candidate);
    if (result) return result;
    throw new Error('CODEX_BIN 指定的位置不存在或未找到 CLI；请选择安装目录、codex.exe 或官方 npm 包的 bin/codex.js。');
  }

  // Explorer does not inherit the extra PATH entries injected by Codex itself.
  // Inspect absolute PATH entries, then standard per-user installation roots.
  const extensions = windows && !path.extname(command) ? ['.exe', '.cmd', ''] : [''];
  for (const directory of (envValue(env, 'PATH') || '').split(windows ? ';' : path.delimiter)) {
    const folder = directory.trim().replace(/^"|"$/g, '');
    if (!folder || !path.isAbsolute(folder)) continue;
    for (const extension of extensions) {
      const result = await inspect(path.join(folder, command + extension));
      if (result) return result;
    }
  }
  if (!isDefault) throw new Error('未找到 CODEX_BIN 配置的命令，请改填它的完整可执行文件路径。');
  if (windows) {
    const local = envValue(env, 'LOCALAPPDATA') || path.join(userHome, 'AppData', 'Local');
    const roots = [envValue(env, 'CODEX_INSTALL_DIR'),
      path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'),
      path.join(local, 'OpenAI', 'Codex', 'bin'), path.join(userHome, '.local', 'bin')].filter(Boolean);
    for (const root of roots) {
      const result = await findInFolder(root, { windows, nodeBin });
      if (result) return result;
    }
    const npmFolders = [envValue(env, 'APPDATA') && path.join(envValue(env, 'APPDATA'), 'npm'),
      envValue(env, 'ProgramFiles') && path.join(envValue(env, 'ProgramFiles'), 'nodejs')].filter(Boolean);
    for (const folder of npmFolders) { const result = await npmLauncher(folder, nodeBin); if (result) return result; }
  }
  throw new Error('未找到本机 Codex CLI。请在设置中选择安装目录或 codex.exe，也可在 .env 的 CODEX_BIN 中填写完整路径。');
}
