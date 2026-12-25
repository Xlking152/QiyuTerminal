import { spawn, execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyCommand } from './agy-command.mjs';
import { AcpClient, hasModelEffortSuffix } from './acp-client.mjs';
import { publicText } from './telemetry.mjs';

const AUTH_ERROR_RE = /(?:authentication\s+required|not\s+authenticated|unauthenticated|unauthorized|please\s+(?:run\s+)?`?agy\s+login`?|sign\s+in\s+first|no\s+cached\s+credentials|login\s+required)/i;
const QUOTA_ERROR_RE = /(?:quota\s+exceeded|rate\s+limit|usage\s+limit|out\s+of\s+quota|exhausted)/i;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const cleanError = value => String(value?.message ?? value ?? '未知错误')
  .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[已隐藏密钥]')
  .replace(/\bsk-[\w-]+/g, '[已隐藏密钥]')
  .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]');

const abortError = () => Object.assign(new Error('AGY 任务已停止。'), { name: 'AbortError' });

function clampPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  if (num < 0) return 0;
  if (num > 100) return 100;
  return Math.round(num);
}

function normalizeResetAt(value) {
  if (!value) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
    return value.trim().slice(0, 64);
  }
  return undefined;
}

function windowLabel(bucket) {
  const w = String(bucket?.window || '').toLowerCase();
  if (w === '5h') return '5h 窗口';
  if (w === 'weekly') return '周窗口';
  return publicText(bucket?.name || bucket?.id || '额度窗口', 32) || '额度窗口';
}

/** Parse `agy models` tab-separated output (`<slug>\t<Display Name>`) into normalized model entries. */
export function parseModelsOutput(stdout = '') {
  const text = String(stdout || '').trim();
  if (!text) return [];
  const seen = new Set();
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line) || /^[-=|+]+$/.test(line) || /^(?:model|slug|id|available\s+models)\b/i.test(line)) continue;
    const parts = line.split('\t').map(s => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const id = parts[0];
    if (!/^[a-z0-9][a-z0-9._:/-]{0,99}$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = parts[1] || id;
    out.push({
      id,
      name: publicText(label, 120) || id,
      isDefault: false,
    });
  }
  return out;
}

/**
 * Parse real `agy usage --json` output (`command.data.groups[].buckets[]`) into normalized quota snapshot.
 * Selects the group matching `model` (`claude-*` -> `3p-*`, others -> `gemini-*`).
 */
