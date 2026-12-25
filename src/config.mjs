import {activeRoles} from './active-roles.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { homedir } from 'node:os';
import { DEFAULT_DISCUSSION_ROUNDS, parseDiscussionRounds } from './collaboration-settings.mjs';
import { workspaceRoot } from './directory-layout.mjs';

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig(env = process.env) {
  const transport = env.QQ_TRANSPORT || (env.QQ_CODEX_APP_ID || env.QQ_DSH_APP_ID ? 'official' : 'onebot');
  if (!['onebot', 'official'].includes(transport)) throw new Error('QQ_TRANSPORT 必须为 onebot 或 official。');
  const seconds = Number(env.TASK_TIMEOUT_SECONDS || 900);
  if (!Number.isFinite(seconds) || seconds < 10 || seconds > 7200) {
    throw new Error('TASK_TIMEOUT_SECONDS 必须为 10 到 7200 秒。');
  }
  const workSeconds = Number(env.WORK_TIMEOUT_SECONDS || 3600);
  if (!Number.isFinite(workSeconds) || workSeconds < 10 || workSeconds > 7200) {
    throw new Error('WORK_TIMEOUT_SECONDS 必须为 10 到 7200 秒。');
  }
  const bot = role => ({
    role,
    appId: env[`QQ_${role.toUpperCase()}_APP_ID`]?.trim() || '',
    appSecret: env[`QQ_${role.toUpperCase()}_APP_SECRET`]?.trim() || '',
  });
  const bots = { codex: bot('codex'), dsh: bot('dsh') };
  if (bots.codex.appId && bots.codex.appId === bots.dsh.appId) {
    throw new Error('两个独立 QQ 机器人必须使用不同的 AppID。');
  }
  const id = (value, label) => {
    const text = value?.trim() || '';
    if (text && (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text)))) throw new Error(`${label} 必须是有效的数字 QQ 号或群号。`);
    return text;
  };
  const onebot = {
    activeRoles: activeRoles(env.QIYU_ASSISTANTS),
    discussionRounds: parseDiscussionRounds(env.DISCUSSION_ROUNDS || DEFAULT_DISCUSSION_ROUNDS),
    ownerId: id(env.QQ_OWNER_ID, '你的 QQ 号'),
    groupId: id(env.QQ_GROUP_ID, '目标群号'),
    assistantIds: { codex: id(env.ONEBOT_CODEX_QQ, 'Codex QQ 号'), dsh: id(env.ONEBOT_DSH_QQ, 'DSH QQ 号') },
  };
  onebot.bots = Object.fromEntries(['codex', 'dsh'].map((role, index) => {
    const prefix = `ONEBOT_${role.toUpperCase()}`;
    const endpoint = env[`${prefix}_WS_URL`] || `ws://127.0.0.1:${3001 + index}`;
    let url;
    try { url = new URL(endpoint); } catch { throw new Error(`${prefix}_WS_URL 地址格式无效。`); }
    if (!['ws:', 'wss:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
      throw new Error(`${prefix}_WS_URL 必须为本机 WebSocket 地址，鉴权 token 单独配置。`);
    }
    return [role, { role, endpoint: url.href, token: env[`${prefix}_TOKEN`] || '', expectedQq: onebot.assistantIds[role] }];
  }));
  if (onebot.assistantIds.codex && onebot.assistantIds.codex === onebot.assistantIds.dsh) throw new Error('两位助手必须使用不同的 QQ 账号。');
  if (onebot.ownerId && Object.values(onebot.assistantIds).includes(onebot.ownerId)) throw new Error('你的 QQ 号不能与助手账号相同。');
  const ports = Object.values(onebot.bots).map(bot => new URL(bot.endpoint).port || (bot.endpoint.startsWith('wss:') ? '443' : '80'));
  if (ports[0] === ports[1]) throw new Error('两个 OneBot 实例需要使用不同的 WebSocket 端口。');
  if (onebot.bots.codex.token && onebot.bots.codex.token === onebot.bots.dsh.token) throw new Error('两个 OneBot 实例必须使用不同的鉴权 token。');
  onebot.ready = Boolean(onebot.ownerId && onebot.groupId && onebot.activeRoles.every(role=>onebot.bots[role].expectedQq&&onebot.bots[role].token));
  const accountHome = path.resolve(env.DSH_ACCOUNT_HOME?.trim() || path.join(homedir(), '.dsh'));
  // QQ conversations belong to the terminal; native clients remain login and
  // model-setting entry points, not a shared conversation store.
  const sessionStorage = 'terminal';
  // Client dual-session binding is canceled. Do not read DSH_NATIVE_* here:
  // QQ conversations use terminal-owned storage; native-client binding remains disabled.
  const nativeEnabled = false;
  const defaultNativeSessionsRoot = path.join(accountHome, 'sessions');
  const nativeSessionsRoot = null;
  return {
    projectRoot,
    transport,
    sessionStorage,
    onebot,
    dataDir: path.join(projectRoot, '.local'),
    projectName: env.CHAT_PROJECT_NAME?.trim() || '',
    workspace: path.resolve(env.CHAT_WORKSPACE || workspaceRoot(projectRoot)),
    timeoutMs: seconds * 1000,
    media: { ffmpegBin: env.BILI_FFMPEG_BIN || undefined, pythonBin: env.BILI_PYTHON_BIN || undefined, asrModel: env.BILI_ASR_MODEL || 'small' },
    workTimeoutMs: workSeconds * 1000,
    bots,
    codex: { bin: env.CODEX_BIN || 'codex', home: path.join(projectRoot,'.local','codex-terminal'), model: env.CODEX_MODEL || undefined, reasoningEffort: env.CODEX_REASONING_EFFORT?.trim() || undefined, sessionStorage },
    dsh: {
      bin: env.DSH_BIN || undefined,
      accountHome,
      nativeEnabled,
      nativeSessionsRoot,
      defaultNativeSessionsRoot,
      model: env.DSH_MODEL || 'deepseek-flash',
      reasoningEffort: env.DSH_REASONING_EFFORT?.trim() || 'low',
      dshHome: path.join(projectRoot, '.local', 'dsh'),
      runtimeCacheRoot: path.join(projectRoot, '.local', 'dsh-next-runtime'),
    },
  };
}
