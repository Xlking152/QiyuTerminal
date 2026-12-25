export const STORAGE_KEY = 'qiyu.rpg.v1';

export const CAMPS = {
  pc: { id: 'pc', label: '玩家 PC', short: 'PC', badge: '玩家', actorType: 'pc' },
  ally: { id: 'ally', label: '友方 NPC', short: 'NPC', badge: '友方 NPC', actorType: 'npc' },
  enemy: { id: 'enemy', label: '敌方 Enemy', short: '敌方', badge: '敌方 NPC', actorType: 'monster' },
};

export const INVENTORY_CATEGORIES = {
  gear: { id: 'gear', label: '普通物品' },
  consumable: { id: 'consumable', label: '消耗物品' },
  magic: { id: 'magic', label: '魔法 / 兑换' },
  valuable: { id: 'valuable', label: '贵重物品' },
};

export const STACKABLE_BONUS_TYPES = new Set(['untyped', 'dodge', 'circumstance', 'penalty']);
export const TYPED_BONUS_TYPES = new Set([
  'armor', 'shield', 'naturalArmor', 'deflection', 'enhancement', 'morale',
  'luck', 'insight', 'sacred', 'profane', 'resistance', 'alchemical', 'competence', 'size',
]);

export function normalizeRulesetId(id) {
  if (id === 'coc7' || id === 'coc7e') return 'coc7e';
  if (id === 'pf1e') return 'pf1e';
  if (id === 'infinite-horror') return 'infinite-horror';
  return 'infinite-horror';
}

export function campToActorType(camp) {
  if (camp === 'pc') return 'pc';
  if (camp === 'enemy') return 'monster';
  if (camp === 'other') return 'other';
  return 'npc';
}

export function actorTypeToCamp(type) {
  if (type === 'pc') return 'pc';
  if (type === 'monster') return 'enemy';
  return 'ally';
}

export const RULESETS = {
  'infinite-horror': {
    id: 'infinite-horror',
    name: '无限恐怖',
    shortName: '无限恐怖',
    badgeLabel: '基因锁',
    radarMax: 25,
    resources: [
      { key: 'hp', label: '生命', color: 'teal', defaultMax: 45 },
      { key: 'stamina', label: '精力', color: 'sky', defaultMax: 26 },
      { key: 'will', label: '意志', color: 'violet', defaultMax: 12 },
    ],
    stats: [
      { key: 'int', label: '智力', group: '心智' },
      { key: 'per', label: '感知', group: '心智' },
      { key: 'res', label: '决心', group: '心智' },
      { key: 'str', label: '力量', group: '生理' },
      { key: 'agi', label: '敏捷', group: '生理' },
      { key: 'end', label: '耐力', group: '生理' },
      { key: 'pre', label: '风度', group: '社交' },
      { key: 'man', label: '操控', group: '社交' },
      { key: 'com', label: '沉着', group: '社交' },
    ],
  },
  pf1e: {
    id: 'pf1e',
    name: 'Pathfinder 1e',
    shortName: 'PF1e',
    badgeLabel: '职业等级',
    radarMax: 22,
    resources: [
      { key: 'hp', label: 'HP', color: 'teal', defaultMax: 42 },
      { key: 'spellSlots', label: '法术位', color: 'violet', defaultMax: 6 },
    ],
    stats: [
      { key: 'str', label: '力量 STR' },
      { key: 'dex', label: '敏捷 DEX' },
      { key: 'con', label: '体质 CON' },
      { key: 'int', label: '智力 INT' },
      { key: 'wis', label: '感知 WIS' },
      { key: 'cha', label: '魅力 CHA' },
    ],
    combatMeta: [
      { key: 'ac', label: 'AC' },
      { key: 'touchAc', label: '接触' },
      { key: 'flatAc', label: '措手不及' },
      { key: 'init', label: '先攻' },
      { key: 'bab', label: 'BAB' },
      { key: 'cmb', label: 'CMB' },
      { key: 'cmd', label: 'CMD' },
      { key: 'fort', label: '强韧' },
      { key: 'ref', label: '反射' },
      { key: 'will', label: '意志' },
    ],
  },
  coc7e: {
    id: 'coc7e',
    name: 'CoC 7th（克苏鲁呼唤）',
    shortName: 'CoC 7e',
    badgeLabel: '职业',
    radarMax: 99,
    resources: [
      { key: 'hp', label: 'HP', color: 'teal', defaultMax: 12 },
      { key: 'san', label: 'SAN', color: 'violet', defaultMax: 70 },
      { key: 'mp', label: 'MP', color: 'sky', defaultMax: 14 },
      { key: 'luck', label: '幸运', color: 'amber', defaultMax: 65 },
    ],
    stats: [
      { key: 'str', label: '力量 STR' },
      { key: 'con', label: '体质 CON' },
      { key: 'siz', label: '体型 SIZ' },
      { key: 'dex', label: '敏捷 DEX' },
      { key: 'app', label: '外貌 APP' },
      { key: 'int', label: '智力 INT' },
      { key: 'pow', label: '意志 POW' },
      { key: 'edu', label: '教育 EDU' },
    ],
  },
};

export function getRulesetSchema(rulesetId) {
  return RULESETS[normalizeRulesetId(rulesetId)] || RULESETS['infinite-horror'];
}

export function getActiveIhForm(system) {
  const forms = Array.isArray(system?.forms) ? system.forms : [];
  if (!forms.length) return null;
  const activeId = system.activeFormId || system.currentFormId;
  return forms.find(f => f.id === activeId) || forms[0];
}

export function collectActiveModifiers(card) {
  const sys = card?.system || {};
  const list = [];
  for (const cls of sys.classes || []) {
    if (Array.isArray(cls.modifiers)) list.push(...cls.modifiers);
  }
  for (const feat of sys.features || []) {
    if (feat.enabled !== false && Array.isArray(feat.modifiers)) list.push(...feat.modifiers);
  }
  for (const item of sys.inventory || []) {
    if (item.equipped && Array.isArray(item.modifiers)) list.push(...item.modifiers);
  }
  for (const eff of card?.effects || []) {
    if (eff.enabled !== false && Array.isArray(eff.modifiers)) list.push(...eff.modifiers);
  }
  return list;
}

export function computeModifierTotal(modifiers, target) {
  let stackSum = 0;
  const typedMax = new Map();
  for (const m of modifiers || []) {
    if (!m || m.target !== target) continue;
    const val = Number(m.value) || 0;
    const btype = m.bonusType || 'untyped';
    if (STACKABLE_BONUS_TYPES.has(btype) || val < 0) {
      stackSum += val;
    } else {
      const prev = typedMax.get(btype);
      if (prev === undefined || val > prev) typedMax.set(btype, val);
    }
  }
  let total = stackSum;
  for (const v of typedMax.values()) total += v;
  return total;
}

export function pfAbilityMod(score) {
  return Math.floor((Number(score || 10) - 10) / 2);
}

export function cocDamageBuild(str, siz) {
  const sum = Number(str || 0) + Number(siz || 0);
  if (sum <= 64) return { db: '-2', build: -2 };
  if (sum <= 84) return { db: '-1', build: -1 };
  if (sum <= 124) return { db: '0', build: 0 };
  if (sum <= 164) return { db: '+1d4', build: 1 };
  if (sum <= 204) return { db: '+1d6', build: 2 };
  return { db: '+2d6', build: 3 };
}

export function computeDerivedStats(card) {
  const rs = normalizeRulesetId(card?.ruleset);
  const sys = card?.system || {};
  const mods = collectActiveModifiers(card);

  if (rs === 'pf1e') {
    const baseAttr = sys.attributes || { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 };
    const attrs = {};
    const abilityMods = {};
    for (const k of ['str', 'dex', 'con', 'int', 'wis', 'cha']) {
      attrs[k] = Number(baseAttr[k] ?? 10) + computeModifierTotal(mods, `system.attributes.${k}`);
      abilityMods[k] = pfAbilityMod(attrs[k]);
    }
    const def = sys.defense || {};
    const comb = sys.combat || {};
    const sv = sys.saves || {};
    const armor = Number(def.armorBonus || 0) + computeModifierTotal(mods, 'system.defense.armorBonus');
    const shield = Number(def.shieldBonus || 0) + computeModifierTotal(mods, 'system.defense.shieldBonus');
    const nat = Number(def.naturalArmorBonus || 0) + computeModifierTotal(mods, 'system.defense.naturalArmorBonus');
    const refl = Number(def.deflectionBonus || 0) + computeModifierTotal(mods, 'system.defense.deflectionBonus');
    const dodge = Number(def.dodgeBonus || 0) + computeModifierTotal(mods, 'system.defense.dodgeBonus');
    const miscAc = Number(def.miscAcBonus || 0) + computeModifierTotal(mods, 'system.defense.miscAcBonus');
    const ac = 10 + armor + shield + abilityMods.dex + nat + refl + dodge + miscAc;
    const touchAc = 10 + abilityMods.dex + refl + dodge + miscAc;
    const flatAc = 10 + armor + shield + nat + refl + miscAc;
    const bab = Number(comb.bab || 0) + (sys.classes || []).reduce((s, c) => s + Number(c.babBonus || 0), 0);
    const init = abilityMods.dex + Number(comb.miscInitiative || 0) + computeModifierTotal(mods, 'system.combat.initiative');
    const meleeAtk = bab + abilityMods.str + Number(comb.miscAttack || 0) + computeModifierTotal(mods, 'system.combat.meleeAttack');
    const rangedAtk = bab + abilityMods.dex + Number(comb.miscAttack || 0) + computeModifierTotal(mods, 'system.combat.rangedAttack');
    const cmb = bab + abilityMods.str + Number(comb.miscCmb || 0) + computeModifierTotal(mods, 'system.combat.cmb');
    const cmd = 10 + bab + abilityMods.str + abilityMods.dex + refl + dodge + Number(comb.miscCmd || 0) + computeModifierTotal(mods, 'system.combat.cmd');
    const fort = Number(sv.baseFort ?? sv.fort ?? 0) + Number(sv.miscFort ?? 0) + abilityMods.con + computeModifierTotal(mods, 'system.saves.fort');
    const ref = Number(sv.baseRef ?? sv.ref ?? 0) + Number(sv.miscRef ?? 0) + abilityMods.dex + computeModifierTotal(mods, 'system.saves.ref');
    const will = Number(sv.baseWill ?? sv.will ?? 0) + Number(sv.miscWill ?? 0) + abilityMods.wis + computeModifierTotal(mods, 'system.saves.will');
    const speed = Number(comb.speedFeet || 30) + computeModifierTotal(mods, 'system.combat.speedFeet');
    return {
      ruleset: 'pf1e',
      attrs,
      abilityMods,
      ac,
      touchAc,
      flatAc,
      init,
      bab,
      meleeAtk,
      rangedAtk,
      cmb,
      cmd,
      fort,
      ref,
      will,
      speed,
      heroBadges: [
        { label: 'AC', value: `${ac} (触${touchAc}/措${flatAc})` },
        { label: '先攻', value: (init >= 0 ? '+' : '') + init },
        { label: '速度', value: `${speed} ft` },
      ],
    };
  }

  if (rs === 'coc7e') {
    const a = sys.attributes || {};
    const dbInfo = cocDamageBuild(a.str, a.siz);
    const str = Number(a.str || 50), dex = Number(a.dex || 50), siz = Number(a.siz || 50);
    let mov = Number(sys.combat?.mov || 0);
    if (!mov) {
      mov = 8;
      if (str < siz && dex < siz) mov = 7;
      else if (str > siz && dex > siz) mov = 9;
    }
    const sanCur = Number(sys.sanity?.current ?? 60);
    const sanMax = Number(sys.sanity?.max ?? 99);
    const armor = Number(sys.combat?.armor || 0);
    return {
      ruleset: 'coc7e',
      db: sys.combat?.db || dbInfo.db,
      build: sys.combat?.build ?? dbInfo.build,
      mov,
      armor,
      heroBadges: [
        { label: 'SAN', value: `${sanCur}/${sanMax}` },
        { label: '护甲', value: String(armor) },
        { label: '移动力', value: String(mov) },
      ],
    };
  }

  // infinite-horror v3
  const form = getActiveIhForm(sys);
  const initVal = Number(form?.combat?.initiative ?? 10) + computeModifierTotal(mods, 'system.combat.initiative');
  const defVal = Number(form?.combat?.defense ?? 10) + computeModifierTotal(mods, 'system.combat.defense');
  const geneLock = form?.identity?.geneLock || '未开启';
  return {
    ruleset: 'infinite-horror',
    formName: form?.formName || form?.name || '常态',
    init: initVal,
    defense: defVal,
    geneLock,
    heroBadges: [
      { label: '防御', value: String(defVal) },
      { label: '先攻', value: String(initVal) },
      { label: '基因锁', value: geneLock },
    ],
  };
}