export function parseUsageOutput(stdout = '', now = Date.now(), { model = '' } = {}) {
  const text = String(stdout || '').trim();
  if (!text) {
    return { provider: 'agy', ok: false, level: 'unknown', summary: '未读取到 AGY 额度', items: [], fetchedAt: now };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { provider: 'agy', ok: false, level: 'unknown', summary: 'AGY 额度输出非有效 JSON', items: [], fetchedAt: now };
  }

  const groups = Array.isArray(parsed?.command?.data?.groups) ? parsed.command.data.groups : null;
  if (!groups || !groups.length) {
    return { provider: 'agy', ok: false, level: 'unknown', summary: '未解析到 AGY 有效额度字段', items: [], fetchedAt: now };
  }

  const wantThirdParty = /^claude-/i.test(String(model || '').trim());
  const pickGroup = () => {
    const exact = groups.find(g => {
      const buckets = Array.isArray(g?.buckets) ? g.buckets : [];
      if (wantThirdParty) {
        return buckets.some(b => /^3p-/i.test(String(b?.id || ''))) || /claude|gpt/i.test(String(g?.name || ''));
      }
      return buckets.some(b => /^gemini-/i.test(String(b?.id || ''))) || /gemini/i.test(String(g?.name || ''));
    });
    return exact || null;
  };

  const selectedGroup = pickGroup();
  const sourceGroups = selectedGroup ? [selectedGroup] : groups;
  const items = [];
  for (const g of sourceGroups) {
    const buckets = Array.isArray(g?.buckets) ? g.buckets : [];
    for (const b of buckets) {
      if (!b || typeof b !== 'object') continue;
      if (typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue;
      const rem = clampPercent(b.remaining_fraction * 100);
      if (rem == null) continue;
      const resetAt = normalizeResetAt(b.reset_time);
      items.push({
        id: typeof b.id === 'string' ? b.id : undefined,
        window: typeof b.window === 'string' ? b.window : undefined,
        label: windowLabel(b),
        remainingPercent: rem,
        usedPercent: 100 - rem,
        ...(resetAt ? { resetAt } : {}),
      });
    }
  }

  if (!items.length) {
    return { provider: 'agy', ok: false, level: 'unknown', summary: '未解析到 AGY 有效额度字段', items: [], fetchedAt: now };
  }

  const minRem = Math.min(...items.map(i => i.remainingPercent));
  const level = minRem <= 2 ? 'critical' : minRem <= 15 ? 'high' : 'normal';
  const groupTag = selectedGroup?.name
    ? (/claude|gpt/i.test(selectedGroup.name) ? 'Claude/GPT' : 'Gemini')
    : 'AGY';
  const summary = `${groupTag} · ${items.slice(0, 2).map(i => `${i.label}剩余 ${i.remainingPercent}%`).join(' · ')}`;
  return {
    provider: 'agy',
    ok: true,
    level,
    plan: groupTag,
    summary,
    items: items.slice(0, 8),
    fetchedAt: now,
  };
}

function summarizeToolPermission(params) {
  const tc = params?.toolCall || {};
  const title = publicText(tc.title || tc.name || tc.kind || '工具操作', 80) || '工具操作';
  let detail = '';
  if (typeof tc.rawInput === 'string') detail = publicText(tc.rawInput, 360);
  else if (tc.rawInput && typeof tc.rawInput === 'object') {
    try { detail = publicText(JSON.stringify(tc.rawInput), 360); } catch {}
  }
  return { tool: title, summary: detail || title };
}

const FILE_PATH_KEYS = new Set([
  'path', 'filepath', 'file_path', 'targetpath', 'target_path', 'targetfile', 'target_file',
  'absolutepath', 'absolute_path', 'directorypath', 'directory_path', 'searchpath', 'search_path',
  'dir', 'directory', 'cwd', 'workingdirectory', 'working_directory', 'destination', 'dest',
  'source', 'src', 'file', 'filename', 'folder',
]);
const FILE_LIST_KEYS = new Set(['files', 'paths', 'targets', 'directories']);
const CMD_KEYS = ['commandline', 'command', 'cmd', 'script'];
const MAX_PERMISSION_LOGS = 100;

const cmpPath = value => (process.platform === 'win32' ? value.toLowerCase() : value);

function normalizeRealPath(rawPath, baseDir = '') {
  if (typeof rawPath !== 'string') return null;
  let value = rawPath.trim();
  if (!value || /[\0\r\n]/.test(value)) return null;
  if (/^file:\/\//i.test(value)) {
    try { value = fileURLToPath(value); } catch { return null; }
  }
  // Reject home shortcuts, env var expansions, extended device prefixes, and UNC network paths.
  if (/^(?:~(?:$|[\\/])|\$|\$\{|%[A-Za-z_][A-Za-z0-9_]*%|\\\\[?.]\\|\\\\[^\\/]+)/.test(value)) {
    return null;
  }
  if (/\$env:|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOME|SYSTEMROOT|WINDIR|PROGRAMFILES|TEMP|TMP)%/i.test(value)) {
    return null;
  }
  let candidate = path.isAbsolute(value) ? path.resolve(value) : (baseDir ? path.resolve(baseDir, value) : '');
  if (!candidate) return null;
  const tail = [];
  let cursor = candidate;
  let hops = 0;
  while (true) {
    let stat = null;
    try { stat = fsSync.lstatSync(cursor); } catch {}
    if (stat) {
      if (stat.isSymbolicLink() && !fsSync.existsSync(cursor)) {
        // Resolve dangling symlink target so it cannot bypass the cwd boundary check.
        if (++hops > 16) return null;
        let target;
        try { target = fsSync.readlinkSync(cursor); } catch { return null; }
        cursor = path.isAbsolute(target) ? path.resolve(target) : path.resolve(path.dirname(cursor), target);
        continue;
      }
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = fsSync.existsSync(cursor) ? fsSync.realpathSync.native(cursor) : cursor;
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

function isInsideRoot(targetReal, rootReal) {
  if (!targetReal || !rootReal) return false;
  const rel = path.relative(cmpPath(rootReal), cmpPath(targetReal));
  return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function isSamePath(targetReal, rootReal) {
  if (!targetReal || !rootReal) return false;
  return cmpPath(targetReal) === cmpPath(rootReal);
}

const DANGEROUS_CMD_RE = new RegExp([
  String.raw`(?:^|[\s;&|])rm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|--recursive\b.*--force\b|--force\b.*--recursive\b|-[a-z]*r[a-z]*\s+(?:\/|\*|~|\.\.))`,
  String.raw`(?:^|[\s;&|])(?:rmdir|rd)\s+(?:\/[sq]\b|\s+-[a-z]*r)`,
  String.raw`(?:^|[\s;&|])(?:del|erase)\s+(?:.*\/[sqf]\b)`,
  String.raw`(?:^|[\s;&|])remove-item\b(?=.*(?:-recurse|-force))`,
  String.raw`(?:^|[\s;&|])(?:format|diskpart|fdisk|mkfs(?:\.[a-z0-9]+)?|bcdedit|schtasks|sc\s+(?:delete|stop|config)|reg\s+(?:delete|add|import)|icacls|takeown|cacls|chown|chmod\s+-[a-z]*r|taskkill|stop-process|pkill|kill\s+-9|shutdown|reboot|restart-computer|stop-computer|sudo|su|runas)\b`,
  String.raw`(?:^|[\s;&|])(?:start-process\b.*-verb\s+runas)`,
  String.raw`(?:^|[\s;&|])(?:invoke-expression|iex)\b`,
  String.raw`(?:^|[\s;&|])(?:powershell|pwsh)\b.*-(?:e|ec|enc|encodedcommand)\b`,
  String.raw`(?:curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm)\b.*\|.*(?:sh|bash|zsh|pwsh|powershell|iex|python|node)\b`,
  String.raw`(?:^|[\s;&|])git\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f|rebase|filter-branch|config\s+--global)\b`,
  String.raw`(?:^|[\s;&|])(?:npm|pnpm|yarn)\s+publish\b`,
  String.raw`(?:^|[\s;&|])docker\s+(?:rm|rmi|system\s+prune)\b`,
  String.raw`(?:^|[\s;&|])find\b.*(?:-delete|-exec\s+rm\b)`,
  String.raw`\$\(|\$\{|\x60`,
].join('|'), 'i');

const OUTSIDE_SYSTEM_RE = /(?:^|[\s"'=<>])(?:~[\\/]|\/(?:etc|root|home|var|usr|bin|sbin|tmp|opt|mnt|proc|sys|dev|boot)(?:[\\/\s"'`;|&)]|$)|[A-Za-z]:[\\/](?:windows|program\s*files(?:\s*\(x86\))?|users)(?:[\\/\s"'`;|&)]|$)|\\\\[^\\/\s]+[\\/])/i;

const SAFE_CMD_HEADS = new Set([
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno',
  'python', 'python3', 'pytest', 'pip', 'pip3',
  'cargo', 'rustc', 'go', 'dotnet', 'javac', 'java', 'mvn', 'gradle',
  'tsc', 'eslint', 'prettier', 'vitest', 'jest', 'mocha', 'make', 'cmake',
  'git', 'ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc',
  'grep', 'rg', 'find', 'findstr', 'echo', 'mkdir', 'touch', 'cp', 'mv',
  'sort', 'uniq', 'more', 'cd', 'pushd', 'popd',
  'get-childitem', 'get-content', 'select-string', 'select-object',
  'measure-object', 'format-table', 'format-list', 'out-string',
  'sort-object', 'test-path', 'resolve-path', 'new-item', 'copy-item',
  'move-item', 'set-location', 'sl',
]);

const SAFE_GIT_SUBCMDS = new Set(['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'grep', 'add', 'commit']);

function tokenizeSegment(segment) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function splitCommandSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === quote && cmd[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === '|' && cmd[i + 1] === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function checkCommandPaths(tokens, baseDir, rootReal) {
  for (let i = 0; i < tokens.length; i++) {
    let tok = tokens[i];
    if (!tok) continue;
    // Strip leading redirection operators like >file or 2>file.
    const redirMatch = /^(?:\d?>>?|<)(.+)$/.exec(tok);
    if (redirMatch) tok = redirMatch[1];
    // Handle --flag=value
    const eqIdx = tok.indexOf('=');
    if (tok.startsWith('-') && eqIdx > 0) tok = tok.slice(eqIdx + 1);
    if (!tok) continue;
    if (/^(?:https?|ftp):\/\//i.test(tok)) continue;
    // Detect Windows absolute paths, POSIX absolute paths (not simple CLI flags like /s /b), or env/home paths.
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(tok);
    const isUnc = /^\\\\[^\\/]/.test(tok);
    const isPosixAbs = /^\/[^/\s]+[\\/][^/\s]*|^\/(?:etc|root|home|var|usr|bin|sbin|tmp|opt|mnt|proc|sys|dev|boot)(?:$|[\\/])/i.test(tok);
    const isHomeOrEnv = /^(?:~(?:$|[\\/])|\$env:|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOME|SYSTEMROOT|WINDIR|PROGRAMFILES|TEMP|TMP)%)/i.test(tok);
    const hasTraversal = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(tok);
    if (isUnc || isHomeOrEnv) return { ok: false, reason: `命令包含禁止的外部/环境变量路径：${publicText(tok, 80)}` };
    if (isWinAbs || isPosixAbs || hasTraversal) {
      const resolved = normalizeRealPath(tok, baseDir);
      if (!resolved || !isInsideRoot(resolved, rootReal)) {
        return { ok: false, reason: `命令路径越出已批准任务目录：${publicText(tok, 80)}` };
      }
    }
  }
  return { ok: true };
}

function collectToolPaths(toolCall) {
  const paths = [];
  const locations = Array.isArray(toolCall?.locations) ? toolCall.locations : [];
  for (const loc of locations) {
    if (typeof loc?.path === 'string' && loc.path.trim()) paths.push(loc.path.trim());
  }
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 3) return;
    for (const [k, v] of Object.entries(node)) {
      const lk = k.toLowerCase();
      if (FILE_PATH_KEYS.has(lk) && typeof v === 'string' && v.trim()) {
        paths.push(v.trim());
      } else if (FILE_LIST_KEYS.has(lk) && Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === 'string' && item.trim()) paths.push(item.trim());
        }
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        visit(v, depth + 1);
      }
    }
  };
  if (toolCall?.rawInput && typeof toolCall.rawInput === 'object') visit(toolCall.rawInput);
  return [...new Set(paths)];
}

function extractCommandInfo(toolCall) {
  const raw = toolCall?.rawInput;
  if (typeof raw === 'string' && raw.trim()) return { command: raw.trim(), cwd: '' };
  if (!raw || typeof raw !== 'object') return { command: '', cwd: '' };
  let command = '';
  for (const [k, v] of Object.entries(raw)) {
    if (CMD_KEYS.includes(k.toLowerCase()) && typeof v === 'string' && v.trim()) {
      command = v.trim();
      break;
    }
  }
  let cwd = '';
  for (const [k, v] of Object.entries(raw)) {
    if (['cwd', 'workingdirectory', 'working_directory'].includes(k.toLowerCase()) && typeof v === 'string' && v.trim()) {
      cwd = v.trim();
      break;
    }
  }
  return { command, cwd };
}

/**
 * Strict fail-closed permission guard for `local.agy` when running human-approved
 * task-center `execute` operations inside `approvedCwd`.
 */
export function evaluateWorkPermission(params, approvedCwd) {
  const { tool, summary } = summarizeToolPermission(params);
  let rootReal;
  try {
    if (typeof approvedCwd !== 'string' || !path.isAbsolute(approvedCwd)) {
      return { allow: false, tool, summary, reason: '已批准任务目录无效（非绝对路径），已硬拒绝' };
    }
    rootReal = fsSync.realpathSync.native(approvedCwd);
    if (!fsSync.statSync(rootReal).isDirectory()) {
      return { allow: false, tool, summary, reason: '已批准任务目录不是有效文件夹，已硬拒绝' };
    }
  } catch {
    return { allow: false, tool, summary, reason: '已批准任务目录无法归一化或不存在，已硬拒绝' };
  }

  const tc = params?.toolCall || {};
  const kind = String(tc.kind || '').toLowerCase();
  const titleLower = String(tc.title || tc.name || '').toLowerCase();
  const cmdInfo = extractCommandInfo(tc);
  const isCommand = kind === 'execute' || Boolean(cmdInfo.command) || /\b(?:shell|bash|powershell|pwsh|cmd|terminal|exec|run_command)\b/.test(titleLower);

  if (isCommand) {
    const cmd = cmdInfo.command;
    if (!cmd) return { allow: false, tool, summary, reason: '命令内容为空，无法校验安全性，已硬拒绝' };
    if (/[\0]/.test(cmd)) return { allow: false, tool, summary, reason: '命令包含非法空字节，已硬拒绝' };
    let effectiveCwd = rootReal;
    if (cmdInfo.cwd) {
      const resolvedCwd = normalizeRealPath(cmdInfo.cwd, rootReal);
      if (!resolvedCwd || !isInsideRoot(resolvedCwd, rootReal)) {
        return { allow: false, tool, summary, reason: `命令工作目录越界：${publicText(cmdInfo.cwd, 100)}` };
      }
      effectiveCwd = resolvedCwd;
    }
    if (DANGEROUS_CMD_RE.test(cmd)) {
      return { allow: false, tool, summary, reason: '检测到高危破坏或提权命令，已硬拒绝' };
    }
    if (OUTSIDE_SYSTEM_RE.test(cmd)) {
      const maybePaths = cmd.match(/(?:~[\\/]\S+|\/(?:etc|root|home|var|usr|bin|sbin|tmp|opt|mnt|proc|sys|dev|boot)[^\s"'`;|&)]*|[A-Za-z]:[\\/][^\s"'`;|&)]*|\\\\[^\\/\s]+[\\/][^\s"'`;|&)]*)/gi) || [];
      for (const mp of maybePaths) {
        const resolved = normalizeRealPath(mp, effectiveCwd);
        if (!resolved || !isInsideRoot(resolved, rootReal)) {
          return { allow: false, tool, summary, reason: `命令试图访问任务目录外部路径：${publicText(mp, 100)}` };
        }
      }
    }
    const segments = splitCommandSegments(cmd);
    if (!segments.length) return { allow: false, tool, summary, reason: '未解析到可执行命令段，已硬拒绝' };
    let curDir = effectiveCwd;
    for (const seg of segments) {
      const tokens = tokenizeSegment(seg);
      if (!tokens.length) continue;
      const headRaw = path.basename(tokens[0]).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
      if (!SAFE_CMD_HEADS.has(headRaw)) {
        return { allow: false, tool, summary, reason: `非白名单常规命令（${publicText(headRaw, 32)}），已硬拒绝` };
      }
      if (headRaw === 'git') {
        const sub = (tokens[1] || '').toLowerCase();
        if (!SAFE_GIT_SUBCMDS.has(sub)) {
          return { allow: false, tool, summary, reason: `禁止的 git 子命令（${publicText(sub || '未知', 32)}），已硬拒绝` };
        }
      }
      const pathCheck = checkCommandPaths(tokens.slice(1), curDir, rootReal);
      if (!pathCheck.ok) return { allow: false, tool, summary, reason: pathCheck.reason };
      if (headRaw === 'cd' || headRaw === 'set-location' || headRaw === 'sl' || headRaw === 'pushd') {
        const target = tokens.slice(1).find(t => !t.startsWith('-'));
        if (!target) return { allow: false, tool, summary, reason: '切换目录命令缺少目标路径，已硬拒绝' };
        const nextDir = normalizeRealPath(target, curDir);
        if (!nextDir || !isInsideRoot(nextDir, rootReal)) {
          return { allow: false, tool, summary, reason: `禁止切换到任务目录之外：${publicText(target, 100)}` };
        }
        curDir = nextDir;
      }
    }
    return { allow: true, tool, summary, reason: '任务目录内常规命令，已放行' };
  }

  // File / directory / search operations
  const toolPaths = collectToolPaths(tc);
  if (!toolPaths.length) {
    return { allow: false, tool, summary, reason: '未检测到可核验的目标路径（fail-closed），已硬拒绝' };
  }
  const isDelete = kind === 'delete' || /\b(?:delete|remove|unlink|rm)\b/.test(titleLower);
  for (const p of toolPaths) {
    const resolved = normalizeRealPath(p, rootReal);
    if (!resolved || !isInsideRoot(resolved, rootReal)) {
      return { allow: false, tool, summary, reason: `文件路径越出已批准任务目录：${publicText(p, 120)}` };
    }
    if (isDelete && isSamePath(resolved, rootReal)) {
      return { allow: false, tool, summary, reason: '禁止删除任务根目录本身，已硬拒绝' };
    }
  }
  return { allow: true, tool, summary, reason: `任务目录内文件操作（${toolPaths.length} 项），已放行` };
}

async function encodeImageBlocks(attachments) {
  const blocks = [];
  for (const item of (Array.isArray(attachments) ? attachments : []).slice(0, 8)) {
    if (item?.type !== 'image' || item?.status !== 'downloaded' || !item?.localPath) continue;
    try {
      const stat = await fs.lstat(item.localPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) continue;
      const buf = await fs.readFile(item.localPath);
      let mimeType = 'image/png';
      if (buf.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) mimeType = 'image/jpeg';
      else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') mimeType = 'image/webp';
      else if (/^GIF8[79]a/.test(buf.toString('ascii', 0, 6))) mimeType = 'image/gif';
      blocks.push({ type: 'image', data: buf.toString('base64'), mimeType });
    } catch {}
  }
  return blocks;
}

/**
 * Official Antigravity CLI (agy) provider powered by persistent `agy acp --stdio --sandbox`.
 * Uses cached personal Google OAuth subscription auth. Never passes `--dangerously-skip-permissions`.
 */
export class AgyProvider {
  constructor({
    cwd,
    bin = 'agy',
    home,
    model,
    reasoningEffort,
    qqMode = false,
    qqSandbox = null,
    isolateCustomizations = false,
    spawnProcess = spawn,
    execFileProcess = execFile,
    requestTimeoutMs = 30_000,
    usageCacheTtlMs = 60_000,
    resolveCommand = spawnProcess === spawn ? resolveAgyCommand : async ({ bin: b }) => ({ file: b || 'agy', args: [] }),
  } = {}) {
    if (!cwd) throw new Error('AGY 需要明确的工作目录。');
    this.cwd = cwd;
    this.bin = bin;
    this.home = home ? path.resolve(home) : path.join(os.homedir(), '.gemini', 'antigravity-cli');
    this.model = typeof model === 'string' && model.trim() ? model.trim() : undefined;
    this.reasoningEffort = typeof reasoningEffort === 'string' && /^(?:none|low|medium|high|xhigh|max)$/i.test(reasoningEffort.trim())
      ? reasoningEffort.trim().toLowerCase()
      : undefined;
    this.qqMode = Boolean(qqMode || qqSandbox);
    this.qqSandbox = qqSandbox || null;
    this.isolateCustomizations = Boolean(isolateCustomizations);
    this.spawnProcess = spawnProcess;
    this.execFileProcess = execFileProcess;
    this.resolveCommand = resolveCommand;
    this.requestTimeoutMs = requestTimeoutMs;
    this.usageCacheTtlMs = Number.isFinite(usageCacheTtlMs) && usageCacheTtlMs >= 0 ? usageCacheTtlMs : 60_000;
    this.persistentConversations = 1;
    this.capabilities = { sessionPolicy: 1, sessionAccessControl: 1 };
    this.usageCache = null;
    this.launchCache = null;
    this.stage = '初始化';
    this.lastErrorText = '';
    this.activePermissionPolicy = null;

    const acpArgs = ['acp', '--stdio', '--sandbox', '--disable-telemetry'];
    if (this.isolateCustomizations) acpArgs.push('--include-default-customizations=false');
    this.acp = new AcpClient({
      spawnProcess: this.spawnProcess,
      resolveCommand: ({ cwd: c }) => this._resolveLaunch(c || this.cwd),
      commandArgs: acpArgs,
      cwd: this.cwd,
      requestTimeoutMs: this.requestTimeoutMs,
      onPermissionRequest: params => this._handlePermissionRequest(params),
    });
  }

  timeoutDiagnostic() {
    return this.acp?.timeoutDiagnostic?.() || (this.lastErrorText ? '最近提示：' + cleanError(this.lastErrorText).slice(0, 120) : '阶段：' + this.stage);
  }

  async _handlePermissionRequest(params, ctx = {}) {
    const policy = this.activePermissionPolicy;
    // Fail-closed: only active owner QQ private approval OR approved task-center work execute can allow tools.
    if (!policy) return false;
    if (policy.mode === 'work-execute-sandbox') {
      const verdict = evaluateWorkPermission(params, policy.cwd || ctx?.cwd || this.cwd);
      const entry = {
        at: Date.now(),
        decision: verdict.allow ? 'allow' : 'deny',
        tool: verdict.tool,
        summary: verdict.summary,
        reason: verdict.reason,
      };
      if (Array.isArray(policy.logs) && policy.logs.length < MAX_PERMISSION_LOGS) {
        policy.logs.push(entry);
      }
      try { policy.onPermissionAudit?.(entry); } catch {}
      return verdict.allow;
    }
    if (policy.mode !== 'qq-owner-approval' || !policy.sandbox) return false;
    if (!policy.sandbox.current?.() || !policy.allowed?.()) return false;
    if (typeof policy.sandbox.approve !== 'function') return false;
    const { tool, summary } = summarizeToolPermission(params);
    return policy.sandbox.approve({
      tool,
      summary,
      valid: () => Boolean(policy.sandbox.current?.() && (!policy.allowed || policy.allowed())),
    });
  }

  async _resolveLaunch(cwd = this.cwd) {
    if (this.launchCache && this.launchCache.cwd === cwd) return this.launchCache.launch;
    const launch = await this.resolveCommand({ bin: this.bin, cwd });
    this.launchCache = { cwd, launch };
    return launch;
  }

  _exec(launch, args, { cwd = this.cwd, signal, timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason || abortError());
      const child = this.execFileProcess(
        launch.file,
        [...launch.args, ...args],
        { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, signal },
        (error, stdout, stderr) => {
          const out = String(stdout ?? '');
          const err = String(stderr ?? '');
          if (!error) return resolve({ ok: true, code: 0, stdout: out, stderr: err });
          if (signal?.aborted || error.name === 'AbortError') return reject(signal?.reason || abortError());
          const code = typeof error.code === 'number' ? error.code : 1;
          resolve({ ok: false, code, stdout: out, stderr: err || error.message || '' });
        },
      );
      if (child && typeof child.once === 'function') {
        child.once('error', () => {});
      }
    });
  }

  async warmUp({ signal } = {}) {
    try {
      const res = await this.acp.warmUp({ signal });
      this.stage = '就绪';
      return res;
    } catch (error) {
      this.lastErrorText = cleanError(error);
      return { ok: false, error: publicText(this.lastErrorText, 180) };
    }
  }

  async getModelOptions({ signal } = {}) {
    const launch = await this._resolveLaunch();
    const res = await this._exec(launch, ['models'], { signal, timeoutMs: 12_000 });
    if (!res.ok) {
      const combined = `${res.stderr}\n${res.stdout}`;
      if (AUTH_ERROR_RE.test(combined)) {
        throw new Error('请先在终端运行 agy login 完成 Google 官方账号授权，再返回点击连接测试。');
      }
      throw new Error(publicText(cleanError(res.stderr || res.stdout), 180) || '无法读取 AGY 模型目录');
    }
    return parseModelsOutput(res.stdout);
  }

  async readQuota({ force = false, signal } = {}) {
    const now = Date.now();
    if (!force && this.usageCache && now < this.usageCache.expiresAt && this.usageCache.snapshot.level !== 'critical') {
      return { ...this.usageCache.snapshot, cached: true };
    }
    try {
      const launch = await this._resolveLaunch();
      const res = await this._exec(launch, ['usage', '--json'], { signal, timeoutMs: 12_000 });
      if (!res.ok) {
        const combined = `${res.stderr}\n${res.stdout}`;
        if (AUTH_ERROR_RE.test(combined)) {
          this.usageCache = null;
          return { provider: 'agy', ok: false, level: 'critical', authRequired: true, summary: 'AGY 未登录，请先运行 agy login', items: [], fetchedAt: now };
        }
        return { provider: 'agy', ok: false, level: 'unknown', summary: publicText(cleanError(combined), 120) || '暂时无法读取 AGY 额度', items: [], fetchedAt: now };
      }
      const snapshot = parseUsageOutput(res.stdout, now, { model: this.model });
      if (snapshot.ok && this.usageCacheTtlMs > 0 && snapshot.level !== 'critical') {
        const ttl = snapshot.level === 'high' ? Math.min(this.usageCacheTtlMs, 30_000) : this.usageCacheTtlMs;
        this.usageCache = { snapshot, expiresAt: now + ttl };
      } else {
        this.usageCache = null;
      }
      return { ...snapshot, cached: false };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      return { provider: 'agy', ok: false, level: 'unknown', summary: publicText(cleanError(error), 120) || 'AGY 额度查询失败', items: [], fetchedAt: now };
    }
  }

  async probe({ signal } = {}) {
    this.stage = '检查 AGY CLI';
    try {
      const launch = await this._resolveLaunch();
      const ver = await this._exec(launch, ['--version'], { signal, timeoutMs: 8_000 });
      if (!ver.ok) {
        const msg = cleanError(ver.stderr || ver.stdout);
        this.lastErrorText = msg;
        return { ok: false, detail: publicText(msg, 220) || 'Antigravity CLI（agy）无法启动。' };
      }
      const versionText = publicText((ver.stdout || ver.stderr).split(/\r?\n/)[0], 60);

      this.stage = '核验官方登录态';
      const loginStatus = await this._exec(launch, ['login', '--status'], { signal, timeoutMs: 8_000 });
      if (!loginStatus.ok) {
        this.lastErrorText = '未登录';
        return { ok: false, detail: '请先在终端运行 agy login 完成 Google 官方账号授权，再返回点击连接测试。' };
      }

      this.stage = '读取额度状态';
      const quota = await this.readQuota({ force: true, signal });
      if (quota.authRequired) {
        this.lastErrorText = quota.summary;
        return { ok: false, detail: '请先在终端运行 agy login 完成 Google 官方账号授权，再返回点击连接测试。' };
      }

      this.stage = '读取原生模型目录';
      let localModels = [];
      try {
        localModels = await this.getModelOptions({ signal });
      } catch (error) {
        if (AUTH_ERROR_RE.test(String(error?.message || ''))) {
          return { ok: false, detail: error.message };
        }
      }

      this.stage = '核验 ACP 常驻协议';
      let acpNote = '';
      try {
        const init = await this.acp.ensureReady({ signal, timeoutMs: 12_000 });
        if (init?.agentInfo?.version) acpNote = `ACP ${init.agentInfo.version} 就绪`;
      } catch (error) {
        this.lastErrorText = cleanError(error);
        return { ok: false, detail: 'ACP 协议握手失败：' + (publicText(this.lastErrorText, 180) || '无法启动 agy acp') };
      }

      this.stage = '就绪';
      return {
        ok: true,
        authMode: 'google-official',
        version: versionText,
        localModels,
        quota,
        persistenceReady: true,
        canCompact: false,
        capabilities: ['text', 'read', 'execute'],
        detail: `已连接官方 Antigravity CLI${versionText ? `（${versionText}）` : ''}${acpNote ? ` · ${acpNote}` : ''}；${quota.ok ? quota.summary : '额度暂未解析。'}`,
      };
    } catch (error) {
      this.lastErrorText = cleanError(error);
      return { ok: false, detail: publicText(this.lastErrorText, 240) || 'Antigravity CLI 核验失败。' };
    }
  }

  /**
   * Protocol-level external-chat gate: confirms live ACP handshake succeeded
   * AND verifies permission handler rejects tool requests when no owner approval session is active.
   */
  async probeExternalChat({ signal } = {}) {
    try {
      if (this._externalChatReport?.ok && this.acp.ready) {
        return { ...this._externalChatReport, reused: true };
      }
      const ready = await this.acp.ensureReady({ signal, timeoutMs: 15_000 });
      const prev = this.activePermissionPolicy;
      this.activePermissionPolicy = { mode: 'deny-all' };
      let denied = false;
      try {
        denied = (await this._handlePermissionRequest({
          toolCall: { title: 'probe_write', kind: 'edit' },
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'reject', kind: 'reject_once' },
          ],
        })) === false;
      } finally {
        this.activePermissionPolicy = prev;
      }
      if (!denied) return { ok: false, toolsDisabled: false };
      this._externalChatReport = {
        ok: true,
        toolsDisabled: true,
        protocol: 'acp',
        agentVersion: ready?.agentInfo?.version || '',
      };
      return { ...this._externalChatReport };
    } catch (error) {
      this._externalChatReport = null;
      this.lastErrorText = cleanError(error);
      return { ok: false, toolsDisabled: false, error: publicText(this.lastErrorText, 160) };
    }
  }

  async run({
    prompt,
    system,
    sessionId,
    ownedConversation,
    cwd,
    signal,
    externalChat = false,
    qqSandbox,
    qqAllowed,
    mode = 'casual',
    access = 'read-only',
    onPermissionAudit,
    attachments = [],
    onProgress,
  } = {}) {
    const tTotalStart = Date.now();
    const runCwd = cwd ? path.resolve(cwd) : this.cwd;
    const effectiveSystem = typeof system === 'string' && system.trim()
      ? system.trim()
      : (typeof ownedConversation?.systemContext === 'string' && ownedConversation.systemContext.trim()
          ? ownedConversation.systemContext.trim()
          : (typeof ownedConversation?.loungeSystem === 'string' ? ownedConversation.loungeSystem.trim() : ''));
    const activeSandbox = qqSandbox || this.qqSandbox || null;
    const isPrivate = ownedConversation?.privateChat === true;
    const allowOwnerApproval = Boolean(activeSandbox && isPrivate && externalChat);
    const isWorkExecute = mode === 'work' && access === 'execute' && !externalChat && !activeSandbox;
    const policyLogs = [];

    // Pure bridge: pass the user text untouched into ACP prompt; system context stays strictly in protocol _meta.
    const cleanText = String(prompt ?? '');
    const imageBlocks = this.acp.agentCapabilities?.promptCapabilities?.image ? await encodeImageBlocks(attachments) : [];
    const contentBlocks = imageBlocks.length
      ? [{ type: 'text', text: cleanText }, ...imageBlocks]
      : [{ type: 'text', text: cleanText }];

    ownedConversation?.assertCurrent?.();
    if (signal?.aborted) throw signal.reason || abortError();

    this.activePermissionPolicy = allowOwnerApproval
      ? { mode: 'qq-owner-approval', sandbox: activeSandbox, allowed: qqAllowed }
      : isWorkExecute
        ? { mode: 'work-execute-sandbox', cwd: runCwd, logs: policyLogs, onPermissionAudit }
        : { mode: 'deny-all' };

    let readyMs = 0, threadMs = 0, reusedProcess = false, reusedThread = false;
    try {
      const tReady = Date.now();
      const ready = await this.acp.ensureReady({ signal });
      reusedProcess = ready.reusedProcess === true;
      readyMs = Date.now() - tReady;
      ownedConversation?.assertCurrent?.();

      const tThread = Date.now();
      const effectiveEffort = this.model && hasModelEffortSuffix(this.model) ? undefined : this.reasoningEffort;
      let sessionRes = await this.acp.openSession({
        sessionId,
        cwd: runCwd,
        system: effectiveSystem,
        model: this.model,
        effort: effectiveEffort,
        signal,
      });
      if (sessionRes.invalidated && sessionId) {
        ownedConversation?.onSessionInvalidated?.(sessionId);
        sessionRes = await this.acp.openSession({
          sessionId: undefined,
          cwd: runCwd,
          system: effectiveSystem,
          model: this.model,
          effort: effectiveEffort,
          signal,
        });
      }
      reusedThread = sessionRes.reusedThread === true;
      threadMs = Date.now() - tThread;
      const activeSessionId = sessionRes.sessionId;
      if (activeSessionId && activeSessionId !== sessionId) {
        ownedConversation?.onNativeSession?.(activeSessionId);
      }

      const finalImages = !imageBlocks.length && this.acp.agentCapabilities?.promptCapabilities?.image
        ? await encodeImageBlocks(attachments)
        : imageBlocks;
      const blocks = finalImages.length
        ? [{ type: 'text', text: cleanText }, ...finalImages]
        : contentBlocks;

      ownedConversation?.assertCurrent?.();
      const turn = await this.acp.prompt({
        sessionId: activeSessionId,
        cwd: runCwd,
        contentBlocks: blocks,
        signal,
        onProgress,
        timeoutMs: 0,
      });
      if (activeSessionId && activeSessionId === sessionId) {
        ownedConversation?.onNativeSession?.(activeSessionId);
      }
      const totalMs = Date.now() - tTotalStart;
      this.stage = '空闲';
      return {
        text: turn.text.trim(),
        sessionId: activeSessionId,
        ...(turn.usage ? { usage: turn.usage } : {}),
        ...(policyLogs.length ? { permissionLog: policyLogs } : {}),
        timings: {
          reusedProcess,
          reusedThread,
          readyMs,
          threadMs,
          firstDeltaMs: turn.firstDeltaMs,
          modelMs: turn.modelMs,
          totalMs,
        },
      };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw signal?.reason || abortError();
      const raw = cleanError(error);
      this.lastErrorText = raw;
      if (AUTH_ERROR_RE.test(raw)) {
        throw new Error('AGY 官方账号登录已失效，请在终端运行 agy login 后重试。');
      }
      if (QUOTA_ERROR_RE.test(raw)) {
        this.usageCache = null;
        throw new Error('AGY 当前模型额度已达限制，请稍等额度窗口刷新或切换模型。');
      }
      throw new Error(publicText(raw, 240) || 'AGY 调用失败');
    } finally {
      this.activePermissionPolicy = null;
    }
  }

  async close() {
    this.activePermissionPolicy = null;
    await this.acp.close();
  }
}
