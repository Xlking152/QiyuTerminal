const RULESET_LABELS = {
  'infinite-horror': '无限恐怖（主神空间）',
  pf1e: 'Pathfinder 1e',
  coc7e: '克苏鲁的呼唤 7e',
};

const CAMP_LABELS = {
  pc: 'PC',
  npc: 'NPC',
  enemy: '敌对',
};

function stripInlineSecrets(text) {
  return String(text || '')
    .replace(/<!--\s*gm:[\s\S]*?-->/gi, '')
    .replace(/\[(?:GM暗骰|暗骰|GM备注|保密)[^\]]*\]/gi, '')
    .trim();
}

function isSecretEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.blind === true || entry.gmOnly === true || entry.hidden === true || entry.secret === true) {
    return true;
  }
  const vis = String(entry.visibility || '').toLowerCase().trim();
  if (vis === 'gm' || vis === 'blind' || vis === 'secret' || vis === 'private') {
    return true;
  }
  const text = String(entry.summary || entry.text || '');
  if (/^\s*(?:\[GM暗骰\]|\[暗骰\]|GM 暗骰)/i.test(text)) {
    return true;
  }
  return false;
}

function isCardPublicForLounge(card, campaignId) {
  if (!card || typeof card !== 'object') return false;
  if (!card.inSession) return false;
  if (card.gmOnlyLock === true || card.hidden === true || card.unrevealed === true) return false;
  // 若卡片显式绑定了 campaignId，严格校验仅限当前团，禁止跨团混入
  if (card.campaignId && String(card.campaignId) !== String(campaignId)) return false;
  return true;
}

function extractPublicResources(card) {
  const sys = card?.system;
  if (!sys || typeof sys !== 'object') return [];
  const res = [];
  const rs = String(card.ruleset || 'infinite-horror');

  if (rs === 'infinite-horror') {
    const forms = Array.isArray(sys.forms) ? sys.forms : [];
    const activeForm = forms.find(f => f.id === (sys.activeFormId || sys.currentFormId)) || forms[0];
    const hp = activeForm?.healthBase || sys.health;
    if (hp) {
      const cur = hp.current ?? hp.value ?? hp.max ?? hp.baseMax;
      const max = hp.max ?? hp.baseMax ?? cur;
      if (cur !== undefined && max !== undefined) res.push(`生命 ${cur}/${max}`);
    }
    const pools = activeForm?.resources || activeForm?.resourceBases || sys.resources;
    if (pools && typeof pools === 'object') {
      for (const [k, v] of Object.entries(pools).slice(0, 2)) {
        if (v && typeof v === 'object' && (v.current !== undefined || v.value !== undefined)) {
          const cur = v.current ?? v.value;
          const max = v.max ?? v.baseMax ?? cur;
          res.push(`${v.label || k} ${cur}/${max}`);
        }
      }
    }
  } else if (rs === 'pf1e') {
    const hp = sys.attributes?.hp || sys.health;
    if (hp) {
      const cur = hp.value ?? hp.current ?? hp.max;
      const max = hp.max ?? cur;
      if (cur !== undefined && max !== undefined) res.push(`HP ${cur}/${max}`);
    }
    if (sys.attributes?.ac?.normal !== undefined) {
      res.push(`AC ${sys.attributes.ac.normal}`);
    }
  } else if (rs === 'coc7e') {
    const hp = sys.attributes?.hp || sys.health;
    const san = sys.attributes?.san || sys.san;
    const mp = sys.attributes?.mp;
    if (hp) res.push(`HP ${hp.value ?? hp.current ?? 0}/${hp.max ?? 0}`);
    if (san) res.push(`SAN ${san.value ?? san.current ?? 0}/${san.max ?? 99}`);
    if (mp) res.push(`MP ${mp.value ?? mp.current ?? 0}/${mp.max ?? 0}`);
  }
  return res;
}

export const MAX_RPGMAP_TOOL_CALLS_PER_TURN = 5;

export function formatMcpToolSummaryLine(tool) {
  if (typeof tool === 'string' && tool.trim()) {
    return `- ${tool.trim()}()`;
  }
  if (!tool || typeof tool !== 'object' || !tool.name) return '';
  const name = String(tool.name).trim();
  if (!name) return '';
  const required = Array.isArray(tool.inputSchema?.required)
    ? tool.inputSchema.required.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
    : [];
  const sig = required.length ? `${name}(${required.join(', ')})` : `${name}()`;
  const desc = String(tool.description || '').replace(/\s+/g, ' ').trim();
  const shortDesc = desc.length > 60 ? `${desc.slice(0, 60)}…` : desc;
  return shortDesc ? `- ${sig}: ${shortDesc}` : `- ${sig}`;
}

