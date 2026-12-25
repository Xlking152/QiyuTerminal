import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONTROLLER_METHODS, assertRole, trustedRenderer, loginTarget, trySnowlumaLogin, allowedLoginNavigation } from '../src/desktop/security.mjs';

test('desktop IPC trusts only the exact local renderer document', () => {
  const entry = path.resolve('src/desktop/ui/terminal.html');
  const url = pathToFileURL(entry).href;
  assert.equal(trustedRenderer(url, entry), true);
  for (const candidate of [`${url}?x=1`, `${url}#frame`, `${url}/other`, 'https://127.0.0.1/index.html', 'about:blank', 'not a url']) {
    assert.equal(trustedRenderer(candidate, entry), false, candidate);
  }
  assert.equal(trustedRenderer(pathToFileURL(path.resolve('src/desktop/ui/other.html')).href, entry), false);
});

test('SnowLuma login URLs are fixed local roots and never contain management passwords or tokens', () => {
  const password = 'Sl!aBcD0123_-aBcD0123_-aBcDAa9';
  assert.deepEqual(loginTarget('codex', { webuiPort: 6099, webuiPassword: password }), {
    port: 6099, url: 'http://127.0.0.1:6099/',
  });
  assert.deepEqual(loginTarget('dsh', { webuiPort: 6100, webuiPassword: password }), {
    port: 6100, url: 'http://127.0.0.1:6100/',
  });
  for (const role of ['', 'other', undefined, 6099, { toString: () => 'codex' }]) assert.throws(() => assertRole(role));
  for (const saved of [undefined, {}, { webuiPort: 6100, webuiPassword: password }, { webuiPort: '6099', webuiPassword: password },
    { webuiPort: 6099, webuiPassword: 'short' }, { webuiPort: 6099, webuiPassword: 'a'.repeat(513) },
    { webuiPort: 6099, webuiPassword: `${password}\n` }, { webuiPort: 6099, webuiToken: password }]) {
    assert.throws(() => loginTarget('codex', saved));
  }
});

test('login navigation stays on the selected HTTP loopback origin', () => {
  for (const url of ['http://127.0.0.1:6099/', 'http://127.0.0.1:6099/#/login', 'http://127.0.0.1:6099/api/check']) {
    assert.equal(allowedLoginNavigation(url, 6099), true, url);
  }
  for (const url of ['http://127.0.0.1:6100/webui/', 'http://localhost:6099/webui/', 'http://127.0.0.1.evil.test:6099/',
    'https://127.0.0.1:6099/webui/', 'http://user@127.0.0.1:6099/', 'http://user:pass@127.0.0.1:6099/',
    'file:///C:/Windows/system.ini', 'javascript:alert(1)', 'about:blank', 'not a url']) {
    assert.equal(allowedLoginNavigation(url, 6099), false, url);
  }
});

test('native management auto-login sends credentials only to the local POST body', async () => {
  const saved = { webuiPort: 6099, webuiPassword: 'Sl!aBcD0123_-aBcD0123_-aBcDAa9' };
  const token = 'native-session-0123456789';
  let requests = 0;
  assert.equal(await trySnowlumaLogin('codex', saved, { request: async (url, options) => {
    requests++;
    assert.equal(url, 'http://127.0.0.1:6099/api/login');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { password: saved.webuiPassword });
    assert.deepEqual(options.headers, { 'Content-Type': 'application/json' });
    return { ok: true, json: async () => ({ success: true, token }) };
  } }), token);
  assert.equal(requests, 1);
});

test('changed passwords and unavailable auto-login leave native manual login available', async () => {
  const saved = { webuiPort: 6100, webuiPassword: 'Sl!aBcD0123_-aBcD0123_-aBcDAa9' };
  for (const response of [
    { ok: false, json: async () => ({ success: false, message: 'password changed' }) },
    { ok: true, json: async () => ({ success: false, token: 'native-session-0123456789' }) },
    { ok: true, json: async () => ({ success: true, token: 'unsafe\";token' }) },
    { ok: true, json: async () => null },
    { ok: true, json: async () => { throw new Error('invalid response'); } },
  ]) {
    assert.equal(await trySnowlumaLogin('dsh', saved, { request: async () => response }), null);
  }
  assert.equal(await trySnowlumaLogin('dsh', saved, { request: async () => { throw new Error('network unavailable'); } }), null);
  assert.equal(loginTarget('dsh', saved).url, 'http://127.0.0.1:6100/');
});

test('renderer RPC whitelist excludes lifecycle and arbitrary execution methods', () => {
  for (const method of ['getState', 'startAccount', 'stopAccount', 'startBridge', 'stopBridge']) assert.equal(CONTROLLER_METHODS.has(method), true);
  for (const method of ['dispose', 'eval', 'exec', 'runCommand', 'constructor', '__proto__']) assert.equal(CONTROLLER_METHODS.has(method), false);
});
