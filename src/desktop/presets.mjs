import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
import { loadConfig } from '../config.mjs';
import { serializeEnv } from '../env-file.mjs';
import { openPrivateDatabase } from '../sqlite-store.mjs';
import { acquireRuntimeLock } from '../runtime-lock.mjs';
import { protectPrivatePathSync, writePrivateFileSync } from '../private-files.mjs';
import {DEFAULT_SIDEBAR_WIDTH,sidebarWidth,validateSidebarWidth} from './layout-preferences.mjs';

const VERSION = 1;
const protectedDirectories = new Set();
const observed = new Map();
const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const numberId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const locations = root => {
  const absolute = path.resolve(root);
  const directory = path.join(absolute, '.local', 'desktop-presets');
  return { root: absolute, directory, environment: path.join(directory, 'environment.json'), preferences: path.join(directory, 'preferences.json') };
};

function rejectLinks(file) {
  let current = path.resolve(file);
  for (;;) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('本机预设路径不能包含目录联接或符号链接。');
    const parent = path.dirname(current); if (parent === current) return; current = parent;
  }
}

function privateWrite(file, content) {
  rejectLinks(file);
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!protectedDirectories.has(directory)) { protectPrivatePathSync(directory); protectedDirectories.add(directory); }
  // The staging file inherits the restricted directory ACL before any bytes.
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function parseEnvironment(content,check=true) {
  if (typeof content !== 'string' || content.length > 1024 * 1024 || content.includes('\0')) throw new Error('本机配置格式无效，未使用预设覆盖。');
  // parseEnv is intentionally permissive. Reject incomplete assignments rather
  // than treating a truncated file as an empty, new configuration.
  let at = 0;
  while (at < content.length) {
    while (at < content.length && /\s/.test(content[at])) at++;
    if (at === content.length) break;
    if (content[at] === '#') { while (at < content.length && content[at] !== '\n') at++; continue; }
    const assignment = /^(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=[ \t]*/.exec(content.slice(at));
    if (!assignment) throw new Error('本机配置包含不完整的设置，未使用预设覆盖。');
    at += assignment[0].length;
    if (["'", '"', '`'].includes(content[at])) {
      const end = content.indexOf(content[at], at + 1);
      if (end < 0) throw new Error('本机配置引号未闭合，未使用预设覆盖。');
      at = end + 1;
      while (at < content.length && /[ \t\r]/.test(content[at])) at++;
      if (at < content.length && !['#', '\n'].includes(content[at])) throw new Error('本机配置引号后的内容无效，未使用预设覆盖。');
    }
    while (at < content.length && content[at] !== '\n') at++;
  }
  const env = parseEnv(content);
  if(check)loadConfig(env);
  return env;
}

function identity(env) { return { ownerId: env.QQ_OWNER_ID?.trim() || '', groupId: env.QQ_GROUP_ID?.trim() || '' }; }
export function readDatabaseScope(root) {
  const file = path.join(root, '.local', 'databases', 'control.sqlite');
  if (!fs.existsSync(file)) return;
  const db = openPrivateDatabase(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get()) return;
    const row = db.prepare("SELECT payload FROM settings WHERE key='identity'").get();
    if (!row) return;
    let stored;
    try { stored = JSON.parse(row.payload); }
    catch { throw new Error('已有数据库的身份记录无效，已停止预设恢复和保存。'); }
    if(!/^[1-9]\d*$/.test(stored?.ownerId)||!/^[1-9]\d*$/.test(stored?.mainGroupId))throw Error('本机资料归属损坏。');
    return stored;
  } finally { db.close(); }
}

function assertDatabaseScope(root,scope){
 const stored=readDatabaseScope(root);
 if(stored&&(stored.ownerId!==scope.ownerId||stored.mainGroupId!==scope.groupId))throw Error('本机预设与已有数据库的主人或主群不一致，已停止恢复和保存。');
}
function environmentRecord(root, content, env) {
  return { schemaVersion: VERSION, applicationRoot: canonical(root), savedAt: new Date().toISOString(), scope: identity(env), sha256: digest(content), content };
}

