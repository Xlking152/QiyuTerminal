import { EventEmitter } from 'node:events';
import {connectBridge} from './wire.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startupEnvironment } from '../startup-environment.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
import {METHODS} from './rpc.mjs';
const detach=async channel=>channel.disconnect?.();

export function controllerChildEnv(source, root) {
  return { ...startupEnvironment(source), AICHATROOM_ROOT: root };
}

/** Narrow RPC proxy; raw process output never reaches the renderer. */
export class DesktopController extends EventEmitter {
  constructor({ root = defaultRoot, forkProcess = connectBridge, nodeBin = 'node', requestTimeoutMs = 100_000,
    disposeTimeoutMs = 20_000, terminateWorker = detach } = {}) {
    super();
    Object.assign(this, { root: path.resolve(root), forkProcess, nodeBin, requestTimeoutMs, disposeTimeoutMs, terminateWorker });
    this.pending = new Map();
    this.nextId = 1;
    this.child = null;
    this.closed = false;
    this.snapshot = null;
  }
  connect(){this._start()}
  _start() {
    if (this.closed) throw new Error('控制终端已关闭。');
    if (this.child) return;
    const child = this.forkProcess(path.join(this.root, 'src', 'desktop', 'terminal-bridge.mjs'), [], {
      cwd: this.root, execPath: this.nodeBin, env: controllerChildEnv(process.env, this.root),
      execArgv: [],
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.child = child;
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', () => {});
    child.on('message', message => {
      if (this.child !== child) return;
      if(message?.type==='snapshot-failure'){
        if(this.snapshot)this.emit('state',{...this.snapshot,refreshFailed:true});
        return;
      }
      if(message?.type==='channel'){this.emit('channel',message.event);return}
      if (message?.type === 'state') {
        this.snapshot = message.state;
        this.emit('state', message.state);
      } else if (message?.type === 'log') this.emit('log', message.item);
      else if (message?.type === 'response') {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.ok) {
          const result = message.result;
          const snapshot = result?.settings && result?.bridge ? result : result?.state?.settings ? result.state : null;
          const a = this.snapshot?.snapshot, b = snapshot?.snapshot;
          if (snapshot && !(a?.source && a.source === b?.source && Number.isSafeInteger(a.revision) && Number.isSafeInteger(b.revision) && b.revision < a.revision)) this.snapshot = snapshot;
          pending.resolve(result);
        }
        else pending.reject(new Error(message.error || '本机操作失败。'));
      }
    });
    const fail = () => {
      if (this.child !== child) return;
      this.child = null;
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error('本机控制进程已退出，请重新打开终端。')); }
      this.pending.clear();
      if (this.snapshot && !this.closed) {
        this.snapshot = { ...this.snapshot,
          service:'disconnected',coreReady:false,configured:false,libraryReady:false,extensionSlots:[],connectorUpdate:null,
          data:null,assistantIdentities:{},extensions:this.snapshot.extensions?.map(e=>({...e,running:false})),
          models: Object.fromEntries(['codex', 'dsh'].map(role => [role, { ok: null, detail: '控制进程已退出，模型账号尚未重新检测。' }])),
          accounts: Object.fromEntries(['codex', 'dsh'].map(role => [role, {
            processState: 'unknown', connectionState: 'unknown', detail: '控制进程已退出，QQ 登录和运行状态未知。',
          }])),
          bridge: { ...this.snapshot.bridge, state: 'error', task: null },
          connectionStartup: { state: 'error', stage: 'worker-exit', detail: 'Bridge 连接中断，请刷新状态后再操作。' },
          approvals: [],
          ...(this.snapshot.projectView ? { projectView: {
            ...this.snapshot.projectView,
            tasks: this.snapshot.projectView.tasks.map(task => task.status === 'running' ? { ...task, status: 'unknown', stage: '控制进程已退出，状态待核对。',
              ...(task.workflow ? { workflow: { ...task.workflow, state: 'interrupted' } } : {}),
              agents: Object.fromEntries(Object.entries(task.agents || {}).map(([role, value]) => [role,
                ['running', 'waiting'].includes(value.status) ? { ...value, status: 'unknown' } : value])) } : task),
            sessions: this.snapshot.projectView.sessions.map(session => ['running', 'waiting'].includes(session.status) ? { ...session, status: 'unknown' } : session),
          } } : {}),
        };
        this.emit('state', this.snapshot);
      }
    };
    child.once('error', fail);
    child.once('exit', fail);
  }
  _call(method, params) {
    if (!METHODS.has(method)) return Promise.reject(new Error('不支持的本机操作。'));
    if(this.snapshot?.service==='disconnected'&&!['getState','dispose'].includes(method))
      return Promise.reject(new Error('请先刷新本机服务的状态。'));
    try { this._start(); } catch (error) { return Promise.reject(error); }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = method==='manageData'&&params?.action==='agents'&&params.operation==='login'?195_000:method==='manageData'&&['work','lounge'].includes(params?.action)?500_000:['prepare', 'detectAssistants'].includes(method) ? 250_000 : method === 'dispose' ? this.disposeTimeoutMs : this.requestTimeoutMs;
      const timer = setTimeout(() => { this.child?.cancelPending?.(id);this.pending.delete(id); reject(new Error('本机操作超时，请查看连接状态后再操作。')); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.child.send({ type: 'request', id, method, params }, error => {
        if (!error) return;
        const request = this.pending.get(id);
        if (request) { this.pending.delete(id); clearTimeout(timer); reject(new Error('无法连接本机控制进程。')); }
      }); } catch { this.pending.delete(id); clearTimeout(timer); reject(new Error('无法连接本机控制进程。')); }
    });
  }
  getState() { return this._call('getState'); }
  manageData(values) { return this._call('manageData', values); }
  detach(){this.closed=true;this.child?.disconnect?.()}
  async dispose() {
    if (this.closed) return;
    const child = this.child;
    let acknowledged = false;
    try { if (child) await this._call('dispose'); acknowledged = true; }
    finally {
      this.closed = true;
      try {
        if (child && (child.exitCode === null || child.exitCode === undefined)) {
          if (!acknowledged) await this.terminateWorker(child);
          else {
            let timer;
            const exited = new Promise(resolve => {
              timer = setTimeout(() => resolve(false), 2000);
              child.once('exit', () => { clearTimeout(timer); resolve(true); });
            });
            child.disconnect?.();
            if (!await exited) await this.terminateWorker(child);
          }
        }
      } finally {
        for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('控制终端已关闭。')); }
        this.pending.clear();
      }
    }
  }
}
