import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { RELEASE } from '../version.mjs';

const DEFAULT_CLIENT_INFO = { name: 'qiyu-terminal', version: RELEASE };
const EFFORT_SUFFIX_RE = /(?:^|-)(?:none|low|medium|high|xhigh|max)$/i;

const cleanErrText = value => String(value?.message ?? value ?? '未知错误')
  .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[已隐藏密钥]')
  .replace(/\bsk-[\w-]+/g, '[已隐藏密钥]')
  .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]');

const abortError = (msg = 'ACP 任务已停止。') => Object.assign(new Error(msg), { name: 'AbortError' });

export function hasModelEffortSuffix(model) {
  return EFFORT_SUFFIX_RE.test(String(model || '').trim());
}

/**
 * Reusable stdio NDJSON-RPC 2.0 client for Agent Client Protocol (ACP) servers.
 * Never passes permission-bypass flags; denies tool requests unless approved by callback.
 */
export class AcpClient {
  constructor({
    spawnProcess = spawn,
    resolveCommand,
    commandArgs = [],
    cwd,
    env,
    clientInfo = DEFAULT_CLIENT_INFO,
    requestTimeoutMs = 30_000,
    onPermissionRequest = null,
    onNotification = null,
  } = {}) {
    if (!cwd) throw new Error('ACP 客户端需要明确的工作目录。');
    if (commandArgs.some(arg => /^--dangerously-skip-permissions(?:=|$)/i.test(String(arg)))) {
      throw new Error('ACP 客户端禁止使用 --dangerously-skip-permissions。');
    }
    this.spawnProcess = spawnProcess;
    this.resolveCommand = resolveCommand;
    this.commandArgs = [...commandArgs];
    this.cwd = cwd;
    this.env = env;
    this.clientInfo = clientInfo;
    this.requestTimeoutMs = requestTimeoutMs;
    this.onPermissionRequest = onPermissionRequest;
    this.onNotification = onNotification;

    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.sessions = new Map();
    this.ready = false;
    this.initPromise = null;
    this.initResult = null;
    this.agentCapabilities = null;
    this.agentInfo = null;
    this.activeTurn = null;
    this.stderrTail = '';
    this.stage = '初始化';
    this.lastErrorText = '';
    this.closed = false;
  }

  timeoutDiagnostic() {
    const parts = [];
    if (this.stage) parts.push('阶段：' + this.stage);
    if (this.lastErrorText) parts.push('最近提示：' + cleanErrText(this.lastErrorText).slice(0, 120));
    return parts.join('；');
  }

  _pickPermissionOutcome(decision, options) {
    const list = Array.isArray(options) ? options : [];
    const allow = decision === true || decision === 'allow' || decision === 'allow_once';
    if (allow) {
      const opt = list.find(o => o?.kind === 'allow_once') || list.find(o => o?.kind === 'allow_always');
      if (opt?.optionId) return { outcome: 'selected', optionId: opt.optionId };
      return { outcome: 'cancelled' };
    }
    const reject = list.find(o => o?.kind === 'reject_once') || list.find(o => o?.kind === 'reject_always');
    if (reject?.optionId) return { outcome: 'selected', optionId: reject.optionId };
    return { outcome: 'cancelled' };
  }

