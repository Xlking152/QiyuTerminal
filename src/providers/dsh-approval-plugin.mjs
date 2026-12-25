import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { publicText, publicPath, emitPublicEvent } from './telemetry.mjs';
import { approvalReview, APPROVAL_REVIEW_BLOCKED } from './approval-review.mjs';
import {projectOperationScope} from '../project-permissions.mjs';

export const name = 'aichatroom-approval-bridge';
export const inject = ['approval', 'permissionPresets', 'sandboxPolicy', 'sessions', 'sessionTitle'];
const EXECUTION_PREFIX = 'qq-execute-';
const TITLES = { casual: '闲聊', work: '工作' };
const allowedTools = new Set(['bash', 'pwsh', 'write', 'edit']);

function kindOf(value) {
  const id = String(value || '');
  const match=id.match(/^qq-(casual|work|execute)-[A-Za-z0-9-]{8,120}$/);
  return match?match[1]==='casual'?'casual':'work':null;
}

function callArguments(session, callId) {
  for (let seq = session.seq - 1, count = 0; seq >= 0 && count < 1500; seq--, count++) {
    const event = session.eventAt(seq);
    if (event?.type !== 'tool/call' || event.data?.callId !== callId) continue;
    let args = event.data.arguments;
    if (typeof args === 'string' && args.length < 200_000) { try { args = JSON.parse(args); } catch { return {}; } }
    return args && typeof args === 'object' ? args : {};
  }
  return {};
}

export function approvalPreview(req) {
  const args = callArguments(req.agent.session, req.callId);
  const file = ['write', 'edit'].includes(req.toolName);
  let command;
  if (!file) emitPublicEvent(event => { command = event.command; }, { type: 'command', command: args.command });
  const cwd = publicPath(req.agent.session.header?.cwd);
  const rawPaths = [args.file_path, args.path, args.filePath].filter(value => value !== undefined);
  const paths = rawPaths.map(publicPath).filter(Boolean);
  const scope=projectOperationScope(req.agent.session.header?.cwd||process.cwd(),rawPaths);
  const summary = [file ? 'DSH 请求本次文件操作的额外权限。' : 'DSH 请求本次命令的额外权限。',
      scope==='external'?'本次涉及项目目录外文件，需要你确认。':scope==='unknown'?'额外权限请求，不能仅凭工作目录判断命令范围。':'请求路径位于当前项目目录内。',publicText(req.reason, 1500), command, cwd && `目录：${cwd}`, paths.length && `涉及路径：${paths.join('、')}`].filter(Boolean).join('\n');
  const review = approvalReview({ kind: file ? 'file' : 'command', command: file ? undefined : args.command,
    cwd: req.agent.session.header?.cwd, paths: rawPaths, reason: req.reason, summary }, { strict: true });
  return { kind: file ? 'file' : 'command', itemId: publicText(req.callId, 256), command, cwd, paths,
    summary: review.summary, reviewComplete: review.reviewComplete,
    ...(!review.reviewComplete ? { reviewBlockedReason: APPROVAL_REVIEW_BLOCKED } : {}) };
}

