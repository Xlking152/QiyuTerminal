import {isArtGrant} from '../native-images.mjs';
import {qqLaunchArgs,qqThread,verifyQQThread} from './qq-codex-policy.mjs';
import { spawn, execFile } from 'node:child_process';
import {projectOperationScope,PROJECT_EXECUTION_INSTRUCTIONS} from '../project-permissions.mjs';
import path from 'node:path';
import fs from 'node:fs';
import {protectPrivatePathSync} from '../private-files.mjs';
import { createInterface } from 'node:readline';
import { emitPublicEvent, modelMetadata, publicText, publicPath } from './telemetry.mjs';
import { resolveCodexCommand } from './codex-command.mjs';
import { codexEnvironment } from '../provider-environment.mjs';
import { approvalReview, permissionReviewComplete, APPROVAL_REVIEW_BLOCKED } from './approval-review.mjs';
import { loungeImages, prepareProviderInput, attachInputFailure } from './attachments.mjs';
import { AccountIssueError, accountIssueFrom, providerAccountError, safeResetAt } from '../account-issue.mjs';

const abortError = () => Object.assign(new Error('Codex 任务已停止。'), { name: 'AbortError' });
const cleanError = (value) => String(value?.message ?? value ?? '未知错误')
  .replace(/\bsk-[\w-]+/g, '[已隐藏密钥]')
  .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]');
const isCompactionTurnError = error => /ActiveTurnNotSteerable|turn_kind\s*[:=]\s*Compact|active turn.*compact|仍在压缩|正在压缩/i.test(String(error?.message || error || ''));
const DESKTOP_CHAT = '你正在通过栖羽终端自由聊天，可理解直接提交的图片。';
const CASUAL_INSTRUCTIONS = '你是独立的Codex。让本人已确认角色核心、可用记忆和真实情境影响判断与表达，日常直接、简短地接话，用户想细聊再展开；不套承接句，保留本人的观点。可理解本次实际提交的图片和视频局部画面。闲聊不修改项目；工作意图与批准是两回事，不能宣称未经确认的实施已经发生。';

export function codexChildEnv(source = process.env) {
  return codexEnvironment(source);
}

/** Validate the backend's ordinary allowance snapshot, never a paid-credit balance. */
export function assertIncludedCodexUsage(snapshot, model) {
  const problem = (kind, message, resetAt) => Object.assign(new AccountIssueError({ role: 'codex', kind, resetAt }), { message });
  const unknown = () => problem('quota-unavailable', '无法确认 Codex 当前的会员包含额度，已暂停新任务。请在 Codex 中检查额度或更新客户端；不会自动改用 API 或购买额度。');
  if (snapshot?.ordinaryUsageAllowed === false) {
    throw problem('quota-exhausted', 'Codex 服务端当前不允许使用会员包含额度，已暂停新任务。请等待额度恢复；不会自动购买额度或改用 API。');
  }
  if (snapshot?.ordinaryUsageAllowed !== true) throw unknown();

  const entries = snapshot.rateLimitsByLimitId && typeof snapshot.rateLimitsByLimitId === 'object'
    ? Object.entries(snapshot.rateLimitsByLimitId).filter(([, bucket]) => bucket && typeof bucket === 'object') : [];
  // normalModelSlug describes a quota alias's presentation, not the ordinary
  // model's meter. Matching it would incorrectly combine reserve/other quotas.
  const exact = model ? entries.filter(([key, bucket]) => [key, bucket.limitId, bucket.limitName].includes(model)) : [];
  const ordinary = entries.filter(([key, bucket]) => (key === 'codex' || bucket.limitId === 'codex') && !bucket.normalModelSlug);
  let buckets = exact.length ? exact.map(([, bucket]) => bucket) : ordinary.map(([, bucket]) => bucket);
  if (!entries.length) {
    const legacy = snapshot.rateLimits;
    const isOrdinary = legacy && (!legacy.limitId || legacy.limitId === 'codex') && !legacy.normalModelSlug;
    if (isOrdinary) buckets = [legacy];
  }
  if (!buckets.length) throw unknown();
  const exhausted = buckets.flatMap(bucket => [bucket.primary, bucket.secondary]).filter(window => window?.usedPercent >= 100);
  const unknownReset = buckets.some(bucket => (bucket.rateLimitReachedType || bucket.spendControlReached === true || bucket.individualLimit?.remainingPercent <= 0) &&
    ![bucket.primary, bucket.secondary].some(window => window?.usedPercent >= 100));
  const resetAt = !unknownReset && exhausted.length && exhausted.every(window => safeResetAt(window.resetsAt))
    ? new Date(Math.max(...exhausted.map(window => Date.parse(safeResetAt(window.resetsAt))))).toISOString() : undefined;
  for (const bucket of buckets) {
    if (bucket.rateLimitReachedType || bucket.spendControlReached === true ||
        (Number.isFinite(bucket.individualLimit?.remainingPercent) && bucket.individualLimit.remainingPercent <= 0)) {
      throw problem('quota-exhausted', 'Codex 当前适用的额度已达到限制，已暂停新任务；不会使用额度重置或自动切换付费路线。', resetAt);
    }
    const windows = [bucket.primary, bucket.secondary].filter((window) => window != null);
    if (!windows.length) throw unknown();
    for (const window of windows) {
      if (!Number.isFinite(window.usedPercent) || window.usedPercent < 0) throw unknown();
      if (window.usedPercent >= 100) {
        throw problem('quota-exhausted', 'Codex 当前适用的会员额度窗口已用尽，已暂停新任务。请等待额度恢复；不会自动购买额度或改用 API。', resetAt);
      }
    }
  }
}

function usageLimitLevel(snapshot, model) {
  if (!snapshot || typeof snapshot !== 'object') return 'critical';
  if (snapshot.ordinaryUsageAllowed !== true) return 'critical';
  const entries = snapshot.rateLimitsByLimitId && typeof snapshot.rateLimitsByLimitId === 'object'
    ? Object.entries(snapshot.rateLimitsByLimitId).filter(([, b]) => b && typeof b === 'object') : [];
  const exact = model ? entries.filter(([k, b]) => [k, b.limitId, b.limitName].includes(model)) : [];
  const ordinary = entries.filter(([k, b]) => (k === 'codex' || b.limitId === 'codex') && !b.normalModelSlug);
  const buckets = exact.length ? exact.map(([, b]) => b) : ordinary.length ? ordinary.map(([, b]) => b) : (snapshot.rateLimits ? [snapshot.rateLimits] : []);
  if (!buckets.length) return 'critical';
  const isCritical = buckets.some(b =>
    b.rateLimitReachedType || b.spendControlReached === true ||
    (Number.isFinite(b.individualLimit?.remainingPercent) && b.individualLimit.remainingPercent <= 2) ||
    [b.primary, b.secondary].some(w => w && Number.isFinite(w.usedPercent) && w.usedPercent >= 98)
  );
  if (isCritical) return 'critical';
  const isHigh = buckets.some(b =>
    (Number.isFinite(b.individualLimit?.remainingPercent) && b.individualLimit.remainingPercent <= 10) ||
    [b.primary, b.secondary].some(w => w && Number.isFinite(w.usedPercent) && w.usedPercent >= 90)
  );
  return isHigh ? 'high' : 'normal';
}

/** A client-owned app-server. It never drives the currently open desktop chat. */
export class CodexProvider {
  constructor({ cwd, visual, qqSandbox, qqMode = false, allowMemories = false, bin = 'codex', home, model, reasoningEffort, sessionStorage, spawnProcess = spawn, requestTimeoutMs = 20_000, usageCacheTtlMs = 60_000,
    resolveCommand = spawnProcess === spawn ? resolveCodexCommand : async ({ bin }) => ({ file: bin, args: [] }) } = {}) {
    if (!cwd) throw new Error('Codex 需要明确的工作目录。');
    this.cwd = cwd;
    this.visual=visual;
    this.qqSandbox=qqSandbox;
    this.qqMode = Boolean(qqMode || qqSandbox);
    this.allowMemories = Boolean(allowMemories);
    this.activeQQSandbox = null;
    this.home = home ? path.resolve(home) : undefined;
    this.persistentConversations = this.home ? 1 : 0;
    this.bin = bin;
    this.model = model;
    this.reasoningEffort = typeof reasoningEffort === 'string' && /^[a-z][a-z0-9_-]{0,47}$/i.test(reasoningEffort) ? reasoningEffort : undefined;
    this.spawnProcess = spawnProcess;
    this.resolveCommand = resolveCommand;
    this.requestTimeoutMs = requestTimeoutMs;
    this.usageCacheTtlMs = Number.isFinite(usageCacheTtlMs) && usageCacheTtlMs >= 0 ? usageCacheTtlMs : 60_000;
    this.usageCache = new Map();
    this.accountVerifiedAt = 0;
    this.pending = new Map();
    this.nextId = 1;
    this.child = null;
    this.starting = null;
    this.ready = false;
    this.active = null;
    this.busy = false;
    this.compaction = null;
    this.usageTotals = new Map();
    this.sessionModes = new Map();
    this.sessionAccess = new Map();
    this.desktopBridge = sessionStorage === 'desktop-bridge';
    this.terminalMode = this.desktopBridge || sessionStorage === 'terminal';
    this.terminalThreads = new Map();
    this.threadCwds = new Map();
    this.threadSystems = new Map();
    this.qqConfigVerified = false;
    this.stage = '初始化';
    this.lastErrorText = '';
    this.lastTimings = null;
  }

