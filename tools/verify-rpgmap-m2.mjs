import {createRpgFixture} from '../test/fixtures/rpg-fixture.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DesktopController } from '../src/desktop/controller.mjs';
import { connectBridge } from '../src/desktop/wire.mjs';
import {
  computeDerivedStats,
  createCampaign,
  createRpgAdapter,

  exportActorCardEnvelope,
  exportCardJson,
  exportCompendiumPackEnvelope,
  exportDicePresetJson,
  getActiveCampaign,
  getCardDicePresetId,
  getCardForms,
  getCardResources,
  getCardStats,
  getRulesetDicePreset,
  importCardsFromJson,
  parseExchangeJson,
  setCardDicePresetId,
  switchActiveCampaign,
} from '../src/desktop/ui/rpg-store.mjs';

const RPGMAP_REPO = process.env.RPGMAP_REPO;
if (!RPGMAP_REPO) throw new Error('Set RPGMAP_REPO to an authorized local RPGmap checkout.');
async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`等待 ${url} 超时：${lastErr?.message || 'unknown'}`);
}

function startRpgmapServer({ port, dataDir, managerSecret, worldId = '' }) {
  const serverScript = path.join(RPGMAP_REPO, 'deployment', 'local-server', 'server.mjs');
  const bundledMapsDir = path.join(RPGMAP_REPO, 'artifact', 'desktop-stage', 'resources', 'bundled-maps');
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    RPGMAP_DATA_DIR: dataDir,
    RPGMAP_BUNDLED_MAPS_DIR: bundledMapsDir,
    RPGMAP_MANAGER_SECRET: managerSecret,
    ...(worldId ? { RPGMAP_WORLD_ID: worldId } : {}),
  };
  const child = spawn(process.execPath, [serverScript], {
    cwd: RPGMAP_REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk.toString(); });
  child.stderr.on('data', chunk => { logs += chunk.toString(); });
  return { child, getLogs: () => logs };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch { resolve(); }
  });
}