export function getUserDisplayName(data) {
  const custom = String(data?.settings?.userDisplayName || '').trim();
  return custom || '用户';
}

export function getCardForms(card) {
  if (!card) return [];
  const rs = normalizeRulesetId(card.ruleset);
  const sys = card.system || {};
  if (rs === 'infinite-horror' && Array.isArray(sys.forms) && sys.forms.length) {
    const activeId = sys.activeFormId || sys.currentFormId || sys.forms[0].id;
    return sys.forms.map(f => ({
      id: f.id,
      formName: f.formName || f.name || '默认形态',
      avatarDataUrl: f.avatarDataUrl || card.avatarDataUrl || '',
      active: f.id === activeId,
    }));
  }
  if (Array.isArray(card.forms) && card.forms.length) {
    const activeId = card.activeFormId || card.forms[0].id;
    return card.forms.map(f => ({
      id: f.id,
      formName: f.formName || '默认形态',
      avatarDataUrl: f.avatarDataUrl || card.avatarDataUrl || '',
      active: f.id === activeId,
    }));
  }
  return [{ id: 'form-default', formName: '常态', avatarDataUrl: card.avatarDataUrl || '', active: true }];
}

export function getActiveFormMeta(card) {
  const list = getCardForms(card);
  return list.find(f => f.active) || list[0] || { id: 'form-default', formName: '常态', avatarDataUrl: card?.avatarDataUrl || '', active: true };
}

export function switchCardForm(card, formId) {
  if (!card) return;
  const rs = normalizeRulesetId(card.ruleset);
  const sys = card.system || {};
  if (rs === 'infinite-horror' && Array.isArray(sys.forms) && sys.forms.length) {
    const target = sys.forms.find(f => f.id === formId);
    if (!target) return;
    sys.activeFormId = target.id;
    if (target.avatarDataUrl) card.avatarDataUrl = target.avatarDataUrl;
    return;
  }
  if (!Array.isArray(card.forms) || !card.forms.length) return;
  const cur = card.forms.find(f => f.id === card.activeFormId) || card.forms[0];
  if (cur) {
    cur.system = JSON.parse(JSON.stringify(card.system || {}));
    if (card.avatarDataUrl && !cur.avatarDataUrl) cur.avatarDataUrl = card.avatarDataUrl;
  }
  const target = card.forms.find(f => f.id === formId);
  if (!target) return;
  card.activeFormId = target.id;
  if (target.system) card.system = JSON.parse(JSON.stringify(target.system));
  if (target.avatarDataUrl) card.avatarDataUrl = target.avatarDataUrl;
}

