// Only launch essentials cross into a model runtime. Keeping this list explicit
// also excludes future bridge credentials whose names we do not yet know.
const SYSTEM_VARIABLES = new Set([
  'systemroot', 'windir', 'comspec', 'path', 'pathext', 'temp', 'tmp',
  'home', 'userprofile', 'homedrive', 'homepath', 'appdata', 'localappdata',
  'programdata', 'programfiles', 'programfiles(x86)', 'programw6432',
  'processor_architecture', 'number_of_processors',
  'lang', 'language', 'lc_all', 'lc_ctype', 'lc_messages', 'lc_time',
  'lc_numeric', 'lc_collate', 'lc_monetary', 'tz',
  'term', 'colorterm', 'no_color', 'force_color', 'columns', 'lines',
]);

function systemEnvironment(source) {
  const selected = new Map();
  for (const [name, value] of Object.entries(source || {})) {
    const normalized = name.toLowerCase();
    if (!SYSTEM_VARIABLES.has(normalized) || typeof value !== 'string' || value.includes('\0')) continue;
    // Windows treats names case-insensitively. Never hand spawn two competing
    // values for e.g. PATH and Path, where its key sorting would pick one.
    if (!selected.has(normalized)) selected.set(normalized, [name, value]);
  }
  return Object.fromEntries(selected.values());
}

function sourceValue(source, wanted) {
  for (const [name, value] of Object.entries(source || {})) {
    if (name.toLowerCase() === wanted && typeof value === 'string' && value && !value.includes('\0')) return value;
  }
}

/** Preserve the account directory pointer, never bridge or model API secrets. */
export function codexEnvironment(source) {
  const environment = systemEnvironment(source);
  const home = sourceValue(source, 'codex_home');
  if (home !== undefined) environment.CODEX_HOME = home;
  return environment;
}

/** DSH's private profile root is supplied by our caller, never ambient env. */
export function dshEnvironment(source, dshHome) {
  if (typeof dshHome !== 'string' || !dshHome.trim() || dshHome.includes('\0')) throw new TypeError('DSH 需要明确的私有运行目录。');
  return { ...systemEnvironment(source), DSH_HOME: dshHome, DSH_PERMISSION_MODE: 'read-only',
    DSH_MAX_TOKENS_AS_SUCCESS: 'false', DSH_TELEMETRY_DISABLED: '1' };
}
