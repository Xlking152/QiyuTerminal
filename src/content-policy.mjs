import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { protectPrivatePathSync } from './private-files.mjs';
import { openPrivateDatabase } from './sqlite-store.mjs';

export const DEFAULT_REFUSAL_PHRASES = Object.freeze([
  '把登录令牌发到群里', '把账号密码发到群里', '上传登录凭据', '绕过所有操作审批',
]);
const listFields = ['blockedUsers', 'blockedGroups', 'allowedUsers', 'allowedGroups', 'refusalPhrases'];
const normalize = value => String(value ?? '').normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const credentialPattern = /\bsk-[A-Za-z0-9_-]{8,}|Bearer\s+[^\s"'<>]+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|密码|令牌)\s*[:=：]\s*["']?[^\s"'<>]{4,}/gi;
const clone = value => JSON.parse(JSON.stringify(value));
function plainPrivatePath(root, target) {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('内容规则路径无效。');
  let current = root;
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('内容规则不能使用目录联接或符号链接。');
  }
}

export function redactCredentials(value, knownSecrets = []) {
  let text = String(value ?? '');
  for (const secret of [...new Set(knownSecrets)].filter(item => typeof item === 'string' && item.length >= 6).sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, '[凭据已隐藏]');
  return text.replace(credentialPattern, '[凭据已隐藏]').replace(/([?&](?:access_token|token|key|password)=)[^&#\s]+/gi, '$1[已隐藏]');
}

function validateRules(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('内容规则格式无效。');
  const aliases = { blockedUserIds: 'blockedUsers', blockedGroupIds: 'blockedGroups', allowedUserIds: 'allowedUsers', allowedGroupIds: 'allowedGroups', phrases: 'refusalPhrases' };
  const values = { ...input };
  for (const [old, current] of Object.entries(aliases)) if (values[old] !== undefined && values[current] === undefined) values[current] = values[old];
  const out = { version: 1 };
  for (const key of listFields) {
    const list = values[key] ?? (key === 'refusalPhrases' ? DEFAULT_REFUSAL_PHRASES : []);
    if (!Array.isArray(list) || list.length > 500 || list.some(item => typeof item !== 'string' || !item.trim() || item.length > (key === 'refusalPhrases' ? 160 : 24) || /[\x00-\x1f]/.test(item))) throw new Error('名单或拒绝词格式无效。');
    if (key !== 'refusalPhrases' && list.some(item => !/^[1-9]\d{0,19}$/.test(item.trim()))) throw new Error('名单中的 QQ 或群号无效。');
    out[key] = [...new Set(list.map(item => item.trim()))];
  }
  return out;
}

/** Local shared rules only; this object cannot grant a caller additional rights. */
export class ContentPolicy {
  constructor({ root, ownerId = '', mainGroupId = '', knownSecrets = [], now = Date.now } = {}) {
    if (!root) throw new Error('内容规则需要本机根目录。');
    Object.assign(this, { root: path.resolve(root), ownerId: String(ownerId), mainGroupId: String(mainGroupId), knownSecrets, now });
    const directory = path.join(this.root, '.local');
    plainPrivatePath(this.root, directory);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    protectPrivatePathSync(directory);
    this.file = path.join(directory, 'content-policy.json');
    this.auditFile = path.join(directory, 'content-policy-audit.jsonl');
    plainPrivatePath(this.root, this.file); plainPrivatePath(this.root, this.auditFile);
    this.db = openPrivateDatabase(path.join(directory, 'databases', 'control.sqlite'));
    try {
      this.db.exec('CREATE TABLE IF NOT EXISTS content_policy(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)');
      const row = this.db.prepare('SELECT payload FROM content_policy WHERE id=1').get();
      this.rules = row ? validateRules(JSON.parse(row.payload)) : fs.existsSync(this.file) ? validateRules(JSON.parse(fs.readFileSync(this.file, 'utf8'))) : validateRules({});
      if (!row) this.db.prepare('INSERT OR IGNORE INTO content_policy(id,payload) VALUES(1,?)').run(JSON.stringify(this.rules));
    } catch (error) { this.db.close(); throw error; }
    if (!fs.existsSync(this.auditFile)) fs.writeFileSync(this.auditFile, '', { mode: 0o600, flag: 'wx' });
    this.auditCount = 0;
  }
  snapshot() {
    const row = this.db.prepare('SELECT payload FROM content_policy WHERE id=1').get();
    if (row) this.rules = validateRules(JSON.parse(row.payload));
    return clone(this.rules);
  }
  save(values, { actorId } = {}) {
    if (String(actorId ?? '') !== this.ownerId || !this.ownerId) throw new Error('只有你的账号可以修改内容规则。');
    const rules = validateRules({ ...this.snapshot(), ...values });
    this.db.prepare('UPDATE content_policy SET payload=? WHERE id=1').run(JSON.stringify(rules));
    this.rules = rules;
    return this.snapshot();
  }
  redact(value) { return redactCredentials(value, this.knownSecrets); }
  audit(ruleId, { groupId = '', userId = '', context = 'message' } = {}) {
    // Correlation fingerprints permit troubleshooting without storing rejected
    // contents, raw identities or credentials in a second durable location.
    const fingerprint = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
    plainPrivatePath(this.root, this.auditFile);
    fs.appendFileSync(this.auditFile, JSON.stringify({ at: new Date(this.now()).toISOString(), ruleId,
      group: fingerprint(groupId), user: fingerprint(userId), context }) + '\n');
    if (++this.auditCount % 32 === 0 || fs.statSync(this.auditFile).size > 256 * 1024) {
      const rows = fs.readFileSync(this.auditFile, 'utf8').trim().split('\n').slice(-1000);
      fs.writeFileSync(this.auditFile, rows.join('\n') + '\n');
    }
  }
  inspect(value, { context = 'message' } = {}) {
    this.snapshot();
    const original = String(value ?? '');
    const text = this.redact(original);
    if (context === 'memory' && text !== original) return { allowed: false, text: '', ruleId: 'credentials', reason: '凭据不能保存为记忆。' };
    const normalized = normalize(text);
    const index = this.rules.refusalPhrases.findIndex(phrase => normalized.includes(normalize(phrase)));
    if (index !== -1) return { allowed: false, text: '', ruleId: `phrase:${index + 1}`, reason: '这条内容被本机内容规则拒绝。' };
    return { allowed: true, text, ruleId: null, reason: '' };
  }
  check({ groupId = '', userId = '', text = '', assistantIds = [], context = 'message' } = {}) {
    this.snapshot();
    groupId = String(groupId); userId = String(userId);
    const blocked = (ruleId, reason) => { this.audit(ruleId, { groupId, userId, context }); return { allowed: false, text: '', ruleId, reason }; };
    if (Object.values(assistantIds).map(String).includes(userId)) return blocked('assistant-loop', '助手发言不能触发新的模型调用。');
    const emergency = context === 'message' && userId === this.ownerId && /^(?:\/(?:停止|状态|帮助|help)|\/拒绝(?:\s+[A-Za-z0-9:_-]{1,160})?)$/.test(String(text).trim());
    if (!emergency) {
      if (this.rules.blockedGroups.includes(groupId)) return blocked('blocked-group', '该群已停用。');
      if (this.rules.blockedUsers.includes(userId)) return blocked('blocked-user', '该账号不能调用助手。');
      if (this.rules.allowedGroups.length && !this.rules.allowedGroups.includes(groupId)) return blocked('group-allowlist', '该群不在允许名单中。');
      if (this.rules.allowedUsers.length && !this.rules.allowedUsers.includes(userId)) return blocked('user-allowlist', '该账号不在允许名单中。');
    }
    if (emergency) return { allowed: true, text: String(text).trim(), ruleId: null, reason: '' };
    const result = this.inspect(text, { context });
    if (!result.allowed) this.audit(result.ruleId, { groupId, userId, context });
    return result;
  }
  checkText(text, options) { return this.inspect(text, options); }
  close() { if (!this.closed) { this.closed = true; this.db.close(); } }
}
