import { spawn, execFile } from 'node:child_process';
import {PROJECT_EXECUTION_INSTRUCTIONS} from '../project-permissions.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { emitPublicEvent, modelMetadata, publicPath, publicText } from './telemetry.mjs';
import { findDshBin } from './dsh-command.mjs';
import {prepareDshNextRuntime} from './dsh-next-runtime.mjs';
import { approvalReview, APPROVAL_REVIEW_BLOCKED } from './approval-review.mjs';
import { dshEnvironment } from '../provider-environment.mjs';
import { prepareProviderInput, attachInputFailure } from './attachments.mjs';
import { AccountIssueError, accountIssueFrom, providerAccountError } from '../account-issue.mjs';
import { protectPrivatePathSync } from '../private-files.mjs';
export { findDshBin } from './dsh-command.mjs';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const probePlugin = fileURLToPath(new URL('./dsh-auth-probe.mjs', import.meta.url));
const casualPlugin = fileURLToPath(new URL('./dsh-casual-plugin.mjs', import.meta.url));
const approvalPlugin = fileURLToPath(new URL('./dsh-approval-plugin.mjs', import.meta.url));
const modelProbePlugin = fileURLToPath(new URL('./dsh-model-probe.mjs', import.meta.url));
const persistencePlugin = fileURLToPath(new URL('./dsh-persistence-plugin.mjs', import.meta.url));
// Keep the shared authorization instruction intact without making its permission
// role a fixed form of address. This transformation is DSH-only.
const projectExecutionInstructions = PROJECT_EXECUTION_INSTRUCTIONS.replaceAll('主人', '终端所有者');
const addressingFreedom = '称呼对方由你随当下的语境自然决定，可使用任何称呼或不用称呼；称呼不改变身份与权限。';
const aborted = () => Object.assign(new Error('DSH 任务已停止。'), { name: 'AbortError' });
const protectedDshSessionRoots = new Set();
const cleanError = (value) => String(value?.message ?? value ?? '未知错误')
  .replace(/\bsk-[\w-]+/g, '[已隐藏密钥]')
  .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]');

export function dshChildEnv(source, dshHome) {
  return dshEnvironment(source, dshHome);
}

async function exists(path) { try { await access(path); return true; } catch { return false; } }

export function dshProfilePatch(accountHome, plugin = probePlugin, casualSurface = casualPlugin,
  { model = 'deepseek-flash', reasoningEffort = 'low', sessionStoreRoot = null, loungeSystem } = {}) {
  const persistence = sessionStoreRoot ? `- id: session-persistence-jsonl
  config:
    root: ${JSON.stringify(sessionStoreRoot)}
    compression: none
` : '';
  // JSON string literals are valid YAML quoted scalars; no credential is copied.
  return `# Managed by QQ AI Chatroom; separate from the user's DSH profiles.\n${persistence}
- id: credentials
  config:
    path: ${JSON.stringify(join(accountHome, '.credentials.yaml'))}
    dshHome: ${JSON.stringify(accountHome)}
    watch: true
- id: llm-deepseek
  disabled: true
- id: llm-pi-ai
  disabled: true
- id: agent-default-model
  config:
    provider: deepseek-account
    model: ${JSON.stringify(model)}
- id: sandbox-policy
  config:
    mode: read-only
    workspaceRoot: !!js process.cwd()
- id: approval
  config:
    policy: never
- id: permission
  config:
    defaultPreset: read-only
    presets:
      read-only:
        sandbox: read-only
        approval: never
      workspace-write:
        sandbox: workspace-write
        approval: ask
- id: llm-deepseek-account
  config:
    reasoningEffort: ${JSON.stringify(reasoningEffort)}
    retryPolicy:
      mode: normal
      maxRetries: 0
- insert:
    - id: aichatroom-account-presence
      name: ${JSON.stringify(pathToFileURL(plugin).href)}
    - id: aichatroom-casual-surface
      name: ${JSON.stringify(pathToFileURL(casualSurface).href)}${loungeSystem?'\n      config:\n        loungeSystem: '+JSON.stringify(loungeSystem):''}
    - id: aichatroom-approval-bridge
      name: ${JSON.stringify(pathToFileURL(approvalPlugin).href)}
    - id: aichatroom-model-capability
      name: ${JSON.stringify(pathToFileURL(modelProbePlugin).href)}
      config:
        model: ${JSON.stringify(model)}
    - id: aichatroom-dsh-persistence
      name: ${JSON.stringify(pathToFileURL(persistencePlugin).href)}
`;
}

/** Account-only DSH SDK client with explicit per-session execution permission. */
export class DshProvider {
  constructor({ cwd, storageRoot=projectRoot, dshHome = join(projectRoot, '.local', 'dsh'), accountHome = join(homedir(), '.dsh'),
    runtimeCacheRoot = join(projectRoot,'.local','dsh-next-runtime'), sessionStoreRoot = null,
    bin, model = 'deepseek-flash', reasoningEffort = 'low', spawnProcess = spawn,
    requestTimeoutMs = 25000 } = {}) {
    if (!cwd) throw new Error('DSH 需要明确的工作目录。');
    this.cwd = resolve(cwd);
    this.dshHome = resolve(dshHome);
    this.runtimeCacheRoot = resolve(runtimeCacheRoot);
    this.accountHome = resolve(accountHome);
    if (this.dshHome === this.accountHome) throw new Error('DSH 私有运行目录必须与现有账号目录分开。');
    const privateRoot = resolve(storageRoot, '.local', 'dsh');
    if (sessionStoreRoot != null && (typeof sessionStoreRoot !== 'string' || !isAbsolute(sessionStoreRoot) || /[\r\n\0]/.test(sessionStoreRoot))) {
      throw new Error('DSH 持久会话存储根必须是有效绝对路径。');
    }
    const store = sessionStoreRoot == null ? resolve(privateRoot, 'native-sessions') : resolve(sessionStoreRoot);
    const within = (parent, child) => {
      const value = relative(parent, child);
      return value !== '' && !isAbsolute(value) && !value.split(/[\\/]/).includes('..');
    };
    if (!within(privateRoot, store)) throw new Error('DSH 持久会话存储根必须位于本程序私有 .local/dsh 下。');
    if (store === this.accountHome || within(this.accountHome, store) || within(join(this.dshHome, 'profiles'), store)) {
      throw new Error('DSH 持久会话存储根不能位于账号目录或临时 profile 中。');
    }
    this.sessionStoreRoot = store;
    this.home = store;
    this.persistentConversations = 1;
    this.persistenceContractVersion = 1;
    // Client session sharing is canceled. Keep the old fields absent so no code
    // can accidentally fall back to the shared DSH desktop session store.
    this.nativeSessionsRoot = null;
    this.nativeMode = false;
    this.bin = bin;
    this.model = model;
    if (typeof reasoningEffort !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/i.test(reasoningEffort)) throw new Error('DSH 推理档位格式无效。');
    this.reasoningEffort = reasoningEffort;
    this.spawnProcess = spawnProcess;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.starting = null;
    this.closing = null;
    this.retiring = null;
    this.pending = new Map();
    this.nextId = 1;
    this.active = null;
    this.busy = false;
    this.opened = new Set();
    this.authStatus = null;
    this.sessionModes = new Map();
    this.sessionAccess = new Map();
    this.sessionPolicies = new Map();
    this.capabilities = null;
    this.modelCapability = null;
    this.capabilityRequests = new Map();
    this.capabilityWaiters = [];
    this.catalogRequests = new Map();
    this.controlRequests = new Map();
    this.nextControlId = 1;
    this.recovering = null;
    this.lastTitleError = null;
    this.stage = '初始化';
    this.lastErrorText = '';
  }

