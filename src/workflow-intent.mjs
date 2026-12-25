const guide = () => ({ action: 'guide' });
const roleToken = '(codex|dsh)';
const drafting = '(?:起草(?:计划|方案)?|(?:写|拟定|制定|整理)(?:一(?:份|个|下))?(?:实施|工作|修改)?(?:计划|方案))';
const doing = '(?:进行)?(?:修改|改|实现|实施|处理|动手|执行)';
const explicitRole = new RegExp(`^(?:(?:我(?:想|希望|决定))?(?:请|让|叫|由|交给|安排|指定)|麻烦)?\\s*${roleToken}\\s*(?:(?:也|来|先|负责|帮忙|帮我|替我|接着|继续)\\s*)*(?:${drafting}|(?:按(?:照)?[^，,。；;\\n]{1,60}?)?${doing})(?:一下|吧|了)?$`, 'i');
const assignedRole = new RegExp(`^(?:把)?(?:这(?:份|个)?|实施)?(?:计划|方案)(?:交给|由|让|请)\\s*${roleToken}\\s*(?:来|先)?(?:起草|写|拟定|制定)(?:一下|吧|了)?$`, 'i');
const executionTarget = '(?:计划|方案|这个(?:计划|方案)?|这份(?:计划|方案)|当前(?:的)?(?:计划|方案)|本轮(?:的)?(?:计划|方案)|上述(?:的)?(?:计划|方案)|刚才(?:的)?(?:计划|方案)|我们(?:刚才)?(?:讨论|商量|确认)(?:好)?的(?:计划|方案)?)';
const executionRequest = new RegExp(`^(?:(?:我(?:想|希望|决定))?(?:请|让|叫|由|交给|安排|指定)|麻烦)?\\s*(?:${roleToken}\\s*)?(?:(?:就|来|先|现在|接着|继续)\\s*)*(?:(?:开始|确认)?执行|按(?:照)?${executionTarget}(?:开始)?执行)(?:一下|吧|了)?$`, 'i');
const executionAcknowledgements = new Set(['嗯', '嗯嗯', '好', '好的', '好啊', '行', '可以', '没问题', '没有问题', '确认', '我确认', '我同意', '同意', '就这样', '没意见', '没有意见']);

