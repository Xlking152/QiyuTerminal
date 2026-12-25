import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONTROLLER_METHODS = new Set(['getState','manageData']);

export function sessionDeepLink(role, sessionId) {
  if (role !== 'codex' || typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) throw new Error('会话跳转信息无效。');
  return `codex://threads/${encodeURIComponent(sessionId)}`;
}

export function assertRole(role) {
  if (!['codex', 'dsh'].includes(role)) throw new Error('未知的助手身份。');
  return role;
}

export function trustedRenderer(url, entry) {
  try { return new URL(url).href === pathToFileURL(path.resolve(entry)).href; } catch { return false; }
}

export function prepareApprovalWindow(win) {
  if (!win || win.isDestroyed?.()) return () => {};
  if (win.isMinimized?.()) win.restore?.();
  if (!win.isVisible?.()) win.show?.();
  const wasOnTop = win.isAlwaysOnTop?.() === true;
  if (!wasOnTop) win.setAlwaysOnTop?.(true, 'screen-saver');
  win.moveTop?.();
  win.focus?.();
  win.flashFrame?.(true);
  return (stillPending = false) => {
    if (!win || win.isDestroyed?.()) return;
    win.flashFrame?.(false);
    if (!stillPending && !wasOnTop) win.setAlwaysOnTop?.(false);
  };
}

export function loginTarget(role, saved) {
  assertRole(role);
  const port = role === 'codex' ? 6099 : 6100;
  if (saved?.webuiPort !== port || typeof saved?.webuiPassword !== 'string' || saved.webuiPassword.length < 24 || saved.webuiPassword.length > 512 || /[\x00-\x1f\x7f]/.test(saved.webuiPassword)) {
    throw new Error('本机登录窗口配置无效，请先准备连接组件。');
  }
  return { port, url: `http://127.0.0.1:${port}/` };
}

export async function trySnowlumaLogin(role, saved, { request = fetch } = {}) {
  const target = loginTarget(role, saved);
  try {
    const response = await request(`${target.url}api/login`, { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: saved.webuiPassword }),
      signal: AbortSignal.timeout(5000) });
    const result = await response.json();
    return response.ok && result?.success === true && typeof result.token === 'string' && /^[A-Za-z0-9._~-]{16,4096}$/.test(result.token)
      ? result.token : null;
  } catch {
    // A user-changed password or an unavailable auth endpoint must still allow
    // manual login in the native WebUI. Never surface the response or secret.
    return null;
  }
}

export function allowedLoginNavigation(target, port) {
  try {
    const url = new URL(target);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === String(port) && !url.username && !url.password;
  } catch { return false; }
}