export function parseRpgmapToolCall(text) {
  const raw = String(text || '');
  const match = raw.match(/^\s*```rpgmap-tool\s+([\s\S]*?)```\s*$/i);
  if (!match) return null;
  let parsed;
  try {
    parsed = JSON.parse(match[1].trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(name)) return null;
  const rawArgs = parsed.arguments !== undefined ? parsed.arguments : parsed.args;
  if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) return null;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  return { name, arguments: args, blockText: match[0] };
}

function publicToolResult(key, value) {
  if (/^(gmNotes?|secretNotes?|secret|token|apiKey|authorization|password|raw)$/i.test(key)) return undefined;
  if (isSecretEntry(value) || value?.gmOnlyLock === true || value?.unrevealed === true) return '[私密结果已隐藏]';
  return typeof value === 'string' ? stripInlineSecrets(value) : value;
}

export async function runRpgmapToolLoop({
  invoke,
  callTool,
  initialPrompt = '',
  maxCalls = MAX_RPGMAP_TOOL_CALLS_PER_TURN,
  signal,
  onToolEvent,
} = {}) {
  const limit = Math.min(MAX_RPGMAP_TOOL_CALLS_PER_TURN, Math.max(1, Math.floor(Number(maxCalls)) || MAX_RPGMAP_TOOL_CALLS_PER_TURN));
  const toolCalls = [];
  signal?.throwIfAborted?.();
  let result = await invoke(initialPrompt, 0);

  for (let step = 1; step <= limit; step += 1) {
    signal?.throwIfAborted?.();
    const call = parseRpgmapToolCall(result?.text);
    if (!call) {
      return { ...result, toolCalls };
    }
    let toolRes;
    try {
      toolRes = await callTool(call.name, call.arguments);
    } catch (err) {
      toolRes = { ok: false, error: err?.message || `调用工具 ${call.name} 失败` };
    }
    toolCalls.push({ name: call.name, arguments: call.arguments, ok: Boolean(toolRes?.ok) });
    onToolEvent?.({
      kind: 'rpgmapTool',
      name: call.name,
      ok: Boolean(toolRes?.ok),
      step,
      maxCalls: limit,
    });

    if (toolRes?.denied) return { ...result, text: '当前频道的工具授权已失效或未开放该工具，本轮调用已停止。', toolCalls };
    const isBlind = isSecretEntry(call.arguments) || isSecretEntry(toolRes?.payload);
    const payload = isBlind ? { ok: Boolean(toolRes?.ok), privateResult: '私密结果已隐藏' }
      : (toolRes?.ok ? toolRes.payload ?? { ok: true } : { ok: false, error: '调用失败' });
    const serialized = JSON.stringify(payload, publicToolResult);
    const clipped = serialized.length > 3500 ? `${serialized.slice(0, 3500)}…` : serialized;
    const blindNote = isBlind ? '\n（注意：本次为暗骰/GM私密调用，严禁向玩家端透出真实点数或私密结果。）' : '';
    const capNote = step >= limit ? `\n（已达到本轮最大连续工具调用上限 ${limit} 次，请直接基于现有结果继续叙事，不要再输出 rpgmap-tool 调用块。）` : '';
    const followUp = [
      `[RPGmap 工具返回：${call.name}（第 ${step}/${limit} 次）]`,
      clipped,
      blindNote,
      '请基于上述结果继续叙事，或仅在确有必要时再发起一次工具调用。',
      capNote,
    ].filter(Boolean).join('\n');

    signal?.throwIfAborted?.();
    result = await invoke(followUp, step);
  }

  if (parseRpgmapToolCall(result?.text)) {
    return { ...result, text: `本轮已调用 ${limit} 次 RPGmap 工具，未执行更多请求。`, toolCalls };
  }
  return { ...result, toolCalls };
}

/**
 * 休息大厅（Lounge）防超游上下文提供器。
 * 严格红线：
 * 1. 未绑定跑团的普通房间零注入（injected: false, systemContext: ''）；
 * 2. 绑定 A 团时严禁混入 B 团角色、章节或战局记录；
 * 3. 自动剥离 GM 暗骰、gmNotes / secretNote / visibility==='gm' 与未公开怪物/隐藏角色信息。
 */
