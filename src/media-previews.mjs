import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { containedPlainPath } from './backup-service.mjs';
import { protectPrivatePathSync } from './private-files.mjs';
import { imageFormat } from './image-files.mjs';
import { findMediaBinary, mediaChildEnvironment } from './media-runtime.mjs';

const MAX_PNG = 768 * 1024;
const MAX_SIDE = 384;

/** Decode only validated image bytes over pipes. No URL or original file is given to ffmpeg. */
function thumbnail(binary, bytes, signal) {
  const format = imageFormat(bytes).extension;
  const demuxer = { png: 'png_pipe', jpg: 'jpeg_pipe', gif: 'gif', webp: 'webp_pipe' }[format];
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('临时预览已停止。')); return; }
    const child = spawn(binary, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-max_alloc', '67108864', '-threads', '1',
      '-protocol_whitelist', 'pipe', '-format_whitelist', demuxer, '-f', demuxer, '-i', 'pipe:0',
      '-frames:v', '1', '-an', '-vf', "scale=w='min(384,iw)':h='min(384,ih)':force_original_aspect_ratio=decrease",
      '-f', 'image2pipe', '-vcodec', 'png', '-threads', '1', 'pipe:1'],
    { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: mediaChildEnvironment() });
    let failure, size = 0, errors = 0, settled = false;
    const chunks = [];
    const stop = () => { failure ||= new Error('临时预览已停止或转换超时。'); child.kill(); };
    const timer = setTimeout(stop, 8000); timer.unref?.();
    signal?.addEventListener('abort', stop, { once: true });
    const finish = code => {
      if (settled) return; settled = true;
      clearTimeout(timer); signal?.removeEventListener('abort', stop);
      if (failure || code !== 0) { reject(failure || new Error('本地低清预览转换未完成。')); return; }
      const png = Buffer.concat(chunks);
      if (png.length < 24 || !png.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
        !png.readUInt32BE(16) || !png.readUInt32BE(20) || png.readUInt32BE(16) > MAX_SIDE || png.readUInt32BE(20) > MAX_SIDE) {
        reject(new Error('低清预览未通过尺寸检查。')); return;
      }
      resolve(png);
    };
    child.stdout.on('data', chunk => { size += chunk.length; if (size > MAX_PNG) stop(); else chunks.push(chunk); });
    child.stderr.on('data', chunk => { errors += chunk.length; if (errors > 32768) stop(); });
    child.on('error', () => { failure = new Error('本地预览程序无法启动。'); finish(-1); });
    child.on('close', finish);
    child.stdin.on('error', () => {}); // First-frame decoding may close stdin before all animation bytes are consumed.
    child.stdin.end(bytes);
    if (signal?.aborted) stop();
  });
}

/** Small in-memory cache, with a private PNG lease only while a native call needs a path. */
export class TransientMediaPreviews {
  constructor({ root, directory, ffmpegBin, now = Date.now }) {
    this.root = path.resolve(root); this.directory = path.resolve(directory);
    Object.assign(this, { ffmpegBin, now });
    containedPlainPath(this.root, this.directory);
    this.cache = new Map(); this.files = new Set(); this.released = new Set(); this.closed = false; this.ready = false;
    this.timer = setInterval(() => this.prune(), 60000); this.timer.unref?.();
  }
  prune() {
    for (const [key, row] of this.cache) if (row.until <= this.now() || this.closed) { row.bytes.fill(0); this.cache.delete(key); }
    for (const file of this.released) this.release(file);
  }
  prepareDirectory() {
    containedPlainPath(this.root, this.directory);
    if (this.ready) return;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 }); protectPrivatePathSync(this.directory);
    // Only unlink our exact preview filenames from processes confirmed to have exited.
    // Never walk a media archive, workspace or another program's temporary directory.
    for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
      const match = entry.name.match(/^preview-([1-9]\d*)-[0-9a-f-]{36}\.png$/);
      if (!match || !entry.isFile() || entry.isSymbolicLink()) continue;
      try { process.kill(Number(match[1]), 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
      try { fs.unlinkSync(containedPlainPath(this.directory, path.join(this.directory, entry.name))); } catch {}
    }
    this.ready = true;
  }
  async acquire(key, load, { signal, expiresAt, isCurrent = () => true } = {}) {
    const current = () => {
      if (this.closed || signal?.aborted || expiresAt != null && expiresAt <= this.now() || !isCurrent()) throw new Error('预览资料已停止、清理或到期。');
    };
    current(); this.prune();
    let cached = this.cache.get(key);
    if (!cached) {
      const binary = findMediaBinary('ffmpeg', this.ffmpegBin);
      if (!binary) throw new Error('缺少本地 ffmpeg，未生成临时预览。');
      const original = await load();
      let png;
      try { current(); png = await thumbnail(binary, original.bytes, signal); }
      finally { original.bytes.fill(0); }
      current();
      cached = { bytes: png, until: Math.min(this.now() + 60000, expiresAt ?? Infinity) };
      while (this.cache.size >= 8) { const oldest = this.cache.keys().next().value; this.cache.get(oldest).bytes.fill(0); this.cache.delete(oldest); }
      this.cache.set(key, cached);
    }
    current(); this.prepareDirectory();
    const file = containedPlainPath(this.directory, path.join(this.directory, `preview-${process.pid}-${randomUUID()}.png`));
    try {
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 }); this.files.add(file); protectPrivatePathSync(file);
      current(); fs.writeFileSync(file, cached.bytes);
      return { localPath: file, size: cached.bytes.length, release: () => this.release(file) };
    } catch (error) { this.release(file); throw error; }
  }
  release(file) {
    if (!this.files.has(file)) return true;
    try {
      const target = containedPlainPath(this.directory, file);
      if (fs.existsSync(target)) { if (!fs.lstatSync(target).isFile()) throw new Error('预览缓存不是文件。'); fs.unlinkSync(target); }
      this.files.delete(file); this.released.delete(file); return true;
    } catch { this.released.add(file); return false; }
  }
  close() {
    this.closed = true; clearInterval(this.timer); this.prune();
    for (const file of [...this.files]) this.release(file);
  }
}
