import fs from 'node:fs';
import path from 'node:path';
import { openPrivateDatabase, scopedDatabaseFile } from './sqlite-store.mjs';
import { publicMediaRecord } from './media-store.mjs';
import { normalizeOneBotMessage } from './onebot-message.mjs';
import { managedMediaPath } from './backup-service.mjs';
import { readImageFile } from './image-files.mjs';
import { TransientMediaPreviews } from './media-previews.mjs';

/** Update existing references only. This cannot re-create cleared messages. */
export function refreshMediaReferences(value, updates) {
  const byId = new Map(updates.map(row => [row.id, publicMediaRecord(row)]));
  const seen = new WeakSet(); let changed = false, budget = 30000;
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 20 || seen.has(node) || --budget < 0) return;
    seen.add(node);
    if (Array.isArray(node)) { for (const child of node) visit(child, depth + 1); return; }
    for (const [key, child] of Object.entries(node)) {
      // Historical model evidence is immutable; a newly saved file must not
      // rewrite an older "unread/submitted" receipt or runtime event.
      if (['events','provenance','usage','fetchSource'].includes(key)) continue;
      if (['attachments','inputMedia'].includes(key) && Array.isArray(child)) {
        const ids = new Set(child.map(item => item?.id));
        for (const item of child) {
          const updated = byId.get(item?.id);
          if (updated && (!item.groupId || item.groupId === updated.groupId)) { Object.assign(item, updated); changed = true; }
        }
        for (const row of byId.values()) if (row.sourceMediaId && ids.has(row.sourceMediaId) && !ids.has(row.id)) {
          child.push({ ...row }); ids.add(row.id); changed = true;
        }
      }
      visit(child, depth + 1);
    }
  };
  visit(value); return changed;
}

