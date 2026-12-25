import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { acquireRuntimeLock, processIsAlive } from './runtime-lock.mjs';
import { protectPrivatePathSync, writePrivateFileSync } from './private-files.mjs';

const APP_DIRECTORY = '聊天工具';
const JOURNAL_DIRECTORY = '.layout-migration';
const DIRS = new Set(['src', 'test', 'node_modules', 'docs', '.local']);
const FILES = new Set(['.env', '.env.example', '.gitignore', 'README.md', 'desktop.vbs', 'cleanup-legacy.ps1']);
const allowed = name => DIRS.has(name) || FILES.has(name) || /^[^\\/]+\.cmd$/i.test(name) || /^package[^\\/]*\.json$/i.test(name);
const digest = text => createHash('sha256').update(text).digest('hex');
const exists = file => { try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };

function noLinks(file) {
  let current = path.resolve(file);
  while (true) {
    if (exists(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('迁移路径包含符号链接或目录联接，已停止。');
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
}
function child(root, name) {
  if (!name || name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name)) throw new Error('迁移条目名称无效。');
  const target = path.resolve(root, name);
  if (path.dirname(target) !== root) throw new Error('迁移目标超出指定目录。');
  noLinks(target); return target;
}
function roots(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('迁移需要明确的绝对根目录。');
  const root = path.resolve(input); noLinks(root);
  if (!fs.statSync(root).isDirectory()) throw new Error('迁移根目录不存在。');
  return { root, target: child(root, APP_DIRECTORY), journal: child(root, JOURNAL_DIRECTORY) };
}
function inventory(directory) {
  const files = [];
  const visit = file => {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error('迁移内容包含符号链接或目录联接，已停止。');
    if (stat.isDirectory()) for (const item of fs.readdirSync(file)) visit(child(file, item));
    else if (stat.isFile()) files.push(file);
    else throw new Error('迁移内容包含不支持的特殊文件。');
  };
  visit(directory); return files;
}
function assertInactive(files) {
  for (const file of files.filter(file => path.basename(file) === 'bridge.lock')) {
    let lock;
    try { lock = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('中转锁记录异常，请先检查运行状态。'); }
    if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0 || processIsAlive(lock.pid)) throw new Error('中转进程仍在运行，请先停止再整理目录。');
  }
}
function sqliteFiles(files) {
  return files.filter(file => {
    if (!/\.(?:sqlite3?|db)$/i.test(file)) return false;
    const descriptor = fs.openSync(file, 'r');
    try { const header = Buffer.alloc(16); return fs.readSync(descriptor, header, 0, 16, 0) === 16 && header.toString() === 'SQLite format 3\u0000'; }
    finally { fs.closeSync(descriptor); }
  });
}
function assertDatabasesClosed(files) {
  const databases = sqliteFiles(files);
  if (process.platform === 'win32' && databases.length) {
    const lockFiles = databases.flatMap(file => [file, file + '-wal', file + '-shm'].filter(exists));
    const script = String.raw`
$ErrorActionPreference = 'Stop'
$layoutFiles = ConvertFrom-Json -InputObject ([Environment]::GetEnvironmentVariable('AICHATROOM_LAYOUT_DATABASES'))
foreach ($layoutFile in $layoutFiles) {
  $layoutStream = [System.IO.File]::Open($layoutFile, 'Open', 'ReadWrite', 'None')
  $layoutStream.Dispose()
}`;
    try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, AICHATROOM_LAYOUT_DATABASES: JSON.stringify(lockFiles) },
      windowsHide: true, stdio: 'ignore', timeout: 20_000,
    }); } catch { throw new Error('数据库仍被程序打开或无法独占访问，请关闭终端后重试。'); }
  } else for (const file of databases) {
    let db;
    try { db = new DatabaseSync(file); db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK;'); }
    catch { throw new Error('数据库仍有活动事务，请关闭终端后重试。'); }
    finally { db?.close(); }
  }
  return databases.length;
}
function manifestFile(base) { return child(base.journal, 'manifest.json'); }
function saveManifest(base, manifest) {
  manifest.updatedAt = new Date().toISOString();
  writePrivateFileSync(manifestFile(base), JSON.stringify(manifest, null, 2) + '\n');
}
function generatedFiles() {
  return {
    'QiyuTerminal.cmd': '@echo off\r\nchcp 65001 >nul\r\nwscript.exe "%~dp0聊天工具\\desktop.vbs"\r\n',
    '.gitignore': '聊天工具/.local/\n聊天工具/.env\n聊天工具/记忆资料/\n聊天工具/node_modules/\n.layout-migration/\n',
  };
}
function validateManifest(base, manifest) {
  if (![1,2].includes(manifest?.version) || manifest.root !== base.root || manifest.target !== base.target || !Array.isArray(manifest.entries) || !Array.isArray(manifest.generated)) throw new Error('迁移记录与此根目录不匹配。');
  const names = new Set();
  for (const entry of manifest.entries) {
    if (!allowed(entry.name) || names.has(entry.name) || !['file', 'directory'].includes(entry.kind) || !['pending', 'moved', 'restored'].includes(entry.state)) throw new Error('迁移记录中的条目无效。');
    names.add(entry.name); child(base.root, entry.name); child(base.target, entry.name);
  }
  const generatedNames = new Set();
  for (const item of manifest.generated) {
    if (!(manifest.version===1 ? ['desktop.cmd','start.cmd','.gitignore'].includes(item.name) : Object.hasOwn(generatedFiles(),item.name)) || generatedNames.has(item.name) || !/^[a-f0-9]{64}$/.test(item.hash)) throw new Error('生成入口的迁移记录无效。');
    generatedNames.add(item.name);
  }
}
function reconcileInterruptedMoves(base, manifest) {
  if (manifest.status === 'rolling-back') for (const entry of manifest.entries.filter(entry => entry.state === 'moved')) {
    if (exists(child(base.root, entry.name)) && !exists(child(base.target, entry.name))) entry.state = 'restored';
  }
  for (const entry of manifest.entries.filter(entry => entry.state === 'pending')) {
    const original = child(base.root, entry.name), moved = child(base.target, entry.name);
    if (!exists(original) && exists(moved)) entry.state = 'moved';
    else if (exists(original) && exists(moved)) throw new Error('中断迁移的原位置与目标均有内容，已拒绝覆盖。');
    else if (!exists(original) && !exists(moved)) throw new Error('中断迁移的条目缺失，请人工检查迁移记录。');
  }
}
function publicResult(base, manifest) { return { root: base.root, target: base.target, manifestFile: manifestFile(base), status: manifest.status, moved: manifest.entries.filter(entry => entry.state === 'moved').length, restored: manifest.entries.filter(entry => entry.state === 'restored').length }; }

