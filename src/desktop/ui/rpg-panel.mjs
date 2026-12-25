import {
  CAMPS,
  DEFAULT_RPGMAP_MCP_ENDPOINT,
  INVENTORY_CATEGORIES,
  RULESETS,
  addCardForm,
  addCustomResourcePool,
  adjustCardResource,
  computeDerivedStats,
  createBlankCard,
  createCampaign,
  createRpgAdapter,
  ensureGrowthTracks,
  exportCardJson,
  exportCompendiumPackEnvelope,
  exportDicePresetJson,
  extractSpeakerPrefix,
  formatLogMarkdown,
  getActiveCampaign,
  getActiveFormMeta,
  getActiveIhForm,
  getCardDicePresetId,
  getCardForms,
  getCardResources,
  getCardStats,
  getCardsForCampaign,
  getEffectivePrepDocs,
  getInfiniteHorrorOverview,
  getQuickRollsForActor,
  getRulesetDicePreset,
  getRulesetSchema,
  getUserDisplayName,
  hydrateRpgStateFromHost,
  importCardsFromJson,
  importDicePresetJson,
  loadRpgState,
  parseExchangeJson,
  parseRpgText,
  persistRpgStateToHost,
  pfAbilityMod,
  removeCardForm,
  removeCustomResourcePool,
  removeDicePreset,
  resetRpgState,
  resolveRpgDiceExpression,
  rollLocalDice,
  saveRpgState,
  setCardDicePresetId,
  switchActiveCampaign,
  switchCardForm,
  upsertDicePreset,
  useInventoryItem,
} from './rpg-store.mjs';
import { createRpgHostClient } from './rpg-host-client.mjs';
import { importExcelActorCard } from './rpg-xlsx.mjs';
import { icon, landscape } from './terminal-icons.mjs';

let uiState = {
  tab: 'cards', // 'cards' | 'prep' | 'bookshelf' | 'session'
  memberFilter: 'all',
  selectedCardId: '',
  detailTab: 'overview', // 'overview' | 'skills' | 'actions' | 'inventory' | 'features' | 'growth' | 'status'
  invCatFilter: 'all',
  prepScope: 'campaign', // 'universe' | 'campaign'
  selectedUniverseId: '',
  selectedCampaignId: '',
  selectedDocId: '',
  selectedChapterId: '',
  sessionCampFilter: 'all',
  collapsedRulesets: {},
  collapsedCamps: { 'infinite-horror:enemy': true },
};

function getCardBackground(c) {
  if (!c?.system) return '';
  if (c.ruleset === 'infinite-horror') return getActiveIhForm(c.system)?.identity?.background || '';
  return c.system.identity?.background || '';
}

function setCardBackground(c, text) {
  if (!c?.system) return;
  if (c.ruleset === 'infinite-horror') {
    const f = getActiveIhForm(c.system);
    if (f) { f.identity = f.identity || {}; f.identity.background = text; }
  } else {
    c.system.identity = c.system.identity || {};
    c.system.identity.background = text;
  }
}

function renderRadarSvg(stats, onClickVertex) {
  const ns = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs = {}) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  };
  const n = Math.max(3, stats.length);
  const cx = 120, cy = 112, r = 74;
  const svg = mk('svg', { viewBox: '0 0 240 224', class: 'rpgRadarSvg', role: 'img', 'aria-label': '属性雷达图' });
  const pt = (idx, ratio) => {
    const angle = (-Math.PI / 2) + (idx * 2 * Math.PI / n);
    return [cx + Math.cos(angle) * r * ratio, cy + Math.sin(angle) * r * ratio];
  };
  // Concentric N-gon rings
  for (const ring of [0.33, 0.66, 1]) {
    const pts = Array.from({ length: n }, (_, i) => pt(i, ring).map(x => x.toFixed(1)).join(',')).join(' ');
    svg.append(mk('polygon', { points: pts, class: 'rpgRadarRing' }));
  }
  // Spokes
  for (let i = 0; i < n; i++) {
    const [x, y] = pt(i, 1);
    svg.append(mk('line', { x1: cx, y1: cy, x2: x.toFixed(1), y2: y.toFixed(1), class: 'rpgRadarSpoke' }));
  }
  // Data polygon
  const dataPts = stats.map((st, i) => {
    const ratio = Math.max(0.12, Math.min(1, Number(st.value || 0) / Math.max(1, Number(st.max || 20))));
    return pt(i, ratio).map(x => x.toFixed(1)).join(',');
  }).join(' ');
  svg.append(mk('polygon', { points: dataPts, class: 'rpgRadarFill' }));
  // Interactive vertices & labels
  stats.forEach((st, i) => {
    const ratio = Math.max(0.12, Math.min(1, Number(st.value || 0) / Math.max(1, Number(st.max || 20))));
    const [vx, vy] = pt(i, ratio);
    const [lx, ly] = pt(i, 1.24);
    const g = mk('g', { class: 'rpgRadarVertex' });
    const tip = mk('title');
    const bonus = Number(st.bonusSuccess ?? st.legendary ?? 0);
    const extra = st.mod !== undefined
      ? `（调整值 ${st.mod >= 0 ? '+' : ''}${st.mod}）`
      : (bonus > 0 ? `（合计 ${st.value} / 传奇附加 +${bonus}）` : '');
    tip.textContent = `${st.fullLabel || st.label}：${st.value}${extra} — 点击快速检定`;
    g.append(tip, mk('circle', { cx: vx.toFixed(1), cy: vy.toFixed(1), r: 4.5, class: 'rpgRadarDot' }));
    const lbl = mk('text', { x: lx.toFixed(1), y: (ly + 3).toFixed(1), 'text-anchor': 'middle', class: 'rpgRadarLabel' });
    lbl.textContent = bonus > 0 ? `${st.label} ${st.value}+${bonus}` : `${st.label} ${st.value}`;
    g.append(lbl);
    g.onclick = () => onClickVertex?.(st);
    svg.append(g);
  });
  return svg;
}

function memberList(state, nameFn, data) {
  const list = [{ id: 'user', label: getUserDisplayName(data), isUser: true }];
  for (const p of state?.profiles || []) {
    list.push({ id: p.id, label: nameFn(p.id), isUser: false, profile: p });
  }
  return list;
}

function memberName(id, state, nameFn, data) {
  if (!id || id === 'user') return getUserDisplayName(data);
  return state?.profiles?.some(p => p.id === id) ? nameFn(id) : id;
}

