export const DEFAULT_DISCUSSION_ROUNDS = 8;
export const MAX_DISCUSSION_ROUNDS = 30;
export const MAX_WORKFLOW_STAGES = 256;
export const MAX_PLAN_CHARACTERS = 6000;

export function parseDiscussionRounds(value) {
  const rounds = typeof value === 'number' ? value
    : typeof value === 'string' && /^[1-9]\d*$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > MAX_DISCUSSION_ROUNDS) {
    throw new Error(`自动交流上限必须是 1–${MAX_DISCUSSION_ROUNDS} 的整数；轮数统计接话机会，不要求各自发言。`);
  }
  return rounds;
}