export class LazyMediaAccess {
  constructor({ config, data, policy, mediaStore, video, presence, bots, coordinators, onChange, now = Date.now }) {
    Object.assign(this, { config, data, policy, mediaStore, video, presence, bots, coordinators, onChange, now });
    this.jobs = new Map(); this.operations = new Map(); this.closed = false;
    this.previews = new TransientMediaPreviews({ root: mediaStore.root, directory: path.join(path.dirname(mediaStore.mediaRoot), 'media-previews'), ffmpegBin: config.media?.ffmpegBin, now });
  }
  current(group, signal) {
    const current = this.data.getGroup(group.id);
    if (this.closed || signal?.aborted || !current?.enabled || current.generation !== group.generation ||
      group.readMode !== 'work' && !current.chatEnabled || current.kind !== 'main' && this.data.externalPaused()) throw new Error('资源读取已停止或群资料范围已变化。');
  }
  async refreshSource(record, group, role, signal) {
    if (!/^-?\d+$/.test(record.messageId) || !Number.isSafeInteger(Number(record.messageId)) || !/^[1-9]\d*$/.test(record.fetchSource?.sourceUserId || '')) throw new Error('缺少可核对的原消息定位，请在 QQ 重新引用或发送该资源。');
    this.current(group, signal);
    const packet = await this.bots[role].readMessage('get_msg', { message_id: Number(record.messageId) });
    if (String(packet.group_id) !== group.id || packet.message_type !== 'group' || String(packet.message_id ?? packet.real_id) !== record.messageId ||
      String(packet.user_id ?? packet.sender?.user_id) !== record.fetchSource.sourceUserId || packet.sender?.user_id != null && String(packet.sender.user_id) !== record.fetchSource.sourceUserId ||
      Number(packet.time) !== Math.floor(record.createdAt / 1000) || !Array.isArray(packet.message)) throw new Error('原消息身份或接收群无法核对，未下载资源。');
    const source = { id: record.messageId, groupId: group.id, userId: record.fetchSource.sourceUserId, timestamp: record.createdAt, text: '', segments: packet.message };
    const rpc = (action, params) => { this.current(group, signal); return this.bots[role].readMessage(action, params); };
    const preview = await normalizeOneBotMessage(source, { rpc, limits: { timeoutMs: 20000 } });
    if (this.policy?.check?.({groupId:group.id,userId:source.userId,text:preview.contextText||preview.text,assistantIds:[],context:'message'})?.allowed === false) throw new Error('原资料不符合当前内容规则，未下载。');
    this.current(group, signal);
    await normalizeOneBotMessage(source, { rpc, mediaStore: this.mediaStore, limits: { timeoutMs: 20000 }, onMedia: row => {
      this.current(group, signal);
      // Refresh live locators only; reading one remaining attachment must not
      // re-create an index the user already removed from this message.
      return this.data.getMedia({ groupId: group.id, id: row.id }) ? this.data.registerMedia(row) : publicMediaRecord(row);
    } });
  }
  async operation(input,method){
    const key=String(input?.groupId||'');this.operations.set(key,(this.operations.get(key)||0)+1);
    try{return await this[method](input);}finally{const left=this.operations.get(key)-1;if(left)this.operations.set(key,left);else this.operations.delete(key);}
  }
  preview(input){return this.operation(input,'previewResources');}
  read(input){return this.operation(input,'readResources');}
  async previewResources({ groupId, ids, role, signal } = {}) {
    if (!['codex', 'dsh'].includes(role) || !Array.isArray(ids) || ids.length > 20 || ids.some(id => typeof id !== 'string' || !id || id.length > 200)) throw new Error('临时预览需要本轮角色和明确的资源编号。');
    const saved = this.data.getGroup(String(groupId)), group = saved && { ...saved, readMode: 'casual' };
    if (!group?.enabled || !group.chatEnabled || group.kind !== 'main' && this.data.externalPaused()) throw new Error('本群聊天已暂停，未读取预览。');
    this.current(group, signal);
    const environment = await this.presence.get(group.id, { fresh: true }), ingress = environment.ingressRole;
    if (!environment.availableRoles.includes(role) || !ingress || !environment.availableRoles.includes(ingress)) throw new Error('本群助手或固定接收账号未就绪，未读取预览。');
    const attachments = [], failures = [], leases = [], refreshed = new Set();
    const release = () => leases.map(lease => lease.release()).every(Boolean);
    try {
      for (const id of new Set(ids)) {
        this.current(group, signal);
        if (attachments.length + failures.length >= 2) break;
        let row = this.data.getMedia({ groupId: group.id, id, includeSource: true });
        if (!row) throw new Error('预览资源已清理、到期或不属于本群。');
        if (row.type !== 'image' && !(row.type === 'video' && /^https?:\/\//i.test(row.fetchSource?.segment?.data?.thumb || ''))) continue;
        try {
          if (row.status !== 'downloaded' && !refreshed.has(row.messageId)) { await this.refreshSource(row, group, ingress, signal); refreshed.add(row.messageId); }
          row = this.data.getMedia({ groupId: group.id, id, includeSource: true });
          if (!row) throw new Error('预览资源已清理或到期。');
          const current = () => { try { this.current(group, signal); return Boolean(this.data.getMedia({ groupId: group.id, id })); } catch { return false; } };
          const lease = await this.previews.acquire(`${group.id}:${group.generation}:${id}`, async () => {
            if (row.type === 'image' && row.status === 'downloaded' && row.path) {
              const file = managedMediaPath(this.mediaStore.root, group.id, row.path);
              return readImageFile(file, [this.mediaStore.mediaRoot]);
            }
            const segment = row.type === 'video' ? { type: 'image', data: { url: row.fetchSource?.segment?.data?.thumb } } : row.fetchSource?.segment;
            return this.mediaStore.readImageBytes(segment, { groupId: group.id, originGroupId: row.originGroupId, timeoutMs: 8000,
              rpc: (action, params) => { this.current(group, signal); return this.bots[ingress].readMessage(action, params); }, isCurrent: current });
          }, { signal, expiresAt: row.expiresAt, isCurrent: current });
          leases.push(lease);
          attachments.push({ ...publicMediaRecord(row), type: 'image', status: 'downloaded', path: null, localPath: lease.localPath,
            previewOnly: true, previewSourceType: row.type, size: lease.size, readStatus: 'unread' });
        } catch {
          this.current(group, signal);
          failures.push({ id, detail: '低清预览未生成：原消息、图片读取或本地转换未完成；没有因此保存原图。' });
        }
      }
      this.current(group, signal); await this.presence.assertRole(group.id, role);
      return { attachments, failures, release };
    } catch (error) { release(); throw error; }
  }
  async readResources({ groupId, ids, role, signal, mode = 'casual' } = {}) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 20 || ids.some(id => typeof id !== 'string' || id.length > 200)) throw new Error('请选择本轮明确的资源编号，单次最多20项（含已保存画面）。');
    const saved = this.data.getGroup(String(groupId)), group = saved && { ...saved, readMode: mode === 'work' ? 'work' : 'casual' };
    if (!group?.enabled || group.readMode !== 'work' && !group.chatEnabled || group.kind !== 'main' && this.data.externalPaused()) throw new Error('该群已暂停这类操作，未读取资源。');
    const environment = await this.presence.get(group.id, { fresh: true });
    if (role && !environment.availableRoles.includes(role)) throw new Error('该助手未确认在本群且在线，未读取资源。');
    const ingress = environment.ingressRole;
    if (!ingress || !environment.availableRoles.includes(ingress)) throw new Error('本群接收账号尚未就绪，未读取资源。');
    const refreshed = new Map(), output = []; let bytes = 0, downloads = 0;
    for (const id of new Set(ids)) {
      this.current(group, signal);
      const record = this.data.getMedia({ groupId: group.id, id, includeSource: true });
      if (!record) throw new Error('所选资源不属于本群、已清理或已过期。');
      try {
      if (record.status !== 'downloaded') {
        if (++downloads > 12) throw new Error('本轮新资源超过读取上限。');
        let refresh = refreshed.get(record.messageId);
        if (!refresh) { refresh = this.refreshSource(record, group, ingress, signal); refreshed.set(record.messageId, refresh); }
        await refresh;
      }
      const key = `${group.id}:${group.generation}:${id}`;
      let job = this.jobs.get(key);
      if (!job) {
        job = this.load(record, group, ingress, signal, Math.max(0, 64 * 1024 ** 2 - bytes)); this.jobs.set(key, job);
        job.then(() => { if (this.jobs.get(key) === job) this.jobs.delete(key); }, () => { if (this.jobs.get(key) === job) this.jobs.delete(key); });
      }
      const loaded = await job; this.current(group, signal);
      output.push(...loaded); bytes += loaded.reduce((sum, row) => sum + (row.size || 0), 0);
      } catch {
        this.current(group, signal);
        const failed = { ...publicMediaRecord(record), status: 'failed', readStatus: 'unread', error: '本次原消息核对、下载或解析未完成；未读取内容，不会自动重试。' };
        this.data.registerMedia(failed); output.push(failed);
      }
    }
    this.current(group, signal); await this.presence.assertRole(group.id, role || ingress);
    const unique = [...new Map(output.map(row => [row.id, row])).values()];
    this.publish(group, unique); return unique.map(publicMediaRecord);
  }
  async load(previous, group, ingress, signal, maxBytes) {
    this.current(group, signal);
    let row = this.data.getMedia({ groupId: group.id, id: previous.id, includeSource: true });
    if (!row) throw new Error('资源已到期或清理。');
    if (row.status !== 'downloaded') {
      if (!row.fetchSource?.segment) throw new Error('资源定位不可用，请重新引用原消息。');
      row = await this.mediaStore.store(row.fetchSource.segment, { groupId: group.id, messageId: row.messageId, senderId: row.senderId,
        timestamp: row.createdAt, originTimestamp: row.originTimestamp, forwardId: row.forwardId, originGroupId: row.originGroupId,
        recordId: row.id, maxBytes, rpc: (action, params) => { this.current(group, signal); return this.bots[ingress].readMessage(action, params); },
        isCurrent: () => { try { this.current(group, signal); return true; } catch { return false; } } });
      this.current(group, signal); row = this.data.registerMedia(row);
    }
    if (row.type !== 'video' || row.status !== 'downloaded') return [row];
    const frames = (row.analysis?.frameIds || []).map(id => this.data.getMedia({groupId:group.id,id})).filter(Boolean);
    if (row.analysis) return [row, ...frames];
    const parsed = await this.video.enrich({id:row.messageId,groupId:group.id,attachments:[publicMediaRecord(row)],text:''}, {
      isCurrent: () => { try { this.current(group, signal); return true; } catch { return false; } } });
    this.current(group, signal); return parsed.attachments;
  }
  publish(group, rows) {
    this.current(group);
    const file = scopedDatabaseFile(this.config, group.id);
    if (fs.existsSync(file)) {
      const db = openPrivateDatabase(file);
      try {
        db.exec('BEGIN IMMEDIATE');
        for (const row of db.prepare("SELECT project_id,kind,id,payload FROM records WHERE (expires_at IS NULL OR expires_at>?) AND kind IN ('message','transcript','task','work-request')").all(this.now())) {
          const value = JSON.parse(row.payload);
          if (refreshMediaReferences(value, rows)) db.prepare('UPDATE records SET payload=? WHERE project_id=? AND kind=? AND id=?').run(JSON.stringify(value),row.project_id,row.kind,row.id);
        }
        for (const row of db.prepare('SELECT project_id,snapshot FROM projects').all()) {
          const value = JSON.parse(row.snapshot);
          if (refreshMediaReferences(value, rows)) db.prepare('UPDATE projects SET snapshot=? WHERE project_id=?').run(JSON.stringify(value),row.project_id);
        }
        db.exec('COMMIT');
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
      finally { db.close(); }
    }
    for (const c of this.coordinators()) if (c && c.groupId === group.id && !c.store.closed && refreshMediaReferences(c.store.state, rows)) c.save();
    try { Promise.resolve(this.onChange?.()).catch(() => {}); } catch {}
  }
  close() { this.closed = true; this.previews.close(); }
}
