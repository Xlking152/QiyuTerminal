export {chatProfile as qqProfile} from './chat-profile.mjs';

function cleanSender(u, senderName = '') {
 const nick = typeof senderName === 'string' ? senderName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24) : '';
 if (nick) return nick;
 return u ? '群友' + String(u).slice(-4) : '群友';
}

function qqMemoryContext({ soul, memory } = {}) {
 const parts = [];
 const bio = typeof soul?.bio === 'string' ? soul.bio.trim() : '';
 if (bio) parts.push('人设参考：' + bio);
 const list = Array.isArray(memory) ? memory.filter(n => n && typeof n.content === 'string' && n.content.trim()) : [];
 if (list.length) {
  const lines = list.map(n => '- ' + (n.title ? n.title + '：' : '') + n.content.trim() + (n.origin ? '（' + n.origin + '）' : ''));
  parts.push('相关记忆：\n' + lines.join('\n'));
 }
 return parts.join('\n\n');
}

function formatNaturalLines(rows, { isGroup = false, botQq = '' } = {}) {
 const list = Array.isArray(rows) ? rows : [];
 const lines = list.map(r => {
  const text = String(r?.body ?? '').trim() || '[非文本消息]';
  if (r?.bot && (!botQq || String(r.u) === String(botQq))) return '你：' + text;
  if (r?.bot) return '群内助手：' + text;
  if (isGroup) return cleanSender(r?.u, r?.senderName) + '：' + text;
  return text;
 });
 while (lines.length > 1 && lines.join('\n').length > 8000) lines.shift();
 return lines.join('\n');
}

export function qqGroupMessage({ soul, memory }, group, rows, user, body, patrol, {
 persistent = true,
 privacy = 'standard',
 recallHint = '',
 extractHint = '',
 senderName = '',
 botQq = '',
 peerNames = [],
} = {}) {
 const privacyRule = privacy === 'private'
  ? '当前为私密/工作群，严格单群独立隔离，不引用其他群消息，也不外泄本群与私聊内容。'
  : privacy === 'public'
   ? '当前为允许共享公开群记忆的普通群，可自然结合已在其他公开群记录的普通经历；严禁泄露私聊与私密工作群内容。'
   : '当前为普通独立群，仅参考本群获准记忆与本群经历；严禁泄露私聊与私密工作群内容。';
 const roleLine = soul?.name ? '你的群内显示名为「' + soul.name + '」。' : '';
 const cleanPeers = Array.isArray(peerNames)
  ? [...new Set(peerNames.map(x => String(x || '').trim()).filter(Boolean))]
  : [];
 const peerLine = cleanPeers.length ? '当前本群其他协作助手：' + cleanPeers.join('、') + '。' : '';
 const system = [
  roleLine + '当前为 QQ 群聊（' + group + '），称呼随语境和日常习惯自然决定，按纯文字自然回复即可。' + privacyRule + peerLine + '群内多成员由栖羽终端桥接调度，日常对话无需调用 list_agents 查询成员。',
  qqMemoryContext({ soul, memory }),
  recallHint,
  extractHint,
 ].filter(Boolean).join('\n\n');

 const historyText = formatNaturalLines(rows, { isGroup: true, botQq });
 const fallbackLine = cleanSender(user, senderName) + '：' + (String(body ?? '').trim() || '[非文本消息]');
 const bodyText = historyText || fallbackLine;
 const text = patrol ? bodyText + '\n（如无需插话仅回 [SILENT]）' : bodyText;
 return { system, text };
}

export function qqPrivateMessage({ soul, memory }, user, rows, body, {
 persistent = true,
 recallHint = '',
 extractHint = '',
} = {}) {
 const cleanBody = String(body ?? '').trim() || '[非文本消息]';
 const memCtx = qqMemoryContext({ soul, memory });
 if (persistent) {
  // Keep user bubble completely pure: only non-empty memory/recall goes into the system layer.
  const system = [memCtx, recallHint].filter(Boolean).join('\n\n');
  return { system, text: cleanBody };
 }
 // Stateless API fallback: keep persona & instructions in system message, natural lines in user message.
 const roleLine = soul?.name ? '你的显示名为「' + soul.name + '」。' : '';
 const system = [
  roleLine + '你正在通过栖羽终端与对方私聊，按日常习惯自然聊天即可，称呼自由决定。',
  memCtx,
  recallHint,
  extractHint,
 ].filter(Boolean).join('\n\n');
 const historyText = formatNaturalLines(rows, { isGroup: false });
 const text = historyText || cleanBody;
 return { system, text };
}

// Backwards-compatible helpers for any remaining direct callers.
export function qqPrompt(profile, group, rows, user, body, patrol, hint = '', privacy = 'standard') {
 const built = qqGroupMessage(profile, group, rows, user, body, patrol, { persistent: false, privacy, recallHint: hint });
 return [built.system, built.text].filter(Boolean).join('\n\n');
}

export function qqPrivatePrompt(profile, user, rows, body, hint = '') {
 const built = qqPrivateMessage(profile, user, rows, body, { persistent: false, recallHint: hint });
 return [built.system, built.text].filter(Boolean).join('\n\n');
}
