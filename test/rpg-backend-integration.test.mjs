import {createRpgFixture} from '../test/fixtures/rpg-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRpgStorage } from '../src/desktop/rpg-storage.mjs';
import { discoverRpgmap, launchRpgmapAndConnect } from '../src/desktop/rpgmap-discovery.mjs';
import { buildRpgLoungeContext } from '../src/desktop/rpg-lounge-context.mjs';
import { createRpgHostApi, RPG_HOST_API_VERSION } from '../src/desktop/rpg-host-api.mjs';
import { createRpgHostClient } from '../src/desktop/ui/rpg-host-client.mjs';
import {
  STORAGE_KEY,

  hydrateRpgStateFromHost,
  persistRpgStateToHost,
  createRpgAdapter,
} from '../src/desktop/ui/rpg-store.mjs';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;
const loopbackMcp = port => ['http:', '', `127.0.0.1:${port}`, 'mcp'].join('/');
const UNREACHABLE_MCP = loopbackMcp(1);

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    _raw: map,
  };
}

function startMockMcpServer({ worldId = 'world-auto-1', readOnly = false } = {}) {
  const server = http.createServer((req, res) => {
    if (req.url === '/mcp' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        name: 'rpgmap-mcp',
        version: '3.5.0',
        transport: 'streamable-http',
        readOnly,
        worldId,
        worldInitialized: true,
        tools: [{ name: 'roll_dice' }, { name: 'get_map_state' }],
      }));
      return;
    }
    if (req.url === '/mcp' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const rpc = JSON.parse(body || '{}');
        const args = rpc?.params?.arguments || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id ?? 1,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                status: 'committed',
                postedToChat: Boolean(args.postToChat),
                expression: args.expression || '1d20',
                mode: args.mode || 'high-roll',
                total: 18,
                summary: `${args.expression || '1d20'} = [18] → 18（${args.label || '检定'}）`,
              }),
            }],
          },
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        endpoint: loopbackMcp(addr.port),
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

