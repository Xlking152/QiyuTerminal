import { RELEASE } from '../version.mjs';

export const DEFAULT_RPGMAP_MCP_ENDPOINT = 'http://127.0.0.1:30000/mcp';
export const DEFAULT_RPGMAP_TIMEOUT_MS = 3000;

export function normalizeMcpEndpoint(endpoint) {
  const raw = String(endpoint || '').trim();
  if (!raw || raw === 'ws://127.0.0.1:8765/rpgmap') return DEFAULT_RPGMAP_MCP_ENDPOINT;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`无效的 RPGmap MCP 地址：${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`RPGmap MCP 地址仅支持 http/https 协议：${raw}`);
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = '/mcp';
  }
  return parsed.toString();
}

export function buildMcpHeaders(secret, extra = {}) {
  const headers = {
    Accept: 'application/json, text/event-stream',
    ...extra,
  };
  const token = String(secret || '').trim();
  if (token) {
    headers['X-RPGmap-MCP-Secret'] = token;
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function formatHttpError(status, detail) {
  if (status === 401 || status === 403) {
    const suffix = detail && !/^HTTP\s+\d+$/i.test(detail) ? `（${detail}）` : '';
    return {
      errorKind: 'auth',
      error: `鉴权失败（HTTP ${status}）${suffix}：请检查可选密钥（X-RPGmap-MCP-Secret / Bearer）是否正确`,
    };
  }
  return {
    errorKind: 'http',
    error: detail || `HTTP ${status}`,
  };
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const ms = Math.max(200, Number(timeoutMs) || DEFAULT_RPGMAP_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`连接超时（${ms}ms，${url}）：请检查 RPGmap 桌面端是否响应`)), ms);
  try {
    return await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
  } catch (err) {
    const timedOut = controller.signal.aborted || err?.name === 'AbortError';
    const rawDetail = String(err?.cause?.code || err?.code || err?.cause?.message || err?.message || '').trim();
    const message = timedOut
      ? `连接超时（${ms}ms，${url}）：请检查 RPGmap 桌面端是否响应`
      : `网络不可达或端口未启动（${url}）：请确认 RPGmap 桌面端已启动并开启 MCP 服务${rawDetail ? ` [${rawDetail}]` : ''}`;
    const wrapped = new Error(message);
    wrapped.timedOut = timedOut;
    wrapped.errorKind = timedOut ? 'timeout' : 'network';
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
}

export async function parseMcpHttpPayload(response) {
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  const text = await response.text();
  if (!text.trim()) return {};
  if (contentType.includes('text/event-stream')) {
    const frames = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLines = block
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim())
        .filter(Boolean);
      if (!dataLines.length) continue;
      const joined = dataLines.join('\n');
      if (joined === '[DONE]') continue;
      try {
        frames.push(JSON.parse(joined));
      } catch {
        // ignore non-JSON keepalive frame
      }
    }
    const matched = [...frames].reverse().find(f => f && (f.result !== undefined || f.error !== undefined || f.jsonrpc === '2.0'));
    if (matched) return matched;
    if (frames.length) return frames.at(-1);
    throw new Error('无法解析 RPGmap MCP SSE 响应');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`RPGmap MCP 返回了非 JSON 响应：${text.slice(0, 120)}`);
  }
}

export function extractToolPayload(rpcResult) {
  if (!rpcResult || typeof rpcResult !== 'object') {
    return { isError: false, payload: rpcResult, text: '' };
  }
  const textParts = Array.isArray(rpcResult.content)
    ? rpcResult.content
      .filter(item => item && item.type === 'text' && typeof item.text === 'string')
      .map(item => item.text)
    : [];
  const text = textParts.join('\n').trim();
  const isError = Boolean(rpcResult.isError);
  if (rpcResult.structuredContent !== undefined) {
    return { isError, payload: rpcResult.structuredContent, text };
  }
  if (text) {
    try {
      return { isError, payload: JSON.parse(text), text };
    } catch {
      return { isError, payload: { text }, text };
    }
  }
  return { isError, payload: rpcResult, text };
}

function pickPrimaryRollRecord(payload) {
  if (!payload || typeof payload !== 'object') return {};
  if (Array.isArray(payload.results) && payload.results[0] && typeof payload.results[0] === 'object') {
    return payload.results[0];
  }
  if (payload.roll && typeof payload.roll === 'object') return payload.roll;
  if (payload.result && typeof payload.result === 'object') return payload.result;
  return payload;
}

function extractDiceRolls(rec) {
  if (Array.isArray(rec.rolls) && rec.rolls.length) return rec.rolls;
  if (Array.isArray(rec.values) && rec.values.length) return rec.values;
  if (Array.isArray(rec.dice) && rec.dice.length) return rec.dice;
  if (Array.isArray(rec.terms)) {
    const out = [];
    for (const t of rec.terms) {
      if (Array.isArray(t?.rolls)) out.push(...t.rolls);
      else if (Array.isArray(t?.kept)) out.push(...t.kept);
      else if (Array.isArray(t?.values)) out.push(...t.values);
    }
    if (out.length) return out;
  }
  return [];
}

export function formatRpgmapRollSummary(payload, fallbackExpr = '', fallbackLabel = '') {
  const rec = pickPrimaryRollRecord(payload);
  const directSummary = typeof payload?.summary === 'string' && payload.summary.trim()
    ? payload.summary.trim()
    : (typeof rec.summary === 'string' && rec.summary.trim()
      ? rec.summary.trim()
      : (typeof rec.evaluation?.summary === 'string' && rec.evaluation.summary.trim() ? rec.evaluation.summary.trim() : ''));
  if (directSummary) return directSummary;

  const expr = rec.expression || rec.normalized || payload?.expression || fallbackExpr || '骰子';
  const label = rec.label || payload?.label || fallbackLabel || '';
  const rolls = extractDiceRolls(rec);
  const total = rec.total ?? rec.value ?? payload?.total;
  const successes = rec.evaluation?.successes ?? rec.successes ?? rec.totalSuccesses ?? rec.successCount ?? payload?.successes;
  const outcome = rec.evaluation?.outcome || rec.outcome || rec.status || payload?.outcome || '';

  const parts = [expr];
  if (rolls && rolls.length) {
    const shown = rolls.length <= 12
      ? `[${rolls.map(r => (typeof r === 'object' && r !== null ? (r.value ?? r.result ?? r.face ?? '?') : r)).join(', ')}]`
      : `[共${rolls.length}骰]`;
    parts.push(`= ${shown}`);
  }
  if (successes !== undefined && successes !== null) {
    parts.push(`→ ${successes} 成功`);
    if (total !== undefined && total !== null) parts.push(`(总和 ${total})`);
  } else if (total !== undefined && total !== null) {
    parts.push(`→ ${total}`);
  } else if (typeof payload?.text === 'string' && payload.text.trim()) {
    return payload.text.trim();
  }
  if (outcome) parts.push(`[${outcome}]`);
  if (label) parts.push(`（${label}）`);
  return parts.join(' ');
}

export function createRpgmapMcpClient({
  endpoint = DEFAULT_RPGMAP_MCP_ENDPOINT,
  secret = '',
  timeoutMs = DEFAULT_RPGMAP_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前运行环境缺少 fetch 实现');
  }
  let rpcSeq = 0;

  async function ping() {
    const started = Date.now();
    let url;
    try {
      url = normalizeMcpEndpoint(endpoint);
    } catch (err) {
      return { ok: false, endpoint: String(endpoint || ''), timedOut: false, status: 0, errorKind: 'invalid_url', error: err.message, latencyMs: 0 };
    }
    try {
      const response = await fetchWithTimeout(fetchImpl, url, {
        method: 'GET',
        headers: buildMcpHeaders(secret),
      }, timeoutMs);
      const latencyMs = Date.now() - started;
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const body = await parseMcpHttpPayload(response);
          if (body?.error) detail = typeof body.error === 'string' ? body.error : (body.error.message || detail);
        } catch {
          // ignore
        }
        const formatted = formatHttpError(response.status, detail);
        return { ok: false, endpoint: url, timedOut: false, status: response.status, errorKind: formatted.errorKind, error: formatted.error, latencyMs };
      }
      const data = await parseMcpHttpPayload(response);
      const tools = Array.isArray(data.tools) ? data.tools : [];
      return {
        ok: true,
        endpoint: url,
        name: String(data.name || 'rpgmap-mcp'),
        version: String(data.version || ''),
        transport: String(data.transport || 'streamable-http'),
        readOnly: Boolean(data.readOnly),
        worldId: data.worldId ?? '',
        worldInitialized: Boolean(data.worldInitialized),
        tools,
        toolCount: tools.length,
        latencyMs,
        raw: data,
      };
    } catch (err) {
      return {
        ok: false,
        endpoint: url,
        timedOut: Boolean(err?.timedOut),
        status: 0,
        errorKind: err?.errorKind || (err?.timedOut ? 'timeout' : 'network'),
        error: err?.message || '连接 RPGmap MCP 失败',
        latencyMs: Date.now() - started,
      };
    }
  }

  async function rpc(method, params = {}) {
    const started = Date.now();
    const url = normalizeMcpEndpoint(endpoint);
    const id = ++rpcSeq;
    const response = await fetchWithTimeout(fetchImpl, url, {
      method: 'POST',
      headers: buildMcpHeaders(secret, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
    }, timeoutMs);
    const latencyMs = Date.now() - started;
    const body = await parseMcpHttpPayload(response);
    if (!response.ok) {
      const errMsg = body?.error?.message || (typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`);
      const err = new Error(errMsg);
      err.status = response.status;
      err.latencyMs = latencyMs;
      throw err;
    }
    if (body?.error) {
      const err = new Error(body.error.message || `JSON-RPC 错误 (${body.error.code ?? 'unknown'})`);
      err.code = body.error.code;
      err.latencyMs = latencyMs;
      throw err;
    }
    return { result: body?.result, raw: body, latencyMs };
  }

  async function initialize(params = {}) {
    try {
      const clientParams = {
        protocolVersion: params.protocolVersion || '2025-03-26',
        capabilities: params.capabilities && typeof params.capabilities === 'object' ? params.capabilities : {},
        clientInfo: params.clientInfo && typeof params.clientInfo === 'object'
          ? params.clientInfo
          : { name: 'qiyu-terminal', version: RELEASE },
      };
      const { result, raw, latencyMs } = await rpc('initialize', clientParams);
      const instructions = typeof result?.instructions === 'string' ? result.instructions : '';
      return {
        ok: true,
        protocolVersion: String(result?.protocolVersion || ''),
        capabilities: result?.capabilities && typeof result.capabilities === 'object' ? result.capabilities : {},
        serverInfo: result?.serverInfo && typeof result.serverInfo === 'object' ? result.serverInfo : null,
        instructions,
        latencyMs,
        raw,
      };
    } catch (err) {
      return {
        ok: false,
        timedOut: Boolean(err?.timedOut),
        status: err?.status || 0,
        error: err?.message || 'RPGmap MCP initialize 握手失败',
        latencyMs: err?.latencyMs || 0,
      };
    }
  }

  async function listTools() {
    try {
      const { result, raw, latencyMs } = await rpc('tools/list', {});
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      return { ok: true, tools, toolCount: tools.length, latencyMs, raw };
    } catch (err) {
      return {
        ok: false,
        timedOut: Boolean(err?.timedOut),
        status: err?.status || 0,
        error: err?.message || '读取 RPGmap 工具列表失败',
        latencyMs: err?.latencyMs || 0,
      };
    }
  }

  async function callTool(name, args = {}) {
    const toolName = String(name || '').trim();
    if (!toolName) {
      return { ok: false, timedOut: false, error: '缺少 RPGmap 工具名 name' };
    }
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    try {
      const { result, raw, latencyMs } = await rpc('tools/call', { name: toolName, arguments: safeArgs });
      const { isError, payload, text } = extractToolPayload(result);
      if (isError) {
        const msg = payload?.error || payload?.message || text || `RPGmap 工具 ${toolName} 执行失败`;
        return { ok: false, timedOut: false, error: String(msg), payload, text, latencyMs, raw };
      }
      return { ok: true, payload, text, latencyMs, raw };
    } catch (err) {
      return {
        ok: false,
        timedOut: Boolean(err?.timedOut),
        status: err?.status || 0,
        error: err?.message || `调用 RPGmap 工具 ${toolName} 失败`,
        latencyMs: err?.latencyMs || 0,
      };
    }
  }

  async function getMapState(args = {}) {
    const res = await callTool('get_map_state', args);
    if (!res.ok) return res;
    return {
      ok: true,
      state: res.payload,
      latencyMs: res.latencyMs,
      raw: res.raw,
    };
  }

  async function rollDice(params = {}) {
    const args = {
      postToChat: params.postToChat !== false,
    };
    const allowedKeys = [
      'expression',
      'expressions',
      'mode',
      'label',
      'target',
      'threshold',
      'explodeOnTen',
      'extraSuccessOnTen',
      'blind',
      'visibility',
      'actor',
      'actorName',
      'speaker',
      'ruleset',
    ];
    for (const key of allowedKeys) {
      if (params[key] !== undefined && params[key] !== null && params[key] !== '') {
        args[key] = params[key];
      }
    }
    if (!args.expressions && Array.isArray(params.items) && params.items.length) {
      args.expressions = params.items;
    }
    if (!args.expression && !Array.isArray(args.expressions)) {
      return { ok: false, timedOut: false, error: '缺少掷骰表达式 expression' };
    }
    const res = await callTool('roll_dice', args);
    if (!res.ok) {
      return {
        ok: false,
        source: 'rpgmap',
        timedOut: Boolean(res.timedOut),
        error: res.error,
        latencyMs: res.latencyMs || 0,
      };
    }
    const payload = res.payload || {};
    const rec = pickPrimaryRollRecord(payload);
    const total = rec.total ?? rec.value ?? payload.total;
    const rolls = extractDiceRolls(rec);
    const successes = rec.evaluation?.successes ?? rec.successes ?? rec.totalSuccesses ?? rec.successCount ?? payload.successes;
    const summary = formatRpgmapRollSummary(payload, args.expression, args.label);
    return {
      ok: true,
      source: 'rpgmap',
      expression: rec.expression || rec.normalized || args.expression || '',
      mode: rec.evaluation?.mode || rec.mode || args.mode || 'auto',
      label: rec.label || payload.label || args.label || '',
      total,
      rolls,
      successes,
      summary,
      postedToChat: Boolean(payload.postedToChat ?? args.postToChat),
      revision: payload.revision ?? null,
      latencyMs: res.latencyMs,
      payload,
      raw: res.raw,
    };
  }

  return {
    ping,
    initialize,
    listTools,
    callTool,
    getMapState,
    rollDice,
  };
}
