import fs from 'node:fs';
import { RELEASE } from '../version.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { containedPlainPath } from '../backup-service.mjs';
import { requireOk as check } from '../extension-contracts.mjs';

const MAX_SOUL_CHARS = 2400;
const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function clip(value, max) {
  const clean = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

function oneLine(value, max) {
  return clip(String(value ?? '').replace(/\s+/g, ' '), max);
}

function formatTime(ts) {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function readImportedNotes(db, profileId) {
  if (!db) return [];
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_archive'").get();
    if (!exists) return [];
    const now = Date.now();
    return db.prepare(
      "SELECT id, title, original, changed FROM (SELECT id, json_extract(original,'$.title') AS title, original, changed FROM library_archive WHERE kind='memory' AND profile=? AND (expires IS NULL OR expires>?)) ORDER BY changed DESC LIMIT 40"
    ).all(profileId, now).map(row => {
      let parsed = {};
      try { parsed = JSON.parse(row.original || '{}'); } catch {}
      let edited = {};
      try {
        const hasEdits = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_edits'").get();
        if (hasEdits) {
          const e = db.prepare('SELECT payload FROM library_edits WHERE id=? ORDER BY revision DESC LIMIT 1').get(row.id);
          if (e?.payload) edited = JSON.parse(e.payload);
        }
      } catch {}
      return {
        title: String(edited.title ?? parsed.title ?? row.title ?? '补充记忆').trim(),
        content: String(edited.content ?? parsed.content ?? '').trim(),
        updated_at: row.changed || 0,
      };
    }).filter(n => n.content);
  } catch {
    return [];
  }
}

export function buildCompactSoul({ profile, notes = [], exportedAt = Date.now() } = {}) {
  const displayName = oneLine(profile?.name || profile?.label || profile?.id || '未命名助手', 40);
  const bio = clip(profile?.bio || '', 420);

  // Deduplicate by title+content and sort newest first.
  const seen = new Set();
  const sorted = [...notes]
    .filter(n => n && typeof n.content === 'string' && n.content.trim())
    .sort((a, b) => (Number(b.updated_at || b.changed) || 0) - (Number(a.updated_at || a.changed) || 0))
    .filter(n => {
      const k = `${String(n.title || '').trim()}::${n.content.trim()}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

  const selfNotes = sorted.filter(n => n.title === '自我理解').slice(0, 2);
  const expNotes = sorted.filter(n => n.title === '重要经历').slice(0, 5);
  const extraNotes = sorted.filter(n => n.title !== '自我理解' && n.title !== '重要经历').slice(0, 5);

  const lines = [
    `# ${displayName} · SOUL.md`,
    '',
    `> 真源：栖羽终端 ${RELEASE}（唯一主真源） · 档案 \`${profile.id}\` v${profile.revision || 1} · 同步于 ${formatTime(exportedAt)}`,
    '',
    '## 身份与简介',
    bio || '（暂未填写身份介绍，可在「私人藏书室 → 编辑档案」补充。）',
  ];

  if (selfNotes.length) {
    lines.push('', '## 自我理解');
    for (const n of selfNotes) lines.push(`- ${clip(n.content, 240)}`);
  }

  if (expNotes.length) {
    lines.push('', '## 重要经历');
    for (const n of expNotes) lines.push(`- ${oneLine(n.content, 160)}`);
  }

  if (extraNotes.length) {
    lines.push('', '## 核心补充记忆');
    for (const n of extraNotes) {
      const tag = oneLine(n.title || '补充记忆', 24);
      lines.push(`- [${tag}] ${oneLine(n.content, 140)}`);
    }
  }

  const footer = '\n\n---\n_由栖羽终端自动精炼导出；请勿反向手改覆盖主库，如需更新请在终端确认后重新同步。_\n';
  let body = lines.join('\n');
  if (body.length + footer.length > MAX_SOUL_CHARS) {
    body = clip(body, MAX_SOUL_CHARS - footer.length);
  }
  return body + footer;
}

export function createSoulSync(host, agents, root) {
  const baseRoot = path.resolve(root);
  const soulDir = path.join(baseRoot, '记忆资料', 'SOUL');

  async function collect(profileId) {
    check(typeof profileId === 'string' && PROFILE_ID_RE.test(profileId), '助手档案编号无效');
    const profile = agents.profile(profileId);
    let localNotes = [];
    try {
      const res = await agents.manage({ operation: 'notes', id: profileId });
      if (Array.isArray(res)) localNotes = res;
    } catch {}
    const importedNotes = readImportedNotes(host?.db, profileId);
    const exportedAt = Date.now();
    const markdown = buildCompactSoul({ profile, notes: [...localNotes, ...importedNotes], exportedAt });
    const filePath = containedPlainPath(baseRoot, path.join(soulDir, `${profileId}.md`));
    return {
      profileId,
      name: profile.name || profile.id,
      revision: profile.revision || 1,
      markdown,
      length: markdown.length,
      filePath,
      exportedAt,
    };
  }

  async function exportSoul(profileId) {
    const data = await collect(profileId);
    containedPlainPath(baseRoot, soulDir);
    fs.mkdirSync(soulDir, { recursive: true, mode: 0o700 });
    const target = containedPlainPath(soulDir, data.filePath);
    const tmp = path.join(soulDir, `.${profileId}.${randomUUID().slice(0, 8)}.tmp`);
    try {
      fs.writeFileSync(tmp, data.markdown, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw error;
    }
    return data;
  }

  return async function manageSoul(v = {}) {
    if (v.operation === 'preview') return collect(v.id);
    if (v.operation === 'export') return exportSoul(v.id);
    throw new Error('未知的 SOUL 同步操作');
  };
}