export function addCardForm(card, { formName = '新形态', sourceCard = null, avatarDataUrl = '' } = {}) {
  if (!card) return null;
  const rs = normalizeRulesetId(card.ruleset);
  const fid = 'form-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5);
  if (rs === 'infinite-horror') {
    card.system.forms = card.system.forms || [];
    const srcForm = sourceCard?.system?.forms?.[0]
      ? JSON.parse(JSON.stringify(sourceCard.system.forms[0]))
      : JSON.parse(JSON.stringify(getActiveIhForm(card.system) || {}));
    srcForm.id = fid;
    srcForm.formName = formName || srcForm.formName || '新形态';
    if (avatarDataUrl) srcForm.avatarDataUrl = avatarDataUrl;
    card.system.forms.push(srcForm);
    card.system.activeFormId = fid;
    if (sourceCard?.system?.growthTracks?.length) {
      const existingNames = new Set((card.system.growthTracks || []).map(g => g.name));
      card.system.growthTracks = card.system.growthTracks || [];
      for (const g of sourceCard.system.growthTracks) {
        if (!existingNames.has(g.name)) {
          card.system.growthTracks.push({ ...g, id: 'gt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5) });
        }
      }
    }
    return srcForm;
  }
  if (!Array.isArray(card.forms) || !card.forms.length) {
    card.forms = [{
      id: 'form-base',
      formName: '常态',
      avatarDataUrl: card.avatarDataUrl || '',
      system: JSON.parse(JSON.stringify(card.system || {})),
    }];
    card.activeFormId = 'form-base';
  } else {
    const cur = card.forms.find(f => f.id === card.activeFormId) || card.forms[0];
    if (cur) cur.system = JSON.parse(JSON.stringify(card.system || {}));
  }
  const nextSys = sourceCard?.system
    ? JSON.parse(JSON.stringify(sourceCard.system))
    : JSON.parse(JSON.stringify(card.system || {}));
  const entry = {
    id: fid,
    formName: formName || '新形态',
    avatarDataUrl: avatarDataUrl || sourceCard?.avatarDataUrl || card.avatarDataUrl || '',
    system: nextSys,
  };
  card.forms.push(entry);
  card.activeFormId = fid;
  card.system = JSON.parse(JSON.stringify(nextSys));
  return entry;
}

export function removeCardForm(card, formId) {
  if (!card) return false;
  const rs = normalizeRulesetId(card.ruleset);
  if (rs === 'infinite-horror' && Array.isArray(card.system?.forms)) {
    if (card.system.forms.length <= 1) return false;
    card.system.forms = card.system.forms.filter(f => f.id !== formId);
    if (card.system.activeFormId === formId) card.system.activeFormId = card.system.forms[0].id;
    return true;
  }
  if (!Array.isArray(card.forms) || card.forms.length <= 1) return false;
  card.forms = card.forms.filter(f => f.id !== formId);
  if (card.activeFormId === formId) {
    card.activeFormId = card.forms[0].id;
    card.system = JSON.parse(JSON.stringify(card.forms[0].system || card.system));
  }
  return true;
}

export function addCustomResourcePool(card, { name = '能量池', current = 10, max = 10, color = 'amber' } = {}) {
  if (!card?.system) return null;
  const rs = normalizeRulesetId(card.ruleset);
  const pool = {
    id: 'pool-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
    name: String(name || '能量池').trim(),
    current: Number(current) || 0,
    max: Math.max(1, Number(max) || 10),
    color: color || 'amber',
  };
  if (rs === 'infinite-horror') {
    const form = getActiveIhForm(card.system);
    if (form) {
      form.resources = form.resources || { stamina: { current: 10, max: 10 }, will: { current: 10, max: 10 }, pools: [] };
      form.resources.pools = form.resources.pools || [];
      form.resources.pools.push(pool);
      return pool;
    }
  }
  card.system.customPools = Array.isArray(card.system.customPools) ? card.system.customPools : [];
  card.system.customPools.push(pool);
  return pool;
}

export function removeCustomResourcePool(card, poolId) {
  if (!card?.system) return false;
  const rs = normalizeRulesetId(card.ruleset);
  if (rs === 'infinite-horror') {
    const form = getActiveIhForm(card.system);
    if (form?.resources?.pools) {
      const before = form.resources.pools.length;
      form.resources.pools = form.resources.pools.filter(p => p.id !== poolId);
      if (form.resources.pools.length !== before) return true;
    }
  }
  if (Array.isArray(card.system.customPools)) {
    const before = card.system.customPools.length;
    card.system.customPools = card.system.customPools.filter(p => p.id !== poolId);
    return card.system.customPools.length !== before;
  }
  return false;
}

export function ensureGrowthTracks(card) {
  if (!card?.system) return [];
  if (Array.isArray(card.system.growthTracks)) return card.system.growthTracks;
  const rs = normalizeRulesetId(card.ruleset);
  if (rs === 'pf1e') {
    const lv = card.system.identity?.level || 1;
    card.system.growthTracks = [
      { id: 'gt-pf-xp', category: '经验', name: '当前经验值 (XP)', value: String((lv - 1) * 2000), note: `当前 Lv.${lv}` },
      { id: 'gt-pf-hero', category: '成长', name: '英雄点 (Hero Points)', value: '1', note: '关键检定重投或加值' },
    ];
  } else if (rs === 'coc7e') {
    const mythos = card.system.sanity?.mythos || 0;
    card.system.growthTracks = [
      { id: 'gt-coc-mythos', category: '神话', name: '克苏鲁神话知识', value: `${mythos}%`, note: `理智上限 ${99 - mythos}` },
      { id: 'gt-coc-mark', category: '幕间成长', name: '待幕间成长技能', value: '暂无', note: '结团时掷 1d100 检定成长' },
    ];
  } else {
    const fId = getActiveIhForm(card.system)?.identity || {};
    card.system.growthTracks = [
      ...(fId.branchPoints ? [{ id: 'gt-ih-bp', category: '资源', name: '支线与奖励点数', value: fId.branchPoints, note: '主神空间兑换资源' }] : []),
      ...(fId.totalXp ? [{ id: 'gt-ih-xp', category: '经验', name: '总 XP', value: `${fId.totalXp} XP`, note: '' }] : []),
      { id: 'gt-ih-gl', category: '基因锁', name: '基因锁进度', value: fId.geneLock || '未开启', note: '' },
    ];
  }
  return card.system.growthTracks;
}

export function getInfiniteHorrorOverview(card) {
  const form = getActiveIhForm(card?.system);
  if (!form) return '';
  const id = form.identity || {};
  if (id.overviewText) return id.overviewText;
  const attrs = form.attributes || [];
  const fmtAttr = k => {
    const a = attrs.find(x => x.key === k);
    if (!a) return '';
    const leg = Number(a.bonusSuccess ?? a.legendary ?? 0);
    return `${a.name} ${a.total}传奇${leg}`;
  };
  const lines = [
    `– 角色名：${id.name || card.name}（${form.formName || '常态'}）`,
    id.gender || id.age ? `– 性别/年龄：${id.gender || '未知'} / ${id.age || '-'}` : '',
    id.race ? `– 种族/国籍：${id.race}${id.nationality ? '/' + id.nationality : ''}` : '',
    id.appearance ? `– 外貌/特征：${id.appearance}` : '',
    id.personality ? `– 性格/个性：${id.personality}` : '',
    id.background ? `– 概述：${id.background}` : '',
    id.virtueVice ? `– 美德/恶德：${id.virtueVice}` : '',
    id.branchPoints || id.totalXp ? `▓ 总资源：${id.branchPoints || ''}${id.totalXp ? ' + ' + id.totalXp + 'XP' : ''}` : '',
    id.powerRating ? `▓ 总战斗力：${id.powerRating}` : '',
    id.geneLock ? `▓ 基因锁：${id.geneLock}` : '',
    '▓ 属性等级：',
    `  生理：${[fmtAttr('str'), fmtAttr('agi'), fmtAttr('end')].filter(Boolean).join('；')}`,
    `  心智：${[fmtAttr('int'), fmtAttr('per'), fmtAttr('res')].filter(Boolean).join('；')}`,
    `  社交：${[fmtAttr('pre'), fmtAttr('man'), fmtAttr('com')].filter(Boolean).join('；')}`,
  ];
  return lines.filter(Boolean).join('\n');
}

export function getCardResources(card) {
  const rs = normalizeRulesetId(card?.ruleset);
  const sys = card?.system || {};
  const appendCustomPools = (list, pools) => {
    for (const pool of pools || []) {
      list.push({
        key: `pool:${pool.id}`,
        poolId: pool.id,
        isCustom: true,
        label: pool.name || '能量',
        color: pool.color || 'amber',
        current: Number(pool.current ?? 0),
        max: Math.max(1, Number(pool.max ?? 10)),
      });
    }
    return list;
  };
  if (rs === 'pf1e') {
    const maxHp = Number(sys.runtime?.health?.maxOverride || sys.health?.max || 10);
    const curHp = Number(sys.runtime?.health?.current ?? maxHp);
    const slots = sys.spellcasting?.spellSlots || {};
    let slotCur = 0, slotMax = 0;
    for (const lv of Object.keys(slots)) {
      if (lv === '0') continue;
      slotCur += Number(slots[lv]?.current || 0);
      slotMax += Number(slots[lv]?.max || 0);
    }
    const list = [{ key: 'hp', label: 'HP', color: 'teal', current: curHp, max: Math.max(1, maxHp) }];
    if (slotMax > 0) list.push({ key: 'spellSlots', label: '法术位', color: 'violet', current: slotCur, max: slotMax });
    return appendCustomPools(list, sys.customPools);
  }
  if (rs === 'coc7e') {
    const list = [
      { key: 'hp', label: 'HP', color: 'teal', current: Number(sys.health?.current ?? 10), max: Math.max(1, Number(sys.health?.max ?? 10)) },
      { key: 'san', label: 'SAN', color: 'violet', current: Number(sys.sanity?.current ?? 60), max: Math.max(1, Number(sys.sanity?.max ?? 99)) },
      { key: 'mp', label: 'MP', color: 'sky', current: Number(sys.mp?.current ?? 10), max: Math.max(1, Number(sys.mp?.max ?? 10)) },
      { key: 'luck', label: '幸运', color: 'amber', current: Number(sys.attributes?.luck ?? 50), max: 99 },
    ];
    return appendCustomPools(list, sys.customPools);
  }
  const form = getActiveIhForm(sys);
  const hb = form?.healthBase || { current: 45, max: 45 };
  const res = form?.resources || {};
  const resBases = form?.resourceBases || {};
  const rtRes = sys.runtime?.resources || {};
  const hpMax = Math.max(1, Number(hb.max ?? hb.baseMax ?? 45));
  const hpCur = Number(hb.current ?? hb.max ?? hb.baseMax ?? hpMax);
  const stamMax = Math.max(1, Number(res.stamina?.max ?? resBases.stamina?.baseMax ?? 20));
  const stamCur = Number(res.stamina?.current ?? rtRes.stamina?.current ?? stamMax);
  const willMax = Math.max(1, Number(res.will?.max ?? resBases.willpower?.baseMax ?? 10));
  const willCur = Number(res.will?.current ?? rtRes.willpower?.current ?? willMax);
  const list = [
    { key: 'hp', label: '生命', color: 'teal', current: hpCur, max: hpMax },
    { key: 'stamina', label: '精力', color: 'sky', current: stamCur, max: stamMax },
    { key: 'will', label: '意志', color: 'violet', current: willCur, max: willMax },
  ];
  appendCustomPools(list, res.pools);
  appendCustomPools(list, sys.customPools);
  return list;
}

export function adjustCardResource(card, key, delta) {
  const rs = normalizeRulesetId(card?.ruleset);
  const sys = card.system;
  if (key.startsWith('pool:')) {
    const pid = key.slice(5);
    const form = rs === 'infinite-horror' ? getActiveIhForm(sys) : null;
    const p = (form?.resources?.pools || []).find(x => x.id === pid) || (sys.customPools || []).find(x => x.id === pid);
    if (p) p.current = Math.max(0, Math.min(p.max, Number(p.current) + delta));
    return;
  }
  if (rs === 'pf1e') {
    if (key === 'hp') {
      sys.runtime = sys.runtime || { health: { current: sys.health?.max || 10, temp: 0, nonlethal: 0, maxOverride: null } };
      const maxHp = Number(sys.runtime.health.maxOverride || sys.health?.max || 10);
      sys.runtime.health.current = Math.max(-20, Math.min(maxHp, Number(sys.runtime.health.current ?? maxHp) + delta));
    }
    return;
  }
  if (rs === 'coc7e') {
    if (key === 'hp') sys.health.current = Math.max(0, Math.min(sys.health.max, Number(sys.health.current) + delta));
    else if (key === 'san') sys.sanity.current = Math.max(0, Math.min(sys.sanity.max, Number(sys.sanity.current) + delta));
    else if (key === 'mp') sys.mp.current = Math.max(0, Math.min(sys.mp.max, Number(sys.mp.current) + delta));
    else if (key === 'luck') sys.attributes.luck = Math.max(0, Math.min(99, Number(sys.attributes.luck) + delta));
    return;
  }
  const form = getActiveIhForm(sys);
  if (!form) return;
  if (key === 'hp') form.healthBase.current = Math.max(0, Math.min(form.healthBase.max, Number(form.healthBase.current) + delta));
  else if (key === 'stamina') form.resources.stamina.current = Math.max(0, Math.min(form.resources.stamina.max, Number(form.resources.stamina.current) + delta));
  else if (key === 'will') form.resources.will.current = Math.max(0, Math.min(form.resources.will.max, Number(form.resources.will.current) + delta));
}

export function getCardStats(card) {
  const rs = normalizeRulesetId(card?.ruleset);
  const sys = card?.system || {};
  const derived = computeDerivedStats(card);
  if (rs === 'pf1e') {
    return RULESETS.pf1e.stats.map(s => ({
      key: s.key,
      label: s.label.split(' ')[0],
      fullLabel: s.label,
      value: Number(derived.attrs[s.key] ?? 10),
      mod: derived.abilityMods[s.key],
      max: 22,
    }));
  }
  if (rs === 'coc7e') {
    return RULESETS.coc7e.stats.map(s => ({
      key: s.key,
      label: s.label.split(' ')[0],
      fullLabel: s.label,
      value: Number(sys.attributes?.[s.key] ?? 50),
      max: 99,
    }));
  }
  const form = getActiveIhForm(sys);
  const list = form?.attributes || [];
  return RULESETS['infinite-horror'].stats.map(s => {
    const hit = list.find(a => a.key === s.key || a.name === s.label);
    const val = Number(hit?.total ?? hit?.base ?? 1);
    const leg = Number(hit?.legendary ?? 0);
    const bonusSuccess = Number(hit?.bonusSuccess ?? leg);
    return {
      key: s.key,
      label: s.label,
      fullLabel: `${s.group} · ${s.label}`,
      group: s.group,
      base: Number(hit?.base ?? val),
      legendary: leg,
      bonusSuccess,
      value: val,
      max: Math.max(25, val),
    };
  });
}

export function useInventoryItem(card, itemId) {
  const item = (card?.system?.inventory || []).find(i => i.id === itemId);
  if (!item) return { ok: false, message: '未找到物品' };
  if (!item.usable) return { ok: false, message: '该物品不可直接使用' };
  if (item.charges && typeof item.charges.current === 'number') {
    if (item.charges.current <= 0) return { ok: false, message: `「${item.name}」充能已耗尽` };
    item.charges.current -= 1;
    return { ok: true, mode: 'charges', remaining: item.charges.current, message: `已使用「${item.name}」（剩余充能 ${item.charges.current}/${item.charges.max}）` };
  }
  if (Number(item.quantity || 0) <= 0) return { ok: false, message: `「${item.name}」数量不足` };
  item.quantity = Number(item.quantity) - 1;
  return { ok: true, mode: 'quantity', remaining: item.quantity, message: `已使用「${item.name}」（剩余数量 ${item.quantity}）` };
}

export function createBlankCard({ name = '未命名角色', ownerId = 'user', camp = 'pc', ruleset = 'infinite-horror' } = {}) {
  const rs = normalizeRulesetId(ruleset);
  const id = 'card-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  let system;
  if (rs === 'pf1e') {
    system = {
      identity: { race: '', className: '', level: 1, cr: '', size: '中', alignment: '', deity: '', background: '', notes: '' },
      attributes: { str: 14, dex: 12, con: 14, int: 10, wis: 12, cha: 10 },
      health: { max: 12 },
      runtime: { health: { current: 12, temp: 0, nonlethal: 0, maxOverride: null } },
      defense: { armorBonus: 4, shieldBonus: 0, naturalArmorBonus: 0, deflectionBonus: 0, dodgeBonus: 0, miscAcBonus: 0, dr: '', sr: 0, resistances: { fire: 0, cold: 0, electricity: 0, acid: 0, sonic: 0 } },
      combat: { bab: 1, miscInitiative: 0, speedFeet: 30, reachFeet: 5, miscAttack: 0, miscCmb: 0, miscCmd: 0 },
      saves: { fort: 2, ref: 0, will: 0 },
      skills: [{ id: 'sk-perc', name: '察觉', ability: 'wis', ranks: 1, classSkill: true, misc: 0 }],
      spellcasting: { ability: 'wis', casterLevel: 0, spellSlots: { '0': { current: 0, max: 0 }, '1': { current: 0, max: 0 } } },
      senses: { normalVisionFeet: 60, lowLightVision: false, darkvisionFeet: 0, blindsenseFeet: 0, blindsightFeet: 0, tremorsenseFeet: 0 },
      classes: [{ id: 'cls-1', name: '', level: 1, hitDie: 'd10', babBonus: 0, fortBonus: 0, refBonus: 0, willBonus: 0, notes: '', modifiers: [] }],
      features: [],
      inventory: [],
      currency: { pp: 0, gp: 50, sp: 0, cp: 0 },
      actions: [],
    };
  } else if (rs === 'coc7e') {
    system = {
      identity: { occupation: '', era: '', age: '', gender: '', residence: '', hometown: '', background: '', notes: '' },
      attributes: { str: 50, con: 55, siz: 55, dex: 60, app: 50, int: 65, pow: 60, edu: 70, luck: 55 },
      health: { current: 11, max: 11, majorWound: false, status: '健康' },
      sanity: { current: 60, max: 99, initial: 60, mythos: 0, threshold: 12, status: '清醒' },
      mp: { current: 12, max: 12 },
      combat: { db: '0', build: 0, mov: 8, armor: 0 },
      skills: [
        { id: 'sk-spot', name: '侦查', category: '调查与知识', base: 25, growth: 0, occupation: 35, interest: 0, total: 60, isOccupation: true },
        { id: 'sk-lib', name: '图书馆使用', category: '调查与知识', base: 20, growth: 0, occupation: 40, interest: 0, total: 60, isOccupation: true },
      ],
      features: [],
      inventory: [],
      assets: { creditRating: 30, spendingLevel: '$50', cash: '$600', assetsText: '' },
      actions: [],
    };
  } else {
    system = {
      systemVersion: 3,
      activeFormId: 'form-normal',
      forms: [
        {
          id: 'form-normal',
          formName: '常态',
          identity: { name, gender: '', age: '', race: '', geneLock: '一阶', geneLockProficiency: 1, branchPoints: '1D + 1000分', totalXp: 70, powerRating: 10 },
          attributes: RULESETS['infinite-horror'].stats.map(s => ({ key: s.key, name: s.label, group: s.group, base: 3, total: 3, legendary: 0 })),
          healthBase: { current: 15, max: 15, bashing: 0, lethal: 0, aggravated: 0 },
          resources: { stamina: { current: 10, max: 10 }, will: { current: 8, max: 8 }, pools: [] },
          checks: { skills: [], saves: [{ id: 'sv-fort', name: '强韧', value: 4 }, { id: 'sv-ref', name: '反射', value: 4 }, { id: 'sv-will', name: '意志', value: 4 }] },
          badStatuses: [],
          combat: { initiative: 10, defense: 10, attacks: [], defenses: [] },
          detection: { visual: 5, mental: 3 },
        },
      ],
      features: [],
      inventory: [],
      actions: [],
    };
  }

  return {
    id,
    name,
    title: '',
    ownerId,
    camp: CAMPS[camp] ? camp : 'pc',
    ruleset: rs,
    avatarDataUrl: '',
    system,
    effects: [],
    secretNote: '',
    gmOnlyLock: camp === 'enemy',
    inSession: false,
    delegatedTo: '',
    memories: [],
  };
}

export function createSeedData() {
  return {
    version: 2,
    universes: [],
    campaigns: [],
    cards: [],
    settings: {
      userDisplayName: '用户',
    },
    session: {
      mode: 'offline',
      mcpEndpoint: 'http://127.0.0.1:30000/mcp',
      mcpEndpointCustom: false,
      mcpSecret: '',
      syncDiceToRpgmap: false,
      mcpStatus: {
        connected: false,
        worldId: '',
        readOnly: false,
        worldInitialized: false,
        toolCount: 0,
        tools: [],
        version: '',
        transport: 'streamable-http',
        lastCheckedAt: '',
        error: '',
      },
      campaignId: '',
      boundRoomId: '',
      running: false,
      round: 1,
      activeTurnIndex: 0,
      initiative: [],
      settlementMode: 'gm-review',
      switches: {
        autoWakeAi: false,
        allowRoll: true,
        allowAction: true,
        archiveMemory: false,
      },
      recentReceipts: [],
      pureStoryMode: false,
      activeSpeakerCardId: '',
    },
    dicePresets: [],
  };
}

function getStorage(storage) {
  if (storage) return storage;
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) return globalThis.localStorage;
  } catch {
    // ignore
  }
  return null;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function getCardDicePresetId(card) {
  return String(card?.prototypeToken?.dicePresetId || '').trim();
}

export function setCardDicePresetId(card, presetId) {
  if (!card || typeof card !== 'object') return '';
  const clean = String(presetId || '').trim();
  if (clean) {
    card.prototypeToken = isPlainObject(card.prototypeToken)
      ? { ...card.prototypeToken, dicePresetId: clean }
      : { dicePresetId: clean };
    return clean;
  }
  if (isPlainObject(card.prototypeToken)) {
    delete card.prototypeToken.dicePresetId;
    if (!Object.keys(card.prototypeToken).length) delete card.prototypeToken;
  }
  return '';
}

export function normalizeCardRecord(card, fallbackOwnerId = 'user') {
  if (!card || typeof card !== 'object') return createBlankCard({ ownerId: fallbackOwnerId });
  const rs = normalizeRulesetId(card.ruleset);
  if (card.system && typeof card.system === 'object') {
    const next = {
      ...card,
      ruleset: rs,
      camp: CAMPS[card.camp] ? card.camp : 'pc',
      effects: Array.isArray(card.effects) ? card.effects : [],
      memories: Array.isArray(card.memories) ? card.memories : [],
    };
    if (isPlainObject(card.prototypeToken)) {
      next.prototypeToken = deepClone(card.prototypeToken);
    }
    return next;
  }
  // Migrate legacy v1 flat card to v3.4.0 RPGmap system contract
  const base = createBlankCard({ name: card.name || '未命名角色', ownerId: card.ownerId || fallbackOwnerId, camp: card.camp || 'pc', ruleset: rs });
  base.id = card.id || base.id;
  base.title = card.title || '';
  base.avatarDataUrl = card.avatarDataUrl || '';
  base.secretNote = card.secretNote || '';
  base.gmOnlyLock = !!card.gmOnlyLock;
  base.inSession = !!card.inSession;
  base.delegatedTo = card.delegatedTo || '';
  base.memories = Array.isArray(card.memories) ? card.memories : [];
  if (rs === 'pf1e' && base.system.identity) {
    base.system.identity.background = card.background || '';
  } else if (rs === 'coc7e' && base.system.identity) {
    base.system.identity.background = card.background || '';
  } else if (base.system.forms?.[0]?.identity) {
    base.system.forms[0].identity.background = card.background || '';
  }
  return base;
}

export function loadRpgState(storage) {
  const store = getStorage(storage);
  if (!store) return createSeedData();
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) {
      const seed = createSeedData();
      store.setItem(STORAGE_KEY, JSON.stringify(seed));
      return seed;
    }
    const parsed = JSON.parse(raw);
    const seed = createSeedData();
    // Auto-upgrade legacy v1 seed without user edits
    if ((parsed.version || 1) < 2) {
      const migratedCards = Array.isArray(parsed.cards) ? parsed.cards.map(c => normalizeCardRecord(c)) : seed.cards;
      const upgraded = { ...seed, ...parsed, version: 2, cards: migratedCards };
      store.setItem(STORAGE_KEY, JSON.stringify(upgraded));
      return upgraded;
    }
    return {
      ...seed,
      ...parsed,
      settings: { ...seed.settings, ...(parsed.settings || {}) },
      universes: Array.isArray(parsed.universes) ? parsed.universes : seed.universes,
      campaigns: Array.isArray(parsed.campaigns) ? parsed.campaigns : seed.campaigns,
      cards: Array.isArray(parsed.cards) ? parsed.cards.map(c => normalizeCardRecord(c)) : seed.cards,
      dicePresets: Array.isArray(parsed.dicePresets)
        ? parsed.dicePresets.map(p => normalizeDicePreset(p)).filter(Boolean)
        : seed.dicePresets,
      session: {
        ...seed.session,
        ...(parsed.session || {}),
        mcpEndpoint: (!parsed.session?.mcpEndpoint
          || parsed.session.mcpEndpoint === 'ws://127.0.0.1:8765/rpgmap'
          || (parsed.session.mcpEndpoint === 'http://127.0.0.1:8787/mcp' && !parsed.session.mcpEndpointCustom && !parsed.session.mcpStatus?.connected))
          ? seed.session.mcpEndpoint
          : parsed.session.mcpEndpoint,
        mcpEndpointCustom: Boolean(parsed.session?.mcpEndpointCustom),
        mcpSecret: typeof parsed.session?.mcpSecret === 'string' ? parsed.session.mcpSecret : '',
        syncDiceToRpgmap: parsed.session?.syncDiceToRpgmap !== undefined ? Boolean(parsed.session.syncDiceToRpgmap) : true,
        mcpStatus: { ...seed.session.mcpStatus, ...(parsed.session?.mcpStatus || {}) },
        switches: { ...seed.session.switches, ...(parsed.session?.switches || {}) },
        initiative: Array.isArray(parsed.session?.initiative) ? parsed.session.initiative : seed.session.initiative,
        recentReceipts: Array.isArray(parsed.session?.recentReceipts) ? parsed.session.recentReceipts : seed.session.recentReceipts,
      },
    };
  } catch {
    return createSeedData();
  }
}