export function buildRpgLoungeContext({ roomId, rpgState, maxRecentLogs = 6, mcpCapabilities = null } = {}) {
  const empty = { injected: false, campaignId: null, systemContext: '' };
  if (!roomId || !rpgState || typeof rpgState !== 'object') return empty;

  const session = rpgState.session;
  if (!session || String(session.boundRoomId || '') !== String(roomId)) {
    return empty;
  }

  const campaigns = Array.isArray(rpgState.campaigns) ? rpgState.campaigns : [];
  const campaign = campaigns.find(c => String(c.id) === String(session.campaignId));
  if (!campaign) return empty;

  const rulesetLabel = RULESET_LABELS[campaign.ruleset] || campaign.ruleset || '通用规则';
  const cards = Array.isArray(rpgState.cards) ? rpgState.cards : [];
  const publicCards = cards.filter(c => isCardPublicForLounge(c, campaign.id));

  const lines = [
    `[跑团房间公开上下文 · 严禁超游]`,
    `当前团：《${stripInlineSecrets(campaign.title || '未命名团')}》（规则：${rulesetLabel} · 第 ${Number(session.round) || 1} 轮）`,
  ];

  if (publicCards.length) {
    lines.push('当前入团角色公开状态：');
    for (const c of publicCards.slice(0, 12)) {
      const campTag = CAMP_LABELS[c.camp] || '角色';
      const titleText = c.title ? ` · ${stripInlineSecrets(c.title)}` : '';
      const resText = extractPublicResources(c).join(' / ');
      const statusSuffix = resText ? `（${resText}）` : '';
      // 绝不输出 secretNote / gmNotes / system.gmNotes / system.secret
      lines.push(`- ${stripInlineSecrets(c.name || '未命名')}${titleText} [${campTag}]${statusSuffix}`);
    }
  }

  const publicLogs = [];
  const receipts = Array.isArray(session.recentReceipts) ? session.recentReceipts : [];
  for (const r of receipts) {
    if (isSecretEntry(r)) continue;
    if (r.campaignId && String(r.campaignId) !== String(campaign.id)) continue;
    const summary = stripInlineSecrets(r.summary || '');
    if (!summary) continue;
    publicLogs.push(`${stripInlineSecrets(r.actor || '系统')}：${summary}`);
    if (publicLogs.length >= maxRecentLogs) break;
  }

  // 若当前团已有公开章节记录且公开日志仍有余量，仅补充当前团最近公开条目
  if (publicLogs.length < maxRecentLogs && Array.isArray(campaign.chapters) && campaign.chapters.length) {
    const lastChap = campaign.chapters[campaign.chapters.length - 1];
    const entries = Array.isArray(lastChap?.entries) ? lastChap.entries : [];
    for (let i = entries.length - 1; i >= 0 && publicLogs.length < maxRecentLogs; i -= 1) {
      const e = entries[i];
      if (isSecretEntry(e)) continue;
      const text = stripInlineSecrets(e.text || '');
      if (!text) continue;
      publicLogs.push(`${stripInlineSecrets(e.speaker || '旁白')}：${text}`);
    }
  }

  if (publicLogs.length) {
    lines.push('最近公开跑团记录：');
    for (const item of publicLogs) {
      lines.push(`- ${item}`);
    }
  }

  if (mcpCapabilities && mcpCapabilities.connected) {
    const instructions = String(mcpCapabilities.instructions || '').trim();
    const tools = Array.isArray(mcpCapabilities.tools) ? mcpCapabilities.tools : [];
    if (instructions || tools.length) {
      lines.push('[RPGmap MCP 动态能力摘要（内存态，重连自动刷新）]');
      if (instructions) {
        const clipped = instructions.length > 1200 ? `${instructions.slice(0, 1200)}…` : instructions;
        lines.push(`服务端指南：${clipped}`);
      }
      if (tools.length) {
        lines.push('当前开放工具（单行摘要，不含原始 Schema）：');
        for (const t of tools) {
          const line = formatMcpToolSummaryLine(t);
          if (line) lines.push(line);
        }
        lines.push('调用格式：需要调用工具时，仅输出代码块 ```rpgmap-tool\\n{"name":"工具名","arguments":{...}}\\n```，系统会执行通用 callTool(name, args) 并回喂结果（单轮最多连续 5 次）。');
      }
      lines.push('调用原则：先摘要检索 → 再单条精查 → 最后执行结算；暗骰（blind: true / visibility: "gm"）严禁向玩家端透出真实点数。');
    }
  }

  lines.push('规则提示：仅依据上述公开信息推进剧情与扮演，不得引用未公开的 GM 备注、暗骰点数或隐藏敌方数据。');

  return {
    injected: true,
    campaignId: String(campaign.id),
    ruleset: String(campaign.ruleset || ''),
    hasMcpTools: Boolean(mcpCapabilities && mcpCapabilities.connected && Array.isArray(mcpCapabilities.tools) && mcpCapabilities.tools.length),
    systemContext: lines.join('\n'),
  };
}
