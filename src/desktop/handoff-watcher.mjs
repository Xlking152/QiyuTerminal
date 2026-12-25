import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { containedPlainPath } from '../backup-service.mjs';
import { requireOk as check } from '../extension-contracts.mjs';
import { publicText } from '../providers/telemetry.mjs';

const MAX_FILE_BYTES = 64 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,100}\.json$/;

function ensurePlainDir(dir) {
  if (fs.existsSync(dir)) {
    check(!fs.lstatSync(dir).isSymbolicLink() && fs.statSync(dir).isDirectory(), 'handoff 目录不能是符号链接或非目录');
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
}

function atomicWriteJson(dir, filename, data) {
  const target = containedPlainPath(dir, path.join(dir, filename));
  const tmp = path.join(dir, `.${filename}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
  return target;
}

function parseHandoffPayload(rawObj, fallbackId) {
  check(rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj), '投递单必须是 JSON 对象');
  const rawId = rawObj.id === undefined || rawObj.id === '' ? fallbackId : String(rawObj.id).trim();
  check(SAFE_ID_RE.test(rawId), '投递单 id 格式无效');
  check(typeof rawObj.goal === 'string' && rawObj.goal.trim() && rawObj.goal.length <= 4000, '投递单缺少有效 goal');
  const mode = rawObj.mode === 'hive' ? 'hive' : 'single';
  const workers = Array.isArray(rawObj.workers)
    ? [...new Set(rawObj.workers.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))].slice(0, 3)
    : [];
  return {
    id: rawId,
    title: typeof rawObj.title === 'string' ? publicText(rawObj.title, 120) : '',
    goal: rawObj.goal.trim(),
    dir: typeof rawObj.dir === 'string' && rawObj.dir.trim() ? rawObj.dir.trim() : '',
    mode,
    lead: typeof rawObj.lead === 'string' && rawObj.lead.trim() ? rawObj.lead.trim() : '',
    workers,
    reviewer: typeof rawObj.reviewer === 'string' && rawObj.reviewer.trim() ? rawObj.reviewer.trim() : '',
    source: typeof rawObj.source === 'string' ? publicText(rawObj.source, 80) : 'external',
    createdAt: Number.isFinite(Number(rawObj.createdAt)) ? Number(rawObj.createdAt) : Date.now(),
  };
}

export function createHandoffWatcher(host, agents, work, root, { handoffDir, notify = () => {}, pollMs = 5000 } = {}) {
  const { db } = host;
  db.exec(`CREATE TABLE IF NOT EXISTS handoff_items(
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    task_id TEXT,
    record TEXT NOT NULL
  )`);

  const baseDir = handoffDir ? path.resolve(handoffDir) : path.resolve(root, '..', 'handoff');
  const pendingDir = path.join(baseDir, 'pending');
  const doneDir = path.join(baseDir, 'done');
  const rejectedFiles = new Set();
  let watcher = null;
  let debounce = null;
  let timer = null;
  let stopped = false;

  const ensureDirs = () => {
    ensurePlainDir(baseDir);
    ensurePlainDir(pendingDir);
    ensurePlainDir(doneDir);
  };

  const readRow = id => {
    const row = db.prepare('SELECT id, state, task_id, record FROM handoff_items WHERE id=?').get(id);
    return row ? { ...row, data: JSON.parse(row.record) } : null;
  };
  const saveRow = (id, state, taskId, data) => {
    db.prepare('INSERT OR REPLACE INTO handoff_items VALUES(?,?,?,?)').run(id, state, taskId || null, JSON.stringify(data));
  };
  const listVisible = () => db.prepare("SELECT id, state, task_id, record FROM handoff_items WHERE state IN ('pending','drafted') ORDER BY rowid DESC LIMIT 50")
    .all()
    .map(r => ({ ...JSON.parse(r.record), state: r.state, taskId: r.task_id || null }));

  const emit = (type, extra = {}) => {
    try { notify({ type, ...extra }); } catch {}
  };

  function archivePendingFile(filename, id) {
    if (!filename || !SAFE_FILENAME_RE.test(filename)) return;
    try {
      const src = containedPlainPath(pendingDir, path.join(pendingDir, filename));
      if (!fs.existsSync(src)) return;
      const dst = containedPlainPath(doneDir, path.join(doneDir, `${id}.request.json`));
      fs.renameSync(src, dst);
    } catch {}
  }

  function scan() {
    if (stopped) return [];
    const added = [];
    try {
      ensureDirs();
      const entries = fs.readdirSync(pendingDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!SAFE_FILENAME_RE.test(entry.name)) continue;
        const fullPath = path.join(pendingDir, entry.name);
        try {
          if (entry.isSymbolicLink()) continue;
          const safePath = containedPlainPath(pendingDir, fullPath);
          const stat = fs.lstatSync(safePath);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) {
            rejectedFiles.add(entry.name);
            continue;
          }
          const rawText = fs.readFileSync(safePath, 'utf8');
          const fallbackId = entry.name.slice(0, -5);
          const parsed = parseHandoffPayload(JSON.parse(rawText), fallbackId);
          // Skip items already processed or already carrying a receipt in done/.
          const existing = readRow(parsed.id);
          const doneReceipt = path.join(doneDir, `${parsed.id}.json`);
          if (existing) {
            if (['ignored', 'reviewed', 'done'].includes(existing.state)) {
              archivePendingFile(entry.name, parsed.id);
            }
            continue;
          }
          if (fs.existsSync(doneReceipt)) {
            saveRow(parsed.id, 'done', null, { ...parsed, filename: entry.name, detectedAt: Date.now() });
            archivePendingFile(entry.name, parsed.id);
            continue;
          }
          const record = { ...parsed, filename: entry.name, detectedAt: Date.now() };
          saveRow(parsed.id, 'pending', null, record);
          added.push(record);
        } catch {
          rejectedFiles.add(entry.name);
        }
      }
    } catch {}
    if (added.length) emit('handoff-updated', { added: added.map(x => x.id) });
    return added;
  }

  function start() {
    if (stopped || watcher) return;
    try { ensureDirs(); } catch { return; }
    scan();
    try {
      watcher = fs.watch(pendingDir, { persistent: false }, () => {
        if (stopped) return;
        clearTimeout(debounce);
        debounce = setTimeout(() => { scan(); }, 150);
        debounce.unref?.();
      });
      watcher.on?.('error', () => {});
    } catch {}
    if (pollMs > 0) {
      timer = setInterval(() => { scan(); }, pollMs);
      timer.unref?.();
    }
  }

  async function onWorkEvent(event) {
    if (!event?.taskId || !['reviewed', 'completed', 'interrupted'].includes(event.status)) return;
    const rows = db.prepare("SELECT id, state, task_id, record FROM handoff_items WHERE task_id=? AND state IN ('drafted','reviewed')").all(event.taskId);
    if (!rows.length) return;
    const tasks = await work({ operation: 'list' });
    const task = tasks.find(t => t.id === event.taskId);
    if (!task) return;
    ensureDirs();
    for (const row of rows) {
      const data = JSON.parse(row.record);
      const receipt = {
        id: data.id,
        taskId: task.id,
        batch: task.batch,
        mode: task.mode || 'single',
        status: task.status,
        safeMode: task.safeMode === true,
        summary: String(task.result || task.safeModeReason || task.error || '').slice(0, 8000),
        subtasks: Array.isArray(task.subtasks)
          ? task.subtasks.map(s => ({
              id: s.id,
              title: s.title,
              assignee: s.assignee,
              scope: s.scope,
              status: s.status,
              error: s.error || '',
            }))
          : [],
        review: String(task.review || '').slice(0, 8000),
        finishedAt: Date.now(),
      };
      atomicWriteJson(doneDir, `${data.id}.json`, receipt);
      archivePendingFile(data.filename, data.id);
      const nextState = task.status === 'reviewed' ? 'reviewed' : 'done';
      saveRow(data.id, nextState, task.id, { ...data, receiptStatus: task.status, finishedAt: receipt.finishedAt });
      emit('handoff-done', { id: data.id, taskId: task.id, status: task.status });
    }
  }

  function resolveDir(requested) {
    const candidate = requested || agents.config?.()?.workspace || '';
    check(candidate && path.isAbsolute(candidate), '请为外部投递任务指定有效本机绝对目录');
    const resolved = fs.realpathSync.native(candidate);
    check(fs.statSync(resolved).isDirectory(), '投递任务目标目录不存在');
    return resolved;
  }

  function pickVerifiedProfiles(cap = 'read') {
    return agents.ids().filter(id => agents.active(id) && agents.checks.get(id)?.capabilities.includes(cap));
  }

  async function manage(v = {}) {
    const op = v.operation;
    if (op === 'list') {
      scan();
      return listVisible();
    }
    if (op === 'scan') {
      scan();
      return listVisible();
    }
    if (op === 'ignore') {
      check(typeof v.id === 'string' && SAFE_ID_RE.test(v.id), '投递单编号无效');
      const row = readRow(v.id);
      check(row && ['pending', 'drafted'].includes(row.state), '投递单不存在或已处理');
      ensureDirs();
      atomicWriteJson(doneDir, `${row.data.id}.json`, {
        id: row.data.id,
        taskId: row.task_id || null,
        status: 'ignored',
        summary: '已由用户在任务中心忽略归档',
        subtasks: [],
        review: '',
        finishedAt: Date.now(),
      });
      archivePendingFile(row.data.filename, row.data.id);
      saveRow(row.data.id, 'ignored', row.task_id, { ...row.data, ignoredAt: Date.now() });
      emit('handoff-ignored', { id: row.data.id });
      return true;
    }
    if (op === 'draft') {
      check(typeof v.id === 'string' && SAFE_ID_RE.test(v.id), '投递单编号无效');
      const row = readRow(v.id);
      check(row && row.state === 'pending', '该投递单已载入或已归档');
      const d = row.data;
      const mode = v.mode === 'hive' || d.mode === 'hive' ? 'hive' : 'single';
      const dir = resolveDir(v.dir || d.dir);
      const verifiedRead = pickVerifiedProfiles('read');
      check(verifiedRead.length > 0, '请先核验至少一位助手的工作能力');
      const verifiedExec = pickVerifiedProfiles('execute');
      // STRICTLY draft (read-only) — NEVER auto-execute external handoff drops!
      let draftReq;
      if (mode === 'hive') {
        const lead = v.lead || (verifiedRead.includes(d.lead) ? d.lead : verifiedRead[0]);
        const fromItem = (d.workers || []).filter(id => verifiedRead.includes(id));
        const fromReq = Array.isArray(v.workers) ? v.workers.filter(id => verifiedRead.includes(id)) : [];
        const workers = fromReq.length ? fromReq : fromItem.length ? fromItem : (verifiedExec.length ? verifiedExec : verifiedRead).slice(0, 3);
        const reviewer = v.reviewer || (verifiedRead.includes(d.reviewer) ? d.reviewer : lead);
        draftReq = { operation: 'draft', mode: 'hive', actor: lead, lead, workers, reviewer, goal: d.goal, dir };
      } else {
        const actor = v.actor || (verifiedRead.includes(d.lead) ? d.lead : (verifiedExec[0] || verifiedRead[0]));
        const reviewer = v.reviewer || (verifiedRead.includes(d.reviewer) ? d.reviewer : '');
        draftReq = { operation: 'draft', mode: 'single', actor, reviewer, goal: d.goal, dir };
      }
      const task = await work(draftReq);
      saveRow(d.id, 'drafted', task.id, { ...d, draftedAt: Date.now(), dir });
      emit('handoff-drafted', { id: d.id, taskId: task.id });
      return { item: { ...d, state: 'drafted', taskId: task.id }, task };
    }
    throw new Error('未知的 handoff 操作');
  }

  function stop() {
    stopped = true;
    clearTimeout(debounce);
    clearInterval(timer);
    try { watcher?.close?.(); } catch {}
    watcher = null;
  }

  start();
  return { manage, scan, onWorkEvent, stop, dirs: { baseDir, pendingDir, doneDir }, rejectedFiles };
}
