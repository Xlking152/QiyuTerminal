import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const processInstance = randomBytes(16).toString('hex');
const ownStartTimes = new WeakMap();
const timestamp = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  const calendar = value.slice(0, 19);
  const normalized = Date.parse(calendar + '.000Z');
  if (!Number.isFinite(normalized) || new Date(normalized).toISOString().slice(0, 19) !== calendar) return NaN;
  return Date.parse(value);
};
const CLOCK_TOLERANCE_MS = 1000;

export function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** Read process identity only; no account, command line or environment is returned. */
export function inspectRuntimeProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform !== 'win32') return null;
  const allowed = new Set(['systemroot', 'windir', 'comspec', 'path', 'pathext', 'temp', 'tmp']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => allowed.has(name.toLowerCase()) && typeof value === 'string'));
  env.AICHATROOM_LOCK_PID = String(pid);
  const script = String.raw`$ErrorActionPreference='Stop'
$taskLockPid=[int]$env:AICHATROOM_LOCK_PID
$taskLockProcess=Get-CimInstance Win32_Process -Filter ('ProcessId = '+$taskLockPid)
if($null -eq $taskLockProcess){exit 1}
[Console]::Out.Write($taskLockProcess.CreationDate.ToUniversalTime().ToString('o'))`;
  try {
    const value = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 4000, maxBuffer: 1024,
    }).trim();
    const started = timestamp(value);
    return Number.isFinite(started) ? { pid, startedAt: new Date(started).toISOString() } : null;
  } catch { return null; }
}

function processStart(inspector, pid) {
  if (!inspector) return NaN;
  try {
    const value = inspector(pid);
    return value?.pid === pid ? timestamp(value.startedAt) : NaN;
  } catch { return NaN; }
}

function reusedOwner(current, inspector, at) {
  if (!Number.isFinite(at) || at < 0 || current.pid === process.pid && current.ownerInstance === processInstance) return false;
  const created = timestamp(current.createdAt);
  if (!Number.isFinite(created) || created < 0 || created > at + CLOCK_TOLERANCE_MS) return false;
  const started = processStart(inspector, current.pid);
  if (!Number.isFinite(started) || started < 0 || started > at + CLOCK_TOLERANCE_MS) return false;
  if (current.ownerStartedAt !== undefined) {
    const ownerStarted = timestamp(current.ownerStartedAt);
    if (!Number.isFinite(ownerStarted) || ownerStarted < 0 || ownerStarted > created + CLOCK_TOLERANCE_MS || started === ownerStarted) return false;
  }
  return started > created;
}

/** A project-local lock shared by the desktop terminal and CLI bridge. */
export function acquireRuntimeLock(file, { pid = process.pid, isAlive = processIsAlive,
  inspectProcess = isAlive === processIsAlive ? inspectRuntimeProcess : null, now = Date.now } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('中转进程编号无效。');
  if (inspectProcess !== null && typeof inspectProcess !== 'function') throw new Error('中转进程身份检查器无效。');
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const at = now();
  if (!Number.isFinite(at) || at < 0) throw new Error('中转锁时间无效。');
  const entry = { pid, nonce: randomBytes(16).toString('hex'), createdAt: new Date(at).toISOString(), ownerInstance: processInstance };
  if (pid === process.pid && inspectProcess) {
    if (!ownStartTimes.has(inspectProcess)) ownStartTimes.set(inspectProcess, processStart(inspectProcess, pid));
    const ownStarted = ownStartTimes.get(inspectProcess);
    if (Number.isFinite(ownStarted) && ownStarted >= 0 && ownStarted <= at + CLOCK_TOLERANCE_MS) entry.ownerStartedAt = new Date(ownStarted).toISOString();
  }
  const write = () => fs.writeFileSync(target, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
  const guard = `${target}.reap`;
  const holdGuard = () => {
    try { return fs.openSync(guard, 'wx', 0o600); }
    catch { throw new Error('另一个终端正在检查中转进程，请稍后再试。'); }
  };
  const releaseGuard = descriptor => { fs.closeSync(descriptor); try { fs.unlinkSync(guard); } catch {} };
  const descriptor = holdGuard();
  try {
    try { write(); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let current;
      let snapshot;
      try { snapshot = fs.readFileSync(target, 'utf8'); current = JSON.parse(snapshot); }
      catch { throw new Error('中转锁记录异常，请先确认没有其它中转程序运行。'); }
      if (!current || !Number.isSafeInteger(current.pid) || current.pid <= 0 ||
          isAlive(current.pid) && !reusedOwner(current, inspectProcess, now())) {
        throw new Error('已有中转进程正在运行。请先停止其它命令行或桌面终端，避免重复回复。');
      }
      // Even while holding the reaper lock, an older launcher or manual repair
      // could have replaced this file. Never remove another owner's new nonce.
      let latest;
      try { latest = fs.readFileSync(target, 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (latest !== undefined && latest !== snapshot) throw new Error('中转锁状态已变化，请稍后再试。');
      if (latest !== undefined) fs.unlinkSync(target);
      try { write(); } catch { throw new Error('另一个中转进程已先启动，请不要重复启动。'); }
    }
  } finally { releaseGuard(descriptor); }
  let released = false;
  return {
    file: target,
    release() {
      if (released) return false;
      let descriptor;
      try {
        descriptor = holdGuard();
        const current = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (current.pid !== entry.pid || current.nonce !== entry.nonce) return false;
        fs.unlinkSync(target);
        released = true;
        return true;
      } catch { return false; }
      finally { if (descriptor !== undefined) releaseGuard(descriptor); }
    },
  };
}