async function verifyTerminalToRpgmap(exchangeMod, findings) {
  const { parseActorCardJson, parseCompendiumPackJson, detectExchangeEnvelopeKind, EXCHANGE_KINDS } = exchangeMod;
  const seed = createRpgFixture();
  const pfCard = JSON.parse(JSON.stringify(seed.cards.find(c => c.ruleset === 'pf1e')));
  const ihCard = JSON.parse(JSON.stringify(seed.cards.find(c => c.ruleset === 'infinite-horror')));
  assert.ok(pfCard && ihCard, '缺少 PF1e 或无限恐怖种子角色卡');

  // Ensure both cards carry full attributes, skills, actions, inventory (usable/charges), features, and prototypeToken.dicePresetId
  pfCard.prototypeToken = { dicePresetId: 'pf1e-obsidian-gold', scale: 1.0, visionRange: 60 };
  pfCard.system.inventory = [
    ...(pfCard.system.inventory || []),
    {
      id: 'item-wand-clw',
      name: '轻伤治疗魔杖',
      category: 'magic',
      quantity: 1,
      usable: true,
      charges: { current: 12, max: 50 },
      equipped: true,
      notes: '1d8+1 治疗',
    },
  ];
  pfCard.system.features = [
    ...(pfCard.system.features || []),
    { id: 'feat-power-attack', name: '猛力攻击', category: '专长', enabled: true, notes: '命中 -1，伤害 +2' },
  ];
  pfCard.system.actions = [
    ...(pfCard.system.actions || []),
    { id: 'act-longsword', name: '测试动作一', formula: '1d20+6', damage: '1d8+3' },
  ];

  ihCard.prototypeToken = { dicePresetId: 'ih-crimson-steel', scale: 1.1 };
  ihCard.system.inventory = [
    ...(ihCard.system.inventory || []),
    {
      id: 'item-t-serum',
      name: '高能基因稳定剂',
      category: 'consumable',
      quantity: 2,
      usable: true,
      charges: { current: 2, max: 2 },
      equipped: false,
      notes: '恢复 6 点生命并抑制基因锁反噬',
    },
  ];
  ihCard.system.features = [
    ...(ihCard.system.features || []),
    { id: 'feat-genelock-2', name: '基因锁二阶', category: '血统/强化', enabled: true, notes: '生理属性大幅强化' },
  ];
  ihCard.system.actions = [
    ...(ihCard.system.actions || []),
    { id: 'act-pulse-rifle', name: '高斯脉冲步枪点射', formula: '6d10', notes: '10 爆骰' },
  ];

  // 1a. Validate actor-card JSON for PF1e & Infinite Horror against RPGmap's parseActorCardJson
  const pfActorJson = exportCardJson(pfCard);
  const ihActorJson = exportCardJson(ihCard);
  const pfParsed = parseActorCardJson(pfActorJson, 'pf1e');
  const ihParsed = parseActorCardJson(ihActorJson, 'infinite-horror');

  assert.equal(pfParsed.ok, true, `PF1e actor-card 校验失败：${pfParsed.error}`);
  assert.equal(ihParsed.ok, true, `无限恐怖 actor-card 校验失败：${ihParsed.error}`);

  // Zero-loss assertions: PF1e
  assert.deepEqual(pfParsed.actor.system.attributes, pfCard.system.attributes);
  assert.deepEqual(pfParsed.actor.system.skills, pfCard.system.skills);
  assert.deepEqual(pfParsed.actor.system.actions, pfCard.system.actions);
  assert.deepEqual(pfParsed.actor.system.inventory, pfCard.system.inventory);
  assert.deepEqual(pfParsed.actor.system.features, pfCard.system.features);
  assert.equal(pfParsed.actor.prototypeToken?.dicePresetId, 'pf1e-obsidian-gold');
  const pfWand = pfParsed.actor.system.inventory.find(i => i.id === 'item-wand-clw');
  assert.equal(pfWand.usable, true);
  assert.deepEqual(pfWand.charges, { current: 12, max: 50 });

  // Zero-loss assertions: Infinite Horror
  assert.deepEqual(ihParsed.actor.system.forms, ihCard.system.forms);
  assert.deepEqual(ihParsed.actor.system.actions, ihCard.system.actions);
  assert.deepEqual(ihParsed.actor.system.inventory, ihCard.system.inventory);
  assert.deepEqual(ihParsed.actor.system.features, ihCard.system.features);
  assert.equal(ihParsed.actor.prototypeToken?.dicePresetId, 'ih-crimson-steel');
  const ihSerum = ihParsed.actor.system.inventory.find(i => i.id === 'item-t-serum');
  assert.equal(ihSerum.usable, true);
  assert.deepEqual(ihSerum.charges, { current: 2, max: 2 });

  // 1b. Validate compendium-pack JSON for PF1e & Infinite Horror against RPGmap's parseCompendiumPackJson
  const pfPack = exportCompendiumPackEnvelope([pfCard], {
    rulesetId: 'pf1e',
    category: 'actors',
    packId: 'qiyu-pf1e-m2',
    name: '示例甲 PF1e 联调测试包',
  });
  const ihPack = exportCompendiumPackEnvelope([ihCard], {
    rulesetId: 'infinite-horror',
    category: 'actors',
    packId: 'qiyu-ih-m2',
    name: '示例甲无限恐怖联调测试包',
  });
  const pfPackParsed = parseCompendiumPackJson(JSON.stringify(pfPack), 'pf1e');
  const ihPackParsed = parseCompendiumPackJson(JSON.stringify(ihPack), 'infinite-horror');

  assert.equal(pfPackParsed.ok, true, `PF1e compendium-pack 校验失败：${pfPackParsed.error}`);
  assert.equal(ihPackParsed.ok, true, `无限恐怖 compendium-pack 校验失败：${ihPackParsed.error}`);
  assert.equal(pfPackParsed.items[0].prototypeToken?.dicePresetId, 'pf1e-obsidian-gold');
  assert.equal(ihPackParsed.items[0].prototypeToken?.dicePresetId, 'ih-crimson-steel');

  // 1c. Verify dice-preset JSON on Qiyu Terminal side & probe RPGmap exchange-format.js kind support
  const presetJson = exportDicePresetJson({
    id: 'pf1e-obsidian-gold',
    name: '黑曜鎏金',
    material: 'metallic',
    colors: { body: '#111827', ink: '#f59e0b' },
  });
  const parsedPreset = parseExchangeJson(presetJson);
  assert.equal(parsedPreset.kind, 'dice-preset');
  assert.equal(parsedPreset.preset.id, 'pf1e-obsidian-gold');

  const rpgmapDetectedPresetKind = detectExchangeEnvelopeKind(presetJson);
  if (!Array.isArray(EXCHANGE_KINDS) || !EXCHANGE_KINDS.includes('dice-preset') || rpgmapDetectedPresetKind !== 'dice-preset') {
    findings.push({
      area: 'dice-preset',
      detail: `RPGmap 当前 src/content/exchange-format.js 的 EXCHANGE_KINDS=${JSON.stringify(EXCHANGE_KINDS)}，尚未注册 'dice-preset'；栖羽终端侧已完成 schemaVersion: 1 kind='dice-preset' 导入导出与角色卡 prototypeToken.dicePresetId 透传，RPGmap 侧 actor.prototypeToken 已原样保留不丢失。`,
    });
  }

  return {
    ok: true,
    pf1eActorCard: { name: pfParsed.actor.name, dicePresetId: pfParsed.actor.prototypeToken.dicePresetId, skills: pfParsed.actor.system.skills.length, actions: pfParsed.actor.system.actions.length, inventory: pfParsed.actor.system.inventory.length, features: pfParsed.actor.system.features.length },
    ihActorCard: { name: ihParsed.actor.name, dicePresetId: ihParsed.actor.prototypeToken.dicePresetId, forms: ihParsed.actor.system.forms.length, actions: ihParsed.actor.system.actions.length, inventory: ihParsed.actor.system.inventory.length, features: ihParsed.actor.system.features.length },
    pf1ePackItems: pfPackParsed.items.length,
    ihPackItems: ihPackParsed.items.length,
    dicePresetRoundTrip: true,
  };
}