function readEnvironmentRecord(loc) {
  rejectLinks(loc.environment);
  let value;
  try {
    if (fs.statSync(loc.environment).size > 8 * 1024 * 1024) throw new Error();
    value = JSON.parse(fs.readFileSync(loc.environment, 'utf8'));
  }
  catch { throw new Error('本机配置预设损坏，未恢复或覆盖任何配置。'); }
  if (!plain(value) || value.schemaVersion !== VERSION || value.applicationRoot !== canonical(loc.root) ||
      typeof value.content !== 'string' || value.sha256 !== digest(value.content) || !plain(value.scope)) throw new Error('本机配置预设不属于当前程序或校验失败，未恢复。');
  const env = parseEnvironment(value.content);
  const scope = identity(env);
  if (scope.ownerId !== value.scope.ownerId || scope.groupId !== value.scope.groupId) throw new Error('本机配置预设的账号归属不一致，未恢复。');
  assertDatabaseScope(loc.root, scope);
  return { value, env };
}

/** Main .env always wins. Only a missing file is restored, under the bridge lock. */
export function readPersistentEnv(root,{allowSealedView=false}={}) {
  const loc = locations(root), file = path.join(loc.root, '.env');
  rejectLinks(file);
  if (fs.existsSync(file)) {
    const content = fs.readFileSync(file, 'utf8'), env = parseEnvironment(content,!allowSealedView);
    const hash = digest(content);
    if (content.trim() && (observed.get(loc.root) !== hash || !fs.existsSync(loc.environment))) {
      try {if(allowSealedView)loadConfig(env);assertDatabaseScope(loc.root, identity(env))}
      catch(e){
        // Permit only the desktop's secondary ownership check. Never cache
        // an unmatched file or use it to replace the last known preset.
        if(allowSealedView)return env;
        throw e;
      }
      privateWrite(loc.environment, JSON.stringify(environmentRecord(loc.root, content, env)) + '\n');
      observed.set(loc.root, hash);
    }
    return env;
  }
  if (!fs.existsSync(loc.environment)) return {};
  const lock = acquireRuntimeLock(path.join(loc.root, '.local', 'bridge.lock'));
  try {
    // Another settings writer may have completed before we acquired the lock.
    if (fs.existsSync(file)) return readPersistentEnv(loc.root);
    const { value, env } = readEnvironmentRecord(loc);
    writePrivateFileSync(file, value.content);
    observed.set(loc.root, value.sha256);
    return env;
  } finally { lock.release(); }
}

/** Save confirmed local values and keep a private recovery copy, never a UI export. */
export function writePersistentEnv(root, env) {
  const loc = locations(root), file = path.join(loc.root, '.env');
  const content = serializeEnv(env), parsed = parseEnvironment(content);
  assertDatabaseScope(loc.root, identity(parsed));
  rejectLinks(file); rejectLinks(loc.environment);
  const previous = fs.existsSync(loc.environment) ? fs.readFileSync(loc.environment, 'utf8') : null;
  privateWrite(loc.environment, JSON.stringify(environmentRecord(loc.root, content, parsed)) + '\n');
  try { writePrivateFileSync(file, content); }
  catch (error) {
    if (previous === null) fs.unlinkSync(loc.environment); else privateWrite(loc.environment, previous);
    throw error;
  }
  observed.set(loc.root, digest(content));
}

const defaults = scope => ({ version: VERSION, ownerId: scope?.ownerId || '', groupId: scope?.groupId || '', selectedGroupId: null, groupTopics: {}, autoConnect: false,
  keepInBackground: true, groupSettingsId: null, groupWorkspaces: {}, backupDirectory: '', sidebarWidth: DEFAULT_SIDEBAR_WIDTH });