const MIGRATED_FLAG_KEY = 'qiyu.rpg.v2.migrated';

function stripHeavyPortraitsForLocalCache(data) {
  if (!isPlainObject(data)) return data;
  const copy = deepClone(data);
  if (Array.isArray(copy.cards)) {
    for (const c of copy.cards) {
      if (!isPlainObject(c)) continue;
      if (c.avatarPath && typeof c.avatarDataUrl === 'string' && c.avatarDataUrl.startsWith('data:image/')) {
        c.avatarDataUrl = '';
      }
      if (Array.isArray(c.forms)) {
        for (const f of c.forms) {
          if (f?.avatarPath && typeof f.avatarDataUrl === 'string' && f.avatarDataUrl.startsWith('data:image/')) {
            f.avatarDataUrl = '';
          }
        }
      }
      if (Array.isArray(c.system?.forms)) {
        for (const f of c.system.forms) {
          if (f?.avatarPath && typeof f.avatarDataUrl === 'string' && f.avatarDataUrl.startsWith('data:image/')) {
            f.avatarDataUrl = '';
          }
        }
      }
    }
  }
  return copy;
}

export function normalizeHydratedRpgState(parsed) {
  const seed = createSeedData();
  if (!isPlainObject(parsed)) return seed;
  return {
    ...seed,
    ...parsed,
    settings: { ...seed.settings, ...(parsed.settings || {}) },
    universes: Array.isArray(parsed.universes) ? parsed.universes : seed.universes,
    campaigns: Array.isArray(parsed.campaigns) ? parsed.campaigns : seed.campaigns,
    cards: Array.isArray(parsed.cards) ? parsed.cards.map(c => normalizeCardRecord(c)) : seed.cards,
    dicePresets: Array.isArray(parsed.dicePresets)
      ? parsed.dicePresets.map(p => normalizeDicePreset(p)).filter(Boolean)
      : seed.dicePresets,
    session: {
      ...seed.session,
      ...(parsed.session || {}),
      mcpStatus: { ...seed.session.mcpStatus, ...(parsed.session?.mcpStatus || {}) },
      switches: { ...seed.session.switches, ...(parsed.session?.switches || {}) },
      initiative: Array.isArray(parsed.session?.initiative) ? parsed.session.initiative : seed.session.initiative,
      recentReceipts: Array.isArray(parsed.session?.recentReceipts) ? parsed.session.recentReceipts : seed.session.recentReceipts,
    },
  };
}

