import { createBlankCard, importActorEnvelope } from './rpg-store.mjs';

function u16(view, off) { return view.getUint16(off, true); }
function u32(view, off) { return view.getUint32(off, true); }

async function inflateRaw(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const chunks = [];
  const reader = ds.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export async function unzipXlsx(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (u32(view, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('无效的 .xlsx 文件（未找到 ZIP 结尾目录）');
  const cdCount = u16(view, eocd + 10);
  const cdOffset = u32(view, eocd + 16);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map();
  let ptr = cdOffset;

  for (let i = 0; i < cdCount; i++) {
    if (u32(view, ptr) !== 0x02014b50) break;
    const method = u16(view, ptr + 10);
    const compSize = u32(view, ptr + 20);
    const nameLen = u16(view, ptr + 28);
    const extraLen = u16(view, ptr + 30);
    const commentLen = u16(view, ptr + 32);
    const localOff = u32(view, ptr + 42);
    const fileName = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (!fileName.endsWith('.xml') && !fileName.endsWith('.rels')) continue;
    const lNameLen = u16(view, localOff + 26);
    const lExtraLen = u16(view, localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);
    let contentBytes;
    if (method === 0) contentBytes = rawSlice;
    else if (method === 8) contentBytes = await inflateRaw(rawSlice);
    else continue;
    entries.set(fileName, decoder.decode(contentBytes));
  }
  return entries;
}

function unescapeXml(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const out = [];
  for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    let text = '';
    for (const t of si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
      text += unescapeXml(t[1]);
    }
    out.push(text);
  }
  return out;
}

function parseSheetCells(xml, sharedStrings) {
  const cells = new Map();
  if (!xml) return cells;
  // Handle both self-closing <c .../> and <c ...>...</c> without swallowing subsequent cells
  for (const m of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const attrs = m[1];
    const inner = m[2];
    if (inner === undefined) continue;
    const refM = /\br="([A-Z]+\d+)"/.exec(attrs);
    if (!refM) continue;
    const ref = refM[1];
    const typeM = /\bt="([^"]+)"/.exec(attrs);
    const t = typeM ? typeM[1] : '';
    let val = '';
    if (t === 'inlineStr') {
      for (const tm of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) val += unescapeXml(tm[1]);
    } else {
      const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
      if (!vm) continue;
      if (t === 's') val = sharedStrings[Number(vm[1])] ?? '';
      else if (t === 'b') val = vm[1] === '1' ? 'TRUE' : 'FALSE';
      else val = unescapeXml(vm[1]);
    }
    const clean = String(val).trim();
    if (clean !== '') cells.set(ref, clean);
  }
  return cells;
}

export async function readXlsxWorkbook(arrayBuffer) {
  const files = await unzipXlsx(arrayBuffer);
  const wbXml = files.get('xl/workbook.xml');
  const relsXml = files.get('xl/_rels/workbook.xml.rels');
  if (!wbXml) throw new Error('无效的 Excel 工作簿：缺少 xl/workbook.xml');

  const relMap = new Map();
  if (relsXml) {
    for (const r of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const idM = /\bId="([^"]+)"/.exec(r[1]);
      const tgtM = /\bTarget="([^"]+)"/.exec(r[1]);
      if (idM && tgtM) relMap.set(idM[1], tgtM[1].replace(/^\/+/, ''));
    }
  }
  const sharedStrings = parseSharedStrings(files.get('xl/sharedStrings.xml'));
  const sheets = new Map();
  for (const sm of wbXml.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
    const nameM = /\bname="([^"]+)"/.exec(sm[1]);
    const ridM = /\br:id="([^"]+)"/.exec(sm[1]);
    if (!nameM || !ridM) continue;
    const sheetName = unescapeXml(nameM[1]);
    const target = relMap.get(ridM[1]);
    if (!target) continue;
    const fullPath = target.startsWith('xl/') ? target : 'xl/' + target.replace(/^\.\//, '');
    sheets.set(sheetName, parseSheetCells(files.get(fullPath), sharedStrings));
  }
  return sheets;
}