/** Read-only preflight: does not create folders, migrate data, or launch providers. */
export function planLayoutMigration(input) {
  const base = roots(input);
  if (exists(manifestFile(base))) throw new Error('此目录已有迁移记录，请先检查现有记录或执行回滚。');
  if (exists(base.target)) throw new Error('聊天工具目标目录已存在，迁移不会覆盖现有内容。');
  const names = fs.readdirSync(base.root).filter(allowed);
  if (!names.includes('src') || !names.includes('package.json')) throw new Error('根目录中未找到聊天程序源码与 package.json。');
  const entries = names.map(name => {
    const source = child(base.root, name), target = child(base.target, name), stat = fs.lstatSync(source);
    if (DIRS.has(name) !== stat.isDirectory()) throw new Error('程序条目类型与预期不符。');
    return { name, source, target, kind: stat.isDirectory() ? 'directory' : 'file' };
  }).sort((a, b) => (a.name === '.local') - (b.name === '.local') || (b.name === 'src') - (a.name === 'src') || a.name.localeCompare(b.name));
  const files = entries.flatMap(entry => entry.kind === 'directory' ? inventory(entry.source) : [entry.source]);
  assertInactive(files); const databaseCount = assertDatabasesClosed(files);
  for (const name of Object.keys(generatedFiles())) if (exists(child(base.root, name)) && !names.includes(name)) throw new Error('根入口与非程序文件冲突。');
  return { ...base, entries, databaseCount, preserved: ['workspace', 'AGENTS.md', '整体说明.md', '待做项.md'] };
}

function rollbackMoves(base, manifest, rename) {
  validateManifest(base, manifest);
  const generated = new Map(manifest.generated.map(item => [item.name, item]));
  // Complete all conflict checks before moving or removing even one item.
  for (const item of manifest.generated) {
    const file = child(base.root, item.name);
    if (exists(file) && (!fs.lstatSync(file).isFile() || digest(fs.readFileSync(file)) !== item.hash)) throw new Error('根入口或忽略规则已被修改，回滚不会覆盖它们。');
  }
  for (const entry of manifest.entries.filter(entry => entry.state === 'moved')) {
    const original = child(base.root, entry.name), moved = child(base.target, entry.name);
    if (exists(original) && !generated.has(entry.name)) throw new Error('原位置已有内容，回滚不会覆盖。');
    if (!exists(moved)) throw new Error('迁移后的程序条目缺失，请人工检查迁移记录。');
    if (fs.lstatSync(moved).isDirectory()) inventory(moved);
  }
  manifest.status = 'rolling-back'; saveManifest(base, manifest);
  for (const item of manifest.generated) {
    const file = child(base.root, item.name); if (exists(file)) fs.unlinkSync(file);
  }
  manifest.generated = []; saveManifest(base, manifest);
  for (const entry of [...manifest.entries].reverse().filter(entry => entry.state === 'moved')) {
    const original = child(base.root, entry.name), moved = child(base.target, entry.name);
    if (exists(original)) throw new Error('回滚过程中原位置出现冲突，已停止。');
    rename(moved, original); entry.state = 'restored'; saveManifest(base, manifest);
  }
  if (exists(base.target) && fs.readdirSync(base.target).length === 0) fs.rmdirSync(base.target);
  manifest.status = 'rolled-back'; saveManifest(base, manifest); return publicResult(base, manifest);
}

