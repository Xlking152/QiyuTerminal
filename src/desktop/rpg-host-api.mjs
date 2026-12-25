import { randomUUID } from 'node:crypto';
import { createRpgStorage } from './rpg-storage.mjs';
import { createRpgmapMcpClient, normalizeMcpEndpoint } from './rpgmap-mcp-client.mjs';
import { discoverRpgmap, launchRpgmapAndConnect } from './rpgmap-discovery.mjs';
import { buildRpgLoungeContext } from './rpg-lounge-context.mjs';

export const RPG_HOST_API_VERSION = 1;

/**
 * 统一收敛跑团模块对终端宿主的 4 类能力边界（hostApiVersion: 1）：
 * 1. storage      — UserData\rpg\ 原子持久化、旧 localStorage 迁移、立绘文件化
 * 2. loungeContext — 休息大厅防超游上下文注入（跨团隔离 + GM 暗骰/备注剥离）
 * 3. bridge       — RPGmap 三层自动发现 + Streamable HTTP /mcp 权威掷骰
 * 4. memory       — 结团真实写入团专属隔离记忆房（不污染主日常记忆房）
 */
export function createRpgHostApi({
  dir = '',
  env = process.env,
  fetchImpl = globalThis.fetch,
  isPidAlive,
  spawnImpl,
} = {}) {
  const storage = createRpgStorage({ dir, env });

  // Discovery never authorizes an assistant. Keep connection credentials and the
  // selection in this Bridge process only, outside the persisted RPG state.
  let connection = null;
  let grant = null;
  let generation = 0;
  const toolName = tool => String(typeof tool === 'string' ? tool : tool?.name || '').trim();
  function clearMcpCapabilities() {
    connection = null;
    grant = null;
    return ++generation;
  }

  function remember(epoch, opts, init, list) {
    if (generation !== epoch) return; // A disconnect or newer handshake won.
    connection = {
      id: randomUUID(),
      endpoint: normalizeMcpEndpoint(opts.endpoint),
      secret: String(opts.secret || ''),
      instructions: init?.ok ? String(init.instructions || '') : '',
      serverInfo: init?.ok ? init.serverInfo : null,
      tools: list?.ok && Array.isArray(list.tools)
        ? list.tools.filter(t => /^[a-zA-Z0-9_.:-]{1,128}$/.test(toolName(t))) : [],
      updatedAt: new Date().toISOString(),
    };
  }

  function snapshotMcpCapabilities() {
    if (!connection) return { connected: false, endpoint: '', instructions: '', tools: [], allowedTools: [] };
    const { id, endpoint, instructions, tools, serverInfo, updatedAt } = connection;
    return { connected: true, connectionId: id, endpoint, instructions, tools: tools.slice(),
      serverInfo, updatedAt, allowedTools: grant ? [...grant.names] : [] };
  }

  async function syncMcpCapabilities(epoch, opts) {
    if (generation !== epoch) return;
    const client = createRpgmapMcpClient({ ...opts, fetchImpl });
    const init = await client.initialize();
    if (generation !== epoch) return;
    const list = init.ok ? await client.listTools() : null;
    // A GET-only server may support manual dice but cannot grant dynamic tools.
    remember(epoch, opts, init, list);
  }

  function matchesBinding(state, binding) {
    const s = state?.session;
    if (!connection || !binding || !s?.boundRoomId || !s.campaignId) return false;
    try {
      return s.boundRoomId === binding.roomId && s.campaignId === binding.campaignId
        && state.campaigns?.some(c => c.id === s.campaignId)
        && normalizeMcpEndpoint(s.mcpEndpoint) === connection.endpoint
        && String(s.mcpSecret || '') === connection.secret;
    } catch { return false; }
  }

  function setLoungeTools(opts) {
    if (!Array.isArray(opts.names)) return { ok: false, error: '请明确选择工具' };
    if (!opts.names.length) {
      grant = null;
      return { ok: true, allowedTools: [] };
    }
    const state = storage.loadState({ hydratePortraits: false }).state;
    if (!connection || connection.id !== opts.connectionId || !matchesBinding(state, opts)) {
      return { ok: false, error: '连接、团或频道已变化，请重新核对后开启' };
    }
    const url = new URL(connection.endpoint);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) {
      return { ok: false, error: '实验功能仅支持本机回环地址' };
    }
    const names = new Set(opts.names);
    const available = new Set(connection.tools.map(toolName));
    if ([...names].some(name => !available.has(name))) return { ok: false, error: '所选工具已不可用' };
    grant = { id: randomUUID(), roomId: opts.roomId, campaignId: opts.campaignId, names };
    return { ok: true, allowedTools: [...names] };
  }

  function getLoungeContext(roomId) {
    const { state } = storage.loadState({ hydratePortraits: false });
    const active = grant && roomId === grant.roomId && matchesBinding(state, grant);
    const ctx = buildRpgLoungeContext({
      roomId, rpgState: state,
      mcpCapabilities: active ? {
        connected: true, instructions: connection.instructions,
        tools: connection.tools.filter(t => grant.names.has(toolName(t))),
      } : null,
    });
    return active ? { ...ctx, mcpGrantId: grant.id } : ctx;
  }
  async function handleRpgmap(v = {}) {
    const op = String(v.operation || '');
    const opts = { ...(v.args && typeof v.args === 'object' ? v.args : {}), ...v };
    if (op === 'disconnect') {
      clearMcpCapabilities();
      return { ok: true, connected: false };
    }
    if (op === 'getCachedCapabilities') {
      return { ok: true, ...snapshotMcpCapabilities() };
    }
    if (op === 'setLoungeTools') return setLoungeTools(opts);
    if (op === 'discover' || op === 'launchAndConnect') {
      const epoch = clearMcpCapabilities();
      const connect = op === 'discover' ? discoverRpgmap : launchRpgmapAndConnect;
      const res = await connect({
        exePath: opts.exePath || '',
        discoveryDir: opts.discoveryDir,
        env,
        secret: opts.secret || '',
        timeoutMs: opts.timeoutMs,
        pollIntervalMs: opts.pollIntervalMs,
        fallbackEndpoint: opts.fallbackEndpoint,
        fetchImpl,
        ...(isPidAlive ? { isPidAlive } : {}),
        ...(spawnImpl ? { spawnImpl } : {}),
      });
      if (res?.ok && res.endpoint) await syncMcpCapabilities(epoch, {
        endpoint: res.endpoint, secret: opts.secret || '', timeoutMs: opts.timeoutMs,
      });
      return res;
    }
    const client = createRpgmapMcpClient({
      endpoint: v.endpoint,
      secret: v.secret,
      timeoutMs: v.timeoutMs,
      fetchImpl,
    });
    if (op === 'ping') {
      const epoch = clearMcpCapabilities();
      const res = await client.ping();
      if (res.ok) await syncMcpCapabilities(epoch, { endpoint: res.endpoint, secret: v.secret, timeoutMs: v.timeoutMs });
      return res;
    }
    if (op === 'initialize' || op === 'listTools') {
      const prev = connection;
      const epoch = clearMcpCapabilities();
      const init = op === 'initialize';
      const res = init ? await client.initialize(v.args || {}) : await client.listTools();
      if (res.ok) {
        const same = !init && prev?.endpoint === normalizeMcpEndpoint(v.endpoint) && prev.secret === String(v.secret || '');
        remember(epoch, v, init ? res : (same ? { ...prev, ok: true } : null), init ? null : res);
      }
      return res;
    }
    if (op === 'callTool') {
      const toolName = String(v.name ?? v.args?.name ?? '').trim();
      const toolArgs = v.arguments && typeof v.arguments === 'object'
        ? v.arguments
        : (v.args?.arguments && typeof v.args.arguments === 'object'
          ? v.args.arguments
          : (v.args?.args && typeof v.args.args === 'object'
            ? v.args.args
            : (v.args && typeof v.args === 'object' && !('name' in v.args) ? v.args : {})));
      return client.callTool(toolName, toolArgs);
    }
    if (op === 'getMapState') return client.getMapState(v.args || {});
    if (op === 'rollDice') return client.rollDice(v.args || v);
    throw new Error('不支持的 RPGmap MCP 操作：' + op);
  }

  async function handleRpg(v = {}) {
    const op = String(v.operation || '');
    if (op === 'hostInfo') {
      return {
        hostApiVersion: RPG_HOST_API_VERSION,
        rootDir: storage.rootDir,
        capabilities: ['storage', 'loungeContext', 'bridge', 'memory'],
      };
    }
    if (op === 'loadState') {
      return storage.loadState({ hydratePortraits: v.hydratePortraits !== false });
    }
    if (op === 'saveState') {
      const saved = storage.saveState(v.state, { markMigrated: Boolean(v.markMigrated) });
      if (grant && !matchesBinding(v.state, grant)) grant = null;
      return saved;
    }
    if (op === 'migrateLegacy') {
      return storage.migrateFromLocalStorage(v.legacyState);
    }
    if (op === 'savePortrait') {
      return storage.savePortrait({
        cardId: v.cardId,
        formId: v.formId || '',
        dataUrl: v.dataUrl,
      });
    }
    if (op === 'readPortrait') {
      return storage.readPortrait(v.path || v.avatarPath);
    }
    if (op === 'loungeContext') {
      return getLoungeContext(v.roomId);
    }
    if (op === 'writeCampaignMemory') {
      return storage.appendCampaignMemory(v);
    }
    if (op === 'listCampaignMemories') {
      return storage.listCampaignMemories(v.campaignId);
    }
    throw new Error('不支持的跑团宿主操作：' + op);
  }

  async function callRpgmapTool(name, args = {}, { roomId, grantId } = {}) {
    const active = grant;
    if (!active || grantId !== active.id || roomId !== active.roomId || !active.names.has(name)
      || !matchesBinding(storage.loadState({ hydratePortraits: false }).state, active)) {
      return { ok: false, denied: true, error: '当前频道未授权此工具或授权已失效' };
    }
    const client = createRpgmapMcpClient({
      endpoint: connection.endpoint, secret: connection.secret, fetchImpl,
    });
    const result = await client.callTool(name, args);
    if (grant !== active) return { ok: false, denied: true, error: '工具授权已更改，结果已丢弃' };
    return result;
  }
  return Object.freeze({
    hostApiVersion: RPG_HOST_API_VERSION,
    storage,
    getLoungeContext,
    callRpgmapTool,
    handleRpg,
    handleRpgmap,
  });
}
