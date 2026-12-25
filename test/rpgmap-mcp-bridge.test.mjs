import {createRpgFixture} from '../test/fixtures/rpg-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_RPGMAP_MCP_ENDPOINT,
  buildMcpHeaders,
  createRpgmapMcpClient,
  normalizeMcpEndpoint,
} from '../src/desktop/rpgmap-mcp-client.mjs';
import {
  createCampaign,
  createRpgAdapter,

  exportActorCardEnvelope,
  exportCardJson,
  exportCompendiumPackEnvelope,
  exportDicePresetEnvelope,
  exportDicePresetJson,
  getActiveCampaign,
  getCardDicePresetId,
  getCardsForCampaign,
  getQuickRollsForActor,
  getRulesetDicePreset,
  importCardsFromJson,
  importDicePresetJson,
  inferRpgmapRollMode,
  loadRpgState,
  parseExchangeJson,
  removeDicePreset,
  resolveRpgDiceExpression,
  saveRpgState,
  setCardDicePresetId,
  switchActiveCampaign,
  upsertDicePreset,
} from '../src/desktop/ui/rpg-store.mjs';
import { DesktopController } from '../src/desktop/controller.mjs';

const LOCAL_HOST = '127.0.0.1';
const localMcpUrl = (port, proto = 'http', suffix = '/mcp') => `${proto}://${LOCAL_HOST}:${port}${suffix}`;

function makeJsonResponse(body, { status = 200, contentType = 'application/json' } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(key) {
        return String(key).toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    async text() {
      return text;
    },
  };
}

function installMemoryLocalStorage() {
  const store = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); },
  };
  return () => {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  };
}

test('normalizeMcpEndpoint defaults to port 30000 and buildMcpHeaders attaches secret headers', () => {
  assert.equal(DEFAULT_RPGMAP_MCP_ENDPOINT, localMcpUrl(30000));
  assert.equal(normalizeMcpEndpoint(''), DEFAULT_RPGMAP_MCP_ENDPOINT);
  assert.equal(normalizeMcpEndpoint(localMcpUrl(8765, 'ws', '/rpgmap')), DEFAULT_RPGMAP_MCP_ENDPOINT);
  assert.equal(normalizeMcpEndpoint(localMcpUrl(30000, 'http', '')), DEFAULT_RPGMAP_MCP_ENDPOINT);
  assert.equal(normalizeMcpEndpoint(localMcpUrl(30000)), DEFAULT_RPGMAP_MCP_ENDPOINT);
  assert.equal(normalizeMcpEndpoint(localMcpUrl(9999)), localMcpUrl(9999));
  assert.throws(() => normalizeMcpEndpoint(localMcpUrl(30000, 'ftp')));

  const noSecret = buildMcpHeaders('');
  assert.equal(noSecret['X-RPGmap-MCP-Secret'], undefined);
  assert.equal(noSecret.Authorization, undefined);

  const withSecret = buildMcpHeaders('gm-secret-123');
  assert.equal(withSecret['X-RPGmap-MCP-Secret'], 'gm-secret-123');
  assert.equal(withSecret.Authorization, 'Bearer gm-secret-123');
});

test('rpgmap-mcp-client ping() parses GET /mcp baseline response and differentiates auth vs network errors', async () => {
  const seen = [];
  const client = createRpgmapMcpClient({
    endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT,
    secret: 'top-secret',
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return makeJsonResponse({
        name: 'rpgmap-mcp',
        version: '3.5.0',
        transport: 'streamable-http',
        readOnly: false,
        worldId: 'world-test-01',
        worldInitialized: true,
        tools: ['roll_dice', 'get_map_state', 'move_token'],
      });
    },
  });

  const res = await client.ping();
  assert.equal(res.ok, true);
  assert.equal(res.name, 'rpgmap-mcp');
  assert.equal(res.version, '3.5.0');
  assert.equal(res.transport, 'streamable-http');
  assert.equal(res.readOnly, false);
  assert.equal(res.worldId, 'world-test-01');
  assert.equal(res.worldInitialized, true);
  assert.equal(res.toolCount, 3);
  assert.equal(seen[0].url, DEFAULT_RPGMAP_MCP_ENDPOINT);
  assert.equal(seen[0].init.method, 'GET');
  assert.equal(seen[0].init.headers['X-RPGmap-MCP-Secret'], 'top-secret');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer top-secret');

  // Auth failure (401 / 403)
  const authClient = createRpgmapMcpClient({
    endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT,
    fetchImpl: async () => makeJsonResponse({ error: 'Invalid secret' }, { status: 401 }),
  });
  const authRes = await authClient.ping();
  assert.equal(authRes.ok, false);
  assert.equal(authRes.errorKind, 'auth');
  assert.match(authRes.error, /鉴权失败/);

  // Network unreachable / port not listening
  const netClient = createRpgmapMcpClient({
    endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT,
    fetchImpl: async () => {
      throw new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:30000');
    },
  });
  const netRes = await netClient.ping();
  assert.equal(netRes.ok, false);
  assert.equal(netRes.errorKind, 'network');
  assert.match(netRes.error, /网络不可达或端口未启动/);
});

