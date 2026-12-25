import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_RPGMAP_MCP_ENDPOINT,
  DEFAULT_RPGMAP_TIMEOUT_MS,
  createRpgmapMcpClient,
} from './rpgmap-mcp-client.mjs';

export function resolveRpgmapDiscoveryDir(env = process.env) {
  if (env?.RPGMAP_DISCOVERY_DIR && String(env.RPGMAP_DISCOVERY_DIR).trim()) {
    return path.resolve(String(env.RPGMAP_DISCOVERY_DIR).trim());
  }
  if (env?.LOCALAPPDATA && String(env.LOCALAPPDATA).trim()) {
    return path.join(String(env.LOCALAPPDATA).trim(), 'RPGmap');
  }
  return path.join(os.homedir(), 'AppData', 'Local', 'RPGmap');
}

export function defaultIsPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function extractRuntimeEndpoint(runtimeData) {
  if (!runtimeData || typeof runtimeData !== 'object') return '';
  if (typeof runtimeData.mcpEndpoint === 'string' && runtimeData.mcpEndpoint.trim()) {
    return runtimeData.mcpEndpoint.trim();
  }
  if (typeof runtimeData.endpoint === 'string' && runtimeData.endpoint.trim()) {
    return runtimeData.endpoint.trim();
  }
  if (typeof runtimeData.url === 'string' && runtimeData.url.trim()) {
    return runtimeData.url.trim();
  }
  const port = Number(runtimeData.port);
  if (Number.isInteger(port) && port > 0 && port <= 65535) {
    return `http://127.0.0.1:${port}/mcp`;
  }
  return '';
}

