import {maskedAccountId} from './ui-model.mjs';
export function displayDataSource(value, state = {}) {
  let text = String(value ?? '');
  const ids = [...(state.data?.groups || []).map(group => group.id),
    ...['ownerId', 'groupId', 'codexQq', 'dshQq'].map(key => state.settings?.[key])];
  for (const id of new Set(ids.filter(id => /^[1-9]\d{4,}$/.test(String(id))))) text = text.split(String(id)).join(maskedAccountId(String(id)));
  return text.replace(/(?<!\d)[1-9]\d{4,}(?!\d)/g, id => maskedAccountId(id));
}
export function cleanupSummary(cleanup) {
  const date = cleanup?.lastCleanupAt == null ? null : new Date(cleanup.lastCleanupAt);
  const when = date && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(date) : '尚无完成记录';
  return `临时记录逐条保留30天，过期后立即从查询排除。最近清理：${when}。不删除主群、长期记忆或工作区产物。`;
}
