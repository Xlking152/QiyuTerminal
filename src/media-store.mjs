import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { protectPrivatePathSync } from './private-files.mjs';
import { isProxyFakeAddress, resolveRealMediaAddresses } from './public-media-dns.mjs';
import { oneBotMediaType, qqStickerInfo, safeMediaSegment, marketStickerUrl } from './qq-stickers.mjs';

// Resource locators remain in the private media index, never in model input,
// transcript exports or renderer records.
export function publicMediaRecord(record = {}) {
  const { fetchSource, localPath, ...safe } = record;
  return safe;
}
const mediaFilename = (data, type) => {
  let value = String(data?.name || data?.file || type);
  if (/^https?:\/\//i.test(value)) { try { value = new URL(value).pathname; } catch { value = type; } }
  return path.basename(value.split(/[?#]/)[0]).replace(/[\u0000-\u001f]/g, '').slice(0, 180) || type;
};

const DAY = 86_400_000;
const SUFFIXES = ['qq.com', 'qq.com.cn', 'qpic.cn', 'qlogo.cn', 'gtimg.cn'];
const MAX_BYTES = { image: 12 * 1024 ** 2, audio: 24 * 1024 ** 2, video: 64 * 1024 ** 2, file: 32 * 1024 ** 2 };
export class MediaError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
export function validateMediaUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new MediaError('unavailable', '附件没有可用的下载地址。'); }
  const hostname = url.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
    url.port && !['80', '443'].includes(url.port) ||
    !SUFFIXES.some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`))) {
    throw new MediaError('unavailable', '附件下载地址未通过 QQ 媒体地址检查。');
  }
  return url;
}
export function isPublicAddress(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && [0, 168].includes(b)) &&
      !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && [18, 19].includes(b));
  }
  // Only global-unicast IPv6. This also rejects mapped/private IPv4 forms.
  return isIP(address) === 6 && /^[23][0-9a-f]{0,3}:/i.test(address) && !/^2001:db8:/i.test(address);
}

/** Resolve and pin every redirect hop; never forward QQ tokens or caller headers. */
export async function downloadQqMedia(value, { maxBytes, timeoutMs = 20_000, maxRedirects = 3 } = {}) {
  const deadline = Date.now() + timeoutMs;
  async function attempt(target, redirects) {
    const url = validateMediaUrl(target);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new MediaError('failed', '附件下载超时。');
    let dnsTimer;
    let addresses;
    try { addresses = await Promise.race([
      lookup(url.hostname, { all: true }),
      new Promise((_, reject) => { dnsTimer = setTimeout(() => reject(new MediaError('failed', '附件地址解析超时。')), remaining); dnsTimer.unref?.(); }),
    ]); } finally { clearTimeout(dnsTimer); }
    if (addresses.some(item => isProxyFakeAddress(item.address))) {
      try { addresses = await resolveRealMediaAddresses(url.hostname, { deadline, isPublic: isPublicAddress }); }
      catch { throw new MediaError('unavailable', '代理DNS返回虚拟地址，安全解析真实公网地址失败；未连接虚拟地址或内网。'); }
    }
    if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw new MediaError('unavailable', '附件地址指向受限网络，已停止下载。');
    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const request = transport.get(url, { headers: { Accept: '*/*', 'Accept-Encoding': 'identity' },
        lookup: (hostname, options, callback) => {
          if (options?.all) callback(null, addresses);
          else { const chosen = addresses.find(item => !options?.family || item.family === options.family) || addresses[0]; callback(null, chosen.address, chosen.family); }
        },
      }, response => {
        const status = response.statusCode;
        if ([301, 302, 303, 307, 308].includes(status)) {
          response.resume();
          if (redirects >= maxRedirects || !response.headers.location) return reject(new MediaError('failed', '附件下载重定向过多。'));
          let next; try { next = new URL(response.headers.location, url).href; } catch { return reject(new MediaError('failed', '附件重定向地址无效。')); }
          attempt(next, redirects + 1).then(resolve, reject); return;
        }
        if (status < 200 || status >= 300) { response.resume(); return reject(new MediaError(status === 404 || status === 410 ? 'expired' : 'failed', '附件链接已失效或下载失败。')); }
        if (Number(response.headers['content-length']) > maxBytes) { response.destroy(); return reject(new MediaError('too_large', '附件超过本机下载大小上限。')); }
        const chunks = []; let size = 0;
        response.on('data', chunk => { size += chunk.length; if (size > maxBytes) { response.destroy(); reject(new MediaError('too_large', '附件超过本机下载大小上限。')); } else chunks.push(chunk); });
        response.on('error', () => reject(new MediaError('failed', '附件下载中断。')));
        response.on('end', () => resolve({ bytes: Buffer.concat(chunks), mimeType: String(response.headers['content-type'] || '').split(';')[0].slice(0, 100) }));
      });
      const timer = setTimeout(() => request.destroy(new MediaError('failed', '附件下载超时。')), Math.max(1, deadline - Date.now())); timer.unref?.();
      request.on('close', () => clearTimeout(timer));
      request.on('error', error => reject(error instanceof MediaError ? error : new MediaError('failed', '附件下载连接失败。')));
    });
  }
  return attempt(value, 0);
}

function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return ['png', 'image/png'];
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['jpg', 'image/jpeg'];
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return ['gif', 'image/gif'];
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return ['webp', 'image/webp'];
  return null;
}

export class MediaStore {
  constructor({ root, mediaRoot, mainGroupId, now = Date.now, download = downloadQqMedia, protect = protectPrivatePathSync } = {}) {
    if (!/^[1-9]\d*$/.test(String(mainGroupId || ''))) throw new Error('媒体存储需要明确的三人主群配置。');
    this.root = path.resolve(root); this.mediaRoot = path.resolve(mediaRoot || path.join(this.root, '.local', 'media'));
    if (!this.mediaRoot.startsWith(`${this.root}${path.sep}`)) throw new Error('媒体目录必须位于程序数据目录内。');
    Object.assign(this, { mainGroupId: String(mainGroupId), now, download, protect });
  }
  storeDerived(bytes, { groupId, messageId, timestamp, type = 'file', filename = '资料.txt', mimeType = 'text/plain', extension = 'txt' }) {
    bytes = Buffer.from(bytes); groupId = String(groupId);
    if (!/^[1-9]\d*$/.test(groupId) || !MAX_BYTES[type] || !/^(txt|png|jpg|webp|gif|mp4|wav)$/.test(extension) || !bytes.length || bytes.length > MAX_BYTES[type]) throw new MediaError('failed', '解析产物未通过受管媒体检查。');
    if (type === 'image' && !imageFormat(bytes)) throw new MediaError('failed', '抽帧产物不是可用图片。');
    const createdAt = Number.isFinite(timestamp) ? timestamp : this.now(), expiresAt = groupId === this.mainGroupId ? null : createdAt + 30 * DAY;
    if (expiresAt !== null && expiresAt <= this.now()) throw new MediaError('expired', '原消息已到期，不能保存解析产物。');
    const directory = path.join(this.mediaRoot, groupId, expiresAt === null ? 'permanent' : 'temporary', type, new Date(createdAt).toISOString().slice(0,7));
    let ancestor = this.root;
    for (const part of path.relative(this.root, directory).split(path.sep)) { ancestor = path.join(ancestor, part); if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink()) throw new MediaError('failed', '解析产物目录包含链接。'); }
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); this.protect(this.mediaRoot);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const file = path.join(directory, `derived-${String(messageId).replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,40)}-${hash.slice(0,16)}.${extension}`);
    if (!fs.existsSync(file)) { fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 }); this.protect(file); fs.writeFileSync(file, bytes); }
    return { id: randomUUID(), groupId, messageId: String(messageId), type, createdAt, expiresAt, filename,
      status: 'downloaded', readStatus: 'unread', size: bytes.length, hash, path: path.relative(this.root,file).split(path.sep).join('/'), localPath: file, mimeType };
  }
  placeholder(segment, context = {}) {
    const { groupId, messageId, senderId, timestamp, originTimestamp, forwardId, originGroupId, recordId } = context;
    const type = oneBotMediaType(segment);
    if (!type || !/^[1-9]\d*$/.test(String(groupId))) throw new Error('媒体占位范围无效。');
    segment = safeMediaSegment(segment);
    const qqSticker = qqStickerInfo(segment);
    const createdAt = Number.isFinite(timestamp) ? timestamp : this.now();
    const data = segment.data;
    const expired = String(groupId) !== this.mainGroupId && createdAt + 30 * DAY <= this.now();
    return { id: recordId || randomUUID(), groupId: String(groupId), messageId: String(messageId), senderId: String(senderId || ''), type,
      createdAt, expiresAt: String(groupId) === this.mainGroupId ? null : createdAt + 30 * DAY,
      status: expired ? 'expired' : 'deferred', readStatus: 'unread', size: 0, path: null,
      canReadOnDemand: true,
      filename: mediaFilename(data, qqSticker ? `QQ表情${qqSticker.id ? '-' + qqSticker.id : ''}` : type),
      ...(qqSticker ? { qqSticker } : {}),
      error: expired ? '资源已到期，未下载。' : '仅占位；明确要求查看或助手本轮主动选择后才读取。',
      ...(forwardId ? { forwardId: String(forwardId) } : {}), ...(originGroupId ? { originGroupId: String(originGroupId) } : {}),
      ...(originTimestamp ? { originTimestamp } : {}),
      fetchSource: { sourceUserId: String(context.userId || ''), segment: { type: segment.type, data } } };
  }
  async resolveSource(segment, { rpc, groupId, originGroupId, isCurrent = () => true } = {}) {
    if (!isCurrent()) throw new MediaError('expired', '接收群范围已改变，未读取资源。');
    const type = oneBotMediaType(segment);
    let url = segment.data?.url, qqSticker = qqStickerInfo(segment);
    if (segment.type === 'face') {
      if (!qqSticker.id || !rpc) throw new MediaError('unavailable', '系统表情编号或只读查询接口不可用，未读取画面。');
      let face;
      try { face = await rpc('fetch_face_entity', { face_id: Number(qqSticker.id) }); }
      catch { throw new MediaError('unavailable', 'QQ 系统表情查询未完成，请检查 OneBot 是否支持 fetch_face_entity。'); }
      if (!isCurrent()) throw new MediaError('expired', '接收群范围已改变，未下载表情。');
      if (!face || String(face.q_sid) !== qqSticker.id || typeof face.url !== 'string' || !face.url) throw new MediaError('unavailable', 'QQ 未提供这个系统表情的可用画面，仅保留编号；未读取动态效果。');
      url = face.url;
      qqSticker = qqStickerInfo({ type: 'face', data: { id: qqSticker.id, summary: face.q_des } });
    }
    if (!url && type === 'image' && /^https?:\/\//i.test(segment.data?.file || '')) url = segment.data.file;
    if (!url) url = marketStickerUrl(segment);
    if (!url && type === 'image' && segment.data?.file && rpc) { const result = await rpc('get_image', { file: String(segment.data.file) }); url = result?.url; }
    if (!url && type === 'file' && rpc) {
      const fileId = segment.data?.file_id || segment.data?.file;
      const fileGroupId = /^[1-9]\d*$/.test(String(originGroupId ?? '')) ? String(originGroupId) : groupId;
      if (fileId) { const result = await rpc('get_group_file_url', { group_id: Number(fileGroupId), file_id: String(fileId), ...(segment.data?.busid != null ? { busid: Number(segment.data.busid) } : {}) }); url = result?.url; }
    }
    if (!isCurrent()) throw new MediaError('expired', '接收群范围已改变，未读取资源。');
    return { url: validateMediaUrl(url).href, qqSticker };
  }
  /** Fetch bounded image bytes to memory only. No index, original file or directory is written. */
  async readImageBytes(segment, { rpc, groupId, originGroupId, maxBytes = MAX_BYTES.image, timeoutMs = 8000, isCurrent = () => true } = {}) {
    segment = safeMediaSegment(segment);
    if (oneBotMediaType(segment) !== 'image') throw new MediaError('unsupported', '低清预览仅接受图片；不会为封面下载视频。');
    const source = await this.resolveSource(segment, { rpc, groupId, originGroupId, isCurrent });
    const limit = Math.min(MAX_BYTES.image, maxBytes);
    if (limit <= 0 || Number(segment.data.size) > limit) throw new MediaError('too_large', '图片超过临时预览读取上限。');
    const result = await this.download(source.url, { maxBytes: limit, timeoutMs });
    const bytes = Buffer.from(result.bytes);
    if (!isCurrent()) throw new MediaError('expired', '资料范围已改变，未提交预览。');
    if (!bytes.length || bytes.length > limit || !imageFormat(bytes)) throw new MediaError('unsupported', '临时预览未取得通过格式检查的图片。');
    return { bytes, qqSticker: source.qqSticker };
  }
  async store(segment, { groupId, messageId, senderId, timestamp, originTimestamp, forwardId, originGroupId, rpc, maxBytes, timeoutMs, recordId, isCurrent = () => true } = {}) {
    groupId = String(groupId);
    if (!/^[1-9]\d*$/.test(groupId)) throw new Error('接收群号无效。');
    const type = oneBotMediaType(segment);
    if (!type) throw new Error('不支持的媒体类型。');
    segment = safeMediaSegment(segment);
    const qqSticker = qqStickerInfo(segment);
    const createdAt = Number.isFinite(timestamp) ? timestamp : this.now();
    const record = { id: recordId || randomUUID(), groupId, messageId: String(messageId), senderId: String(senderId || ''), type,
      createdAt, expiresAt: groupId === this.mainGroupId ? null : createdAt + 30 * DAY,
      status: 'unavailable', readStatus: 'unread', size: 0, hash: null, path: null,
      filename: mediaFilename(segment.data, qqSticker ? `QQ表情${qqSticker.id ? '-' + qqSticker.id : ''}` : type),
      ...(qqSticker ? { qqSticker } : {}),
      ...(forwardId ? { forwardId: String(forwardId) } : {}), ...(originGroupId ? { originGroupId: String(originGroupId) } : {}), ...(originTimestamp ? { originTimestamp } : {}) };
    try {
      if (record.expiresAt !== null && record.expiresAt <= this.now()) throw new MediaError('expired', '附件已超过接收群保留期，未下载。');
      const { url, qqSticker: resolvedSticker } = await this.resolveSource(segment, { rpc, groupId, originGroupId, isCurrent });
      if (resolvedSticker) record.qqSticker = resolvedSticker;
      const limit = Math.min(MAX_BYTES[type], maxBytes ?? Infinity);
      if (Number(segment.data?.size) > limit || limit <= 0) throw new MediaError('too_large', '附件超过本轮下载大小上限。');
      const result = await this.download(url, { maxBytes: limit, ...(timeoutMs ? { timeoutMs } : {}) });
      const bytes = Buffer.from(result.bytes);
      if (!isCurrent() || record.expiresAt !== null && record.expiresAt <= this.now()) throw new MediaError('expired', '接收群范围已改变或资源已到期，未保存。');
      if (!bytes.length) throw new MediaError('failed', '附件下载结果为空。');
      if (bytes.length > limit) throw new MediaError('too_large', '附件超过本机下载大小上限。');
      let extension = type === 'file' ? 'bin' : { video: 'video', audio: 'audio' }[type];
      let mimeType = result.mimeType || 'application/octet-stream';
      if (type === 'image') {
        const format = imageFormat(bytes);
        if (!format) throw new MediaError('failed', qqSticker ? 'QQ 表情未返回可读的 PNG/JPEG/GIF/WebP 画面，未交给模型读取。' : '图片文件格式未通过检查，未交给模型读取。');
        [extension, mimeType] = format;
      }
      const hash = createHash('sha256').update(bytes).digest('hex');
      const policy = groupId === this.mainGroupId ? 'permanent' : 'temporary';
      const month = new Date(createdAt).toISOString().slice(0, 7);
      const directory = path.join(this.mediaRoot, groupId, policy, type, month);
      // Refuse symlinks/junctions in every managed ancestor before writing.
      const relative = path.relative(this.root, directory); let ancestor = this.root;
      for (const part of relative.split(path.sep)) { ancestor = path.join(ancestor, part); if (fs.existsSync(ancestor) && fs.lstatSync(ancestor).isSymbolicLink()) throw new MediaError('failed', '媒体目录包含链接，已停止保存。'); }
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); this.protect(this.mediaRoot);
      const safeId = String(messageId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'message';
      const target = path.join(directory, `${safeId}-${hash.slice(0, 16)}.${extension}`);
      const temporary = `${target}.${randomUUID()}.tmp`;
      try { fs.writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 }); this.protect(temporary); fs.writeFileSync(temporary, bytes); fs.renameSync(temporary, target); }
      finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
      return { ...record, status: 'downloaded', size: bytes.length, hash, path: path.relative(this.root, target).split(path.sep).join('/'), localPath: target, mimeType };
    } catch (error) {
      return { ...record, status: error instanceof MediaError ? error.code : 'failed', error: error instanceof MediaError ? error.message : '附件解析或保存失败。' };
    }
  }
}
