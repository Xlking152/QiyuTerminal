import {createRpgFixture} from '../test/fixtures/rpg-fixture.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRpgmapMcpClient } from '../src/desktop/rpgmap-mcp-client.mjs';
import { createRpgAdapter } from '../src/desktop/ui/rpg-store.mjs';

const port = Number(process.env.RPGMAP_VERIFY_PORT || 8787);
const repo = process.env.RPGMAP_REPO;
const serverPath = process.env.RPGMAP_SERVER_PATH
  || (repo && path.join(repo, 'deployment', 'local-server', 'server.mjs'));
const bundledMapsDir = process.env.RPGMAP_BUNDLED_MAPS_DIR
  || (repo && path.join(repo, 'artifact', 'desktop-stage', 'resources', 'bundled-maps'));
if (!serverPath || !bundledMapsDir) {
  throw new Error('Set RPGMAP_REPO or both RPGMAP_SERVER_PATH and RPGMAP_BUNDLED_MAPS_DIR.');
}
const baseUrl = `http://127.0.0.1:${port}`;
const endpoint = `${baseUrl}/mcp`;
const managerSecret = 'verify-m1b-manager';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpgmap-m1b-verify-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function startServer(extraEnv = {}) {
  const proc = spawn(process.execPath, [serverPath], {
    cwd: path.dirname(serverPath),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      RPGMAP_DATA_DIR: tmpDir,
      DATA_DIR: tmpDir,
      RPGMAP_MANAGER_SECRET: managerSecret,
      RPGMAP_BUNDLED_MAPS_DIR: bundledMapsDir,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
  return { proc, getStderr: () => stderr };
}

function findChatEntriesInDir(dir) {
  const found = [];
  const walk = cur => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(json|jsonl|ndjson|wal)$/i.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (entry.name === 'world.json') {
          try {
            const w = JSON.parse(text);
            const chat = w?.state?.chat || [];
            for (const m of chat) {
              if (m?.event === 'roll' || m?.data?.kind === 'dice-roll') {
                found.push({ source: 'world.json', event: m.event, text: m.text, kind: m.data?.kind });
              }
            }
          } catch {
            // ignore
          }
        }
        for (const line of text.split(/\r?\n/)) {
          if (!line.includes('chat.append') && !line.includes('dice-roll')) continue;
          try {
            const parsed = JSON.parse(line);
            const ops = parsed?.operations || parsed?.entry?.operations || [];
            for (const op of ops) {
              if (op?.type === 'chat.append') {
                found.push({
                  source: entry.name,
                  sourceLabel: parsed.sourceLabel || parsed.entry?.sourceLabel || '',
                  event: op.payload?.event,
                  text: op.payload?.text,
                  kind: op.payload?.data?.kind,
                });
              }
            }
          } catch {
            // ignore
          }
        }
      }
    }
  };
  walk(dir);
  return found;
}

let state = createRpgFixture();
const client = createRpgmapMcpClient({ endpoint, timeoutMs: 3000 });
const adapter = createRpgAdapter(() => state, next => { state = next; return state; }, { client, timeoutMs: 3000 });

let s1 = startServer();
let s2 = null;
try {
  let conn = null;
  for (let i = 0; i < 40; i += 1) {
    conn = await adapter.testConnection();
    if (conn.ok) break;
    await sleep(250);
  }
  if (!conn?.ok) throw new Error(`RPGmap MCP 未就绪: ${conn?.error || s1.getStderr()}`);

  const mapsRes = await (await fetch(`${baseUrl}/api/packages/maps`)).json();
  const rulesRes = await (await fetch(`${baseUrl}/api/packages/rulesets`)).json();
  const firstMap = (mapsRes.maps || [])[0];
  const firstRule = (rulesRes.rulesets || []).find(r => r.id === 'infinite-horror') || (rulesRes.rulesets || [])[0];
  if (!firstMap || !firstRule) throw new Error('未找到内置地图或规则集');

  const createRes = await fetch(`${baseUrl}/api/manage/worlds`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RPGmap-Manager': managerSecret },
    body: JSON.stringify({
      name: 'M1B 实机验收世界',
      mapPackage: { id: firstMap.id, version: firstMap.version },
      ruleset: { id: firstRule.id, version: firstRule.version },
    }),
  });
  const created = await createRes.json();
  const worldId = created?.id || created?.world?.id;
  if (!worldId) throw new Error('创建世界失败: ' + JSON.stringify(created));

  const actRes = await fetch(`${baseUrl}/api/manage/worlds/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-RPGmap-Manager': managerSecret },
    body: JSON.stringify({ id: worldId, worldId }),
  });
  if (!actRes.ok) throw new Error('激活世界失败: ' + await actRes.text());

  s1.proc.kill();
  await sleep(400);

  s2 = startServer({ RPGMAP_WORLD_ID: worldId });
  conn = null;
  for (let i = 0; i < 40; i += 1) {
    conn = await adapter.testConnection();
    if (conn.ok && conn.worldInitialized) break;
    await sleep(250);
  }
  if (!conn?.ok || !conn.worldInitialized) {
    throw new Error(`RPGmap 世界重启后未初始化: ${JSON.stringify(conn)} ${s2.getStderr()}`);
  }

  console.log('PING:', JSON.stringify({
    ok: conn.ok,
    name: conn.name,
    version: conn.version,
    transport: conn.transport,
    readOnly: conn.readOnly,
    worldId: conn.worldId,
    worldInitialized: conn.worldInitialized,
    toolCount: conn.toolCount,
  }));

  const mapState = await adapter.getMapState();
  console.log('MAP_STATE:', JSON.stringify({
    ok: mapState.ok,
    scene: mapState.state?.activeScene?.name || mapState.state?.scene?.name || null,
    tokens: Array.isArray(mapState.state?.tokens) ? mapState.state.tokens.length : 0,
    doors: Array.isArray(mapState.state?.doors) ? mapState.state.doors.length : 0,
  }));

  const pf = await adapter.rollAsync('1d20+5', '测试角色一', {
    ruleset: 'pf1e',
    label: 'PF1e 攻击检定',
  });
  console.log('ROLL_PF1E:', JSON.stringify({
    ok: pf.ok,
    source: pf.source,
    fallback: pf.fallback,
    expression: pf.expression,
    mode: pf.mode,
    total: pf.total,
    rolls: pf.rolls,
    postedToChat: pf.postedToChat,
    revision: pf.revision,
    summary: pf.summary,
  }));

  const ih = await adapter.rollAsync('6d10', '测试角色一', {
    ruleset: 'infinite-horror',
    label: '无限恐怖 侦察检定',
    explodeOnTen: true,
    extraSuccessOnTen: true,
  });
  console.log('ROLL_IH:', JSON.stringify({
    ok: ih.ok,
    source: ih.source,
    fallback: ih.fallback,
    expression: ih.expression,
    mode: ih.mode,
    total: ih.total,
    successes: ih.successes,
    rolls: ih.rolls,
    postedToChat: ih.postedToChat,
    revision: ih.revision,
    summary: ih.summary,
  }));

  await sleep(300);
  const chatEntries = findChatEntriesInDir(tmpDir);
  console.log('RPGMAP_CHAT_COMMITS:', JSON.stringify(chatEntries, null, 2));
} finally {
  s1?.proc?.kill();
  s2?.proc?.kill();
  await sleep(300);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
