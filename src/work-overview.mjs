// Keep the always-visible work monitor independent of prompts, results and private tool data.
// IDs are references into the current profile list, never names or binding credentials.
const slot = tuple => Array.isArray(tuple) && tuple[0] ? [tuple[0]] : [];
const short = (text, length) => String(text || '').replace(/\s+/g,' ').trim().slice(0,length);

export function workOverview(t) {
  const out = {
    id:t.id, batch:t.batch, roomId:t.roomId || null, goal:short(t.goal,180),
    mode:t.mode || 'single', kind:'work',
    status:t.status, updated:t.updated, created:t.created, actor:slot(t.actor),
    lead:slot(t.lead || t.actor), reviewer:slot(t.reviewer),
    workers:(t.workers || []).map(slot), approved:!!t.approved,
    hasPlan:!!t.plan, hasReview:!!t.review, failedAt:t.failedAt,
    safeMode:t.safeMode === true, fallbackSingleSubtask:!!t.fallbackSingleSubtask,
    subtasks:(t.subtasks || []).map(s=>({
      id:s.id, title:short(s.title,160), assignee:s.assignee, status:s.status,
      attempts:s.attempts || 0, startedAt:s.startedAt, completedAt:s.completedAt
    }))
  };
  return out;
}