function preferenceFields(value) {
  value = { groupSettingsId: null, groupWorkspaces: {}, backupDirectory: '', ...value, sidebarWidth: sidebarWidth(value.sidebarWidth) };
  if (value.selectedGroupId !== null && !numberId(value.selectedGroupId)) throw new Error('预设群选择无效。');
  if (value.groupSettingsId !== null && !numberId(value.groupSettingsId)) throw new Error('群设置页面选择无效。');
  if (typeof value.autoConnect !== 'boolean' || typeof value.keepInBackground !== 'boolean' || !plain(value.groupTopics) || Object.keys(value.groupTopics).length > 200) throw new Error('本机界面预设格式无效。');
  for (const [group, topic] of Object.entries(value.groupTopics)) if (!numberId(group) || typeof topic !== 'string' || !/^[\w:-]{1,200}$/.test(topic)) throw new Error('预设话题关联无效。');
  const directory = value => typeof value === 'string' && value.length <= 4096 && !/[\r\n\0]/.test(value) && path.isAbsolute(value);
  if (!plain(value.groupWorkspaces) || Object.keys(value.groupWorkspaces).length > 200 || Object.entries(value.groupWorkspaces).some(([group, file]) => !numberId(group) || !directory(file))) throw new Error('已记住的群工作目录无效。');
  if (value.backupDirectory !== '' && !directory(value.backupDirectory)) throw new Error('已记住的备份目录无效。');
  if (Buffer.byteLength(JSON.stringify(value)) > 100 * 1024) throw new Error('界面预设内容过多，未覆盖原有设置。');
  return value;
}

/** No credentials or temporary process identifiers are returned by this API. */
export function readDesktopPreferences(root, scope = {}) {
  const loc = locations(root);
  if (!fs.existsSync(loc.preferences)) return defaults(scope);
  rejectLinks(loc.preferences);
  let value;
  try {
    if (fs.statSync(loc.preferences).size > 128 * 1024) throw new Error();
    value = JSON.parse(fs.readFileSync(loc.preferences, 'utf8'));
  }
  catch { throw new Error('本机界面预设损坏，请检查后重新保存。'); }
  if (!plain(value) || value.version !== VERSION || value.applicationRoot !== canonical(loc.root) || !numberId(value.ownerId) || !numberId(value.groupId)) throw new Error('本机界面预设版本或归属无效。');
  if (scope.ownerId !== undefined && scope.ownerId !== value.ownerId || scope.groupId !== undefined && scope.groupId !== value.groupId) return defaults(scope);
  assertDatabaseScope(loc.root, { ownerId: value.ownerId, groupId: value.groupId });
  return preferenceFields({ version: VERSION, ownerId: value.ownerId, groupId: value.groupId, selectedGroupId: value.selectedGroupId,
    groupTopics: value.groupTopics, autoConnect: value.autoConnect, keepInBackground: value.keepInBackground ?? true, groupSettingsId: value.groupSettingsId ?? null,
    groupWorkspaces: value.groupWorkspaces ?? {}, backupDirectory: value.backupDirectory ?? '', sidebarWidth: sidebarWidth(value.sidebarWidth) });
}

export function saveDesktopPreferences(root, patch, scope = {}) {
  if (!numberId(scope.ownerId) || !numberId(scope.groupId)) throw new Error('请先保存主人和主群，再保存界面预设。');
  if (!plain(patch) || Object.keys(patch).some(key => !['selectedGroupId', 'groupTopics', 'autoConnect', 'keepInBackground', 'groupSettingsId', 'groupWorkspaces', 'backupDirectory','sidebarWidth'].includes(key))) throw new Error('界面预设只接受群、话题、启动开关、托盘保活、已选择的目录和导航栏宽度。');
  if(Object.hasOwn(patch,'sidebarWidth'))validateSidebarWidth(patch.sidebarWidth);
  const loc = locations(root);
  assertDatabaseScope(loc.root, scope);
  const value = preferenceFields({ ...readDesktopPreferences(loc.root, scope), ...patch });
  privateWrite(loc.preferences, JSON.stringify({ ...value, applicationRoot: canonical(loc.root), savedAt: new Date().toISOString() }) + '\n');
  return value;
}