export function saveRpgState(data, storage) {
  const store = getStorage(storage);
  if (!store) return data;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(stripHeavyPortraitsForLocalCache(data)));
  } catch {
    // ignore quota errors once persisted in UserData/rpg
  }
  return data;
}

export async function hydrateRpgStateFromHost(hostClient, { storage } = {}) {
  const store = getStorage(storage);
  const localData = loadRpgState(store);
  if (!hostClient?.available || !hostClient?.storage) {
    return { ok: false, migrated: false, source: 'local', state: localData };
  }
  try {
    const loaded = await hostClient.storage.loadState({ hydratePortraits: true });
    if (loaded?.exists && loaded.state) {
      const normalized = normalizeHydratedRpgState(loaded.state);
      if (store) {
        try { store.setItem(MIGRATED_FLAG_KEY, '1'); } catch {}
      }
      saveRpgState(normalized, store);
      return { ok: true, migrated: false, source: 'host', state: normalized };
    }
    const alreadyFlagged = store?.getItem?.(MIGRATED_FLAG_KEY) === '1';
    if (!alreadyFlagged && localData) {
      const mig = await hostClient.storage.migrateLegacy(localData);
      if (mig?.ok && mig.state) {
        const normalized = normalizeHydratedRpgState(mig.state);
        if (store) {
          try { store.setItem(MIGRATED_FLAG_KEY, '1'); } catch {}
        }
        saveRpgState(normalized, store);
        return { ok: true, migrated: Boolean(mig.migrated), source: 'host-migrated', state: normalized };
      }
    }
  } catch {
    // fall back to local cache seamlessly
  }
  return { ok: false, migrated: false, source: 'local', state: localData };
}

export async function persistRpgStateToHost(hostClient, data, { storage } = {}) {
  saveRpgState(data, storage);
  if (!hostClient?.available || !hostClient?.storage) {
    return { ok: false, persisted: false };
  }
  try {
    const res = await hostClient.storage.saveState(data);
    if (res?.ok && Array.isArray(res.cards) && Array.isArray(data?.cards)) {
      const byId = new Map(res.cards.map(c => [c.id, c]));
      for (const card of data.cards) {
        const meta = byId.get(card.id);
        if (meta?.avatarPath) {
          card.avatarPath = meta.avatarPath;
          card.avatarThumbPath = meta.avatarThumbPath || meta.avatarPath;
        }
      }
      saveRpgState(data, storage);
    }
    return { ok: Boolean(res?.ok), persisted: Boolean(res?.ok), result: res };
  } catch (err) {
    return { ok: false, persisted: false, error: err?.message || '持久化失败' };
  }
}

export function resetRpgState(storage) {
  const seed = createSeedData();
  saveRpgState(seed, storage);
  return seed;
}

export function getEffectivePrepDocs(data, campaignId) {
  const campaign = (data?.campaigns || []).find(c => c.id === campaignId);
  if (!campaign) return { campaign: null, universe: null, campaignDocs: [], universeDocs: [], allDocs: [] };
  const campaignDocs = (campaign.prepDocs || []).map(d => ({ ...d, inherited: false, sourceName: campaign.title }));
  const universe = campaign.universeId ? (data?.universes || []).find(u => u.id === campaign.universeId) || null : null;
  const universeDocs = campaign.linkUniverse && universe
    ? (universe.docs || []).map(d => ({ ...d, inherited: true, sourceName: universe.name }))
    : [];
  return { campaign, universe, campaignDocs, universeDocs, allDocs: [...campaignDocs, ...universeDocs] };
}

// === RPGmap v3.4.0 / v3.5.0 Cross-App JSON Exchange Envelopes ===
export function exportActorCardEnvelope(card) {
  const norm = normalizeCardRecord(card);
  const actor = {
    name: norm.name,
    type: campToActorType(norm.camp),
    ...(typeof norm.avatarDataUrl === 'string' && norm.avatarDataUrl.trim() ? { img: norm.avatarDataUrl } : {}),
    system: deepClone(norm.system),
    effects: deepClone(norm.effects || []),
    ...(isPlainObject(norm.prototypeToken) ? { prototypeToken: deepClone(norm.prototypeToken) } : {}),
  };
  return {
    schemaVersion: 1,
    kind: 'actor-card',
    rulesetId: normalizeRulesetId(norm.ruleset),
    exportedAt: new Date().toISOString(),
    actor,
  };
}

export function exportCardJson(card) {
  return JSON.stringify(exportActorCardEnvelope(card), null, 2);
}

export function exportCompendiumPackEnvelope(cards, { rulesetId = 'pf1e', category = 'actors', packId = 'qiyu-custom-pack', name = '栖羽角色卡合集', version = '1.0.0', description = '' } = {}) {
  return {
    schemaVersion: 1,
    kind: 'compendium-pack',
    rulesetId: normalizeRulesetId(rulesetId),
    category,
    packId,
    name,
    version,
    ...(String(description || '').trim() ? { description: String(description).trim() } : {}),
    exportedAt: new Date().toISOString(),
    items: (cards || []).map(c => exportActorCardEnvelope(c).actor),
  };
}

export function normalizeDicePreset(raw) {
  if (!isPlainObject(raw)) return null;
  const id = String(raw.id || '').trim();
  const name = String(raw.name || id || '').trim();
  if (!id || !name) return null;
  return {
    ...deepClone(raw),
    id,
    name,
  };
}

export function exportDicePresetEnvelope(preset) {
  const norm = normalizeDicePreset(preset);
  if (!norm) throw new Error('无效的骰子预设：缺少 id 或 name');
  return {
    schemaVersion: 1,
    kind: 'dice-preset',
    exportedAt: new Date().toISOString(),
    preset: norm,
  };
}

export function exportDicePresetJson(preset) {
  return JSON.stringify(exportDicePresetEnvelope(preset), null, 2);
}

export function importDicePresetEnvelope(envelope) {
  if (!isPlainObject(envelope)) throw new Error('无效的骰子预设 JSON');
  if (envelope.schemaVersion !== undefined && envelope.schemaVersion !== 1) {
    throw new Error(`不支持的骰子预设版本：schemaVersion=${String(envelope.schemaVersion)}（仅支持 1）`);
  }
  if (envelope.kind !== 'dice-preset') {
    throw new Error(`无效的骰子预设类型：期望 kind="dice-preset"，实际为 "${String(envelope.kind || '')}"`);
  }
  const rawPreset = isPlainObject(envelope.preset)
    ? envelope.preset
    : (isPlainObject(envelope.dicePreset) ? envelope.dicePreset : envelope);
  const candidate = rawPreset === envelope
    ? Object.fromEntries(Object.entries(envelope).filter(([k]) => !['schemaVersion', 'kind', 'exportedAt'].includes(k)))
    : rawPreset;
  const norm = normalizeDicePreset(candidate);
  if (!norm) throw new Error('无效的 dice-preset：缺少预设 id 或 name');
  return norm;
}

export function importDicePresetJson(jsonText) {
  const parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  return importDicePresetEnvelope(parsed);
}

export function upsertDicePreset(data, preset) {
  const norm = normalizeDicePreset(preset);
  if (!norm) throw new Error('无效的骰子预设：缺少 id 或 name');
  data.dicePresets = Array.isArray(data.dicePresets) ? data.dicePresets : [];
  const idx = data.dicePresets.findIndex(p => p.id === norm.id);
  if (idx >= 0) data.dicePresets[idx] = norm;
  else data.dicePresets.unshift(norm);
  return norm;
}

export function removeDicePreset(data, presetId) {
  if (!data || !Array.isArray(data.dicePresets)) return false;
  const before = data.dicePresets.length;
  data.dicePresets = data.dicePresets.filter(p => p.id !== presetId);
  return data.dicePresets.length !== before;
}

