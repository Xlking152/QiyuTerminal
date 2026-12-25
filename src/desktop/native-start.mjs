import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const key = 'QIYU_NATIVE_START_ID';
const signature = id => 'qiyu/native-start/1 ' + id + '\n';

// The launcher owns a single-use ticket. The very first module of main.mjs
// must consume it before ANY application import can start a service.
// An absent, changed or inaccessible ticket is never evidence for retry.
function ticketPath(root, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw Error('无效的启动标记');
  const local = path.resolve(root, '.local');
  const stat = fs.lstatSync(local);
  if (stat.isSymbolicLink() || !stat.isDirectory() ||
      fs.realpathSync.native(local) !== path.join(fs.realpathSync.native(root), '.local')) {
    throw Error('启动标记目录不可用');
  }
  return path.join(local, 'native-start-' + id + '.pending');
}

function check(file, id) {
  const stat = fs.lstatSync(file, { bigint: true });
  const value = signature(id);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n ||
      stat.size !== BigInt(value.length) || fs.readFileSync(file, 'utf8') !== value) {
    throw Error('启动标记已变化');
  }
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs].join('/');
}

function arm(root) {
  const id = randomBytes(16).toString('hex');
  const file = ticketPath(root, id);
  fs.writeFileSync(file, signature(id), { mode: 0o600, flag: 'wx' });
  const identity = check(file, id);
  return { id, release() {
    try {
      if (file !== ticketPath(root, id) || check(file, id) !== identity) return false;
      fs.unlinkSync(file);
      return true;
    } catch { return false; }
  } };
}

export function claimNativeStart(root, env = process.env) {
  const id = env[key];
  delete env[key];
  if (id === undefined) return;
  const file = ticketPath(root, id);
  check(file, id);
  fs.unlinkSync(file);
  return true;
}

export function breakpoint(code) {
  return code === 2147483651 || code === -2147483645;
}

export async function runNativeStart({ root, env, launch, trace, desktop, allowRetry = true, platform = process.platform, delay = wait }) {
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== key));
  if (!desktop || platform !== 'win32') return launch(clean, 1);
  let token;
  try { token = arm(root); }
  catch { trace('start marker unavailable, recovery disabled'); return launch(clean, 1); }
  let first, pending;
  try { first = await launch({ ...clean, [key]: token.id }, 1); }
  finally { pending = token.release(); }
  if (!allowRetry || !pending || first.signal || first.error || !breakpoint(first.code)) return first;
  trace('pre-entry STATUS_BREAKPOINT code=' + first.code + ' marker=pending retry=1 delay=1200ms');
  await delay(1200);
  return launch(clean, 2);
}
