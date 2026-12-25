import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startupEnvironment } from '../startup-environment.mjs';
import { protectPrivatePathSync, writePrivateFileSync } from '../private-files.mjs';
import { publicText } from '../providers/telemetry.mjs';
import { breakpoint, runNativeStart } from './native-start.mjs';
import { desktopRuntime } from './runtime.mjs';
const require = createRequire(import.meta.url);
const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(directory, '../..');
const localData = path.join(root, '.local');
const logFile = path.join(localData, 'desktop-launch.log');
const rawArgs = process.argv.slice(2);
const reportIndex = rawArgs.indexOf('--startup-report');
const reportName = reportIndex < 0 ? 'desktop-startup-last-error.txt' : rawArgs[reportIndex + 1];
const args = reportIndex < 0 ? rawArgs : rawArgs.filter((_, index) => index !== reportIndex && index !== reportIndex + 1);
const versionOnly = args.includes('--runtime-version');
const smoke = args.includes('--smoke');
let runtimeVersion = 'unknown';
let stderrTail = '';
let stderrBuffer = '';
let stderrBudget = 16_000;
let finished = false;
try {
  fs.mkdirSync(localData, { recursive: true, mode: 0o700 });
  protectPrivatePathSync(localData);
  if (!fs.existsSync(logFile)) writePrivateFileSync(logFile, '');
  else protectPrivatePathSync(logFile);
} catch { /* An unwritable log must still produce a console/WSH failure. */ }
const trace = message => {
  try {
    const line = `${new Date().toISOString()} [${process.pid}] ${publicText(String(message), 2000)}\n`;
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 64_000) fs.writeFileSync(logFile, '');
    fs.appendFileSync(logFile, line);
  } catch {}
};
function failure(detail, code, signal) {
  if (finished) return;
  finished = true;
  const hexadecimal = Number.isInteger(code) ? `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}` : 'unknown';
  const nativeDetail = stderrTail ? `\n运行时提示：${publicText(stderrTail, 1200)}` : '';
  const message = `栖羽终端未能正常启动。\n${detail}\nElectron：${runtimeVersion}\n退出码：${code ?? 'unknown'}（${hexadecimal}）${signal ? `；信号：${signal}` : ''}${nativeDetail}\n\n启动记录：${logFile}\n窗口初始化记录：${path.join(process.env.LOCALAPPDATA||root,'QiyuTerminal','Data','.local','desktop-boot.log')}\n\n启动器保留账号、路径预设与聊天资料。沙箱仍开启，本次启动已结束。`;
  trace(`startup failure version=${runtimeVersion} code=${code ?? 'unknown'} signal=${signal ?? 'null'} detail=${detail}`);
  if (typeof reportName === 'string' && /^desktop-startup-[a-z0-9_.-]{1,90}\.txt$/i.test(reportName)) {
    try { writePrivateFileSync(path.join(localData, reportName), Buffer.from('\uFEFF' + message, 'utf16le')); }
    catch { /* The console and WSH fallback retain the diagnostic location. */ }
  }
  console.error(message);
  // Large native NTSTATUS values must not be confused with success by WSH.
  process.exitCode = 1;
}
function stderrLine(line) {
  if (!line.trim() || stderrBudget <= 0) return;
  const safe = publicText(line, Math.min(stderrBudget, 2000));
  stderrBudget -= safe.length;
  stderrTail = safe;
  trace('electron stderr ' + safe);
}

trace(`launcher start mode=${versionOnly ? 'runtime-version' : smoke ? 'smoke' : 'desktop'}`);
try {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('需要 Node.js 24 或更新版本，请检查启动时使用的 Node 路径。');
  if (typeof reportName !== 'string' || !/^desktop-startup-[a-z0-9_.-]{1,90}\.txt$/i.test(reportName)) throw new Error('启动诊断文件名无效。');
  if (args.includes('--no-sandbox')) throw new Error('启动器不会使用关闭沙箱的参数。');
  const packageDir = path.dirname(require.resolve('electron/package.json'));
  // Resolve the installed binary without electron/index.js's implicit download.
  // A missing runtime is reported instead of installing software at startup.
  const runtime = desktopRuntime(packageDir);
  runtimeVersion = runtime.version;
  const executable = runtime.executable;
  trace(`runtime ready version=${runtimeVersion} location=${runtime.cached ? 'local-cache' : 'installed'} sandbox=enabled`);
  const result = await runNativeStart({
    root, env: startupEnvironment(process.env), trace, desktop: !versionOnly, allowRetry: !smoke,
    launch: (env, number) => new Promise(resolve => {
      stderrBudget = 16_000; stderrTail = ''; stderrBuffer = '';
      trace('creating native process attempt=' + number);
      const child = spawn(executable, versionOnly ? ['--version'] : [path.join(directory, 'main.mjs'), ...args], {
        // Hide only diagnostics; a GUI process's first BrowserWindow must be visible.
        cwd: root, env, windowsHide: versionOnly, stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', chunk => { if (versionOnly || smoke) process.stdout.write(chunk); });
      const captureTimer = setTimeout(() => { stderrBudget = 0; stderrBuffer = ''; }, 60_000);
      captureTimer.unref();
      child.stderr.on('data', chunk => {
        if (smoke) process.stderr.write(publicText(chunk.toString(), 4000));
        if (stderrBudget <= 0) return;
        stderrBuffer += chunk.toString();
        const lines = stderrBuffer.split(/\r?\n/); stderrBuffer = lines.pop() || '';
        for (const line of lines) stderrLine(line);
        if (stderrBuffer.length > 4000) { stderrLine(stderrBuffer); stderrBuffer = ''; }
      });
      child.once('spawn', () => trace(`electron spawned version=${runtimeVersion} pid=${child.pid} sandbox=enabled`));
      let error;
      child.once('error', reason => { error = reason; });
      child.once('close', (code, signal) => {
        clearTimeout(captureTimer); stderrLine(stderrBuffer);
        trace(`electron exited version=${runtimeVersion} attempt=${number} code=${code} signal=${signal}`);
        resolve({ code, signal, error });
      });
    }),
  });
  const { code, signal, error } = result;
  if (error) failure(error.code === 'ENOENT' ? '找不到本地 Electron 运行时。' : `无法创建桌面进程：${publicText(error.message, 500)}`, error.errno);
  else if (code !== 0 || signal) failure(breakpoint(code)
    ? (versionOnly ? 'Electron 版本探测异常（STATUS_BREAKPOINT），请单独核对窗口启动结果。' : 'Electron 进程异常（STATUS_BREAKPOINT），请按阶段核对窗口初始化记录。')
    : '桌面进程异常退出，请查看本机启动记录。', code, signal);
  else { finished = true; process.exitCode = 0; }
} catch (error) {
  failure(publicText(error.message, 1000), null);
}