// A request is a routing hint, never approval. Only an otherwise unqualified
// request can retain an existing plan; mixed changes must go through guidance.
function requestedExecution(text, input) {
  const roles = new Set();
  let requested = false, mixed = false;
  for (const clause of text.split(/[，,。.!！；;\n]+/).map(value => value.trim()).filter(Boolean)) {
    if (executionAcknowledgements.has(clause)) continue;
    const match = clause.match(executionRequest);
    if (match) { requested = true; if (match[1]) roles.add(match[1].toLowerCase()); continue; }
    if (/^(?:codex|dsh)$/i.test(clause)) { roles.add(clause.toLowerCase()); continue; }
    mixed = true;
  }
  if (!requested) return null;
  if (mixed || roles.size > 1 || /["'“”‘’「」『』`]|^\s*>/m.test(input)) return guide();
  return { action: 'request-execution', ...(roles.size ? { role: [...roles][0] } : {}) };
}

// Quoted/code/forwarded material is context, never an owner's workflow command.
function ownerText(input) {
  const text = input.replace(/^\s*>.*$/gm, '');
  const pairs = new Map([['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['`', '`']]);
  let closing = null, code = false, result = '';
  for (let index = 0; index < text.length; index++) {
    if (!closing && text.slice(index, index + 3) === '```') { code = !code; index += 2; result += ' '; continue; }
    if (code) continue;
    const char = text[index];
    if (closing) { if (char === closing && text[index - 1] !== '\\') closing = null; continue; }
    if (pairs.has(char)) { closing = pairs.get(char); result += ' '; continue; }
    // An unmatched closing quote must not expose an apparently quoted command.
    if (['”', '’', '」', '』'].includes(char)) return '';
    result += char;
  }
  return result.trim();
}

// Reused by automatic routing; quoted/forwarded content cannot select a workflow.
export const ownerWorkflowText = input => ownerText(input);

/** A local routing hint only. It never approves a plan or returns execute. */
export function detectWorkflowIntent(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 8000) return guide();
  // The owner may decline a suggested change, then explicitly retain the
  // current state. Treat this narrow construction as a decision, not a
  // hypothetical instruction hidden inside a condition.
  const text = ownerText(input).replace(/^那样的话就不用了[，,]\s*(?=还是现在这样吧(?:[，,。.!！；;\n]|$))/, '');
  if (!text || /[?？]/.test(text) || /(?:如果|假如|假设|要是|倘若|除非|等到|之后再|之前|的话)/.test(text) ||
      /^(?:举例|例如|比如|示例|引用|转述|日志|文档|网页|文章|截图|他说|她说|他们说|有人说|对方说|助手说|模型说)/.test(text) ||
      /(?:不是|并非)(?:要|让|叫|请)/.test(text)) return guide();
  const execution = requestedExecution(text, input);
  if (execution) return execution;
  const actions = [];
  for (let clause of text.split(/[，,。.!！；;\n]+/).map(value => value.trim()).filter(Boolean)) {
    clause = clause.replace(/^(?:(?:好的?|可以|行|那|那么|就是|就|麻烦|请)\s*)+/, '').trim();
    if (/^(?:(?:我们|你们|两位|你俩)\s*)?(?:结束|取消)(?:本轮|这轮|本次|当前|这个)(?:任务|工作|讨论|计划|协作)?(?:了|吧)?$/.test(clause) ||
        /^(?:取消)(?:任务|工作|计划|协作)(?:了|吧)?$/.test(clause) ||
        /^(?:(?:先|暂时|这次|现在)\s*)?(?:不用|不必|无需|不要)(?:再|继续)?(?:修改|改|做|实现|实施)(?:了|吧)?$/.test(clause) ||
        /^(?:(?:先|还是|就)\s*)?(?:保持|保留)(?:现状|现在这样|目前这样)(?:吧|了)?$/.test(clause) ||
        /^(?:还是现在这样|先这样|这样)(?:吧|了)$/.test(clause)) {
      actions.push({ action: 'end' }); continue;
    }
    if (/^(?:(?:我们|你们|两位|你俩)\s*)?(?:不用|无需|不必|不要|别)(?:再|继续)?讨论(?:下去)?(?:了|吧)?$/.test(clause) ||
        /^(?:停止|结束|暂停)讨论(?:了|吧)?$/.test(clause) || /^(?:讨论)?(?:到此为止|就到这里)(?:了|吧)?$/.test(clause)) {
      actions.push({ action: 'pause' }); continue;
    }
    if (/^(?:先|暂时|现在|这次|还)?(?:不要|别|不用|不必|无需|不能|不得|暂不|先不|不)/.test(clause)) continue;
    const role = clause.match(explicitRole)?.[1] || clause.match(assignedRole)?.[1];
    if (role) { actions.push({ action: 'draft', role: role.toLowerCase() }); continue; }
    if (/^(?:(?:我们|你们|两位|你俩)\s*)?(?:继续讨论|接着讨论|继续商量|再讨论(?:一轮|一下)?|再商量一下)(?:一下|下去|吧|了)?$/.test(clause)) {
      actions.push({ action: 'continue' }); continue;
    }
    if (/^(?:先|开始)?(?:起草(?:计划|方案)?|(?:写|拟定|制定|整理)(?:一(?:份|个|下))?(?:实施|工作|修改)?(?:计划|方案))(?:一下|吧|了)?$/.test(clause) ||
        /^(?:先|开始)?(?:进行)?(?:修改|实现|实施|处理|动手|执行)(?:一下|吧|了)?$/.test(clause) ||
        /^(?:开始(?:做|干活)|就这样改|这样改|按这个来)(?:吧|了)?$/.test(clause) ||
        /^(?:按(?:照)?)[^，,。；;\n]{1,70}?(?:先)?(?:进行)?(?:修改|改|实现|实施|处理|动手|执行)(?:一下|吧|了)?$/.test(clause)) {
      actions.push({ action: 'draft' });
    }
  }
  if (actions.some(value => value.action === 'end')) return actions.every(value => value.action === 'end') ? { action: 'end' } : guide();
  const drafts = actions.filter(value => value.action === 'draft');
  if (drafts.length) {
    const roles = [...new Set(drafts.map(value => value.role).filter(Boolean))];
    return roles.length > 1 ? guide() : { action: 'draft', ...(roles.length ? { role: roles[0] } : {}) };
  }
  const kinds = [...new Set(actions.map(value => value.action))];
  return kinds.length === 1 ? { action: kinds[0] } : guide();
}