/** Bridge the native permission, title and one-operation answerer seams. */
export function apply(ctx, config = {}) {
  const input = config.input ?? process.stdin;
  const notify = (method, params) => (config.write ?? (line => process.stdout.write(line)))(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  const pending = new Map();
  const reportPolicy = (session, requestId = null, access = null) => {
    const sandbox = ctx.sandboxPolicy.resolve({ session });
    const approval = ctx.approval.effectivePolicy(session);
    notify('aichatroom.sessionPolicy', {
      sessionId: String(session.id), sandbox: sandbox.mode, approval, workspaceRoot: sandbox.workspaceRoot,
      ...(requestId ? { requestId, access, ok: true } : {}),
    });
    return { ok: true, sessionId: String(session.id), sandbox: sandbox.mode, approval, workspaceRoot: sandbox.workspaceRoot };
  };
  const setTitle = (session, title) => {
    const kind = kindOf(session.id);
    if (!kind) throw new Error('只允许为程序自有的闲聊或工作会话写标题。');
    const normalized = publicText(String(title || '').trim(), 80).trim();
    if (!normalized) throw new Error('原生会话标题不能为空。');
    const existing = (() => { try { return ctx.sessionTitle.get(session); } catch { return undefined; } })();
    if (existing !== normalized) ctx.sessionTitle.rename(session, normalized);
    return normalized;
  };
  ctx.on('session/created', session => {
    // Every owned session starts read-only. Only the host's per-turn control
    // can enable project writes after validating the current confirmed plan.
    const id = String(session.id);
    const kind = kindOf(id);
    ctx.permissionPresets.set(session,'read-only');
    if (kind) {
      try { setTitle(session, TITLES[kind]); } catch { /* cosmetic; the host retries on archive/materialize */ }
    }
    reportPolicy(session);
  });
  ctx.on('approval/request', req => {
    const session = req.agent?.session;
    const id = String(session?.id || '');
    if (!session || !(id.startsWith(EXECUTION_PREFIX) || id.startsWith('qq-work-')) || !allowedTools.has(req.toolName) ||
        ctx.sandboxPolicy.resolve({ session }).mode !== 'workspace-write' || ctx.approval.effectivePolicy(session) !== 'ask') return Promise.resolve('rejected');
    if (req.signal?.aborted) return Promise.resolve('cancelled');
    const preview = approvalPreview(req);
    if (!preview.reviewComplete) {
      try { notify('aichatroom.approvalBlocked', { sessionId: String(session.id) }); } catch {}
      return Promise.resolve('rejected');
    }
    const requestId = `dsh-${randomUUID()}`;
    const sessionId = String(session.id);
    return new Promise(resolve => {
      let timer;
      const abort = () => finish('cancelled');
      const finish = outcome => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer); req.signal?.removeEventListener('abort', abort);
        try { notify('aichatroom.approvalResolved', { requestId, sessionId }); } catch {}
        resolve(outcome);
      };
      pending.set(requestId, { sessionId, finish });
      req.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => finish('unavailable'), config.requestTimeoutMs ?? 5 * 60_000);
      try { notify('aichatroom.approval', { requestId, sessionId, ...preview }); }
      catch { finish('unavailable'); }
    });
  }, { prepend: true });
  ctx.effect(() => {
    const lines = createInterface({ input });
    const findSession = sessionId => {
      const session = ctx.sessions.get(sessionId);
      if (!session) throw new Error('DSH 原生会话尚未在运行时打开。');
      return session;
    };
    const control = frame => {
      if (Object.hasOwn(frame, 'id')) return;
      const params = frame?.params;
      if (!params || typeof params.requestId !== 'string' || typeof params.sessionId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,120}$/.test(params.requestId) || !kindOf(params.sessionId)) return;
      const isAccess = frame.method === 'aichatroom.setSessionAccess';
      const isTitle = frame.method === 'aichatroom.setSessionTitle';
      if (!isAccess && !isTitle) return;
      try {
        const session = findSession(params.sessionId);
        if (isTitle) {
          const title = setTitle(session, params.title);
          notify('aichatroom.sessionTitleResult', { requestId: params.requestId, sessionId: params.sessionId, ok: true, title });
          return;
        }
        const wanted = params.access === 'execute' ? 'execute' : params.access === 'read-only' ? 'read-only' : null;
        if (!wanted || wanted === 'execute' && kindOf(params.sessionId) !== 'work') throw new Error('DSH 原生会话权限请求无效。');
        ctx.permissionPresets.set(session, wanted === 'execute' ? 'workspace-write' : 'read-only');
        reportPolicy(session, params.requestId, wanted);
      } catch (error) {
        const method = isTitle ? 'aichatroom.sessionTitleResult' : 'aichatroom.sessionAccessResult';
        try { notify(method, { requestId: params.requestId, sessionId: params.sessionId, ok: false,
          error: String(error?.message || error || '原生会话控制失败。').slice(0, 400) }); } catch {}
      }
    };
    lines.on('line', line => {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      // The native SDK transport sees and ignores these notifications too.
      if (frame?.method === 'aichatroom.setSessionAccess' || frame?.method === 'aichatroom.setSessionTitle') {
        control(frame);
        return;
      }
      if (frame?.method !== 'aichatroom.approvalAnswer' || Object.hasOwn(frame, 'id')) return;
      const params = frame.params;
      if (!params || typeof params.requestId !== 'string' || typeof params.sessionId !== 'string') return;
      const request = pending.get(params.requestId);
      if (!request || request.sessionId !== params.sessionId || !['accept', 'decline'].includes(params.decision)) return;
      request.finish(params.decision === 'accept' ? 'allowed-once' : 'rejected');
    });
    const closePending = () => { for (const request of [...pending.values()]) request.finish('cancelled'); };
    lines.once('close', closePending);
    notify('aichatroom.capabilities', { approvalBridge: 1, sessionPolicy: 1, sessionAccessControl: 1, nativeSessionControl: 1, nativeTitle: 1 });
    return () => { lines.close(); closePending(); };
  }, 'aichatroom: native session, title and approval bridge');
}
