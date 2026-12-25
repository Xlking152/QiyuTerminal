import { randomUUID } from 'node:crypto';
import { AccountIssueError, accountIssueFrom, safeAccountIssue } from './account-issue.mjs';

/** Shared control data only; never account credentials, balances or persona memory. */
export class AccountAvailability {
  constructor({ data, now = Date.now } = {}) { this.data = data; this.now = now; this.memory = {}; }
  read() {
    const value = this.data?.getSetting('accountAvailability', {}) || this.memory;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }
  write(value) { if (this.data) this.data.setSetting('accountAvailability', value); else this.memory = value; }
  snapshot() { return ['codex', 'dsh'].map(role => this.get(role)).filter(Boolean); }
  get(role) {
    const row = this.read()[role], issue = safeAccountIssue(row);
    if (!issue || typeof row.id !== 'string') return null;
    return { ...issue, id: row.id, detectedAt: row.detectedAt, noticeAttempted: row.noticeAttempted === true,
      taskId: typeof row.taskId === 'string' ? row.taskId.slice(0, 200) : null,
      phase: ['chat', 'discuss', 'plan', 'execute', 'review'].includes(row.phase) ? row.phase : null };
  }
  assert(role) { const issue = this.get(role); if (issue) throw new AccountIssueError(issue); }
  block(error, { taskId, phase } = {}) {
    const issue = accountIssueFrom(error); if (!issue) return null;
    const state = this.read(), prior = this.get(issue.role);
    if (prior && prior.kind === issue.kind) {
      if (issue.resetAt && issue.resetAt !== prior.resetAt) { state[issue.role].resetAt = issue.resetAt; this.write(state); }
      return this.get(issue.role);
    }
    state[issue.role] = { ...issue, id: randomUUID(), detectedAt: new Date(this.now()).toISOString(), noticeAttempted: false,
      taskId: typeof taskId === 'string' ? taskId.slice(0, 200) : null, phase };
    this.write(state); return this.get(issue.role);
  }
  claimNotice(role, id) {
    const state = this.read(), row = state[role];
    if (!row || row.id !== id || row.noticeAttempted) return false;
    row.noticeAttempted = true; this.write(state); return true;
  }
  clear(role, id, { verifiedQuota = false, acknowledged = false } = {}) {
    const state = this.read(), issue = this.get(role);
    if (!issue || issue.id !== id) throw new Error('账号提醒已变化，请刷新后重新检查。');
    if (role === 'codex' && verifiedQuota !== true || role === 'dsh' && acknowledged !== true) throw new Error('需要核实额度或由你明确确认处理后，才能解除暂停。');
    delete state[role]; this.write(state);
  }
}