function isActorLikeItem(item) {
  if (!isPlainObject(item)) return false;
  if (isPlainObject(item.system)) return true;
  return ['pc', 'npc', 'monster', 'summon'].includes(String(item.type || '').trim());
}

export function importActorEnvelope(envelope, fallbackOwnerId = 'user') {
  if (!envelope || typeof envelope !== 'object') throw new Error('无效的角色卡 JSON');
  if (envelope.kind === 'actor-card' && envelope.actor && typeof envelope.actor === 'object') {
    const rs = normalizeRulesetId(envelope.rulesetId);
    const actor = envelope.actor;
    const nm = String(actor.name || '').trim();
    if (!nm) throw new Error('无效的 actor-card：缺少 actor.name');
    const camp = actorTypeToCamp(actor.type);
    const base = createBlankCard({ name: nm, ownerId: fallbackOwnerId, camp, ruleset: rs });
    base.avatarDataUrl = typeof actor.img === 'string' ? actor.img : '';
    base.system = actor.system && typeof actor.system === 'object' ? deepClone(actor.system) : base.system;
    base.effects = Array.isArray(actor.effects) ? deepClone(actor.effects) : [];
    if (isPlainObject(actor.prototypeToken)) {
      base.prototypeToken = deepClone(actor.prototypeToken);
    }
    if (rs === 'pf1e' && base.system.identity?.className) {
      base.title = `${base.system.identity.className}${base.system.identity.level ? ' Lv.' + base.system.identity.level : ''}`;
    } else if (rs === 'coc7e' && base.system.identity?.occupation) {
      base.title = base.system.identity.occupation;
    } else if (rs === 'infinite-horror') {
      const f = getActiveIhForm(base.system);
      base.title = f?.identity?.race || f?.formName || f?.name || '';
    }
    return base;
  }
  if (envelope.kind === 'compendium-pack' && Array.isArray(envelope.items)) {
    const rs = normalizeRulesetId(envelope.rulesetId);
    const category = String(envelope.category || 'actors').trim();
    const rawItems = category === 'mixed' || !['actors', 'monsters'].includes(category)
      ? envelope.items.filter(isActorLikeItem)
      : envelope.items;
    const cards = rawItems.map(actor => importActorEnvelope({
      schemaVersion: 1,
      kind: 'actor-card',
      rulesetId: rs,
      actor,
    }, fallbackOwnerId));
    return cards;
  }
  // Legacy qiyu.rpg.card.v1 fallback
  const src = envelope.card && typeof envelope.card === 'object' ? envelope.card : envelope;
  if (!String(src?.name || '').trim()) throw new Error('无效的角色卡 JSON：缺少角色名称 name');
  return normalizeCardRecord(src, fallbackOwnerId);
}

export function parseExchangeJson(jsonText, fallbackOwnerId = 'user') {
  const parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  if (!isPlainObject(parsed)) throw new Error('无效的交换格式 JSON');
  if (parsed.kind === 'dice-preset') {
    return {
      kind: 'dice-preset',
      schemaVersion: parsed.schemaVersion ?? 1,
      preset: importDicePresetEnvelope(parsed),
    };
  }
  if (parsed.kind === 'compendium-pack' && Array.isArray(parsed.items)) {
    const category = String(parsed.category || 'actors').trim();
    const rulesetId = normalizeRulesetId(parsed.rulesetId);
    const cards = importActorEnvelope(parsed, fallbackOwnerId);
    return {
      kind: 'compendium-pack',
      schemaVersion: parsed.schemaVersion ?? 1,
      rulesetId,
      category,
      packId: String(parsed.packId || '').trim(),
      name: String(parsed.name || parsed.packId || '').trim(),
      version: String(parsed.version || '1.0.0').trim(),
      items: deepClone(parsed.items),
      cards: Array.isArray(cards) ? cards : [],
    };
  }
  const res = importActorEnvelope(parsed, fallbackOwnerId);
  const cards = Array.isArray(res) ? res : [res];
  return {
    kind: 'actor-card',
    schemaVersion: parsed.schemaVersion ?? 1,
    rulesetId: normalizeRulesetId(parsed.rulesetId || cards[0]?.ruleset),
    card: cards[0],
    cards,
  };
}

export function importCardJson(jsonText, fallbackOwnerId = 'user') {
  const parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  const res = importActorEnvelope(parsed, fallbackOwnerId);
  return Array.isArray(res) ? res[0] : res;
}

export function importCardsFromJson(jsonText, fallbackOwnerId = 'user') {
  const parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  const res = importActorEnvelope(parsed, fallbackOwnerId);
  return Array.isArray(res) ? res : [res];
}

export function rollLocalDice(inputExpr, rng = Math.random) {
  const raw = String(inputExpr || '').trim().replace(/^\.r\s*/i, '');
  if (!raw) return { ok: false, expr: '', error: '请输入掷骰表达式（如 1d100、1d20+4、5d10）' };
  const match = /^(\d{0,3})d(\d{1,5})([+-]\d{1,5})?(?:\s+(.*))?$/i.exec(raw);
  if (!match) return { ok: false, expr: raw, error: '不支持的掷骰格式：' + raw };
  const count = match[1] ? Number(match[1]) : 1;
  const sides = Number(match[2]);
  const modifier = match[3] ? Number(match[3]) : 0;
  const reason = (match[4] || '').trim();
  if (!Number.isInteger(count) || count < 1 || count > 100) return { ok: false, expr: raw, error: '骰子数量需在 1 ~ 100 之间' };
  if (!Number.isInteger(sides) || sides < 2 || sides > 10000) return { ok: false, expr: raw, error: '骰子面数需在 2 ~ 10000 之间' };
  const rolls = [];
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const v = Math.floor(rng() * sides) + 1;
    rolls.push(v);
    sum += v;
  }
  const total = sum + modifier;
  const modText = modifier > 0 ? '+' + modifier : modifier < 0 ? String(modifier) : '';
  const normalized = `${count}d${sides}${modText}`;
  const detail = rolls.length <= 12 ? `[${rolls.join(', ')}]` : `[共${rolls.length}骰]`;
  const reasonTag = reason ? `（${reason}）` : '';
  return { ok: true, expr: raw, normalized, count, sides, modifier, rolls, total, reason, summary: `${normalized} = ${detail}${modText} → ${total}${reasonTag}` };
}

export function extractSpeakerPrefix(text) {
  const s = String(text || '');
  const m = /^\s*(?:\[([^\]\r\n]{1,36})\]|【([^】\r\n]{1,36})】)\s*/.exec(s);
  if (!m) return { speakerName: '', body: s };
  return { speakerName: (m[1] || m[2] || '').trim(), body: s.slice(m[0].length) };
}