/** Explicit filesystem relocation only. No model, QQ, package install, or schema migration. */
export function migrateLayout(input, { renameSync = fs.renameSync } = {}) {
  const plan = planLayoutMigration(input), base = roots(input);
  fs.mkdirSync(base.journal, { recursive: true }); protectPrivatePathSync(base.journal);
  const guardPath = child(base.journal, 'operation.lock');
  const operation = acquireRuntimeLock(guardPath);
  let bridge, bridgeNonce;
  const manifest = { version: 2, id: randomUUID(), root: base.root, target: base.target, status: 'preparing',
    startedAt: new Date().toISOString(), entries: plan.entries.map(entry => ({ name: entry.name, kind: entry.kind, state: 'pending' })), generated: [] };
  try {
    const local = child(base.root, '.local');
    if (!exists(local)) { fs.mkdirSync(local); protectPrivatePathSync(local); manifest.entries.push({ name: '.local', kind: 'directory', state: 'pending' }); }
    bridge = acquireRuntimeLock(child(local, 'bridge.lock')); bridgeNonce = JSON.parse(fs.readFileSync(bridge.file, 'utf8')).nonce;
    saveManifest(base, manifest); fs.mkdirSync(base.target);
    manifest.status = 'moving'; saveManifest(base, manifest);
    for (const entry of manifest.entries) {
      const source = child(base.root, entry.name), target = child(base.target, entry.name);
      if (exists(target)) throw new Error('迁移目标出现冲突，已停止。');
      if (entry.kind === 'directory') inventory(source);
      renameSync(source, target); entry.state = 'moved'; saveManifest(base, manifest);
    }
    for (const [name, content] of Object.entries(generatedFiles())) {
      const file = child(base.root, name);
      if (exists(file)) throw new Error('生成根入口时发现冲突，已停止。');
      const item = { name, hash: digest(content) }; manifest.generated.push(item);
      saveManifest(base, manifest);
      fs.writeFileSync(file, content, { flag: 'wx', mode: 0o644 }); saveManifest(base, manifest);
    }
    manifest.status = 'complete'; saveManifest(base, manifest); return publicResult(base, manifest);
  } catch (error) {
    manifest.status = 'failed';
    try { saveManifest(base, manifest); rollbackMoves(base, manifest, renameSync); }
    catch { manifest.status = 'rollback-blocked'; try { saveManifest(base, manifest); } catch {} }
    const wrapped = new Error(`目录迁移失败；${manifest.status === 'rolled-back' ? '已回滚完成的移动' : '部分回滚受阻，原文件不会被覆盖，请检查私有迁移记录'}。${error.message}`);
    wrapped.cause = error; wrapped.migration = publicResult(base, manifest); throw wrapped;
  } finally {
    if (bridgeNonce) for (const local of [path.join(base.root, '.local'), path.join(base.target, '.local')]) {
      const lock = path.join(local, 'bridge.lock');
      try { noLinks(lock); const value = JSON.parse(fs.readFileSync(lock, 'utf8')); if (value.pid === process.pid && value.nonce === bridgeNonce) fs.unlinkSync(lock); } catch {}
    }
    operation.release();
  }
}

/** Restore moved entries; changed root files and all other conflicts fail closed. */
export function rollbackLayout(input, { renameSync = fs.renameSync } = {}) {
  const base = roots(input); noLinks(manifestFile(base));
  const manifest = JSON.parse(fs.readFileSync(manifestFile(base), 'utf8')); validateManifest(base, manifest);
  if (manifest.status === 'rolled-back') return publicResult(base, manifest);
  reconcileInterruptedMoves(base, manifest);
  const movedFiles = manifest.entries.filter(entry => entry.state === 'moved').flatMap(entry => {
    const file = child(base.target, entry.name); return exists(file) ? entry.kind === 'directory' ? inventory(file) : [file] : [];
  });
  assertInactive(movedFiles); assertDatabasesClosed(movedFiles);
  const operation = acquireRuntimeLock(child(base.journal, 'operation.lock'));
  try { return rollbackMoves(base, manifest, renameSync); }
  finally { operation.release(); }
}
