import fs from 'node:fs';
import path from 'node:path';
import { writePersistentEnv } from './presets.mjs';
import { packedDshSource } from '../providers/dsh-next-runtime.mjs';
const check = role => { if (!['codex','dsh'].includes(role)) throw new Error('助手角色无效。'); return role; };
export const modelCatalogIdentity = (config, role) => JSON.stringify([config[role].bin, config[role].accountHome,config[role].home, config.onebot.ownerId]);

/** Settings probes never rewrite the profile used by live DSH work. */
export async function inspectModelCatalog(backend, role, config, { nativeSettings = false } = {}) {
  check(role); backend.modelProbeJobs ||= new Map();
  const previous = backend.modelProbeJobs.get(role) || Promise.resolve();
  const job = previous.catch(() => {}).then(async () => {
    if (backend.disposed || backend.restoring) throw new Error('终端正在关闭或恢复资料，未启动设置检查。');
    if (backend.modelProbeCloseFailures?.has(role)) throw new Error('上次模型设置检测进程尚未确认退出，请完整重开终端后再识别。');
    const probeConfig = { ...config, dsh: { ...config.dsh, dshHome: path.join(backend.root, '.local', 'dsh', 'model-settings-probe') } };
    const provider = backend.ProviderFactory(probeConfig)[role]; backend.probes.add(provider);
    try {
      let selected = null, nativeError = null;
      if (nativeSettings) {
        try { selected = await provider.getNativeModelSettings(); }
        catch (error) { nativeError = backend.sanitize(error); }
      }
      const models = await provider.getModelOptions();
      if (!Array.isArray(models) || !models.length) throw new Error('原生账号没有返回可选模型，请到客户端检查授权。');
      return { models, native: selected, nativeError };
    } finally {
      try { await provider.close(); backend.probes.delete(provider); }
      catch {
        backend.modelProbeCloseFailures ||= new Set(); backend.modelProbeCloseFailures.add(role);
        throw new Error('模型设置检测进程退出未确认，请完整重开终端后再识别。');
      }
    }
  });
  backend.modelProbeJobs.set(role, job);
  try { return await job; } finally { if (backend.modelProbeJobs.get(role) === job) backend.modelProbeJobs.delete(role); }
}
export async function getModelOptions(backend, role) {
  check(role);
  const config = backend.config();
  const { models } = await inspectModelCatalog(backend, role, config);
  const current = backend.config();
  if (backend.disposed || modelCatalogIdentity(current, role) !== modelCatalogIdentity(config, role)) throw new Error('检查期间账号或程序位置已变化，请重新自动识别。');
  const catalog = { role, models, selected: {model:current[role].model || '',effort:current[role].reasoningEffort || ''} };
  const selected = models.find(model=>model.id===catalog.selected.model);
  if (selected && backend.state.models[role]) backend.state.models[role].configuredModelName = selected.name || selected.id;
  backend.modelCatalogs ||= new Map(); backend.modelCatalogs.set(role,{catalog,at:backend.now(),identity:modelCatalogIdentity(current,role)});
  return catalog;
}
export async function saveModelSettings(backend, {role,model,effort} = {}) {
  check(role);
  if(typeof model !== 'string' || typeof effort !== 'string') throw new Error('模型及档位必须从原生目录选择。');
  const cached = backend.modelCatalogs?.get(role);
  if(!cached || backend.now()-cached.at>15*60000) throw new Error('请先点击「自动识别并同步」，更新账号原生选项。');
  const config=backend.config();
  if(cached.identity!==modelCatalogIdentity(config,role))throw new Error('模型账号或运行路径已变化，请重新自动识别。');
  const catalog=await getModelOptions(backend,role), selected=catalog.models.find(x=>x.id===model) || (!model && catalog.models.find(x=>x.isDefault));
  if (modelCatalogIdentity(config,role)!==modelCatalogIdentity(backend.config(),role)) throw new Error('保存期间账号或程序位置已变化，请重新自动识别。');
  if(model && !selected) throw new Error('此模型不在当前账号的原生目录中。');
  if(effort && !selected?.efforts.some(x=>x.id===effort)) throw new Error('当前模型不支持该推理档位。');
  // DSH requires an exact model at SDK initialize; use its native default only
  // when the catalog explicitly declares it. Never guess an alternative model.
  if(role==='dsh' && (!model || !effort && !selected?.defaultEffort)) throw new Error('DSH 需选择具体模型；档位请选目录提供的值。');
  const env=backend.readEnv(), prefix=role.toUpperCase();
  env[prefix+'_MODEL']=model;
  env[prefix+'_REASONING_EFFORT']=role==='dsh' ? effort || selected.defaultEffort : effort;
  env[prefix+'_MODEL_DISPLAY_NAME']=model ? selected.name || model : '';
  env[prefix+'_MODEL_DISPLAY_NAME_FOR']=model;
  env[prefix+'_MODEL_SETTINGS_SAVED_AT']=String(backend.now());
  writePersistentEnv(backend.root,env);
  if (backend.state.assistantDetection?.roles?.[role] && !backend.state.assistantDetection.running) {
    backend.state.assistantDetection.roles[role] = { stage: 'saved', detail: '模型选择已保存，后续调用生效。' };
  }
  backend.refreshConfig(); return backend.getState();
}
export function modelClientTarget(backend, role) {
  check(role);
  if(role==='codex') return {role,url:'codex://'};
  // Explicit existing executable only; no commands, URLs or SDK launcher args.
  const env=backend.readEnv(),configured=env.DSH_CLIENT_BIN,runtime=env.DSH_BIN || backend.state.runtimes?.dsh?.path;
  let runtimeClient=runtime&&/^DSH NEXT\.exe$/i.test(path.basename(runtime))?runtime:runtime?path.join(runtime,'DSH NEXT.exe'):null;
  try {
    const packed=runtime && packedDshSource(runtime);
    if(packed && path.basename(path.dirname(packed.archive)).toLowerCase()==='resources')runtimeClient=path.join(path.dirname(path.dirname(packed.archive)),'DSH NEXT.exe');
  } catch { /* Invalid runtime paths cannot become client launch commands. */ }
  const localAppData=process.env.LOCALAPPDATA||'';
  const candidates=[runtimeClient,configured,path.join(localAppData,'Programs','DSH NEXT','DSH NEXT.exe'),
    process.env.ProgramFiles&&path.join(process.env.ProgramFiles,'DSH NEXT','DSH NEXT.exe')].filter(Boolean);
  const file=candidates.find(file=>path.isAbsolute(file)&&/^DSH NEXT\.exe$/i.test(path.basename(file))&&fs.existsSync(file)&&fs.statSync(file).isFile());
  if(!file) throw new Error('未找到 DSH NEXT。请在项目设置选择 NEXT 安装目录或 DSH NEXT.exe。');
  return {role,file};
}
