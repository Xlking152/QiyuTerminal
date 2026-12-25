import path from 'node:path';
import { acquireRuntimeLock } from '../runtime-lock.mjs';
import { AccountIssueError } from '../account-issue.mjs';
import { applicationServices } from './data-controls.mjs';

/** Trusted local action only. Probes must never start inference or resume tasks. */
export async function handleAccountIssue(backend, input = {}) {
  const { role, issueId, action } = input;
  if (!['codex', 'dsh'].includes(role) || typeof issueId !== 'string' || !['check', 'acknowledge'].includes(action) ||
      action === 'acknowledge' && role !== 'dsh') throw new Error('账号提醒操作无效。');
  if (backend.disposed || ['starting', 'stopping'].includes(backend.state.bridge.state)) throw new Error('中转正在切换，请稍后检查账号。');
  backend.accountChecks ||= new Set();
  if (backend.accountChecks.has(role)) throw new Error('该账号正在检查，请稍候。');
  const config = backend.configured(), accounts = applicationServices(backend, config).accounts;
  if (accounts.get(role)?.id !== issueId) throw new Error('账号提醒已变化，请刷新后重新检查。');
  const lock = backend.room ? null : acquireRuntimeLock(path.join(config.dataDir, 'bridge.lock'));
  backend.accountChecks.add(role);
  let providers;
  try {
    // A separate, owned read-only connection avoids disturbing the running native turn.
    providers = backend.ProviderFactory(config);
    for (const provider of Object.values(providers)) backend.probes.add(provider);
    let report;
    try { report = await providers[role].checkAvailability(); }
    catch { report = { ok: false }; }
    if (accounts.get(role)?.id !== issueId) throw new Error('账号提醒已变化，请刷新后重新检查。');
    if (report.ok !== true) {
      if (report.issue) accounts.block(new AccountIssueError({ ...report.issue, role }));
      backend.state.models[role] = { ok: false, detail: '账号检查未通过，暂停继续保留。请在对应客户端处理后重查。' };
      backend.log(`${role === 'codex' ? 'Codex' : 'DSH'} 账号检查未通过，未启动模型任务。`, 'system', 'error');
    } else if (role === 'codex' && report.verification === 'quota') {
      accounts.clear(role, issueId, { verifiedQuota: true });
      backend.state.models[role] = { ok: true, detail: '会员额度预检通过，允许下次调用；旧任务仍保持中断，不会自动恢复。' };
      backend.log('Codex 额度预检通过，已解除新调用暂停；旧任务未恢复。');
    } else if (role === 'dsh' && report.verification === 'authentication') {
      backend.state.models[role] = { ok: true, detail: '原生账号授权可用；余额未验证，请在 DSH 客户端处理后明确确认允许下次调用。' };
      if (action === 'acknowledge') {
        accounts.clear(role, issueId, { acknowledged: true });
        backend.state.models[role].detail = '你已确认处理账号问题，允许下次调用；余额仍未验证，旧任务不会自动恢复。';
        backend.log('你已确认处理 DSH 账号问题；仅允许下次调用，旧任务未恢复。');
      } else backend.log('DSH 仅通过授权检查，余额未验证，暂停保留。');
    } else throw new Error('运行时未提供所需的只读检查，暂停继续保留。');
    return await backend.getState();
  } finally {
    if (providers) {
      await Promise.allSettled(Object.values(providers).map(provider => provider.close()));
      for (const provider of Object.values(providers)) backend.probes.delete(provider);
    }
    backend.accountChecks.delete(role); lock?.release();
  }
}