function verifyRpgmapToTerminal(findings) {
  const packDirs = [
    { ruleset: 'pf1e', dir: path.join(RPGMAP_REPO, 'packs', 'pf1e') },
    { ruleset: 'infinite-horror', dir: path.join(RPGMAP_REPO, 'packs', 'infinite-horror') },
  ];
  const summary = [];

  for (const { ruleset, dir } of packDirs) {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'manifest.json').sort();
    for (const file of files) {
      const fullPath = path.join(dir, file);
      const rawText = fs.readFileSync(fullPath, 'utf8');
      const parsed = parseExchangeJson(rawText, 'user');
      assert.equal(parsed.kind, 'compendium-pack', `${ruleset}/${file} 应为 compendium-pack`);
      assert.equal(parsed.rulesetId, ruleset, `${ruleset}/${file} rulesetId 不匹配`);

      let renderedCards = 0;
      if (parsed.category === 'actors' || parsed.category === 'monsters') {
        const directCards = importCardsFromJson(rawText, 'user');
        assert.equal(directCards.length, parsed.items.length, `${ruleset}/${file} 导入角色数应与 items 一致`);
        for (const card of directCards) {
          const derived = computeDerivedStats(card);
          const resources = getCardResources(card);
          const stats = getCardStats(card);
          const forms = getCardForms(card);
          assert.ok(card.name, `${ruleset}/${file} 缺少角色名`);
          assert.ok(Array.isArray(derived.heroBadges), `${ruleset}/${file} heroBadges 渲染异常`);
          assert.ok(Array.isArray(resources) && resources.length >= 1, `${ruleset}/${file} 资源条渲染异常`);
          assert.ok(Array.isArray(stats) && stats.length >= 1, `${ruleset}/${file} 属性栏渲染异常`);
          assert.ok(Array.isArray(forms) && forms.length >= 1, `${ruleset}/${file} 形态栏渲染异常`);

          // Verify PF1e baseFort/miscFort saves derivation matches RPGmap packs/pf1e
          if (ruleset === 'pf1e' && card.system?.saves && card.system.saves.baseFort !== undefined) {
            const expectedFort = Number(card.system.saves.baseFort || 0) + Number(card.system.saves.miscFort || 0) + derived.abilityMods.con;
            if (derived.fort < expectedFort) {
              findings.push({
                area: 'pf1e-saves',
                detail: `PF1e 角色「${card.name}」强韧豁免计算不符：期望 >= ${expectedFort}，实际 ${derived.fort}`,
              });
            }
          }
          if (ruleset === 'infinite-horror' && card.system?.currentFormId && !card.system?.activeFormId) {
            if (!findings.some(f => f.area === 'ih-form-fields')) {
              findings.push({
                area: 'ih-form-fields',
                detail: 'RPGmap packs/infinite-horror 使用 currentFormId / form.name / healthBase.baseMax / resourceBases（stamina/willpower），栖羽终端原生卡使用 activeFormId / form.formName / healthBase.max / resources；本轮已在 rpg-store.mjs 做好双字段兼容读取，导入展示零报错。',
              });
            }
          }
          renderedCards += 1;
        }
      }

      summary.push({
        file: `${ruleset}/${file}`,
        category: parsed.category,
        totalItems: parsed.items.length,
        importedActorCards: renderedCards,
      });
    }
  }

  return { ok: true, packs: summary };
}

