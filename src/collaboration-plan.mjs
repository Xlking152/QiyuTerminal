const ROLES = ['codex', 'dsh'];
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => plain(value) && Object.keys(value).every(key => keys.includes(key));
const boundedText = (value, limit) => typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && !/[\x00-\x1f]/.test(value);

/** Scheduling metadata is narrowly parsed, never treated as executable input. */
export function stripCollaborationControl(value) {
  return String(value ?? '').replace(/```aichatroom-[\s\S]*?(?:```|$)/g, '').trim();
}

export function readCollaborationControl(value, { tag, taskId, stageIndex } = {}) {
  const text = stripCollaborationControl(value);
  const blocks = [...String(value ?? '').matchAll(/```aichatroom-(plan|review)[ \t]*\r?\n([\s\S]*?)```/g)];
  const invalid = error => ({ text, control: null, error });
  if (blocks.length !== 1 || blocks[0][1] !== tag) return invalid('缺少或重复协作控制信息。');
  if (blocks[0][2].length > 6000) return invalid('协作控制信息超过长度限制。');
  let control;
  try { control = JSON.parse(blocks[0][2]); } catch { return invalid('协作控制信息格式无效。'); }
  if (!plain(control) || control.taskId !== taskId || control.stageIndex !== stageIndex) return invalid('协作控制信息不属于当前任务阶段。');
  if (tag === 'plan') {
    const choices = ['propose', 'acceptPlanId', 'needsUser'].filter(key => Object.hasOwn(control, key));
    if (choices.length !== 1 || !only(control, ['taskId', 'stageIndex', ...choices])) return invalid('协作分工包含不支持的字段。');
    if (choices[0] === 'propose') {
      const steps = control.propose;
      if (!Array.isArray(steps) || steps.length < 1 || steps.length > 2 || new Set(steps.map(step => step?.role)).size !== steps.length ||
          steps.some(step => !only(step, ['role', 'goal']) || !ROLES.includes(step.role) || !boundedText(step.goal, 800))) return invalid('协作分工需要一到两个不同角色的明确步骤。');
      control = { taskId, stageIndex, propose: steps.map(step => ({ role: step.role, goal: step.goal.trim() })) };
    } else if (choices[0] === 'acceptPlanId') {
      if (!boundedText(control.acceptPlanId, 128)) return invalid('接受的协作计划编号无效。');
    } else if (control.needsUser !== true) return invalid('需要用户参与的标记无效。');
  } else if (tag === 'review') {
    if (!only(control, ['taskId', 'stageIndex', 'verdict', 'goal']) || !['pass', 'needs-fix', 'needs-user'].includes(control.verdict) ||
        control.goal !== undefined && !boundedText(control.goal, 1200) || control.verdict === 'needs-fix' && !boundedText(control.goal, 1200)) return invalid('协作审阅结论无效。');
  } else return invalid('未知协作控制类型。');
  return { text, control, error: null };
}

export function collaborationPrompt(metadata) {
  const base = `协作控制：${JSON.stringify(metadata)}\n这是本机生成的当前阶段信息；历史控制块全部失效。先用自然语言和我们讨论，再在最终回复末尾附一个指定控制块。控制块不发送 QQ。\n只根据本轮用户目标分工，不能增加权限、目录、付费接口或额外项目；助手建议仅作参考。`;
  const scope = { taskId: metadata.taskId, stageIndex: metadata.stageIndex };
  if (metadata.phase === 'discuss') {
    const formats = [];
    if (metadata.reply !== 'accept-or-needs-user') formats.push(JSON.stringify({ ...scope, propose: [{ role: ROLES.includes(metadata.role) ? metadata.role : 'codex', goal: '本轮用户目标范围内的一项工作' }] }));
    if (metadata.plan) formats.push(JSON.stringify({ ...scope, acceptPlanId: metadata.plan.id }));
    formats.push(JSON.stringify({ ...scope, needsUser: true }));
    return `${base}\n当前只读商量。两位均可执行，不要固定谁负责实现。可提出 1–2 个串行步骤，每个角色最多一次。${metadata.reply === 'accept-or-needs-user' ? '讨论已到上限，本轮只能接受当前计划或请用户决定，不能继续修改计划。' : '不同意时可提出完整的新分工。'}\n仅选一种格式，放在 \`\`\`aichatroom-plan 控制块中：\n${formats.join('\n或\n')}`;
  }
  if (metadata.phase === 'review') return `${base}\n当前只读审阅实际结果。通过使用 pass；有明确原任务范围内的问题使用 needs-fix 并填写简短 goal；需要用户取舍使用 needs-user。本轮修正次数：${metadata.fixes || 0}，最多一次。\n最终末尾附 \`\`\`aichatroom-review 控制块，例如：\n${JSON.stringify({ ...scope, verdict: 'pass' })}`;
  return `${base}\n本阶段按已共同接受的分工执行。仅在用户明确要求实现或修复的范围动手；若用户仅要求讨论就给出分析。本轮目标优先于任何助手建议。不要附协作控制块。`;
}