test('Module 1: UserData/rpg atomic persistence, legacy localStorage migration, and portrait file externalization', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiyu-rpg-storage-'));
  try {
    const hostApi = createRpgHostApi({ dir: tmpDir });
    assert.equal(hostApi.hostApiVersion, RPG_HOST_API_VERSION);
    const request = (action, operation, params = {}) => (
      action === 'rpg'
        ? hostApi.handleRpg({ operation, ...params })
        : hostApi.handleRpgmap({ operation, ...params })
    );
    const hostClient = createRpgHostClient(request);

    // 1. Seed legacy localStorage with an embedded DataURL portrait
    const localStorage = makeMemoryStorage();
    const legacy = createRpgFixture();
    legacy.cards[0].name = '旧版卡-测试员';
    legacy.cards[0].avatarDataUrl = TINY_PNG_DATA_URL;
    legacy.dicePresets = [{ id: 'preset-obsidian', name: '黑曜金', bodyColor: '#111827', numberColor: '#fbbf24' }];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(legacy));

    // 2. Hydrate from host -> auto-migrates legacy localStorage into UserData/rpg/
    const hydrated = await hydrateRpgStateFromHost(hostClient, { storage: localStorage });
    assert.equal(hydrated.ok, true);
    assert.equal(hydrated.migrated, true);
    assert.equal(hydrated.source, 'host-migrated');
    assert.equal(localStorage.getItem('qiyu.rpg.v2.migrated'), '1');

    const rpgRoot = path.join(tmpDir, 'UserData', 'rpg');
    assert.equal(fs.existsSync(path.join(rpgRoot, 'campaigns.json')), true);
    assert.equal(fs.existsSync(path.join(rpgRoot, 'dice-presets.json')), true);

    // 3. Verify card JSON on disk stores relative avatarPath and ZERO base64 DataURL
    const cardFile = path.join(rpgRoot, 'cards', `${legacy.cards[0].id}.json`);
    assert.equal(fs.existsSync(cardFile), true);
    const cardOnDisk = JSON.parse(fs.readFileSync(cardFile, 'utf8'));
    assert.equal(cardOnDisk.name, '旧版卡-测试员');
    assert.equal(cardOnDisk.avatarDataUrl, '');
    assert.match(cardOnDisk.avatarPath, /^portraits\/.+\.png$/);
    assert.equal(fs.existsSync(path.join(rpgRoot, cardOnDisk.avatarPath)), true);

    // 4. Verify localStorage cache stripped heavy Base64 portrait
    const cachedInLs = JSON.parse(localStorage.getItem(STORAGE_KEY));
    const cachedCard = cachedInLs.cards.find(c => c.id === legacy.cards[0].id);
    assert.equal(cachedCard.avatarDataUrl, '');
    assert.equal(cachedCard.avatarPath, cardOnDisk.avatarPath);

    // 5. Verify second hydration loads directly from host without re-migrating and hydrates portrait
    const second = await hydrateRpgStateFromHost(hostClient, { storage: localStorage });
    assert.equal(second.ok, true);
    assert.equal(second.migrated, false);
    assert.equal(second.source, 'host');
    const reloadedCard = second.state.cards.find(c => c.id === legacy.cards[0].id);
    assert.equal(reloadedCard.avatarDataUrl, TINY_PNG_DATA_URL);

    // 6. Verify portrait path traversal is strictly blocked
    const storage = createRpgStorage({ dir: tmpDir });
    assert.throws(() => storage.readPortrait('../campaigns.json'), /非法|越界/);

    // 7. Verify persistRpgStateToHost writes updated state atomically
    second.state.session.round = 9;
    const saved = await persistRpgStateToHost(hostClient, second.state, { storage: localStorage });
    assert.equal(saved.ok, true);
    const campaignsJson = JSON.parse(fs.readFileSync(path.join(rpgRoot, 'campaigns.json'), 'utf8'));
    assert.equal(campaignsJson.session.round, 9);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Module 2: Anti-metagaming Lounge context isolates campaigns and strips GM secrets & blind rolls', () => {
  const rpgState = {
    campaigns: [
      {
        id: 'camp-a',
        title: '测试战役一',
        ruleset: 'infinite-horror',
        chapters: [
          {
            id: 'ch-a1',
            entries: [
              { speaker: '旁白', text: '公开记录一。' },
              { speaker: 'GM', visibility: 'gm', text: '绝密：仅供主持人查看的标记 A' },
            ],
          },
        ],
      },
      {
        id: 'camp-b',
        title: '测试战役二',
        ruleset: 'coc7e',
        chapters: [
          {
            id: 'ch-b1',
            entries: [{ speaker: 'KP', text: 'B团机密线索：受限记录乙' }],
          },
        ],
      },
    ],
    cards: [
      {
        id: 'pc-a',
        campaignId: 'camp-a',
        name: '测试角色一',
        title: '测试定位',
        camp: 'pc',
        ruleset: 'infinite-horror',
        inSession: true,
        gmOnlyLock: false,
        secretNote: 'GM隐藏备注：主持人记录一',
        system: {
          activeFormId: 'f1',
          forms: [{ id: 'f1', healthBase: { current: 42, max: 50 }, resources: { qi: { label: '内力', current: 18, max: 20 } } }],
        },
      },
      {
        id: 'boss-hidden',
        campaignId: 'camp-a',
        name: '隐藏测试角色',
        camp: 'enemy',
        ruleset: 'infinite-horror',
        inSession: true,
        gmOnlyLock: true,
        secretNote: '主持人记录二',
      },
      {
        id: 'pc-b',
        campaignId: 'camp-b',
        name: '测试角色三',
        camp: 'pc',
        ruleset: 'coc7e',
        inSession: true,
        gmOnlyLock: false,
      },
    ],
    session: {
      boundRoomId: 'room-rpg-a',
      campaignId: 'camp-a',
      round: 4,
      recentReceipts: [
        { actor: '测试角色一', summary: '6d10 = [10, 9, 8] 爆发成功', blind: false },
        { actor: 'GM', summary: '1d100 = [12] 暗骰大成功', blind: true, visibility: 'gm' },
        { actor: '测试角色三', campaignId: 'camp-b', summary: '1d100 = [5] 侦查成功' },
      ],
    },
  };

  // 1. Unbound normal room -> zero injection
  const unbound = buildRpgLoungeContext({ roomId: 'room-normal-chat', rpgState });
  assert.equal(unbound.injected, false);
  assert.equal(unbound.systemContext, '');

  // 2. Bound room -> injects ONLY Campaign A public state, zero Campaign B, zero GM secrets/blind rolls
  const bound = buildRpgLoungeContext({ roomId: 'room-rpg-a', rpgState });
  assert.equal(bound.injected, true);
  assert.equal(bound.campaignId, 'camp-a');
  assert.match(bound.systemContext, /测试战役一/);
  assert.match(bound.systemContext, /测试角色一/);
  assert.match(bound.systemContext, /生命 42\/50/);
  assert.match(bound.systemContext, /公开记录一/);
  assert.match(bound.systemContext, /爆发成功/);

  // Strict anti-metagaming assertions
  assert.doesNotMatch(bound.systemContext, /仅供主持人查看的标记 A/);
  assert.doesNotMatch(bound.systemContext, /主持人记录一/);
  assert.doesNotMatch(bound.systemContext, /隐藏测试角色/);
  assert.doesNotMatch(bound.systemContext, /主持人记录二/);
  assert.doesNotMatch(bound.systemContext, /暗骰大成功/);
  assert.doesNotMatch(bound.systemContext, /测试战役二/);
  assert.doesNotMatch(bound.systemContext, /测试角色三/);
  assert.doesNotMatch(bound.systemContext, /受限记录乙/);
});

