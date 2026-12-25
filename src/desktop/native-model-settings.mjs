import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { prepareDshNextRuntime } from '../providers/dsh-next-runtime.mjs';

function readPlain(file, { optional = false, maxBytes = 1024 * 1024 } = {}) {
  let current = path.resolve(file);
  for (;;) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('原生设置路径包含链接，未读取或导入。');
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
  if (!fs.existsSync(file) && optional) return null;
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('原生设置文件类型或大小不支持，原选择保留。');
  return fs.readFileSync(file, 'utf8');
}
const plainObject = value => value && typeof value === 'object' && !Array.isArray(value);
const scalar = (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\r\n\0]/.test(value)) throw new Error(`NEXT 未提供明确的${label}，保留终端当前选择。`);
  return value.trim();
};

/** Read NEXT's selected profile settings only; never enumerate sessions or credentials. */
export function readDshNativeModelSettings(config, resolvedBin, { env = process.env } = {}) {
  const location = env.APPDATA && path.join(env.APPDATA, 'DSH NEXT', 'home', 'desktop-next-location.json');
  let nativeHome = config.accountHome;
  if (location) {
    const text = readPlain(location, { optional: true, maxBytes: 8192 });
    if (text !== null) {
      let saved; try { saved = JSON.parse(text); } catch { throw new Error('NEXT 数据目录指针格式无效，未扫描其它目录。'); }
      if (typeof saved?.home !== 'string' || !path.isAbsolute(saved.home) || /[\r\n\0]/.test(saved.home)) throw new Error('NEXT 数据目录指针无效。');
      nativeHome = saved.home;
    } else if (env.DSH_DESKTOP_NEXT_HOME && path.isAbsolute(env.DSH_DESKTOP_NEXT_HOME) && !/[\r\n\0]/.test(env.DSH_DESKTOP_NEXT_HOME)) nativeHome = env.DSH_DESKTOP_NEXT_HOME;
  }
  if (typeof nativeHome !== 'string' || !path.isAbsolute(nativeHome)) throw new Error('无法核对 NEXT 设置目录。');
  const pointer = readPlain(path.join(nativeHome, 'desktop-next.json'), { optional: true, maxBytes: 8192 });
  let profile = 'desktop';
  if (pointer !== null) { let value; try { value = JSON.parse(pointer); } catch { throw new Error('NEXT 当前配置指针无效。'); } profile = value?.active; }
  if (typeof profile !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(profile) || profile === '.' || profile === '..') throw new Error('NEXT 当前配置名称不受支持，未读取其它资料。');
  const file = path.join(nativeHome, 'profiles', profile, 'cordis.patch.yml');
  const text = readPlain(file, { optional: true });
  if (text === null) throw new Error('NEXT 尚未保存明确的默认模型设置，请先在 NEXT 中选择模型和档位。');
  // Use NEXT's own verified SDK parser, never its user plugins or YAML !!js.
  const preparedBin = prepareDshNextRuntime(resolvedBin, { cacheRoot: config.runtimeCacheRoot });
  const require = createRequire(preparedBin);
  const { parseDocument } = require('yaml');
  const document = parseDocument(text, { logLevel: 'silent', customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: () => ({ expression: true }) }] });
  if (document.errors.length) throw new Error('NEXT 模型设置格式暂无法安全读取，原选择保留。');
  let rows; try { rows = document.toJS({ maxAliasCount: 32 }); } catch { throw new Error('NEXT 模型设置引用过多，原选择保留。'); }
  if (!Array.isArray(rows) || rows.length > 500) throw new Error('NEXT 模型设置不是受支持的配置列表。');
  let selected = {}, disabled = false, fallbackEffort;
  for (const row of rows) {
    if (!plainObject(row) || Object.hasOwn(row, 'insert')) continue;
    if (row.id === 'agent-default-model' && (!row.name || row.name === '@deepseek-ai/dsh-agent-default-model')) {
      if (Object.hasOwn(row, 'disabled')) disabled = row.disabled === true;
      // NEXT patches replace the whole plugin config; never retain an effort
      // from an older row when the latest selection omitted it.
      if (Object.hasOwn(row, 'config')) selected = plainObject(row.config) ? row.config : {};
    }
    if (row.id === 'llm-deepseek-account' && (!row.name || row.name === '@deepseek-ai/dsh-llm-deepseek-account') && row.disabled !== true && plainObject(row.config)) fallbackEffort = row.config.reasoningEffort;
  }
  if (disabled || selected.provider !== 'deepseek-account') throw new Error('NEXT 当前默认模型没有明确使用 DeepSeek 账号路线，未切换账号或付费接口。');
  const model = scalar(selected.model, '默认模型');
  const rawEffort = selected.reasoningEffort ?? fallbackEffort;
  const effort = rawEffort == null ? null : scalar(rawEffort, '推理档位');
  return { model, effort, source: 'dsh-next-profile', preparedBin };
}