  timeoutDiagnostic() {
    const parts = [];
    if (this.stage) parts.push('阶段：' + this.stage);
    if (this.lastErrorText) parts.push('最近提示：' + cleanError(this.lastErrorText).slice(0, 120));
    return parts.join('；');
  }

  async probe() {
    try {
      await this._ensureReady();
      if (this.authStatus !== 'credential-stored') throw new AccountIssueError({ role: 'dsh', kind: 'auth-required' });
      if (this.persistentConversations === 1) await this._waitPersistentReady();
      return { ok: true, authMode: 'deepseek-account',
        ...modelMetadata(this.model, undefined, { configuredReasoningEffort: this.reasoningEffort }),
        imageCapability: this.modelCapability?.imageInput ? 'declared' : this.modelCapability?.source === 'runtime-catalog' ? 'unsupported' : 'unverified',
        nativeMode: this.nativeMode, nativeRoot: this.nativeSessionsRoot,
        persistentConversations: this.persistentConversations,
        persistenceContractVersion: this.persistenceContractVersion,
        sessionStoreRoot: this.sessionStoreRoot,
        sessionPersistence: this.capabilities?.sessionPersistence === 1,
        sessionCompaction: this.capabilities?.sessionCompaction === 1,
        sessionRetention: this.capabilities?.sessionRetention === 1,
        persistenceReady: this._persistentReady(),
        detail: `已连接本机 DSH，并检测到原生账号授权；${this.capabilities?.approvalBridge === 1 && this.capabilities?.sessionAccessControl===1 ? '执行阶段逐回合核对项目写入与原生按需审批；讨论、起草及审阅只读。' : '未确认逐回合权限和审批桥接，执行会话不可用。'}单次输出使用当前账号原生默认上限。${this._persistentReady() ? '持久原生会话与同号压缩能力已确认。' : '持久原生会话能力尚未确认；不会创建或恢复持久会话。'}未调用模型，未验证余额或免费额度。` };
    } catch (error) { return { ok: false, issue: accountIssueFrom(error), detail: cleanError(error) }; }
  }

  async checkAvailability() {
    const report = await this.probe();
    return { ...report, verification: 'authentication', detail: report.ok ? '仅检查到原生账号授权，余额未验证。请先在 DSH 客户端处理后，再明确确认允许下次调用。' : report.detail };
  }

  async probeExternalChat() {
    try {
      await this._ensureReady();
      const ok = this.authStatus === 'credential-stored' && this.capabilities?.casualToolsDisabled === 1 &&
        this.capabilities?.sessionPolicy === 1 && (!this.nativeMode || this._nativeReady());
      return { ok, toolsDisabled: ok, detail: ok
        ? (this.nativeMode ? '本机原生闲聊扩展已安装空工具列表；原生会话控制与标题扩展已加载。' : '本机原生闲聊扩展已安装空工具列表，使用独立群会话与目录。')
        : '未确认原生闲聊空工具列表或会话控制扩展，外群聊天保持停用。' };
    } catch { return { ok: false, toolsDisabled: false, detail: '原生闲聊能力检查未通过，外群聊天保持停用。' }; }
  }