test('Module 3: 3-tier RPGmap auto-discovery (L1 live PID, dead PID skip -> L2 launch/poll, L3 fallback) and .r roll sync', async () => {
  const discDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiyu-rpgmap-disc-'));
  const mock = await startMockMcpServer({ worldId: 'world-l1-live' });
  try {
    // L1: live PID + valid runtime-endpoint.json
    fs.writeFileSync(path.join(discDir, 'runtime-endpoint.json'), JSON.stringify({
      pid: process.pid,
      mcpEndpoint: mock.endpoint,
    }));
    const l1 = await discoverRpgmap({
      discoveryDir: discDir,
      fallbackEndpoint: UNREACHABLE_MCP,
    });
    assert.equal(l1.ok, true);
    assert.equal(l1.tier, 'L1');
    assert.equal(l1.endpoint, mock.endpoint);
    assert.equal(l1.worldId, 'world-l1-live');
    assert.match(l1.message, /已自动发现运行中的 RPGmap/);

    // Dead PID must be ignored and fall through to L2 install-manifest.json
    const fakeExe = path.join(discDir, 'RPGmap.exe');
    fs.writeFileSync(fakeExe, 'stub');
    fs.writeFileSync(path.join(discDir, 'runtime-endpoint.json'), JSON.stringify({
      pid: 999999,
      mcpEndpoint: mock.endpoint,
    }));
    fs.writeFileSync(path.join(discDir, 'install-manifest.json'), JSON.stringify({
      exePath: fakeExe,
      version: '3.5.0',
    }));

    const l2 = await discoverRpgmap({
      discoveryDir: discDir,
      isPidAlive: () => false,
      fallbackEndpoint: UNREACHABLE_MCP,
    });
    assert.equal(l2.ok, false);
    assert.equal(l2.tier, 'L2');
    assert.equal(l2.canLaunch, true);
    assert.equal(l2.exePath, fakeExe);

    // L2 one-click launch & poll until runtime-endpoint.json becomes live
    let spawnedExe = '';
    const launched = await launchRpgmapAndConnect({
      discoveryDir: discDir,
      pollIntervalMs: 60,
      timeoutMs: 2500,
      fallbackEndpoint: UNREACHABLE_MCP,
      isPidAlive: pid => pid === process.pid,
      spawnImpl: exe => {
        spawnedExe = exe;
        setTimeout(() => {
          fs.writeFileSync(path.join(discDir, 'runtime-endpoint.json'), JSON.stringify({
            pid: process.pid,
            mcpEndpoint: mock.endpoint,
          }));
        }, 120);
      },
    });
    assert.equal(spawnedExe, fakeExe);
    assert.equal(launched.ok, true);
    assert.equal(launched.launched, true);
    assert.equal(launched.endpoint, mock.endpoint);

    // L3: no runtime or install files -> probes fallback endpoint
    fs.rmSync(path.join(discDir, 'runtime-endpoint.json'), { force: true });
    fs.rmSync(path.join(discDir, 'install-manifest.json'), { force: true });
    const l3Hit = await discoverRpgmap({
      discoveryDir: discDir,
      fallbackEndpoint: mock.endpoint,
    });
    assert.equal(l3Hit.ok, true);
    assert.equal(l3Hit.tier, 'L3');

    const l3Miss = await discoverRpgmap({
      discoveryDir: discDir,
      fallbackEndpoint: UNREACHABLE_MCP,
      timeoutMs: 300,
    });
    assert.equal(l3Miss.ok, false);
    assert.equal(l3Miss.tier, 'L3');
    assert.equal(l3Miss.status, 'manual-required');

    // Adapter discover + authoritative .r roll sync
    const hostApi = createRpgHostApi({ dir: discDir });
    let data = createRpgFixture();
    const adapter = createRpgAdapter(
      () => data,
      d => { data = d; return d; },
      { request: (_a, op, p) => hostApi.handleRpgmap({ operation: op, ...p }) },
    );
    const discRes = await adapter.discover({ discoveryDir: discDir, fallbackEndpoint: mock.endpoint });
    assert.equal(discRes.ok, true);
    const rollRes = await adapter.rollAsync('.r 1d20+5 察觉', '测试角色二', { ruleset: 'pf1e' });
    assert.equal(rollRes.ok, true);
    assert.equal(rollRes.source, 'rpgmap');
    assert.equal(rollRes.postedToChat, true);
  } finally {
    await mock.close();
    fs.rmSync(discDir, { recursive: true, force: true });
  }
});

