import {createRpgFixture} from '../test/fixtures/rpg-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  INVENTORY_CATEGORIES,
  RULESETS,
  STORAGE_KEY,
  addCardForm,
  addCustomResourcePool,
  adjustCardResource,
  computeDerivedStats,
  computeModifierTotal,
  createBlankCard,

  ensureGrowthTracks,
  exportActorCardEnvelope,
  exportCardJson,
  exportCompendiumPackEnvelope,
  extractSpeakerPrefix,
  formatLogMarkdown,
  getCardForms,
  getCardResources,
  getCardStats,
  getEffectivePrepDocs,
  getInfiniteHorrorOverview,
  getUserDisplayName,
  importCardJson,
  importCardsFromJson,
  loadRpgState,
  normalizeRulesetId,
  parseRpgText,
  removeCardForm,
  removeCustomResourcePool,
  resetRpgState,
  rollLocalDice,
  saveRpgState,
  switchCardForm,
  useInventoryItem,
} from '../src/desktop/ui/rpg-store.mjs';
import { importExcelActorCard } from '../src/desktop/ui/rpg-xlsx.mjs';
import { renderRpgRichBody } from '../src/desktop/ui/rpg-panel.mjs';

function buildMinimalZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, compBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralParts.length, 8);
  eocd.writeUInt16LE(centralParts.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const out = Buffer.concat([...localParts, ...centralParts, eocd]);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

test('RPGmap v3.4.0 RULESETS schema maps resources and N-gon stats across infinite-horror v3, pf1e, and coc7e', () => {
  assert.equal(normalizeRulesetId('coc7'), 'coc7e');
  assert.equal(normalizeRulesetId('pf1e'), 'pf1e');
  assert.equal(normalizeRulesetId('infinite-horror'), 'infinite-horror');
  assert.deepEqual(Object.keys(RULESETS).sort(), ['coc7e', 'infinite-horror', 'pf1e']);

  const seed = createRpgFixture();
  const ih = seed.cards.find(c => c.ruleset === 'infinite-horror');
  const pf = seed.cards.find(c => c.ruleset === 'pf1e');
  const coc = seed.cards.find(c => c.ruleset === 'coc7e');

  assert.equal(ih.name, '测试角色一');
  assert.equal(ih.system.systemVersion, 3);
  assert.equal(ih.system.forms.length, 2);
  assert.equal(getCardStats(ih).length, 9);
  assert.ok(getCardResources(ih).some(r => r.label === '生命'));
  assert.ok(getCardResources(ih).some(r => r.label === '精力'));
  assert.ok(getCardResources(ih).some(r => r.label === '意志'));

  assert.deepEqual(getCardStats(pf).map(s => s.label), ['力量', '敏捷', '体质', '智力', '感知', '魅力']);
  assert.ok(getCardResources(pf).some(r => r.label === 'HP'));

  assert.equal(getCardStats(coc).length, 8);
  assert.deepEqual(getCardResources(coc).map(r => r.label), ['HP', 'SAN', 'MP', '幸运']);

  // Live resource +/- adjustment
  const hpBefore = getCardResources(pf)[0].current;
  adjustCardResource(pf, 'hp', -5);
  assert.equal(getCardResources(pf)[0].current, hpBefore - 5);
  adjustCardResource(pf, 'hp', 5);
  assert.equal(getCardResources(pf)[0].current, hpBefore);
});

test('PF1e 18-type modifier stacking engine & live derived stats linkage work accurately', () => {
  const mods = [
    { id: '1', target: 'system.defense.ac', value: 2, bonusType: 'enhancement', mode: 'add', label: '增强+2' },
    { id: '2', target: 'system.defense.ac', value: 4, bonusType: 'enhancement', mode: 'add', label: '增强+4' },
    { id: '3', target: 'system.defense.ac', value: 1, bonusType: 'dodge', mode: 'add', label: '闪避+1' },
    { id: '4', target: 'system.defense.ac', value: 1, bonusType: 'dodge', mode: 'add', label: '闪避+1' },
    { id: '5', target: 'system.defense.ac', value: 2, bonusType: 'untyped', mode: 'add', label: '无类型+2' },
    { id: '6', target: 'system.defense.ac', value: -1, bonusType: 'penalty', mode: 'add', label: '减值-1' },
  ];
  // enhancement takes highest (4) + dodge stacks (1+1) + untyped (2) + penalty (-1) = 7
  assert.equal(computeModifierTotal(mods, 'system.defense.ac'), 7);

  const pfCard = createBlankCard({ name: '测试测试职业', ruleset: 'pf1e' });
  const baseDerived = computeDerivedStats(pfCard);
  pfCard.system.inventory.push({
    id: 'ring-1',
    name: '防御戒指 +2',
    category: 'magic',
    quantity: 1,
    weight: 0,
    valueGp: 8000,
    equipped: true,
    usable: false,
    description: '偏斜 AC +2',
    modifiers: [{ id: 'm-def', target: 'system.defense.deflectionBonus', value: 2, bonusType: 'deflection', mode: 'add', label: '防御戒指' }],
  });
  const equippedDerived = computeDerivedStats(pfCard);
  assert.equal(equippedDerived.ac, baseDerived.ac + 2);
});

test('4-category inventory honors usable flag and prioritizes charges over quantity', () => {
  assert.deepEqual(Object.keys(INVENTORY_CATEGORIES), ['gear', 'consumable', 'magic', 'valuable']);
  const card = createBlankCard({ name: '物品测试', ruleset: 'pf1e' });
  card.system.inventory = [
    { id: 'it-rope', name: '麻绳', category: 'gear', quantity: 1, weight: 5, valueGp: 1, equipped: false, usable: false, modifiers: [] },
    { id: 'it-wand', name: '治疗魔杖', category: 'magic', quantity: 1, weight: 0.5, valueGp: 750, equipped: false, usable: true, charges: { current: 2, max: 50 }, useEffect: '恢复 1d8+1 HP', modifiers: [] },
    { id: 'it-pot', name: '治疗药水', category: 'consumable', quantity: 2, weight: 0.1, valueGp: 50, equipped: false, usable: true, useEffect: '恢复 1d8+1 HP', modifiers: [] },
  ];

  const rRope = useInventoryItem(card, 'it-rope');
  assert.equal(rRope.ok, false);

  const rWand = useInventoryItem(card, 'it-wand');
  assert.equal(rWand.ok, true);
  assert.equal(card.system.inventory[1].charges.current, 1);
  assert.equal(card.system.inventory[1].quantity, 1);

  const rPot = useInventoryItem(card, 'it-pot');
  assert.equal(rPot.ok, true);
  assert.equal(card.system.inventory[2].quantity, 1);
});

test('RPGmap schemaVersion:1 actor-card & compendium-pack JSON round-trip cleanly', () => {
  const seed = createRpgFixture();
  const orig = seed.cards.find(c => c.ruleset === 'pf1e');
  const env = exportActorCardEnvelope(orig);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.kind, 'actor-card');
  assert.equal(env.rulesetId, 'pf1e');
  assert.equal(env.actor.type, 'pc');

  const restored = importCardJson(exportCardJson(orig));
  assert.equal(restored.name, orig.name);
  assert.equal(restored.ruleset, 'pf1e');
  assert.equal(restored.system.health.max, orig.system.health.max);
  assert.throws(() => importCardJson('{}'), /无效/);

  const pack = exportCompendiumPackEnvelope([seed.cards[0], orig], { rulesetId: 'pf1e', category: 'actors', name: '测试合集' });
  assert.equal(pack.schemaVersion, 1);
  assert.equal(pack.kind, 'compendium-pack');
  assert.equal(pack.items.length, 2);

  const batch = importCardsFromJson(JSON.stringify(pack));
  assert.equal(batch.length, 2);
});

