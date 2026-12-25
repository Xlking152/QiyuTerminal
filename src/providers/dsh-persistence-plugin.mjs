import { createInterface } from 'node:readline';

export const name = 'aichatroom-dsh-persistence';
export const inject = ['sessionPersistence', 'compaction', 'agents'];

const SESSION_ID = /^qq-(?:casual|work|execute)-[A-Za-z0-9-]{8,120}$/;
const REQUEST_ID = /^ctl-\d+$/;

function clean(value) {
  return String(value?.message ?? value ?? 'DSH 持久化维护未完成。')
    .replace(/\bsk-[\w-]+/g, '[已隐藏密钥]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .slice(0, 400);
}

function request(params) {
  return params && typeof params.requestId === 'string' && REQUEST_ID.test(params.requestId) &&
    typeof params.sessionId === 'string' && SESSION_ID.test(params.sessionId);
}

/**
 * DSH-specific maintenance bridge for the terminal SDK.
 * It exposes only same-session compaction and read-only deletion checks; it
 * never reads client history, never writes chat text to stdout, and never
 * deletes SDK files because this SDK has no deletion/retention API.
 */
export function apply(ctx, config = {}) {
  const input = config.input ?? process.stdin;
  const write = config.write ?? (line => process.stdout.write(line));
  return ctx.effect(() => {
    const jobs = new Map();
    const notify = (method, params) => {
      try { write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`); } catch {}
    };
    const abortAll = () => {
      for (const job of jobs.values()) job.controller.abort(new Error('终端已关闭，持久化维护已停止。'));
      jobs.clear();
    };
    const compact = params => {
      if (!request(params) || jobs.has(params.requestId)) return;
      let agent;
      try {
        agent = ctx.agents.get(params.sessionId);
        if (!agent) throw new Error('原生会话尚未在当前连接中打开。');
      } catch (error) {
        notify('aichatroom.compactResult', { requestId: params.requestId, sessionId: params.sessionId, ok: false, error: clean(error) });
        return;
      }
      const controller = new AbortController();
      const job = { controller, cancel: () => controller.abort(new Error('终端已停止本轮压缩。')) };
      jobs.set(params.requestId, job);
      void (async () => {
        try {
          const result = await ctx.compaction.compactNow(agent, controller.signal, params.requestId);
          if (controller.signal.aborted) return;
          notify('aichatroom.compactResult', { requestId: params.requestId, sessionId: params.sessionId,
            ok: true, compacted: result !== null, ...(Number.isSafeInteger(result?.summarySeq) ? { summarySeq: result.summarySeq } : {}) });
        } catch (error) {
          if (controller.signal.aborted) return;
          notify('aichatroom.compactResult', { requestId: params.requestId, sessionId: params.sessionId, ok: false, error: clean(error) });
        } finally {
          jobs.delete(params.requestId);
        }
      })();
    };
    const remove = params => {
      if (!params || typeof params.requestId !== 'string') return;
      jobs.get(params.requestId)?.cancel();
    };
    const checkDelete = params => {
      if (!request(params)) return;
      void (async () => {
        try {
          await ctx.sessionPersistence.stat(params.sessionId);
          notify('aichatroom.deleteResult', { requestId: params.requestId, sessionId: params.sessionId, ok: false,
            unsupported: true, error: 'DSH SDK 0.2.1-rc.4 没有删除/保留接口；未删除任何受管资料，保留待处理状态。' });
        } catch (error) {
          if (error?.name === 'SessionPersistenceNotFoundError' || /not found|does not exist|不存在/i.test(clean(error))) {
            notify('aichatroom.deleteResult', { requestId: params.requestId, sessionId: params.sessionId, ok: true, absent: true });
          } else {
            notify('aichatroom.deleteResult', { requestId: params.requestId, sessionId: params.sessionId, ok: false, error: clean(error) });
          }
        }
      })();
    };
    const lines = createInterface({ input });
    lines.on('line', line => {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (Object.hasOwn(frame, 'id')) return;
      const params = frame?.params;
      if (frame?.method === 'aichatroom.compactSession') compact(params);
      else if (frame?.method === 'aichatroom.cancelMaintenance') remove(params);
      else if (frame?.method === 'aichatroom.deleteSession') checkDelete(params);
    });
    lines.once('close', abortAll);
    notify('aichatroom.capabilities', { sessionPersistence: 1, sessionCompaction: 1, sessionRetention: 0 });
    return () => { lines.close(); abortAll(); };
  }, 'aichatroom: dsh persistence maintenance');
}