test('Module 4: End-of-session writes to isolated campaign memory room without polluting main daily memory', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiyu-rpg-mem-'));
  try {
    const hostApi = createRpgHostApi({ dir: tmpDir });
    const request = (action, operation, params = {}) => (
      action === 'rpg'
        ? hostApi.handleRpg({ operation, ...params })
        : hostApi.handleRpgmap({ operation, ...params })
    );
    const hostClient = createRpgHostClient(request);

    const writeRes = await hostClient.memory.writeCampaignMemory({
      campaignId: 'camp-hive-01',
      campaignTitle: '测试战役一',
      ruleset: 'infinite-horror',
      chapterTitle: '第 2 章 · 测试章节',
      round: 6,
      summary: '第一项事件已记录。',
      sections: {
        keyEvents: '测试事件',
        characterChanges: '数值增加',
        loot: '测试物品 x2',
        npcRelations: '关系值变更',
      },
      participants: ['测试角色一', '测试角色二'],
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.roomId, 'rpg-campaign:camp-hive-01');
    assert.equal(writeRes.entry.scope, 'rpg-campaign-isolated');
    assert.equal(writeRes.entry.campaignId, 'camp-hive-01');
    assert.equal(writeRes.entry.ruleset, 'infinite-horror');
    assert.ok(writeRes.entry.timestamp);

    // Campaign A has 1 entry; Campaign B isolated room has 0 entries
    const listA = await hostClient.memory.listCampaignMemories('camp-hive-01');
    const listB = await hostClient.memory.listCampaignMemories('camp-other-02');
    assert.equal(listA.entries.length, 1);
    assert.equal(listA.entries[0].sections.loot, '测试物品 x2');
    assert.equal(listB.entries.length, 0);

    // Verify main daily memory directory (.local/profiles) was never created or polluted
    assert.equal(fs.existsSync(path.join(tmpDir, '.local', 'profiles')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