test('rpg-xlsx zero-dependency parser reads DNN PF1e, Infinite Horror, and CoC 7e workbooks', async () => {
  const pfZip = buildMinimalZip({
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="人物" sheetId="1" r:id="rId1"/><sheet name="主状态" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="3"><c r="F3" t="inlineStr"><is><t>测试战士</t></is></c></row><row r="7"><c r="F7" t="inlineStr"><is><t>人类</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="5"><c r="F5" t="inlineStr"><is><t>测试职业</t></is></c><c r="J5"><v>5</v></c></row><row r="10"><c r="F10"><v>18</v></c></row><row r="23"><c r="F23"><v>48</v></c></row><row r="36"><c r="J36"><v>5</v></c></row></sheetData></worksheet>',
  });
  const pfRes = await importExcelActorCard(pfZip, '【DNN】PF人物卡 v2.0.xlsx');
  assert.equal(pfRes.envelope.schemaVersion, 1);
  assert.equal(pfRes.envelope.rulesetId, 'pf1e');
  assert.equal(pfRes.card.name, '测试战士');
  assert.equal(pfRes.card.system.attributes.str, 18);
  assert.equal(pfRes.card.system.health.max, 48);

  const cocZip = buildMinimalZip({
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="人物卡" sheetId="1" r:id="rId1"/><sheet name="简化卡&amp;骰娘导入" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="3"><c r="B3" t="inlineStr"><is><t>姓名</t></is></c><c r="C3" t="inlineStr"><is><t>守秘人测试员</t></is></c></row><row r="10"><c r="E10"><v>12</v></c><c r="G10"><v>12</v></c><c r="N10"><v>65</v></c><c r="P10"><v>65</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="3"><c r="C3"><v>55</v></c><c r="F3"><v>60</v></c><c r="I3"><v>65</v></c><c r="L3"><v>70</v></c></row><row r="9"><c r="I9"><v>50</v></c></row></sheetData></worksheet>',
  });
  const cocRes = await importExcelActorCard(cocZip, '空白卡_守秘人伴侣.xlsx');
  assert.equal(cocRes.envelope.rulesetId, 'coc7e');
  assert.equal(cocRes.card.name, '守秘人测试员');
  assert.equal(cocRes.card.system.attributes.str, 55);
  assert.equal(cocRes.card.system.sanity.current, 65);

  // Regression: self-closing empty <c .../> cells must NOT swallow subsequent N/P/R total+legendary columns
  const ihZip = buildMinimalZip({
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="角色概览" sheetId="1" r:id="rId1"/><sheet name="具体数值表" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="I1" t="inlineStr"><is><t>–角色名：测试角色一&#10;▓力量 24传奇4</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="C1" t="inlineStr"><is><t>测试角色一</t></is></c><c r="M1"><v>12</v></c></row><row r="5"><c r="M5"><v>45</v></c></row><row r="24"><c r="C24"><v>1</v></c><c r="H24" s="12"/><c r="J24" s="12"/><c r="N24"><f>SUM(C24:M24)</f><v>24</v></c><c r="P24"><v>4</v></c><c r="R24"><v>4</v></c></row><row r="31"><c r="N31" t="inlineStr"><is><t>血统</t></is></c><c r="O31" t="inlineStr"><is><t>测试成长项</t></is></c><c r="Q31" t="inlineStr"><is><t>C</t></is></c><c r="R31"><v>2</v></c></row><row r="51"><c r="N51" t="inlineStr"><is><t>能量</t></is></c><c r="O51" t="inlineStr"><is><t>专注值</t></is></c><c r="Q51" t="inlineStr"><is><t>C</t></is></c><c r="R51"><v>2</v></c></row></sheetData></worksheet>',
  });
  const ihRes = await importExcelActorCard(ihZip, '测试角色一（变身后）.xlsx');
  assert.equal(ihRes.envelope.rulesetId, 'infinite-horror');
  const strStat = getCardStats(ihRes.card).find(s => s.key === 'str');
  assert.equal(strStat.value, 24);
  assert.equal(strStat.legendary, 4);
  assert.equal(strStat.bonusSuccess, 4);
  assert.ok(getCardResources(ihRes.card).some(r => r.label === '专注值'));
  assert.ok(ensureGrowthTracks(ihRes.card).some(g => g.name === '测试成长项'));
  assert.match(getInfiniteHorrorOverview(ihRes.card), /力量 24传奇4/);
});