function num(sheet, ref, fallback = 0) {
  const v = sheet?.get(ref);
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(sheet, ref, fallback = '') {
  const v = sheet?.get(ref);
  return v !== undefined ? String(v).trim() : fallback;
}

function findRightValue(sheet, labelCol, row, maxCols = 6) {
  const cols = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const idx = cols.indexOf(labelCol);
  if (idx < 0) return '';
  for (let i = 1; i <= maxCols && idx + i < cols.length; i++) {
    const v = sheet?.get(`${cols[idx + i]}${row}`);
    if (v) return v;
  }
  return '';
}

function parsePf1eWorkbook(sheets, fileName) {
  const sChar = sheets.get('人物');
  const sMain = sheets.get('主状态');
  const sFeat = sheets.get('特性');
  const sItem = sheets.get('物品');
  const sSpell = sheets.get('法术');

  const name = str(sChar, 'F3') || findRightValue(sChar, 'C', 3, 5) || fileName.replace(/\.xlsx$/i, '');
  const base = createBlankCard({ name, ruleset: 'pf1e', camp: 'pc' });
  const sys = base.system;

  sys.identity = {
    race: str(sChar, 'F7') || findRightValue(sChar, 'C', 7, 4) || '人类',
    className: str(sMain, 'F5') || findRightValue(sMain, 'C', 5, 4) || '冒险者',
    level: Math.max(1, num(sMain, 'J5', 1)),
    cr: '',
    size: str(sMain, 'L32', '中'),
    alignment: str(sChar, 'F8', '绝对中立'),
    deity: str(sChar, 'F9', '无'),
    background: str(sChar, 'C22') || str(sChar, 'F21') || '',
    notes: str(sChar, 'C17') || str(sChar, 'F16') || '',
  };

  sys.attributes = {
    str: num(sMain, 'F10', 10),
    dex: num(sMain, 'F11', 10),
    con: num(sMain, 'F12', 10),
    int: num(sMain, 'F13', 10),
    wis: num(sMain, 'F14', 10),
    cha: num(sMain, 'F15', 10),
  };

  const maxHp = Math.max(1, num(sMain, 'F25', num(sMain, 'F23', 10)));
  sys.health = { max: maxHp };
  sys.runtime = { health: { current: num(sMain, 'F23', maxHp), temp: num(sMain, 'L24', 0), nonlethal: num(sMain, 'O24', 0), maxOverride: null } };

  sys.defense = {
    armorBonus: num(sMain, 'J30', 0),
    shieldBonus: num(sMain, 'L30', 0),
    naturalArmorBonus: num(sMain, 'N30', 0),
    deflectionBonus: num(sMain, 'P30', 0),
    dodgeBonus: 0,
    miscAcBonus: num(sMain, 'R30', 0),
    dr: str(sMain, 'M27', ''),
    sr: num(sMain, 'M28', 0),
    resistances: { fire: 0, cold: 0, electricity: 0, acid: 0, sonic: 0 },
  };

  sys.combat = {
    bab: num(sMain, 'J36', num(sMain, 'F36', 0)),
    miscInitiative: num(sMain, 'J34', 0) + num(sMain, 'M34', 0),
    speedFeet: num(sMain, 'F27', 30),
    reachFeet: 5,
    miscAttack: 0,
    miscCmb: num(sMain, 'J38', 0),
    miscCmd: num(sMain, 'J40', 0),
  };

  sys.saves = {
    fort: num(sMain, 'M17', num(sMain, 'I17', 0)),
    ref: num(sMain, 'M18', num(sMain, 'I18', 0)),
    will: num(sMain, 'M19', num(sMain, 'I19', 0)),
  };

  sys.classes = [{
    id: 'cls-pf-1',
    name: sys.identity.className,
    level: sys.identity.level,
    hitDie: str(sMain, 'P6', 'd10'),
    babBonus: 0,
    fortBonus: 0,
    refBonus: 0,
    willBonus: 0,
    notes: str(sMain, 'F6', ''),
    modifiers: [],
  }];

  // Features from 特性
  const features = [];
  if (sFeat) {
    for (let r = 9; r <= 19; r++) {
      const nm = str(sFeat, `C${r}`);
      if (nm) features.push({ id: `feat-bg-${r}`, category: 'background', name: nm, description: str(sFeat, `I${r}`), enabled: true, modifiers: [] });
    }
    for (let r = 22; r <= 42; r++) {
      const nm = str(sFeat, `D${r}`);
      if (nm) features.push({ id: `feat-cls-${r}`, category: 'classFeature', name: nm, description: str(sFeat, `J${r}`), enabled: true, modifiers: [] });
    }
  }
  sys.features = features;

  // Inventory from 物品
  const inventory = [];
  if (sItem) {
    for (let r = 27; r <= 60; r++) {
      const nm1 = str(sItem, `C${r}`);
      if (nm1) {
        inventory.push({
          id: `it-l-${r}`,
          name: nm1,
          category: 'gear',
          quantity: Math.max(1, num(sItem, `J${r}`, 1)),
          weight: num(sItem, `H${r}`, 0),
          valueGp: 0,
          equipped: false,
          usable: false,
          charges: null,
          useEffect: '',
          description: '',
          modifiers: [],
        });
      }
      const nm2 = str(sItem, `N${r}`);
      if (nm2) {
        inventory.push({
          id: `it-r-${r}`,
          name: nm2,
          category: 'gear',
          quantity: Math.max(1, num(sItem, `U${r}`, 1)),
          weight: num(sItem, `S${r}`, 0),
          valueGp: 0,
          equipped: false,
          usable: false,
          charges: null,
          useEffect: '',
          description: '',
          modifiers: [],
        });
      }
    }
  }
  sys.inventory = inventory;

  // Spell slots from 法术
  if (sSpell) {
    const slotCols = [['0', 'F'], ['1', 'H'], ['2', 'J'], ['3', 'L'], ['4', 'N'], ['5', 'P'], ['6', 'R']];
    const slots = {};
    for (const [lv, col] of slotCols) {
      const mx = num(sSpell, `${col}5`, 0);
      slots[lv] = { current: mx, max: mx };
    }
    sys.spellcasting.spellSlots = slots;
  }

  // Growth tracks from 主状态 XP / level
  const xpVal = str(sMain, 'P5') || findRightValue(sMain, 'M', 5, 4) || '0';
  sys.growthTracks = [
    { id: 'gt-pf-xp', category: '经验', name: '当前经验值 (XP)', value: String(xpVal), note: `当前等级 Lv.${sys.identity.level}` },
    { id: 'gt-pf-hp', category: '成长', name: '英雄点 (Hero Points)', value: '1', note: '可自定义增减' },
  ];

  return {
    schemaVersion: 1,
    kind: 'actor-card',
    rulesetId: 'pf1e',
    exportedAt: new Date().toISOString(),
    actor: { name, type: 'pc', img: null, system: sys, effects: [] },
  };
}

function parseInfiniteHorrorWorkbook(sheets, fileName) {
  const sNum = sheets.get('具体数值表');
  const sOv = sheets.get('角色概览');
  const sFeat = sheets.get('特性与技能');
  const name = str(sNum, 'C1') || fileName.replace(/\.xlsx$/i, '');
  const base = createBlankCard({ name, ruleset: 'infinite-horror', camp: 'pc' });
  const form = base.system.forms[0];

  const isTransformed = /变身/.test(fileName);
  form.id = isTransformed ? 'form-transformed' : 'form-normal';
  form.formName = isTransformed ? '变身后' : '常态';
  base.system.activeFormId = form.id;

  const glProf = num(sNum, 'M10', 0);
  const glStage = num(sNum, 'N10', 0);
  const overviewText = str(sOv, 'I1', '');
  form.identity = {
    name,
    gender: str(sNum, 'C3', '未知'),
    age: str(sNum, 'C5', ''),
    height: str(sNum, 'C7', ''),
    weight: str(sNum, 'C9', ''),
    race: str(sNum, 'C11', '人类'),
    nationality: str(sNum, 'C13', ''),
    language: str(sNum, 'C15', ''),
    virtueVice: str(sNum, 'C17', ''),
    geneLock: glStage > 0 ? `${glStage}阶（熟练度 ${glProf}）` : '未开启',
    geneLockStage: glStage,
    geneLockProficiency: glProf,
    branchPoints: str(sNum, 'M13', ''),
    totalXp: parseInt(str(sNum, 'M15', '0'), 10) || 0,
    powerRating: num(sNum, 'M17', 0),
    appearance: str(sNum, 'O2', ''),
    personality: str(sNum, 'O10', ''),
    background: str(sNum, 'S2', ''),
    overviewText,
  };

  // 9-attribute 3x3: C=基础, N=合计, P=传奇, Q=其他加值, R=附加成功合计
  const attrRows = [
    ['int', '智力', '心智', 21],
    ['per', '感知', '心智', 22],
    ['res', '决心', '心智', 23],
    ['str', '力量', '生理', 24],
    ['agi', '敏捷', '生理', 25],
    ['end', '耐力', '生理', 26],
    ['pre', '风度', '社交', 27],
    ['man', '操控', '社交', 28],
    ['com', '沉着', '社交', 29],
  ];
  form.attributes = attrRows.map(([key, label, group, r]) => {
    const baseVal = num(sNum, `C${r}`, 1);
    const totalVal = num(sNum, `N${r}`, baseVal);
    const legVal = num(sNum, `P${r}`, 0);
    const otherBonus = num(sNum, `Q${r}`, 0);
    const bonusSuccess = num(sNum, `R${r}`, legVal + otherBonus);
    return {
      key,
      name: label,
      group,
      base: baseVal,
      total: totalVal,
      legendary: legVal,
      bonusSuccess,
    };
  });

  const maxHp = Math.max(1, num(sNum, 'M5', num(sNum, 'V23', 15)));
  const maxStam = Math.max(1, num(sNum, 'M3', num(sNum, 'V28', 10)));
  const maxWill = Math.max(1, num(sNum, 'M1', num(sNum, 'V25', 8)));
  form.healthBase = { current: maxHp, max: maxHp, bashing: 0, lethal: 0, aggravated: 0 };

  // Auto-detect energy pools from 具体数值表 N31:R56 (类型='能量') and 特性与技能 G 列
  const pools = [];
  const growthTracks = [];
  if (form.identity.branchPoints) {
    growthTracks.push({ id: 'gt-ih-bp', category: '资源', name: '支线与奖励点数', value: form.identity.branchPoints, note: '无限恐怖主神空间结算资源' });
  }
  if (form.identity.totalXp) {
    growthTracks.push({ id: 'gt-ih-xp', category: '经验', name: '总 XP', value: `${form.identity.totalXp} XP`, note: '' });
  }
  if (glStage > 0 || glProf > 0) {
    growthTracks.push({ id: 'gt-ih-gl', category: '基因锁', name: '基因锁阶位 / 熟练度', value: `${glStage}阶 · 熟练度 ${glProf}`, note: '' });
  }
  if (form.identity.powerRating) {
    growthTracks.push({ id: 'gt-ih-pwr', category: '评级', name: '总战斗力', value: String(form.identity.powerRating), note: '' });
  }

  for (let r = 31; r <= 56; r++) {
    const kind = str(sNum, `N${r}`);
    const nm = str(sNum, `O${r}`);
    const rankGrade = str(sNum, `Q${r}`);
    const rankLv = num(sNum, `R${r}`, 0);
    if (!kind || !nm) continue;
    if (kind === '能量') {
      const resAttr = form.attributes.find(a => a.key === 'res')?.total || 6;
      const preAttr = form.attributes.find(a => a.key === 'pre')?.total || 6;
      const defaultMax = Math.max(10, Math.round((resAttr + preAttr) * 1.5));
      pools.push({ id: `pool-${r}`, name: nm, current: defaultMax, max: defaultMax, color: 'amber', note: `${rankGrade || ''}级 · 级数${rankLv}`.trim() });
    }
    growthTracks.push({
      id: `gt-ih-cap-${r}`,
      category: kind,
      name: nm,
      value: rankGrade ? `${rankGrade}级 · Lv.${rankLv}` : `Lv.${rankLv}`,
      note: '',
    });
  }

  form.resources = {
    stamina: { current: maxStam, max: maxStam },
    will: { current: maxWill, max: maxWill },
    pools,
  };
  form.combat = {
    initiative: num(sNum, 'V21', 10),
    initiativeBonus: num(sNum, 'V22', 0),
    defense: Math.max(1, num(sNum, 'V20', 3) + 10),
    size: num(sNum, 'V20', 4),
    attacks: [],
    defenses: [],
  };

  // Skills from B31:M65 (I=总计, J=专业, M=总附加)
  const skills = [];
  for (let r = 31; r <= 65; r++) {
    const skName = str(sNum, `B${r}`);
    if (!skName || skName.endsWith('-')) continue;
    const total = num(sNum, `I${r}`, num(sNum, `E${r}`, 0));
    const bonusSuccess = num(sNum, `M${r}`, num(sNum, `K${r}`, 0));
    const spec = str(sNum, `J${r}`);
    if (total > 0 || bonusSuccess > 0 || spec) {
      skills.push({
        id: `sk-ih-${r}`,
        name: spec ? `${skName}（${spec.slice(0, 28)}）` : skName,
        group: r <= 42 ? '心智' : r <= 51 ? '生理' : '社交',
        rank: num(sNum, `E${r}`, total),
        total,
        bonusSuccess,
      });
    }
  }
  form.checks.skills = skills;

  // Equipped gear from W21:Z29
  const inventory = [];
  for (let r = 21; r <= 29; r++) {
    const eqName = str(sNum, `X${r}`);
    if (eqName) {
      inventory.push({
        id: `it-ih-${r}`,
        name: eqName,
        category: 'magic',
        quantity: 1,
        weight: 0.5,
        valueGp: 0,
        equipped: true,
        usable: false,
        charges: null,
        useEffect: '',
        description: `${str(sNum, `W${r}`)} ${str(sNum, `Z${r}`)}`.trim(),
        modifiers: [],
      });
    }
  }
  base.system.inventory = inventory;

  // Features from 特性与技能
  const features = [];
  if (sFeat) {
    const cols = [['A', '血统', 'classFeature'], ['B', '改造', 'classFeature'], ['C', '瞳术', 'trait'], ['D', '能力组', 'feat'], ['E', '专长', 'feat'], ['F', '技艺', 'trait']];
    for (const [col, tag, cat] of cols) {
      for (let r = 2; r <= 12; r++) {
        const txt = str(sFeat, `${col}${r}`);
        if (!txt) continue;
        const firstLine = txt.split(/[\r\n：:]/)[0].slice(0, 28);
        features.push({
          id: `feat-${col}-${r}`,
          category: cat,
          name: `${tag} · ${firstLine}`,
          description: txt.slice(0, 200),
          enabled: true,
          modifiers: [],
        });
      }
    }
  }
  base.system.features = features;
  base.system.growthTracks = growthTracks;

  return {
    schemaVersion: 1,
    kind: 'actor-card',
    rulesetId: 'infinite-horror',
    exportedAt: new Date().toISOString(),
    actor: { name, type: 'pc', img: null, system: base.system, effects: [] },
  };
}

function parseCoc7eWorkbook(sheets, fileName) {
  const sMain = sheets.get('人物卡');
  const sSimple = sheets.get('简化卡&骰娘导入');
  const name = findRightValue(sMain, 'B', 3, 5) || fileName.replace(/\.xlsx$/i, '');
  const base = createBlankCard({ name, ruleset: 'coc7e', camp: 'pc' });
  const sys = base.system;

  sys.identity = {
    occupation: findRightValue(sMain, 'B', 5, 5) || '调查员',
    era: findRightValue(sMain, 'J', 4, 5) || '现代',
    age: Number(findRightValue(sMain, 'B', 6, 4)) || 25,
    gender: findRightValue(sMain, 'J', 6, 5) || '未知',
    residence: findRightValue(sMain, 'B', 7, 5) || '',
    hometown: findRightValue(sMain, 'J', 7, 5) || '',
    background: str(sSimple, 'C28', ''),
    notes: '',
  };

  sys.attributes = {
    str: num(sSimple, 'C3', num(sMain, 'W3', 50)) || 50,
    con: num(sSimple, 'C5', num(sMain, 'W5', 50)) || 50,
    siz: num(sSimple, 'L5', num(sMain, 'W7', 50)) || 50,
    dex: num(sSimple, 'F3', num(sMain, 'AC3', 50)) || 50,
    app: num(sSimple, 'F5', num(sMain, 'AC5', 50)) || 50,
    int: num(sSimple, 'L3', num(sMain, 'AC7', 50)) || 50,
    pow: num(sSimple, 'I3', num(sMain, 'AI3', 50)) || 50,
    edu: num(sSimple, 'I5', num(sMain, 'AI5', 50)) || 50,
    luck: num(sSimple, 'I9', num(sMain, 'AI7', 50)) || 50,
  };

  const hpMax = Math.max(1, num(sMain, 'G10', num(sSimple, 'D7', Math.floor((sys.attributes.con + sys.attributes.siz) / 10))));
  const hpCur = num(sMain, 'E10', num(sSimple, 'C7', hpMax)) || hpMax;
  const sanMax = num(sMain, 'P10', num(sSimple, 'G7', 99)) || 99;
  const sanCur = num(sMain, 'N10', num(sSimple, 'F7', sys.attributes.pow)) || sys.attributes.pow;
  const mpMax = Math.max(1, num(sMain, 'Y10', num(sSimple, 'J7', Math.floor(sys.attributes.pow / 5))));
  const mpCur = num(sMain, 'W10', num(sSimple, 'I7', mpMax)) || mpMax;

  sys.health = { current: hpCur, max: hpMax, majorWound: false, status: str(sMain, 'I11', '健康') };
  sys.sanity = { current: sanCur, max: sanMax, initial: sanCur, mythos: 0, threshold: Math.floor(sys.attributes.pow / 5), status: str(sMain, 'R11', '清醒') };
  sys.mp = { current: mpCur, max: mpMax };
  sys.combat = {
    db: str(sSimple, 'C9', '0'),
    build: num(sSimple, 'F9', 0),
    mov: num(sSimple, 'L9', 8) || 8,
    armor: num(sSimple, 'L7', 0),
  };

  // Skills from 人物卡: left table (B/C/D/J/R) + right table (X/Y/Z/AF/AN)
  const skills = [];
  const markedGrowth = [];
  if (sMain) {
    let leftCat = '调查与知识';
    let rightCat = '社交与心理';
    for (let r = 23; r <= 65; r++) {
      // Left half
      const lHint = str(sMain, `B${r}`);
      const lName = str(sMain, `D${r}`);
      if (lHint && !lName && lHint !== '☐' && lHint !== '☑' && lHint !== '—') {
        leftCat = lHint;
      } else if (lName) {
        const baseVal = num(sMain, `J${r}`, 0);
        const total = num(sMain, `R${r}`, baseVal);
        const checked = lHint === '☑';
        if (checked) markedGrowth.push(lName);
        if (total > 0 || checked) {
          skills.push({
            id: `sk-coc-l-${r}`,
            name: lName,
            category: leftCat,
            base: baseVal,
            total,
            isOccupation: str(sMain, `C${r}`) === '★',
            checked,
          });
        }
      }
      // Right half
      const rHint = str(sMain, `X${r}`);
      const rName = str(sMain, `Z${r}`);
      if (rHint && !rName && rHint !== '☐' && rHint !== '☑' && rHint !== '—') {
        rightCat = rHint;
      } else if (rName) {
        const baseVal = num(sMain, `AF${r}`, 0);
        const total = num(sMain, `AN${r}`, baseVal);
        const checked = rHint === '☑';
        if (checked) markedGrowth.push(rName);
        if (total > 0 || checked) {
          skills.push({
            id: `sk-coc-r-${r}`,
            name: rName,
            category: rightCat,
            base: baseVal,
            total,
            isOccupation: str(sMain, `Y${r}`) === '★',
            checked,
          });
        }
      }
    }
  }
  sys.skills = skills;

  const mythosSkill = skills.find(s => /克苏鲁神话/.test(s.name));
  sys.sanity.mythos = mythosSkill?.total || 0;
  sys.growthTracks = [
    { id: 'gt-coc-mythos', category: '神话', name: '克苏鲁神话知识', value: `${sys.sanity.mythos}%`, note: `理智上限 ${99 - sys.sanity.mythos}` },
    { id: 'gt-coc-check', category: '幕间成长', name: '待幕间成长检定技能', value: markedGrowth.length ? markedGrowth.join('、') : '暂无勾选', note: '可在技能页或此处增减' },
  ];

  return {
    schemaVersion: 1,
    kind: 'actor-card',
    rulesetId: 'coc7e',
    exportedAt: new Date().toISOString(),
    actor: { name, type: 'pc', img: null, system: sys, effects: [] },
  };
}

export async function importExcelActorCard(arrayBuffer, fileName = 'imported.xlsx', fallbackOwnerId = 'user') {
  const sheets = await readXlsxWorkbook(arrayBuffer);
  const names = new Set(sheets.keys());
  let envelope;
  if (names.has('主状态') && names.has('人物')) {
    envelope = parsePf1eWorkbook(sheets, fileName);
  } else if (names.has('具体数值表')) {
    envelope = parseInfiniteHorrorWorkbook(sheets, fileName);
  } else if (names.has('人物卡') && (names.has('简化卡&骰娘导入') || names.has('本职技能'))) {
    envelope = parseCoc7eWorkbook(sheets, fileName);
  } else {
    throw new Error(`未能识别该 Excel 表格模板（包含工作表：${[...names].slice(0, 6).join('、')}）。支持 DNN PF1e、无限恐怖、CoC 7e 守秘人伴侣。`);
  }
  const card = importActorEnvelope(envelope, fallbackOwnerId);
  return { envelope, card };
}
