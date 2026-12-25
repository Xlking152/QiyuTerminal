import path from 'node:path';
import { inspectModelCatalog, modelCatalogIdentity } from './model-controls.mjs';
import { readDshNativeModelSettings } from './native-model-settings.mjs';
import { writePersistentEnv } from './presets.mjs';
import { saveRuntimePaths } from './runtime-paths.mjs';

const roles = ['codex', 'dsh'];
const signature = config => JSON.stringify([config.workspace, config.onebot.ownerId, config.onebot.activeRoles,
  ...roles.map(role => [config[role].bin, config[role].accountHome, config[role].model, config[role].reasoningEffort])]);
const bridgeActive = backend => Boolean(backend.room || ['starting', 'running', 'stopping'].includes(backend.state.bridge.state));
const validValue = value => typeof value === 'string' && value.length <= 256 && value.trim() && !/[\r\n\0]/.test(value);

function nativeSelection(role, native, models) {
  if (!native) throw new Error('未读取到原生默认选择，保留终端当前模型和档位。');
  const selected = native.model == null && role === 'codex'
    ? models.find(model => model.isDefault === true)
    : models.find(model => model.id === native.model);
  if (!selected || !validValue(selected.id)) throw new Error('原生默认模型不在当前账号返回的目录中，保留终端选择。');
  const effort = native.effort ?? selected.defaultEffort ?? '';
  const efforts = Array.isArray(selected.efforts) ? selected.efforts : [];
  if (effort && (!validValue(effort) || !efforts.some(item => item.id === effort)) || !effort && (role === 'dsh' || efforts.length)) {
    throw new Error('原生默认推理档位未能通过账号目录核对，保留终端选择。');
  }
  return { model: selected.id, effort, displayName: String(selected.name || selected.id).slice(0, 160), source: native.source };
}