export function parseRpgText(text) {
  const input = String(text ?? '');
  if (!input) return [];
  const tokenRe = /(?:^|(?<=\s))\.r\s+\d{0,3}d\d{1,5}(?:[+-]\d{1,5})?(?:[^\n“”"（）()#]*)?|“[^”\n]*”|"[^"\n]*"|（[^）\n]*）|\([^)\n]*\)|#(?:(?!\s+\.r\s+\d*d\d)[^\n“”"（）()])+/gi;
  const segments = [];
  let cursor = 0;
  const pushNarration = chunk => {
    if (!chunk) return;
    const trimmed = chunk.replace(/^[ \t]+|[ \t]+$/g, '');
    if (!trimmed) return;
    segments.push({ type: 'narration', text: trimmed, raw: chunk });
  };
  for (const m of input.matchAll(tokenRe)) {
    const start = m.index;
    const raw = m[0];
    if (start > cursor) pushNarration(input.slice(cursor, start));
    if (/^\.r\s+/i.test(raw)) {
      const expr = raw.replace(/^\.r\s+/i, '').trim();
      segments.push({ type: 'dice', expr, text: '.r ' + expr, raw: raw.trim() });
    } else if (raw.startsWith('#')) {
      const actionText = raw.slice(1).trim();
      if (actionText) segments.push({ type: 'action', text: actionText, raw });
    } else if ((raw.startsWith('“') && raw.endsWith('”')) || (raw.startsWith('"') && raw.endsWith('"'))) {
      segments.push({ type: 'dialogue', text: raw.slice(1, -1), raw });
    } else if ((raw.startsWith('（') && raw.endsWith('）')) || (raw.startsWith('(') && raw.endsWith(')'))) {
      segments.push({ type: 'ooc', text: raw.slice(1, -1), raw });
    } else {
      pushNarration(raw);
    }
    cursor = start + raw.length;
  }
  if (cursor < input.length) pushNarration(input.slice(cursor));
  return segments;
}

export function formatLogMarkdown(entries, { hideOoc = false, title = '', subtitle = '' } = {}) {
  const lines = [];
  if (title) lines.push(`# ${title}`);
  if (subtitle) lines.push(`> ${subtitle}`);
  if (lines.length) lines.push('');
  for (const entry of entries || []) {
    const segments = parseRpgText(entry.text || '');
    const filtered = hideOoc ? segments.filter(s => s.type !== 'ooc') : segments;
    if (!filtered.length) continue;
    const parts = filtered.map(seg => {
      if (seg.type === 'action') return `*${seg.text}*`;
      if (seg.type === 'dialogue') return `“${seg.text}”`;
      if (seg.type === 'ooc') return `（${seg.text}）`;
      if (seg.type === 'dice') return `\`${seg.text}\``;
      return seg.text;
    });
    const speaker = entry.speaker || '旁白';
    if (entry.camp === 'narration' || speaker.includes('旁白')) lines.push(`> ${parts.join(' ')}`);
    else lines.push(`**${speaker}**：${parts.join(' ')}`);
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

export const DEFAULT_RPGMAP_MCP_ENDPOINT = 'http://127.0.0.1:30000/mcp';

export const RULESET_DICE_PRESETS = Object.freeze({
  'infinite-horror': Object.freeze({
    isDicePool: true,
    defaultExpr: '',
    defaultMode: 'infinite-horror',
    placeholder: '输入 DP 数值或 Xd10（如 8 / DP8 侦察 / 10d10x10 爆骰）',
    quickRolls: Object.freeze([
      Object.freeze({ label: 'DP 4 (4d10)', expr: '4d10', mode: 'infinite-horror' }),
      Object.freeze({ label: 'DP 6 (6d10)', expr: '6d10', mode: 'infinite-horror' }),
      Object.freeze({ label: 'DP 8 (8d10)', expr: '8d10', mode: 'infinite-horror' }),
      Object.freeze({ label: 'DP 10 (10d10)', expr: '10d10', mode: 'infinite-horror' }),
    ]),
  }),
  pf1e: Object.freeze({
    isDicePool: false,
    defaultExpr: '1d20+5',
    defaultMode: 'high-roll',
    placeholder: '自定义掷骰（默认 1d20+5 · PF1e 检定，如 1d20+8 攻击、2d6+4 伤害）',
    quickRolls: Object.freeze([
      Object.freeze({ label: '1d20+5 (默认)', expr: '1d20+5', mode: 'high-roll' }),
      Object.freeze({ label: '1d20', expr: '1d20', mode: 'high-roll' }),
      Object.freeze({ label: '2d6+4 (伤害)', expr: '2d6+4', mode: 'raw' }),
      Object.freeze({ label: '1d8+3', expr: '1d8+3', mode: 'raw' }),
    ]),
  }),
  coc7e: Object.freeze({
    isDicePool: false,
    defaultExpr: '1d100',
    defaultMode: 'low-roll',
    placeholder: '自定义掷骰（默认 1d100 · CoC 7e 技能检定，如 1d10 理智损失）',
    quickRolls: Object.freeze([
      Object.freeze({ label: '1d100 (默认)', expr: '1d100', mode: 'low-roll' }),
      Object.freeze({ label: '1d10 (理智)', expr: '1d10', mode: 'raw' }),
      Object.freeze({ label: '1d6+1d4', expr: '1d6+1d4', mode: 'raw' }),
      Object.freeze({ label: '1d3', expr: '1d3', mode: 'raw' }),
    ]),
  }),
});

export function getRulesetDicePreset(rulesetId) {
  const rs = normalizeRulesetId(rulesetId);
  return RULESET_DICE_PRESETS[rs] || RULESET_DICE_PRESETS.pf1e;
}

export function resolveRpgDiceExpression(raw, rulesetId = '') {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (normalizeRulesetId(rulesetId) === 'infinite-horror') {
    // Allow entering bare DP count or "DP 8 侦察" -> "8d10 侦察"
    const m = text.match(/^(?:dp\s*)?(\d{1,3})(?:\s+([\s\S]+))?$/i);
    if (m) {
      const dp = Math.max(1, Math.min(100, Number(m[1])));
      const reason = (m[2] || '').trim();
      return reason ? `${dp}d10 ${reason}` : `${dp}d10`;
    }
  }
  return text;
}

export function getQuickRollsForActor(rulesetId, card = null) {
  const rs = normalizeRulesetId(rulesetId);
  const preset = getRulesetDicePreset(rs);
  if (rs === 'infinite-horror' && card && normalizeRulesetId(card.ruleset) === 'infinite-horror') {
    const statButtons = getCardStats(card)
      .filter(s => Number.isFinite(Number(s.value)) && Number(s.value) > 0)
      .slice(0, 6)
      .map(s => {
        const dp = Math.max(1, Math.min(100, Math.round(Number(s.value))));
        return {
          label: `${s.label} DP ${dp} (${dp}d10)`,
          expr: `${dp}d10 ${s.label}`,
          mode: 'infinite-horror',
        };
      });
    if (statButtons.length) return statButtons;
  }
  return preset.quickRolls || [];
}

export function getActiveCampaign(data) {
  const list = Array.isArray(data?.campaigns) ? data.campaigns : [];
  if (!list.length) return null;
  return list.find(c => c.id === data?.session?.campaignId) || list[0];
}

export function getCardsForCampaign(data, campaign = getActiveCampaign(data)) {
  const cards = Array.isArray(data?.cards) ? data.cards : [];
  if (!campaign?.ruleset) return cards;
  const rs = normalizeRulesetId(campaign.ruleset);
  return cards.filter(c => normalizeRulesetId(c.ruleset) === rs);
}

export function switchActiveCampaign(data, campaignId) {
  if (!data || !Array.isArray(data.campaigns)) return null;
  const target = data.campaigns.find(c => c.id === campaignId);
  if (!target) return null;
  data.session = data.session || {};
  data.session.campaignId = target.id;
  const rsCards = getCardsForCampaign(data, target);
  const inSessionCards = rsCards.filter(c => c.inSession);
  const roster = inSessionCards.length ? inSessionCards : rsCards;
  data.session.initiative = roster.map((c, idx) => ({
    cardId: c.id,
    score: Number(c.combatStats?.initiative ?? c.system?.combat?.initiative ?? (15 - idx)) || 10,
  }));
  data.session.activeTurnIndex = 0;
  data.session.activeSpeakerCardId = roster[0]?.id || '';
  return target;
}

export function createCampaign(data, { title, ruleset = 'pf1e', type = 'long', gmOwnerId = 'user', universeId = '' } = {}) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('请输入团名称');
  const rs = normalizeRulesetId(ruleset);
  const camp = {
    id: 'camp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
    title: cleanTitle,
    type: type === 'short' ? 'short' : 'long',
    ruleset: rs,
    gmOwnerId: gmOwnerId || 'user',
    universeId: universeId || '',
    linkUniverse: Boolean(universeId),
    prepDocs: [],
    chapters: [],
  };
  data.campaigns = Array.isArray(data.campaigns) ? data.campaigns : [];
  data.campaigns.push(camp);
  switchActiveCampaign(data, camp.id);
  return camp;
}

export function inferRpgmapRollMode({ ruleset = '', mode = '', target, expression = '' } = {}) {
  const valid = new Set(['auto', 'raw', 'high-roll', 'low-roll', 'infinite-horror']);
  if (valid.has(mode)) return mode;
  const rs = normalizeRulesetId(ruleset);
  if (ruleset && rs === 'infinite-horror') return 'infinite-horror';
  if (ruleset && rs === 'coc7e') return 'low-roll';
  if (ruleset && rs === 'pf1e') {
    if (target !== undefined && target !== null && target !== '') return 'high-roll';
    if (!expression || /d20\b/i.test(String(expression))) return 'high-roll';
    return 'auto';
  }
  return 'auto';
}

export function parseRollCommand(inputExpr) {
  const raw = String(inputExpr || '').trim().replace(/^\.r\s*/i, '');
  if (!raw) return { expression: '', reason: '' };
  const match = /^(\d{0,3}d\d{1,5}(?:[+-]\d{1,5})?)(?:\s+(.*))?$/i.exec(raw);
  if (!match) return { expression: raw, reason: '' };
  return { expression: match[1].toLowerCase(), reason: (match[2] || '').trim() };
}

function nowHhmm() {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

export function createRpgAdapter(getData, saveData, options = {}) {
  const { request, client, timeoutMs = 3000 } = options;

  function ensureMcpFields(d) {
    if (!d.session.mcpEndpoint || d.session.mcpEndpoint === 'ws://127.0.0.1:8765/rpgmap') {
      d.session.mcpEndpoint = DEFAULT_RPGMAP_MCP_ENDPOINT;
    }
    if (typeof d.session.mcpSecret !== 'string') d.session.mcpSecret = '';
    if (d.session.syncDiceToRpgmap === undefined) d.session.syncDiceToRpgmap = true;
    if (!d.session.mcpStatus || typeof d.session.mcpStatus !== 'object') {
      d.session.mcpStatus = {
        connected: false,
        worldId: '',
        readOnly: false,
        worldInitialized: false,
        toolCount: 0,
        tools: [],
        version: '',
        transport: 'streamable-http',
        lastCheckedAt: '',
        error: '',
      };
    }
    return d.session;
  }

  function recordReceipt(d, receipt) {
    d.session.recentReceipts = Array.isArray(d.session.recentReceipts) ? d.session.recentReceipts : [];
    d.session.recentReceipts.unshift({
      id: 'rc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
      createdAt: nowHhmm(),
      ...receipt,
    });
    if (d.session.recentReceipts.length > 30) d.session.recentReceipts.length = 30;
    saveData(d);
  }

  async function invokeBridge(operation, args) {
    const s = ensureMcpFields(getData());
    if (client) {
      if (operation === 'ping') return client.ping();
      if (operation === 'initialize') return client.initialize(args);
      if (operation === 'listTools') return client.listTools();
      if (operation === 'callTool') return client.callTool(args?.name, args?.arguments ?? args?.args ?? {});
      if (operation === 'getMapState') return client.getMapState(args);
      if (operation === 'rollDice') return client.rollDice(args);
    }
    if (typeof request === 'function') {
      return request('rpgmap', operation, {
        endpoint: s.mcpEndpoint,
        secret: s.mcpSecret,
        timeoutMs,
        args,
      });
    }
    return { ok: false, error: '当前环境未启用 RPGmap MCP 传输通道' };
  }

  return {
    getStatus() {
      const s = ensureMcpFields(getData());
      const ms = s.mcpStatus;
      const connected = Boolean(ms?.connected);
      return {
        mode: s.mode || 'offline',
        connected,
        endpoint: s.mcpEndpoint || DEFAULT_RPGMAP_MCP_ENDPOINT,
        secret: s.mcpSecret || '',
        syncDiceToRpgmap: Boolean(s.syncDiceToRpgmap),
        worldId: ms?.worldId || '',
        readOnly: Boolean(ms?.readOnly),
        worldInitialized: Boolean(ms?.worldInitialized),
        toolCount: Number(ms?.toolCount || 0),
        tools: Array.isArray(ms?.tools) ? ms.tools : [],
        version: ms?.version || '',
        transport: ms?.transport || 'streamable-http',
        lastCheckedAt: ms?.lastCheckedAt || '',
        error: ms?.error || '',
        errorKind: ms?.errorKind || '',
        discoveryTier: ms?.discoveryTier || '',
        discoveryStatus: ms?.discoveryStatus || '',
        discoveryMessage: ms?.discoveryMessage || '',
        canLaunch: Boolean(ms?.canLaunch),
        exePath: ms?.exePath || '',
        label: connected ? '已连接 RPGmap' : (s.mode === 'demo' ? '演示预览' : '未连接'),
      };
    },
    setMode(mode) {
      const d = getData();
      d.session.mode = mode === 'demo' ? 'demo' : 'offline';
      saveData(d);
      return this.getStatus();
    },
    setEndpoint(endpoint) {
      return this.setConfig({ endpoint });
    },
    setSecret(secret) {
      return this.setConfig({ secret });
    },
    setSyncDice(enabled) {
      return this.setConfig({ syncDiceToRpgmap: Boolean(enabled) });
    },
    setConfig({ endpoint, secret, syncDiceToRpgmap } = {}) {
      const d = getData();
      const s = ensureMcpFields(d);
      if (endpoint !== undefined) {
        const nextEndpoint = String(endpoint || '').trim() || DEFAULT_RPGMAP_MCP_ENDPOINT;
        s.mcpEndpointCustom = nextEndpoint !== DEFAULT_RPGMAP_MCP_ENDPOINT;
        if (nextEndpoint !== s.mcpEndpoint) {
          s.mcpEndpoint = nextEndpoint;
          s.mcpStatus.connected = false;
        }
      }
      if (secret !== undefined) {
        const nextSecret = String(secret || '').trim();
        if (s.mcpSecret !== nextSecret) s.mcpStatus.connected = false;
        s.mcpSecret = nextSecret;
      }
      if (syncDiceToRpgmap !== undefined) {
        s.syncDiceToRpgmap = Boolean(syncDiceToRpgmap);
      }
      saveData(d);
      return this.getStatus();
    },
    async testConnection() {
      const d = getData();
      const s = ensureMcpFields(d);
      const checkedAt = nowHhmm();
      let res;
      try {
        res = await invokeBridge('ping');
      } catch (err) {
        res = { ok: false, error: err?.message || '连接 RPGmap 失败' };
      }
      if (res?.ok) {
        s.mcpStatus = {
          connected: true,
          worldId: res.worldId ?? '',
          readOnly: Boolean(res.readOnly),
          worldInitialized: Boolean(res.worldInitialized),
          toolCount: Number(res.toolCount ?? (Array.isArray(res.tools) ? res.tools.length : 0)),
          tools: Array.isArray(res.tools) ? res.tools : [],
          version: res.version || '',
          transport: res.transport || 'streamable-http',
          lastCheckedAt: checkedAt,
          error: '',
          errorKind: '',
        };
        if (res.endpoint) s.mcpEndpoint = res.endpoint;
      } else {
        s.mcpStatus = {
          ...s.mcpStatus,
          connected: false,
          lastCheckedAt: checkedAt,
          error: res?.error || '连接 RPGmap 失败',
          errorKind: res?.errorKind || '',
        };
      }
      saveData(d);
      return {
        ...res,
        status: this.getStatus(),
        message: res?.ok
          ? `已连接 RPGmap（worldId: ${s.mcpStatus.worldId || '未初始化'} · ${s.mcpStatus.readOnly ? '只读' : '可写'} · ${s.mcpStatus.toolCount} 个工具）`
          : `RPGmap 连接失败：${s.mcpStatus.error}`,
      };
    },
    async discover(opts = {}) {
      const d = getData();
      const s = ensureMcpFields(d);
      const checkedAt = nowHhmm();
      let res;
      try {
        res = await invokeBridge('discover', {
          secret: s.mcpSecret,
          fallbackEndpoint: s.mcpEndpoint || DEFAULT_RPGMAP_MCP_ENDPOINT,
          ...opts,
        });
      } catch (err) {
        res = { ok: false, tier: 'L3', status: 'manual-required', error: err?.message || '自动发现失败' };
      }
      if (res?.ok) {
        s.mcpEndpoint = res.endpoint || s.mcpEndpoint;
        s.mcpStatus = {
          ...s.mcpStatus,
          connected: true,
          worldId: res.worldId ?? '',
          readOnly: Boolean(res.readOnly),
          worldInitialized: Boolean(res.worldInitialized),
          toolCount: Number(res.toolCount ?? (Array.isArray(res.tools) ? res.tools.length : 0)),
          tools: Array.isArray(res.tools) ? res.tools : [],
          version: res.version || '',
          transport: 'streamable-http',
          discoveryTier: res.tier || 'L1',
          discoveryStatus: res.status || 'connected',
          discoveryMessage: res.message || '已自动发现运行中的 RPGmap',
          canLaunch: false,
          exePath: res.exePath || s.mcpStatus?.exePath || '',
          lastCheckedAt: checkedAt,
          error: '',
          errorKind: '',
        };
      } else {
        s.mcpStatus = {
          ...s.mcpStatus,
          connected: false,
          discoveryTier: res?.tier || 'L3',
          discoveryStatus: res?.status || 'manual-required',
          discoveryMessage: res?.message || res?.error || '未检测到运行中的 RPGmap',
          canLaunch: Boolean(res?.canLaunch),
          exePath: res?.exePath || s.mcpStatus?.exePath || '',
          lastCheckedAt: checkedAt,
          error: res?.error || '',
        };
      }
      saveData(d);
      return { ...res, status: this.getStatus() };
    },
    async launchAndConnect(opts = {}) {
      const d = getData();
      const s = ensureMcpFields(d);
      const checkedAt = nowHhmm();
      let res;
      try {
        res = await invokeBridge('launchAndConnect', {
          exePath: opts.exePath || s.mcpStatus?.exePath || '',
          secret: s.mcpSecret,
          fallbackEndpoint: s.mcpEndpoint || DEFAULT_RPGMAP_MCP_ENDPOINT,
          ...opts,
        });
      } catch (err) {
        res = { ok: false, tier: 'L2', status: 'launch-failed', error: err?.message || '启动 RPGmap 失败' };
      }
      if (res?.ok) {
        s.mcpEndpoint = res.endpoint || s.mcpEndpoint;
        s.mcpStatus = {
          ...s.mcpStatus,
          connected: true,
          worldId: res.worldId ?? '',
          readOnly: Boolean(res.readOnly),
          worldInitialized: Boolean(res.worldInitialized),
          toolCount: Number(res.toolCount ?? (Array.isArray(res.tools) ? res.tools.length : 0)),
          tools: Array.isArray(res.tools) ? res.tools : [],
          version: res.version || '',
          discoveryTier: res.tier || 'L1',
          discoveryStatus: 'connected',
          discoveryMessage: res.message || '已启动 RPGmap 并成功握手连接',
          canLaunch: false,
          exePath: res.exePath || s.mcpStatus?.exePath || '',
          lastCheckedAt: checkedAt,
          error: '',
        };
      } else {
        s.mcpStatus = {
          ...s.mcpStatus,
          connected: false,
          discoveryTier: res?.tier || 'L2',
          discoveryStatus: res?.status || 'launch-failed',
          discoveryMessage: res?.error || '启动 RPGmap 失败',
          exePath: res?.exePath || s.mcpStatus?.exePath || '',
          lastCheckedAt: checkedAt,
          error: res?.error || '启动 RPGmap 失败',
        };
      }
      saveData(d);
      return { ...res, status: this.getStatus() };
    },
    async connect() {
      return this.testConnection();
    },
    async disconnect() {
      const d = getData();
      const s = ensureMcpFields(d);
      if (typeof request === 'function') await invokeBridge('disconnect');
      s.mcpStatus = { connected: false, toolCount: 0, tools: [], error: '' };
      saveData(d);
      return { ok: true, status: this.getStatus() };
    },
    async getMapState(args = {}) {
      try {
        return await invokeBridge('getMapState', args);
      } catch (err) {
        return { ok: false, error: err?.message || '读取 RPGmap 地图态势失败' };
      }
    },
    roll(expr, actor = '系统') {
      const res = rollLocalDice(expr);
      if (!res.ok) return res;
      const d = getData();
      recordReceipt(d, { actor, expr: res.normalized, summary: res.summary, source: 'local' });
      return { ...res, source: 'local', fallback: false };
    },
    async rollAsync(expr, actor = '系统', rollOptions = {}) {
      const d = getData();
      const s = ensureMcpFields(d);
      const activeCamp = getActiveCampaign(d);
      const effectiveRuleset = rollOptions.ruleset || activeCamp?.ruleset || '';
      const resolvedExpr = resolveRpgDiceExpression(expr, effectiveRuleset);
      const parsed = parseRollCommand(resolvedExpr);
      const expression = rollOptions.expression || parsed.expression || resolvedExpr;
      const label = rollOptions.label || (parsed.reason ? `${actor} · ${parsed.reason}` : actor);
      const canRemote = Boolean(s.mcpStatus?.connected && s.syncDiceToRpgmap && (client || typeof request === 'function'));

      if (canRemote && expression) {
        const mode = inferRpgmapRollMode({
          ruleset: effectiveRuleset,
          mode: rollOptions.mode,
          target: rollOptions.target,
          expression,
        });
        const args = {
          expression,
          mode,
          label,
          postToChat: rollOptions.postToChat !== false,
        };
        if (rollOptions.target !== undefined && rollOptions.target !== null && rollOptions.target !== '') args.target = Number(rollOptions.target);
        if (rollOptions.threshold !== undefined && rollOptions.threshold !== null && rollOptions.threshold !== '') args.threshold = Number(rollOptions.threshold);
        if (rollOptions.explodeOnTen !== undefined) args.explodeOnTen = Boolean(rollOptions.explodeOnTen);
        if (rollOptions.extraSuccessOnTen !== undefined) args.extraSuccessOnTen = Boolean(rollOptions.extraSuccessOnTen);
        if (rollOptions.blind !== undefined) {
          args.blind = Boolean(rollOptions.blind);
          if (args.blind && !rollOptions.visibility) args.visibility = 'blind';
        }
        if (rollOptions.visibility) args.visibility = String(rollOptions.visibility);

        let remote;
        try {
          remote = await invokeBridge('rollDice', args);
        } catch (err) {
          remote = { ok: false, error: err?.message || 'RPGmap 掷骰通信异常' };
        }
        if (remote?.ok) {
          recordReceipt(d, {
            actor,
            expr: remote.expression || expression,
            summary: remote.summary,
            source: 'rpgmap',
            postedToChat: Boolean(remote.postedToChat),
            ...(args.blind ? { blind: true } : {}),
          });
          return {
            ...remote,
            ok: true,
            source: 'rpgmap',
            fallback: false,
            ...(args.blind ? { blind: true } : {}),
          };
        }
        const localFallback = rollLocalDice(resolvedExpr);
        if (!localFallback.ok) {
          return { ok: false, error: remote?.error || localFallback.error, fallback: true };
        }
        const reason = remote?.error || '连接超时或不可达';
        recordReceipt(d, {
          actor,
          expr: localFallback.normalized,
          summary: `${localFallback.summary}（RPGmap 不可达，已回退本地）`,
          source: 'local-fallback',
          fallbackReason: reason,
        });
        return {
          ...localFallback,
          source: 'local',
          fallback: true,
          fallbackReason: reason,
        };
      }

      return this.roll(resolvedExpr, actor);
    },
  };
}