  _send(payload) {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      throw new Error('ACP 子进程输入流已关闭。');
    }
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  _failAll(error) {
    this.ready = false;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener('abort', entry.onAbort);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  _handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    // Server -> Client JSON-RPC request (e.g. session/request_permission)
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        const permSid = msg.params?.sessionId || this.activeTurn?.sessionId || '';
        const permCwd = this.activeTurn?.cwd || this.sessions.get(permSid)?.cwd || this.cwd;
        Promise.resolve()
          .then(() => (this.onPermissionRequest ? this.onPermissionRequest(msg.params, { sessionId: permSid, cwd: permCwd }) : false))
          .catch(() => false)
          .then(result => {
            const allow = result && typeof result === 'object' ? result.allow === true : result;
            const outcome = this._pickPermissionOutcome(allow, msg.params?.options);
            if (this.activeTurn && result && typeof result === 'object') {
              this.activeTurn.permissionLog.push({
                at: Date.now(),
                decision: allow ? 'allow' : 'deny',
                tool: String(result.tool || msg.params?.toolCall?.title || msg.params?.toolCall?.kind || '工具操作').slice(0, 80),
                reason: String(result.reason || '').slice(0, 200),
                summary: String(result.summary || '').slice(0, 240),
              });
            }
            try { this._send({ jsonrpc: '2.0', id: msg.id, result: { outcome } }); } catch {}
          });
        return;
      }
      try {
        this._send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
      } catch {}
      return;
    }

    // Server -> Client notification
    if (typeof msg.method === 'string') {
      try { this.onNotification?.(msg); } catch {}
      if (msg.method === 'session/update' && msg.params) {
        const { sessionId, update } = msg.params;
        const turn = this.activeTurn;
        if (turn && (!sessionId || sessionId === turn.sessionId) && update && typeof update === 'object') {
          if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
            if (update.content.text) {
              this.stage = '生成回复';
              turn.firstDeltaAt ??= Date.now();
              turn.text += update.content.text;
              try { turn.onProgress?.(turn.text); } catch {}
            }
          } else if (update.sessionUpdate === 'usage_update') {
            if (Number.isFinite(Number(update.used))) turn.contextUsed = Number(update.used);
            if (Number.isFinite(Number(update.size))) turn.contextSize = Number(update.size);
          }
        }
      }
      return;
    }

    // Response to Client -> Server request
    if (msg.id !== undefined && msg.id !== null) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.signal?.removeEventListener('abort', entry.onAbort);
      if (msg.error) {
        const err = new Error(cleanErrText(msg.error.message || JSON.stringify(msg.error)));
        err.rpcCode = msg.error.code;
        err.rpcData = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  async ensureReady({ signal, timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.closed) throw new Error('ACP 客户端已关闭。');
    if (this.ready && this.child && !this.child.killed) {
      return {
        reusedProcess: true,
        initResult: this.initResult,
        agentCapabilities: this.agentCapabilities,
        agentInfo: this.agentInfo,
      };
    }
    if (this.initPromise) {
      await this.initPromise;
      return {
        reusedProcess: true,
        initResult: this.initResult,
        agentCapabilities: this.agentCapabilities,
        agentInfo: this.agentInfo,
      };
    }
    this.initPromise = (async () => {
      this.stage = '定位 CLI';
      const launch = this.resolveCommand
        ? await this.resolveCommand({ cwd: this.cwd })
        : { file: 'agy', args: [] };
      if (signal?.aborted) throw signal.reason || abortError();
      this.stage = '启动 ACP 进程';
      const child = this.spawnProcess(
        launch.file,
        [...launch.args, ...this.commandArgs],
        {
          cwd: this.cwd,
          ...(this.env ? { env: this.env } : {}),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      this.child = child;
      this.stderrTail = '';
      if (child.stdout) {
        this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        this.rl.on('line', line => this._handleLine(line));
      }
      if (child.stderr) {
        child.stderr.on('data', chunk => {
          this.stderrTail += String(chunk);
          if (this.stderrTail.length > 32_768) this.stderrTail = this.stderrTail.slice(-32_768);
        });
      }
      const onExit = err => {
        if (this.child !== child) return;
        const tail = cleanErrText(this.stderrTail).trim().slice(-200);
        const message = err
          ? 'ACP 进程异常：' + cleanErrText(err)
          : 'ACP 进程已退出' + (tail ? '（' + tail + '）' : '');
        this.lastErrorText = message;
        this.child = null;
        this.sessions.clear();
        this._failAll(new Error(message));
      };
      child.once('error', onExit);
      child.once('close', () => onExit(null));

      this.stage = 'ACP initialize 握手';
      const res = await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: this.clientInfo,
      }, { signal, timeoutMs });
      this.initResult = res || {};
      this.agentCapabilities = res?.agentCapabilities || {};
      this.agentInfo = res?.agentInfo || null;
      this.ready = true;
      this.stage = '就绪';
      return res;
    })();
    try {
      await this.initPromise;
      return {
        reusedProcess: false,
        initResult: this.initResult,
        agentCapabilities: this.agentCapabilities,
        agentInfo: this.agentInfo,
      };
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    } finally {
      this.initPromise = null;
    }
  }

  async warmUp({ signal, timeoutMs = this.requestTimeoutMs } = {}) {
    const t0 = Date.now();
    const state = await this.ensureReady({ signal, timeoutMs });
    return {
      ok: true,
      alreadyWarm: state.reusedProcess,
      readyMs: Date.now() - t0,
      agentInfo: state.agentInfo,
      agentCapabilities: state.agentCapabilities,
    };
  }

  notify(method, params) {
    if (!this.child || this.child.killed) return false;
    try {
      this._send({ jsonrpc: '2.0', method, params });
      return true;
    } catch {
      return false;
    }
  }

  request(method, params, { signal, timeoutMs = this.requestTimeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason || abortError());
      if (!this.child || this.child.killed) return reject(new Error('ACP 子进程未启动。'));
      const id = this.nextId++;
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (method === 'session/prompt' && params?.sessionId) {
          this.notify('session/cancel', { sessionId: params.sessionId });
        }
        reject(signal.reason || abortError());
      };
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            const entry = this.pending.get(id);
            if (!entry) return;
            this.pending.delete(id);
            signal?.removeEventListener('abort', onAbort);
            if (method === 'session/prompt' && params?.sessionId) {
              this.notify('session/cancel', { sessionId: params.sessionId });
            }
            reject(Object.assign(new Error(`ACP 请求超时（${method}）`), { name: 'TimeoutError' }));
          }, timeoutMs)
        : null;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, signal, onAbort, method });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this._send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      }
    });
  }

  supportsSystemAppend() {
    return this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
  }

  async _applyModelAndEffort(sessionId, cached, { model, effort, signal } = {}) {
    const wantModel = typeof model === 'string' && model.trim() ? model.trim() : '';
    const wantEffort = typeof effort === 'string' && effort.trim() ? effort.trim().toLowerCase() : '';
    const modelHasEffort = hasModelEffortSuffix(wantModel);
    if (wantModel && cached.model !== wantModel) {
      await this.request('session/set_model', { sessionId, modelId: wantModel }, { signal });
      cached.model = wantModel;
      if (modelHasEffort) cached.effort = undefined;
    }
    if (wantEffort && !modelHasEffort && cached.effort !== wantEffort) {
      await this.request('session/set_config_option', {
        sessionId,
        configId: 'thought_level',
        value: wantEffort,
      }, { signal });
      cached.effort = wantEffort;
    }
  }

  async openSession({ sessionId, cwd, system = '', model, effort, signal } = {}) {
    const targetCwd = cwd || this.cwd;
    const cleanSystem = typeof system === 'string' ? system.trim() : '';
    const meta = cleanSystem && this.supportsSystemAppend()
      ? { _meta: { antigravity: { systemPrompt: { append: cleanSystem } } } }
      : {};

    // Fast path: reuse hot session in-process when cwd & system layer are unchanged.
    if (sessionId && this.sessions.has(sessionId)) {
      const cached = this.sessions.get(sessionId);
      if (cached.cwd === targetCwd && cached.system === cleanSystem) {
        await this._applyModelAndEffort(sessionId, cached, { model, effort, signal });
        return { sessionId, reusedThread: true, invalidated: false, tier: cached.tier };
      }
    }

    // Resume existing persisted session when known to DB but not yet cached in this process.
    if (sessionId) {
      const caps = this.agentCapabilities?.sessionCapabilities || {};
      const resumeMethod = caps.resume ? 'session/resume' : (caps.load || this.agentCapabilities?.loadSession ? 'session/load' : '');
      if (resumeMethod) {
        try {
          const res = await this.request(resumeMethod, {
            sessionId,
            cwd: targetCwd,
            mcpServers: [],
            ...meta,
          }, { signal });
          const sid = res?.sessionId || sessionId;
          const cached = { cwd: targetCwd, system: cleanSystem, model: res?.models?.currentModelId, effort: undefined, tier: res?._meta?.antigravity?.tier };
          this.sessions.set(sid, cached);
          await this._applyModelAndEffort(sid, cached, { model, effort, signal });
          return { sessionId: sid, reusedThread: false, resumed: true, invalidated: false, tier: cached.tier, models: res?.models };
        } catch (error) {
          if (signal?.aborted) throw error;
          if (/not\s+found|unknown|invalid.*session|no\s+such|does\s+not\s+exist/i.test(String(error?.message || '')) || error?.rpcCode === -32002 || error?.rpcCode === -32602) {
            this.sessions.delete(sessionId);
            return { sessionId: null, reusedThread: false, invalidated: true, error };
          }
          throw error;
        }
      }
    }

    // Open a brand new ACP session.
    const res = await this.request('session/new', {
      cwd: targetCwd,
      mcpServers: [],
      ...meta,
    }, { signal });
    const sid = res?.sessionId;
    if (!sid) throw new Error('ACP session/new 未返回 sessionId。');
    const cached = { cwd: targetCwd, system: cleanSystem, model: res?.models?.currentModelId, effort: undefined, tier: res?._meta?.antigravity?.tier };
    this.sessions.set(sid, cached);
    await this._applyModelAndEffort(sid, cached, { model, effort, signal });
    return { sessionId: sid, reusedThread: false, invalidated: false, tier: cached.tier, models: res?.models };
  }

  async prompt({ sessionId, contentBlocks, text, cwd, signal, onProgress, timeoutMs = 0 } = {}) {
    if (!sessionId) throw new Error('ACP prompt 缺少 sessionId。');
    if (this.activeTurn) throw new Error('ACP 当前会话尚有未结束的回合。');
    const prompt = Array.isArray(contentBlocks) && contentBlocks.length
      ? contentBlocks
      : [{ type: 'text', text: String(text ?? '') }];
    const t0 = Date.now();
    const turn = {
      sessionId,
      cwd: cwd || this.sessions.get(sessionId)?.cwd || this.cwd,
      text: '',
      firstDeltaAt: null,
      contextUsed: undefined,
      contextSize: undefined,
      permissionLog: [],
      onProgress,
    };
    this.activeTurn = turn;
    this.stage = '等待模型响应';
    try {
      const res = await this.request('session/prompt', { sessionId, prompt }, { signal, timeoutMs });
      const modelMs = Date.now() - t0;
      const firstDeltaMs = turn.firstDeltaAt ? turn.firstDeltaAt - t0 : null;
      const rawUsage = res?.usage || res?._meta?.antigravity?.turnUsage || res?._meta?.antigravity?.usage || null;
      const usage = rawUsage && typeof rawUsage === 'object' ? {
        inputTokens: Number(rawUsage.input_tokens ?? rawUsage.inputTokens) || 0,
        outputTokens: Number(rawUsage.output_tokens ?? rawUsage.outputTokens) || 0,
        thinkingTokens: Number(rawUsage.thinking_tokens ?? rawUsage.thinkingTokens) || 0,
        cacheReadTokens: Number(rawUsage.cache_read_tokens ?? rawUsage.cacheReadTokens) || 0,
        totalTokens: Number(rawUsage.total_tokens ?? rawUsage.totalTokens)
          || ((Number(rawUsage.input_tokens ?? rawUsage.inputTokens) || 0) + (Number(rawUsage.output_tokens ?? rawUsage.outputTokens) || 0)),
      } : (Number.isFinite(turn.contextUsed) ? {
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: turn.contextUsed,
      } : undefined);
      this.stage = '空闲';
      return {
        sessionId,
        text: turn.text,
        stopReason: res?.stopReason || 'end_turn',
        ...(usage ? { usage } : {}),
        ...(turn.permissionLog.length ? { permissionLog: turn.permissionLog } : {}),
        firstDeltaMs,
        modelMs,
      };
    } finally {
      if (this.activeTurn === turn) this.activeTurn = null;
    }
  }

  async closeSession(sessionId) {
    if (!sessionId || !this.sessions.has(sessionId)) return false;
    this.sessions.delete(sessionId);
    if (!this.ready || !this.child || this.child.killed) return false;
    try {
      await this.request('session/close', { sessionId }, { timeoutMs: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  async close() {
    this.closed = true;
    this.ready = false;
    this.initPromise = null;
    this.sessions.clear();
    const child = this.child;
    this.child = null;
    if (this.rl) {
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
    this._failAll(abortError('ACP 连接已关闭。'));
    if (child) {
      try { child.stdin?.end(); } catch {}
      try { child.kill(); } catch {}
    }
  }
}
