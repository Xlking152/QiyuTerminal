import DefaultWebSocket from 'ws';

const MESSAGE_SIZE = 1800;
const MAX_MESSAGE_PARTS = 4;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class OneBotError extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = 'OneBotError';
    this.code = code;
  }
}

function accountId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  const text = String(value ?? '');
  return /^[1-9]\d*$/.test(text) ? text : null;
}

function messageId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  const text = String(value ?? '');
  return /^-?\d+$/.test(text) ? text : null;
}

function chunksFor(text) {
  const characters = Array.from(text);
  const parts = [];
  for (let offset = 0; offset < characters.length && parts.length < MAX_MESSAGE_PARTS; offset += MESSAGE_SIZE) {
    parts.push(characters.slice(offset, offset + MESSAGE_SIZE).join(''));
  }
  const truncated = characters.length > MESSAGE_SIZE * MAX_MESSAGE_PARTS;
  if (truncated) {
    const notice = '\n（群消息已截断，完整结果保存在本地任务记录。）';
    parts[parts.length - 1] = Array.from(parts.at(-1)).slice(0, MESSAGE_SIZE - Array.from(notice).length).join('') + notice;
  }
  return { parts, truncated };
}

function unref(timer) { timer?.unref?.(); return timer; }

export class OneBotBot {
  constructor({ role, endpoint = '', token = '', expectedQq = '', ownerQq = '', onMessage = () => {}, onStatus = () => {}, onGroupChange = () => {},
    WebSocket = DefaultWebSocket, now = Date.now, random = Math.random, timers = globalThis,
    requestTimeoutMs = 15_000, reconnectBaseMs = 1000, reconnectMaxMs = 30_000 } = {}) {
    if (typeof role !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(role)) throw new TypeError('助手编号无效');
    this.role = role;
    this.endpoint = String(endpoint).trim();
    this.token = String(token).trim();
    this.expectedQq = accountId(expectedQq);
    this.ownerQq = accountId(ownerQq);
    Object.assign(this, { onMessage, onStatus, onGroupChange, WebSocket, now, random, timers,
      requestTimeoutMs, reconnectBaseMs, reconnectMaxMs });
    this._running = false;
    this._verified = false;
    this._generation = 0;
    this._echo = 0;
    this._attempt = 0;
    this._pending = new Map();
    this._seen = new Map();
    this._groupRevision = 0;
    this._sendQueue = Promise.resolve();
    this.status = { botRole: role, state: 'stopped', message: 'OneBot 尚未连接。' };
  }

  get configured() { return Boolean(this.endpoint && this.token && this.expectedQq); }

  setOwnerQq(qq) { this.ownerQq = accountId(qq); }

  _status(state, message, { processingError = false } = {}) {
    this.status = { botRole: this.role, state, message, ...(processingError ? { event: 'message-processing-error' } : {}) };
    try { Promise.resolve(this.onStatus(this.status)).catch(() => {}); } catch {}
  }

