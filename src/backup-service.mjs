import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { backup } from 'node:sqlite';
import { openPrivateDatabase } from './sqlite-store.mjs';
import { acquireRuntimeLock } from './runtime-lock.mjs';
import { protectPrivatePathSync, writePrivateFileSync } from './private-files.mjs';

const FORMAT = 'aichatroom-backup';
const validRelative = value => typeof value === 'string' && value.length < 1500 && !value.includes('\\') && !value.includes(':') &&
  !value.split('/').some(part => !part || part === '.' || part === '..') &&
  (/^\.local\/databases\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.sqlite$/.test(value) ||
    /^\.local\/media\/[1-9]\d*\/(?:permanent|temporary)\/(?:image|video|audio|file)\/\d{4}-\d{2}\/[a-zA-Z0-9_.-]+$/.test(value) ||
    /^\.local\/private-media\/(?:codex|dsh)-[a-f0-9]{24}\/[1-9]\d*\/permanent\/(?:image|video|audio|file)\/\d{4}-\d{2}\/[a-zA-Z0-9_.-]+$/.test(value) ||
    /^\.local\/codex-terminal\/(?:(?:sessions|archived_sessions)\/(?:[a-zA-Z0-9_-]+\/)*rollout-[a-zA-Z0-9_.-]+\.jsonl|session_index\.jsonl|state_\d+\.sqlite)$/.test(value) ||
    /^\.local\/dsh\/native-sessions\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:json|jsonl)$/.test(value) ||
    /^记忆资料\/(?:Codex|DSH)\/记忆\.sqlite$/.test(value) || value === 'backup-config.json');

/** Reject links at every ancestor before reading, creating or deleting owned paths. */
export function containedPlainPath(root, target, { allowRoot = false } = {}) {
  const base = path.resolve(root), resolved = path.resolve(target), relative = path.relative(base, resolved);
  if ((!allowRoot && !relative) || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('资料路径超出允许目录。');
  let current = resolved;
  for (;;) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('资料路径不能包含目录联接或符号链接。');
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
  return resolved;
}

export function managedMediaPath(root, groupId, mediaPath) {
  if (!/^[1-9]\d*$/.test(String(groupId || '')) || typeof mediaPath !== 'string' || !mediaPath) throw new Error('媒体路径或接收群无效。');
  const target = path.isAbsolute(mediaPath) ? mediaPath : path.resolve(root, mediaPath);
  const relative = path.relative(path.resolve(root), target).split(path.sep).join('/');
  if (!validRelative(relative) || !relative.startsWith(`.local/media/${groupId}/`)) throw new Error('媒体路径不属于接收群。');
  return containedPlainPath(root, target);
}

async function hashFile(file) {
  const digest = createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) digest.update(bytes);
  return digest.digest('hex');
}
function filesUnder(root, directory, predicate) {
  if (!fs.existsSync(directory)) return [];
  containedPlainPath(root, directory);
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = containedPlainPath(root, path.join(directory, entry.name));
    if (entry.isSymbolicLink()) throw new Error('备份目录不能包含目录联接或符号链接。');
    if (entry.isDirectory()) result.push(...filesUnder(root, file, predicate));
    else if (entry.isFile() && predicate(file)) result.push(file);
  }
  return result;
}
function safeConfig(config = {}) {
  const result = { version: 1, transport: ['onebot', 'official'].includes(config.transport) ? config.transport : 'onebot' };
  for (const key of ['workspace', 'projectName']) if (typeof config[key] === 'string') result[key] = config[key];
  if (Number.isFinite(config.timeoutMs)) result.timeoutMs = config.timeoutMs;
  result.onebot = {};
  for (const key of ['ownerId', 'groupId']) if (/^[1-9]\d*$/.test(String(config.onebot?.[key] || ''))) result.onebot[key] = String(config.onebot[key]);
  result.onebot.assistantIds = Object.fromEntries(['codex', 'dsh'].filter(role => /^[1-9]\d*$/.test(String(config.onebot?.assistantIds?.[role] || ''))).map(role => [role, String(config.onebot.assistantIds[role])]));
  if (Number.isSafeInteger(config.onebot?.discussionRounds)) result.onebot.discussionRounds = config.onebot.discussionRounds;
  result.onebot.bots = {};
  for (const role of ['codex', 'dsh']) {
    try {
      const endpoint = new URL(config.onebot?.bots?.[role]?.endpoint);
      if (['ws:', 'wss:'].includes(endpoint.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) &&
        !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash) result.onebot.bots[role] = { endpoint: endpoint.href };
    } catch { /* Credentials and arbitrary endpoints are never restoration inputs. */ }
  }
  for (const role of ['codex', 'dsh']) {
    result[role] = {};
    for (const key of ['bin', 'model', 'reasoningEffort']) if (typeof config[role]?.[key] === 'string') result[role][key] = config[role][key];
  }
  return result;
}
function databaseCheck(file) {
  const db = openPrivateDatabase(file, { readOnly: true });
  try {
    if (Object.values(db.prepare('PRAGMA quick_check').get() || {})[0] !== 'ok' || db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('备份数据库完整性检查失败。');
    const hasRecords = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get());
    return { records: hasRecords ? Number(db.prepare('SELECT COUNT(*) AS n FROM records').get().n) : 0 };
  } finally { db.close(); }
}
async function checkMediaLinks(root) {
  const file=path.join(root,'.local','databases','control.sqlite');
  const indexes=[...(fs.existsSync(file)?[file]:[]),...filesUnder(root,path.join(root,'.local','databases','private'),f=>f.endsWith('.sqlite'))];
  let indexedMedia=0,linkedMedia=0;
  for(const index of indexes){const db=openPrivateDatabase(index,{readOnly:true});try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_records'").get())continue;
    for(const row of db.prepare('SELECT payload FROM media_records').iterate()){
      const media=JSON.parse(row.payload);indexedMedia++;
      if(!media.path||media.status!=='downloaded')continue;
      let target;
      if(media.channel==='private'){
        const namespace=path.basename(index,'.sqlite'),relative=String(media.path).replaceAll('\\','/');
        if(!validRelative(relative)||!relative.startsWith('.local/private-media/'+namespace+'/'))throw new Error('私聊媒体索引范围不一致。');
        target=containedPlainPath(root,path.resolve(root,relative));
      }else target=managedMediaPath(root,media.groupId,media.path);
      if(!fs.existsSync(target)||!fs.statSync(target).isFile()||(Number.isSafeInteger(media.size)&&fs.statSync(target).size!==media.size))throw new Error('备份媒体索引与文件不一致。');
      if(media.hash&&await hashFile(target)!==media.hash)throw new Error('备份媒体内容与索引哈希不一致。');linkedMedia++;
    }
  }finally{db.close();}}
  return {indexedMedia,linkedMedia};
}

