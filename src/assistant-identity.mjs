import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { protectPrivatePathSync, writePrivateFileSync } from './private-files.mjs';

const ROLES = ['codex', 'dsh'];
const DEFAULTS = { codex: 'Codex', dsh: 'DSH NEXT' };
const IMAGE_EXT = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp' };
const storeFile = root => path.join(root, '.local', 'assistant-identities.json');
const assetRoot = root => path.join(root, '.local', 'assistant-identities', 'portraits');
const normalizeName = value => {
  if (typeof value !== 'string') throw new Error('助手显示名必须是文字。');
  const name = value.trim().replace(/\s+/g, ' ');
  if (!name || name.length > 24 || /[\r\n\0]/.test(name)) throw new Error('助手显示名需为 1–24 个字符，不能包含换行。');
  return name;
};
const imageInfo = bytes => {
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { extension: 'png', mime: 'image/png' };
  if (bytes[0] === 255 && bytes[1] === 216) return { extension: 'jpg', mime: 'image/jpeg' };
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return { extension: 'webp', mime: 'image/webp' };
  return null;
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inside = (base, target) => {
  const relative = path.relative(path.resolve(base), path.resolve(target));
  return Boolean(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
const publicPortrait = (root, role, portrait) => portrait ? {
  url: `qqportrait://${role}/${portrait.hash}`,
  hash: portrait.hash,
  mediaId: portrait.mediaId || null,
  updatedAt: portrait.updatedAt || null,
} : null;

export function readAssistantIdentities(root) {
  let value = {};
  try { value = JSON.parse(fs.readFileSync(storeFile(root), 'utf8')); } catch {}
  return Object.fromEntries(ROLES.map(role => {
    const row = value && typeof value === 'object' && value[role] && typeof value[role] === 'object' ? value[role] : {};
    let name = DEFAULTS[role];
    try { name = normalizeName(row.name || name); } catch {}
    const portrait = row.portrait && typeof row.portrait === 'object' && typeof row.portrait.file === 'string' &&
      typeof row.portrait.hash === 'string' && /^[a-f0-9]{64}$/.test(row.portrait.hash) ? {
        file: row.portrait.file, hash: row.portrait.hash, mime: row.portrait.mime, size: row.portrait.size,
        mediaId: row.portrait.mediaId || null, updatedAt: row.portrait.updatedAt || null,
      } : null;
    return [role, { name, portrait }];
  }));
}

export function assistantIdentityInfo(root) {
  const identities = readAssistantIdentities(root);
  return Object.fromEntries(ROLES.map(role => {
    const portrait = identities[role].portrait;
    const portraitExists = portrait && fs.existsSync(path.join(assetRoot(root), portrait.file));
    return [role, { name: identities[role].name, portrait: portraitExists ? publicPortrait(root, role, portrait) : null }];
  }));
}

export function saveAssistantIdentity(root, { role, name }) {
  if (!ROLES.includes(role)) throw new Error('助手角色无效。');
  const next = normalizeName(name);
  const current = readAssistantIdentities(root);
  for (const other of ROLES) if (other !== role && current[other].name === next) throw new Error('两位助手的显示名不能相同。');
  current[role] = { ...current[role], name: next };
  fs.mkdirSync(path.dirname(storeFile(root)), { recursive: true, mode: 0o700 });
  protectPrivatePathSync(path.dirname(storeFile(root)));
  writePrivateFileSync(storeFile(root), JSON.stringify({ version: 1, ...current }) + '\n');
  return assistantIdentityInfo(root);
}

export function importAssistantPortrait(root, { role, sourceFile }) {
  if (!ROLES.includes(role) || typeof sourceFile !== 'string' || !path.isAbsolute(sourceFile)) throw new Error('立绘角色或图片路径无效。');
  const stat = fs.lstatSync(sourceFile);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 16 || stat.size > 8 * 1024 * 1024) throw new Error('立绘需为不超过 8 MiB 的普通图片文件。');
  const bytes = fs.readFileSync(sourceFile);
  const info = imageInfo(bytes);
  if (!info) throw new Error('立绘只支持 PNG、JPEG 或 WebP。');
  const hash = digest(bytes), file = hash + '.' + info.extension;
  const directory = assetRoot(root);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  protectPrivatePathSync(directory);
  const target = path.join(directory, file);
  if (!fs.existsSync(target)) writePrivateFileSync(target, bytes);
  return { file, hash, mime: info.mime, size: bytes.length, extension: info.extension };
}

export function setAssistantPortrait(root, { role, portrait }) {
  if (!ROLES.includes(role)) throw new Error('助手角色无效。');
  if (!portrait || typeof portrait.file !== 'string' || typeof portrait.hash !== 'string' || !/^[a-f0-9]{64}$/.test(portrait.hash)) throw new Error('立绘记录无效。');
  const source = path.join(assetRoot(root), portrait.file);
  if (!inside(assetRoot(root), source) || !fs.existsSync(source)) throw new Error('立绘文件不存在。');
  if (digest(fs.readFileSync(source)) !== portrait.hash) throw new Error('立绘文件校验失败。');
  const current = readAssistantIdentities(root);
  current[role] = { ...current[role], portrait: {
    file: portrait.file, hash: portrait.hash, mime: portrait.mime, size: portrait.size,
    mediaId: portrait.mediaId || null, updatedAt: portrait.updatedAt || Date.now(),
  } };
  fs.mkdirSync(path.dirname(storeFile(root)), { recursive: true, mode: 0o700 });
  protectPrivatePathSync(path.dirname(storeFile(root)));
  writePrivateFileSync(storeFile(root), JSON.stringify({ version: 1, ...current }) + '\n');
  return assistantIdentityInfo(root);
}

export function removeAssistantPortrait(root, role) {
  if (!ROLES.includes(role)) throw new Error('助手角色无效。');
  const current = readAssistantIdentities(root);
  current[role] = { ...current[role], portrait: null };
  writePrivateFileSync(storeFile(root), JSON.stringify({ version: 1, ...current }) + '\n');
  return assistantIdentityInfo(root);
}

export function assistantPortraitBytes(root, role, hash) {
  if (!ROLES.includes(role) || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('立绘不存在。');
  const row = readAssistantIdentities(root)[role].portrait;
  if (!row || row.hash !== hash) throw new Error('立绘已变化。');
  const file = path.join(assetRoot(root), row.file);
  if (!inside(assetRoot(root), file)) throw new Error('立绘路径无效。');
  const bytes = fs.readFileSync(file);
  if (digest(bytes) !== hash) throw new Error('立绘文件校验失败。');
  return { bytes, mime: row.mime || 'image/png' };
}


const changesFile = root => path.join(root, '.local', 'assistant-identity-changes.json');
export function readIdentityChanges(root) {
  try {
    const value = JSON.parse(fs.readFileSync(changesFile(root), 'utf8'));
    return Array.isArray(value?.changes) ? value.changes.filter(row => ROLES.includes(row?.role) && row.status === 'pending') : [];
  } catch { return []; }
}
function writeIdentityChanges(root, changes) {
  fs.mkdirSync(path.dirname(changesFile(root)), { recursive: true, mode: 0o700 });
  protectPrivatePathSync(path.dirname(changesFile(root)));
  writePrivateFileSync(changesFile(root), JSON.stringify({ version: 1, changes }) + '\n');
}
export function addIdentityChange(root, change) {
  if (!ROLES.includes(change?.role)) throw new Error('身份候选角色无效。');
  const name = change.name ? normalizeName(change.name) : '';
  if (!name && !change.avatarMediaId && !change.portraitMediaId) throw new Error('身份候选至少需要名字或图片。');
  const changes = readIdentityChanges(root);
  const value = { id: 'identity-' + digest([change.role, name, change.avatarMediaId || '', change.portraitMediaId || '', Date.now()].join(':')).slice(0, 20),
    role: change.role, name, avatarMediaId: change.avatarMediaId || null, portraitMediaId: change.portraitMediaId || null,
    visualBrief: String(change.visualBrief || '').slice(0, 500), sourceIds: [...new Set((change.sourceIds || []).filter(id => typeof id === 'string'))].slice(0, 20),
    status: 'pending', createdAt: Date.now() };
  writeIdentityChanges(root, [...changes, value]);
  return value;
}
export function removeIdentityChange(root, id) {
  const changes = readIdentityChanges(root);
  const found = changes.find(row => row.id === id);
  if (!found) throw new Error('身份候选不存在或已处理。');
  writeIdentityChanges(root, changes.filter(row => row.id !== id));
  return found;
}
export const ASSISTANT_IDENTITY_ROLES = ROLES;
