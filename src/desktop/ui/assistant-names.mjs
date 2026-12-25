// Display identities only. Keep stable role IDs, API values and stored attribution intact.
const DEFAULTS = Object.freeze({
  codex: Object.freeze({ name: 'Codex', engine: 'Codex' }),
  dsh: Object.freeze({ name: 'DSH', engine: 'DSH' }),
});
// Kept out of ASSISTANT_IDENTITIES and all provider enumerations.
const displayOnly = Object.freeze({gemini:Object.freeze({name:'Gemini',engine:'Gemini'})});
const current = { codex: { ...DEFAULTS.codex }, dsh: { ...DEFAULTS.dsh } };
const clean = (value, fallback) => {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return name && name.length <= 24 && !/[\r\n\0]/.test(name) ? name : fallback;
};
const labels=new Map();
export function setAssistantIdentities(value = {},profiles=[]) {
  labels.clear();
  for(const p of profiles)if(p.name||p.label)labels.set(p.id,p.name||p.label);
  for (const role of ['codex', 'dsh']) {
    current[role] = {
      ...DEFAULTS[role],
      ...(value?.[role] && typeof value[role] === 'object' ? value[role] : {}),
      name: clean(value?.[role]?.name, DEFAULTS[role].name),
      engine: DEFAULTS[role].engine,
    };
  }
}
export const ASSISTANT_IDENTITIES = current;
export const assistantName = role => labels.get(role)||current[role]?.name || displayOnly[role]?.name || '助手';
export const assistantCaption = role => {
  const identity=DEFAULTS[role]||displayOnly[role];
  const label=assistantName(role);
  return identity?.engine && identity.engine!==label ? `${label} · ${identity.engine}` : label;
};
export const assistantInitial = role => assistantName(role).slice(0, 1) || '·';
export function memoryOriginLabel(origin) {
  const labels = {
    'codex-desktop': `${assistantName('codex')} · 桌面`,
    'dsh-desktop': `${assistantName('dsh')} · 桌面`,
    'codex-native-import': '原生资料纳入',
    'qq-group': 'QQ群',
    'qq-private': '本人私聊',
    'terminal-confirmed': '正式笔记',
    'role-share': '明确分享',
  };
  return labels[origin] || origin || '本人记录';
}