  timeoutDiagnostic() {
    const parts = [];
    if (this.stage) parts.push('阶段：' + this.stage);
    const err = this.active?.lastError?.message || this.lastErrorText;
    if (err) parts.push('最近提示：' + cleanError(err).slice(0, 120));
    return parts.join('；');
  }

  // Explicit desktop action only. Standard probes and turns never open a browser.
  async loginIfNeeded(signal) {
    if (this.desktopBridge || !this.terminalMode || !this.home) throw Error('请先保存独立 Codex 绑定');
    try {
      await this._ensureReady();
      return;
    } catch (error) {
      if (!(error instanceof AccountIssueError) || error.issue.kind !== 'auth-required') throw error;
    }
    const launch = await this.resolveCommand({ bin: this.bin, cwd: this.cwd });
    signal.throwIfAborted();
    await new Promise((resolve, reject) => {
      // The official CLI owns OAuth and opens the browser. Never relay its URL or tokens.
      const child = this.spawnProcess(launch.file, [...launch.args, 'login'], {
        cwd: this.cwd, env: { ...codexChildEnv(), CODEX_HOME: this.home },
        signal, windowsHide: true, stdio: 'ignore',
      });
      child.once('error', () => reject(signal.reason || Error('无法启动 Codex 官方登录，请检查客户端安装。')));
      child.once('exit', code => code === 0 ? resolve() :
        reject(Error('Codex 登录未完成，请检查浏览器授权或关闭其他登录窗口后重试。')));
    });
    signal.throwIfAborted();
  }

  async probe({includeLocalCatalog=false}={}) {
    let localModels;
    try {
      await this._ensureReady(includeLocalCatalog?rows=>{localModels=rows}:undefined);
      const account = await this._checkAccount();
      return { ok: true, authMode: 'chatgpt', planType: account.planType,
        ...modelMetadata(this.model, undefined, { configuredReasoningEffort: this.reasoningEffort }),
        imageCapability: 'unverified',
        detail: `已通过 ChatGPT 账号登录${account.planType ? `（${account.planType}）` : ''}；未使用 API Key。` };
    } catch (error) {
      return { ok: false, detail: cleanError(error), ...(localModels?{localModels}:{}) };
    }
  }

  async checkAvailability() {
    try {
      await this._ensureReady(); await this._checkAccount(); await this._checkIncludedUsage(this.model);
      return { ok: true, verification: 'quota', detail: '会员额度预检通过；下次调用仍会按实际模型复核。' };
    } catch (error) { return { ok: false, issue: accountIssueFrom(error), detail: '账号或会员额度预检未通过。' }; }
  }

  /** Read-only quota summary for the UI status bar, reusing the 60s usageCache when fresh. */
  async readQuota({ force = false } = {}) {
    const now = Date.now();
    const cacheKey = this.model || '__default__';
    const formatSnapshot = (snapshot, cached) => {
      const entries = snapshot?.rateLimitsByLimitId && typeof snapshot.rateLimitsByLimitId === 'object'
        ? Object.entries(snapshot.rateLimitsByLimitId).filter(([, b]) => b && typeof b === 'object') : [];
      const exact = this.model ? entries.filter(([k, b]) => [k, b.limitId, b.limitName].includes(this.model)) : [];
      const ordinary = entries.filter(([k, b]) => (k === 'codex' || b.limitId === 'codex') && !b.normalModelSlug);
      const buckets = exact.length ? exact.map(([, b]) => b) : ordinary.length ? ordinary.map(([, b]) => b) : (snapshot?.rateLimits ? [snapshot.rateLimits] : []);
      const items = [];
      for (const b of buckets) {
        if (b.primary && Number.isFinite(b.primary.usedPercent)) {
          const used = Math.max(0, Math.min(100, Math.round(b.primary.usedPercent)));
          items.push({ label: '5h 窗口', remainingPercent: 100 - used, usedPercent: used, ...(safeResetAt(b.primary.resetsAt) ? { resetAt: safeResetAt(b.primary.resetsAt) } : {}) });
        }
        if (b.secondary && Number.isFinite(b.secondary.usedPercent)) {
          const used = Math.max(0, Math.min(100, Math.round(b.secondary.usedPercent)));
          items.push({ label: '周窗口', remainingPercent: 100 - used, usedPercent: used, ...(safeResetAt(b.secondary.resetsAt) ? { resetAt: safeResetAt(b.secondary.resetsAt) } : {}) });
        }
      }
      const level = usageLimitLevel(snapshot, this.model);
      const summary = items.length
        ? items.map(i => `${i.label}剩余 ${i.remainingPercent}%`).join(' · ')
        : (snapshot?.ordinaryUsageAllowed === true ? '会员额度正常' : '会员额度受限');
      return { provider: 'codex', ok: true, level, summary, items, fetchedAt: now, cached };
    };
    const cached = !force && this.usageCacheTtlMs > 0
      ? (this.usageCache.get(cacheKey) || (cacheKey !== '__default__' ? this.usageCache.get('__default__') : null))
      : null;
    if (cached && now < cached.expiresAt && usageLimitLevel(cached.snapshot, this.model) !== 'critical') {
      return formatSnapshot(cached.snapshot, true);
    }
    try {
      await this._ensureReady();
      const snapshot = await this._request('account/rateLimits/read', {});
      const level = usageLimitLevel(snapshot, this.model);
      if (this.usageCacheTtlMs > 0 && level !== 'critical') {
        const ttl = level === 'high' ? Math.min(this.usageCacheTtlMs, 30_000) : this.usageCacheTtlMs;
        const entry = { snapshot, expiresAt: now + ttl };
        this.usageCache.set(cacheKey, entry);
        if (cacheKey !== '__default__') this.usageCache.set('__default__', entry);
      }
      return formatSnapshot(snapshot, false);
    } catch (error) {
      return { provider: 'codex', ok: false, level: 'unknown', summary: publicText(cleanError(error), 120) || '暂时无法读取 Codex 额度', items: [], fetchedAt: now, cached: false };
    }
  }

  async compactConversation(threadId,{signal,cwd}={}){
    if(this.busy||this.active)throw new Error('原生会话尚未空闲，未开始压缩。');
    if(signal?.aborted)throw signal.reason||abortError();
    const targetCwd=cwd?path.resolve(cwd):this.cwd;
    this.busy=true;
    let compaction;
    try {
      await this._ensureReady();
      if(!this.terminalThreads.has(threadId)){
      const info=await this._request('thread/read',{threadId});if(info.thread?.id!==threadId||info.thread.ephemeral!==false||info.thread.status?.type==='active')throw new Error('原持久会话未就绪，未压缩或新建。');
      this.terminalThreads.set(threadId,await this._request('thread/resume',{threadId,excludeTurns:true,cwd:targetCwd,approvalPolicy:'never',sandbox:'read-only'}));
      this.threadCwds.set(threadId,targetCwd);
      }
      // The RPC only acknowledges submission. Register before it: lifecycle
      // notifications can arrive before the response, or after an initial idle read.
      compaction={threadId,turnId:null,itemCompleted:false,turnCompleted:false,error:null};
      this.compaction=compaction;
      await this._request('thread/compact/start',{threadId});const until=Date.now()+300000;
    while(Date.now()<until){
      if(signal?.aborted)throw signal.reason||abortError();
      if(compaction.error)throw compaction.error;
      const info=await this._request('thread/read',{threadId,includeTurns:false});
      if(info.thread?.id!==threadId)throw new Error('原生压缩返回了不同会话。');
      if(signal?.aborted)throw signal.reason||abortError();
      if(compaction.error)throw compaction.error;
      if(compaction.itemCompleted&&compaction.turnCompleted&&info.thread.status?.type==='idle')return {threadId,compacted:true};
      if(info.thread.status?.type==='systemError')throw new Error('原生会话内压缩失败；保留原编号。');
      await new Promise(resolve=>setTimeout(resolve,250));
    }throw new Error('原生会话内压缩未确认完成；未新建替代会话。');
    }catch(error){await this.close();throw error;}
    finally{if(this.compaction===compaction)this.compaction=null;this.busy=false;}
  }