function sanitizeDatabaseCopy(file, relative) {
  const db = openPrivateDatabase(file);
  try {
    const has = table => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
    // Keep receiver-relative paths portable; runtime absolute provider paths
    // must never send a restored session back to the original media tree.
    const portable = value => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value.attachments)) for (const attachment of value.attachments) if (attachment && typeof attachment === 'object') delete attachment.localPath;
      for (const child of Object.values(value)) if (child && typeof child === 'object') {
        if (Array.isArray(child)) child.forEach(portable); else portable(child);
      }
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      if (relative === '.local/databases/control.sqlite' && has('settings')) db.exec("DELETE FROM settings WHERE key NOT IN ('identity','externalPaused','lastCleanupAt')");
      if(has('desktop_memory_sessions'))for(const row of db.prepare('SELECT id,payload FROM desktop_memory_sessions').all()){const value=JSON.parse(row.payload);delete value.ticket;delete value.ticketExpiresAt;value.blocked=true;value.blockedReason='恢复资料后请新开Codex对话；客户端旧历史没有被抹除。';db.prepare('UPDATE desktop_memory_sessions SET payload=? WHERE id=?').run(JSON.stringify(value),row.id);}
      if(has('desktop_memory_share_previews'))db.exec('DELETE FROM desktop_memory_share_previews');
      if(has('desktop_memory_sources'))db.exec("DELETE FROM desktop_memory_sources WHERE json_extract(payload,'$.retained')=0");
      if(has('role_library_state'))for(const row of db.prepare('SELECT id,payload FROM role_library_state').all()){const value=JSON.parse(row.payload);delete value.desktopRead;delete value.qqRead;value.restoredContextRequiresRefresh=true;db.prepare('UPDATE role_library_state SET payload=? WHERE id=?').run(JSON.stringify(value),row.id);}
      if (has('qq_history_sync')) db.exec('DELETE FROM qq_history_sync');
      if(has('durable_conversations'))for(const row of db.prepare('SELECT id,payload FROM durable_conversations').all()){
        const value=JSON.parse(row.payload);value.status='retired';value.reason='备份恢复使旧上下文失效';
        db.prepare("UPDATE durable_conversations SET status='retired',payload=? WHERE id=?").run(JSON.stringify(value),row.id);
      }
      if (has('records')) for (const row of db.prepare('SELECT project_id,kind,id,payload FROM records').all()) {
        const value = JSON.parse(row.payload); portable(value);
        db.prepare('UPDATE records SET payload=? WHERE project_id=? AND kind=? AND id=?').run(JSON.stringify(value), row.project_id, row.kind, row.id);
      }
      if (has('projects')) for (const row of db.prepare('SELECT project_id,snapshot FROM projects').all()) {
        const value = JSON.parse(row.snapshot); portable(value);
        // Restoring data does not resume a native process or inherit live work.
        const reset = room => {
          if (!room) return;
          room.sessions = { casual: {}, work: {} }; room.discussionSessions = {};
          room.cursors = { casual: { codex: 0, dsh: 0 }, work: { codex: 0, dsh: 0 } };
          room.discussionCursors = { codex: 0, dsh: 0 }; room.contextVersions = {};
        };
        reset(value.onebot); for (const room of Object.values(value.onebot?.topicStates || {})) reset(room);
        db.prepare('UPDATE projects SET snapshot=? WHERE project_id=?').run(JSON.stringify(value), row.project_id);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
}