  async _prepare(loungeSystem) {
    this.stage = '准备运行时';
    const source=await findDshBin({ bin: this.bin, cwd: this.cwd });
    this.resolvedBin = prepareDshNextRuntime(source,{cacheRoot:this.runtimeCacheRoot});
    if (!await exists(join(this.accountHome, '.credentials.yaml'))) throw new AccountIssueError({ role: 'dsh', kind: 'auth-required' });
    await mkdir(this.sessionStoreRoot, { recursive: true, mode: 0o700 });
    if (!protectedDshSessionRoots.has(this.sessionStoreRoot)) {
      protectPrivatePathSync(this.sessionStoreRoot);
      protectedDshSessionRoots.add(this.sessionStoreRoot);
    }
    const profile = join(this.dshHome, 'profiles', 'sdk');
    await mkdir(profile, { recursive: true });
    const manifest = { name: 'qq-ai-chatroom-dsh-profile', private: true, dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] } } };
    await writeFile(join(profile, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(join(profile, 'cordis.patch.yml'), dshProfilePatch(this.accountHome, undefined, undefined,
      { model: this.model, reasoningEffort: this.reasoningEffort, sessionStoreRoot: this.sessionStoreRoot, loungeSystem }));
    this._appliedLoungeSystem = typeof loungeSystem === 'string' ? loungeSystem : '';
  }

  async _ensureReady(loungeSystem) {
    if (this.closing) await this.closing;
    if (this.retiring) throw new Error('尚未确认旧 DSH 进程退出，已拒绝启动新进程。');
    const desired = typeof loungeSystem === 'string' ? loungeSystem : '';
    if (this.child && this.starting && this._appliedLoungeSystem !== undefined && desired !== this._appliedLoungeSystem && !this.active) {
      await this.close();
    }
    if (this.starting) return this.starting;
    this.starting = this._start(loungeSystem);
    try { await this.starting; } catch (error) { await this.close(); throw error; }
  }

  async _start(loungeSystem) {
    await this._prepare(loungeSystem);
    const isScript = /\.[cm]?js$/i.test(this.resolvedBin);
    if (/\.(cmd|bat)$/i.test(this.resolvedBin)) throw new Error('DSH_BIN 请指向 lib/bin.js 或原生可执行文件，不支持批处理包装器。');
    const child = this.spawnProcess(isScript ? process.execPath : this.resolvedBin,
      [...(isScript ? [this.resolvedBin] : []), '--profile', 'sdk'], {
        cwd: this.cwd, env: dshChildEnv(process.env, this.dshHome), windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    this.child = child;
    this.authStatus = null;
    this.capabilities = null;
    this.modelCapability = null;
    this.sessionPolicies.clear();
    this.opened.clear();
    child.stdin.on('error', () => {});
    // Runtime diagnostics may contain private paths or tool output; never forward them.
    child.stderr.on('data', () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      // The installed 0.2.1-rc.2 account adapter uses console.info for catalog
      // diagnostics. Later upstream builds moved this tag to stderr.
      if (line.startsWith('[llm-deepseek-account] ')) return;
      let frame;
      try { frame = JSON.parse(line); } catch {
        this._failed(new Error('DSH 返回了非 JSONL 数据，已停止该连接。'));
        void this.close().catch(() => {});
        return;
      }
      this._receive(frame);
    });
    child.once('error', () => this._failed(new Error('无法启动本机 DSH 进程。')));
    child.once('exit', () => {
      lines.close();
      if (this.child === child) {
        this.child = null;
        this.starting = null;
        // The SDK process is gone; a later persistent turn must resume the
        // saved id instead of trusting an opened-set entry from the old child.
        this.opened.clear();
        this._failed(new Error('DSH 本地进程已退出；本轮不会自动重试。'));
      }
    });
    const result = await this._request('initialize', { cwd: this.cwd, provider: 'deepseek-account',
      model: this.model, reasoningEffort: this.reasoningEffort });
    if (result?.serverInfo?.name !== 'deepseek-harness-sdk-runtime') throw new Error('DSH SDK 握手不兼容。');
    // Plugin startup is awaited by the native server before initialize responds.
    if (this.authStatus !== 'credential-stored') throw new AccountIssueError({ role: 'dsh', kind: 'auth-required' });
  }

  _send(frame) {
    if (!this.child || this.child.stdin.destroyed) throw new Error('DSH 连接不可用。');
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  }

  _request(method, params, timeoutMs = this.requestTimeoutMs) {
    const id = this.nextId++;
    return new Promise((resolveRequest, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`DSH 请求超时：${method}`));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve: resolveRequest, reject, timer });
      try { this._send({ id, method, params }); } catch (error) {
        clearTimeout(timer); this.pending.delete(id); reject(error);
      }
    });
  }

  _refreshModelCapability(signal) {
    const requestId = randomUUID();
    return new Promise(resolveCapability => {
      let timer;
      const onAbort = () => finish(null);
      const finish = capability => {
        clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
        this.capabilityRequests.delete(requestId); resolveCapability(capability ?? null);
      };
      this.capabilityRequests.set(requestId, finish);
      timer = setTimeout(() => finish(null), Math.min(this.requestTimeoutMs, 6500));
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) return finish(null);
      try { this._send({ method: 'aichatroom.modelCapabilityRequest', params: { requestId, model: this.model } }); }
      catch { finish(); }
    });
  }


  _persistentReady() {
    return this.nativeMode === false && this.persistentConversations === 1 && this.persistenceContractVersion === 1 &&
      this.capabilities?.sessionPersistence === 1 && this.capabilities?.sessionCompaction === 1;
  }

  async _waitPersistentReady() {
    if (this._persistentReady()) return true;
    await new Promise(resolveReady => {
      let settled = false;
      const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolveReady(); };
      const timer = setTimeout(finish, 5000);
      timer.unref?.();
      this.capabilityWaiters.push(finish);
    });
    return this._persistentReady();
  }

  async _ensurePersistentReady() {
    await this._ensureReady();
    await this._waitPersistentReady();
    if (!this._persistentReady()) {
      throw new Error('DSH 持久原生会话能力未确认；未创建或恢复会话，也不会退回临时上下文。');
    }
    return true;
  }

  _nativeReady() {
    return this.nativeMode && this.capabilities?.nativeSessionControl === 1 && this.capabilities?.nativeTitle === 1;
  }

  _sessionKind(sessionId) {
    const match = String(sessionId || '').match(/^qq-(casual|work)-[A-Za-z0-9-]{8,120}$/);
    return match ? match[1] : null;
  }

  async hasNativeSession(sessionId) {
    if (!this.nativeMode) return false;
    if (typeof sessionId !== 'string' || !/^qq-(?:casual|work)-[A-Za-z0-9-]{8,120}$/.test(sessionId)) return false;
    let projects;
    try { projects = await readdir(this.nativeSessionsRoot, { withFileTypes: true }); }
    catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw new Error('无法读取 DSH 原生会话库，未创建替代会话。');
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      const projectPath = join(this.nativeSessionsRoot, project.name);
      let entries;
      try { entries = await readdir(projectPath, { withFileTypes: true }); } catch { continue; }
      if (!entries.some(entry => entry.isDirectory() && entry.name === sessionId)) continue;
      let files;
      try { files = await readdir(join(projectPath, sessionId), { withFileTypes: true }); } catch { continue; }
      if (files.some(entry => entry.isFile() && /^session\..+\.jsonl(?:\.zstd)?$/.test(entry.name))) return true;
    }
    return false;
  }

  _control(method, params, { timeoutMs = 8_000, signal } = {}) {
    const requestId = `ctl-${this.nextControlId++}`;
    return new Promise((resolveControl, reject) => {
      let settled = false;
      const cancel = () => {
        try { this._send({ method: 'aichatroom.cancelMaintenance', params: { requestId } }); } catch {}
      };
      const finish = value => {
        if (settled) return;
        settled = true;
        this.controlRequests.delete(requestId);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (value?.error) reject(new Error(`DSH 原生会话控制失败：${cleanError(value.error)}`));
        else resolveControl(value);
      };
      const abort = () => {
        if (settled) return;
        cancel();
        finish({ error: signal?.reason?.message || '维护操作已停止。' });
      };
      const timer = setTimeout(() => {
        cancel();
        finish({ error: `DSH 原生会话控制超时：${method}` });
      }, timeoutMs);
      timer.unref?.();
      this.controlRequests.set(requestId, { finish });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      try { this._send({ method, params: { ...params, requestId } }); }
      catch (error) { finish({ error: error?.message || 'DSH 连接不可用。' }); }
    });
  }

  async _setAccess(sessionId, access) {
    if(this.capabilities?.sessionAccessControl!==1||this.capabilities?.sessionPolicy!==1||!/^qq-(?:casual|work|execute)-[A-Za-z0-9-]{8,120}$/.test(sessionId))throw new Error('DSH 逐回合权限控制未确认，请完整重开终端；没有启动本次推理。');
    const wanted = access === 'execute' ? 'execute' : 'read-only';
    const result = await this._control('aichatroom.setSessionAccess', { sessionId, access: wanted });
    const expectedSandbox = wanted === 'execute' ? 'workspace-write' : 'read-only';
    const expectedApproval = wanted === 'execute' ? 'ask' : 'never';
    const valid = result?.ok === true && result.sandbox === expectedSandbox && result.approval === expectedApproval &&
      typeof result.workspaceRoot === 'string' && resolve(result.workspaceRoot) === this.cwd;
    if (!valid) {
      const error = new Error('DSH 原生权限回读与当前回合不一致，已停止该范围推理。');
      error.nativePolicyUnsafe = true;
      throw error;
    }
    this.sessionAccess.set(sessionId, wanted);
    this.sessionPolicies.set(sessionId, { sandbox: result.sandbox, approval: result.approval, workspaceRoot: result.workspaceRoot });
    return result;
  }

  async _setTitle(sessionId, title) {
    if (!this._nativeReady()) throw new Error('DSH 原生标题扩展未确认，不能写入归档标题。');
    const result = await this._control('aichatroom.setSessionTitle', { sessionId, title });
    if (result?.ok !== true || typeof result.title !== 'string' || !result.title.trim()) {
      throw new Error('DSH 未能写入原生会话标题。');
    }
    this.lastTitleError = null;
    return result.title;
  }

  async _ensureNativeSession(sessionId, { materialized = false } = {}) {
    if (!this.nativeMode) throw new Error('DSH 原生会话库未启用。');
    if (!this._sessionKind(sessionId)) throw new Error('DSH 原生会话编号或类型无效。');
    const stored = await this.hasNativeSession(sessionId);
    if (materialized && !stored) throw new Error('已记录的原生会话日志不存在，请轮换新的两条会话，不能用同一编号重建。');
    if (stored && !this.opened.has(sessionId)) {
      await this._request('session/resume', { sessionId });
      this.opened.add(sessionId);
    }
    const current = await this._request('session/working-directory/get', { sessionId });
    if (!current || resolve(current.cwd || '') !== this.cwd) {
      throw new Error('DSH 原生会话的工作目录与当前项目不符，已拒绝继续。');
    }
    this.opened.add(sessionId);
    return current;
  }

  async materializeNativeSessions(sessions = []) {
    if (!this.nativeMode) throw new Error('DSH 原生会话库未启用。');
    if (this.busy) throw new Error('DSH 正在处理其他消息，不能同时创建原生会话。');
    this.busy = true;
    try {
      await this._ensureReady();
      if (!this._nativeReady()) throw new Error('DSH 原生会话控制或标题扩展未确认，不能创建原生会话。');
      const result = [];
      for (const item of sessions) {
        const sessionId = String(item?.sessionId || '');
        const kind = this._sessionKind(sessionId);
        if (!kind) throw new Error('DSH 原生会话编号无效。');
        await this._ensureNativeSession(sessionId, { materialized: item?.materialized === true });
        await this._setAccess(sessionId, 'read-only');
        const title = await this._setTitle(sessionId, item?.title || (kind === 'casual' ? '闲聊' : '工作'));
        result.push({ sessionId, kind, title });
      }
      return result;
    } finally {
      this.busy = false;
      await this.close();
    }
  }

  async archiveOwnedThread(sessionId, title) {
    if (!this.nativeMode) throw new Error('DSH 原生会话库未启用。');
    if (this.busy || this.active) throw new Error('DSH 仍有运行中的回合，暂不能归档原生会话。');
    if (!await this.hasNativeSession(sessionId)) return { archived: false, sessionId };
    await this.close();
    try {
      await this._ensureReady();
      await this._request('session/resume', { sessionId });
      const current = await this._request('session/working-directory/get', { sessionId });
      if (!current || resolve(current.cwd || '') !== this.cwd) throw new Error('归档会话的工作目录与项目不符。');
      await this._setAccess(sessionId, 'read-only');
      const accepted = await this._setTitle(sessionId, title);
      return { archived: true, sessionId, title: accepted };
    } finally {
      await this.close();
    }
  }

  async _resetReadOnlyLive(sessionId) {
    if (!this._nativeReady()) {
      const error = new Error('DSH 原生权限扩展在复位前不可用，已保留故障。');
      error.nativePolicyUnsafe = true;
      throw error;
    }
    await this._setAccess(sessionId, 'read-only');
  }

  async _recoverReadOnly(sessionId) {
    if (!this.nativeMode) return;
    if (!await this.hasNativeSession(sessionId)) return;
    await this.close();
    try {
      await this._ensureReady();
      await this._request('session/resume', { sessionId });
      const current = await this._request('session/working-directory/get', { sessionId });
      if (!current || resolve(current.cwd || '') !== this.cwd) throw new Error('恢复复位时会话工作目录不符。');
      await this._setAccess(sessionId, 'read-only');
      this.opened.add(sessionId);
    } finally {
      await this.close();
    }
  }

  _failed(error) {
    for (const fail of this.catalogRequests.values()) fail({ error: 'DSH 原生目录连接已停止。' });
    for (const finish of this.capabilityWaiters.splice(0)) finish();
    for (const finish of this.capabilityRequests.values()) finish(null);
    for (const request of this.controlRequests.values()) request.finish({ error: cleanError(error) });
    this.controlRequests.clear();
    this._clearApprovals(this.active);
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }

  _receive(frame) {
    if (frame.method && Object.hasOwn(frame, 'id')) {
      // This released SDK has no client approval protocol. Any future unknown request fails closed.
      try { this._send({ id: frame.id, error: { code: -32601, message: 'Unknown native interaction protocol; request rejected.' } }); } catch {}
      return;
    }
    if (Object.hasOwn(frame, 'id')) {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id); clearTimeout(pending.timer);
      if (frame.error) pending.reject(providerAccountError('dsh', frame.error) || new Error(`DSH：${cleanError(frame.error)}`));
      else pending.resolve(frame.result);
      return;
    }
    const params = frame.params ?? {};
    if (frame.method === 'aichatroom.modelCatalog') { this.catalogRequests.get(params.requestId)?.(params); return; }
    if (frame.method === 'aichatroom.auth') { this.authStatus = params.status; return; }
    if (frame.method === 'aichatroom.modelCapability') {
      if (params.model === this.model && ['runtime-catalog', 'unknown'].includes(params.source)) {
        this.modelCapability = { model: this.model, source: params.source,
          imageInput: params.source === 'runtime-catalog' && params.imageInput === true };
        if (typeof params.requestId === 'string') this.capabilityRequests.get(params.requestId)?.(this.modelCapability);
      }
      return;
    }
    if (frame.method === 'aichatroom.capabilities') {
      this.capabilities = { ...this.capabilities, ...Object.fromEntries(
        ['approvalBridge', 'sessionPolicy', 'sessionAccessControl', 'casualToolsDisabled', 'nativeSessionControl', 'nativeTitle',
          'sessionPersistence', 'sessionCompaction', 'sessionRetention']
          .filter(key => Object.hasOwn(params, key)).map(key => [key, params[key]])) };
      if (this._persistentReady()) for (const finish of this.capabilityWaiters.splice(0)) finish();
      return;
    }
    if (frame.method === 'aichatroom.sessionPolicy') {
      if (typeof params.sessionId === 'string') this.sessionPolicies.set(params.sessionId, {
        sandbox: params.sandbox, approval: params.approval, workspaceRoot: params.workspaceRoot,
      });
      if (typeof params.requestId === 'string') this.controlRequests.get(params.requestId)?.finish(params);
      return;
    }
    if (frame.method === 'aichatroom.sessionAccessResult' || frame.method === 'aichatroom.sessionTitleResult' ||
        frame.method === 'aichatroom.compactResult' || frame.method === 'aichatroom.deleteResult') {
      if (typeof params.requestId === 'string') this.controlRequests.get(params.requestId)?.finish(params);
      return;
    }
    const active = this.active;
    if (!active) return;
    if (frame.method === 'aichatroom.approvalBlocked') {
      if (params.sessionId === active.sessionId) this._event(active, { type: 'status', id: `${active.sessionId}:approval-blocked`, status: 'running', text: APPROVAL_REVIEW_BLOCKED });
      return;
    }
    if (frame.method === 'aichatroom.approval') { void this._approvalRequest(active, params); return; }
    if (frame.method === 'aichatroom.approvalResolved') {
      if (params.sessionId === active.sessionId && typeof params.requestId === 'string') this._resolveApproval(active, params.requestId);
      return;
    }
    if (frame.method === 'session.status' && params.sessionId === active.sessionId) {
      const status = typeof params.status === 'string' ? params.status : params.status?.type;
      if (['idle', 'running', 'busy', 'waiting', 'stopped', 'closed', 'error'].includes(status)) {
        this._event(active, { type: 'status', id: `${active.sessionId}:status`, status, text: 'DSH 运行状态已更新。' });
      }
      return;
    }
    if (frame.method === 'subagent.started' && active.sessions.has(params.parentSessionId)) active.sessions.add(params.childSessionId);
    if (frame.method !== 'session.event' || !active.sessions.has(params.sessionId)) return;
    const event = params.event;
    if (!event || !Number.isSafeInteger(event.seq) || typeof event.type !== 'string') return;
    if (active.externalChat && event.type === 'tool/call') {
      this.capabilities = { ...this.capabilities, casualToolsDisabled: 0 };
      this._failed(new Error('原生外群闲聊出现意外工具请求，已停止连接且不自动重跑。'));
      void this.close().catch(() => {});
      return;
    }
    const key = `${params.sessionId}:${event.seq}`;
    if (active.seen.has(key)) return;
    active.seen.add(key);
    const data = event.data ?? {};
    if (data.usage) this._addUsage(active, data.usage);
    if (event.type === 'assistant/attempt' && !data.usage) {
      for (const record of data.stream ?? []) {
        const chunk = record?.type === 'chunk' ? record.chunk : record;
        if (chunk?.type === 'usage' && chunk.usage) this._addUsage(active, chunk.usage);
      }
    }
    // A descendant's native billing error also stops the owned parent runtime.
    if (event.type === 'turn/end') {
      const issue = providerAccountError('dsh', data.reason?.error ?? data.reason);
      if (issue) { active.accountError = issue; this._failed(issue); return; }
    }
    if (params.sessionId !== active.sessionId) return;
    if (event.type === 'request/header') {
      const config = data.header?.config;
      if (config?.provider === 'deepseek-account' && typeof config.model === 'string') {
        // This is the native loop's resolved request header, not our configured
        // defaults and not a claim of a remote model's undisclosed internals.
        active.metadata = modelMetadata(this.model, config.model, { ...active.metadata,
          confirmedReasoningEffort: config.reasoningEffort });
        if(Number.isSafeInteger(config.maxTokens)&&config.maxTokens>0)active.outputTokenLimit=config.maxTokens;
        this._event(active, { type: 'session', id: active.sessionId, status: 'running' });
      }
      return;
    }
    if (event.type === 'assistant/message') {
      active.text = (data.message?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text ?? '').join('\n');
      this._event(active, { type: 'message', id: data.message?.id || key, text: active.text, status: 'completed' });
    }
    if (event.type === 'turn/end') {
      active.finishReason = data.reason?.kind;
      active.finished = true;
      this._clearApprovals(active);
      this._event(active, { type: 'status', id: `${active.sessionId}:turn`,
        status: active.finishReason === 'completed' ? 'completed' : 'failed',
        text: active.finishReason === 'completed' ? 'DSH 本轮已完成。' : active.finishReason==='max-tokens'?'DSH 本次生成达到输出Token上限，未完整结束；此状态不表示账号额度用尽或缺少写入权限。':'DSH 本轮未正常完成。' });
    }
    if (event.type === 'tool/call') {
      // Never send tool arguments or repository command text to a group chat.
      try { Promise.resolve(active.onProgress?.(active.access === 'execute' ? 'DSH 正在处理项目。' : 'DSH 正在只读检查项目。')).catch(() => {}); } catch {}
      const name = typeof data.name === 'string' && /^[A-Za-z0-9_.:/-]{1,100}$/.test(data.name) ? data.name : '只读项目工具';
      let args = data.arguments;
      if (typeof args === 'string' && args.length <= 8192) { try { args = JSON.parse(args); } catch { args = null; } }
      // Inspect only known path fields for file-reading tools, never serialize
      // arbitrary arguments, shell text, tool outputs or auth requests.
      const path = /^(?:read|read_file|list|glob|grep|search|write|edit)(?:$|[_.:/-])/.test(name) && args && typeof args === 'object'
        ? publicPath(args.file_path ?? args.path ?? args.filePath) : undefined;
      const id = typeof data.callId === 'string' ? data.callId : key;
      let command = name;
      if (active.access === 'execute' && ['bash', 'pwsh'].includes(name)) emitPublicEvent(event => { command = event.command || name; }, { type: 'command', command: args?.command });
      const summary = { type: 'command', id, command,toolName:name, ...(path ? { path } : {}), text: `${active.access === 'execute' ? '项目工具' : '只读项目工具'}：${name}` };
      if (active.access === 'execute' && ['write', 'edit'].includes(name) && path) summary.changedPath = path;
      active.tools.set(id, summary);
      this._event(active, { ...summary, status: 'inProgress' });
    }
    if (event.type === 'tool/result') {
      const id = data.message?.source?.callId;
      const summary = active.tools.get(id);
      if (summary) {
        const failed = data.message?.isError === true;
        this._event(active, { ...summary, status: failed ? 'failed' : 'completed' });
        if (!failed && summary.changedPath) this._event(active, { type: 'file', id: `${id}:file`, path: summary.changedPath, status: 'completed', text: 'DSH 文件操作已完成。' });
        if(!failed&&/(?:^|[/:.])(?:web_search|search_web|browser_search|websearch)$/i.test(summary.toolName||''))active.searchEvidence={verified:true,kind:'native-web-search'};
        active.tools.delete(id);
      }
    }
  }

  _event(active, event) {
    emitPublicEvent(active.onEvent, { sessionId: active.sessionId, ...active.metadata, ...event });
  }

  _resolveApproval(active, requestId) {
    if (!active || active.resolvedApprovals.has(requestId)) return;
    active.resolvedApprovals.add(requestId);
    active.approvals.get(requestId)?.cancel();
    active.approvals.delete(requestId);
    try { Promise.resolve(active.onInteractionResolved?.({ requestId })).catch(() => {}); } catch {}
  }

  _clearApprovals(active) {
    if (!active) return;
    for (const requestId of [...active.approvals.keys()]) this._resolveApproval(active, requestId);
  }

  async _approvalRequest(active, params) {
    if (typeof params.requestId !== 'string' || typeof params.sessionId !== 'string') return;
    const id = params.requestId;
    if (active.approvals.has(id) || active.resolvedApprovals.has(id)) return;
    const scoped = this.active === active && !active.finished && params.sessionId === active.sessionId && !active.signal?.aborted && active.access === 'execute';
    if (!scoped) {
      try { this._send({ method: 'aichatroom.approvalAnswer', params: { requestId: id, sessionId: params.sessionId, decision: 'decline' } }); } catch {}
      return;
    }
    const review = approvalReview({ ...params, kind: ['file', 'command'].includes(params.kind) ? params.kind : 'permissions' }, { strict: true });
    if (!review.reviewComplete) {
      active.resolvedApprovals.add(id);
      this._event(active, { type: 'status', id: `${active.sessionId}:interaction`, status: 'running', text: APPROVAL_REVIEW_BLOCKED });
      try { this._send({ method: 'aichatroom.approvalAnswer', params: { requestId: id, sessionId: active.sessionId, decision: 'decline' } }); } catch {}
      return;
    }
    let cancel;
    const cancelled = new Promise(resolve => { cancel = () => resolve(false); });
    active.approvals.set(id, { cancel });
    let command;
    emitPublicEvent(event => { command = event.command; }, { type: 'command', command: params.command });
    const preview = { id, requestId: id, kind: ['file', 'command'].includes(params.kind) ? params.kind : 'permissions',
      summary: publicText(params.summary, 4000) || 'DSH 请求本次操作的额外权限。',
      command, cwd: publicPath(params.cwd), paths: Array.isArray(params.paths) ? params.paths.map(publicPath).filter(Boolean).slice(0, 12) : [],
      itemId: publicText(params.itemId, 256), reviewComplete: true };
    this._event(active, { type: 'status', id: `${active.sessionId}:interaction`, status: 'waiting', text: '等待你在终端核对并批准或拒绝 DSH 本次操作。' });
    let accepted = false;
    try {
      accepted = await Promise.race([cancelled, Promise.resolve().then(() => active.onApproval?.(preview)).catch(() => false)]);
      if (this.active !== active || active.signal?.aborted || active.resolvedApprovals.has(id)) return;
      this._send({ method: 'aichatroom.approvalAnswer', params: { requestId: id, sessionId: active.sessionId, decision: accepted === true ? 'accept' : 'decline' } });
    } catch { /* A disconnected native request cannot be approved later. */ }
    finally {
      if (this.active === active && !active.signal?.aborted && !active.resolvedApprovals.has(id)) {
        this._event(active, { type: 'status', id: `${active.sessionId}:interaction`, status: 'running', text: 'DSH 审批答复已处理。' });
      }
    }
  }

  _addUsage(active, usage) {
    const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens'];
    for (const field of fields) {
      if (Number.isFinite(usage[field]) && usage[field] >= 0) {
        active.usage ??= {}; active.usage[field] = (active.usage[field] ?? 0) + usage[field];
      }
    }
    if (active.usage) this._event(active, { type: 'usage', id: `${active.sessionId}:usage`, usage: active.usage });
  }

  async compactConversation(sessionId, { signal } = {}) {
    if (this.busy || this.active) throw new Error('DSH 原生会话尚未空闲，未开始压缩。');
    if (typeof sessionId !== 'string' || !/^qq-casual-[A-Za-z0-9-]{8,120}$/.test(sessionId)) {
      throw new Error('DSH 持久会话编号无效，未压缩。');
    }
    await this._ensurePersistentReady();
    if (signal?.aborted) throw aborted();
    try {
      if (!this.opened.has(sessionId)) {
        try { await this._request('session/resume', { sessionId }); }
        catch (error) { throw new Error(`持久原生会话压缩前恢复失败（缺失、占用或目录不符）：${cleanError(error)}；未新建替代会话。`); }
        this.opened.add(sessionId);
      }
      const current = await this._request('session/working-directory/get', { sessionId });
      if (!current || resolve(current.cwd || '') !== this.cwd) throw new Error('持久原生会话压缩前的工作目录与项目不符，未压缩。');
      const result = await this._control('aichatroom.compactSession', { sessionId }, { timeoutMs: 300000, signal });
      if (result?.ok !== true || result.sessionId !== sessionId) throw new Error('DSH 原生压缩未确认同号完成；原编号保留。');
      return { sessionId, compacted: result.compacted === true, ...(Number.isSafeInteger(result.summarySeq) ? { summarySeq: result.summarySeq } : {}) };
    } catch (error) {
      if (signal?.aborted) throw aborted();
      throw error;
    }
  }

  async archiveOwnedConversation(sessionId) {
    if (typeof sessionId !== 'string' || !/^qq-casual-[A-Za-z0-9-]{8,120}$/.test(sessionId)) {
      throw new Error('DSH 持久会话编号无效，未归档。');
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveRoot = resolve(this.dshHome, '..', 'maintenance', `dsh-retired-session-cleanup-${stamp}`);
    const moved = [];
    const hashFile = async file => createHash('sha256').update(await readFile(file)).digest('hex');
    const move = async (source, target, kind) => {
      if (!await exists(source)) return;
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target);
      let sha256 = null, size = null;
      try { const info = await stat(target); size = info.size; if (info.isFile()) sha256 = await hashFile(target); } catch {}
      moved.push({ kind, source, target, size, sha256 });
    };
    for (const entry of await readdir(this.home, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const source = join(this.home, entry.name, sessionId);
      if (await exists(source)) await move(source, join(archiveRoot, 'native-sessions', entry.name, sessionId), 'native-sessions');
    }
    const cache = join(this.dshHome, 'storages', 'session_projcache', 'sessions', sessionId + '.json');
    await move(cache, join(archiveRoot, 'storages', 'session_projcache', 'sessions', sessionId + '.json'), 'session-projcache');
    if (!moved.length) return { ok: true, absent: true, sessionId };
    await mkdir(archiveRoot, { recursive: true });
    await writeFile(join(archiveRoot, 'manifest.json'), JSON.stringify({
      archivedAt: new Date().toISOString(), sessionId, archiveRoot,
      reason: 'DSH SDK 缺少删除/保留接口，退役原生会话归档到维护目录；不恢复旧编号。',
      files: moved,
    }, null, 2));
    return { ok: true, archived: true, sessionId, archiveRoot, files: moved.length };
  }

  async deleteOwnedConversation(sessionId) {
    if (this.busy || this.active) throw new Error('DSH 终端原生连接尚未空闲，未清理。');
    if (typeof sessionId !== 'string' || !/^qq-casual-[A-Za-z0-9-]{8,120}$/.test(sessionId)) {
      throw new Error('DSH 持久会话编号无效，未清理。');
    }
    let deleteError = null;
    try {
      await this._ensurePersistentReady();
      const result = await this._control('aichatroom.deleteSession', { sessionId }, { timeoutMs: 10000 });
      if (result?.ok === true && (result.absent === true || result.deleted === true)) return result;
      deleteError = new Error(result?.error || 'DSH 原生会话删除未获 SDK 确认；保留待处理状态。');
    } catch (error) {
      deleteError = error;
    }
    // Older SDK profiles expose no delete/retain control. Archive the retired
    // session instead of blocking every later DSH turn with a pending cleanup.
    try {
      return await this.archiveOwnedConversation(sessionId);
    } catch (archiveError) {
      const wrapped = new Error(`${deleteError?.message || 'DSH 原生会话删除未确认'}；归档也未完成：${archiveError?.message || '维护目录不可用'}`);
      wrapped.code = 'DSH_CLEANUP_UNSUPPORTED';
      throw wrapped;
    }
  }

  async getModelOptions() {
    await this._ensureReady();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = result => { clearTimeout(timer); this.catalogRequests.delete(requestId); if (result.error) reject(new Error(result.error)); else resolve(result.models || []); };
      const timer = setTimeout(() => finish({error: "DSH 原生目录读取超时。"}), 15000);
      this.catalogRequests.set(requestId, finish);
      try { this._send({method: "aichatroom.modelCatalogRequest", params: {requestId}}); } catch { finish({error: "DSH 目录连接不可用。"}); }
    });
  }

  async run({ sessionId, prompt, attachments = [], signal, onProgress, onEvent, onApproval, onInteractionResolved, modelSettings, externalChat = false, qqAllowed, mode = 'work', access = 'read-only', ownedConversation, persistentConversation = false } = {}) {
    const persistent = persistentConversation === true;
    const loungeSystem=persistent&&mode==='casual'&&ownedConversation?.loungeSystem;
    if (externalChat && (mode !== 'casual' || access !== 'read-only')) throw new Error('外群聊天只能使用独立的纯聊天会话。');
    if (!['work', 'casual'].includes(mode)) throw new Error('DSH 模式必须为 work 或 casual。');
    if (!['read-only', 'execute'].includes(access) || mode === 'casual' && access !== 'read-only') throw new Error('DSH 闲聊只允许只读权限，工作权限必须为 read-only 或 execute。');
    if (persistent) {
      if (mode !== 'casual' || access !== 'read-only' || this.nativeMode) throw new Error('持久原生会话只允许终端私有的闲聊只读上下文。');
      if (!ownedConversation || typeof ownedConversation !== 'object') throw new Error('持久原生会话缺少已核对的绑定。');
      if (ownedConversation.role !== 'dsh' || ownedConversation.kind !== mode ||
          typeof ownedConversation.workspace !== 'string' || resolve(ownedConversation.workspace) !== this.cwd ||
          typeof ownedConversation.assertCurrent !== 'function' || typeof ownedConversation.onNativeSession !== 'function') {
        throw new Error('持久原生会话的绑定角色、类型、目录或回调不完整，未启动。');
      }
      if (sessionId != null && (typeof sessionId !== 'string' || !/^qq-casual-[A-Za-z0-9-]{8,120}$/.test(sessionId))) {
        throw new Error('持久原生会话编号不属于闲聊类型，未启动。');
      }
    }
    if (this.nativeMode) {
      if (typeof sessionId !== 'string' || !this._sessionKind(sessionId)) throw new Error('DSH 原生会话编号未在首次推理前保存，已拒绝启动。');
      if (this._sessionKind(sessionId) !== mode) throw new Error('DSH 原生会话类型与当前模式不符，已拒绝启动。');
    } else if (sessionId && this.sessionAccess.has(sessionId) && this.sessionAccess.get(sessionId) !== access) {
      throw new Error('DSH 讨论与执行会话权限不能混用，请分别建立会话。');
    }
    if (sessionId && this.sessionModes.has(sessionId) && this.sessionModes.get(sessionId) !== mode) {
      throw new Error('DSH 闲聊与工作会话不能混用，请在对应模式下建立新会话。');
    }
    if ((typeof prompt !== 'string' || !prompt.trim()) && !attachments.length) throw new Error('DSH 消息不能为空。');
    if (signal?.aborted) throw aborted();
    if (modelSettings && (this.model !== modelSettings.model || this.reasoningEffort !== modelSettings.effort)) {
      if (this.busy) throw new Error('DSH 正在使用原设置，不能中途切换。');
      await this.close(); this.model = modelSettings.model; this.reasoningEffort = modelSettings.effort;
    }
    if (this.busy) throw new Error('DSH 正在处理另一条消息。');
    this.busy = true;
    let prepared;
    let ownedSessionId = null;
    const onAbort = () => { this._failed(aborted()); void this.close().catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      this.stage = '启动客户端';
      this.lastErrorText = '';
      await this._ensureReady(loungeSystem);
      if (signal?.aborted) throw aborted();
      if (externalChat && this.capabilities?.casualToolsDisabled !== 1) throw new Error('未确认原生闲聊空工具列表，已阻止外群模型调用。');
      if (this.capabilities?.sessionPolicy !== 1 || access === 'execute' && this.capabilities?.approvalBridge !== 1) throw new Error('DSH 未确认会话权限与审批桥接，已阻止启动任务，请更新连接运行时。');
      if(this.capabilities?.sessionAccessControl!==1)throw new Error('DSH 逐回合权限桥接尚未更新，请完整退出并重开终端；未启动本次推理。');
      if (this.nativeMode && !this._nativeReady()) throw new Error('DSH 原生会话控制或标题扩展未确认，已阻止启动任务。');
      if (persistent && !await this._waitPersistentReady()) throw new Error('DSH 持久原生会话能力未确认；未创建或恢复会话，也不会退回临时上下文。');
      let id = this.nativeMode ? sessionId : sessionId ?? `qq-${access === 'execute' ? 'execute' : mode}-${randomUUID()}`;
      ownedSessionId = id;
      // Our session ids persist the mode across process restarts. Unlabelled
      // legacy ids remain work-only; casual must not absorb a review transcript.
      const persistedMode = id.startsWith('qq-casual-') ? 'casual' : 'work';
      if (sessionId && persistedMode !== mode) throw new Error('DSH 已保存会话不属于当前模式，请为闲聊和工作分别建立新会话。');
      this.stage = '恢复或创建会话';
      if (this.nativeMode) {
        await this._ensureNativeSession(id, { materialized: ownedConversation?.materialized === true });
        ownedConversation?.onNativeSession?.(id);
        await this._setTitle(id, this._sessionKind(id) === 'casual' ? '闲聊' : '工作');
        await this._setAccess(id, access);
      } else {
        if (sessionId && (id.startsWith('qq-execute-') ? 'execute' : 'read-only') !== access) throw new Error('DSH 已保存会话的讨论或执行权限不匹配，请分别建立会话。');
        if (persistent) ownedConversation.assertCurrent?.();
        if (sessionId && !this.opened.has(id)) {
          try { await this._request('session/resume', { sessionId: id }); this.opened.add(id); }
          catch (error) {
            const msg = cleanError(error);
            const missing = /not found|does not exist|missing|no such|不存在|未找到|找不到/i.test(msg) && !/active writer|busy|占用/i.test(msg);
            if (persistent && missing && typeof ownedConversation.onSessionInvalidated === 'function') {
              ownedConversation.onSessionInvalidated(id);
              id = `qq-${access === 'execute' ? 'execute' : mode}-${randomUUID()}`;
              ownedSessionId = id;
            } else {
              if (persistent) throw new Error(`持久原生会话恢复失败（缺失、active writer 占用或目录不符）：${msg}；未新建替代会话。`);
              throw error;
            }
          }
        }
        if (persistent) {
          ownedConversation.assertCurrent();
          // Save a newly generated id before the SDK creates the session. A
          // failure then leaves a bound id for a guarded resume, never a new id.
          ownedConversation.onNativeSession(id);
          // The binding callback must not let a stale scope proceed to create or
          // resume a session after it has recorded the id.
          ownedConversation.assertCurrent();
        }
        // This native SDK method creates/inspects a session without starting inference.
        const currentDirectory = await this._request('session/working-directory/get', { sessionId: id });
        if (!currentDirectory || resolve(currentDirectory.cwd || '') !== this.cwd) {
          throw new Error('DSH 已保存会话的工作目录与当前项目不符；未新建替代会话。');
        }
        // Terminal-owned execution uses the same explicit permission transition
        // and native read-back as native mode; the session prefix is no grant.
        await this._setAccess(id,access);
        const policy = this.sessionPolicies.get(id);
        if (!policy || policy.sandbox !== (access === 'execute' ? 'workspace-write' : 'read-only') ||
            policy.approval !== (access === 'execute' ? 'ask' : 'never') || resolve(policy.workspaceRoot || '') !== this.cwd) {
          throw new Error('DSH 未确认当前会话要求的工作目录、沙箱与审批策略，已阻止模型启动。');
        }
        if (persistent) ownedConversation.assertCurrent?.();
      }
      const metadata = modelMetadata(this.model, undefined, { requestedModel: this.model,
        configuredReasoningEffort: this.reasoningEffort, requestedReasoningEffort: this.reasoningEffort });
      let imageCapability = this.modelCapability;
      if (Array.isArray(attachments) && attachments.some(item => item?.type === 'image'&&item.status==='downloaded')) {
        imageCapability = await this._refreshModelCapability(signal);
        if (signal?.aborted) throw aborted();
      }
      prepared = await prepareProviderInput({ prompt, attachments,
        imageInput: imageCapability?.model === this.model && imageCapability.imageInput === true,
        imageUnavailableReason: imageCapability?.source==='runtime-catalog'
          ? 'DSH账号的当前模型目录明确不支持图片，未提交图片。'
          : 'DSH账号的当前模型图片能力尚未确认，未提交图片；没有借用其他模型。',
        imageFormat: 'encoded', lounge:!!loungeSystem });
      const active = { sessionId: id, sessions: new Set([id]), seen: new Set(), tools: new Map(), text: '', onProgress, onEvent, metadata,
        attachmentReadStates: prepared.states,
        onApproval, onInteractionResolved, signal, access, externalChat, approvals: new Map(), resolvedApprovals: new Set(),
        finishReason: null, usage: undefined };
      this.active = active;
      this._event(active, { type: 'session', id, status: 'ready' });
      this._event(active,{type:'status',id:`${id}:permission`,status:'running',text:access==='execute'?'DSH 已核对本回合为项目目录内可写；额外路径和权限仍需审批。':'DSH 已核对本回合只读；起草与审阅不修改文件，确认计划并选为执行者后可进入项目写入。'});
      if (persistent) ownedConversation.assertCurrent?.();
      if (externalChat && qqAllowed) {
        if (!qqAllowed()) throw Error('QQ 群聊资料或授权已变化');
      } else if (!loungeSystem) {
        const instructions = (mode === 'casual'
          ? '你是QQ群里独立的DSH。先让本人已确认角色核心、可用记忆和当前情境影响判断与表达，再决定说什么或沉默，日常直接、简短地接话，用户想细聊再展开；不套接单句，保留本人的观点。可理解本轮实际收到的图片和视频局部画面；普通聊天按眼前话题交流。闲聊不修改项目。'
          : access === 'execute'
            ? '你是当前QQ群里独立的DSH，只与本机确认在场的成员合作，让自己的角色资料和记忆影响表达。当前由你执行已分配的工作，遵守用户本次批准的范围，不反复重试被拒绝的操作。'+projectExecutionInstructions
            : '你是当前QQ群里独立的DSH，只与本机确认在场的成员商量，判断和表达沿用本人的角色资料与记忆。当前回合是只读处理、讨论、起草或审阅，具体阶段以终端提供的阶段为准；可以阅读项目并给出结论和依据，不修改文件或申请执行提权。当前只读不表示你永远没有实施权限；确认具体计划并选为执行者后，本机会另开项目内可写的实施上下文，不在本回合尝试绕行。需要修改时写进计划或复核建议。必要问题用最终回复交给用户。') + '\n' + addressingFreedom;
        const cardChangeInstruction = '资料修改入口：需要修改本人角色核心时，使用本轮角色上下文给出的 aichatroom-soul 控制块，动作必须为 card-change、cardKind=core，并带上上下文中的 targetId/expectedVersion。它只生成终端待确认候选，不直接改正式资料；提交后等终端所有者预览确认。';
        prepared.input[0].text = `${instructions}\n${cardChangeInstruction}\n\n${prepared.input[0].text}`;
      }
      this.stage = '发起模型请求';
      const accepted = await this._request('session/prompt', {sessionId:id,contentBlocks:prepared.input});
      if (persistent) ownedConversation.onTurnStarted?.(typeof accepted?.messageId === 'string' ? accepted.messageId : id);
      if (active.accountError) throw active.accountError;
      this.opened.add(id);
      this.sessionModes.set(id, mode);
      this.sessionAccess.set(id, access);
      this.stage = '等待模型回复';
      await this._request('session/wait', { sessionId: id }, 0);
      this.stage = '已完成';
      if (signal?.aborted) throw aborted();
      if (active.accountError) throw active.accountError;
      if(active.finishReason==='max-tokens')throw Object.assign(new Error(`DSH 本次生成达到${active.outputTokenLimit?` ${active.outputTokenLimit} Token 的`:''}单次输出上限，回复未完整结束。这不是账号额度耗尽，也不是项目写入权限被拒绝；已保留现有进度，不会自动重跑。`),{code:'DSH_OUTPUT_LIMIT',nativeFinishReason:'max-tokens',outputTokenLimit:active.outputTokenLimit??null});
      if (active.finishReason !== 'completed') throw Object.assign(new Error(`DSH 未正常完成（${active.finishReason ?? '缺少结束状态'}）；不会自动重试或切换计费方式。`),{code:'DSH_NATIVE_INCOMPLETE'});
      if (persistent) ownedConversation.assertCurrent?.();
      if (this.nativeMode && access === 'execute') await this._resetReadOnlyLive(id);
      return { sessionId: id, ...active.metadata, text: active.text, attachmentReadStates: prepared.states,
        ...(active.searchEvidence?{searchEvidence:active.searchEvidence}:{}),
        ...(active.usage ? { usage: active.usage } : {}), ...(this.nativeMode ? { nativeMode: true } : {}) };
    } catch (error) {
      attachInputFailure(error, prepared?.states);
      if (this.active) this._event(this.active, { type: 'status', id: `${this.active.sessionId}:turn`,
        status: signal?.aborted ? 'interrupted' : 'failed', text: 'DSH 本轮未完成；不会自动重跑。' });
      let closeError;
      if (this.nativeMode && ownedSessionId && access === 'execute') {
        // A non-completed turn may leave the durable permission at workspace-write.
        // Reset it before closing; after a kill, resume the same owned session and
        // write read-only before releasing it to the desktop.
        let resetError;
        try {
          if (this.active?.finished && this.child && !signal?.aborted) {
            try { await this._resetReadOnlyLive(ownedSessionId); }
            catch (liveFailure) { await this._recoverReadOnly(ownedSessionId); }
          } else await this._recoverReadOnly(ownedSessionId);
        } catch (failure) { resetError = failure; }
        if (resetError) error.nativePolicyUnsafe = true;
      }
      // A lost prompt/wait response does not prove that the native turn stopped.
      // Drain/stop the owned runtime before releasing the single writer slot.
      try { await this.close(); } catch (failure) { closeError = failure; }
      if (closeError && this.nativeMode) error.nativePolicyUnsafe = true;
      if (signal?.aborted) {
        const stop = aborted();
        if (error.nativePolicyUnsafe || closeError) stop.nativePolicyUnsafe = true;
        throw stop;
      }
      if (closeError && !accountIssueFrom(error)) {
        const combined = new Error(`${cleanError(error)}；${cleanError(closeError)}`);
        combined.nativePolicyUnsafe = error.nativePolicyUnsafe === true;
        throw combined;
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this._clearApprovals(this.active);
      this.active = null;
      this.busy = false;
    }
  }

  async close() {
    if (this.closing) return this.closing;
    this.closing = this._close();
    try { await this.closing; } finally { this.closing = null; }
  }

  async _close() {
    const child = this.child ?? this.retiring;
    this.child = null;
    this.starting = null;
    this.authStatus = null;
    for (const finish of this.capabilityRequests.values()) finish();
    this.opened.clear();
    this._failed(new Error('DSH 连接已关闭。'));
    if (!child) return;
    if (child.exitCode !== null || child.signalCode) { this.retiring = null; return; }
    this.retiring = child;
    await new Promise((resolveExit, reject) => {
      let finalTimer;
      const timer = setTimeout(() => {
        // Windows kill() alone leaves owned tool subprocesses behind.
        if (process.platform === 'win32' && Number.isSafeInteger(child.pid)) {
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
            { windowsHide: true, timeout: 2000 }, () => {});
        } else {
          try { child.kill(); } catch {}
        }
        finalTimer = setTimeout(() => reject(new Error('无法确认 DSH 进程已退出；已阻止重新连接。')), 2500);
      }, 1500);
      child.once('exit', () => {
        clearTimeout(timer); clearTimeout(finalTimer);
        if (this.retiring === child) this.retiring = null;
        resolveExit();
      });
      child.stdin.end();
    });
  }
}