  async _waitForThreadIdle(threadId,{signal,timeoutMs=120000}={}){
    const until=Date.now()+timeoutMs;
    while(Date.now()<until){
      if(signal?.aborted)throw signal.reason||abortError();
      const info=await this._request('thread/read',{threadId,includeTurns:false});
      if(info.thread?.id!==threadId)throw new Error('Codex 原生会话状态无法核对；未发送新消息。');
      const status=info.thread?.status?.type;
      if(status==='idle')return;
      if(status==='systemError')throw new Error('Codex 原生会话处于错误状态；未发送新消息。');
      await new Promise((resolve,reject)=>{
        const abort=()=>{clearTimeout(timer);reject(signal?.reason||abortError());};
        const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},250);
        signal?.addEventListener('abort',abort,{once:true});
      });
    }
    throw new Error('Codex 原生会话仍在处理或压缩，未发送新消息；请稍后重新发送，原编号保留。');
  }

  async probeExternalChat() {
    // read-only is not read isolation. This client version has no verified
    // empty native tool catalog, so public-group chat must fail closed.
    return { ok: false, toolsDisabled: false, detail: '通用无工具模式未核验。QQ Connector 的原生账号另走受限审批通道。' };
  }

  async _ensureReady(onSignedOutCatalog) {
    if (this.closing) await this.closing;
    if (this.shutdownFailure) throw this.shutdownFailure;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const launch = await this.resolveCommand({ bin: this.bin, cwd: this.cwd });
      this.executable = launch.file;
      if(this.home&&!this.desktopBridge){fs.mkdirSync(this.home,{recursive:true,mode:0o700});protectPrivatePathSync(this.home);}
      const child = this.spawnProcess(launch.file, [...launch.args, 'app-server', '--listen', 'stdio://',
        '-c', 'model_provider="openai"',...(this.qqMode||this.visual?qqLaunchArgs(this.home,{allowMemories:this.allowMemories}):[])], {
        cwd: this.cwd, env: {...codexChildEnv(),...(this.home?{CODEX_HOME:this.home}:{})}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      this.child = child;
      child.stdin.on('error', () => {});
      // stderr can contain private tool output. Do not mirror it to QQ or logs.
      child.stderr.on('data', () => {});
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        if (this.child !== child) return;
        let message;
        try { message = JSON.parse(line); } catch {
          this._transportFailed(new Error('Codex 返回了无效的 JSONL 协议数据。'));
          child.kill();
          return;
        }
        this._receive(message);
      });
      child.once('error', (error) => {
        if (this.child === child) this._transportFailed(new Error(`无法启动 Codex：${cleanError(error)}`));
      });
      child.once('exit', () => {
        lines.close();
        if (this.child === child) {
          this.terminalThreads.clear();
          this.threadCwds.clear();
          this.threadSystems.clear();
          this.qqConfigVerified = false;
          if(this.terminalMode){this.sessionModes.clear();this.sessionAccess.clear();this.usageTotals.clear();}
          this.child = null;
          this.starting = null;
          this.ready = false;
          this._transportFailed(new Error('Codex 本地进程已退出；本轮不会自动重试。'));
        }
      });
      await this._request('initialize', {
        clientInfo: { name: 'qq_ai_chatroom', title: 'QQ AI Chatroom', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      this._send({ method: 'initialized', params: {} });
      await this._checkAccount(onSignedOutCatalog);
      this.ready = true;
    })();
    try { await this.starting; } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** Zero-inference background pre-warm: start app-server, verify account and warm quota cache without sending any turn. */
  async warmUp({ signal } = {}) {
    if (this.busy || this.active || (this.child && this.ready)) return { ok: true, alreadyWarm: true };
    if (signal?.aborted) return { ok: false };
    this.busy = true;
    try {
      this.stage = '后台预热客户端';
      await this._ensureReady();
      if (signal?.aborted) return { ok: false };
      if (this.qqMode && !this.qqConfigVerified) {
        try {
          const { config } = await this._request('config/read', { includeLayers: false, cwd: this.cwd });
          qqThread(config, this.cwd, { ephemeral: false, privateChat: this.allowMemories, allowMemories: this.allowMemories });
          this.qqConfigVerified = true;
        } catch {}
      }
      if (signal?.aborted) return { ok: false };
      try { await this._checkIncludedUsage(this.model); } catch {}
      this.stage = '已就绪';
      return { ok: true, alreadyWarm: false };
    } catch {
      await this.close().catch(() => {});
      return { ok: false };
    } finally {
      this.busy = false;
    }
  }

  async _checkAccount(onSignedOutCatalog) {
    const result = await this._request('account/read', { refreshToken: false });
    if (result.account?.type !== 'chatgpt') {
      // Only list client-visible names. This never satisfies the account check.
      if(onSignedOutCatalog){
        let timer;
        try{
          const list=await Promise.race([this._request('model/list',{includeHidden:false}),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2500)})]);
          if(Array.isArray(list?.data))onSignedOutCatalog(list.data.map(m=>({id:m.model,name:m.displayName||m.model})));
        }catch{}finally{clearTimeout(timer)}
      }
      throw Object.assign(new AccountIssueError({ role: 'codex', kind: 'auth-required' }), { message: this.desktopBridge?'请先在本机 Codex 登录 ChatGPT，再测试原生账号连接。':'此档案的独立 Codex 环境未通过 ChatGPT 登录核验。请在助手档案的「运行环境与权限」点击「登录环境」，在浏览器完成官方授权，终端会自动复查。' });
    }
    this.accountVerifiedAt = Date.now();
    return result.account;
  }

  async _checkIncludedUsage(model, { force = false } = {}) {
    const cacheKey = model || '__default__';
    const cached = !force && this.terminalMode && this.usageCacheTtlMs > 0
      ? (this.usageCache.get(cacheKey) || (cacheKey !== '__default__' ? this.usageCache.get('__default__') : null))
      : null;
    if (cached && Date.now() < cached.expiresAt && usageLimitLevel(cached.snapshot, model) !== 'critical') {
      try {
        assertIncludedCodexUsage(cached.snapshot, model);
        return;
      } catch {
        this.usageCache.delete(cacheKey);
      }
    }
    let snapshot;
    try { snapshot = await this._request('account/rateLimits/read', {}); }
    catch (error) {
      this.usageCache.clear();
      throw accountIssueFrom(error) ? error : Object.assign(new AccountIssueError({ role: 'codex', kind: 'quota-unavailable' }), { message: '无法读取 Codex 会员额度，已暂停新任务；请在客户端检查后重查。' });
    }
    try {
      assertIncludedCodexUsage(snapshot, model);
    } catch (error) {
      this.usageCache.clear();
      throw error;
    }
    const level = usageLimitLevel(snapshot, model);
    if (this.terminalMode && this.usageCacheTtlMs > 0 && level !== 'critical') {
      const ttl = level === 'high' ? Math.min(this.usageCacheTtlMs, 30_000) : this.usageCacheTtlMs;
      const entry = { snapshot, expiresAt: Date.now() + ttl };
      this.usageCache.set(cacheKey, entry);
      if (cacheKey !== '__default__') this.usageCache.set('__default__', entry);
    }
  }

  _send(message) {
    if (!this.child || this.child.stdin.destroyed) throw new Error('Codex 连接不可用。');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  _request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex 请求超时：${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this._send({ id, method, params }); } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  _transportFailed(error) {
    if(this.compaction)this.compaction.error=error;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    if (this.active) { this._clearInteractions(this.active); this.active.settled = true; this.active.reject(error); }
  }

  _receive(message) {
    if (message.method && Object.hasOwn(message, 'id')) {
      void this._serverRequest(message);
      return;
    }
    if (Object.hasOwn(message, 'id')) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(providerAccountError('codex', message.error) || new Error(`Codex：${cleanError(message.error)}`));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === 'thread/tokenUsage/updated') {
      const p = message.params ?? {};
      const total = p.tokenUsage?.total;
      if (total && ['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens'].every((key) => Number.isFinite(total[key]) && total[key] >= 0)) {
        const previous = this.usageTotals.get(p.threadId);
        // Repeated snapshots are not additive; never sum tokenUsage.last.
        if (!previous || total.totalTokens >= previous.totalTokens) this.usageTotals.set(p.threadId, total);
      }
    }
    const compaction=this.compaction,notice=message.params??{};
    if(compaction&&notice.threadId===compaction.threadId){
      const turnId=notice.turnId??notice.turn?.id;
      if(!compaction.turnId||!turnId||turnId===compaction.turnId){
        if(message.method==='turn/started')compaction.turnId??=notice.turn?.id;
        if(message.method==='item/completed'&&notice.item?.type==='contextCompaction'){
          compaction.turnId??=notice.turnId;compaction.itemCompleted=true;
        }
        if(message.method==='turn/completed'){
          compaction.turnId??=notice.turn?.id;
          if(notice.turn?.status==='completed'){
            compaction.turnCompleted=true;
            if(notice.turn.items?.some(item=>item.type==='contextCompaction'))compaction.itemCompleted=true;
          }else compaction.error=new Error('原生会话压缩未完成；保留原编号，不提交聊天。');
        }
        if(message.method==='error')compaction.error=providerAccountError('codex',notice.error)||new Error('原生会话压缩发生错误；保留原编号。');
      }
      return;
    }
    const active = this.active;
    if (!active || active.settled) return;
    const p = message.params ?? {};
    if (message.method === 'account/updated' && p.authMode !== 'chatgpt') {
      this.usageCache.clear();
      this.accountVerifiedAt = 0;
      active.reject(new AccountIssueError({ role: 'codex', kind: 'auth-required' }));
      void this.close().catch(() => {});
      return;
    }
    if (p.threadId !== active.threadId) return;
    if (active.turnId && p.turnId && active.turnId !== p.turnId) return;
    if (message.method === 'serverRequest/resolved') {
      if (typeof p.requestId === 'string' || typeof p.requestId === 'number') this._resolveInteraction(active, String(p.requestId));
      return;
    }
    if (message.method === 'turn/started') {
      active.turnId ??= p.turn?.id;
      this._event(active, { type: 'status', id: active.turnId, status: 'running', text: 'Codex 正在处理任务。' });
    }
    if (message.method === 'model/rerouted' && typeof p.toModel === 'string' && p.toModel.trim()) {
      // A different model's session default cannot confirm this model's effort.
      active.metadata = modelMetadata(this.model, p.toModel, { ...active.metadata, confirmedReasoningEffort: undefined });
      this._event(active, { type: 'session', id: active.threadId, status: 'running', text: '运行时已切换模型。' });
    }
    if (message.method === 'item/completed' && p.item?.type === 'agentMessage') active.messages.set(p.item.id, p.item);
    if (message.method === 'item/completed' && p.item?.type === 'imageGeneration') this._captureImage(active,p.item);
    if (message.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      this.stage = '正在生成回复';
      active.firstDeltaAt ??= Date.now();
      active.deltas.set(p.itemId, (active.deltas.get(p.itemId) ?? '') + p.delta);
      this._event(active, { type: 'message', id: p.itemId, text: active.deltas.get(p.itemId), status: 'inProgress' });
    }
    if (message.method === 'item/plan/delta') {
      active.planDeltas.set(p.itemId, (active.planDeltas.get(p.itemId) ?? '') + (typeof p.delta === 'string' ? p.delta : ''));
      this._event(active, { type: 'plan', id: p.itemId, text: active.planDeltas.get(p.itemId), status: 'inProgress' });
    }
    if (message.method === 'turn/plan/updated') {
      const steps = Array.isArray(p.plan) ? p.plan.slice(0, 30).filter(step => typeof step?.step === 'string') : [];
      const labels = { pending: '待开始', inProgress: '进行中', completed: '已完成' };
      const text = [typeof p.explanation === 'string' ? p.explanation : '', ...steps.map(step => `${labels[step.status] || '待确认'} · ${step.step}`)].filter(Boolean).join('\n');
      this._event(active, { type: 'plan', id: `${p.turnId || active.turnId || 'turn'}:plan`, text, status: 'updated' });
    }
    if (message.method === 'thread/tokenUsage/updated' && active.usageBaseline) {
      const total = this.usageTotals.get(active.threadId);
      if (total) {
        active.usage = Object.fromEntries(['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens']
          .map((key) => [key, Math.max(0, total[key] - (active.usageBaseline[key] ?? 0))]));
        this._event(active, { type: 'usage', id: `${active.turnId || 'turn'}:usage`, usage: active.usage });
      }
    }
    if (['item/started', 'item/completed'].includes(message.method)) this._itemEvent(active, p.item, message.method === 'item/completed');
    if (message.method === 'item/started' && p.item?.type === 'commandExecution') {
      this._progress(active, 'Codex 正在运行项目命令。');
    }
    if (message.method === 'item/started' && p.item?.type === 'fileChange') this._progress(active, 'Codex 正在修改项目文件。');
    if (message.method === 'error') {
      const issue = providerAccountError('codex', p.error);
      active.lastError = issue || new Error(cleanError(p.error));
      this.lastErrorText = cleanError(p.error);
      if (issue) { this.usageCache.clear(); this._transportFailed(issue); return; }
    }
    if (message.method === 'turn/completed') {
      const turn = p.turn;
      if (active.turnId && turn?.id !== active.turnId) return;
      active.turnId ??= turn?.id;
      this._clearInteractions(active);
      active.settled = true;
      this._event(active, { type: 'status', id: active.turnId, status: turn?.status || 'unknown', text: turn?.status === 'completed' ? 'Codex 本轮已完成。' : 'Codex 本轮已停止或失败。' });
      if (active.aborted || turn?.status === 'interrupted') active.reject(abortError());
      else if (turn?.status !== 'completed') active.reject(providerAccountError('codex', turn?.error) || active.lastError || new Error(cleanError(turn?.error ?? 'Codex 任务失败。')));
      else {
        for (const item of turn.items ?? []) {
          if (item.type === 'agentMessage') active.messages.set(item.id, item);
          if (item.type === 'imageGeneration') this._captureImage(active,item);
          this._itemEvent(active, item, true);
        }
        const messages = [...active.messages.values()];
        const final = messages.filter((m) => m.phase === 'final_answer');
        const ordinary = messages.filter((m) => m.phase !== 'commentary');
        const selected = final.length ? final : ordinary;
        const text = (this.activeQQSandbox||this.qqSandbox)&&!selected.length?'':selected.length ? selected.map((m) => m.text ?? '').join('\n\n') : [...active.deltas.values()].join('\n\n');
        active.resolve({ sessionId: active.threadId, ...active.metadata, text,
          ...(active.searchEvidence?{searchEvidence:active.searchEvidence}:{}),
          generatedImages:[...active.images.values()],
          imageOutputTruncated:active.imageOutputTruncated===true,
          attachmentReadStates: active.attachmentReadStates ?? [], ...(active.usage ? { usage: active.usage } : {}) });
      }
    }
  }

  _progress(active, text) {
    try { Promise.resolve(active.onProgress?.(text)).catch(() => {}); } catch {}
  }

  _captureImage(active,item){
    if(typeof item.id!=='string'||!active.images)return;
    if(active.images.size>=4&&!active.images.has(item.id)){active.imageOutputTruncated=true;return;}
    // Native protocol events only; never interpret model text as a file path.
    active.images.set(item.id,{id:item.id.slice(0,200),status:String(item.status||''),
      ...(typeof item.result==='string'&&item.result.length<=28*1024*1024?{result:item.result}:{}),
      ...(typeof item.savedPath==='string'?{savedPath:item.savedPath}:{}),
      ...(typeof item.fileId==='string'?{fileId:item.fileId}:{}),
      ...(item.failure?.type==='usageLimitExceeded'?{failure:{type:'usageLimitExceeded',resetsAt:item.failure.resetsAt}}:{})});
    this._event(active,{type:'status',id:item.id,status:item.status==='completed'?'completed':'failed',text:item.status==='completed'?'原生生图已返回，等待终端核对图片。':'原生生图未完成。'});
  }

  async _imageAttachments(result){
    const unresolved=result.generatedImages.filter(item=>item.fileId&&!item.result&&!item.savedPath&&item.status==='completed');
    if(!unresolved.length)return result;
    try{
      let cursor;
      for(let page=0;page<4&&unresolved.some(item=>!item.result&&!item.savedPath);page++){
        const rows=await this._request('thread/attachment/list',{threadId:result.sessionId,limit:100,...(cursor?{cursor}:{})});
        if(!Array.isArray(rows.data))break;
        for(const item of unresolved){
          const entry=rows.data.find(row=>row.id===item.fileId||row.identityKey===item.fileId||row.payload?.fileId===item.fileId);
          const payload=entry?.payload;if(!payload||typeof payload!=='object')continue;
          if(typeof payload.result==='string'&&payload.result.length<=28*1024*1024)item.result=payload.result;
          if(typeof payload.savedPath==='string')item.savedPath=payload.savedPath;
        }
        if(!rows.nextCursor||rows.nextCursor===cursor)break;cursor=rows.nextCursor;
      }
    }catch{/* An opaque attachment id is reported honestly by the media adapter. */}
    return result;
  }

  _event(active, event) {
    emitPublicEvent(active.onEvent, { sessionId: active.threadId, ...active.metadata, ...event });
  }

  _itemEvent(active, item, completed) {
    if (!item || typeof item !== 'object') return;
    if(completed&&['webSearch','web_search'].includes(item.type)&&!['failed','cancelled'].includes(item.status)){
      active.searchEvidence={verified:true,kind:'native-web-search'};
      this._event(active,{type:'status',id:item.id||'native-web-search',status:'completed',text:'原生只读联网检索已返回；搜索结果不等于已观看视频。'});
    }
    if (item.type === 'fileChange' && item.id) active.itemPaths?.set(item.id, Array.isArray(item.changes) ? item.changes.map(change => change?.path) : [undefined]);
    const status = item.status || (completed ? 'completed' : 'inProgress');
    if (item.type === 'agentMessage') this._event(active, { type: 'message', id: item.id, text: item.text || '', status });
    else if (item.type === 'plan') this._event(active, { type: 'plan', id: item.id, text: item.text || '', status });
    else if (item.type === 'commandExecution') this._event(active, { type: 'command', id: item.id, status,
      command: item.command, path: item.cwd, text: completed ? '项目命令执行已结束。' : '正在运行项目命令。' });
    else if (item.type === 'fileChange') this._event(active, { type: 'file', id: item.id, status,
      changes: item.changes, text: completed ? '文件变更处理已结束。' : '正在处理项目文件变更。' });
    // Reasoning, auth, tool arguments and arbitrary item payloads stay private.
  }

  _resolveInteraction(active, requestId) {
    if (active.resolvedRequests.has(requestId)) return;
    active.resolvedRequests.add(requestId);
    active.nativeRequests.get(requestId)?.cancel(abortError());
    try { Promise.resolve(active.onInteractionResolved?.({ requestId })).catch(() => {}); } catch {}
  }

  _clearInteractions(active) {
    for (const requestId of active.nativeRequests.keys()) this._resolveInteraction(active, requestId);
  }

  _approvalPreview(id, method, p, active) {
    const network = p.networkApprovalContext;
    const kind = network ? 'network' : method === 'item/fileChange/requestApproval' ? 'file'
      : method === 'item/permissions/requestApproval' ? 'permissions' : 'command';
    let command;
    // Reuse the same redaction that protects the public command timeline.
    emitPublicEvent(event => { command = event.command; }, { type: 'command', command: p.command });
    const cwd = publicPath(p.cwd);
    const permissions = method === 'item/permissions/requestApproval' ? p.permissions : p.additionalPermissions;
    const rawPaths = [...(active?.itemPaths?.get(p.itemId) ?? []), ...(p.grantRoot !== undefined ? [p.grantRoot] : []),
      ...(Array.isArray(permissions?.fileSystem?.read) ? permissions.fileSystem.read : []),
      ...(Array.isArray(permissions?.fileSystem?.write) ? permissions.fileSystem.write : [])];
    const paths = [...new Set(rawPaths.map(publicPath).filter(Boolean))].slice(0, 12);
    const heading = { command: 'Codex 请求执行命令。', file: 'Codex 请求修改文件或访问目录。',
      permissions: 'Codex 请求本轮额外权限。', network: 'Codex 请求访问网络。' }[kind];
    const scope=projectOperationScope(this.cwd,rawPaths);
    const details = [heading,`当前项目：${publicPath(this.cwd)}`,scope==='external'?'本次涉及项目目录外文件，需要你确认。':scope==='unknown'?'本次为额外权限请求，不能仅凭工作目录判断命令范围。':'请求路径位于当前项目目录内。', publicText(p.reason, 1500), command, cwd && `目录：${cwd}`,
      paths.length && `涉及路径：\n${paths.join('\n')}`];
    let networkComplete = true;
    if (network && typeof network.host === 'string' && /^[A-Za-z0-9.:\[\]-]{1,253}$/.test(network.host)) {
      const protocol = typeof network.protocol === 'string' && /^[a-z][a-z0-9+.-]{0,30}$/i.test(network.protocol) ? network.protocol : '';
      const port = Number.isInteger(network.port) && network.port > 0 && network.port <= 65535 ? `:${network.port}` : '';
      details.push(`网络目标：${protocol ? `${protocol}://` : ''}${network.host}${port}`);
      networkComplete = Object.keys(network).every(key => ['host', 'protocol', 'port'].includes(key)) &&
        (network.protocol === undefined || Boolean(protocol)) && (network.port === undefined || Boolean(port));
    } else if (network) networkComplete = false;
    if (permissions?.network?.enabled === true) details.push('权限范围：网络访问');
    const review = approvalReview({ kind, command: p.command, cwd: p.cwd, paths: rawPaths, reason: p.reason,
      summary: details.filter(Boolean).join('\n'), reviewComplete: networkComplete && permissionReviewComplete(permissions) &&
        (kind !== 'permissions' || paths.length > 0 || permissions?.network?.enabled === true) }, { strict: true });
    return { id: String(id), kind, ...(typeof p.itemId === 'string' ? { itemId: publicText(p.itemId, 256) } : {}),
      summary: review.summary, ...(command ? { command } : {}), ...(cwd ? { cwd } : {}), paths,
      reviewComplete: review.reviewComplete, ...(!review.reviewComplete ? { reviewBlockedReason: APPROVAL_REVIEW_BLOCKED } : {}) };
  }

  async _serverRequest({ id, method, params: p = {} }) {
    const active = this.active;
    const scoped = active && !active.settled && p.threadId === active.threadId && (!active.turnId || !p.turnId || p.turnId === active.turnId);
    const requestId = String(id);
    if (scoped && (active.resolvedRequests.has(requestId) || active.nativeRequests.has(requestId))) return;
    let cancel;
    const cancelled = new Promise((_, reject) => { cancel = reject; });
    cancelled.catch(() => {});
    const interaction = { cancelled, cancel, replied: false };
    if (scoped) active.nativeRequests.set(requestId, interaction);
    const canReply = () => !interaction.replied && (!scoped || this.active === active && !active.settled && !active.aborted && !active.resolvedRequests.has(requestId));
    const reply = (result) => { if (!canReply()) return; interaction.replied = true; try { this._send({ id, result }); } catch {} };
    const rejectRequest = (reason) => {
      if (!canReply()) return;
      interaction.replied = true;
      try { this._send({ id, error: { code: -32601, message: reason } }); } catch {}
    };
    try {
      const activeSandbox = this.activeQQSandbox || this.qqSandbox;
      if(this.visual && method==='item/tool/call'){
        return reply({success:false,contentItems:[{type:'inputText',text:'仅允许本轮原生图片生成'}]});
      }
      if(activeSandbox){
        if(method==='item/tool/call'){
          const denied={success:false,contentItems:[{type:'inputText',text:'QQ 聊天禁止使用本机工具，请直接用纯文字回复。'}]};
          if(!scoped||!active.turnId||active.turnId!==p.turnId||!p.callId||p.namespace||p.tool!=='qq_operation'||active.aborted)return reply(denied);
          if(active.qqCalls.has(p.callId))return reply(denied);
          active.qqCalls.add(p.callId);
          this.stage='等待工具审批';
          const pending=activeSandbox.call(p.arguments,canReply);
          try{const res=await this._callback(active,pending,interaction);this.stage='等待模型回复';return reply(res)}
          catch{activeSandbox.cancel();this.stage='等待模型回复';return reply(denied)}
        }
        if(['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method))return reply({decision:'decline'});
        if(method==='item/permissions/requestApproval')return reply({permissions:{},scope:'turn'});
        if(method==='mcpServer/elicitation/request')return reply({action:'decline',content:null});
        return rejectRequest('QQ 聊天禁止调用本机工具，请直接回复文字。');
      }
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        const preview = this._approvalPreview(id, method, p, active);
        if (!preview.reviewComplete) {
          if (scoped) this._event(active, { type: 'status', id: `${active.threadId}:approval-blocked`, status: 'running', text: APPROVAL_REVIEW_BLOCKED });
          reply({ decision: 'decline' }); return;
        }
        const accepted = scoped && active.access === 'execute' && !active.aborted && typeof active.onApproval === 'function' &&
          await this._waitForUser(active, requestId, '等待你在桌面终端批准或拒绝。', () => active.onApproval(preview), interaction);
        reply({ decision: accepted === true ? 'accept' : 'decline' });
      } else if (method === 'item/permissions/requestApproval') {
        const preview = this._approvalPreview(id, method, p, active);
        if (!preview.reviewComplete) {
          if (scoped) this._event(active, { type: 'status', id: `${active.threadId}:approval-blocked`, status: 'running', text: APPROVAL_REVIEW_BLOCKED });
          reply({ permissions: {}, scope: 'turn' }); return;
        }
        const accepted = scoped && active.access === 'execute' && !active.aborted && typeof active.onApproval === 'function' &&
          await this._waitForUser(active, requestId, '等待你在桌面终端批准或拒绝。', () => active.onApproval(preview), interaction);
        reply({ permissions: accepted === true ? (p.permissions ?? {}) : {}, scope: 'turn' });
      } else if (method === 'item/tool/requestUserInput') {
        if (!scoped || active.aborted || typeof active.onQuestion !== 'function') {
          rejectRequest('当前群聊没有可用的用户问答处理器。');
          return;
        }
        const answers = {};
        for (const q of p.questions ?? []) {
          if (q.isSecret) throw new Error('请在本机处理包含秘密信息的输入。');
          if (active.resolvedRequests.has(requestId)) return;
          const summary = publicText([q.question, ...(q.options ?? []).map((o) => `${o.label}: ${o.description ?? ''}`)].join('\n'));
          const answer = await this._waitForUser(active, `${id}:${q.id}`, '等待你在 QQ 群回答问题。', () => active.onQuestion({ id: `${id}:${q.id}`, summary }), interaction);
          answers[q.id] = { answers: [String(answer)] };
        }
        reply({ answers });
      } else if (method === 'mcpServer/elicitation/request') {
        // Structured or URL-based consent cannot be faithfully answered by a yes/no command.
        reply({ action: 'decline', content: null });
        this._progress(active ?? {}, 'Codex 的连接器需要在本机完成交互，本次请求已拒绝。');
      } else rejectRequest('此客户端尚未支持该交互，请在本机处理。');
    } catch {
      rejectRequest('交互已停止或未获得有效答复。');
    }
  }

  _callback(active, promise, interaction) {
    return Promise.race([Promise.resolve(promise), active.cancelled, ...(interaction ? [interaction.cancelled] : [])]);
  }

  async _waitForUser(active, id, text, callback, interaction) {
    active.waiting ??= new Map();
    active.waiting.set(id, text);
    const statusId = `${active.threadId}:interaction`;
    this._event(active, { type: 'status', id: statusId, status: 'waiting', text });
    try { return await this._callback(active, callback(), interaction); }
    finally {
      active.waiting.delete(id);
      if (this.active === active && !active.aborted && !active.settled) {
        const pending = [...active.waiting.values()].at(-1);
        this._event(active, { type: 'status', id: statusId, status: pending ? 'waiting' : 'running',
          text: pending || 'QQ 答复已处理，Codex 继续执行。' });
      }
    }
  }

  async getModelOptions() {
    await this._ensureReady(); await this._checkAccount();
    const models = []; let cursor;
    for (let page = 0; page < 20; page++) {
      const catalog = await this._request('model/list', { includeHidden: true, ...(cursor ? { cursor } : {}) });
      for (const m of catalog.data || []) if (typeof m.model === 'string') models.push({ id: m.model, name: m.displayName || m.model,
        defaultEffort: m.defaultReasoningEffort, isDefault: m.isDefault === true,
        efforts: (m.supportedReasoningEfforts || []).map(e => ({ id: e.reasoningEffort })) });
      if (!catalog.nextCursor || cursor === catalog.nextCursor) break; cursor = catalog.nextCursor;
    }
    return models;
  }

  async getNativeModelSettings() {
    await this._ensureReady(); await this._checkAccount();
    const result = await this._request('config/read', { includeLayers: false, cwd: this.cwd });
    const config = result?.config;
    if (!config || typeof config !== 'object') throw new Error('Codex 未返回有效的原生默认配置。');
    // Deliberately project only selection fields. No config layers, auth,
    // custom instructions or unrelated native settings leave this method.
    const model = typeof config.model === 'string' && config.model.trim() ? config.model.trim() : null;
    const effort = typeof config.model_reasoning_effort === 'string' && config.model_reasoning_effort.trim() ? config.model_reasoning_effort.trim() : null;
    return { model, effort, source: 'codex-effective-config' };
  }

  async archiveOwnedThread(threadId, title) {
    await this._ensureReady();
    const info = await this._request('thread/read', { threadId, includeTurns: false });
    if (info.thread?.status?.type === 'active') throw new Error('旧 QQ 会话仍在运行，暂不归档，也不启动替代会话。');
    await this._request('thread/name/set', { threadId, name: title });
    await this._request('thread/archive', { threadId });
  }

  async deleteOwnedConversation(threadId){
    if(!this.home||this.busy||this.active)throw new Error('终端专用原生连接尚未空闲，未清理。');
    await this._ensureReady();
    try{
      const info=await this._request('thread/read',{threadId,includeTurns:false});
      if(info.thread?.id!==threadId||info.thread.ephemeral!==false||info.thread.status?.type==='active')throw new Error('待清理原生会话状态未核对，未删除。');
      if(!info.thread.archived)await this._request('thread/archive',{threadId});
      await this._request('thread/delete',{threadId});this.terminalThreads.delete(threadId);this.sessionModes.delete(threadId);this.sessionAccess.delete(threadId);
    }catch(error){if(!/thread[^\n]*(?:not found|does not exist)|(?:threadNotFound|thread_not_found)/i.test(String(error.message)))throw error;}
  }

  async resetOwnedWorkThread(threadId) {
    await this._ensureReady();
    const before = await this._request('thread/read', { threadId, includeTurns: false });
    if (before.thread?.status?.type === 'active') throw new Error('原生回合尚未停止，不能确认只读复位。');
    const result = await this._request('thread/resume', { threadId, excludeTurns: true, cwd: this.cwd,
      modelProvider: 'openai', sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: 'user',
      developerInstructions: '当前为 QQ 工作会话的只读状态。只讨论、起草和审阅，不修改文件或执行项目操作。等待用户确认具体计划。' });
    if(result.sandbox?.type !== 'readOnly' || result.approvalPolicy !== 'never' || result.thread?.status?.type === 'active') throw new Error('原生接口未确认只读复位。');
    this.sessionAccess.set(threadId, 'read-only');
  }

  async run({ sessionId, cwd, prompt, system = '', attachments = [], signal, onProgress, onEvent, onApproval, onQuestion, onInteractionResolved, externalChat = false, qqSandbox,
    modelSettings, ownedConversation, plainChat=false, persistentConversation=false, imageGenerationRequest=false,imageGenerationPlanning=false,imageEditRequest=false,lightTask=false,
    mode = 'work', access = mode === 'casual' ? 'read-only' : 'execute' } = {}) {
    const runCwd = cwd ? path.resolve(cwd) : path.resolve(this.cwd);
    const configuredModel = modelSettings ? modelSettings.model || undefined : this.model;
    const configuredEffort = modelSettings ? modelSettings.effort || undefined : this.reasoningEffort;
    let model = configuredModel, reasoningEffort = configuredEffort;
    const qq = qqSandbox ?? this.qqSandbox;
    const qqPersistent = Boolean(qq && persistentConversation);
    if(qq&&(!this.desktopBridge||!this.qqMode||!externalChat||!plainChat||runCwd!==path.resolve(qq.cwd)||!qq.current()||(!qqPersistent&&(sessionId||ownedConversation))||mode!=='casual'||access!=='read-only'||attachments.length||imageGenerationRequest||imageGenerationPlanning||lightTask))throw Error('QQ 仅允许隔离的单轮文字回复');
    const desktopWork = !qq && this.desktopBridge && !this.qqMode && !externalChat && mode === 'work' && !ownedConversation && !persistentConversation && ['read-only', 'execute'].includes(access) && !attachments.length && !imageGenerationRequest && !imageGenerationPlanning;
    const dedicated=isArtGrant(this.visual)&&!ownedConversation&&!persistentConversation&&!sessionId;
    if(!dedicated&&!qq&&this.desktopBridge&&!desktopWork&&(!ownedConversation||!persistentConversation||mode!=='casual'||access!=='read-only'||attachments.some(item=>!loungeImages.has(item))||imageGenerationRequest||imageGenerationPlanning))throw Error('桌面桥接仅允许专属会话的只读对话。');
    const visual=this.visual;
    if(visual){
      if(!dedicated||visual.engine!=='images'||!this.desktopBridge||qq||this.qqMode||externalChat||attachments.length||
         mode!=='casual'||access!=='read-only'||!plainChat)throw Error('原生 Images 需要独立的只读会话');
      visual.verify();
      // Keep the owner's persistent thread separate from this disposable tool turn.
      sessionId=undefined;
      persistentConversation=false;
      ownedConversation=undefined;
    }
    const loungeSystem=persistentConversation&&mode==='casual'&&ownedConversation?.loungeSystem;
    const ownedWork = ownedConversation?.kind === 'work' && mode === 'work';
    if(ownedConversation && (ownedConversation.role !== 'codex' || ownedConversation.kind !== mode ||
      path.resolve(ownedConversation.workspace) !== runCwd || typeof ownedConversation.assertCurrent !== 'function')) throw new Error('Codex 原生绑定范围不匹配。');
    ownedConversation?.assertCurrent();
    if (externalChat&&!qq) throw new Error('Codex 外群纯聊天尚未通过无工具能力检查，已阻止调用模型。');
    if (!['work', 'casual'].includes(mode)) throw new Error('Codex 模式必须为 work 或 casual。');
    if (!['read-only', 'execute'].includes(access) || mode === 'casual' && access !== 'read-only') throw new Error('Codex 当前阶段的权限设置无效；闲聊仅允许只读。');
    if (sessionId && this.sessionModes.has(sessionId) && this.sessionModes.get(sessionId) !== mode) {
      throw new Error('Codex 闲聊与工作会话不能混用，请在对应模式下建立新会话。');
    }
    if (sessionId && this.sessionAccess.has(sessionId) && this.sessionAccess.get(sessionId) !== access && !ownedWork) {
      throw new Error('Codex 讨论和执行会话不能混用，请使用独立的对应权限会话。');
    }
    if (this.busy) throw new Error('Codex 正在执行另一项任务。');
    if (signal?.aborted) throw abortError();
    if ((typeof prompt !== 'string' || !prompt.trim()) && !attachments.length) throw new Error('Codex 消息不能为空。');
    this.busy = true;
    this.activeQQSandbox = qq || null;
    const tRunStart = Date.now();
    const reusedProcess = Boolean(this.child && this.ready);
    let readyMs = 0, accountMs = 0, threadMs = 0, quotaMs = 0, modelMs = 0, firstDeltaMs = null, reusedThread = false;
    let active;
    let prepared;
    let abortListener;
    let ownedThreadId;
    let terminalError;
    try {
      this.stage = '启动客户端';
      this.lastErrorText = '';
      const tReady = Date.now();
      await this._ensureReady();
      readyMs = Date.now() - tReady;
      if (!this.terminalMode || Date.now() - this.accountVerifiedAt > 5 * 60_000) {
        this.stage = '核验账号';
        const tAcc = Date.now();
        await this._checkAccount();
        accountMs = Date.now() - tAcc;
      }
      if(visual?.engine==='images')imageGenerationRequest=true;
      if(imageGenerationRequest||imageGenerationPlanning){
        let capabilities;
        try{capabilities=await this._request('modelProvider/capabilities/read',{});}catch{}
        if(imageGenerationRequest&&capabilities?.imageGeneration!==true)throw new Error('当前 Codex 原生接口尚未确认支持生图；没有调用模型或改用付费 API。');
        if(imageGenerationPlanning)prompt+='\n\n[本机原生生图能力只读核对] '+(capabilities?.imageGeneration===true
          ?'原生接口已确认支持生图和编辑。当前为只读讨论或计划阶段，生图工具暂不开放；用户确认具体计划后在执行阶段启用。不能因为本阶段工具列表里没有生图，就断言执行时也没有。'
          :'本次未确认原生生图能力。可以起草条件明确的计划，但必须保留待核实状态，不能声称已经生图。');
      }
      if(modelSettings && (!model || !reasoningEffort)) {
        const catalog=await this.getModelOptions();
        const {config={}}=await this._request('config/read',{includeLayers:false});
        model ||= config.model || catalog.find(m=>m.isDefault)?.id;
        if(!model)throw new Error('无法确认原生默认模型，请从设置中的原生目录选择具体模型。');
        const entry=catalog.find(m=>m.id===model);
        reasoningEffort ||= (config.model===model ? config.model_reasoning_effort : null) || entry?.defaultEffort;
        if(entry?.efforts.length && !reasoningEffort)throw new Error('无法确认原生默认推理档位，请选择具体档位。');
      }
      if (signal?.aborted) throw abortError();
      const casual = mode === 'casual';
      const readOnly = access === 'read-only';
      const approvalPolicy = (visual || qq || (this.qqMode && this.desktopBridge && readOnly)) ? 'untrusted' : readOnly ? 'never' : 'on-request';
      const sandboxType = readOnly ? 'readOnly' : 'workspaceWrite';
      let prior;
      const tThread = Date.now();
      if (sessionId && !this.terminalMode) {
        const info = await this._request('thread/read', { threadId: sessionId, includeTurns: false });
        if (info.thread?.status?.type === 'active') throw new Error('该 Codex 会话正在使用中，请等待原生客户端或另一终端结束本轮后再发送。');
        if (ownedConversation && info.thread?.cwd && path.resolve(info.thread.cwd) !== runCwd) throw new Error('原生会话目录与绑定项目不同。');
      }
      if (sessionId && !this.terminalMode && !this.sessionModes.has(sessionId) && !ownedConversation) {
        // Inspect persisted permission provenance before overriding it. Downgrading
        // a work thread would still leak its work history into casual chat.
        prior = await this._request('thread/resume', { threadId: sessionId, excludeTurns: true });
        if (prior.thread?.status?.type === 'active') throw new Error('该 Codex 会话正在使用中，无法由 QQ 接管。');
        if (ownedConversation && prior.thread?.cwd && path.resolve(prior.thread.cwd) !== runCwd) throw new Error('原生会话目录与绑定项目不同。');
        if (!ownedWork && (prior.sandbox?.type !== sandboxType || prior.approvalPolicy !== approvalPolicy)) {
          throw new Error('Codex 已保存会话的权限与当前模式不匹配，请为闲聊和工作分别建立新会话。');
        }
      }
      const params = { cwd: runCwd, modelProvider: 'openai', approvalPolicy,
        approvalsReviewer: 'user', sandbox: readOnly ? 'read-only' : 'workspace-write',
        config:{'sandbox_workspace_write.writable_roots':[runCwd],'features.image_generation':imageGenerationRequest},
        developerInstructions: loungeSystem?loungeSystem:(this.desktopBridge&&!desktopWork)?DESKTOP_CHAT:'称呼随语境自由选择，历史用语和权限标签不限定称呼。'+(lightTask ? '本次是有终端所有者具体请求授权的轻任务，只用本次原生媒体或必要只读检索能力；不进行项目写入、不运行替代脚本或安装依赖。让本人角色资料和记忆影响表达，不列正式计划。缺原图、需求不清或能力不足就自然说明或追问；只依据真实工具结果陈述完成。' : casual ? CASUAL_INSTRUCTIONS : readOnly ? '当前是我们 QQ 小群的协作讨论或检查阶段，仅分析及必要的只读检查。与 DSH 平等讨论方案和分工；执行安排本身不授予权限，不修改文件或请求提权。' : '本回合已由终端所有者确认具体版本计划。只执行本回合明确批准的范围；历史讨论、旧审批和另一位的建议均不授予新权限。'+PROJECT_EXECUTION_INSTRUCTIONS)+'仅在本轮用户明确要求创作或编辑图片时使用原生生图工具。生成图片由终端保存和回传，不用 API Key、外部付费生图或脚本代替；不能读取任意项目外参考图。生图工具失败要如实说明。', ...(model ? { model } : {}) };
      if(visual){
        const {config}=await this._request('config/read',{includeLayers:false,cwd:runCwd});
        const restricted=qqThread(config,runCwd,{ephemeral:true});
        if(visual.engine==='images')restricted.config['features.image_generation']=true;
        Object.assign(params,restricted,{dynamicTools:[],developerInstructions:visual.instructions});
      }
      const cachedHot = this.terminalMode && sessionId ? this.terminalThreads.get(sessionId) : null;
      const hotThread = cachedHot && (!this.threadCwds.has(sessionId) || this.threadCwds.get(sessionId) === runCwd) ? cachedHot : null;
      if(qq){
        const allowPrivateMemories = this.allowMemories && ownedConversation?.privateChat === true;
        if(!hotThread||!this.qqConfigVerified||!this.cachedQQConfig){
          this.stage = '读取沙箱配置';
          const {config}=await this._request('config/read',{includeLayers:false,cwd:runCwd});
          this.cachedQQConfig=config;
          this.qqConfigVerified=true;
        }
        Object.assign(params,qqThread(this.cachedQQConfig,runCwd,{ephemeral:!persistentConversation,privateChat:ownedConversation?.privateChat===true,allowMemories:allowPrivateMemories,extraSystem:ownedConversation?.systemContext||system||''}));
      }
      const desiredSystem=typeof params.developerInstructions==='string'?params.developerInstructions:'';
      const systemChanged=Boolean(hotThread&&this.threadSystems.has(sessionId)&&this.threadSystems.get(sessionId)!==desiredSystem);
      const effectiveHot=systemChanged?null:hotThread;
      if(systemChanged)this.terminalThreads.delete(sessionId);
      // A resume acquires the native writer. Reuse the inspection response for
      // legacy bindings instead of attempting to acquire that writer twice.
      if(persistentConversation&&(!this.home||!ownedConversation))throw new Error('持久会话必须使用终端独立目录及已保存绑定。');
      let restored;
      if(persistentConversation&&sessionId&&!effectiveHot){
        try{
          const info=await this._request('thread/read',{threadId:sessionId,includeTurns:false});
          if(this.desktopBridge&&(!info.thread?.cwd||path.resolve(info.thread.cwd)!==runCwd))throw Error('桌面会话目录已变化，未接管。');
          if(info.thread?.id!==sessionId||info.thread?.ephemeral!==false)throw new Error('原持久会话不存在或类型不符；未新建替代会话。');
          if(info.thread?.status?.type==='active')throw Object.assign(new Error('原持久会话仍有 active writer；已暂停恢复。'),{keepWarmProcess:true});
          restored=await this._request('thread/resume',{...params,threadId:sessionId,excludeTurns:true});
        }catch(error){
          const msg=cleanError(error);
          const canHeal=typeof ownedConversation?.onSessionInvalidated==='function'&&
            !/active writer|正在使用中/i.test(msg)&&
            /not found|does not exist|thread_not_found|threadNotFound|原持久会话不存在|目录已变化/i.test(msg);
          if(canHeal){
            ownedConversation.onSessionInvalidated(sessionId);
            sessionId=null;
            restored=null;
          }else throw error;
        }
      }
      if (this.terminalMode && sessionId && !persistentConversation && !effectiveHot) throw new Error('终端内部上下文已释放，请重新发送本条消息；不会恢复客户端旧会话或自动重试。');
      this.stage = '创建会话';
      const response = restored || (this.terminalMode ? (effectiveHot ||
        await this._request('thread/start',{...params,ephemeral:!persistentConversation,serviceName:'qq_ai_chatroom_terminal'})) : prior || (sessionId
        ? await this._request('thread/resume', { ...params, threadId: sessionId, excludeTurns: true })
        : await this._request('thread/start', { ...params, serviceName: 'qq_ai_chatroom' })));
      const allowLegacyNever = Boolean(qq && restored && persistentConversation && ownedConversation?.privateChat === true);
      if(visual){
        try{verifyQQThread(response,runCwd,this.home)}catch{throw Error('原生绘画临时会话的工具隔离核验未通过')}
      }
      if(qq&&!effectiveHot){
        verifyQQThread(response,runCwd,this.home,'openai',{ephemeral:!persistentConversation,allowLegacyNever});
        this.qqConfigVerified=true;
      }
      if (sessionId && response.thread?.id !== sessionId) throw Object.assign(new Error('Codex 返回了不同的原生会话，已停止该绑定。'), { nativePolicyUnsafe: Boolean(ownedConversation) });
      if (ownedConversation && response.thread?.id) ownedThreadId = response.thread.id;
      if (response.modelProvider && response.modelProvider !== 'openai') throw new Error('Codex 返回了非 OpenAI 模型服务；已停止。');
      if (!response.thread?.id) throw new Error('Codex 未返回会话 ID。');
      if(this.terminalMode && response.thread.ephemeral !== !persistentConversation) throw new Error('Codex 返回的会话持久类型不符，已阻止调用。');
      if (ownedConversation) {
        ownedThreadId = response.thread.id;
        ownedConversation.onNativeSession(ownedThreadId);
        if (!effectiveHot && !systemChanged) await this._request('thread/name/set', { threadId: ownedThreadId, name: ownedConversation.title });
      }
      if (response.thread.status?.type === 'active') throw new Error('该 Codex 会话正在使用中，无法由 QQ 接管。');
      const policyOk = response.approvalPolicy === approvalPolicy || (allowLegacyNever && response.approvalPolicy === 'never');
      if (response.sandbox?.type !== sandboxType || (!effectiveHot && !policyOk)) {
        throw new Error('Codex 未确认当前模式要求的沙箱与审批策略，已阻止模型启动。');
      }
      reusedThread = Boolean(effectiveHot);
      threadMs = Date.now() - tThread;
      this.sessionModes.set(response.thread.id, mode);
      this.sessionAccess.set(response.thread.id, access);
      if(this.terminalMode){
        this.terminalThreads.set(response.thread.id,response);
        this.threadCwds.set(response.thread.id,runCwd);
        this.threadSystems.set(response.thread.id,desiredSystem);
      }
      const turnModel = model || response.model;
      // turn/start below explicitly reapplies a configured model. A different
      // thread default is not evidence about that turn's selected model.
      const confirmedModel = !model || response.model === model ? response.model : undefined;
      const metadata = modelMetadata(configuredModel, confirmedModel, { requestedModel: model,
        configuredReasoningEffort: configuredEffort, requestedReasoningEffort: reasoningEffort,
        // A session default does not confirm a different turn override. With an
        // override, keep only matching explicit runtime evidence.
        confirmedReasoningEffort: (!model || confirmedModel) && typeof response.reasoningEffort === 'string' &&
          (!reasoningEffort || response.reasoningEffort === reasoningEffort) ? response.reasoningEffort : undefined });
      let imageInput = false;
      let imageUnavailableReason='未确认此Codex模型的原生图片能力，图片未读取。';
      if (Array.isArray(attachments) && attachments.some(item => item?.type === 'image'&&item.status==='downloaded')) {
        try {
          let cursor; let selected;
          for (let page=0;page<10;page++) {
            const catalog=await this._request('model/list',{includeHidden:true,...(cursor?{cursor}:{})});
            selected=(Array.isArray(catalog?.data)?catalog.data:[]).find(item=>[item?.model,item?.id].includes(turnModel));
            if(selected||!catalog?.nextCursor||catalog.nextCursor===cursor)break;
            cursor=catalog.nextCursor;
          }
          // App-server documents absent modalities in older catalogs as text+image.
          imageInput = Boolean(selected && (selected.inputModalities == null ||
            Array.isArray(selected.inputModalities) && selected.inputModalities.includes('image')));
          if(selected&&!imageInput)imageUnavailableReason='当前Codex模型目录明确不支持图片，未提交图片。';
        } catch { /* Unknown catalog support keeps attachments explicitly unread. */ }
      }
      prepared = await prepareProviderInput({ prompt, attachments, imageInput, imageUnavailableReason, lounge:!!loungeSystem });
      if(imageEditRequest&&!prepared.states.some(item=>item.type==='image'&&item.status==='submitted'))throw new Error('本次修图没有成功提交原图。请重新引用或附上原图片，再发起本次修图请求；未启动修图，不会根据文字猜测原图。');
      emitPublicEvent(onEvent, { type: 'session', id: response.thread.id, sessionId: response.thread.id,
        ...metadata, status: 'ready' });
      // No inference has started yet. Refresh before every turn; a successful
      // account login alone does not distinguish included usage from credits.
      this.stage = '核验会员额度';
      const tQuota = Date.now();
      await this._checkIncludedUsage(turnModel);
      quotaMs = Date.now() - tQuota;
      ownedConversation?.assertCurrent();
      if (signal?.aborted) throw abortError();
      visual?.verify();
      // Cached resume responses describe an earlier moment. Verify the live
      // writer before submitting, wait out an automatic compaction, and retry
      // once only if the server rejected the start before owning a turn.
      if(sessionId&&!effectiveHot){
        const live=await this._request('thread/read',{threadId:response.thread.id,includeTurns:false});
        if(live.thread?.id!==response.thread.id)throw new Error('原生会话状态无法核对；未发送新消息。');
        if(live.thread.status?.type!=='idle')await this._waitForThreadIdle(response.thread.id,{signal});
      }
      let resolve, reject, cancelCallbacks;
      const completed = new Promise((yes, no) => { resolve = yes; reject = no; });
      // Install before turn/start: notifications may precede its JSON-RPC response.
      const cancelled = new Promise((_, no) => { cancelCallbacks = no; });
      cancelled.catch(() => {});
      active = { qqCalls:new Set(),threadId: response.thread.id, turnId: null, messages: new Map(), deltas: new Map(), planDeltas: new Map(), images:new Map(), metadata,
        attachmentReadStates: prepared.states,
        resolve, reject, cancelled, cancelCallbacks, onProgress, onEvent, onApproval, onQuestion, onInteractionResolved, mode, access, aborted: false,
        nativeRequests: new Map(), resolvedRequests: new Set(), itemPaths: new Map(),
        // On a first resume without a baseline, omit turn usage rather than report a lifetime total as new spend.
        usageBaseline: this.usageTotals.get(response.thread.id) ?? (sessionId ? null : {}) };
      this.active = active;
      completed.catch(() => {});
      abortListener = () => {
        active.aborted = true;
        this._clearInteractions(active);
        active.cancelCallbacks(abortError());
        if (active.turnId) this._request('turn/interrupt', { threadId: active.threadId, turnId: active.turnId }).catch(() => {});
        active.abortTimer = setTimeout(() => { active.reject(abortError()); void this.close().catch(() => {}); }, 2000);
      };
      signal?.addEventListener('abort', abortListener, { once: true });
      if (signal?.aborted) { abortListener(); throw abortError(); }
      this.stage = '发起模型请求';
      const tModelStart = Date.now();
      let started;
      for(let attempt=0;attempt<2;attempt++){
        try{
          if(qq&&!qq.current())throw Error('QQ 授权已变化');
          started=await this._request('turn/start', {
            threadId: active.threadId, input: prepared.input,
            // Empty disables environment access for this turn only. Keep the same native thread.
            ...(this.desktopBridge && plainChat ? { environments: [] } : {}),
            approvalPolicy, approvalsReviewer: 'user',
            sandboxPolicy: readOnly ? { type: 'readOnly', networkAccess: false }
              : { type: 'workspaceWrite', writableRoots: [runCwd], networkAccess: false },
            serviceTierForTurn: 'default', ...(model ? { model: model } : {}),
            ...(reasoningEffort ? { effort: reasoningEffort } : {}),
          });
          break;
        }catch(error){
          if(attempt===0&&!active.turnId&&!signal?.aborted&&isCompactionTurnError(error)){
            await this._waitForThreadIdle(active.threadId,{signal});
            continue;
          }
          throw error;
        }
      }
      active.turnId ??= started.turn?.id;
      ownedConversation?.onTurnStarted?.(active.turnId);
      if (active.aborted && active.turnId) this._request('turn/interrupt', { threadId: active.threadId, turnId: active.turnId }).catch(() => {});
      this.stage = '等待模型回复';
      const finished = await this._imageAttachments(await completed);
      const tEnd = Date.now();
      modelMs = tEnd - tModelStart;
      firstDeltaMs = active.firstDeltaAt ? active.firstDeltaAt - tModelStart : null;
      this.lastTimings = {
        readyMs, accountMs, threadMs, quotaMs, firstDeltaMs, modelMs,
        totalMs: tEnd - tRunStart, reusedProcess, reusedThread,
      };
      this.stage = '已完成';
      return { ...finished, timings: this.lastTimings };
    } catch (error) {
      const keepWarmPreLease = Boolean(this.terminalMode && !active && !ownedThreadId && error?.keepWarmProcess === true);
      if (/already has an active writer/i.test(error?.message || '')) {
        const preLease = Boolean(this.terminalMode && !active && !ownedThreadId);
        error = Object.assign(
          new Error('Codex 原生会话正被另一连接占用（请关闭 Codex 客户端中打开的对应私聊窗口，或在终端顶栏/QQ 插件点「重置线程」开启新线程）。已保留会话和收到的回复，本轮不会自动重试。', { cause: error }),
          preLease ? { keepWarmProcess: true } : {},
        );
      }
      terminalError=error;
      // A failed start/transport must not leave an unobserved turn consuming quota.
      attachInputFailure(error, prepared?.states);
      if (active) this._event(active, { type: 'status', id: active.turnId, status: signal?.aborted ? 'interrupted' : 'failed', text: 'Codex 本轮未完成；不会自动重跑。' });
      // Failure before acquiring a writer lease can keep the healthy warm app-server alive.
      if (!keepWarmPreLease && !error?.keepWarmProcess) await this.close();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abortListener);
      if (active) {
        clearTimeout(active.abortTimer);
        this._clearInteractions(active);
        active.cancelCallbacks(abortError());
      }
      if (this.active === active) this.active = null;
      const keepWarm = Boolean(terminalError?.keepWarmProcess);
      try {
        // Unsubscribe alone has an inactivity grace period. Closing only our
        // stdio child releases its writer without archiving or forking the chat.
        if(!this.terminalMode || access==='execute' || (terminalError && !keepWarm))await this.close();
        if (ownedWork && ownedThreadId && access === 'execute') {
          try { await this.resetOwnedWorkThread(ownedThreadId); }
          catch (cause) {
            if(terminalError){terminalError.nativePolicyUnsafe=true;throw terminalError;}
            throw Object.assign(new Error('Codex 工作会话只读复位未确认，已停用该绑定；不会自动重跑。', {cause}), { nativePolicyUnsafe: true });
          }
        }
      } finally { try { if(!this.terminalMode || access==='execute' || (terminalError && !keepWarm))await this.close(); } finally { this.activeQQSandbox = null; this.busy=false; } }
    }
  }

  async close() {
    if (this.closing) return this.closing;
    const child = this.child;
    this.usageCache.clear();
    this.accountVerifiedAt = 0;
    this.terminalThreads.clear();
    this.threadCwds.clear();
    this.threadSystems.clear();
    this.qqConfigVerified = false;
    this.cachedQQConfig = null;
    if(this.terminalMode){this.sessionModes.clear();this.sessionAccess.clear();this.usageTotals.clear();}
    this.child = null;
    this.starting = null;
    this.ready = false;
    this.active?.cancelCallbacks(abortError());
    this._transportFailed(abortError());
    if (!child) return;
    const closing = new Promise((resolve, reject) => {
      if (child.exitCode != null || child.signalCode != null) return resolve();
      let deadline;
      const timer = setTimeout(() => {
        // npm installations may have a Node launcher above the Rust server.
        // Terminate only our still-live child tree, never other Codex clients.
        if (process.platform === 'win32' && this.spawnProcess === spawn && child.exitCode == null && child.signalCode == null && Number.isSafeInteger(child.pid) && child.pid > 0) {
          execFile('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:2000},()=>{});
        } else { try { child.kill(); } catch {} }
        deadline = setTimeout(() => {
          this.shutdownFailure = new Error('尚未确认本终端的 Codex 连接已退出，已暂停新调用。请退出并重开终端；不会另建会话或自动重试。');
          reject(this.shutdownFailure);
        }, 3000);
      }, 1500);
      child.once('exit', () => { clearTimeout(timer); clearTimeout(deadline); resolve(); });
      try { child.stdin.end(); } catch { try { child.kill(); } catch {} }
    });
    this.closing = closing;
    try { await closing; } finally { if (this.closing === closing) this.closing = null; }
  }
}
