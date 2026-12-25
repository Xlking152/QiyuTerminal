/** A local wall-clock budget, independent of account usage and billing. */
export function taskTimeoutError(timeoutMs, { work = false } = {}) {
  const duration = timeoutMs % 60_000 === 0 ? `${timeoutMs / 60_000} 分钟` : `${Number((timeoutMs / 1000).toFixed(3))} 秒`;
  const error = new Error(`本次连续${work ? '工作' : '只读处理'}已达到本机运行时限（${duration}），与会员剩余额度分开计算。`);
  error.code = 'LOCAL_RUNTIME_TIMEOUT';
  error.timeoutMs = timeoutMs;
  error.budget = work ? 'work' : 'read-only';
  return error;
}
