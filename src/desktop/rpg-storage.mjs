import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

export const RPG_HOST_STORAGE_SCHEMA = 1;
export const MAX_PORTRAIT_BYTES = 6 * 1024 * 1024;

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const EXT_TO_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/i;

function sanitizeSegment(raw, fallback = 'item') {
  const clean = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 96);
  return clean || fallback;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function deepClone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

export function resolveRpgDataDir({ dir = '', env = process.env } = {}) {
  if (env?.QIYU_RPG_DATA_DIR && String(env.QIYU_RPG_DATA_DIR).trim()) {
    return path.resolve(String(env.QIYU_RPG_DATA_DIR).trim());
  }
  if (dir && String(dir).trim()) {
    return path.resolve(String(dir), 'UserData', 'rpg');
  }
  if (env?.LOCALAPPDATA && String(env.LOCALAPPDATA).trim()) {
    return path.resolve(String(env.LOCALAPPDATA), 'QiyuTerminal', 'UserData', 'rpg');
  }
  return path.resolve(process.cwd(), 'UserData', 'rpg');
}

export function writeFileAtomicSync(targetPath, data) {
  const abs = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, abs);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function writeJsonAtomicSync(targetPath, payload) {
  writeFileAtomicSync(targetPath, JSON.stringify(payload, null, 2) + '\n');
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function parsePortraitDataUrl(dataUrl) {
  const m = DATA_URL_RE.exec(String(dataUrl || '').trim());
  if (!m) return null;
  const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (!ext) return null;
  const bytes = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!bytes.length || bytes.length > MAX_PORTRAIT_BYTES) {
    throw new Error(`立绘文件大小超出限制（需小于 ${Math.round(MAX_PORTRAIT_BYTES / 1024 / 1024)} MB）`);
  }
  return { mime, ext, bytes };
}