test('custom user display name defaults to 用户, multi-form stacking, custom energy pools, and growth tracks work across rulesets', () => {
  const seed = createRpgFixture();
  assert.equal(getUserDisplayName(seed), '用户');
  seed.settings.userDisplayName = '旅者';
  assert.equal(getUserDisplayName(seed), '旅者');

  const pf = createBlankCard({ name: '多形态战士', ruleset: 'pf1e' });
  assert.equal(getCardForms(pf).length, 1);
  const form2 = addCardForm(pf, { formName: '狂暴态' });
  assert.equal(getCardForms(pf).length, 2);
  pf.system.attributes.str = 20;
  switchCardForm(pf, 'form-base');
  assert.equal(pf.system.attributes.str, 14);
  switchCardForm(pf, form2.id);
  assert.equal(pf.system.attributes.str, 20);
  assert.equal(removeCardForm(pf, form2.id), true);
  assert.equal(getCardForms(pf).length, 1);

  const pool = addCustomResourcePool(pf, { name: '狂暴轮数', current: 8, max: 10, color: 'amber' });
  assert.ok(getCardResources(pf).some(r => r.label === '狂暴轮数' && r.current === 8));
  adjustCardResource(pf, `pool:${pool.id}`, -3);
  assert.equal(getCardResources(pf).find(r => r.label === '狂暴轮数').current, 5);
  assert.equal(removeCustomResourcePool(pf, pool.id), true);
  assert.ok(!getCardResources(pf).some(r => r.label === '狂暴轮数'));

  const tracks = ensureGrowthTracks(pf);
  assert.ok(tracks.length >= 2);
});