async function inspectRole(backend, role, config) {
  const progress = (stage, detail) => {
    backend.state.assistantDetection.roles[role] = { stage, detail };
    if (!backend.disposed) backend.publish();
  };
  const result = { role, runtime: null, selection: null, catalog: null, error: null, repairPath: null };
  try {
    progress('locating', '正在识别程序位置…');
    let resolved, repair = false;
    try { resolved = await backend.RuntimeResolvers[role](config[role].bin); }
    catch (error) {
      const configured = config[role].bin;
      if (!configured || role === 'codex' && /^codex(?:\.exe)?$/i.test(configured)) throw error;
      resolved = await backend.RuntimeResolvers[role](undefined);
      repair = true;
    }
    if (typeof resolved !== 'string' || !path.isAbsolute(resolved) || /[\r\n\0"]/.test(resolved)) throw new Error('未找到有效的本机启动程序。');
    if (repair) result.repairPath = resolved;
    result.runtime = { ok: true, path: resolved, detail: '程序位置已确认，已记住供后续连接使用。' };
    if (result.repairPath && bridgeActive(backend)) throw new Error('旧程序路径已失效，已找到新位置；请先停止群聊中转，再点自动识别保存新位置。');
    progress('reading', '程序已找到，正在读取原生默认模型和档位…');
    let native, nativeError;
    const probeConfig = { ...config, [role]: { ...config[role], bin: resolved } };
    if (role === 'dsh') {
      try {
        native = readDshNativeModelSettings(config.dsh, resolved);
        probeConfig.dsh = { ...probeConfig.dsh, bin: native.preparedBin, model: native.model,
          reasoningEffort: native.effort || config.dsh.reasoningEffort };
      } catch (error) { nativeError = error; }
    }
    if (backend.disposed) throw new Error('终端正在关闭。');
    progress('checking', '正在核对账号原生可用选项…');
    const inspected = await inspectModelCatalog(backend, role, probeConfig, { nativeSettings: role === 'codex' });
    result.catalog = { role, models: inspected.models };
    if (nativeError) throw nativeError;
    if (inspected.nativeError) throw new Error(inspected.nativeError);
    result.selection = nativeSelection(role, role === 'codex' ? inspected.native : native, inspected.models);
    progress('checked', '已核对，正在保存…');
  } catch (error) {
    result.error = backend.sanitize(error);
    progress('error', result.error);
  }
  return result;
}

/** Introspection only: this path never creates a model session, turn or task. */
export async function detectAssistants(backend) {
  if (backend.assistantDetectionJob) return backend.assistantDetectionJob;
  if (backend.disposed || backend.restoring) throw new Error('终端正在关闭或恢复资料，请稍后识别。');
  const work = (async () => {
    const config = backend.refreshConfig(), original = signature(config);
    // An earlier file-only startup check must not overwrite this result later.
    backend.runtimeDetectionRevision = (backend.runtimeDetectionRevision || 0) + 1;
    backend.state.assistantDetection = { running: true, roles: {}, detail: '正在识别程序和原生默认设置…' };
    backend.publish();
    try {
      const inspected = await Promise.all((config.onebot?.activeRoles || roles).map(role => inspectRole(backend, role, config)));
      if (backend.disposed || backend.restoring || signature(backend.config()) !== original) {
        throw new Error('识别期间项目、账号或设置已变化，本次结果未保存，请重新识别。');
      }
      const env = backend.readEnv();
      let changed = false;
      for (const result of inspected) {
        const prefix = result.role.toUpperCase();
        if (result.repairPath) {
          if (bridgeActive(backend)) {
            result.selection = null;
            result.error = '已找到新程序位置；请停止群聊中转后重新自动识别，原设置保留。';
          } else { env[prefix + '_BIN'] = result.repairPath; changed = true; }
        }
        const selected = result.selection;
        if (!selected) continue;
        env[prefix + '_MODEL'] = selected.model;
        env[prefix + '_REASONING_EFFORT'] = selected.effort;
        env[prefix + '_MODEL_DISPLAY_NAME'] = selected.displayName;
        env[prefix + '_MODEL_DISPLAY_NAME_FOR'] = selected.model;
        if (config[result.role].model !== selected.model || (config[result.role].reasoningEffort || '') !== selected.effort || !env[prefix + '_MODEL_SETTINGS_SAVED_AT']) {
          env[prefix + '_MODEL_SETTINGS_SAVED_AT'] = String(backend.now());
        }
        changed = true;
      }
      // Write only allowlisted runtime/model keys into the latest environment.
      // Account credentials, pause flags, permissions and history are untouched.
      if (changed) writePersistentEnv(backend.root, env);
      const current = backend.refreshConfig(), catalogs = {};
      backend.modelCatalogs ||= new Map();
      for (const result of inspected) {
        const { role } = result;
        if (result.runtime) backend.state.runtimes[role] = result.repairPath && bridgeActive(backend)
          ? { ...result.runtime, ok: false, detail: result.error } : result.runtime;
        else backend.state.runtimes[role] = { ok: false, path: null, detail: result.error };
        if (result.catalog) {
          const catalog = { ...result.catalog, selected: { model: current[role].model || '', effort: current[role].reasoningEffort || '' } };
          catalogs[role] = catalog;
          backend.modelCatalogs.set(role, { catalog, at: backend.now(), identity: modelCatalogIdentity(current, role) });
          Object.assign(backend.state.models[role], { ok: true,
            detail: '已通过原生账号读取模型目录；未发起推理，未核实余额或免费额度。' });
        }
        backend.state.assistantDetection.roles[role] = {
          stage: result.selection ? 'synced' : 'error', pathFound: Boolean(result.runtime),
          detail: result.selection ? '程序、模型和档位已同步；仅影响后续新调用。' : result.error,
        };
      }
      try { saveRuntimePaths(backend.root, backend.state.settings, backend.state.runtimes); }
      catch { backend.state.assistantDetection.detail = '设置已保存，程序位置显示缓存未写入，下次打开将重新查找。'; }
      if (!backend.state.assistantDetection.detail.includes('缓存')) {
        const count = inspected.filter(result => result.selection).length;
        backend.state.assistantDetection.detail = count === inspected.length ? '已启用助手的程序、模型与档位已同步。' : count ? '部分设置已同步；未识别的部分保留原值。' : '未能同步原生模型设置，原选择保留，请查看检测提示。';
      }
      return { catalogs };
    } catch (error) {
      backend.state.assistantDetection.detail = backend.sanitize(error);
      for (const role of config.onebot.activeRoles || roles) backend.state.assistantDetection.roles[role] = { stage: 'error', detail: backend.sanitize(error) };
      throw error;
    } finally {
      backend.state.assistantDetection.running = false;
      if (!backend.disposed) backend.publish();
    }
  })();
  const job = work.then(async result => ({ ...result, state: await backend.getState() }));
  backend.assistantDetectionJob = job;
  try { return await job; }
  finally { if (backend.assistantDetectionJob === job) backend.assistantDetectionJob = null; }
}
