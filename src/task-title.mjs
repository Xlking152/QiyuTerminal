// Titles are navigation labels, never the task's original request or a model
// context. Keep internal excerpt notices in evidence fields, out of labels.
export function taskTitle(value, max = 80) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const legacyNotice = /(?:\s*\[(?:本机|显示)摘录已截断\])+\s*$/u;
  const legacyTruncated = legacyNotice.test(value);
  const title = value.replace(legacyNotice, '').replace(/\s+/gu, ' ').trim();
  const points = Array.from(title);
  if (points.length > max || legacyTruncated && title && !title.endsWith('…')) return points.slice(0, Math.max(0, max - 1)).join('') + '…';
  return title;
}

export const PENDING_TASK_TITLE = '正在概括任务…';
export const TASK_TITLE_PROMPT = '请先在本轮正常回复开头给出 <qq-task-title>任务短标题</qq-task-title>，再自然处理或回复需求。用你对本次目标的理解概括，不照抄整段需求。建议8–20字，最多40字，纯文本单行，不含编号、进度或完成声明。标记仅供终端命名，不单独发QQ；不为标题另外调用模型，也不改变需求和授权范围。';
const titleTag=/<qq-task-title>([\s\S]*?)<\/qq-task-title>/gi;
export function stripTaskTitleControls(value){
  return String(value??'').replace(titleTag,'').replace(/<qq-task-title\b[\s\S]*$/gi,'').replace(/<\/?qq-task-title\b[^>]*(?:>|$)/gi,'').trim();
}
export function parseTaskTitle(value){
  const raw=String(value??''),blocks=[...raw.matchAll(titleTag)],text=stripTaskTitleControls(raw);
  if(!blocks.length)return {text,title:null,error:/<\/?qq-task-title\b/i.test(raw)?'标题标记不完整，未额外调用模型补写。':null};
  const title=blocks[0][1].trim();
  if(blocks.length!==1||!title||Array.from(title).length>40||/[\r\n\u0000-\u001f<>{}\[\]`]/u.test(title))return {text,title:null,error:'标题须为单个不超过40字的纯文本短句，未额外调用模型补写。'};
  return {text,title,error:null};
}
export function setAssistantTaskTitle(task,title,{role,tasks=[],now=Date.now(),sessionId}={}){
  if(task?.mode!=='work'||!['codex','dsh'].includes(role)||task.titleSummary?.source==='assistant')return false;
  const summary={source:'assistant',role,taskId:task.id,at:new Date(now).toISOString(),...(sessionId?{sessionId}:{})};
  task.title=title;task.titleSummary=summary;delete task.titleSummaryError;
  const id=task.workItemId||task.id;
  for(const member of new Set([task,...tasks.filter(t=>t.mode==='work'&&(t.workItemId||t.id)===id)])){
    member.workItemTitle=title;member.workItemTitleSummary={...summary};
  }
  return true;
}
export function ensureTaskTitle(task,tasks=[]){
  if(task?.mode!=='work'||task.title!==PENDING_TASK_TITLE)return;
  task.title=taskTitle(task.prompt,40)||'未命名任务';
  task.titleSummary={source:'request-excerpt'};
  const id=task.workItemId||task.id;
  for(const member of new Set([task,...tasks.filter(t=>t.mode==='work'&&(t.workItemId||t.id)===id)]))if(member.workItemTitle===PENDING_TASK_TITLE)member.workItemTitle=task.title;
}