function downloadText(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderPortraitNode(card, el, box, extraCls = '') {
  const wrap = box(`rpgAvatar camp-${card.camp || 'pc'} ${extraCls}`.trim());
  const avatarSrc = getActiveFormMeta(card)?.avatarDataUrl || card.avatarDataUrl;
  if (avatarSrc) {
    const img = el('img');
    img.src = avatarSrc;
    img.alt = card.name;
    wrap.append(img);
  } else {
    const initial = (card.name || '?').trim().slice(0, 1);
    wrap.append(el('span', initial));
  }
  return wrap;
}

function renderResourceBars(card, el, box, compact = false) {
  const resources = getCardResources(card);
  const wrap = box(compact ? 'rpgBars compact' : 'rpgBars');
  for (const r of resources) {
    const pct = Math.max(0, Math.min(100, Math.round((r.current / Math.max(1, r.max)) * 100)));
    const track = box('rpgBarTrack');
    const fill = box(`rpgBarFill tone-${r.color || 'teal'}`);
    fill.style.width = pct + '%';
    track.append(fill);
    wrap.append(box('rpgBarRow', el('span', r.label), track, el('b', `${r.current} / ${r.max}`)));
  }
  return wrap;
}

export function renderRpgRichBody(text, { pureStoryMode = false, el, box, isNarrationEntry = false } = {}) {
  const segments = parseRpgText(text);
  const visible = pureStoryMode ? segments.filter(s => s.type !== 'ooc') : segments;
  const frag = box(isNarrationEntry ? 'rpgRichBody isNarration' : 'rpgRichBody');
  if (!visible.length) {
    if (pureStoryMode && segments.some(s => s.type === 'ooc')) {
      frag.classList.add('isOocOnlyHidden');
    }
    return frag;
  }
  for (const seg of visible) {
    if (seg.type === 'action') {
      frag.append(box('rpgSegAction', '# ' + seg.text));
    } else if (seg.type === 'dialogue') {
      const span = el('span', `“${seg.text}”`);
      span.className = 'rpgSegDialogue';
      frag.append(span);
    } else if (seg.type === 'ooc') {
      frag.append(box('rpgSegOoc', `（${seg.text}）`));
    } else if (seg.type === 'dice') {
      const rolled = rollLocalDice(seg.expr);
      const label = rolled.ok ? `🎲 .r ${rolled.normalized} → ${rolled.total}${rolled.reason ? ' · ' + rolled.reason : ''}` : `🎲 ${seg.text}`;
      frag.append(box('rpgSegDice', label));
    } else {
      const p = el('span', seg.text);
      p.className = 'rpgSegNarration';
      frag.append(p);
    }
  }
  return frag;
}

export function openArchiveSessionModal(ctx, data, save, onDone) {
  const { el, row, info, btn, field, select, modal, notice, request } = ctx;
  const hostClient = createRpgHostClient(request);
  const camp = data.campaigns.find(c => c.id === data.session.campaignId) || data.campaigns[0];
  if (!camp) return notice('请先在备团资料中创建一个团');
  const nextChapNo = (camp.chapters?.length || 0) + 1;
  const titleInput = field('章节标题', `第 ${nextChapNo} 章 · 战局归档`);
  const activeCards = data.cards.filter(c => c.inSession && !c.gmOnlyLock);
  const publicReceipts = (data.session.recentReceipts || []).filter(r => !r.blind && r.visibility !== 'gm');
  const keyEventsDefault = publicReceipts.slice(0, 5).map(r => `${r.actor}：${r.summary}`).join('；') || `第 ${data.session.round} 轮战局推进完成`;
  const charChangesDefault = activeCards.map(c => `${c.name}（${getCardResources(c).slice(0, 2).map(r => `${r.label} ${r.current}/${r.max}`).join(' / ') || '状态正常'}）`).join('；');
  const lootDefault = activeCards.flatMap(c => (c.system?.inventory || []).slice(0, 2).map(it => it.name)).filter(Boolean).slice(0, 6).join('、') || '无新增战利品';
  const npcDefault = data.cards.filter(c => c.inSession && c.camp === 'npc' && !c.gmOnlyLock).map(c => c.name).join('、') || '暂无重要 NPC 关系变动';

  const keyEventsInput = field('关键事件', keyEventsDefault);
  const charChangesInput = field('角色成长与状态变化', charChangesDefault);
  const lootInput = field('战利品与资源变动', lootDefault);
  const npcInput = field('重要 NPC 关系变化', npcDefault);
  const summaryLines = [
    `团名：${camp.title}（${getRulesetSchema(camp.ruleset).shortName}）`,
    `轮次：第 ${data.session.round} 轮`,
    `入团角色：${activeCards.map(c => c.name).join('、') || '暂无'}`,
    `关键事件：${keyEventsDefault}`,
  ];
  const memInput = field('结团记忆正文预览（将写入本团专属隔离记忆房，不污染主日常记忆）', summaryLines.join('\n'), 'textarea');
  const campSel = select(data.campaigns.map(c => [c.id, c.title]), camp.id);

  const d = modal(
    '结团并写入专属隔离记忆房',
    info('将本次战局归档为团录新章节，并真实持久化至本团专属隔离记忆房（带时间戳、团 ID 与规则标签），绝不污染主日常记忆房。'),
    el('label', el('small', '归档目标团'), campSel),
    el('label', el('small', '新章节标题'), titleInput),
    el('label', el('small', '关键事件'), keyEventsInput),
    el('label', el('small', '角色成长 / 状态变化'), charChangesInput),
    el('label', el('small', '战利品'), lootInput),
    el('label', el('small', '重要 NPC 关系'), npcInput),
    el('label', el('small', '隔离记忆房写入预览'), memInput),
    row(
      btn('取消', () => d.close()),
      btn('确认结团并写入记忆', async () => {
        const targetCamp = data.campaigns.find(c => c.id === campSel.value) || camp;
        const no = (targetCamp.chapters?.length || 0) + 1;
        const today = new Date().toISOString().slice(0, 10);
        const entries = [
          {
            id: 'ent-' + Date.now().toString(36) + '-0',
            speaker: 'KP / 旁白',
            camp: 'narration',
            text: `本场战局于第 ${data.session.round} 轮结团归档。`,
            createdAt: today,
          },
          ...publicReceipts.slice(0, 6).reverse().map((r, idx) => ({
            id: 'ent-' + Date.now().toString(36) + '-' + (idx + 1),
            speaker: r.actor,
            camp: 'pc',
            text: `.r ${r.expr} （归档回执：${r.summary}）`,
            createdAt: r.createdAt || today,
          })),
        ];
        targetCamp.chapters = targetCamp.chapters || [];
        const newChap = {
          id: 'chap-' + Date.now().toString(36),
          chapterNo: no,
          sessionNo: no,
          title: titleInput.value.trim() || `第 ${no} 次跑团归档`,
          date: today,
          entries,
        };
        targetCamp.chapters.push(newChap);
        const summaryText = memInput.value.trim() || summaryLines.join('\n');
        let memoryWritten = false;
        if (data.session.switches.archiveMemory && summaryText) {
          const digest = `${today} 《${targetCamp.title}》${newChap.title}：${summaryText.split('\n')[0]}`;
          for (const c of data.cards.filter(x => x.inSession)) {
            c.memories = c.memories || [];
            c.memories.unshift(digest);
          }
          if (hostClient.available) {
            try {
              const memRes = await hostClient.memory.writeCampaignMemory({
                campaignId: targetCamp.id,
                campaignTitle: targetCamp.title,
                ruleset: targetCamp.ruleset,
                chapterTitle: newChap.title,
                round: data.session.round,
                summary: summaryText,
                sections: {
                  keyEvents: keyEventsInput.value.trim(),
                  characterChanges: charChangesInput.value.trim(),
                  loot: lootInput.value.trim(),
                  npcRelations: npcInput.value.trim(),
                },
                participants: activeCards.map(c => c.name),
              });
              memoryWritten = Boolean(memRes?.ok);
            } catch {
              memoryWritten = false;
            }
          }
        }
        data.session.running = false;
        save(data);
        d.close();
        notice(memoryWritten
          ? `已归档至《${targetCamp.title}》书架，并真实写入专属隔离记忆房`
          : `已归档至《${targetCamp.title}》书架，并更新参团履历`);
        onDone?.(newChap);
      }, 'primary')
    )
  );
}

export function renderRpgWorkbench(out, ctx) {
  const { state, rooms = [], el, box, row, card, title, info, btn, field, select, badge, heading, labeled, line, toggle, modal, ask, moreMenu, notice, name, face, request } = ctx;
  const hostClient = createRpgHostClient(request);
  let data = loadRpgState();
  const scope = () => [data.session.campaignId, data.session.boundRoomId, data.session.mcpEndpoint, data.session.mcpSecret];
  let toolScope = [];
  let allowedTools = [];
  function showToolSelection(names = []) {
    toolScope = scope();
    allowedTools = names;
  }
  const save = next => {
    data = saveRpgState(next || data);
    if (scope().some((value, i) => value !== toolScope[i])) showToolSelection();
    void persistRpgStateToHost(hostClient, data);
    return data;
  };
  const adapter = createRpgAdapter(() => data, save, { request });
  if (hostClient.available) {
    // Opening this view reads the local Bridge only. Discovery is a user action.
    void Promise.all([
      hydrateRpgStateFromHost(hostClient),
      hostClient.bridge.getCachedCapabilities().catch(() => null),
    ]).then(([res, cached]) => {
      if (!out.isConnected) return;
      if (res?.ok && res.state) data = res.state;
      if (!cached?.connected || cached.endpoint !== data.session.mcpEndpoint) {
        data.session.mcpStatus.connected = false;
        saveRpgState(data);
      } else {
        showToolSelection(cached.allowedTools);
      }
      repaint();
    });
  }
  let latestMapStateSummary = '';

  if (!uiState.selectedCardId || !data.cards.some(c => c.id === uiState.selectedCardId)) {
    uiState.selectedCardId = data.cards[0]?.id || '';
  }
  if (!uiState.selectedUniverseId || !data.universes.some(u => u.id === uiState.selectedUniverseId)) {
    uiState.selectedUniverseId = data.universes[0]?.id || '';
  }
  if (!uiState.selectedCampaignId || !data.campaigns.some(c => c.id === uiState.selectedCampaignId)) {
    uiState.selectedCampaignId = data.session.campaignId || data.campaigns[0]?.id || '';
  }
  const activeCampForChapter = data.campaigns.find(c => c.id === uiState.selectedCampaignId) || data.campaigns[0];
  if (!uiState.selectedChapterId || !data.campaigns.some(c => (c.chapters || []).some(ch => ch.id === uiState.selectedChapterId))) {
    uiState.selectedChapterId = activeCampForChapter?.chapters?.[0]?.id || '';
  }

  const root = box('rpgWorkbench');
  out.replaceChildren(root);

  function repaint() {
    root.replaceChildren();
    const topBar = buildTopBar();
    root.append(topBar);
    if (uiState.tab === 'cards') root.append(buildCardsTab());
    else if (uiState.tab === 'prep') root.append(buildPrepTab());
    else if (uiState.tab === 'bookshelf') root.append(buildBookshelfTab());
    else root.append(buildSessionTab());
  }

  function openCardEditor(existing = null) {
    const isNew = !existing;
    const members = memberList(state, name, data);
    const activeCamp = getActiveCampaign(data);
    const rulesetSel = select(Object.values(RULESETS).map(r => [r.id, r.name]), existing?.ruleset || activeCamp?.ruleset || 'infinite-horror');
    const campSel = select(Object.values(CAMPS).map(c => [c.id, c.label]), existing?.camp || 'pc');
    const ownerSel = select(members.map(m => [m.id, m.label]), existing?.ownerId || 'user');
    const currentDicePresetId = getCardDicePresetId(existing);
    const presetList = Array.isArray(data.dicePresets) ? data.dicePresets : [];
    const presetOptions = [
      ['', '默认（跟随 RPGmap 桌面设置）'],
      ...presetList.map(p => [p.id, `${p.name} (${p.id})`]),
      ...(currentDicePresetId && !presetList.some(p => p.id === currentDicePresetId)
        ? [[currentDicePresetId, `已绑定预设 (${currentDicePresetId})`]]
        : []),
    ];
    const dicePresetSel = select(presetOptions, currentDicePresetId);
    const dicePresetInput = field('或手动输入 RPGmap dicePresetId', currentDicePresetId);
    dicePresetSel.onchange = () => { dicePresetInput.value = dicePresetSel.value; };
    const nameInput = field('角色名称', existing?.name || '');
    const titleInput = field('角色定位或称号（选填）', existing?.title || '');
    const bgInput = field('背景设定与人物简介', getCardBackground(existing), 'textarea');
    const secretInput = field('隐秘备注（可设为仅控者/GM可见）', existing?.secretNote || '', 'textarea');
    const gmLockToggle = toggle('🔒 仅控者 / GM 可见', !!existing?.gmOnlyLock);
    const inSessionToggle = toggle('立即加入当前战局', existing ? !!existing.inSession : true);

    const d = modal(
      isNew ? '新建角色卡' : `编辑角色卡 · ${existing.name}`,
      row(labeled('角色名称', nameInput), labeled('定位/称号', titleInput)),
      row(labeled('规则模板', rulesetSel), labeled('阵营分类', campSel), labeled('归属成员', ownerSel)),
      row(labeled('专属 3D 骰子预设', dicePresetSel), labeled('自定义 dicePresetId', dicePresetInput)),
      labeled('背景设定', bgInput),
      labeled('隐秘备注', secretInput),
      row(gmLockToggle, inSessionToggle),
      row(
        btn('取消', () => d.close()),
        btn(isNew ? '创建角色卡' : '保存修改', () => {
          const nm = nameInput.value.trim();
          if (!nm) return notice('请输入角色名称');
          const chosenPresetId = dicePresetInput.value.trim() || dicePresetSel.value.trim();
          if (isNew) {
            const created = createBlankCard({
              name: nm,
              ownerId: ownerSel.value,
              camp: campSel.value,
              ruleset: rulesetSel.value,
            });
            created.title = titleInput.value.trim();
            setCardBackground(created, bgInput.value.trim());
            setCardDicePresetId(created, chosenPresetId);
            created.secretNote = secretInput.value.trim();
            created.gmOnlyLock = gmLockToggle.querySelector('input').checked;
            created.inSession = inSessionToggle.querySelector('input').checked;
            data.cards.unshift(created);
            uiState.selectedCardId = created.id;
            if (created.inSession && !data.session.initiative.some(i => i.cardId === created.id)) {
              data.session.initiative.push({ cardId: created.id, score: 10 });
            }
          } else {
            existing.name = nm;
            existing.title = titleInput.value.trim();
            existing.ownerId = ownerSel.value;
            existing.camp = campSel.value;
            if (existing.ruleset !== rulesetSel.value) {
              const fresh = createBlankCard({ name: nm, ownerId: ownerSel.value, camp: campSel.value, ruleset: rulesetSel.value });
              existing.ruleset = rulesetSel.value;
              existing.system = fresh.system;
            }
            setCardBackground(existing, bgInput.value.trim());
            setCardDicePresetId(existing, chosenPresetId);
            existing.secretNote = secretInput.value.trim();
            existing.gmOnlyLock = gmLockToggle.querySelector('input').checked;
            existing.inSession = inSessionToggle.querySelector('input').checked;
          }
          save(data);
          d.close();
          notice(isNew ? `已创建角色卡「${nm}」` : `已保存「${nm}」`);
          repaint();
        }, 'primary')
      )
    );
  }

  function openNewDocModal() {
    const titleIn = field('资料标题', '');
    const contentIn = field('资料内容（支持 Markdown 文本）', '', 'textarea');
    const gmToggle = toggle('🔒 仅本团 GM 可见', false);
    const d = modal(
      uiState.prepScope === 'universe' ? '新建大世界观资料' : '新建本团备团资料',
      labeled('标题', titleIn),
      labeled('正文内容', contentIn),
      gmToggle,
      row(
        btn('取消', () => d.close()),
        btn('保存资料', () => {
          const t = titleIn.value.trim();
          if (!t) return notice('请输入资料标题');
          const doc = {
            id: 'doc-' + Date.now().toString(36),
            title: t,
            content: contentIn.value,
            gmOnly: gmToggle.querySelector('input').checked,
          };
          if (uiState.prepScope === 'universe') {
            const univ = data.universes.find(u => u.id === uiState.selectedUniverseId) || data.universes[0];
            if (!univ) return notice('请先创建大世界观');
            univ.docs = univ.docs || [];
            univ.docs.unshift(doc);
          } else {
            const camp = data.campaigns.find(c => c.id === uiState.selectedCampaignId) || data.campaigns[0];
            if (!camp) return notice('请先创建团');
            camp.prepDocs = camp.prepDocs || [];
            camp.prepDocs.unshift(doc);
          }
          uiState.selectedDocId = doc.id;
          save(data);
          d.close();
          notice(`已新建资料「${t}」`);
          repaint();
        }, 'primary')
      )
    );
  }

  function openNewChapterModal(editTarget = null) {
    const isEdit = !!editTarget?.chapter;
    const today = new Date().toISOString().slice(0, 10);
    const defaultCamp = editTarget?.camp || data.campaigns.find(c => c.id === uiState.selectedCampaignId) || data.campaigns[0] || null;
    const targetOpts = [...data.campaigns.map(c => [c.id, `${c.title}（${c.type === 'long' ? '长团' : '短团'}）`]), ['__new__', '＋ 新建一部团录（长团 / 短团）']];
    const targetSel = select(targetOpts, defaultCamp ? defaultCamp.id : '__new__');
    const typeSel = select([['long', '长团（多章节连载）'], ['short', '短团（单次模组）']], defaultCamp?.type || 'long');
    const newTitleIn = field('输入团录名称', '');
    const rulesetSel = select(Object.values(RULESETS).map(r => [r.id, r.name]), defaultCamp?.ruleset || 'infinite-horror');
    const univSel = select([['', '不关联大世界观'], ...data.universes.map(u => [u.id, u.name])], defaultCamp?.universeId || '');
    const newBookFields = box('stack', labeled('新团录名称', newTitleIn), row(labeled('规则模板', rulesetSel), labeled('关联大世界观', univSel)));

    const initChapNo = isEdit ? Number(editTarget.chapter.chapterNo || 1) : ((defaultCamp?.chapters?.length || 0) + 1);
    const initSessNo = isEdit ? Number(editTarget.chapter.sessionNo || 1) : ((defaultCamp?.chapters?.length || 0) + 1);
    const chapNoIn = Object.assign(field('第几章', String(initChapNo)), { type: 'number', min: '1' });
    const sessNoIn = Object.assign(field('第几次', String(initSessNo)), { type: 'number', min: '1' });
    const dateIn = Object.assign(field('日期', isEdit ? (editTarget.chapter.date || today) : today), { type: 'date' });
    const titleIn = field('章节标题（可留空自动生成）', isEdit ? (editTarget.chapter.title || '') : `第 ${initChapNo} 章`);
    const bodyIn = field('人工补充剧情正文（可选，支持多行；行首可用 [角色名] 指定发言人，支持 #动作 “对话” （吐槽） .r 1d100）', '', 'textarea');

    const syncTarget = () => {
      const creatingNew = !isEdit && targetSel.value === '__new__';
      newBookFields.hidden = !creatingNew;
      if (!isEdit && !creatingNew) {
        const picked = data.campaigns.find(c => c.id === targetSel.value);
        if (picked) {
          typeSel.value = picked.type === 'long' ? 'long' : 'short';
          const next = (picked.chapters?.length || 0) + 1;
          chapNoIn.value = String(next);
          sessNoIn.value = String(next);
          if (/^第\s*\d+\s*章$/.test(titleIn.value.trim()) || !titleIn.value.trim()) titleIn.value = `第 ${next} 章`;
        }
      } else if (creatingNew) {
        chapNoIn.value = '1';
        sessNoIn.value = '1';
        if (/^第\s*\d+\s*章$/.test(titleIn.value.trim())) titleIn.value = '第 1 章';
      }
    };
    targetSel.onchange = syncTarget;
    if (isEdit) targetSel.disabled = true;
    syncTarget();

    const parseBulkEntries = (rawText, dateStr) => {
      const lines = String(rawText || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      return lines.map((lineText, idx) => {
        const { speakerName, body } = extractSpeakerPrefix(lineText);
        if (speakerName) {
          const matched = data.cards.find(c => c.name === speakerName);
          return {
            id: 'ent-' + Date.now().toString(36) + '-' + idx,
            speaker: matched ? matched.name : speakerName,
            cardId: matched?.id || '',
            camp: matched?.camp || 'pc',
            text: body || lineText,
            createdAt: dateStr,
          };
        }
        return {
          id: 'ent-' + Date.now().toString(36) + '-' + idx,
          speaker: 'KP / 旁白',
          camp: 'narration',
          text: lineText,
          createdAt: dateStr,
        };
      });
    };

    const d = modal(
      isEdit ? `编辑章节信息 · ${defaultCamp?.title || ''}` : '新建书架团录 / 章节',
      row(labeled('所属团录', targetSel), labeled('团类型（长团 / 短团）', typeSel)),
      isEdit ? null : newBookFields,
      row(labeled('第几章', chapNoIn), labeled('第几次跑团', sessNoIn), labeled('日期', dateIn)),
      labeled('章节标题', titleIn),
      isEdit ? null : labeled('人工补充剧情正文（可选）', bodyIn),
      row(
        btn('取消', () => d.close()),
        btn(isEdit ? '保存章节信息' : '保存至书架', () => {
          const chapterNo = Math.max(1, parseInt(chapNoIn.value, 10) || 1);
          const sessionNo = Math.max(1, parseInt(sessNoIn.value, 10) || 1);
          const dateStr = dateIn.value || today;
          const chapTitle = titleIn.value.trim() || `第 ${chapterNo} 章`;
          let camp = defaultCamp;
          if (!isEdit && targetSel.value === '__new__') {
            const bkName = newTitleIn.value.trim();
            if (!bkName) return notice('请输入新团录名称');
            camp = {
              id: 'camp-' + Date.now().toString(36),
              title: bkName,
              type: typeSel.value === 'short' ? 'short' : 'long',
              ruleset: rulesetSel.value,
              gmOwnerId: 'user',
              universeId: univSel.value,
              linkUniverse: !!univSel.value,
              prepDocs: [],
              chapters: [],
            };
            data.campaigns.push(camp);
          } else {
            camp = data.campaigns.find(c => c.id === targetSel.value) || camp;
            if (!camp) return notice('请选择一个所属团录');
            camp.type = typeSel.value === 'short' ? 'short' : 'long';
          }

          if (isEdit) {
            editTarget.chapter.chapterNo = chapterNo;
            editTarget.chapter.sessionNo = sessionNo;
            editTarget.chapter.date = dateStr;
            editTarget.chapter.title = chapTitle;
            notice(`已更新「第 ${chapterNo} 章 · 第 ${sessionNo} 次 · ${chapTitle}」`);
          } else {
            const ch = {
              id: 'chap-' + Date.now().toString(36),
              chapterNo,
              sessionNo,
              title: chapTitle,
              date: dateStr,
              entries: parseBulkEntries(bodyIn.value, dateStr),
            };
            camp.chapters = camp.chapters || [];
            camp.chapters.push(ch);
            camp.chapters.sort((a, b) => (a.chapterNo - b.chapterNo) || (a.sessionNo - b.sessionNo));
            uiState.selectedCampaignId = camp.id;
            uiState.selectedChapterId = ch.id;
            notice(`已添加至《${camp.title}》：第 ${chapterNo} 章 · 第 ${sessionNo} 次`);
          }
          save(data);
          d.close();
          repaint();
        }, 'primary')
      )
    );
  }

  function applyCampaignSwitch(campaignId) {
    const camp = switchActiveCampaign(data, campaignId);
    if (!camp) return;
    save(data);
    const matching = getCardsForCampaign(data, camp);
    if (matching.length && !matching.some(c => c.id === uiState.selectedCardId)) {
      uiState.selectedCardId = matching[0].id;
    }
    const rsSchema = getRulesetSchema(camp.ruleset);
    notice(`已切换至「${camp.title}」（${rsSchema.shortName}）`);
    repaint();
  }

  function openNewCampaignModal() {
    const members = memberList(state, name, data);
    const titleIn = field('输入团名称', '');
    const rulesetOptions = [
      ['infinite-horror', RULESETS['infinite-horror']?.name || '无限恐怖'],
      ['pf1e', RULESETS.pf1e?.name || 'Pathfinder 1e'],
      ['coc7e', RULESETS.coc7e?.name || 'CoC 7e（克苏鲁的呼唤）'],
    ];
    const rulesetSel = select(rulesetOptions, getActiveCampaign(data)?.ruleset || 'infinite-horror');
    const typeSel = select([
      ['long', '长团（持续推进）'],
      ['oneshot', '短团（单次模组）'],
    ], 'long');
    const gmSel = select(members.map(m => [m.id, m.label]), getActiveCampaign(data)?.gmOwnerId || 'user');

    const d = modal(
      '新建跑团（Campaign）',
      labeled('团名称', titleIn),
      row(labeled('规则体系', rulesetSel), labeled('团类型', typeSel), labeled('本场 GM', gmSel)),
      row(
        btn('取消', () => d.close()),
        btn('创建并切换', () => {
          const camp = createCampaign(data, {
            title: titleIn.value.trim(),
            ruleset: rulesetSel.value,
            type: typeSel.value,
            gmOwnerId: gmSel.value,
          });
          save(data);
          const matching = getCardsForCampaign(data, camp);
          if (matching.length) uiState.selectedCardId = matching[0].id;
          const rsSchema = getRulesetSchema(camp.ruleset);
          notice(`已新建并切换至「${camp.title}」（${rsSchema.shortName}）`);
          d.close();
          repaint();
        }, 'primary')
      )
    );
  }

  function buildTopBar() {
    const tabDefs = [
      ['cards', '角色卡库', 'users-round'],
      ['prep', '备团资料', 'file-check-2'],
      ['bookshelf', '团录书架', 'library-big'],
      ['session', '当前战局', 'dices'],
    ];
    const navTabs = box('rpgSegTabs');
    for (const [id, label, glyph] of tabDefs) {
      const b = btn(label, () => {
        uiState.tab = id;
        repaint();
      }, uiState.tab === id ? 'active' : '');
      b.prepend(icon(glyph));
      b.setAttribute('aria-pressed', String(uiState.tab === id));
      navTabs.append(b);
    }

    let primaryBtn;
    if (uiState.tab === 'cards') {
      primaryBtn = btn('＋ 新建角色卡', () => openCardEditor(null), 'primary');
    } else if (uiState.tab === 'prep') {
      primaryBtn = btn('＋ 新建资料', () => openNewDocModal(), 'primary');
    } else if (uiState.tab === 'bookshelf') {
      primaryBtn = btn('＋ 新建书架 / 章节', () => openNewChapterModal(null), 'primary');
    } else {
      primaryBtn = btn(data.session.running ? '⏸ 暂停跑团' : '⚔ 开始跑团', () => {
        data.session.running = !data.session.running;
        save(data);
        notice(data.session.running ? '已进入跑团推进状态' : '已暂停当前跑团');
        repaint();
      }, 'primary');
    }

    const activeCamp = getActiveCampaign(data);
    const campSwitcher = select(
      data.campaigns.map(c => [c.id, `${c.title}（${getRulesetSchema(c.ruleset).shortName}）`]),
      activeCamp?.id || ''
    );
    campSwitcher.className = 'rpgCampSelect';
    campSwitcher.onchange = () => applyCampaignSwitch(campSwitcher.value);
    const newCampBtn = btn('＋ 新建团', () => openNewCampaignModal());
    const campBar = box('rpgCampBar', el('small', '当前团：'), campSwitcher, newCampBtn);

    const st = adapter.getStatus();

    return box(
      'rpgTopBar',
      box('rpgTopTitle', icon('dices'), el('b', '跑团扩展'), badge(st.label, st.connected ? 'rpgModeLive' : (data.session.mode === 'demo' ? 'rpgModeDemo' : ''))),
      campBar,
      navTabs,
      box('rpgTopRight', primaryBtn)
    );
  }

  function pickCardAvatar(targetCard) {
    const input = el('input');
    input.type = 'file';
    input.accept = 'image/png,image/webp,image/jpeg';
    input.onchange = async () => {
      try {
        const file = input.files[0];
        if (!file || file.size > 6000000) throw new Error('立绘图片需小于 6 MB');
        const bmp = await createImageBitmap(file);
        const canvas = el('canvas');
        const scale = Math.min(1, 520 / Math.max(bmp.width, bmp.height));
        canvas.width = Math.max(1, Math.round(bmp.width * scale));
        canvas.height = Math.max(1, Math.round(bmp.height * scale));
        canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
        bmp.close();
        const dataUrl = canvas.toDataURL('image/webp', 0.86);
        const activeFormMeta = getActiveFormMeta(targetCard);
        let savedPortrait = null;
        if (hostClient.available) {
          savedPortrait = await hostClient.storage.savePortrait({
            cardId: targetCard.id,
            formId: activeFormMeta?.id && activeFormMeta.id !== 'form-default' ? activeFormMeta.id : '',
            dataUrl,
          }).catch(() => null);
        }
        targetCard.avatarDataUrl = dataUrl;
        if (savedPortrait?.ok) {
          targetCard.avatarPath = savedPortrait.avatarPath;
          targetCard.avatarThumbPath = savedPortrait.avatarThumbPath;
        }
        if (targetCard.ruleset === 'infinite-horror') {
          const activeForm = getActiveIhForm(targetCard.system);
          if (activeForm) {
            activeForm.avatarDataUrl = dataUrl;
            if (savedPortrait?.ok) {
              activeForm.avatarPath = savedPortrait.avatarPath;
              activeForm.avatarThumbPath = savedPortrait.avatarThumbPath;
            }
          }
        } else if (Array.isArray(targetCard.forms) && targetCard.forms.length) {
          const activeForm = targetCard.forms.find(f => f.id === targetCard.activeFormId) || targetCard.forms[0];
          if (activeForm) {
            activeForm.avatarDataUrl = dataUrl;
            if (savedPortrait?.ok) {
              activeForm.avatarPath = savedPortrait.avatarPath;
              activeForm.avatarThumbPath = savedPortrait.avatarThumbPath;
            }
          }
        }
        save(data);
        notice(savedPortrait?.ok
          ? `已将「${targetCard.name} · ${activeFormMeta.formName}」立绘落盘至 UserData/rpg/portraits`
          : `已更新「${targetCard.name} · ${activeFormMeta.formName}」立绘`);
        repaint();
      } catch (e) {
        notice(e.message);
      }
    };
    input.click();
  }

  function openUserNameModal() {
    const nameIn = field('自定义玩家称呼（留空默认显示“用户”）', data.settings?.userDisplayName || '');
    const d = modal(
      '自定义玩家称呼',
      info('设置你在跑团扩展中的默认显示名称（可随时修改，留空则恢复为“用户”）。'),
      labeled('玩家称呼', nameIn),
      row(
        btn('取消', () => d.close()),
        btn('恢复默认“用户”', () => {
          data.settings = { ...(data.settings || {}), userDisplayName: '用户' };
          save(data);
          d.close();
          notice('已恢复默认称呼「用户」');
          repaint();
        }),
        btn('保存称呼', () => {
          const val = nameIn.value.trim() || '用户';
          data.settings = { ...(data.settings || {}), userDisplayName: val };
          save(data);
          d.close();
          notice(`玩家称呼已更新为「${val}」`);
          repaint();
        }, 'primary')
      )
    );
  }

  function openAddCustomPoolModal(targetCard) {
    const nmIn = field('能量条名称（如：专注值 / 气池 / 神圣引导）', '');
    const maxIn = Object.assign(field('上限值', '10'), { type: 'number', min: '1' });
    const curIn = Object.assign(field('当前值', '10'), { type: 'number', min: '0' });
    const colorSel = select([
      ['amber', '琥珀金（能量/专注值）'],
      ['teal', '青绿（生命/灵气）'],
      ['sky', '天蓝（魔力/精力）'],
      ['violet', '星紫（意志/精神）'],
    ], 'amber');
    const d = modal(
      `添加自定义能量条 · ${targetCard.name}`,
      labeled('能量条名称', nmIn),
      row(labeled('当前值', curIn), labeled('上限值', maxIn), labeled('色系', colorSel)),
      row(
        btn('取消', () => d.close()),
        btn('添加能量条', () => {
          const nm = nmIn.value.trim();
          if (!nm) return notice('请输入能量条名称');
          const mx = Math.max(1, Number(maxIn.value) || 10);
          const cur = Math.max(0, Math.min(mx, Number(curIn.value) || 0));
          addCustomResourcePool(targetCard, { name: nm, current: cur, max: mx, color: colorSel.value });
          save(data);
          d.close();
          notice(`已为「${targetCard.name}」添加自定义能量条「${nm}」`);
          repaint();
        }, 'primary')
      )
    );
  }

  function openAddFormModal(targetCard) {
    const formNameIn = field('新形态名称（如：变身后 / 狂暴态 / 野性形态）', '');
    const fileIn = el('input');
    fileIn.type = 'file';
    fileIn.accept = '.xlsx,.json';
    const d = modal(
      `新增 / 叠放形态 · ${targetCard.name}`,
      info('可直接复制当前形态并修改数值，也可选择另一份同规则 Excel / JSON 角色卡直接叠放为新形态。'),
      labeled('新形态名称', formNameIn),
      labeled('可选：从 Excel / JSON 导入为新形态', fileIn),
      row(
        btn('取消', () => d.close()),
        btn('确认叠放新形态', async () => {
          try {
            let sourceCard = null;
            const f = fileIn.files?.[0];
            if (f) {
              if (/\.xlsx$/i.test(f.name)) {
                const { card: imported } = await importExcelActorCard(await f.arrayBuffer(), f.name, targetCard.ownerId || 'user');
                sourceCard = imported;
              } else {
                const list = importCardsFromJson(await f.text(), targetCard.ownerId || 'user');
                sourceCard = list[0] || null;
              }
              if (sourceCard && sourceCard.ruleset !== targetCard.ruleset) {
                throw new Error(`导入文件规则为「${getRulesetSchema(sourceCard.ruleset).shortName}」，与当前角色规则不一致`);
              }
            }
            const nm = formNameIn.value.trim() || (f ? f.name.replace(/\.(xlsx|json)$/i, '') : `形态 ${getCardForms(targetCard).length + 1}`);
            addCardForm(targetCard, { formName: nm, sourceCard });
            save(data);
            d.close();
            notice(`已为「${targetCard.name}」叠放新形态「${nm}」`);
            repaint();
          } catch (e) {
            notice(e.message);
          }
        }, 'primary')
      )
    );
  }

  function buildCardsTab() {
    const members = memberList(state, name, data);
    const filterBar = box('rpgMemberBar', el('small', '成员筛选：'));
    const allChip = btn('全部', () => {
      uiState.memberFilter = 'all';
      repaint();
    }, 'rpgMemberChip ' + (uiState.memberFilter === 'all' ? 'active' : ''));
    filterBar.append(allChip);

    for (const m of members) {
      const isSelected = uiState.memberFilter === m.id;
      const chipLabel = isSelected ? `${m.label}（当前选定 · 可任GM）` : `${m.label}（可任GM）`;
      const chip = btn('', () => {
        uiState.memberFilter = m.id;
        repaint();
      }, 'rpgMemberChip ' + (isSelected ? 'active' : ''));
      chip.append(m.isUser ? box('face rpgMiniFace', '我') : face(m.id), el('span', chipLabel));
      filterBar.append(chip);
      if (m.isUser) {
        const editUserBtn = btn('✎', () => openUserNameModal(), 'rpgRenameUserBtn');
        editUserBtn.title = '自定义玩家称呼';
        filterBar.append(editUserBtn);
      }
    }

    const filtered = uiState.memberFilter === 'all'
      ? data.cards
      : data.cards.filter(c => c.ownerId === uiState.memberFilter || c.delegatedTo === uiState.memberFilter);

    const selectedCard = filtered.find(c => c.id === uiState.selectedCardId) || filtered[0] || data.cards[0] || null;
    if (selectedCard) uiState.selectedCardId = selectedCard.id;

    // Left accordion: Ruleset -> Camp -> 3:4 Portrait Cards (stacked when multi-form)
    const leftCol = card();
    leftCol.className = 'rpgLibLeft';
    const activeCamp = getActiveCampaign(data);
    const activeRuleset = activeCamp?.ruleset || '';
    const byRuleset = new Map();
    for (const c of filtered) {
      const rs = c.ruleset || 'custom';
      if (!byRuleset.has(rs)) byRuleset.set(rs, []);
      byRuleset.get(rs).push(c);
    }
    const orderedRulesets = [...byRuleset.entries()].sort(([a], [b]) => {
      if (a === activeRuleset && b !== activeRuleset) return -1;
      if (b === activeRuleset && a !== activeRuleset) return 1;
      return 0;
    });

    if (!filtered.length) {
      leftCol.append(box('empty', box('orb', '⚔'), title('当前筛选下暂无角色卡'), info('点击右上角「＋ 新建角色卡」创建新角色，或切换全部成员查看。')));
    } else {
      for (const [rsId, rsCards] of orderedRulesets) {
        const schema = getRulesetSchema(rsId);
        const isRsCollapsed = !!uiState.collapsedRulesets[rsId];
        const rsSection = box('rpgAccordion');
        const rsHead = btn('', () => {
          uiState.collapsedRulesets[rsId] = !isRsCollapsed;
          repaint();
        }, 'rpgAccHead');
        rsHead.setAttribute('aria-expanded', String(!isRsCollapsed));
        rsHead.append(...[
          el('span', isRsCollapsed ? '▸' : '▾'),
          el('b', schema.name),
          badge(String(rsCards.length), 'rpgCountBadge'),
          rsId === activeRuleset ? badge('当前团规则', 'rpgActiveCampBadge') : null,
          isRsCollapsed ? badge('已折叠', 'rpgFoldBadge') : null
        ].filter(Boolean));
        rsSection.append(rsHead);

        if (!isRsCollapsed) {
          for (const campKey of ['pc', 'ally', 'enemy']) {
            const campCards = rsCards.filter(c => c.camp === campKey);
            if (!campCards.length) continue;
            const campInfo = CAMPS[campKey];
            const foldKey = `${rsId}:${campKey}`;
            const isCampCollapsed = !!uiState.collapsedCamps[foldKey];
            const campHead = btn('', () => {
              uiState.collapsedCamps[foldKey] = !isCampCollapsed;
              repaint();
            }, `rpgCampHead camp-${campKey}`);
            campHead.setAttribute('aria-expanded', String(!isCampCollapsed));
            campHead.append(...[
              el('span', isCampCollapsed ? '▸' : '▾'),
              el('b', `${campInfo.label} (${campCards.length})`),
              isCampCollapsed ? badge('已折叠', 'rpgFoldBadge') : null
            ].filter(Boolean));
            rsSection.append(campHead);

            if (!isCampCollapsed) {
              const grid = box('rpgPortraitGrid');
              for (const c of campCards) {
                const forms = getCardForms(c);
                const activeForm = getActiveFormMeta(c);
                const isStacked = forms.length > 1;
                const tile = btn('', () => {
                  uiState.selectedCardId = c.id;
                  repaint();
                }, `rpgPortraitCard camp-${c.camp} ${isStacked ? 'isStacked' : ''} ${selectedCard?.id === c.id ? 'isSelected' : ''}`);
                tile.append(renderPortraitNode(c, el, box, 'rpgPortraitBg'));
                const corner = box('rpgCornerBadges');
                if (isStacked) corner.append(box('rpgCornerChip isStack', `⇄${forms.length}`));
                if (c.inSession) corner.append(box('rpgCornerChip isIn', '✓'));
                if (c.gmOnlyLock) corner.append(box('rpgCornerChip isLock', '🔒'));
                if (corner.childElementCount) tile.append(corner);
                const plateLabel = isStacked ? `${c.name} · ${activeForm.formName}` : `${c.name} · ${CAMPS[c.camp]?.short || 'PC'}`;
                tile.append(box('rpgNameplate', plateLabel));
                grid.append(tile);
              }
              rsSection.append(grid);
            }
          }
        }
        leftCol.append(rsSection);
      }
    }

    // Right stacked cards: Detail Sheet + Universe Linkage
    const rightCol = box('rpgLibRight');
    if (selectedCard) {
      const schema = getRulesetSchema(selectedCard.ruleset);
      const derived = computeDerivedStats(selectedCard);
      const sys = selectedCard.system || {};
      const detail = card();
      detail.className = 'rpgDetailCard';

      const thumb = renderPortraitNode(selectedCard, el, box, 'rpgDetailThumb');
      thumb.title = '点击上传当前形态立绘（多形态可独立设置立绘）';
      thumb.style.cursor = 'pointer';
      thumb.onclick = () => pickCardAvatar(selectedCard);

      const ownerLabel = memberName(selectedCard.ownerId, state, name, data);
      const delegLabel = selectedCard.delegatedTo ? memberName(selectedCard.delegatedTo, state, name, data) : '';

      // Universal multi-form stack switcher (all rulesets)
      const forms = getCardForms(selectedCard);
      const formSwitcher = box(
        'rpgFormSwitch',
        ...forms.map(f => btn(f.formName, () => {
          switchCardForm(selectedCard, f.id);
          save(data);
          repaint();
        }, f.active ? 'active' : '')),
        btn('＋ 形态', () => openAddFormModal(selectedCard), 'rpgFormAddBtn'),
        forms.length > 1 ? btn('×', () => {
          const active = getActiveFormMeta(selectedCard);
          if (removeCardForm(selectedCard, active.id)) {
            save(data);
            notice(`已移除形态「${active.formName}」`);
            repaint();
          }
        }, 'rpgFormDelBtn') : null
      );

      // Hero 3 core summary badges (PF1e: AC/先攻/速度; IH: 防御/先攻/基因锁; CoC: SAN/护甲/移动力)
      const heroBadgesRow = box('rpgHeroBadges', ...(derived.heroBadges || []).slice(0, 3).map(b => box('rpgHeroPill', el('small', b.label), el('b', b.value))));

      // Interactive resource bars with live +/- buttons & custom energy pools
      const resPanel = box('rpgBars');
      for (const r of getCardResources(selectedCard)) {
        const pct = Math.max(0, Math.min(100, Math.round((r.current / Math.max(1, r.max)) * 100)));
        const track = box('rpgBarTrack');
        const fill = box(`rpgBarFill tone-${r.color || 'teal'}`);
        fill.style.width = pct + '%';
        track.append(fill);
        const stepControls = box(
          'rpgBarSteps',
          btn('-5', () => { adjustCardResource(selectedCard, r.key, -5); save(data); repaint(); }),
          btn('-1', () => { adjustCardResource(selectedCard, r.key, -1); save(data); repaint(); }),
          btn('+1', () => { adjustCardResource(selectedCard, r.key, 1); save(data); repaint(); }),
          btn('+5', () => { adjustCardResource(selectedCard, r.key, 5); save(data); repaint(); }),
          r.isCustom ? btn('×', () => {
            removeCustomResourcePool(selectedCard, r.poolId);
            save(data);
            notice(`已移除能量条「${r.label}」`);
            repaint();
          }, 'danger') : null
        );
        resPanel.append(box('rpgBarRow isEditable', el('span', r.label), track, el('b', `${r.current}/${r.max}`), stepControls));
      }
      resPanel.append(box('rpgPoolFoot', btn('＋ 自定义能量条', () => openAddCustomPoolModal(selectedCard))));

      detail.append(
        box(
          'rpgDetailHead',
          thumb,
          box(
            'clip',
            title(`${selectedCard.name} · ${CAMPS[selectedCard.camp]?.short || 'PC'}（${schema.shortName}）`),
            row(
              badge(`归属：${ownerLabel}`),
              delegLabel ? badge(`代演：${delegLabel}`, 'rpgDelegBadge') : null,
              selectedCard.gmOnlyLock ? badge('🔒 仅控者可见', 'rpgLockBadge') : null
            ),
            formSwitcher
          )
        ),
        heroBadgesRow,
        resPanel
      );

      // Unified 7-tab homologous navigation (+ 成长与资源)
      const validTabs = ['overview', 'skills', 'actions', 'inventory', 'features', 'growth', 'status'];
      if (!validTabs.includes(uiState.detailTab)) uiState.detailTab = 'overview';
      const subTabs = box('rpgSubTabs');
      for (const [tid, tlabel] of [
        ['overview', '概览'],
        ['skills', '技能与检定'],
        ['actions', '动作与法术'],
        ['inventory', '物品与负重'],
        ['features', '职业与专长'],
        ['growth', '成长与资源'],
        ['status', '状态'],
      ]) {
        subTabs.append(btn(tlabel, () => {
          uiState.detailTab = tid;
          repaint();
        }, uiState.detailTab === tid ? 'active' : ''));
      }
      detail.append(subTabs);

      const subBody = box('rpgSubBody');
      const triggerCheck = async (label, expr, rollMeta = {}) => {
        const res = await adapter.rollAsync(expr, selectedCard.name, {
          label: `${selectedCard.name} · ${label}`,
          ruleset: selectedCard.ruleset,
          ...rollMeta,
        });
        if (!res.ok) return notice(res.error || '掷骰失败');
        const prefix = res.source === 'rpgmap'
          ? '🎲 [RPGmap 桌面同步] '
          : (res.fallback ? '🎲 [本地回退] ' : '🎲 ');
        const suffix = res.fallback && res.fallbackReason ? `（${res.fallbackReason}）` : '';
        notice(`${prefix}${selectedCard.name} · ${label}：${res.summary}${suffix}`);
      };

      if (uiState.detailTab === 'overview') {
        const stats = getCardStats(selectedCard);
        const radar = renderRadarSvg(stats, st => {
          if (selectedCard.ruleset === 'pf1e') void triggerCheck(st.label, `1d20${st.mod >= 0 ? '+' + st.mod : st.mod}`);
          else if (selectedCard.ruleset === 'coc7e') void triggerCheck(`${st.label}(${st.value})`, '1d100', { target: st.value, mode: 'low-roll' });
          else void triggerCheck(st.label, `${Math.max(1, Math.min(30, st.value))}d10`, { mode: 'infinite-horror' });
        });
        // Editable attribute chips with live derived linkage
        const attrGrid = box('rpgStatGrid');
        for (const st of stats) {
          const adjustAttr = delta => {
            if (selectedCard.ruleset === 'pf1e') {
              sys.attributes[st.key] = Math.max(1, Number(sys.attributes[st.key] || 10) + delta);
            } else if (selectedCard.ruleset === 'coc7e') {
              sys.attributes[st.key] = Math.max(1, Math.min(99, Number(sys.attributes[st.key] || 50) + delta * 5));
            } else {
              const form = getActiveIhForm(sys);
              const hit = form?.attributes?.find(a => a.key === st.key);
              if (hit) hit.total = Math.max(1, Number(hit.total || 1) + delta);
            }
            save(data);
            repaint();
          };
          const bonus = Number(st.bonusSuccess ?? st.legendary ?? 0);
          const modStr = st.mod !== undefined ? ` (${st.mod >= 0 ? '+' : ''}${st.mod})` : (bonus > 0 ? ` ★+${bonus}` : '');
          attrGrid.append(box(
            'rpgStatBox',
            el('small', st.label),
            el('b', `${st.value}${modStr}`),
            box('rpgStatStep', btn('-', () => adjustAttr(-1)), btn('+', () => adjustAttr(1)))
          ));
        }
        subBody.append(box('rpgOverviewTop', box('rpgRadarWrap', radar), attrGrid));

        // Derived secondary metrics
        if (selectedCard.ruleset === 'pf1e') {
          const pills = box('rpgStatPills',
            ...[
              ['BAB', `+${derived.bab}`], ['近战', `${derived.meleeAtk >= 0 ? '+' : ''}${derived.meleeAtk}`],
              ['CMB', `${derived.cmb >= 0 ? '+' : ''}${derived.cmb}`], ['CMD', String(derived.cmd)],
              ['强韧', `${derived.fort >= 0 ? '+' : ''}${derived.fort}`], ['反射', `${derived.ref >= 0 ? '+' : ''}${derived.ref}`], ['意志', `${derived.will >= 0 ? '+' : ''}${derived.will}`],
            ].map(([k, v]) => box('rpgStatPill', el('small', k), el('b', v)))
          );
          subBody.append(pills);
        } else if (selectedCard.ruleset === 'coc7e') {
          subBody.append(box('rpgStatPills',
            box('rpgStatPill', el('small', '伤害加值 DB'), el('b', derived.db)),
            box('rpgStatPill', el('small', '体格 Build'), el('b', String(derived.build))),
            box('rpgStatPill', el('small', '重伤值'), el('b', String(Math.floor((sys.health?.max || 10) / 2)))),
            box('rpgStatPill', el('small', '异变阈值'), el('b', String(sys.sanity?.threshold ?? Math.floor((sys.attributes?.pow || 50) / 5))))
          ));
        } else {
          const fId = getActiveIhForm(sys)?.identity || {};
          subBody.append(box('rpgStatPills',
            fId.branchPoints ? box('rpgStatPill', el('small', '支线与点数'), el('b', fId.branchPoints)) : null,
            fId.totalXp ? box('rpgStatPill', el('small', '总 XP'), el('b', String(fId.totalXp))) : null,
            fId.powerRating ? box('rpgStatPill', el('small', '总战力'), el('b', String(fId.powerRating))) : null
          ));
          const overviewText = getInfiniteHorrorOverview(selectedCard);
          if (overviewText) {
            const ovBox = el('details');
            ovBox.className = 'rpgOverviewSheet';
            ovBox.append(
              el('summary', '📄 角色概览（无限恐怖原表摘要）'),
              el('pre', overviewText),
              row(btn('复制概览文本', async () => {
                try { await navigator.clipboard.writeText(overviewText); notice('已复制角色概览文本'); } catch { notice('复制失败'); }
              }))
            );
            subBody.append(ovBox);
          }
        }
        const bgText = getCardBackground(selectedCard);
        if (bgText) subBody.append(box('rpgKvRow', el('small', '背景简介：'), el('span', bgText)));
        if (selectedCard.secretNote) subBody.append(box('rpgKvRow isSecret', el('small', '隐秘备注：'), el('span', selectedCard.secretNote)));
      } else if (uiState.detailTab === 'skills') {
        const list = box('rpgCompactList');
        if (selectedCard.ruleset === 'pf1e') {
          for (const sk of sys.skills || []) {
            const abMod = derived.abilityMods?.[sk.ability] || 0;
            const total = Number(sk.ranks || 0) + abMod + (sk.classSkill && sk.ranks > 0 ? 3 : 0) + Number(sk.misc || 0);
            list.append(box('rpgListRow',
              box('clip', el('b', `${sk.name}${sk.classSkill ? ' ★' : ''}`), el('small', `受训 ${sk.ranks} 级 · ${String(sk.ability || '').toUpperCase()}`)),
              row(
                btn('-', () => { sk.ranks = Math.max(0, Number(sk.ranks || 0) - 1); save(data); repaint(); }),
                btn('+', () => { sk.ranks = Number(sk.ranks || 0) + 1; save(data); repaint(); }),
                btn(`🎲 ${total >= 0 ? '+' : ''}${total}`, () => triggerCheck(sk.name, `1d20${total >= 0 ? '+' + total : total}`), 'primary')
              )
            ));
          }
        } else if (selectedCard.ruleset === 'coc7e') {
          for (const sk of sys.skills || []) {
            list.append(box('rpgListRow',
              box('clip', el('b', `${sk.name}${sk.isOccupation ? ' ★' : ''}`), el('small', `${sk.category || '技能'} · 困难 ${Math.floor(sk.total / 2)} / 极难 ${Math.floor(sk.total / 5)}`)),
              row(
                btn('-5', () => { sk.total = Math.max(0, Number(sk.total || 0) - 5); save(data); repaint(); }),
                btn('+5', () => { sk.total = Math.min(99, Number(sk.total || 0) + 5); save(data); repaint(); }),
                btn(`🎲 ${sk.total}%`, () => triggerCheck(`${sk.name}(${sk.total}%)`, '1d100', { target: sk.total, mode: 'low-roll' }), 'primary')
              )
            ));
          }
        } else {
          const form = getActiveIhForm(sys);
          for (const sk of form?.checks?.skills || []) {
            list.append(box('rpgListRow',
              box('clip', el('b', sk.name), el('small', `${sk.group || '技能'} · 等级 ${sk.rank}`)),
              row(
                btn('-', () => { sk.total = Math.max(0, Number(sk.total || 0) - 1); save(data); repaint(); }),
                btn('+', () => { sk.total = Number(sk.total || 0) + 1; save(data); repaint(); }),
                btn(`🎲 ${sk.total}d10`, () => triggerCheck(sk.name, `${Math.max(1, Math.min(40, sk.total))}d10`, { mode: 'infinite-horror' }), 'primary')
              )
            ));
          }
          for (const sv of form?.checks?.saves || []) {
            list.append(box('rpgListRow',
              box('clip', el('b', `豁免 · ${sv.name}`), el('small', '对抗检定')),
              btn(`🎲 ${sv.value}d10`, () => triggerCheck(sv.name + '豁免', `${Math.max(1, Math.min(30, sv.value))}d10`, { mode: 'infinite-horror' }))
            ));
          }
        }
        if (!list.childElementCount) list.append(info('暂无技能条目。'));
        subBody.append(list);
      } else if (uiState.detailTab === 'actions') {
        if (selectedCard.ruleset === 'pf1e' && sys.spellcasting?.spellSlots) {
          const slotBar = box('rpgSlotRow', el('small', '法术位：'));
          for (const [lv, sl] of Object.entries(sys.spellcasting.spellSlots)) {
            if (Number(sl.max || 0) <= 0) continue;
            slotBar.append(box('rpgStatPill',
              el('small', `${lv}环`),
              el('b', `${sl.current}/${sl.max}`),
              btn('-', () => { sl.current = Math.max(0, sl.current - 1); save(data); repaint(); }),
              btn('+', () => { sl.current = Math.min(sl.max, sl.current + 1); save(data); repaint(); })
            ));
          }
          if (slotBar.childElementCount > 1) subBody.append(slotBar);
        }
        const actList = box('rpgCompactList');
        for (const act of sys.actions || []) {
          const diceMatch = /(\d{0,3}d\d{1,5}(?:[+-]\d{1,5})?)/i.exec(`${act.check || ''} ${act.effects || ''}`);
          actList.append(box('rpgListRow',
            box('clip', el('b', act.name), el('small', `${act.cost?.label || act.category} · ${act.check || ''} · ${act.effects || ''}`)),
            row(
              diceMatch ? btn(`🎲 ${diceMatch[1]}`, () => triggerCheck(act.name, diceMatch[1]), 'primary') : null,
              btn('记录使用', () => notice(`⚔ ${selectedCard.name} 发动「${act.name}」（${act.effects || act.check || '已记录'}）`))
            )
          ));
        }
        if (!actList.childElementCount) actList.append(info('暂无动作或法术条目。'));
        subBody.append(actList);
      } else if (uiState.detailTab === 'inventory') {
        const inv = sys.inventory || [];
        const catTabs = box('rpgCatBar');
        for (const [cid, clabel] of [['all', '全部'], ...Object.values(INVENTORY_CATEGORIES).map(c => [c.id, c.label])]) {
          catTabs.append(btn(clabel, () => { uiState.invCatFilter = cid; repaint(); }, uiState.invCatFilter === cid ? 'active' : ''));
        }
        const totalWeight = inv.reduce((s, i) => s + (Number(i.weight || 0) * Number(i.quantity || 1)), 0);
        const currencyText = selectedCard.ruleset === 'pf1e' && sys.currency
          ? `${sys.currency.pp || 0}PP · ${sys.currency.gp || 0}GP · ${sys.currency.sp || 0}SP`
          : selectedCard.ruleset === 'coc7e' && sys.assets
            ? `信用 ${sys.assets.creditRating || 0} · 现金 ${sys.assets.cash || '0'}`
            : `共 ${inv.length} 件物品`;
        subBody.append(catTabs, row(badge(`总负重 ${totalWeight.toFixed(1)}`), badge(currencyText)));

        const shownInv = uiState.invCatFilter === 'all' ? inv : inv.filter(i => i.category === uiState.invCatFilter);
        const invList = box('rpgCompactList');
        for (const it of shownInv) {
          const chargeTag = it.charges ? `充能 ${it.charges.current}/${it.charges.max}` : `数量 ${it.quantity}`;
          const useBtn = it.usable ? btn('使用', () => {
            const res = useInventoryItem(selectedCard, it.id);
            save(data);
            notice(res.message);
            repaint();
          }, 'primary') : null;
          const eqBtn = btn(it.equipped ? '已装备' : '装备', () => {
            it.equipped = !it.equipped;
            save(data);
            notice(it.equipped ? `已装备「${it.name}」（被动加值已联动）` : `已卸下「${it.name}」`);
            repaint();
          }, it.equipped ? 'active' : '');
          invList.append(box('rpgListRow',
            box('clip', el('b', it.name), el('small', `${INVENTORY_CATEGORIES[it.category]?.label || '物品'} · ${chargeTag} · ${it.useEffect || it.description || ''}`)),
            row(eqBtn, useBtn)
          ));
        }
        if (!invList.childElementCount) invList.append(info('该分类下暂无物品。'));
        subBody.append(invList);
      } else if (uiState.detailTab === 'features') {
        const featList = box('rpgCompactList');
        for (const cls of sys.classes || []) {
          featList.append(box('rpgListRow',
            box('clip', el('b', `职业 · ${cls.name} Lv.${cls.level}`), el('small', `生命骰 ${cls.hitDie || 'd8'} · ${cls.notes || ''}`)),
            badge('职业')
          ));
        }
        for (const ft of sys.features || []) {
          featList.append(box('rpgListRow',
            box('clip', el('b', ft.name), el('small', ft.description || '')),
            toggle(ft.enabled !== false ? '生效' : '停用', ft.enabled !== false, v => {
              ft.enabled = v;
              save(data);
              repaint();
            })
          ));
        }
        if (!featList.childElementCount) featList.append(info('暂无职业或专长特质。'));
        subBody.append(featList);
      } else if (uiState.detailTab === 'growth') {
        const tracks = ensureGrowthTracks(selectedCard);
        const hintText = selectedCard.ruleset === 'infinite-horror'
          ? '可自由统计奖励点数、支线、总 XP、基因锁以及各类成长项，不强绑定 Excel 固定格。'
          : selectedCard.ruleset === 'pf1e'
            ? '可自由统计经验值 XP、英雄点、职业每日资源或专长成长进度。'
            : '可自由统计克苏鲁神话知识、幕间成长勾选技能或自定义调查经历计数。';
        subBody.append(info(hintText));
        const gList = box('rpgCompactList');
        for (const gt of tracks) {
          const valIn = field('当前数值 / 进度', gt.value || '');
          valIn.className = 'rpgGrowthVal';
          valIn.onchange = () => {
            gt.value = valIn.value.trim();
            save(data);
          };
          gList.append(box(
            'rpgListRow rpgGrowthItem',
            box('clip', row(badge(gt.category || '成长'), el('b', gt.name)), gt.note ? el('small', gt.note) : null),
            row(
              valIn,
              btn('×', () => {
                sys.growthTracks = tracks.filter(x => x.id !== gt.id);
                save(data);
                notice(`已删除成长项「${gt.name}」`);
                repaint();
              }, 'danger')
            )
          ));
        }
        if (!gList.childElementCount) gList.append(info('暂无成长统计项，可在下方自由添加。'));
        const addCatIn = field('分类（如：血统/成长/经验）', selectedCard.ruleset === 'infinite-horror' ? '成长' : selectedCard.ruleset === 'pf1e' ? '经验' : '幕间');
        const addNameIn = field('项目名称（如：技能等级 / 训练进度 / 英雄点）', '');
        const addValIn = field('数值或进度（如：C级 Lv.2 / 1500XP）', '');
        const addNoteIn = field('备注（可选）', '');
        subBody.append(
          gList,
          box(
            'rpgGrowthAdd',
            row(addCatIn, addNameIn),
            row(addValIn, addNoteIn, btn('＋ 添加成长项', () => {
              const nm = addNameIn.value.trim();
              if (!nm) return notice('请输入成长项名称');
              sys.growthTracks = tracks;
              tracks.push({
                id: 'gt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
                category: addCatIn.value.trim() || '成长',
                name: nm,
                value: addValIn.value.trim() || '1',
                note: addNoteIn.value.trim(),
              });
              save(data);
              notice(`已添加成长项「${nm}」`);
              repaint();
            }, 'primary'))
          )
        );
      } else {
        // Status tab: zero raw system.xxx or UUIDs; merged active status + collapsible Chinese summary cards
        const effs = selectedCard.effects || [];
        const activeNames = effs.filter(e => e.enabled !== false).map(e => e.name);
        subBody.append(box('rpgStatusSummary', el('small', '当前活跃状态：'), activeNames.length ? row(...activeNames.map(n => badge(n, 'rpgModeDemo'))) : info('无异常或增益状态')));
        const effList = box('rpgCompactList');
        for (const ef of effs) {
          const det = el('details');
          det.className = `rpgEffectFold kind-${ef.kind || 'buff'}`;
          det.open = true;
          det.append(
            el('summary', `${ef.kind === 'debuff' ? '🔻 减益' : '✨ 增益'} · ${ef.name}（${ef.enabled !== false ? '生效中' : '已暂停'}）`),
            info(ef.summary || '提供被动数值联动加成。'),
            row(
              btn(ef.enabled !== false ? '暂停状态' : '启用状态', () => { ef.enabled = ef.enabled === false; save(data); repaint(); }),
              btn('移除', () => { selectedCard.effects = effs.filter(x => x.id !== ef.id); save(data); repaint(); }, 'danger')
            )
          );
          effList.append(det);
        }
        const addNameIn = field('新增状态名称（如：加速术 / 疲乏）', '');
        const addDescIn = field('中文简述（如：先攻与防御 +1）', '');
        subBody.append(effList, row(addNameIn, addDescIn, btn('添加状态', () => {
          const nm = addNameIn.value.trim();
          if (!nm) return;
          selectedCard.effects = selectedCard.effects || [];
          selectedCard.effects.push({ id: 'eff-' + Date.now().toString(36), name: nm, kind: 'buff', enabled: true, summary: addDescIn.value.trim() || '自定义状态', modifiers: [] });
          save(data);
          repaint();
        })));
      }
      detail.append(subBody);

      // Unified JSON / Excel bridge importer
      const importInput = el('input');
      importInput.type = 'file';
      importInput.accept = '.json,.xlsx';
      importInput.hidden = true;
      importInput.onchange = async () => {
        try {
          const f = importInput.files[0];
          if (!f) return;
          if (/\.xlsx$/i.test(f.name)) {
            const { card: imported } = await importExcelActorCard(await f.arrayBuffer(), f.name, 'user');
            data.cards.unshift(imported);
            uiState.selectedCardId = imported.id;
            save(data);
            notice(`已从 Excel 导入「${imported.name}」（${getRulesetSchema(imported.ruleset).shortName} · RPGmap 同源格式）`);
            repaint();
            return;
          }
          const parsed = parseExchangeJson(await f.text(), 'user');
          if (parsed.kind === 'dice-preset') {
            const saved = upsertDicePreset(data, parsed.preset);
            save(data);
            notice(`已导入骰子预设「${saved.name}」(${saved.id})，可在角色卡编辑中选用`);
            repaint();
            return;
          }
          const importedList = parsed.cards || [];
          if (!importedList.length) {
            notice(`已解析合集包「${parsed.name || parsed.packId || 'JSON'}」（分类：${parsed.category || 'unknown'}，共 ${parsed.items?.length || 0} 条非角色条目）`);
            return;
          }
          for (const imported of importedList) {
            if (data.cards.some(c => c.id === imported.id)) imported.id = 'card-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5);
            data.cards.unshift(imported);
          }
          if (importedList[0]) uiState.selectedCardId = importedList[0].id;
          save(data);
          notice(importedList.length > 1 ? `已导入合集包（共 ${importedList.length} 张角色卡）` : `已导入角色卡「${importedList[0]?.name}」`);
          repaint();
        } catch (e) {
          notice(e.message);
        } finally {
          importInput.value = '';
        }
      };

      const delegateBtn = btn('委派代演', () => {
        const opts = [['', '不委派（由归属成员操控）'], ...members.map(m => [m.id, m.label])];
        const sel = select(opts, selectedCard.delegatedTo || '');
        const d = modal(
          `委派代演 · ${selectedCard.name}`,
          info(`可将 NPC 或敌方卡临时委派给任意 AI 助手或${getUserDisplayName(data)}代演。`),
          labeled('代演成员', sel),
          row(
            btn('取消', () => d.close()),
            btn('确认委派', () => {
              selectedCard.delegatedTo = sel.value;
              save(data);
              d.close();
              notice(sel.value ? `已委派给 ${memberName(sel.value, state, name, data)} 代演` : '已取消委派代演');
              repaint();
            }, 'primary')
          )
        );
      });

      const actions = box(
        'rpgDetailActions',
        btn(selectedCard.inSession ? '✓ 已入团（移出）' : '＋ 一键入团', () => {
          selectedCard.inSession = !selectedCard.inSession;
          if (selectedCard.inSession && !data.session.initiative.some(i => i.cardId === selectedCard.id)) {
            data.session.initiative.push({ cardId: selectedCard.id, score: derived.init || 10 });
          } else if (!selectedCard.inSession) {
            data.session.initiative = data.session.initiative.filter(i => i.cardId !== selectedCard.id);
          }
          save(data);
          notice(selectedCard.inSession ? `「${selectedCard.name}」已加入当前战局` : `已将「${selectedCard.name}」移出当前战局`);
          repaint();
        }, selectedCard.inSession ? 'active' : 'primary'),
        delegateBtn,
        btn('编辑', () => openCardEditor(selectedCard)),
        btn('复制', () => {
          const clone = JSON.parse(JSON.stringify(selectedCard));
          clone.id = 'card-' + Date.now().toString(36);
          clone.name = selectedCard.name + '（副本）';
          clone.inSession = false;
          data.cards.unshift(clone);
          uiState.selectedCardId = clone.id;
          save(data);
          notice(`已复制「${clone.name}」`);
          repaint();
        }),
        btn('导出 RPGmap JSON', () => {
          downloadText(`${selectedCard.name}.actor-card.json`, exportCardJson(selectedCard), 'application/json;charset=utf-8');
          notice(`已导出 RPGmap 兼容角色卡「${selectedCard.name}」(schemaVersion: 1)`);
        }),
        btn('导出合集包 JSON', () => {
          const sameRulesetCards = data.cards.filter(c => c.ruleset === selectedCard.ruleset);
          const pack = exportCompendiumPackEnvelope(sameRulesetCards, {
            rulesetId: selectedCard.ruleset,
            name: `栖羽角色卡合集（${getRulesetSchema(selectedCard.ruleset).shortName}）`,
          });
          downloadText(`qiyu-${selectedCard.ruleset}.compendium-pack.json`, JSON.stringify(pack, null, 2), 'application/json;charset=utf-8');
          notice(`已导出合集包（共 ${sameRulesetCards.length} 张 ${getRulesetSchema(selectedCard.ruleset).shortName} 角色卡 · schemaVersion: 1）`);
        }),
        btn('导入 JSON / Excel', () => importInput.click()),
        btn(`骰子预设 (${(data.dicePresets || []).length})`, () => {
          const listWrap = box('rpgPresetList');
          const renderPresetList = () => {
            listWrap.innerHTML = '';
            const presets = Array.isArray(data.dicePresets) ? data.dicePresets : [];
            if (!presets.length) {
              listWrap.append(info('尚未导入 RPGmap 骰子预设（kind: "dice-preset", schemaVersion: 1）。可点击下方按钮导入，或在角色卡编辑中直接绑定预设 ID。'));
              return;
            }
            for (const preset of presets) {
              const bound = getCardDicePresetId(selectedCard) === preset.id;
              listWrap.append(row(
                info(`${preset.name}（id: ${preset.id}）${bound ? ' · 当前角色已绑定' : ''}`),
                btn(bound ? '✓ 已绑定' : '绑定到当前角色', () => {
                  setCardDicePresetId(selectedCard, preset.id);
                  save(data);
                  notice(`已为「${selectedCard.name}」绑定骰子预设「${preset.name}」`);
                  renderPresetList();
                  repaint();
                }, bound ? 'active' : 'primary'),
                btn('导出 JSON', () => {
                  downloadText(`${preset.id}.dice-preset.json`, exportDicePresetJson(preset), 'application/json;charset=utf-8');
                  notice(`已导出骰子预设「${preset.name}」(schemaVersion: 1)`);
                }),
                btn('删除', () => {
                  removeDicePreset(data, preset.id);
                  save(data);
                  notice(`已移除骰子预设「${preset.name}」`);
                  renderPresetList();
                  repaint();
                }, 'danger')
              ));
            }
          };
          const presetFile = el('input');
          presetFile.type = 'file';
          presetFile.accept = '.json';
          presetFile.hidden = true;
          presetFile.onchange = async () => {
            try {
              const f = presetFile.files[0];
              if (!f) return;
              const imported = importDicePresetJson(await f.text());
              upsertDicePreset(data, imported);
              save(data);
              notice(`已导入骰子预设「${imported.name}」(${imported.id})`);
              renderPresetList();
              repaint();
            } catch (e) {
              notice(e.message);
            } finally {
              presetFile.value = '';
            }
          };
          renderPresetList();
          const d = modal(
            'RPGmap 3D 骰子预设管理（dice-preset）',
            listWrap,
            presetFile,
            row(
              btn('导入 dice-preset JSON', () => presetFile.click(), 'primary'),
              btn('关闭', () => d.close())
            )
          );
        }),
        btn('删除', () => ask(
          `删除角色卡「${selectedCard.name}」？`,
          '仅从本地跑团扩展角色卡库移除，不影响休息大厅与正式记忆。',
          () => {
            data.cards = data.cards.filter(c => c.id !== selectedCard.id);
            data.session.initiative = data.session.initiative.filter(i => i.cardId !== selectedCard.id);
            uiState.selectedCardId = data.cards[0]?.id || '';
            save(data);
            notice(`已删除角色卡「${selectedCard.name}」`);
            repaint();
          }
        ), 'danger'),
        importInput
      );
      detail.append(actions);
      rightCol.append(detail);
    }

    // Bottom right card: Worldview & Prep Linkage
    const linkedUniv = activeCamp?.universeId ? data.universes.find(u => u.id === activeCamp.universeId) : data.universes[0];
    const linkCard = card(
      title('世界观与备团联动'),
      row(badge('🌐 大世界观：' + (linkedUniv?.name || '未关联'))),
      line(
        '联动大世界观',
        toggle('', !!activeCamp?.linkUniverse, checked => {
          if (!activeCamp) return;
          activeCamp.linkUniverse = checked;
          save(data);
          notice(checked ? '已开启大世界观资料继承联动' : '已关闭大世界观联动，仅使用本团独立资料');
          repaint();
        })
      ),
      info(activeCamp?.linkUniverse && linkedUniv
        ? `已关联《${linkedUniv.name}》设定与公共规则（${linkedUniv.docs?.length || 0} 份资料可继承）。`
        : '当前仅使用本团独立备团资料，开启上方开关即可一键继承大世界观设定。'),
      btn('打开团录书架（小说阅读）→', () => {
        uiState.tab = 'bookshelf';
        if (activeCamp) uiState.selectedCampaignId = activeCamp.id;
        repaint();
      }, 'rpgLinkBtn')
    );
    linkCard.className = 'rpgLinkCard';
    rightCol.append(linkCard);

    return box('rpgCardsView', filterBar, box('rpgLibGrid', leftCol, rightCol));
  }

  function buildPrepTab() {
    const members = memberList(state, name, data);
    const left = card();
    left.className = 'rpgPrepSide';
    const scopeTabs = box('tabs');
    for (const [id, label] of [['campaign', '具体团备团区'], ['universe', '大世界观设定库']]) {
      scopeTabs.append(btn(label, () => {
        uiState.prepScope = id;
        uiState.selectedDocId = '';
        repaint();
      }, uiState.prepScope === id ? 'active' : ''));
    }
    left.append(scopeTabs);

    const listBox = box('stack');
    if (uiState.prepScope === 'universe') {
      for (const u of data.universes) {
        const b = btn('', () => {
          uiState.selectedUniverseId = u.id;
          uiState.selectedDocId = u.docs?.[0]?.id || '';
          repaint();
        }, 'rpgSideItem ' + (u.id === uiState.selectedUniverseId ? 'active' : ''));
        b.append(box('clip', el('b', u.name), el('small', `${getRulesetSchema(u.ruleset).shortName} · ${u.docs?.length || 0} 份资料`)));
        listBox.append(b);
      }
      listBox.append(btn('＋ 新建大世界观', () => {
        const nm = field('大世界观名称', '');
        const rs = select(Object.values(RULESETS).map(r => [r.id, r.name]), 'infinite-horror');
        const sum = field('世界观简介', '', 'textarea');
        const d = modal('新建大世界观', labeled('名称', nm), labeled('规则模板', rs), labeled('简介', sum), row(
          btn('取消', () => d.close()),
          btn('创建', () => {
            if (!nm.value.trim()) return notice('请输入名称');
            const u = { id: 'univ-' + Date.now().toString(36), name: nm.value.trim(), ruleset: rs.value, summary: sum.value.trim(), docs: [] };
            data.universes.push(u);
            uiState.selectedUniverseId = u.id;
            save(data);
            d.close();
            repaint();
          }, 'primary')
        ));
      }, 'wide'));
    } else {
      for (const c of data.campaigns) {
        const b = btn('', () => {
          uiState.selectedCampaignId = c.id;
          uiState.selectedDocId = c.prepDocs?.[0]?.id || '';
          repaint();
        }, 'rpgSideItem ' + (c.id === uiState.selectedCampaignId ? 'active' : ''));
        b.append(
          box('clip', el('b', c.title), el('small', `${c.type === 'long' ? '长团' : '短团'} · GM：${memberName(c.gmOwnerId, state, name, data)}`)),
          badge(c.type === 'long' ? '长团' : '短团')
        );
        listBox.append(b);
      }
      listBox.append(btn('＋ 新建团', () => {
        const nm = field('团名称', '');
        const tp = select([['long', '长团（多章节连载）'], ['short', '短团（单次模组）']], 'long');
        const rs = select(Object.values(RULESETS).map(r => [r.id, r.name]), 'infinite-horror');
        const gm = select(members.map(m => [m.id, m.label]), 'user');
        const univ = select([['', '不关联大世界观'], ...data.universes.map(u => [u.id, u.name])], data.universes[0]?.id || '');
        const d = modal('新建跑团模组 / 团', labeled('团名称', nm), row(labeled('类型', tp), labeled('规则', rs)), row(labeled('本团 GM', gm), labeled('关联大世界观', univ)), row(
          btn('取消', () => d.close()),
          btn('创建', () => {
            if (!nm.value.trim()) return notice('请输入团名称');
            const c = {
              id: 'camp-' + Date.now().toString(36),
              title: nm.value.trim(),
              type: tp.value,
              ruleset: rs.value,
              gmOwnerId: gm.value,
              universeId: univ.value,
              linkUniverse: !!univ.value,
              prepDocs: [],
              chapters: [],
            };
            data.campaigns.push(c);
            if(!data.session.campaignId) switchActiveCampaign(data,c.id);
            uiState.selectedCampaignId = c.id;
            save(data);
            d.close();
            repaint();
          }, 'primary')
        ));
      }, 'wide'));
    }
    left.append(listBox);

    // Right: Doc list + Editor
    const right = card();
    right.className = 'rpgPrepMain';
    const mdImport = el('input');
    mdImport.type = 'file';
    mdImport.accept = '.md,.txt';
    mdImport.hidden = true;

    let docs = [];
    let activeTarget = null;
    if (uiState.prepScope === 'universe') {
      activeTarget = data.universes.find(u => u.id === uiState.selectedUniverseId) || data.universes[0];
      if (activeTarget) {
        docs = (activeTarget.docs || []).map(d => ({ ...d, inherited: false }));
        right.append(heading(`🌐 ${activeTarget.name}`, btn('导入 .md', () => mdImport.click()), btn('＋ 新建资料', () => openNewDocModal(), 'primary')), info(activeTarget.summary || '大世界观公共设定库'));
      }
    } else {
      activeTarget = data.campaigns.find(c => c.id === uiState.selectedCampaignId) || data.campaigns[0];
      if (activeTarget) {
        const eff = getEffectivePrepDocs(data, activeTarget.id);
        docs = eff.allDocs;
        const gmSel = select(members.map(m => [m.id, m.label]), activeTarget.gmOwnerId || 'user');
        gmSel.onchange = () => {
          activeTarget.gmOwnerId = gmSel.value;
          save(data);
          notice(`本团 GM 已更新为 ${memberName(gmSel.value, state, name, data)}`);
          repaint();
        };
        right.append(
          heading(`📑 ${activeTarget.title}`, btn('导入 .md', () => mdImport.click()), btn('＋ 新建资料', () => openNewDocModal(), 'primary')),
          box(
            'rpgPrepMetaBar',
            labeled('本团 GM', gmSel),
            toggle('联动大世界观' + (eff.universe ? `（${eff.universe.name}）` : ''), !!activeTarget.linkUniverse, checked => {
              activeTarget.linkUniverse = checked;
              save(data);
              repaint();
            })
          )
        );
      }
    }

    mdImport.onchange = async () => {
      try {
        const f = mdImport.files[0];
        if (!f || !activeTarget) return;
        const doc = {
          id: 'doc-' + Date.now().toString(36),
          title: f.name.replace(/\.(md|txt)$/i, ''),
          content: await f.text(),
          gmOnly: false,
        };
        if (uiState.prepScope === 'universe') {
          activeTarget.docs = activeTarget.docs || [];
          activeTarget.docs.unshift(doc);
        } else {
          activeTarget.prepDocs = activeTarget.prepDocs || [];
          activeTarget.prepDocs.unshift(doc);
        }
        uiState.selectedDocId = doc.id;
        save(data);
        notice(`已导入资料「${doc.title}」`);
        repaint();
      } catch (e) {
        notice(e.message);
      } finally {
        mdImport.value = '';
      }
    };
    right.append(mdImport);

    const selectedDoc = docs.find(d => d.id === uiState.selectedDocId) || docs[0] || null;
    if (selectedDoc) uiState.selectedDocId = selectedDoc.id;

    const docStrip = box('rpgDocStrip');
    for (const d of docs) {
      const chip = btn('', () => {
        uiState.selectedDocId = d.id;
        repaint();
      }, 'rpgDocTab ' + (selectedDoc?.id === d.id ? 'active' : ''));
      chip.append(icon(d.gmOnly ? 'lock' : 'file-check-2'), el('span', d.title));
      chip.title = (d.gmOnly ? '仅 GM 可见 · ' : '') + d.title;
      if (d.inherited) chip.append(badge('继承自世界观', 'rpgInheritBadge'));
      docStrip.append(chip);
    }
    right.append(docStrip);

    if (selectedDoc) {
      const rawDoc = selectedDoc.inherited
        ? null
        : (uiState.prepScope === 'universe' ? activeTarget?.docs : activeTarget?.prepDocs)?.find(x => x.id === selectedDoc.id);
      if (selectedDoc.inherited) {
        right.append(
          box('rpgDocHeader', badge('🌐 继承自大世界观 · ' + selectedDoc.sourceName), badge(selectedDoc.gmOnly ? '🔒 仅 GM 可见' : '公开可读')),
          box('prose', title(selectedDoc.title), info(selectedDoc.content))
        );
      } else if (rawDoc) {
        const tIn = field('资料标题', rawDoc.title);
        const cIn = field('资料正文（Markdown）', rawDoc.content, 'textarea');
        cIn.rows = 12;
        const visToggle = toggle(rawDoc.gmOnly ? '🔒 仅本团 GM 可见' : '🌐 公开可读', !!rawDoc.gmOnly, checked => {
          rawDoc.gmOnly = checked;
          save(data);
          repaint();
        });
        right.append(
          box('rpgDocHeader', tIn, visToggle),
          cIn,
          row(
            btn('保存资料', () => {
              rawDoc.title = tIn.value.trim() || '未命名资料';
              rawDoc.content = cIn.value;
              save(data);
              notice('已保存备团资料');
              repaint();
            }, 'primary'),
            btn('删除资料', () => ask(`删除资料「${rawDoc.title}」？`, '删除后不可恢复。', () => {
              if (uiState.prepScope === 'universe') activeTarget.docs = activeTarget.docs.filter(x => x.id !== rawDoc.id);
              else activeTarget.prepDocs = activeTarget.prepDocs.filter(x => x.id !== rawDoc.id);
              uiState.selectedDocId = '';
              save(data);
              repaint();
            }), 'danger')
          )
        );
      }
    } else {
      right.append(box('empty', box('orb', '📑'), title('暂无备团资料'), info('点击右上角「＋ 新建资料」或「导入 .md」添加世界观与模组资料。')));
    }

    return box('rpgPrepGrid', left, right);
  }

  function buildBookshelfTab() {
    const left = card();
    left.className = 'rpgShelfSide';

    const longCamps = data.campaigns.filter(c => c.type === 'long');
    const shortCamps = data.campaigns.filter(c => c.type !== 'long');

    function renderGroup(label, list) {
      left.append(el('small', label));
      if (!list.length) {
        left.append(info('暂无记录'));
        return;
      }
      for (const camp of list) {
        const det = el('details');
        det.className = 'rpgShelfCamp';
        det.open = true;
        det.append(el('summary', `${camp.title}（${camp.chapters?.length || 0} 章）`));
        const sortedChaps = [...(camp.chapters || [])].sort((a, b) => (a.chapterNo - b.chapterNo) || (a.sessionNo - b.sessionNo));
        for (const ch of sortedChaps) {
          const item = btn(`第 ${ch.chapterNo} 章 · 第 ${ch.sessionNo} 次 · ${ch.title}`, () => {
            uiState.selectedCampaignId = camp.id;
            uiState.selectedChapterId = ch.id;
            repaint();
          }, 'rpgShelfChapter ' + (uiState.selectedChapterId === ch.id ? 'active' : ''));
          det.append(item);
        }
        left.append(det);
      }
    }

    renderGroup('📖 长团连载', longCamps);
    renderGroup('⚡ 短团模组', shortCamps);
    left.append(btn('＋ 新建书架 / 章节', () => openNewChapterModal(null), 'wide'));

    let currentCamp = data.campaigns.find(c => (c.chapters || []).some(ch => ch.id === uiState.selectedChapterId));
    let currentChap = currentCamp?.chapters?.find(ch => ch.id === uiState.selectedChapterId);
    if (!currentChap) {
      currentCamp = data.campaigns.find(c => c.chapters?.length);
      currentChap = currentCamp?.chapters?.[0] || null;
      if (currentChap) {
        uiState.selectedCampaignId = currentCamp.id;
        uiState.selectedChapterId = currentChap.id;
      }
    }

    const right = card();
    right.className = 'rpgNovelReader';

    if (!currentChap) {
      right.append(box('empty', box('orb', '📚'), title('团录书架还是空的'), info('点击右上角「＋ 新建章节」或在「当前战局」中结团归档生成小说式团录。')));
    } else {
      const pureToggle = toggle('纯剧情小说模式（隐藏 PL 吐槽）', !!data.session.pureStoryMode, checked => {
        data.session.pureStoryMode = checked;
        save(data);
        repaint();
      });
      const exportBtn = btn('导出 Markdown', () => {
        const md = formatLogMarkdown(currentChap.entries, {
          hideOoc: !!data.session.pureStoryMode,
          title: `${currentCamp.title} · 第 ${currentChap.chapterNo} 章 ${currentChap.title}`,
          subtitle: `日期：${currentChap.date} · 模式：${data.session.pureStoryMode ? '纯剧情小说模式' : '完整原汁模式'}`,
        });
        downloadText(`${currentCamp.title}-第${currentChap.chapterNo}章.md`, md, 'text/markdown;charset=utf-8');
        notice(`已导出 ${data.session.pureStoryMode ? '纯剧情小说' : '完整原汁'} Markdown 团录`);
      }, 'primary');

      const editChapBtn = btn('编辑章节信息', () => openNewChapterModal({ camp: currentCamp, chapter: currentChap }));
      right.append(
        box(
          'rpgNovelHead',
          box('clip', title(`第 ${currentChap.chapterNo} 章 · ${currentChap.title}`), info(`${currentCamp.title}（${currentCamp.type === 'long' ? '长团' : '短团'}） · 第 ${currentChap.sessionNo} 次 · ${currentChap.date}`)),
          row(pureToggle, editChapBtn, exportBtn)
        )
      );

      const flow = box('rpgNovelFlow');
      for (const ent of currentChap.entries || []) {
        const isNarr = ent.camp === 'narration' || (ent.speaker || '').includes('旁白');
        const rich = renderRpgRichBody(ent.text, { pureStoryMode: !!data.session.pureStoryMode, el, box, isNarrationEntry: isNarr });
        if (rich.classList.contains('isOocOnlyHidden')) continue;
        const entryCard = box(`rpgNovelEntry camp-${ent.camp || 'pc'}`);
        if (isNarr) {
          entryCard.append(box('rpgNarrationTag', '📖 场景叙事'), rich);
        } else {
          const matchedCard = data.cards.find(c => c.id === ent.cardId || c.name === ent.speaker);
          const campMeta = CAMPS[ent.camp || matchedCard?.camp || 'pc'] || CAMPS.pc;
          entryCard.append(
            row(
              matchedCard ? renderPortraitNode(matchedCard, el, box, 'rpgNovelAvatar') : box(`rpgAvatar rpgNovelAvatar camp-${campMeta.id}`, el('span', (ent.speaker || '?')[0])),
              el('b', ent.speaker),
              badge(campMeta.badge, `rpgCampBadge camp-${campMeta.id}`),
              ent.createdAt ? el('small', ent.createdAt) : null
            ),
            rich
          );
        }
        flow.append(entryCard);
      }
      right.append(flow);

      // Quick append log line
      const speakerSel = select([['narration', 'KP / 旁白'], ...data.cards.map(c => [c.id, `${c.name}（${CAMPS[c.camp]?.short}）`])], 'narration');
      const lineIn = field('追加一条剧情记录（支持 #动作 “对话” （吐槽） .r 1d100）', '');
      right.append(box('rpgNovelAppend', speakerSel, lineIn, btn('追加记录', () => {
        const txt = lineIn.value.trim();
        if (!txt) return;
        const c = data.cards.find(x => x.id === speakerSel.value);
        currentChap.entries.push({
          id: 'ent-' + Date.now().toString(36),
          speaker: c ? c.name : 'KP / 旁白',
          cardId: c?.id || '',
          camp: c ? c.camp : 'narration',
          text: txt,
          createdAt: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
        });
        save(data);
        repaint();
      })));
    }

    return box('rpgShelfGrid', left, right);
  }

  function buildSessionTab() {
    const members = memberList(state, name, data);
    const activeCamp = getActiveCampaign(data);
    const schema = getRulesetSchema(activeCamp?.ruleset || 'infinite-horror');
    const dicePreset = getRulesetDicePreset(activeCamp?.ruleset || 'infinite-horror');
    const st = adapter.getStatus();

    async function chooseLoungeTools() {
      const room = rooms.find(r => r.id === data.session.boundRoomId);
      if (!room || !activeCamp) return notice('请先在「频道联动与规则」中绑定当前团的休息大厅频道');
      const cached = await hostClient.bridge.getCachedCapabilities();
      if (!cached.connected || cached.endpoint !== st.endpoint || !cached.tools?.length) {
        return notice('请先测试连接，并确认本机 RPGmap 支持 initialize 和 tools/list');
      }
      const choices = cached.tools.map(t => {
        const name = typeof t === 'string' ? t : t.name;
        const field = toggle(name, cached.allowedTools?.includes(name) || false);
        return { name, field, description: String(t.description || '').slice(0, 160) };
      });
      const d = modal('大厅动态调用 · 实验功能',
        info(`《${activeCamp.title}》 · ${room.title} · ${cached.endpoint}`),
        info('该频道的助手可自动调用选中的工具。参数和返回内容会进入对话处理，可能改变战局并消耗额外模型额度。请只勾选可信且适合公开的工具。'),
        box('rpgToolChoices', ...choices.map(c => box('rpgToolOption', c.field, c.description ? el('small', c.description) : null))),
        info('每位助手每次回复最多调用 5 次。切换团或频道、重新连接、断开或重启 Bridge 后需重新开启。'),
        row(btn('取消', () => d.close()), btn('仅开启所选工具', async () => {
          const names = choices.filter(c => c.field.querySelector('input').checked).map(c => c.name);
          if (!names.length) return notice('请至少选择一个工具');
          const result = await hostClient.bridge.setLoungeTools({
            connectionId: cached.connectionId, campaignId: activeCamp.id, roomId: room.id, names,
          });
          if (!result.ok) return notice(result.error || '开启失败');
          showToolSelection(result.allowedTools);
          d.close();
          repaint();
        }, 'primary'))
      );
    }

    function openMcpConfigModal() {
      const curSt = adapter.getStatus();
      const ep = field(`RPGmap MCP 地址（如 ${DEFAULT_RPGMAP_MCP_ENDPOINT}）`, curSt.endpoint);
      const sec = Object.assign(field('可选密钥（留空表示免密 loopback）', curSt.secret), { type: 'password' });
      const syncSw = toggle('同步掷骰到 RPGmap 桌面（触发 3D 骰子与权威聊天流）', curSt.syncDiceToRpgmap, v => {
        adapter.setSyncDice(v);
      });
      const formatStatus = s => (s.connected
        ? `🟢 ${s.discoveryMessage || '已自动发现运行中的 RPGmap'} · worldId: ${s.worldId || '未初始化'} · ${s.readOnly ? '只读' : '可写'} · ${s.toolCount} 个可用工具`
        : (s.discoveryMessage || (s.error ? `未连接 · 上次错误：${s.error}` : `未连接（默认地址 ${DEFAULT_RPGMAP_MCP_ENDPOINT}）`)));
      const statusInfo = info(formatStatus(curSt));
      const launchBtn = btn('一键启动 RPGmap 并连接', async () => {
        showToolSelection();
        statusInfo.textContent = '正在启动 RPGmap 并等待 /mcp 握手…';
        const res = await adapter.launchAndConnect();
        if (res.endpoint) ep.value = res.endpoint;
        statusInfo.textContent = formatStatus(res.status);
        notice(res.ok ? res.message : (res.error || '启动 RPGmap 失败'));
        repaint();
      }, 'primary');
      launchBtn.hidden = !(curSt.canLaunch || curSt.exePath);

      const d = modal(
        'RPGmap 联机桥接与三层自动发现（Streamable HTTP /mcp）',
        statusInfo,
        labeled('服务器地址（支持局域网远程地址）', ep),
        labeled('可选密钥（X-RPGmap-MCP-Secret / Bearer）', sec),
        syncSw,
        row(
          btn('自动发现', async () => {
            showToolSelection();
            statusInfo.textContent = '正在执行 L1/L2/L3 三层自动发现…';
            const res = await adapter.discover();
            if (res.endpoint) ep.value = res.endpoint;
            launchBtn.hidden = !(res.canLaunch || res.exePath);
            statusInfo.textContent = formatStatus(res.status);
            notice(res.message || (res.ok ? '已自动发现运行中的 RPGmap' : '未检测到运行中的 RPGmap'));
            repaint();
          }),
          launchBtn,
          btn('选择 RPGmap.exe', async () => {
            const picked = await hostClient.bridge.pickExe();
            if (!picked?.canceled && picked?.exePath) {
              statusInfo.textContent = `已选择 ${picked.exePath}，正在启动并握手…`;
              showToolSelection();
              const res = await adapter.launchAndConnect({ exePath: picked.exePath });
              if (res.endpoint) ep.value = res.endpoint;
              statusInfo.textContent = formatStatus(res.status);
              notice(res.ok ? res.message : (res.error || '启动失败'));
              repaint();
            }
          }),
          btn('测试连接', async () => {
            showToolSelection();
            adapter.setConfig({ endpoint: ep.value, secret: sec.value });
            const res = await adapter.testConnection();
            statusInfo.textContent = formatStatus(res.status);
            notice(res.message);
            repaint();
          }, 'primary'),
          btn('保存配置', () => {
            adapter.setConfig({ endpoint: ep.value, secret: sec.value });
            d.close();
            notice('已保存 RPGmap 联机桥接配置');
            repaint();
          })
        )
      );
    }

    const more = moreMenu([
      {
        label: data.session.mode === 'demo' ? '切换为「未连接」模式' : '切换为「演示预览」模式',
        icon: '⇄',
        desc: '未连接 RPGmap 时可使用本地演示推演',
        action: () => {
          adapter.setMode(data.session.mode === 'demo' ? 'offline' : 'demo');
          notice(`已切换至「${adapter.getStatus().label}」模式`);
          repaint();
        },
      },
      {
        label: '配置 RPGmap MCP 联机桥接',
        icon: '⛓',
        desc: st.connected ? `已连接 · ${st.worldId || 'world'} · ${st.toolCount} 工具` : st.endpoint,
        action: openMcpConfigModal,
      },
      {
        label: `切换结算模式（当前：${data.session.settlementMode === 'auto' ? '自动结算' : 'GM 审阅'}）`,
        icon: '⚖',
        action: () => {
          data.session.settlementMode = data.session.settlementMode === 'auto' ? 'gm-review' : 'auto';
          save(data);
          repaint();
        },
      },
      {
        label: '更换本场 GM / 切换团',
        icon: '👑',
        action: () => {
          const campSel = select(data.campaigns.map(c => [c.id, c.title]), activeCamp?.id || '');
          const gmSel = select(members.map(m => [m.id, m.label]), activeCamp?.gmOwnerId || 'user');
          const d = modal('切换本场团与 GM', labeled('当前进行团', campSel), labeled('本场 GM', gmSel), row(
            btn('取消', () => d.close()),
            btn('应用', () => {
              const c = data.campaigns.find(x => x.id === campSel.value);
              if (c) c.gmOwnerId = gmSel.value;
              d.close();
              applyCampaignSwitch(campSel.value);
            }, 'primary')
          ));
        },
      },
      { separator: true },
      {
        label: '重置跑团数据',
        icon: '↺',
        danger: true,
        action: () => ask('清空本机跑团工作台？', '将重置角色卡、团、备团资料、团录和战局配置。请先导出要保留的资料。', () => {
          data = resetRpgState();
          uiState.selectedCardId = data.cards[0]?.id || '';
          notice('工作台已重置为空白状态');
          repaint();
        }, '确认重置'),
      },
    ], { title: '战局与 MCP 配置' });

    const heroBanner = box(
      'hero banner rpgHero',
      landscape(),
      box(
        '',
        el('h1', '跑团扩展 · RPGmap'),
        info('AI 协同跑团管理 · 规则集与实时态势推演'),
        row(
          badge(st.label, st.connected ? 'rpgModeLive' : (data.session.mode === 'demo' ? 'rpgModeDemo' : '')),
          st.connected ? badge(`worldId: ${st.worldId || '未初始化'} · ${st.readOnly ? '只读' : '可写'} · ${st.toolCount} 工具`, 'rpgModeLive') : null,
          badge(`✓ ${activeCamp?.title || '未选团'} · ${data.session.settlementMode === 'auto' ? '自动结算' : 'GM 审阅'}`),
          badge(`👑 GM：${memberName(activeCamp?.gmOwnerId, state, name, data)}`),
          badge(`规则：${schema.shortName}`)
        )
      ),
      row(
        btn(data.session.running ? '⏸ 暂停跑团' : '⚔ 开始跑团', () => {
          data.session.running = !data.session.running;
          save(data);
          repaint();
        }, 'primary'),
        more
      )
    );

    // Active cards matrix (scoped to current campaign ruleset)
    const campCards = getCardsForCampaign(data, activeCamp);
    const inSessionCampCards = campCards.filter(c => c.inSession);
    const activeCards = inSessionCampCards.length ? inSessionCampCards : campCards;
    const campFilterTabs = box('tabs');
    for (const [cid, clabel] of [['all', '全部'], ['pc', '我方 PC'], ['ally', '友方 NPC'], ['enemy', '敌方 Enemy']]) {
      campFilterTabs.append(btn(clabel, () => {
        uiState.sessionCampFilter = cid;
        repaint();
      }, uiState.sessionCampFilter === cid ? 'active' : ''));
    }
    const shownCards = uiState.sessionCampFilter === 'all'
      ? activeCards
      : activeCards.filter(c => c.camp === uiState.sessionCampFilter);

    const ownerCounts = new Map();
    for (const c of activeCards) ownerCounts.set(c.ownerId, (ownerCounts.get(c.ownerId) || 0) + 1);

    const matrixGrid = box('rpgMatrixGrid');
    if (!shownCards.length) {
      matrixGrid.append(info('当前阵营筛选下暂无出战角色卡，可在「角色卡库」点击「一键入团」。'));
    } else {
      for (const c of shownCards) {
        const multiTag = (ownerCounts.get(c.ownerId) || 0) > 1 ? '（多卡）' : '';
        const deleg = c.delegatedTo ? memberName(c.delegatedTo, state, name, data) : '';
        const campPill = deleg
          ? `${deleg}代演 · ${CAMPS[c.camp]?.short || 'NPC'}`
          : `${CAMPS[c.camp]?.label || 'PC'}`;
        const mCard = box(`rpgMatrixCard camp-${c.camp}`);
        const stats = getCardStats(c).slice(0, 6);
        mCard.append(
          box(
            'rpgMatrixHead',
            renderPortraitNode(c, el, box, 'rpgMatrixAvatar'),
            box(
              'clip',
              row(
                el('b', `${c.name}${multiTag}`),
                badge(campPill, `rpgCampBadge camp-${c.camp}`)
              ),
              renderResourceBars(c, el, box, true)
            )
          ),
          box(
            'rpgMatrixFoot',
            box('rpgMiniStats', ...stats.map(s => box('rpgMiniStat', `${s.label} ${s.value}`))),
            row(
              c.gmOnlyLock ? badge('🔒 仅控者可见', 'rpgLockBadge') : null,
              el('small', c.combatStats?.status || '待命')
            )
          )
        );
        mCard.onclick = () => {
          uiState.selectedCardId = c.id;
          uiState.tab = 'cards';
          repaint();
        };
        matrixGrid.append(mCard);
      }
    }

    const matrixSection = card(
      heading('🎴 角色卡矩阵（本地直读）', campFilterTabs, btn('＋ 新建角色卡', () => openCardEditor(null))),
      matrixGrid
    );

    // Bottom Left: Initiative & Dice
    const initList = data.session.initiative
      .map(entry => ({ ...entry, card: data.cards.find(c => c.id === entry.cardId) }))
      .filter(x => x.card);
    if (data.session.activeTurnIndex >= initList.length) data.session.activeTurnIndex = 0;

    const initStrip = box('rpgInitStrip');
    initList.forEach((item, idx) => {
      const active = idx === data.session.activeTurnIndex;
      const chip = btn('', () => {
        data.session.activeTurnIndex = idx;
        save(data);
        repaint();
      }, `rpgInitChip ${active ? 'isCurrent' : ''} camp-${item.card.camp}`);
      chip.append(
        renderPortraitNode(item.card, el, box, 'rpgInitAvatar'),
        box('clip', el('b', `${item.card.name} ${item.score}`), el('small', active ? '当前行动' : (item.card.delegatedTo ? memberName(item.card.delegatedTo, state, name, data) + '代演' : CAMPS[item.card.camp]?.short)))
      );
      initStrip.append(chip);
    });

    const quickDiceIn = field(dicePreset.placeholder || `自定义掷骰（如 ${dicePreset.defaultExpr}）`, '');
    const quickModeSel = select([
      ['', `跟随当前团（${schema.shortName} · ${dicePreset.defaultMode}）`],
      ['auto', 'PF1e / 自动 (auto)'],
      ['infinite-horror', '无限恐怖 (infinite-horror)'],
      ['high-roll', '高骰判定 (high-roll)'],
      ['low-roll', '低骰判定 (low-roll)'],
      ['raw', '原始求和 (raw)'],
    ], '');
    const doQuickRoll = async (expr, explicitMode = '') => {
      const curActor = initList[data.session.activeTurnIndex]?.card?.name || getUserDisplayName(data);
      const chosenMode = explicitMode || quickModeSel.value || '';
      const res = await adapter.rollAsync(expr, curActor, {
        ruleset: chosenMode ? '' : activeCamp?.ruleset,
        mode: chosenMode || undefined,
      });
      if (!res.ok) return notice(res.error);
      const tag = res.source === 'rpgmap'
        ? '[RPGmap 桌面同步] '
        : (res.fallback ? '[本地回退] ' : '');
      notice(`🎲 ${tag}${curActor}：${res.summary}`);
      repaint();
    };

    const receiptBox = box('rpgReceiptList');
    for (const rc of (data.session.recentReceipts || []).slice(0, 6)) {
      const srcTag = rc.source === 'rpgmap'
        ? '[RPGmap]'
        : (rc.source === 'local-fallback' ? '[回退本地]' : '[本地]');
      receiptBox.append(box('rpgReceiptRow', el('span', `${srcTag} ${rc.actor} · ${rc.summary}`), el('small', rc.createdAt || '')));
    }

    const initCard = card(
      heading(
        '⚔ 战场先攻与态势',
        badge(`轮次 ${data.session.round} / ${data.session.running ? '行动中' : '已暂停'}`),
        btn('下一回合 →', () => {
          if (!initList.length) return notice('当前没有入团角色');
          data.session.activeTurnIndex = (data.session.activeTurnIndex + 1) % initList.length;
          if (data.session.activeTurnIndex === 0) data.session.round += 1;
          save(data);
          repaint();
        }, 'primary')
      ),
      initList.length ? initStrip : info('暂无先攻成员，请先在角色卡库中将角色加入战局。'),
      receiptBox,
      row(
        quickDiceIn,
        quickModeSel,
        btn('投骰', () => {
          const raw = quickDiceIn.value.trim();
          const v = raw ? resolveRpgDiceExpression(raw, activeCamp?.ruleset) : dicePreset.defaultExpr;
          if (!v) {
            notice('请输入 DP 数值（如 8 或 8d10）或点击下方属性 DP 快捷投骰');
            return;
          }
          quickDiceIn.value = '';
          return doQuickRoll(v);
        }, 'primary')
      ),
      row(
        ...getQuickRollsForActor(activeCamp?.ruleset, initList[data.session.activeTurnIndex]?.card || activeCards[0] || null)
          .map(item => btn(item.label, () => doQuickRoll(item.expr, item.mode || '')))
      )
    );

    // RPGmap Live Bridge Card
    const mcpEndpointIn = field(DEFAULT_RPGMAP_MCP_ENDPOINT, st.endpoint);
    const mcpSecretIn = Object.assign(field('可选密钥（留空表示免密）', st.secret), { type: 'password' });
    const mcpSyncToggle = toggle('同步掷骰到 RPGmap 桌面', st.syncDiceToRpgmap, v => {
      adapter.setSyncDice(v);
      notice(v ? '已开启：终端掷骰将直连 RPGmap 并触发 3D 骰子动画' : '已关闭：终端掷骰仅在本地计算');
      repaint();
    });
    const mcpStatusRow = row(
      badge(st.connected ? '● 已连接' : '○ 未连接', st.connected ? 'rpgModeLive' : ''),
      badge(`worldId：${st.worldId || '—'}`),
      badge(`权限：${st.connected ? (st.readOnly ? '只读' : '可写') : '—'}`),
      badge(`可用工具：${st.connected ? st.toolCount : 0}`),
      st.version ? badge(`v${st.version}`) : null
    );
    const mcpBridgeCard = card(
      heading(
        '⛓ RPGmap 联机桥接',
        st.lastCheckedAt ? el('small', `上次探测 ${st.lastCheckedAt}`) : null
      ),
      mcpStatusRow,
      st.error && !st.connected ? info(`连接异常：${st.error}`) : null,
      latestMapStateSummary ? info(`地图态势：${latestMapStateSummary}`) : null,
      row(
        labeled('服务器地址（Streamable HTTP /mcp）', mcpEndpointIn),
        labeled('可选密钥', mcpSecretIn)
      ),
      row(
        mcpSyncToggle,
        btn('测试连接', async () => {
          showToolSelection();
          adapter.setConfig({ endpoint: mcpEndpointIn.value, secret: mcpSecretIn.value });
          const res = await adapter.testConnection();
          notice(res.message);
          repaint();
        }, 'primary'),
        btn('保存配置', () => {
          adapter.setConfig({ endpoint: mcpEndpointIn.value, secret: mcpSecretIn.value });
          notice('已保存 RPGmap 连接配置');
          repaint();
        }),
        btn('读取地图态势', async () => {
          adapter.setConfig({ endpoint: mcpEndpointIn.value, secret: mcpSecretIn.value });
          const res = await adapter.getMapState();
          if (!res.ok) return notice(`读取地图态势失败：${res.error}`);
          const ms = res.state || {};
          const sceneName = ms.scene?.name || ms.activeScene?.name || ms.sceneName || '未命名场景';
          const tokens = Array.isArray(ms.tokens) ? ms.tokens.length : (ms.tokenCount ?? 0);
          const doors = Array.isArray(ms.doors) ? ms.doors.length : (ms.doorCount ?? 0);
          const combat = ms.combat?.active ? `战斗中（第 ${ms.combat.round || 1} 轮）` : '非战斗';
          latestMapStateSummary = `场景「${sceneName}」· 棋子 ${tokens} · 门 ${doors} · ${combat}`;
          notice(`已同步 RPGmap 地图态势：${latestMapStateSummary}`);
          repaint();
        }),
        st.connected ? btn('断开连接', async () => {
          await adapter.disconnect();
          showToolSelection();
          latestMapStateSummary = '';
          repaint();
        }) : null
      ),
      row(
        badge('实验功能'),
        el('b', '大厅动态调用'),
        el('small', allowedTools.length ? `已开启 ${allowedTools.length} 个工具` : '已关闭 · 仅支持本机'),
        btn(allowedTools.length ? '管理工具' : '选择工具', chooseLoungeTools),
        allowedTools.length ? btn('关闭动态调用', async () => {
          const result = await hostClient.bridge.setLoungeTools({ names: [] });
          if (!result.ok) return notice(result.error || '关闭失败');
          showToolSelection();
          repaint();
        }) : null
      )
    );

    // Bottom Right: Lounge Room Binding & Rule Switches
    const roomOpts = [['', '未绑定休息大厅频道'], ...rooms.map(r => [r.id, `${r.title}（${r.members.length > 1 ? '群聊 · ' + r.members.length + '人' : '私聊'}）`])];
    const roomSel = select(roomOpts, data.session.boundRoomId || '');
    roomSel.onchange = () => {
      data.session.boundRoomId = roomSel.value;
      save(data);
      notice(roomSel.value ? '已绑定休息大厅跑团频道，前往休息大厅即可启用跑团语法渲染' : '已解除休息大厅频道绑定');
      repaint();
    };

    const swRow = box(
      'rpgSwitchGrid',
      toggle('自动唤醒 AI', !!data.session.switches.autoWakeAi, v => { data.session.switches.autoWakeAi = v; save(data); }),
      toggle('允许掷骰', !!data.session.switches.allowRoll, v => { data.session.switches.allowRoll = v; save(data); }),
      toggle('允许行动', !!data.session.switches.allowAction, v => { data.session.switches.allowAction = v; save(data); }),
      toggle('团后写入记忆', !!data.session.switches.archiveMemory, v => { data.session.switches.archiveMemory = v; save(data); })
    );

    const bindCard = card(
      heading('💬 频道联动与规则', data.session.boundRoomId ? btn('前往频道 →', () => ctx.go('lounge', data.session.boundRoomId)) : null),
      labeled('绑定休息大厅 / 频道', roomSel),
      swRow,
      info(`规则集：${schema.name} ｜ 结算模式：${data.session.settlementMode === 'auto' ? '自动结算' : 'GM 审阅'}`),
      row(
        btn('📦 结团归档至书架 & 预览记忆摘要', () => openArchiveSessionModal(ctx, data, save, () => {
          uiState.tab = 'bookshelf';
          repaint();
        }), 'primary')
      )
    );

    return box('rpgSessionView', heroBanner, mcpBridgeCard, matrixSection, box('rpgSessionBottom', initCard, bindCard));
  }

  repaint();
}

export function resolveLoungeCard(text, authorId, cards, state, nameFn) {
  const { speakerName, body } = extractSpeakerPrefix(text);
  if (speakerName) {
    const exact = cards.find(c => c.name === speakerName || `${c.name} [${c.title}]` === speakerName);
    if (exact) return { card: exact, speakerName: exact.name, body };
    return { card: null, speakerName, body };
  }
  if (authorId && authorId !== 'user') {
    const delegated = cards.find(c => c.inSession && c.delegatedTo === authorId);
    if (delegated) return { card: delegated, speakerName: delegated.name, body };
    const owned = cards.find(c => c.inSession && c.ownerId === authorId);
    if (owned) return { card: owned, speakerName: owned.name, body };
  }
  return { card: null, speakerName: authorId === 'user' ? '我' : nameFn(authorId), body };
}
