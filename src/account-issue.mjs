const details = {
  'quota-exhausted': '账号可用额度已达到限制，请在客户端查看并处理或等待恢复。',
  'balance-insufficient': '原生服务报告余额不足，请你在 DSH 客户端处理账号余额。',
  'rate-limited': '原生服务暂时限流，请稍后由你重新检查；限流不代表余额不足。',
  'quota-unavailable': '暂时无法核实会员可用额度，请在客户端检查账号或连接。',
  'auth-required': '原生账号授权需要处理，请在对应客户端重新检查登录。',
};
export function safeResetAt(value, now = Date.now()) {
  let time = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time >= now - 300_000 && time <= now + 366 * 86_400_000 ? new Date(time).toISOString() : null;
}
export function safeAccountIssue(value) {
  if (!value || !['codex', 'dsh'].includes(value.role) || !Object.hasOwn(details, value.kind)) return null;
  return { role: value.role, kind: value.kind, detail: details[value.kind], ...(safeResetAt(value.resetAt) ? { resetAt: safeResetAt(value.resetAt) } : {}) };
}
export class AccountIssueError extends Error {
  constructor(value) {
    const issue = safeAccountIssue(value);
    if (!issue) throw new TypeError('账号问题格式无效。');
    super(`${issue.role === 'codex' ? 'Codex' : 'DSH'}：${issue.detail}`);
    this.name = 'AccountIssueError'; this.code = 'ACCOUNT_ACTION_REQUIRED'; this.issue = Object.freeze(issue);
  }
}
export const accountIssueFrom = error => error instanceof AccountIssueError ? safeAccountIssue(error.issue) : null;

/** Called only on native protocol error fields, never assistant text or tool output. */
export function providerAccountError(role, value, depth = 0) {
  if (depth < 2 && value && typeof value === 'object') for (const nested of [value.error, value.data]) {
    const issue = nested && typeof nested === 'object' ? providerAccountError(role, nested, depth + 1) : null;
    if (issue) return issue;
  }
  const code = String(value?.code ?? value?.codexErrorInfo ?? value?.type ?? value?.errorType ?? '').toLowerCase();
  const status = Number(value?.statusCode ?? value?.status ?? value?.httpStatus ?? (/^(?:http_)?(?:401|402|429)$/.test(code) ? code.replace('http_', '') : NaN));
  const message = String(value?.message ?? value?.error?.message ?? (typeof value === 'string' ? value : '')).slice(0, 8192);
  let kind;
  if (role === 'dsh' && code === 'account_quota') kind = 'quota-exhausted';
  else if (role === 'dsh' && (status === 402 || /^(?:insufficient_balance|balance_not_enough|payment_required|insufficient_quota)$/.test(code) || /insufficient\s+(?:account\s+)?balance|balance\s+(?:is\s+)?insufficient|余额不足|余额已用完/i.test(message))) kind = 'balance-insufficient';
  else if (role === 'codex' && (/^(?:usage_limit_reached|quota_exceeded|insufficient_quota|usage_limit_exceeded|usagelimitexceeded)$/.test(code) || /(?:hit|reached|exceeded|exhausted).{0,30}(?:usage|quota)\s*limit|usage\s+limit.{0,25}(?:reached|exceeded)|quota.{0,20}(?:exceeded|exhausted)|额度.{0,12}(?:用尽|用完|耗尽)/i.test(message))) kind = 'quota-exhausted';
  else if (status === 429 || /^(?:rate_limit|rate_limit_exceeded|rate_limited|too_many_requests)$/.test(code) || /rate.?limit.{0,20}(?:exceeded|reached)|too many requests/i.test(message)) kind = 'rate-limited';
  else if (status === 401 || /^(?:account_sign_in_required|account_token_invalid|unauthorized|authentication_error|invalid_api_key|auth_required|token_expired)$/.test(code)) kind = 'auth-required';
  return kind ? new AccountIssueError({ role, kind, resetAt: value?.resetsAt ?? value?.resetAt ?? value?.error?.resetsAt }) : null;
}

export function accountNoticeText(issue) {
  const role = issue.role === 'codex' ? 'Codex' : 'DSH';
  const reset = issue.resetAt ? `\n服务端提供的额度窗口重置时间：${new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' }).format(new Date(issue.resetAt))}（北京时间）；届时仍需手动检查。` : '\n服务端未提供可确认的恢复时间。';
  return `${role} 已暂停新调用：${issue.detail}${reset}\n已有阶段和项目改动保留。请在终端“连接与模型”处理提醒并手动检查；不会自动重试、换搭档、充值或切换付费 API。解除后旧任务仍不会自动恢复，请先核对改动，再确认剩余计划。`;
}