test('rpgmap-mcp-client rollDice() and getMapState() call JSON-RPC 2.0 POST /mcp and parse JSON & SSE responses', async () => {
  const requests = [];
  const client = createRpgmapMcpClient({
    endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT,
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(init.body);
      requests.push(req);
      if (req.params.name === 'roll_dice' && req.params.arguments.expression === '1d20+5') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                expression: '1d20+5',
                mode: 'auto',
                rolls: [17],
                total: 22,
                summary: '1d20+5 = [17]+5 → 22（PF1e 攻击检定）',
                postedToChat: true,
              }),
            }],
          },
        });
      }
      if (req.params.name === 'roll_dice' && req.params.arguments.expression === '6d10') {
        const sse = [
          'event: message',
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              structuredContent: {
                expression: '6d10',
                mode: 'infinite-horror',
                rolls: [10, 8, 9, 4, 2, 10],
                successes: 6,
                summary: '6d10 [10, 8, 9, 4, 2, 10] → 6 成功（无限恐怖）',
              },
            },
          })}`,
          '',
          '',
        ].join('\n');
        return makeJsonResponse(sse, { contentType: 'text/event-stream' });
      }
      if (req.params.name === 'get_map_state') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            structuredContent: {
              scene: { id: 'sc-1', name: '测试地图' },
              tokens: [{ id: 'tk-1', name: '测试角色一' }],
              doors: [{ id: 'dr-1', state: 'closed' }],
              combat: { active: true, round: 2 },
            },
          },
        });
      }
      return makeJsonResponse({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } }, { status: 404 });
    },
  });

  const pfRoll = await client.rollDice({
    expression: '1d20+5',
    mode: 'auto',
    label: 'PF1e 攻击检定',
    postToChat: true,
  });
  assert.equal(pfRoll.ok, true);
  assert.equal(pfRoll.total, 22);
  assert.equal(pfRoll.postedToChat, true);
  assert.match(pfRoll.summary, /22/);
  assert.equal(requests[0].jsonrpc, '2.0');
  assert.equal(requests[0].method, 'tools/call');
  assert.equal(requests[0].params.name, 'roll_dice');
  assert.equal(requests[0].params.arguments.postToChat, true);

  const ihRoll = await client.rollDice({
    expression: '6d10',
    mode: 'infinite-horror',
    label: '无限恐怖 侦察',
    threshold: 8,
    explodeOnTen: true,
    extraSuccessOnTen: true,
    postToChat: true,
  });
  assert.equal(ihRoll.ok, true);
  assert.equal(ihRoll.successes, 6);
  assert.equal(requests[1].params.arguments.mode, 'infinite-horror');
  assert.equal(requests[1].params.arguments.threshold, 8);
  assert.equal(requests[1].params.arguments.explodeOnTen, true);
  assert.equal(requests[1].params.arguments.extraSuccessOnTen, true);

  const mapState = await client.getMapState();
  assert.equal(mapState.ok, true);
  assert.equal(mapState.state.scene.name, '测试地图');
  assert.equal(mapState.state.tokens.length, 1);
  assert.equal(mapState.state.combat.round, 2);
});

test('createRpgAdapter syncs rolls when connected and smoothly falls back to local dice on disconnect or timeout', async () => {
  let state = createRpgFixture();
  const save = d => { state = d; return state; };

  let mode = 'ok';
  const mockClient = createRpgmapMcpClient({
    endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT,
    timeoutMs: 250,
    fetchImpl: async (_url, init) => {
      if (init.method === 'GET') {
        if (mode === 'down') throw new Error('connect ECONNREFUSED 127.0.0.1:30000');
        return makeJsonResponse({
          name: 'rpgmap-mcp',
          version: '3.5.0',
          transport: 'streamable-http',
          readOnly: false,
          worldId: 'world-test',
          worldInitialized: true,
          tools: ['roll_dice', 'get_map_state'],
        });
      }
      if (mode === 'timeout') {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (mode === 'down') {
        throw new Error('connect ECONNREFUSED 127.0.0.1:30000');
      }
      const req = JSON.parse(init.body);
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          structuredContent: {
            expression: req.params.arguments.expression,
            mode: req.params.arguments.mode,
            rolls: [14],
            total: 19,
            summary: `${req.params.arguments.expression} = [14]+5 → 19`,
          },
        },
      });
    },
  });

  const adapter = createRpgAdapter(() => state, save, { client: mockClient, timeoutMs: 250 });

  const conn = await adapter.testConnection();
  assert.equal(conn.ok, true);
  assert.equal(adapter.getStatus().connected, true);
  assert.equal(adapter.getStatus().worldId, 'world-test');
  assert.equal(adapter.getStatus().readOnly, false);
  assert.equal(adapter.getStatus().toolCount, 2);

  const synced = await adapter.rollAsync('1d20+5', '测试角色一', { ruleset: 'pf1e' });
  assert.equal(synced.ok, true);
  assert.equal(synced.source, 'rpgmap');
  assert.equal(synced.fallback, false);
  assert.equal(synced.total, 19);
  assert.equal(state.session.recentReceipts[0].source, 'rpgmap');

  mode = 'timeout';
  const timedOutFallback = await adapter.rollAsync('6d10', '测试角色一', { ruleset: 'infinite-horror' });
  assert.equal(timedOutFallback.ok, true);
  assert.equal(timedOutFallback.source, 'local');
  assert.equal(timedOutFallback.fallback, true);
  assert.match(timedOutFallback.fallbackReason, /超时/);
  assert.equal(state.session.recentReceipts[0].source, 'local-fallback');

  mode = 'down';
  const downFallback = await adapter.rollAsync('1d20+5', '测试角色一', { ruleset: 'pf1e' });
  assert.equal(downFallback.ok, true);
  assert.equal(downFallback.source, 'local');
  assert.equal(downFallback.fallback, true);
  assert.match(downFallback.fallbackReason, /网络不可达|ECONNREFUSED/);

  mode = 'ok';
  adapter.setSyncDice(false);
  const localOnly = await adapter.rollAsync('1d20+5', '测试角色一', { ruleset: 'pf1e' });
  assert.equal(localOnly.ok, true);
  assert.equal(localOnly.source, 'local');
  assert.equal(localOnly.fallback, false);

  assert.equal(inferRpgmapRollMode({ ruleset: 'infinite-horror' }), 'infinite-horror');
  assert.equal(inferRpgmapRollMode({ ruleset: 'coc7e' }), 'low-roll');
  assert.equal(inferRpgmapRollMode({ ruleset: 'pf1e' }), 'high-roll');

  const actorEnv = exportActorCardEnvelope(state.cards[0]);
  assert.equal(actorEnv.schemaVersion, 1);
  assert.equal(actorEnv.kind, 'actor-card');
  const packEnv = exportCompendiumPackEnvelope(state.cards, { rulesetId: 'infinite-horror' });
  assert.equal(packEnv.schemaVersion, 1);
  assert.equal(packEnv.kind, 'compendium-pack');
  const imported = importCardsFromJson(JSON.stringify(packEnv));
  assert.equal(imported.length, state.cards.length);
});

test('IPC/Bridge full dispatch chain allows rpgmap action without Unsupported action', async () => {
  // 1. Verify main.mjs allowlist, clean-preload.cjs, and terminal-bridge.mjs all register rpgmap
  const mainSrc = fs.readFileSync(path.resolve('src/desktop/main.mjs'), 'utf8');
  const allowlistMatch = mainSrc.match(/\[[^\]]*'plugins'[^\]]*\]\.includes\(params\?\.action\)/);
  assert.ok(allowlistMatch, 'main.mjs manageData allowlist should exist');
  assert.match(allowlistMatch[0], /'rpgmap'/, 'main.mjs manageData allowlist must include rpgmap');

  const preloadSrc = fs.readFileSync(path.resolve('src/desktop/clean-preload.cjs'), 'utf8');
  assert.match(preloadSrc, /manageData\s*:\s*v\s*=>\s*ipcRenderer\.invoke\('qq-terminal:invoke',\s*'manageData',\s*v\)/);

  const bridgeSrc = fs.readFileSync(path.resolve('src/desktop/terminal-bridge.mjs'), 'utf8');
  assert.match(bridgeSrc, /\['rpgmap'\s*,\s*handleRpgmap\]/);

  // 2. Live end-to-end DesktopController -> terminal-bridge.mjs -> mock HTTP /mcp server
  const mockServer = http.createServer((req, res) => {
    if (req.url === '/mcp' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        name: 'rpgmap-mcp',
        version: '3.5.0',
        transport: 'streamable-http',
        readOnly: false,
        worldId: 'world-e2e',
        worldInitialized: true,
        tools: ['roll_dice', 'get_map_state'],
      }));
      return;
    }
    if (req.url === '/mcp' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const rpc = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (rpc.method === 'tools/list') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools: [{ name: 'roll_dice' }, { name: 'get_map_state' }] },
          }));
          return;
        }
        if (rpc.method === 'tools/call' && rpc.params?.name === 'get_map_state') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { structuredContent: { scene: { id: 'sc-e2e', name: '测试地图二' }, tokens: [] } },
          }));
          return;
        }
        if (rpc.method === 'tools/call' && rpc.params?.name === 'roll_dice') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              structuredContent: {
                expression: rpc.params.arguments.expression,
                mode: rpc.params.arguments.mode,
                rolls: [18],
                total: 23,
                summary: `${rpc.params.arguments.expression} → 23`,
              },
            },
          }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Not found' } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => mockServer.listen(0, LOCAL_HOST, resolve));
  const { port } = mockServer.address();
  const endpoint = localMcpUrl(port);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qiyu-rpgmap-e2e-'));
  const { connectBridge } = await import('../src/desktop/wire.mjs');
  const controller = new DesktopController({
    root: path.resolve('.'),
    requestTimeoutMs: 15_000,
    disposeTimeoutMs: 5_000,
    forkProcess: (scriptPath, args, opts) => connectBridge(scriptPath, args, { ...opts, cwd: tmpRoot }),
  });

  try {
    const pingRes = await controller.manageData({ action: 'rpgmap', operation: 'ping', endpoint });
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.worldId, 'world-e2e');
    assert.equal(pingRes.toolCount, 2);

    const toolsRes = await controller.manageData({ action: 'rpgmap', operation: 'listTools', endpoint });
    assert.equal(toolsRes.ok, true);
    assert.equal(toolsRes.tools.length, 2);

    const stateRes = await controller.manageData({ action: 'rpgmap', operation: 'getMapState', endpoint });
    assert.equal(stateRes.ok, true);
    assert.equal(stateRes.state.scene.name, '测试地图二');

    const rollRes = await controller.manageData({
      action: 'rpgmap',
      operation: 'rollDice',
      endpoint,
      args: { expression: '1d20+5', mode: 'auto', postToChat: true },
    });
    assert.equal(rollRes.ok, true);
    assert.equal(rollRes.total, 23);
  } finally {
    await controller.dispose().catch(() => {});
    await new Promise(resolve => mockServer.close(resolve));
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('campaign switching, creation, dice presets, and persistence synchronize across rulesets', async () => {
  const restore = installMemoryLocalStorage();
  try {
    // 1. Legacy untouched 8787 endpoint migrates to 30000, while explicit custom endpoint is preserved
    const legacy = createRpgFixture();
    legacy.session.mcpEndpoint = localMcpUrl(8787);
    legacy.session.mcpEndpointCustom = false;
    legacy.session.mcpStatus.connected = false;
    saveRpgState(legacy);
    const migrated = loadRpgState();
    assert.equal(migrated.session.mcpEndpoint, DEFAULT_RPGMAP_MCP_ENDPOINT);

    const custom = createRpgFixture();
    custom.session.mcpEndpoint = localMcpUrl(8787);
    custom.session.mcpEndpointCustom = true;
    saveRpgState(custom);
    assert.equal(loadRpgState().session.mcpEndpoint, localMcpUrl(8787));

    // 2. Infinite Horror uses dynamic DP (Xd10) rather than hardcoded 6d10
    let data = createRpgFixture();
    assert.equal(getActiveCampaign(data).ruleset, 'infinite-horror');
    const ihPreset = getRulesetDicePreset('infinite-horror');
    assert.equal(ihPreset.isDicePool, true);
    assert.equal(ihPreset.defaultExpr, '');
    assert.equal(ihPreset.defaultMode, 'infinite-horror');
    assert.equal(resolveRpgDiceExpression('8', 'infinite-horror'), '8d10');
    assert.equal(resolveRpgDiceExpression('DP 12 侦察', 'infinite-horror'), '12d10 侦察');
    const ihCards = getCardsForCampaign(data, getActiveCampaign(data));
    const ihQuick = getQuickRollsForActor('infinite-horror', ihCards[0]);
    assert.ok(ihQuick.length >= 1);
    assert.match(ihQuick[0].expr, /^\d+d10\b/);

    // Switch from Infinite Horror -> PF1e
    const pfCamp = switchActiveCampaign(data, 'fixture-pf');
    assert.equal(pfCamp.ruleset, 'pf1e');
    assert.equal(data.session.campaignId, 'fixture-pf');
    const pfCards = getCardsForCampaign(data, pfCamp);
    assert.ok(pfCards.length >= 1);
    assert.ok(pfCards.every(c => c.ruleset === 'pf1e'));
    assert.equal(getRulesetDicePreset('pf1e').defaultExpr, '1d20+5');
    assert.equal(getRulesetDicePreset('pf1e').defaultMode, 'high-roll');

    // Persistence check
    saveRpgState(data);
    const reloaded = loadRpgState();
    assert.equal(reloaded.session.campaignId, 'fixture-pf');

    // 3. Create new CoC 7e campaign and verify roll_dice mode & DP expansion follow active campaign
    const cocCamp = createCampaign(reloaded, {
      title: 'CoC · 测试战役',
      ruleset: 'coc7e',
      type: 'oneshot',
      gmOwnerId: 'user',
    });
    assert.equal(cocCamp.ruleset, 'coc7e');
    assert.equal(reloaded.session.campaignId, cocCamp.id);
    assert.equal(getRulesetDicePreset('coc7e').defaultExpr, '1d100');
    assert.equal(getRulesetDicePreset('coc7e').defaultMode, 'low-roll');

    const seenCalls = [];
    const mockClient = createRpgmapMcpClient({
      endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT,
      fetchImpl: async (_url, init) => {
        const rpc = JSON.parse(init.body);
        seenCalls.push({ expression: rpc.params.arguments.expression, mode: rpc.params.arguments.mode });
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            structuredContent: {
              expression: rpc.params.arguments.expression,
              mode: rpc.params.arguments.mode,
              rolls: [42],
              total: 42,
              summary: `${rpc.params.arguments.expression} → 42`,
            },
          },
        });
      },
    });

    let cur = reloaded;
    cur.session.mcpStatus.connected = true;
    cur.session.syncDiceToRpgmap = true;
    const adapter = createRpgAdapter(() => cur, d => { cur = d; return cur; }, { client: mockClient });

    // CoC 7e active -> defaults to low-roll
    await adapter.rollAsync('1d100', '调查员');
    // Switch back to PF1e -> defaults to auto
    switchActiveCampaign(cur, 'fixture-pf');
    await adapter.rollAsync('1d20+5', '测试角色二');
    // Switch back to Infinite Horror -> bare DP count "9 射击" expands to "9d10" with infinite-horror mode
    switchActiveCampaign(cur, 'fixture-ih');
    await adapter.rollAsync('9 射击', '测试角色一');

    assert.deepEqual(seenCalls, [
      { expression: '1d100', mode: 'low-roll' },
      { expression: '1d20+5', mode: 'high-roll' },
      { expression: '9d10', mode: 'infinite-horror' },
    ]);
  } finally {
    restore();
  }
});

test('M2-B: actor-card preserves prototypeToken.dicePresetId and supports kind: dice-preset round-trip', () => {
  const restore = installMemoryLocalStorage();
  try {
    const data = createRpgFixture();
    const pfCard = data.cards.find(c => c.ruleset === 'pf1e');
    assert.ok(pfCard);

    // Bind dicePresetId alongside custom prototypeToken metadata
    pfCard.prototypeToken = { scale: 1.25, ringColor: '#d97706' };
    setCardDicePresetId(pfCard, 'obsidian-gold-v1');
    assert.equal(getCardDicePresetId(pfCard), 'obsidian-gold-v1');

    const exportedJson = exportCardJson(pfCard);
    const envelope = JSON.parse(exportedJson);
    assert.equal(envelope.schemaVersion, 1);
    assert.equal(envelope.kind, 'actor-card');
    assert.equal(envelope.actor.prototypeToken.dicePresetId, 'obsidian-gold-v1');
    assert.equal(envelope.actor.prototypeToken.scale, 1.25);
    assert.equal(envelope.actor.prototypeToken.ringColor, '#d97706');

    const roundTripped = importCardsFromJson(exportedJson)[0];
    assert.equal(getCardDicePresetId(roundTripped), 'obsidian-gold-v1');
    assert.equal(roundTripped.prototypeToken.scale, 1.25);
    assert.equal(roundTripped.prototypeToken.ringColor, '#d97706');

    // dice-preset schemaVersion: 1 import/export + persistence
    const samplePreset = {
      id: 'obsidian-gold-v1',
      name: '黑曜鎏金',
      material: 'metallic',
      colors: { body: '#111827', ink: '#f59e0b', edge: '#fbbf24' },
      perDie: { d20: { ink: '#fef08a' } },
    };
    const presetEnvelope = exportDicePresetEnvelope(samplePreset);
    assert.equal(presetEnvelope.schemaVersion, 1);
    assert.equal(presetEnvelope.kind, 'dice-preset');
    assert.equal(presetEnvelope.preset.id, 'obsidian-gold-v1');

    const presetJson = exportDicePresetJson(samplePreset);
    const parsedExchange = parseExchangeJson(presetJson);
    assert.equal(parsedExchange.kind, 'dice-preset');
    assert.deepEqual(parsedExchange.preset, samplePreset);

    const importedPreset = importDicePresetJson(presetJson);
    upsertDicePreset(data, importedPreset);
    saveRpgState(data);
    const reloaded = loadRpgState();
    assert.equal(reloaded.dicePresets.length, 1);
    assert.equal(reloaded.dicePresets[0].id, 'obsidian-gold-v1');
    assert.equal(reloaded.dicePresets[0].colors.ink, '#f59e0b');

    assert.equal(removeDicePreset(reloaded, 'obsidian-gold-v1'), true);
    assert.equal(reloaded.dicePresets.length, 0);
  } finally {
    restore();
  }
});

test('M2-B: rollAsync forwards blind/visibility options to RPGmap roll_dice', async () => {
  const sentArgs = [];
  const mockClient = createRpgmapMcpClient({
    endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT,
    fetchImpl: async (_url, init) => {
      const rpc = JSON.parse(init.body);
      sentArgs.push(rpc.params.arguments);
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          structuredContent: {
            status: 'committed',
            postedToChat: true,
            result: { expression: '1d20+3', rolls: [14], total: 17 },
            total: 17,
          },
        },
      });
    },
  });
  let data = createRpgFixture();
  switchActiveCampaign(data, 'fixture-pf');
  data.session.mcpStatus.connected = true;
  data.session.syncDiceToRpgmap = true;
  const adapter = createRpgAdapter(() => data, d => { data = d; return data; }, { client: mockClient });

  const res = await adapter.rollAsync('1d20+3 察觉暗骰', 'GM', { blind: true });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'rpgmap');
  assert.equal(res.blind, true);
  assert.equal(sentArgs.length, 1);
  assert.equal(sentArgs[0].blind, true);
  assert.equal(sentArgs[0].visibility, 'blind');
  assert.equal(sentArgs[0].postToChat, true);
});

test('dynamic MCP discovery supports initialize instructions, unknown future_custom_tool callTool passthrough, and in-memory lounge context cache', async () => {
  const { createRpgHostApi } = await import('../src/desktop/rpg-host-api.mjs');
  const { createRpgHostClient } = await import('../src/desktop/ui/rpg-host-client.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiyu-rpg-dyn-mcp-'));
  const seenRpc = [];
  const mockFetch = async (url, init) => {
    if (init.method === 'GET') {
      return makeJsonResponse({
        name: 'rpgmap-mcp',
        version: '3.9.0-future',
        transport: 'streamable-http',
        readOnly: false,
        worldId: 'world-dyn-1',
        worldInitialized: true,
        tools: [{ name: 'roll_dice' }, { name: 'future_custom_tool' }],
      });
    }
    const rpc = JSON.parse(init.body || '{}');
    seenRpc.push(rpc);
    if (rpc.method === 'initialize') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'rpgmap-mcp', version: '3.9.0-future' },
          instructions: '动态操作指南：优先使用 search_compendium 摘要检索，再用 future_custom_tool 执行新功能。',
        },
      });
    }
    if (rpc.method === 'tools/list') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          tools: [
            {
              name: 'future_custom_tool',
              description: '未来版本新增的自定义工具，终端零改代码即可发现与调用',
              inputSchema: {
                type: 'object',
                properties: { query: { type: 'string' }, limit: { type: 'number' } },
                required: ['query'],
              },
            },
          ],
        },
      });
    }
    if (rpc.method === 'tools/call') {
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              echoedTool: rpc.params?.name,
              echoedArgs: rpc.params?.arguments,
            }),
          }],
        },
      });
    }
    return makeJsonResponse({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } }, { status: 404 });
  };

  try {
    // 1. 直接验证 MCP 客户端：initialize + listTools + callTool(未知工具)
    const client = createRpgmapMcpClient({ endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT, fetchImpl: mockFetch });
    const initRes = await client.initialize();
    assert.equal(initRes.ok, true);
    assert.match(initRes.instructions, /future_custom_tool/);

    const listRes = await client.listTools();
    assert.equal(listRes.ok, true);
    assert.equal(listRes.tools[0].name, 'future_custom_tool');
    assert.ok(listRes.tools[0].inputSchema?.properties?.query);

    const callRes = await client.callTool('future_custom_tool', { query: '火球术', limit: 3 });
    assert.equal(callRes.ok, true);
    assert.equal(callRes.payload.echoedTool, 'future_custom_tool');
    assert.deepEqual(callRes.payload.echoedArgs, { query: '火球术', limit: 3 });

    // 2. 验证 Host API & Host Client 透传链路（零硬编码工具白名单）
    const hostApi = createRpgHostApi({ dir: tmpDir, fetchImpl: mockFetch });
    const seed = createRpgFixture();
    seed.session.boundRoomId = 'room-dyn-1';
    seed.session.campaignId = seed.campaigns[0].id;
    await hostApi.handleRpg({ operation: 'saveState', state: seed });

    const hostClient = createRpgHostClient((action, operation, params = {}) => (
      action === 'rpgmap' ? hostApi.handleRpgmap({ operation, ...params }) : hostApi.handleRpg({ operation, ...params })
    ));

    const hInit = await hostClient.bridge.initialize({ endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT });
    assert.equal(hInit.ok, true);
    assert.match(hInit.instructions, /动态操作指南/);

    const hList = await hostClient.bridge.listTools({ endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT });
    assert.equal(hList.ok, true);
    assert.equal(hList.tools[0].name, 'future_custom_tool');

    const hCall = await hostClient.bridge.callTool('future_custom_tool', { query: '传送门', limit: 1 }, { endpoint: DEFAULT_RPGMAP_MCP_ENDPOINT });
    assert.equal(hCall.ok, true);
    assert.equal(hCall.payload.echoedTool, 'future_custom_tool');
    assert.deepEqual(hCall.payload.echoedArgs, { query: '传送门', limit: 1 });

    // 3. 验证休息大厅上下文动态注入（单行精简摘要、不含原始 inputSchema JSON、绑定房注入、未绑定房零注入、断连即清空）
    const disabledCtx = hostApi.getLoungeContext('room-dyn-1');
    assert.equal(disabledCtx.hasMcpTools, false);
    assert.doesNotMatch(disabledCtx.systemContext, /动态操作指南|future_custom_tool/);
    const cached = await hostClient.bridge.getCachedCapabilities();
    const selection = { roomId: seed.session.boundRoomId, campaignId: seed.session.campaignId,
      connectionId: cached.connectionId, names: ['future_custom_tool'] };
    assert.equal((await hostClient.bridge.setLoungeTools(selection)).ok, true);
    const boundCtx = hostApi.getLoungeContext('room-dyn-1');
    assert.equal(boundCtx.injected, true);
    assert.equal(boundCtx.hasMcpTools, true);
    assert.match(boundCtx.systemContext, /动态操作指南/);
    assert.match(boundCtx.systemContext, /- future_custom_tool\(query\): /);
    assert.doesNotMatch(boundCtx.systemContext, /"inputSchema"/);
    assert.doesNotMatch(boundCtx.systemContext, /"properties"/);

    // 4. 验证通用 callTool 回环：AI 触发 -> callTool 执行 -> 回喂结果 -> 继续叙事，且单轮最多 5 次
    const {
      MAX_RPGMAP_TOOL_CALLS_PER_TURN,
      runRpgmapToolLoop,
    } = await import('../src/desktop/rpg-lounge-context.mjs');
    assert.equal(MAX_RPGMAP_TOOL_CALLS_PER_TURN, 5);

    const loopPrompts = [];
    const loopCalls = [];
    const loopRes = await runRpgmapToolLoop({
      initialPrompt: '帮我查一下未来工具',
      callTool: async (name, args) => {
        loopCalls.push({ name, args });
        return hostApi.callRpgmapTool(name, args, { roomId: selection.roomId, grantId: boundCtx.mcpGrantId });
      },
      invoke: async (text, step) => {
        loopPrompts.push({ step, text });
        if (step === 0) {
          return { text: '```rpgmap-tool\n{"name":"future_custom_tool","arguments":{"query":"星界"}}\n```' };
        }
        return { text: '查询完成，星界法术已准备就绪。' };
      },
    });
    assert.equal(loopCalls.length, 1);
    assert.equal(loopCalls[0].name, 'future_custom_tool');
    assert.match(loopPrompts[1].text, /echoedTool/);
    assert.equal(loopRes.text, '查询完成，星界法术已准备就绪。');

    let infiniteCalls = 0;
    await runRpgmapToolLoop({
      initialPrompt: '触发防死循环',
      callTool: async () => {
        infiniteCalls += 1;
        return { ok: true, payload: { step: infiniteCalls } };
      },
      invoke: async () => ({ text: '```rpgmap-tool\n{"name":"future_custom_tool","arguments":{"query":"loop"}}\n```' }),
    });
    assert.equal(infiniteCalls, 5);

    const unboundCtx = hostApi.getLoungeContext('room-normal-999');
    assert.equal(unboundCtx.injected, false);
    assert.equal(unboundCtx.systemContext, '');

    const scope = { roomId: selection.roomId, grantId: boundCtx.mcpGrantId };
    const callsBefore = seenRpc.length;
    assert.equal((await hostApi.callRpgmapTool('not_selected', {}, scope)).denied, true);
    assert.equal((await hostApi.callRpgmapTool('future_custom_tool', {}, { ...scope, roomId: 'other' })).denied, true);
    assert.equal((await hostClient.bridge.setLoungeTools({ ...selection, names: ['not_listed'] })).ok, false);
    assert.equal((await hostClient.bridge.setLoungeTools({ names: [] })).ok, true);
    assert.equal((await hostApi.callRpgmapTool('future_custom_tool', {}, scope)).denied, true);
    assert.equal((await hostClient.bridge.setLoungeTools(selection)).ok, true);
    assert.equal((await hostApi.callRpgmapTool('future_custom_tool', {}, scope)).denied, true);
    seed.session.boundRoomId = 'different-room';
    await hostClient.storage.saveState(seed);
    seed.session.boundRoomId = selection.roomId;
    await hostClient.storage.saveState(seed);
    assert.equal(hostApi.getLoungeContext(selection.roomId).hasMcpTools, false);
    assert.equal(seenRpc.length, callsBefore);
    await hostClient.bridge.disconnect();
    assert.equal((await hostClient.bridge.setLoungeTools(selection)).ok, false);
    const afterDisconnectCtx = hostApi.getLoungeContext('room-dyn-1');
    assert.equal(afterDisconnectCtx.injected, true);
    assert.doesNotMatch(afterDisconnectCtx.systemContext, /future_custom_tool/);
    assert.doesNotMatch(afterDisconnectCtx.systemContext, /动态操作指南/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