test('parseRpgText splits mixed inline action, dialogue, ooc, dice, and narration segments cleanly', () => {
  const mixed = '示例场景。 # 查看标记 “有提示吗？” （PL吐槽：测试备注） .r 5d10';
  const segs = parseRpgText(mixed);
  assert.deepEqual(segs.map(s => s.type), ['narration', 'action', 'dialogue', 'ooc', 'dice']);
  assert.equal(segs[0].text, '示例场景。');
  assert.equal(segs[1].text, '查看标记');
  assert.equal(segs[2].text, '有提示吗？');
  assert.equal(segs[3].text, 'PL吐槽：测试备注');
  assert.equal(segs[4].expr, '5d10');

  const adj = '# 撕扯与咆哮 .r 3d10';
  const adjSegs = parseRpgText(adj);
  assert.deepEqual(adjSegs.map(s => [s.type, s.type === 'dice' ? s.expr : s.text]), [
    ['action', '撕扯与咆哮'],
    ['dice', '3d10'],
  ]);

  const ascii = '"Hello!" (ooc check) .r 1d20+4 察觉';
  const asciiSegs = parseRpgText(ascii);
  assert.deepEqual(asciiSegs.map(s => s.type), ['dialogue', 'ooc', 'dice']);
  assert.equal(asciiSegs[0].text, 'Hello!');
  assert.equal(asciiSegs[1].text, 'ooc check');
  assert.equal(asciiSegs[2].expr, '1d20+4 察觉');
});

test('formatLogMarkdown filters OOC in pure story mode and preserves OOC in full mode', () => {
  const entries = [
    { speaker: 'KP / 旁白', camp: 'narration', text: '夜幕降临。' },
    { speaker: '测试角色一', camp: 'pc', text: '# 推门 “有人吗？” （PL吐槽：笑死） .r 1d100' },
    { speaker: '测试角色二', camp: 'pc', text: '（纯吐槽消息，纯剧情模式应整条省略）' },
  ];
  const pure = formatLogMarkdown(entries, { hideOoc: true, title: '测试章' });
  assert.match(pure, /^# 测试章/);
  assert.match(pure, /> 夜幕降临。/);
  assert.match(pure, /\*\*测试角色一\*\*：\*推门\* “有人吗？” `\.r 1d100`/);
  assert.doesNotMatch(pure, /PL吐槽/);
  assert.doesNotMatch(pure, /测试角色二/);

  const full = formatLogMarkdown(entries, { hideOoc: false });
  assert.match(full, /（PL吐槽：笑死）/);
  assert.match(full, /\*\*测试角色二\*\*：/);
});

test('rollLocalDice evaluates safe dice expressions deterministically and rejects invalid input', () => {
  const fixedRng = () => 0.5;
  const r1 = rollLocalDice('3d6+2 伤害', fixedRng);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.rolls, [4, 4, 4]);
  assert.equal(r1.modifier, 2);
  assert.equal(r1.total, 14);
  assert.equal(r1.reason, '伤害');
  assert.match(r1.summary, /3d6\+2 = \[4, 4, 4\]\+2 → 14（伤害）/);

  const r2 = rollLocalDice('.r d100', () => 0);
  assert.equal(r2.ok, true);
  assert.equal(r2.total, 1);

  assert.equal(rollLocalDice('999d6').ok, false);
  assert.equal(rollLocalDice('process.exit(1)').ok, false);
  assert.equal(rollLocalDice('').ok, false);
});

test('getEffectivePrepDocs respects two-layer universe linkage switch', () => {
  const data = createRpgFixture();
  const camp = data.campaigns.find(c => c.id === 'fixture-ih');
  assert.equal(camp.linkUniverse, true);

  const linked = getEffectivePrepDocs(data, camp.id);
  assert.ok(linked.campaignDocs.length >= 2);
  assert.ok(linked.universeDocs.length >= 2);
  assert.equal(linked.allDocs.length, linked.campaignDocs.length + linked.universeDocs.length);
  assert.ok(linked.universeDocs.every(d => d.inherited === true));

  camp.linkUniverse = false;
  const unlinked = getEffectivePrepDocs(data, camp.id);
  assert.equal(unlinked.universeDocs.length, 0);
  assert.equal(unlinked.allDocs.length, unlinked.campaignDocs.length);
});

