const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];
const SLUG_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh)$/i;
const NAME_SUFFIX_RE = /\s*\((?:low|medium|high|xhigh|extra)\)\s*$/i;

/** Split an AGY model slug like `gemini-helium-low` into family id, effort, and clean label. */
export function splitAgyModelSlug(id, displayName = '') {
  const rawId = String(id || '').trim();
  const match = rawId.match(SLUG_SUFFIX_RE);
  if (!match) return null;
  const baseId = match[1];
  const effort = match[2].toLowerCase();
  const rawName = String(displayName || rawId).trim();
  const baseName = rawName.replace(NAME_SUFFIX_RE, '').trim() || baseId;
  return { baseId, effort, baseName };
}

/**
 * Fold AGY models sharing `-low/-medium/-high/-xhigh` suffixes into family entries.
 * Models without effort suffixes (e.g. `gemini-pro-orchestrator*`) remain standalone entries.
 */
export function foldAgyModels(models = []) {
  const entries = [];
  const byId = new Map();
  for (const item of Array.isArray(models) ? models : []) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const label = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id;
    const split = splitAgyModelSlug(id, label);
    if (split) {
      let group = byId.get(split.baseId);
      if (!group) {
        group = { id: split.baseId, name: split.baseName, hasEfforts: true, efforts: {}, isDefault: false };
        byId.set(split.baseId, group);
        entries.push(group);
      }
      group.efforts[split.effort] = id;
      if (item.isDefault === true) group.isDefault = true;
    } else if (!byId.has(id)) {
      const entry = { id, name: label, hasEfforts: false, efforts: {}, isDefault: item.isDefault === true };
      byId.set(id, entry);
      entries.push(entry);
    }
  }
  for (const group of entries) {
    if (!group.hasEfforts) continue;
    const ordered = {};
    for (const key of EFFORT_ORDER) {
      if (group.efforts[key]) ordered[key] = group.efforts[key];
    }
    group.efforts = ordered;
  }
  return entries;
}

/** Map saved `{ model, effort }` back to `{ familyId, effort, isCustom, customModel }`. */
export function unpackAgySelection(savedModel = '', savedEffort = 'medium', folded = []) {
  const model = String(savedModel || '').trim();
  const fallbackEffort = EFFORT_ORDER.includes(String(savedEffort || '').toLowerCase())
    ? String(savedEffort).toLowerCase()
    : 'medium';
  if (!model) return { familyId: '', effort: fallbackEffort, isCustom: false, customModel: '' };
  for (const entry of folded) {
    if (entry.hasEfforts) {
      const match = Object.entries(entry.efforts).find(([, slug]) => slug === model);
      if (match) return { familyId: entry.id, effort: match[0], isCustom: false, customModel: '' };
    }
    if (entry.id === model) {
      const eff = entry.hasEfforts
        ? (entry.efforts[fallbackEffort] ? fallbackEffort : Object.keys(entry.efforts)[0] || fallbackEffort)
        : fallbackEffort;
      return { familyId: entry.id, effort: eff, isCustom: false, customModel: '' };
    }
  }
  return { familyId: 'custom', effort: fallbackEffort, isCustom: true, customModel: model };
}

/** Pick the real AGY slug to persist when saving `{ familyId, effort, customModel }`. */
export function resolveAgySaveModel(familyId = '', effort = 'medium', customModel = '', folded = []) {
  const eff = EFFORT_ORDER.includes(String(effort || '').toLowerCase())
    ? String(effort).toLowerCase()
    : 'medium';
  if (!familyId) return { model: '', effort: eff };
  if (familyId === 'custom') return { model: String(customModel || '').trim(), effort: eff };
  const entry = folded.find(x => x.id === familyId);
  if (!entry) return { model: String(familyId).trim(), effort: eff };
  if (!entry.hasEfforts) return { model: entry.id, effort: eff };
  const chosenEff = entry.efforts[eff]
    ? eff
    : (entry.efforts.medium ? 'medium' : Object.keys(entry.efforts)[0] || eff);
  return { model: entry.efforts[chosenEff] || entry.id, effort: chosenEff };
}