function defaultSpawnDetached(exePath) {
  const child = spawn(exePath, [], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref?.();
  return child;
}

export async function discoverRpgmap({
  discoveryDir = '',
  env = process.env,
  secret = '',
  timeoutMs = DEFAULT_RPGMAP_TIMEOUT_MS,
  fallbackEndpoint = DEFAULT_RPGMAP_MCP_ENDPOINT,
  fetchImpl = globalThis.fetch,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  const dir = discoveryDir ? path.resolve(discoveryDir) : resolveRpgmapDiscoveryDir(env);
  const runtimeFile = path.join(dir, 'runtime-endpoint.json');
  const installFile = path.join(dir, 'install-manifest.json');

  // L1: 运行态秒连 — 读取 runtime-endpoint.json，校验 pid 存活并心跳探测
  const runtimeInfo = readJsonFile(runtimeFile);
  if (runtimeInfo) {
    const pid = Number(runtimeInfo.pid);
    const endpoint = extractRuntimeEndpoint(runtimeInfo);
    if (endpoint && isPidAlive(pid)) {
      const client = createRpgmapMcpClient({ endpoint, secret, timeoutMs, fetchImpl });
      const ping = await client.ping();
      if (ping.ok) {
        return {
          ok: true,
          tier: 'L1',
          status: 'connected',
          endpoint,
          pid,
          worldId: ping.worldId || '',
          worldInitialized: Boolean(ping.worldInitialized),
          readOnly: Boolean(ping.readOnly),
          toolCount: ping.toolCount || 0,
          tools: ping.tools || [],
          version: ping.version || '',
          latencyMs: ping.latencyMs || 0,
          discoveryDir: dir,
          message: '已自动发现运行中的 RPGmap',
        };
      }
    }
  }

  // L2: 未启动一键拉起 — 读取 install-manifest.json
  const installInfo = readJsonFile(installFile);
  const exePath = typeof installInfo?.exePath === 'string' ? installInfo.exePath.trim() : '';
  const hasExe = Boolean(exePath && fs.existsSync(exePath) && fs.statSync(exePath).isFile());
  if (hasExe) {
    // 顺手探测一次兜底端口，以防用户手动启动了未写 runtime-endpoint.json 的实例
    const probeFallback = await createRpgmapMcpClient({
      endpoint: fallbackEndpoint,
      secret,
      timeoutMs: Math.min(timeoutMs, 1500),
      fetchImpl,
    }).ping();
    if (probeFallback.ok) {
      return {
        ok: true,
        tier: 'L3',
        status: 'connected',
        endpoint: fallbackEndpoint,
        exePath,
        worldId: probeFallback.worldId || '',
        worldInitialized: Boolean(probeFallback.worldInitialized),
        readOnly: Boolean(probeFallback.readOnly),
        toolCount: probeFallback.toolCount || 0,
        tools: probeFallback.tools || [],
        version: probeFallback.version || '',
        latencyMs: probeFallback.latencyMs || 0,
        discoveryDir: dir,
        message: '已通过默认端口自动连接到 RPGmap',
      };
    }

    return {
      ok: false,
      tier: 'L2',
      status: 'installed-stopped',
      canLaunch: true,
      exePath,
      installVersion: String(installInfo?.version || ''),
      fallbackEndpoint,
      discoveryDir: dir,
      message: '检测到本机已安装 RPGmap（未运行），可一键启动并连接',
    };
  }

  // L3: 兜底探测 http://127.0.0.1:30000/mcp
  const l3Ping = await createRpgmapMcpClient({
    endpoint: fallbackEndpoint,
    secret,
    timeoutMs,
    fetchImpl,
  }).ping();
  if (l3Ping.ok) {
    return {
      ok: true,
      tier: 'L3',
      status: 'connected',
      endpoint: fallbackEndpoint,
      worldId: l3Ping.worldId || '',
      worldInitialized: Boolean(l3Ping.worldInitialized),
      readOnly: Boolean(l3Ping.readOnly),
      toolCount: l3Ping.toolCount || 0,
      tools: l3Ping.tools || [],
      version: l3Ping.version || '',
      latencyMs: l3Ping.latencyMs || 0,
      discoveryDir: dir,
      message: '已通过默认端口自动连接到 RPGmap',
    };
  }

  return {
    ok: false,
    tier: 'L3',
    status: 'manual-required',
    canLaunch: false,
    exePath: '',
    fallbackEndpoint,
    discoveryDir: dir,
    error: l3Ping.error || '默认端口不可达',
    message: '未检测到运行中或已安装的 RPGmap，请手动选择 RPGmap.exe 或输入局域网远程地址',
  };
}

export async function launchRpgmapAndConnect({
  exePath = '',
  discoveryDir = '',
  env = process.env,
  secret = '',
  timeoutMs = 15000,
  pollIntervalMs = 500,
  fallbackEndpoint = DEFAULT_RPGMAP_MCP_ENDPOINT,
  fetchImpl = globalThis.fetch,
  isPidAlive = defaultIsPidAlive,
  spawnImpl = defaultSpawnDetached,
} = {}) {
  const dir = discoveryDir ? path.resolve(discoveryDir) : resolveRpgmapDiscoveryDir(env);
  let resolvedExe = String(exePath || '').trim();
  if (!resolvedExe) {
    const installInfo = readJsonFile(path.join(dir, 'install-manifest.json'));
    resolvedExe = typeof installInfo?.exePath === 'string' ? installInfo.exePath.trim() : '';
  }
  if (!resolvedExe || !fs.existsSync(resolvedExe) || !fs.statSync(resolvedExe).isFile()) {
    return {
      ok: false,
      tier: 'L2',
      status: 'exe-missing',
      error: '未找到有效的 RPGmap.exe 路径，请手动选择安装位置',
    };
  }

  try {
    spawnImpl(resolvedExe);
  } catch (err) {
    return {
      ok: false,
      tier: 'L2',
      status: 'launch-failed',
      exePath: resolvedExe,
      error: `启动 RPGmap 失败：${err?.message || err}`,
    };
  }

  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 15000);
  const interval = Math.max(50, Number(pollIntervalMs) || 500);

  while (Date.now() <= deadline) {
    const found = await discoverRpgmap({
      discoveryDir: dir,
      env,
      secret,
      timeoutMs: Math.min(2000, interval * 3),
      fallbackEndpoint,
      fetchImpl,
      isPidAlive,
    });
    if (found.ok) {
      return {
        ...found,
        launched: true,
        exePath: resolvedExe,
        message: '已启动 RPGmap 并成功握手连接',
      };
    }
    if (Date.now() + interval > deadline) break;
    await new Promise(r => setTimeout(r, interval));
  }

  return {
    ok: false,
    tier: 'L2',
    status: 'launch-timeout',
    launched: true,
    exePath: resolvedExe,
    error: `已拉起 RPGmap，但在 ${Math.round(timeoutMs / 1000)} 秒内未检测到 /mcp 握手响应`,
  };
}