test('extractSpeakerPrefix and localStorage persistence work cleanly', () => {
  assert.deepEqual(extractSpeakerPrefix('[测试角色一] # 推门 “有人吗？”'), {
    speakerName: '测试角色一',
    body: '# 推门 “有人吗？”',
  });
  assert.deepEqual(extractSpeakerPrefix('【测试实体】咆哮！'), {
    speakerName: '测试实体',
    body: '咆哮！',
  });

  const mem = new Map();
  const fakeStorage = {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  const loaded = loadRpgState(fakeStorage);
  assert.ok(mem.has(STORAGE_KEY));
  loaded.session.round = 9;
  saveRpgState(loaded, fakeStorage);
  assert.equal(loadRpgState(fakeStorage).session.round, 9);
  const afterReset = resetRpgState(fakeStorage);
  assert.equal(afterReset.session.round, 1);
  assert.deepEqual(afterReset.cards, []);
});

test('terminal.css has balanced braces and zero external URL/CDN references', () => {
  const css = fs.readFileSync(path.resolve('src/desktop/ui/terminal.css'), 'utf8');
  let depth = 0;
  for (const ch of css) {
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    assert.ok(depth >= 0, 'CSS closing brace exceeded opening brace');
  }
  assert.equal(depth, 0, 'CSS braces must be balanced');
  assert.doesNotMatch(css, /@import\b/i, 'CSS must not contain @import');
  assert.doesNotMatch(css, /https?:\/\//i, 'CSS must not reference external http(s) URLs');
});

test('renderRpgRichBody renders dialogue, action, ooc, and dice without chaining on undefined append()', () => {
  const makeEl = (tag, ...children) => {
    const classes = new Set();
    const node = {
      tag,
      className: '',
      children: [...children],
      classList: { add: c => classes.add(c), contains: c => classes.has(c) },
      append(...args) {
        node.children.push(...args);
        return undefined;
      },
    };
    return node;
  };
  const makeBox = (cls, ...children) => Object.assign(makeEl('div', ...children), { className: cls });

  const out = renderRpgRichBody('# 推门 “有提示吗？” （吐槽） .r 1d20', { pureStoryMode: false, el: makeEl, box: makeBox });
  assert.equal(out.children.length, 4);
  assert.equal(out.children[1].className, 'rpgSegDialogue');

  const pure = renderRpgRichBody('# 推门 “有提示吗？” （吐槽） .r 1d20', { pureStoryMode: true, el: makeEl, box: makeBox });
  assert.equal(pure.children.length, 3);
});

test('PF1e computeDerivedStats supports RPGmap baseFort/baseRef/baseWill + miscFort/miscRef/miscWill saves', () => {
  const card = importCardJson(JSON.stringify({
    schemaVersion: 1,
    kind: 'actor-card',
    rulesetId: 'pf1e',
    actor: {
      name: '人类战士（RPGmap 导入）',
      type: 'pc',
      system: {
        attributes: { str: 16, dex: 14, con: 14, int: 10, wis: 12, cha: 8 },
        saves: { baseFort: 2, baseRef: 1, baseWill: 0, miscFort: 1, miscRef: 2, miscWill: 3 },
        features: [
          {
            id: 'f-cloak',
            name: '抗力披风 +1',
            enabled: true,
            modifiers: [
              { target: 'system.saves.fort', value: 1, bonusType: 'resistance' },
              { target: 'system.saves.ref', value: 1, bonusType: 'resistance' },
              { target: 'system.saves.will', value: 1, bonusType: 'resistance' },
            ],
          },
        ],
      },
    },
  }));
  const d = computeDerivedStats(card);
  // Fort: baseFort(2) + miscFort(1) + conMod(+2) + resistance(+1) = 6
  assert.equal(d.fort, 6);
  // Ref: baseRef(1) + miscRef(2) + dexMod(+2) + resistance(+1) = 6
  assert.equal(d.ref, 6);
  // Will: baseWill(0) + miscWill(3) + wisMod(+1) + resistance(+1) = 5
  assert.equal(d.will, 5);
});