/** Offline coherent snapshot. Terminal-owned native sessions only; never auth/config/logs. */
export async function createDataBackup({ root, destination, config = {}, now = Date.now } = {}) {
  root = path.resolve(root || config.projectRoot || '');
  if (!root || !fs.statSync(root).isDirectory()) throw new Error('备份来源目录无效。');
  const id = `${new Date(typeof now === 'function' ? now() : now).toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
  const directory = destination ? path.resolve(destination) : path.join(root, '.local', 'backups', id);
  containedPlainPath(path.dirname(directory), directory);
  if (fs.existsSync(directory)) throw new Error('备份目标已存在，未覆盖任何资料。');
  const lock = acquireRuntimeLock(path.join(root, '.local', 'bridge.lock'));
  try {
    const sourceFiles = filesUnder(root, path.join(root, '.local', 'databases'), file => file.endsWith('.sqlite'));
    for (const role of ['Codex', 'DSH']) {
      const file = containedPlainPath(root, path.join(root, '记忆资料', role, '记忆.sqlite'));
      if (fs.existsSync(file)) sourceFiles.push(file);
    }
    sourceFiles.push(...filesUnder(root, path.join(root, '.local', 'media'), () => true));
    sourceFiles.push(...filesUnder(root,path.join(root,'.local','private-media'),()=>true));
    for(const relative of ['.local/codex-terminal','.local/dsh/native-sessions'])sourceFiles.push(...filesUnder(root,path.join(root,relative),file=>validRelative(path.relative(root,file).split(path.sep).join('/'))));
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); protectPrivatePathSync(directory);
    const manifest = { format: FORMAT, version: 1, id, createdAt: new Date(typeof now === 'function' ? now() : now).toISOString(),
      appVersion: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
      status: 'building', features:['gpt-role-library-v2','native-import-ledger','role-scoped-provenance'],files: [], exclusions: ['.env', '登录凭据', '模型账号目录', '桌面预设', '原生客户端历史'], counts: { databases: 0, mediaFiles: 0, records: 0 } };
    writePrivateFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
    for (const source of sourceFiles.sort()) {
      const relative = path.relative(root, source).split(path.sep).join('/');
      if (!validRelative(relative)) throw new Error('备份发现不属于受管资料的文件。');
      const target = containedPlainPath(directory, path.join(directory, ...relative.split('/')));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      if (relative.endsWith('.sqlite')) {
        const db = openPrivateDatabase(source, { readOnly: true });
        try { await backup(db, target); } finally { db.close(); }
        if(!relative.startsWith('.local/codex-terminal/'))sanitizeDatabaseCopy(target, relative);
        manifest.counts.databases++; manifest.counts.records += databaseCheck(target).records;
      } else { fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL); manifest.counts.mediaFiles++; }
      manifest.files.push({ path: relative, bytes: fs.statSync(target).size, sha256: await hashFile(target) });
    }
    const configFile = path.join(directory, 'backup-config.json');
    writePrivateFileSync(configFile, JSON.stringify(safeConfig(config), null, 2));
    manifest.files.push({ path: 'backup-config.json', bytes: fs.statSync(configFile).size, sha256: await hashFile(configFile) });
    manifest.counts = { ...manifest.counts, ...await checkMediaLinks(directory) };
    manifest.status = 'complete';
    writePrivateFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
    return { id, directory, manifestFile: path.join(directory, 'manifest.json'), counts: manifest.counts, verified: true };
  } finally { lock.release(); }
}

export async function verifyDataBackup({ backupDir } = {}) {
  const directory = path.resolve(backupDir || '');
  containedPlainPath(path.dirname(directory), directory);
  const manifestFile = containedPlainPath(directory, path.join(directory, 'manifest.json'));
  if (fs.statSync(manifestFile).size > 16 * 1024 * 1024) throw new Error('备份清单超出允许大小。');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (manifest.format !== FORMAT || manifest.version !== 1 || manifest.status !== 'complete' || !Array.isArray(manifest.files) || manifest.files.length > 100000) throw new Error('备份清单格式或版本无效。');
  const seen = new Set(); let databases = 0, mediaFiles = 0, records = 0;
  for (const row of manifest.files) {
    if (!validRelative(row.path) || seen.has(row.path.toLowerCase()) || !Number.isSafeInteger(row.bytes) || row.bytes < 0 || !/^[a-f0-9]{64}$/.test(row.sha256)) throw new Error('备份清单文件路径或校验值无效。');
    seen.add(row.path.toLowerCase());
    const file = containedPlainPath(directory, path.join(directory, ...row.path.split('/')));
    if (!fs.statSync(file).isFile() || fs.statSync(file).size !== row.bytes || await hashFile(file) !== row.sha256) throw new Error('备份文件缺失或完整性校验失败。');
    if (row.path.endsWith('.sqlite')) { databases++; records += databaseCheck(file).records; }
    else if (row.path.startsWith('.local/media/')) mediaFiles++;
  }
  if (!seen.has('backup-config.json')) throw new Error('备份缺少恢复配置。');
  return { manifest, verified: true, counts: { databases, mediaFiles, records, ...await checkMediaLinks(directory) } };
}

/** Restore solely into a new isolated directory; never merge or replace a live root. */
export async function restoreDataBackup({ backupDir, destination, liveRoot } = {}) {
  if (typeof destination !== 'string' || !path.isAbsolute(destination)) throw new Error('隔离恢复需要新的绝对目标目录。');
  const directory = path.resolve(destination), source = path.resolve(backupDir || '');
  containedPlainPath(path.dirname(directory), directory);
  if (fs.existsSync(directory)) throw new Error('恢复目标已存在，不能覆盖现用资料。');
  const overlaps = base => { const relative = path.relative(path.resolve(base), directory); return !relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };
  if (overlaps(source) || liveRoot && overlaps(liveRoot)) throw new Error('恢复目标必须位于备份和现用程序目录之外。');
  const verification = await verifyDataBackup({ backupDir: source });
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); protectPrivatePathSync(directory);
  for (const row of verification.manifest.files) {
    const target = containedPlainPath(directory, path.join(directory, ...row.path.split('/')));
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(containedPlainPath(source, path.join(source, ...row.path.split('/'))), target, fs.constants.COPYFILE_EXCL);
  }
  writePrivateFileSync(path.join(directory, 'manifest.json'), JSON.stringify(verification.manifest, null, 2));
  const restored = await verifyDataBackup({ backupDir: directory });
  writePrivateFileSync(path.join(directory, 'restore-result.json'), JSON.stringify({ version: 1, verified: true, restoredAt: new Date().toISOString(), counts: restored.counts }, null, 2));
  return { directory, verified: true, counts: restored.counts, configFile: path.join(directory, 'backup-config.json') };
}