export function createRpgStorage({ dir = '', env = process.env } = {}) {
  const rootDir = resolveRpgDataDir({ dir, env });
  const cardsDir = path.join(rootDir, 'cards');
  const portraitsDir = path.join(rootDir, 'portraits');
  const memoryRoomsDir = path.join(rootDir, 'memory-rooms');
  const campaignsFile = path.join(rootDir, 'campaigns.json');
  const dicePresetsFile = path.join(rootDir, 'dice-presets.json');

  function ensureDirs() {
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(cardsDir, { recursive: true });
    fs.mkdirSync(portraitsDir, { recursive: true });
    fs.mkdirSync(memoryRoomsDir, { recursive: true });
  }

  function resolveContained(baseDir, relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.includes('\0')) {
      throw new Error('非法的相对路径');
    }
    const baseAbs = path.resolve(baseDir);
    const targetAbs = path.resolve(baseAbs, clean);
    if (targetAbs !== baseAbs && !targetAbs.startsWith(`${baseAbs}${path.sep}`)) {
      throw new Error('路径越界访问被拦截');
    }
    return targetAbs;
  }

  function savePortrait({ cardId, formId = '', dataUrl }) {
    ensureDirs();
    const parsed = parsePortraitDataUrl(dataUrl);
    if (!parsed) throw new Error('无效的立绘 DataURL（仅支持 png/jpg/webp/gif）');
    const safeCard = sanitizeSegment(cardId, 'card');
    const safeForm = formId ? sanitizeSegment(formId, '') : '';
    const stem = safeForm ? `${safeCard}__${safeForm}` : safeCard;
    const filename = `${stem}.${parsed.ext}`;
    const absPath = resolveContained(portraitsDir, filename);

    // Clean up older extensions for the same stem
    for (const ext of ['png', 'jpg', 'webp', 'gif']) {
      if (ext === parsed.ext) continue;
      const oldPath = path.join(portraitsDir, `${stem}.${ext}`);
      try {
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      } catch {
        // ignore
      }
    }

    writeFileAtomicSync(absPath, parsed.bytes);
    const relPath = `portraits/${filename}`;
    return {
      ok: true,
      avatarPath: relPath,
      avatarThumbPath: relPath,
      mime: parsed.mime,
      size: parsed.bytes.length,
    };
  }

  function readPortrait(relPath) {
    ensureDirs();
    const clean = String(relPath || '').replace(/\\/g, '/').replace(/^portraits\//i, '');
    const absPath = resolveContained(portraitsDir, clean);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      return { ok: false, error: '立绘文件不存在' };
    }
    const ext = path.extname(absPath).slice(1).toLowerCase();
    const mime = EXT_TO_MIME[ext] || 'image/webp';
    const bytes = fs.readFileSync(absPath);
    return {
      ok: true,
      path: `portraits/${path.basename(absPath)}`,
      mime,
      size: bytes.length,
      dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    };
  }

  function externalizeCardPortraits(card) {
    const next = deepClone(card);
    if (!isPlainObject(next)) return next;
    const cardId = sanitizeSegment(next.id || randomUUID(), 'card');
    next.id = next.id || cardId;

    if (typeof next.avatarDataUrl === 'string' && DATA_URL_RE.test(next.avatarDataUrl.trim())) {
      const saved = savePortrait({ cardId, dataUrl: next.avatarDataUrl });
      next.avatarPath = saved.avatarPath;
      next.avatarThumbPath = saved.avatarThumbPath;
      next.avatarDataUrl = '';
    }

    if (Array.isArray(next.forms)) {
      next.forms = next.forms.map(form => {
        if (!isPlainObject(form)) return form;
        if (typeof form.avatarDataUrl === 'string' && DATA_URL_RE.test(form.avatarDataUrl.trim())) {
          const saved = savePortrait({ cardId, formId: form.id || form.formName || 'form', dataUrl: form.avatarDataUrl });
          return { ...form, avatarPath: saved.avatarPath, avatarThumbPath: saved.avatarThumbPath, avatarDataUrl: '' };
        }
        return form;
      });
    }

    if (Array.isArray(next.system?.forms)) {
      next.system.forms = next.system.forms.map(form => {
        if (!isPlainObject(form)) return form;
        if (typeof form.avatarDataUrl === 'string' && DATA_URL_RE.test(form.avatarDataUrl.trim())) {
          const saved = savePortrait({ cardId, formId: form.id || form.name || 'form', dataUrl: form.avatarDataUrl });
          return { ...form, avatarPath: saved.avatarPath, avatarThumbPath: saved.avatarThumbPath, avatarDataUrl: '' };
        }
        return form;
      });
    }

    return next;
  }

  function hydrateCardPortraits(card) {
    if (!isPlainObject(card)) return card;
    const next = deepClone(card);
    const hydrateTarget = target => {
      if (!isPlainObject(target)) return;
      if (!target.avatarDataUrl && target.avatarPath) {
        const res = readPortrait(target.avatarPath);
        if (res.ok) target.avatarDataUrl = res.dataUrl;
      }
    };
    hydrateTarget(next);
    if (Array.isArray(next.forms)) next.forms.forEach(hydrateTarget);
    if (Array.isArray(next.system?.forms)) next.system.forms.forEach(hydrateTarget);
    return next;
  }

  function hasPersistedState() {
    return fs.existsSync(campaignsFile);
  }

  function loadState({ hydratePortraits = true } = {}) {
    ensureDirs();
    const meta = readJsonSafe(campaignsFile, null);
    if (!meta) return { exists: false, state: null, rootDir };

    const cardFiles = fs.readdirSync(cardsDir).filter(f => f.endsWith('.json')).sort();
    const cards = [];
    for (const file of cardFiles) {
      const parsed = readJsonSafe(path.join(cardsDir, file), null);
      if (isPlainObject(parsed)) {
        cards.push(hydratePortraits ? hydrateCardPortraits(parsed) : parsed);
      }
    }

    const dicePresetsRaw = readJsonSafe(dicePresetsFile, []);
    const dicePresets = Array.isArray(dicePresetsRaw) ? dicePresetsRaw : [];

    return {
      exists: true,
      rootDir,
      state: {
        version: meta.version || 2,
        migratedFromLocalStorage: Boolean(meta.migratedFromLocalStorage),
        settings: isPlainObject(meta.settings) ? meta.settings : {},
        universes: Array.isArray(meta.universes) ? meta.universes : [],
        campaigns: Array.isArray(meta.campaigns) ? meta.campaigns : [],
        session: isPlainObject(meta.session) ? meta.session : {},
        cards,
        dicePresets,
      },
    };
  }

  function saveState(rawState, { markMigrated = false } = {}) {
    ensureDirs();
    if (!isPlainObject(rawState)) throw new Error('无效的跑团状态对象');
    const prevMeta = readJsonSafe(campaignsFile, null);
    const migratedFromLocalStorage = Boolean(
      markMigrated || rawState.migratedFromLocalStorage || prevMeta?.migratedFromLocalStorage,
    );

    const rawCards = Array.isArray(rawState.cards) ? rawState.cards : [];
    const writtenFiles = new Set();
    const persistedCards = [];

    for (const rawCard of rawCards) {
      if (!isPlainObject(rawCard)) continue;
      const cleanCard = externalizeCardPortraits(rawCard);
      const fileName = `${sanitizeSegment(cleanCard.id, 'card')}.json`;
      const absCardPath = resolveContained(cardsDir, fileName);
      writeJsonAtomicSync(absCardPath, cleanCard);
      writtenFiles.add(fileName);
      persistedCards.push(cleanCard);
    }

    // Prune deleted cards
    for (const existing of fs.readdirSync(cardsDir)) {
      if (existing.endsWith('.json') && !writtenFiles.has(existing)) {
        try {
          fs.unlinkSync(path.join(cardsDir, existing));
        } catch {
          // ignore
        }
      }
    }

    const dicePresets = Array.isArray(rawState.dicePresets) ? rawState.dicePresets : [];
    writeJsonAtomicSync(dicePresetsFile, dicePresets);

    const campaignsPayload = {
      schemaVersion: RPG_HOST_STORAGE_SCHEMA,
      version: rawState.version || 2,
      migratedFromLocalStorage,
      updatedAt: new Date().toISOString(),
      settings: isPlainObject(rawState.settings) ? rawState.settings : {},
      universes: Array.isArray(rawState.universes) ? rawState.universes : [],
      campaigns: Array.isArray(rawState.campaigns) ? rawState.campaigns : [],
      session: isPlainObject(rawState.session) ? rawState.session : {},
    };
    writeJsonAtomicSync(campaignsFile, campaignsPayload);

    return {
      ok: true,
      rootDir,
      cardCount: persistedCards.length,
      dicePresetCount: dicePresets.length,
      migratedFromLocalStorage,
      cards: persistedCards.map(c => ({
        id: c.id,
        avatarPath: c.avatarPath || '',
        avatarThumbPath: c.avatarThumbPath || '',
      })),
    };
  }

  function migrateFromLocalStorage(legacyState) {
    ensureDirs();
    const existing = loadState({ hydratePortraits: true });
    if (existing.exists && existing.state?.migratedFromLocalStorage) {
      return {
        ok: true,
        migrated: false,
        alreadyMigrated: true,
        state: existing.state,
      };
    }
    if (!isPlainObject(legacyState)) {
      return {
        ok: true,
        migrated: false,
        alreadyMigrated: false,
        state: existing.state,
      };
    }
    saveState(legacyState, { markMigrated: true });
    const loaded = loadState({ hydratePortraits: true });
    return {
      ok: true,
      migrated: true,
      alreadyMigrated: false,
      state: loaded.state,
    };
  }

  function campaignMemoryPath(campaignId) {
    const safeId = sanitizeSegment(campaignId, '');
    if (!safeId) throw new Error('写入隔离记忆房需要有效的 campaignId');
    return resolveContained(memoryRoomsDir, `${safeId}.json`);
  }

  function listCampaignMemories(campaignId) {
    ensureDirs();
    const file = campaignMemoryPath(campaignId);
    const data = readJsonSafe(file, null);
    if (!isPlainObject(data)) {
      return {
        ok: true,
        campaignId: String(campaignId),
        roomId: `rpg-campaign:${sanitizeSegment(campaignId, 'unknown')}`,
        entries: [],
      };
    }
    return {
      ok: true,
      campaignId: data.campaignId || String(campaignId),
      roomId: data.roomId || `rpg-campaign:${sanitizeSegment(campaignId, 'unknown')}`,
      ruleset: data.ruleset || '',
      campaignTitle: data.campaignTitle || '',
      entries: Array.isArray(data.entries) ? data.entries : [],
    };
  }

  function appendCampaignMemory({
    campaignId,
    campaignTitle = '',
    ruleset = '',
    chapterTitle = '',
    round = 1,
    summary = '',
    sections = {},
    participants = [],
  } = {}) {
    ensureDirs();
    const file = campaignMemoryPath(campaignId);
    const cleanSummary = String(summary || '').trim();
    if (!cleanSummary) throw new Error('记忆摘要不能为空');

    const now = Date.now();
    const iso = new Date(now).toISOString();
    const roomId = `rpg-campaign:${sanitizeSegment(campaignId, 'unknown')}`;
    const existing = readJsonSafe(file, null);
    const entries = Array.isArray(existing?.entries) ? existing.entries.slice() : [];

    const entry = {
      id: `rpgmem-${randomUUID()}`,
      campaignId: String(campaignId),
      campaignTitle: String(campaignTitle || existing?.campaignTitle || ''),
      ruleset: String(ruleset || existing?.ruleset || ''),
      chapterTitle: String(chapterTitle || ''),
      round: Number(round) || 1,
      timestamp: iso,
      createdAt: now,
      scope: 'rpg-campaign-isolated',
      isolatedRoom: roomId,
      summary: cleanSummary,
      sections: {
        keyEvents: String(sections?.keyEvents || '').trim(),
        characterChanges: String(sections?.characterChanges || '').trim(),
        loot: String(sections?.loot || '').trim(),
        npcRelations: String(sections?.npcRelations || '').trim(),
      },
      participants: Array.isArray(participants) ? participants.map(String).filter(Boolean) : [],
    };

    entries.unshift(entry);
    const doc = {
      schemaVersion: RPG_HOST_STORAGE_SCHEMA,
      scope: 'rpg-campaign-isolated',
      roomId,
      campaignId: String(campaignId),
      campaignTitle: entry.campaignTitle,
      ruleset: entry.ruleset,
      updatedAt: iso,
      entries,
    };
    writeJsonAtomicSync(file, doc);

    return {
      ok: true,
      roomId,
      filePath: file,
      entry,
      totalEntries: entries.length,
    };
  }

  return Object.freeze({
    rootDir,
    cardsDir,
    portraitsDir,
    memoryRoomsDir,
    hasPersistedState,
    loadState,
    saveState,
    migrateFromLocalStorage,
    savePortrait,
    readPortrait,
    listCampaignMemories,
    appendCampaignMemory,
  });
}