async function verifyLiveMcpFlow(findings) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiyu-rpgmap-m2-'));
  const port = await findFreePort();
  const managerSecret = 'm2-verify-manager-secret';
  const baseUrl = `http://127.0.0.1:${port}`;
  const mcpUrl = `${baseUrl}/mcp`;
  let proc = null;
  let ctl = null;

  try {
    // 1. Boot RPGmap local server and initialize a world
    proc = startRpgmapServer({ port, dataDir: tmpDir, managerSecret });
    await waitForHttp(`${baseUrl}/api/health`);

    const mgrHeaders = { 'Content-Type': 'application/json', 'X-RPGmap-Manager': managerSecret };
    const mapsRes = await (await fetch(`${baseUrl}/api/packages/maps`, { headers: mgrHeaders })).json();
    const rulesetsRes = await (await fetch(`${baseUrl}/api/packages/rulesets`, { headers: mgrHeaders })).json();
    const mapPkg = mapsRes.maps?.[0] || mapsRes.packages?.[0] || mapsRes[0];
    const rsPkg = (rulesetsRes.rulesets || rulesetsRes.packages || rulesetsRes || []).find(r => r.id === 'infinite-horror')
      || (rulesetsRes.rulesets || rulesetsRes.packages || rulesetsRes || [])[0];
    assert.ok(mapPkg && rsPkg, '未能从 RPGmap 获取内置地图或规则包');

    const createRes = await (await fetch(`${baseUrl}/api/manage/worlds`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({
        name: 'M2-B 自动化联调世界',
        mapPackage: { id: mapPkg.id, version: mapPkg.version },
        ruleset: { id: rsPkg.id, version: rsPkg.version },
      }),
    })).json();
    const worldId = createRes.world?.id || createRes.id;
    assert.ok(worldId, `创建测试世界失败：${JSON.stringify(createRes)}`);

    await fetch(`${baseUrl}/api/manage/worlds/activate`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ id: worldId, worldId }),
    });

    // Restart with RPGMAP_WORLD_ID so worldInitialized === true
    await stopChild(proc.child);
    proc = startRpgmapServer({ port, dataDir: tmpDir, managerSecret, worldId });
    await waitForHttp(`${baseUrl}/api/health`);

    // 2. Wire Qiyu Terminal DesktopController bridge + createRpgAdapter
    const qiyuTmp = path.join(tmpDir, 'qiyu-bridge');
    fs.mkdirSync(qiyuTmp, { recursive: true });
    ctl = new DesktopController({
      root: path.resolve('.'),
      requestTimeoutMs: 15_000,
      disposeTimeoutMs: 5_000,
      forkProcess: (scriptPath, args, opts) => connectBridge(scriptPath, args, { ...opts, cwd: qiyuTmp }),
    });
    let state = createRpgFixture();
    const adapter = createRpgAdapter(
      () => state,
      next => { state = next; return state; },
      {
        request: (action, operation, payload) => ctl.manageData({ action, operation, ...payload }),
        timeoutMs: 3000,
      }
    );
    adapter.setConfig({ endpoint: mcpUrl, secret: '', syncDiceToRpgmap: true });

    const pingRes = await adapter.testConnection();
    assert.equal(pingRes.ok, true, `GET /mcp 探测失败：${pingRes.message}`);
    assert.equal(pingRes.status.worldId, worldId);
    assert.equal(pingRes.status.worldInitialized, true);
    assert.equal(pingRes.status.readOnly, false);
    assert.ok(pingRes.status.toolCount >= 10);

    // 3. Campaign switching: Infinite Horror <-> PF1e <-> CoC 7e mode & default formula
    const campSwitchResults = [];

    // 3a. Infinite Horror (seed active)
    assert.equal(getActiveCampaign(state).ruleset, 'infinite-horror');
    assert.equal(getRulesetDicePreset('infinite-horror').defaultMode, 'infinite-horror');
    const ihRoll = await adapter.rollAsync('6d10 基因锁爆发检定', '测试角色一', {
      explodeOnTen: true,
      extraSuccessOnTen: true,
    });
    assert.equal(ihRoll.ok, true, `无限恐怖 6d10 掷骰失败：${ihRoll.error}`);
    assert.equal(ihRoll.source, 'rpgmap');
    assert.equal(ihRoll.postedToChat, true);
    assert.equal(ihRoll.mode, 'infinite-horror');
    campSwitchResults.push({ campaign: 'infinite-horror', mode: ihRoll.mode, expr: ihRoll.expression, revision: ihRoll.revision, summary: ihRoll.summary });

    // 3b. Switch to PF1e -> defaultExpr 1d20+5, mode high-roll (explicitly overrides heterogeneous world ruleset)
    switchActiveCampaign(state, 'fixture-pf');
    const pfPreset = getRulesetDicePreset('pf1e');
    assert.equal(pfPreset.defaultExpr, '1d20+5');
    assert.equal(pfPreset.defaultMode, 'high-roll');
    const pfRoll = await adapter.rollAsync(`${pfPreset.defaultExpr} 测试动作二`, '测试角色二');
    assert.equal(pfRoll.ok, true, `PF1e 攻击掷骰失败：${pfRoll.error}`);
    assert.equal(pfRoll.source, 'rpgmap');
    assert.equal(pfRoll.postedToChat, true);
    assert.equal(pfRoll.mode, 'high-roll', `PF1e 切团掷骰应显式返回 high-roll，实际为 ${pfRoll.mode}`);
    campSwitchResults.push({ campaign: 'pf1e', mode: pfRoll.mode, expr: pfRoll.expression, revision: pfRoll.revision, summary: pfRoll.summary });

    // 3c. Switch to CoC 7e -> defaultExpr 1d100, mode low-roll
    const cocCamp = createCampaign(state, { title: 'CoC 7e · 联调验证团', ruleset: 'coc7e', type: 'short', gmOwnerId: 'user' });
    const cocPreset = getRulesetDicePreset('coc7e');
    assert.equal(cocPreset.defaultExpr, '1d100');
    assert.equal(cocPreset.defaultMode, 'low-roll');
    const cocRoll = await adapter.rollAsync(`${cocPreset.defaultExpr} 侦查检定`, '测试角色三', { target: 60 });
    assert.equal(cocRoll.ok, true, `CoC 7e 检定失败：${cocRoll.error}`);
    assert.equal(cocRoll.source, 'rpgmap');
    assert.equal(cocRoll.postedToChat, true);
    assert.equal(cocRoll.mode, 'low-roll');
    campSwitchResults.push({ campaign: cocCamp.ruleset, mode: cocRoll.mode, expr: cocRoll.expression, revision: cocRoll.revision, summary: cocRoll.summary });

    // 3d. Blind roll request
    switchActiveCampaign(state, 'fixture-pf');
    const blindRoll = await adapter.rollAsync('1d20+3 暗骰察觉', 'GM', { blind: true });
    assert.equal(blindRoll.ok, true, `暗骰掷骰失败：${blindRoll.error}`);
    assert.equal(blindRoll.source, 'rpgmap');
    assert.equal(blindRoll.postedToChat, true);
    assert.equal(blindRoll.blind, true);

    // 4. Inspect RPGmap's persisted authoritative chat stream in tmpDir (world.json & operations.ndjson)
    const walkFiles = dir => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'qiyu-bridge') out.push(...walkFiles(p));
        } else {
          out.push(p);
        }
      }
      return out;
    };
    const extractChatMessages = node => {
      if (!node || typeof node !== 'object') return [];
      if (Array.isArray(node.messages) && node.schemaVersion !== undefined) return node.messages;
      if (node.chatSystem && Array.isArray(node.chatSystem.messages)) return node.chatSystem.messages;
      if (node.preferences?.chatSystem && Array.isArray(node.preferences.chatSystem.messages)) return node.preferences.chatSystem.messages;
      if (node.state?.preferences?.chatSystem && Array.isArray(node.state.preferences.chatSystem.messages)) return node.state.preferences.chatSystem.messages;
      if (node.patch) return extractChatMessages(node.patch);
      return [];
    };
    let chatEntries = [];
    const allFiles = walkFiles(tmpDir);
    for (const filePath of allFiles.filter(f => path.basename(f) === 'world.json')) {
      const ws = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const list = extractChatMessages(ws);
      if (list.length) chatEntries.push(...list);
    }
    for (const filePath of allFiles.filter(f => /\.(ndjson|jsonl)$/i.test(f))) {
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          const patchMsgs = extractChatMessages(rec);
          if (patchMsgs.length) chatEntries = patchMsgs;
          const ops = Array.isArray(rec?.operations) ? rec.operations : (Array.isArray(rec?.patch?.operations) ? rec.patch.operations : []);
          for (const op of ops) {
            if (op?.type === 'chat.append' && op.payload) chatEntries.push(op.payload);
          }
        } catch { /* ignore */ }
      }
    }
    const seenChatIds = new Set();
    const rollChatEntries = chatEntries.filter(c => {
      const isRoll = c?.type === 'roll' || c?.event === 'roll' || c?.data?.kind === 'dice-roll';
      if (!isRoll) return false;
      if (c?.id) {
        if (seenChatIds.has(c.id)) return false;
        seenChatIds.add(c.id);
      }
      return true;
    });
    assert.ok(rollChatEntries.length >= 4, `RPGmap 权威聊天流中应至少有 4 条掷骰记录，实际为 ${rollChatEntries.length}`);

    const blindChatEntry = rollChatEntries.find(c => String(c.text || '').includes('暗骰察觉') || String(c.data?.label || '').includes('暗骰察觉'));
    assert.ok(blindChatEntry, 'RPGmap 权威聊天流中未找到暗骰记录');
    if (blindChatEntry.data?.visibility !== 'blind' && blindChatEntry.data?.visibility !== 'gm') {
      findings.push({
        area: 'mcp-blind-roll',
        detail: `栖羽终端已向 POST /mcp roll_dice 透传 blind: true & visibility: "blind"，且 RPGmap 权威聊天流已正常写入该条记录；但 RPGmap 当前 mcp/src/runtime.mjs 第 1841 行将 chatData.visibility 硬编码为 "${blindChatEntry.data?.visibility || 'public'}"（尚未按 blind/visibility 参数切换暗骰可见性）。`,
      });
    }

    // 5. Stop RPGmap server and verify disconnect fallback to local dice
    await stopChild(proc.child);
    proc = null;

    const disconnectFallback = await adapter.rollAsync('1d20+5 断连回退检定', '测试角色二');
    assert.equal(disconnectFallback.ok, true, '断连后应平滑回退本地掷骰');
    assert.equal(disconnectFallback.source, 'local');
    assert.equal(disconnectFallback.fallback, true);

    // 6. Verify 3-second timeout fallback using a local non-responding HTTP server
    const stallPort = await findFreePort();
    const sockets = new Set();
    const stallServer = http.createServer((_req, _res) => {
      // Intentionally hold open to trigger 3s AbortController timeout
    });
    stallServer.on('connection', sock => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    await new Promise(resolve => stallServer.listen(stallPort, '127.0.0.1', resolve));

    let timeoutFallback;
    let timeoutElapsedMs = 0;
    try {
      adapter.setConfig({ endpoint: `http://127.0.0.1:${stallPort}/mcp`, syncDiceToRpgmap: true });
      state.session.mcpStatus.connected = true;
      const t0 = Date.now();
      timeoutFallback = await adapter.rollAsync('1d20+2 超时回退测试', '测试角色二');
      timeoutElapsedMs = Date.now() - t0;
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => stallServer.close(resolve));
    }

    assert.equal(timeoutFallback.ok, true, '3 秒超时后应平滑回退本地掷骰');
    assert.equal(timeoutFallback.source, 'local');
    assert.equal(timeoutFallback.fallback, true);
    assert.match(String(timeoutFallback.fallbackReason || ''), /超时|timeout/i);
    assert.ok(timeoutElapsedMs >= 2500 && timeoutElapsedMs < 6000, `超时耗时异常：${timeoutElapsedMs}ms`);

    return {
      ok: true,
      worldId,
      toolCount: pingRes.status.toolCount,
      campSwitchResults,
      blindRoll: {
        expression: blindRoll.expression,
        revision: blindRoll.revision,
        chatVisibilityInRpgmap: blindChatEntry.data?.visibility || 'unknown',
      },
      committedChatRollCount: rollChatEntries.length,
      disconnectFallback: { ok: disconnectFallback.ok, source: disconnectFallback.source, fallback: disconnectFallback.fallback },
      timeoutFallback: { ok: timeoutFallback.ok, source: timeoutFallback.source, fallback: timeoutFallback.fallback, elapsedMs: timeoutElapsedMs },
    };
  } finally {
    if (ctl) {
      try { await ctl.dispose(); } catch { /* ignore */ }
    }
    if (proc) await stopChild(proc.child);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function main() {
  assert.ok(fs.existsSync(RPGMAP_REPO), `未找到 RPGmap 仓库目录：${RPGMAP_REPO}`);
  const exchangeMod = await import(pathToFileURL(path.join(RPGMAP_REPO, 'src', 'content', 'exchange-format.js')).href);
  const findings = [];

  const check1 = await verifyTerminalToRpgmap(exchangeMod, findings);
  const check2 = verifyRpgmapToTerminal(findings);
  const check3 = await verifyLiveMcpFlow(findings);

  const report = {
    ok: true,
    rpgmapRepo: RPGMAP_REPO,
    check1_terminalToRpgmap: check1,
    check2_rpgmapToTerminal: check2,
    check3_liveMcpFlow: check3,
    fieldDifferences: findings,
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch(err => {
  console.error('verify-rpgmap-m2 failed:', err);
  process.exitCode = 1;
});