  _validate() {
    if (!this.configured) throw new OneBotError('请配置本机 OneBot 地址、连接 token 和对应的备用 QQ 号。');
    let url;
    try { url = new URL(this.endpoint); } catch { throw new OneBotError('OneBot 地址格式无效。'); }
    if (!['ws:', 'wss:'].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname.toLowerCase())) {
      throw new OneBotError('OneBot 仅允许连接 localhost、127.0.0.1 或 ::1 的本机 WebSocket。');
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new OneBotError('OneBot 地址不能包含登录信息、查询参数或片段；token 请单独配置。');
    }
    return url.href;
  }

  async start() {
    try { this._url = this._validate(); } catch (error) {
      this._status(this.configured ? 'error' : 'not_configured', error.message);
      return false;
    }
    if (this._running) return this._startPromise ?? this._verified;
    this._running = true;
    const generation = ++this._generation;
    this._status('connecting', '正在连接本机 OneBot 并核对备用 QQ 号。');
    const pending = this._connect(generation);
    this._startPromise = pending;
    try { return await pending; } finally {
      if (this._startPromise === pending) this._startPromise = null;
    }
  }

  stop() {
    this._running = false;
    this._verified = false;
    this._joinedGroups = null;
    this._generation++;
    this._clearTimer('_reconnectTimer');
    this._clearTimer('_handshakeTimer');
    this._clearTimer('_pingTimer');
    this._settleConnection?.(false);
    this._settleConnection = null;
    this._rejectPending('OneBot 已停止，未确认送达的消息不会自动重发。');
    this._disposeSocket();
    this._status('stopped', 'OneBot 已停止。');
  }

  _clearTimer(name) {
    if (this[name] != null) {
      this.timers.clearTimeout(this[name]);
      this.timers.clearInterval(this[name]);
      this[name] = null;
    }
  }

  _disposeSocket() {
    const socket = this._socket;
    this._socket = null;
    if (!socket) return;
    socket.removeAllListeners();
    socket.on('error', () => {});
    try { socket.terminate(); } catch { try { socket.close(); } catch {} }
  }

  _rejectPending(message) {
    for (const request of this._pending.values()) {
      this.timers.clearTimeout(request.timer);
      request.reject(new OneBotError(message));
    }
    this._pending.clear();
  }

  _disconnect(socket, message, permanent = false) {
    if (this._socket !== socket) return;
    this._verified = false;
    this._clearTimer('_handshakeTimer');
    this._clearTimer('_pingTimer');
    this._settleConnection?.(false);
    this._settleConnection = null;
    this._rejectPending('OneBot 连接断开，未确认送达的消息不会自动重发。');
    this._disposeSocket();
    if (permanent) {
      this._running = false;
      this._clearTimer('_reconnectTimer');
      this._status('error', message);
    } else if (this._running) this._scheduleReconnect(message);
  }

  _scheduleReconnect(message) {
    if (!this._running || this._reconnectTimer != null) return;
    this._status('reconnecting', message);
    const generation = this._generation;
    const delay = Math.round(Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(this._attempt++, 8))
      * (0.8 + this.random() * 0.4));
    // This timer intentionally keeps a headless service alive while its socket is down.
    this._reconnectTimer = this.timers.setTimeout(() => {
      this._reconnectTimer = null;
      if (this._running && generation === this._generation) void this._connect(generation);
    }, delay);
  }

  _connect(generation) {
    if (!this._running || generation !== this._generation) return Promise.resolve(false);
    this._verified = false;
    return new Promise(resolve => {
      let done = false;
      const settle = value => { if (!done) { done = true; resolve(value); } };
      this._settleConnection = settle;
      let socket;
      try {
        socket = new this.WebSocket(this._url, { headers: { Authorization: `Bearer ${this.token}` } });
      } catch {
        this._settleConnection = null;
        settle(false);
        this._scheduleReconnect('本机 OneBot 连接失败，稍后重连。');
        return;
      }
      this._socket = socket;
      const current = () => this._running && generation === this._generation && this._socket === socket;
      socket.on('open', () => {
        if (!current()) return;
        void (async () => {
          try {
            const login = await this._rpc('get_login_info', {}, { allowUnverified: true });
            if (!current()) return;
            if (!accountId(login?.user_id)) {
              this._disconnect(socket, '等待扫码登录，稍后重新核对。');
              return;
            }
            if (accountId(login?.user_id) !== this.expectedQq) {
              this._disconnect(socket, 'OneBot 登录号与此角色配置的备用 QQ 不一致，请检查账号和连接端口。', true);
              return;
            }
            // Protocol runtimes can return cached identity while QQ is signed out.
            const status = await this._rpc('get_status', {}, { allowUnverified: true });
            if (!current()) return;
            if (status?.online !== true) {
              this._disconnect(socket, 'QQ 当前离线或尚未完成登录，稍后重新检查。');
              return;
            }
            this._verified = true;
            this._attempt = 0;
            this._clearTimer('_handshakeTimer');
            this._startHeartbeat(socket);
            this._status('online', 'OneBot 已连接，备用 QQ 身份及在线状态核对通过。');
            settle(true);
          } catch {
            if (current()) this._disconnect(socket, 'OneBot 身份检查未完成，稍后重新连接。');
          }
        })();
      });
      socket.on('message', data => {
        if (!current()) return;
        let packet;
        try { packet = JSON.parse(String(data)); } catch { return; }
        if (packet?.post_type === 'request') return;
        if (packet && Object.hasOwn(packet, 'echo')) this._receiveResponse(packet, socket);
        else if (packet?.post_type === 'meta_event') this._receiveMetaEvent(packet, socket);
        else if (this._verified) this._receiveEvent(packet);
      });
      socket.on('pong', () => { if (current()) this._pongReceived = true; });
      socket.on('error', () => {
        if (current()) this._disconnect(socket, 'OneBot 连接中断，稍后重连。');
      });
      socket.on('close', () => {
        if (current()) this._disconnect(socket, 'OneBot 连接已关闭，稍后重连。');
      });
      socket.on('unexpected-response', (request, response) => {
        if (!current()) return;
        const denied = [401, 403].includes(response?.statusCode);
        this._disconnect(socket, denied ? 'OneBot 拒绝连接，请检查连接 token。' : 'OneBot 握手失败，稍后重连。', denied);
        try { request.destroy(); } catch {}
      });
      this._handshakeTimer = unref(this.timers.setTimeout(() => {
        if (current()) this._disconnect(socket, 'OneBot 连接或身份检查超时，稍后重连。');
      }, this.requestTimeoutMs * 2 + 1000));
    });
  }

  _startHeartbeat(socket) {
    this._clearTimer('_pingTimer');
    this._pongReceived = true;
    this._pingTimer = unref(this.timers.setInterval(() => {
      if (this._socket !== socket || !this._verified) return;
      if (!this._pongReceived) return this._disconnect(socket, 'OneBot 心跳超时，稍后重连。');
      this._pongReceived = false;
      try { socket.ping(); } catch { this._disconnect(socket, 'OneBot 心跳发送失败，稍后重连。'); return; }
      // A WebSocket pong proves only transport liveness, not QQ account liveness.
      if (this._checkingStatus === socket) return;
      this._checkingStatus = socket;
      void this._rpc('get_status', {}).then(async status => {
        if(this._socket!==socket)return;
        if(status?.online!==true)return this._disconnect(socket, 'QQ 已离线，暂停消息并重新检查登录状态。');
        const login=await this._rpc('get_login_info',{});
        if(this._socket===socket&&accountId(login?.user_id)!==this.expectedQq)
          this._disconnect(socket,'登录身份已变化，暂停消息并重新核验。');
      }).catch(() => {
        if (this._socket === socket) this._disconnect(socket, '无法确认 QQ 在线状态，暂停消息并重新连接。');
      }).finally(() => { if (this._checkingStatus === socket) this._checkingStatus = null; });
    }, 30_000));
  }

  _receiveMetaEvent(packet, socket) {
    if (accountId(packet.self_id) !== this.expectedQq || packet.meta_event_type !== 'heartbeat') return;
    if (packet.status?.online === false) this._disconnect(socket, 'QQ 心跳报告离线，暂停消息并重新检查登录状态。');
  }

  _rpc(action, params, { allowUnverified = false } = {}) {
    const socket = this._socket;
    if (!this._running || !socket || socket.readyState !== 1 || (!allowUnverified && !this._verified)) {
      return Promise.reject(new OneBotError('OneBot 尚未通过账号身份检查或已断开。'));
    }
    const echo = `${this.role}:${++this._echo}`;
    return new Promise((resolve, reject) => {
      const timer = unref(this.timers.setTimeout(() => {
        this._pending.delete(echo);
        reject(new OneBotError('OneBot 请求超时，未确认送达的消息不会自动重发。'));
      }, this.requestTimeoutMs));
      this._pending.set(echo, { resolve, reject, timer, socket });
      try { socket.send(JSON.stringify({ action, params, echo })); } catch {
        this._pending.delete(echo);
        this.timers.clearTimeout(timer);
        reject(new OneBotError('OneBot 请求发送失败，消息不会自动重发。'));
      }
    });
  }

  _receiveResponse(packet, socket) {
    const request = this._pending.get(packet.echo);
    if (!request || request.socket !== socket) return;
    this._pending.delete(packet.echo);
    this.timers.clearTimeout(request.timer);
    if (packet.status === 'ok' && Number(packet.retcode) === 0) request.resolve(packet.data);
    else {
      const code = Number.isSafeInteger(packet.retcode) ? packet.retcode : undefined;
      request.reject(new OneBotError(`OneBot 调用失败${code === undefined ? '。' : `（错误码 ${code}）。`}`, { code }));
    }
  }

  /** A dedicated read-only lookup; never expose the full roster to a model or renderer. */
  invalidateGroupMembership() { this._groupRevision++; this._joinedGroups = null; }

  async groupMembership(groupId, { fresh = false } = {}) {
    const id = accountId(groupId);
    if (!id || !this._verified) throw new OneBotError('QQ 尚未在线，不能核对入群状态。');
    const generation = this._generation, revision = this._groupRevision;
    let roster = this._joinedGroups;
    const maxAge = fresh ? 2_000 : 45_000;
    if (!roster || roster.generation !== generation || roster.revision !== revision || roster.checkedAt + maxAge <= this.now()) {
      let pending = this._joinedGroupsPending;
      if (!pending || pending.generation !== generation || pending.revision !== revision) {
        pending = { generation, revision };
        pending.promise = (async () => {
          const rows = await this._rpc('get_group_list', { no_cache: true });
          if (!this._verified || this._generation !== generation || this._groupRevision !== revision) throw new OneBotError('QQ 连接或群成员状态已改变。');
          if (!Array.isArray(rows) || rows.some(row => !accountId(row?.group_id))) throw new OneBotError('群列表格式无法核对，本次不调用未确认的助手。');
          const groups = new Map(rows.map(row => [accountId(row.group_id), String(row.group_name || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 100)]));
          return this._joinedGroups = { generation, revision, groups, checkedAt: this.now(), expiresAt: this.now() + 45_000 };
        })();
        this._joinedGroupsPending = pending;
      }
      try { roster = await pending.promise; }
      finally { if (this._joinedGroupsPending === pending) this._joinedGroupsPending = null; }
    }
    return { groupId: id, qqId: this.expectedQq, joined: roster.groups.has(id), groupName: roster.groups.get(id) || '', checkedAt: roster.checkedAt };
  }

  _receiveEvent(packet) {
    if (packet?.post_type === 'notice' && ['group_increase', 'group_decrease'].includes(packet.notice_type) && accountId(packet.self_id) === this.expectedQq) {
      const groupId = accountId(packet.group_id), userId = accountId(packet.user_id);
      if (groupId && userId) {
        if (userId === this.expectedQq) this.invalidateGroupMembership();
        try { Promise.resolve(this.onGroupChange({ groupId, userId, joined: packet.notice_type === 'group_increase' })).catch(() => {}); } catch {}
      }
      return;
    }
    if (!packet || packet.post_type !== 'message' || !['group', 'private'].includes(packet.message_type) ||
      packet.sub_type === 'anonymous' || packet.anonymous || accountId(packet.self_id) !== this.expectedQq) return;
    const isPrivate = packet.message_type === 'private';
    const id = messageId(packet.message_id);
    const groupId = isPrivate ? null : accountId(packet.group_id);
    const userId = accountId(packet.user_id);
    if (!id || (!isPrivate && !groupId) || !userId || userId === this.expectedQq || !Array.isArray(packet.message)) return;
    if (isPrivate && (!this.ownerQq || userId !== this.ownerQq)) return;
    const key = isPrivate ? `private:${userId}:${id}` : `${groupId}:${id}`;
    const now = this.now();
    for (const [seen, at] of this._seen) if (now - at > 10 * 60_000) this._seen.delete(seen);
    if (this._seen.has(key)) return;
    this._seen.set(key, now);
    if (this._seen.size > 2000) this._seen.delete(this._seen.keys().next().value);
    const mentions = new Set();
    const text = packet.message.map(segment => {
      if (segment?.type === 'text' && typeof segment.data?.text === 'string') return segment.data.text;
      if (segment?.type === 'at') {
        const qq = accountId(segment.data?.qq);
        if (qq) mentions.add(qq);
        return ' ';
      }
      return '';
    }).join('').trim();
    const seconds = Number(packet.time);
    const timestamp = seconds > 0 && Number.isFinite(new Date(seconds * 1000).getTime()) ? seconds * 1000 : now;
    const socket = this._socket;
    const generation = this._generation;
    const reportProcessingError = () => {
      // A failed handler is not a failed connection. Its late rejection must
      // also never change the state of a disconnected or replacement socket.
      if (!this._running || !this._verified || this._socket !== socket || this._generation !== generation) return;
      this._status('online', 'OneBot 连接正常，但这条消息处理失败；请查看本地任务状态。', { processingError: true });
    };
    try {
      const richSegments = packet.message.some(segment => segment && !['text', 'at'].includes(segment.type));
      Promise.resolve(this.onMessage({ botRole: this.role, id, groupId, channel: isPrivate ? 'private' : 'group', userId, text,
        timestamp, messageSeq: Number.isSafeInteger(Number(packet.message_seq))&&Number(packet.message_seq)>0?String(packet.message_seq):null,
        mentions: [...mentions], ...(richSegments ? { segments: packet.message } : {}),
        ...(packet.sender?.card || packet.sender?.nickname ? { senderName: String(packet.sender.card || packet.sender.nickname).slice(0, 160) } : {}) })).catch(reportProcessingError);
    } catch { reportProcessingError(); }
  }

  send(options) {
    const task = this._sendQueue.then(() => this._send(options));
    this._sendQueue = task.catch(() => {});
    return task;
  }
  async _send({ groupId, userId, text='', replyTo, images=[],canSend=()=>true } = {}) {
    if (!this._verified) throw new OneBotError('OneBot 尚未通过账号身份检查或已断开。');
    const isPrivate = groupId == null && userId != null;
    const dest = isPrivate ? accountId(userId) : accountId(groupId);
    const action = isPrivate ? 'send_private_msg' : 'send_group_msg';
    const target = isPrivate ? 'user_id' : 'group_id';
    if (!dest || !Number.isSafeInteger(Number(dest))) throw new OneBotError(isPrivate ? 'OneBot 私聊对象无效。' : 'OneBot 群号无效。');
    if (isPrivate && (!this.ownerQq || dest !== this.ownerQq || dest === this.expectedQq)) {
      throw new OneBotError('仅允许向已核对的主人 QQ 发送私聊。');
    }
    if (typeof text !== 'string' || !Array.isArray(images)||images.length>4||!text.trim()&&!images.length) throw new OneBotError('OneBot 消息不能为空，图片最多4张。');
    let imageBytes=0;
    for(const image of images){
      if(typeof image?.data!=='string'||!image.data.length||image.data.length>28*1024*1024||image.data.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data))throw new OneBotError('图片发送数据无效。');
      imageBytes+=Buffer.byteLength(image.data,'base64');
    }
    if(imageBytes>32*1024*1024)throw new OneBotError('单条发送图片超过32MB。');
    const reply = replyTo == null ? null : messageId(replyTo);
    if (replyTo != null && !reply) throw new OneBotError('OneBot 引用消息编号无效。');
    const { parts, truncated } = text.trim()?chunksFor(text):{parts:[''],truncated:false};
    const messages = [];
    let replyFallback = false;
    for (let index = 0; index < parts.length; index++) {
      if(!canSend())throw new OneBotError('发送范围已停止或改变，没有继续发送。');
      const message = [];
      if (index === 0 && reply != null) message.push({ type: 'reply', data: { id: reply } });
      // An array text segment keeps CQ-like model output literal.
      if(parts[index])message.push({ type: 'text', data: { text: parts[index] } });
      if(index===0)for(const image of images)message.push({type:'image',data:{file:'base64://'+image.data,...(image.sticker?{sub_type:1}:{})}});
      try { messages.push(await this._rpc(action, { [target]: Number(dest), message })); }
      catch (error) {
        // Only a confirmed action failure can fall back. A timeout/disconnect
        // has unknown delivery status and must never retransmit the message.
        if (index !== 0 || reply == null || !Number.isSafeInteger(error.code)) throw error;
        if(!canSend())throw new OneBotError('发送范围已停止或改变，没有再次发送。');
        messages.push(await this._rpc(action, { [target]: Number(dest), message: message.filter(part => part.type !== 'reply') }));
        replyFallback = true;
      }
    }
    return { messages, parts: messages.length, truncated, ...(replyFallback ? { replyFallback: true } : {}) };
  }
}
