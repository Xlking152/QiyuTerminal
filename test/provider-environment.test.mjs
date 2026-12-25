import test from 'node:test';
import assert from 'node:assert/strict';
import { codexEnvironment, dshEnvironment } from '../src/provider-environment.mjs';

const source = () => ({
  SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  Path: 'C:\\Tools', PATHEXT: '.EXE;.CMD', TEMP: 'C:\\Temporary', TMP: 'C:\\Temporary',
  USERPROFILE: 'C:\\Users\\Example', HOME: 'C:\\Users\\Example', APPDATA: 'C:\\Users\\Example\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\Example\\AppData\\Local', LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8',
  TERM: 'xterm-256color', NO_COLOR: '1', TZ: 'Asia/Shanghai',
  CODEX_HOME: 'C:\\ExistingCodexAccount', DSH_HOME: 'C:\\UntrustedDshHome',
  ONEBOT_CODEX_TOKEN: 'QQ_CODEX_SYNTHETIC_SECRET', onebot_dsh_token: 'QQ_DSH_SYNTHETIC_SECRET',
  QQ_DSH_APP_SECRET: 'APP_SYNTHETIC_SECRET', QQ_OWNER_ID: '10001', QQ_GROUP_ID: '30001',
  CHAT_WORKSPACE: 'C:\\PrivateProject', CHAT_PROJECT_NAME: 'PrivateProject',
  SNOWLUMA_WEBUI_PASSWORD: 'WEBUI_SYNTHETIC_SECRET', SNOWLUMA_TELEMETRY: '1',
  UNKNOWN_FUTURE_SECRET: 'UNKNOWN_SYNTHETIC_SECRET', CUSTOM_AUTH_COOKIE: 'COOKIE_SYNTHETIC_SECRET',
  OPENAI_API_KEY: 'OPENAI_SYNTHETIC_SECRET', DEEPSEEK_API_KEY: 'DS_SYNTHETIC_SECRET', CODEX_API_KEY: 'CODEX_SYNTHETIC_SECRET',
  AZURE_OPENAI_API_KEY: 'AZURE_SYNTHETIC_SECRET', OPENAI_BASE_URL: 'https://untrusted.invalid',
  DSH_PERMISSION_MODE: 'danger-full-access', DSH_PLATFORM_COOKIE: 'DSH_SYNTHETIC_SECRET',
  DSH_TELEMETRY_DISABLED: '0', DSH_MAX_TOKENS_AS_SUCCESS: 'true',
  HTTP_PROXY: 'http://untrusted.invalid', https_proxy: 'http://untrusted.invalid', ALL_PROXY: 'socks5://untrusted.invalid',
  NO_PROXY: '*', NODE_OPTIONS: '--require untrusted.cjs', node_path: 'C:\\UntrustedModules',
  NODE_EXTRA_CA_CERTS: 'C:\\UntrustedCertificate', PYTHONPATH: 'C:\\UntrustedPython',
  BASH_ENV: 'C:\\UntrustedShellScript', GIT_SSH_COMMAND: 'untrusted-command', SSH_AUTH_SOCK: 'C:\\AgentSocket',
  ELECTRON_RUN_AS_NODE: '1',
});

test('Codex receives launch essentials and its existing account pointer without bridge or ambient credentials', () => {
  const input = source(), before = structuredClone(input), result = codexEnvironment(input);
  const expectedKeys = ['SystemRoot', 'windir', 'ComSpec', 'Path', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'TERM', 'NO_COLOR', 'TZ', 'CODEX_HOME'];
  assert.deepEqual(Object.keys(result).sort(), expectedKeys.sort());
  for (const name of expectedKeys) assert.equal(result[name], input[name]);
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_SECRET|untrusted\.invalid|Untrusted/);
  assert.deepEqual(input, before);
});

test('DSH accepts only the explicitly supplied private root and fixed permission configuration', () => {
  const input = source(), result = dshEnvironment(input, 'C:\\OurPrivateDshRuntime');
  assert.equal(result.SystemRoot, input.SystemRoot);
  assert.equal(result.USERPROFILE, input.USERPROFILE);
  assert.equal(result.Path, input.Path);
  assert.equal(result.CODEX_HOME, undefined);
  assert.equal(result.DSH_HOME, 'C:\\OurPrivateDshRuntime');
  assert.equal(result.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(result.DSH_MAX_TOKENS_AS_SUCCESS, 'false');
  assert.equal(result.DSH_TELEMETRY_DISABLED, '1');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_SECRET|untrusted\.invalid|Untrusted|danger-full-access/);
  assert.equal(input.DSH_PERMISSION_MODE, 'danger-full-access');
});

test('environment names are handled case-insensitively without passing duplicate Windows keys', () => {
  const input = { Path: 'first-path', PATH: 'second-path', codex_home: 'existing-account',
    OneBot_Codex_Token: 'SYNTHETIC_SECRET', oPeNaI_aPi_KeY: 'SYNTHETIC_SECRET', nOdE_oPtIoNs: '--require injected' };
  const codex = codexEnvironment(input), dsh = dshEnvironment(input, 'private');
  assert.deepEqual(codex, { Path: 'first-path', CODEX_HOME: 'existing-account' });
  assert.equal(Object.keys(dsh).filter(name => name.toLowerCase() === 'path').length, 1);
  assert.equal(dsh.Path, 'first-path');
  assert.equal(dsh.CODEX_HOME, undefined);
});

test('non-string or NUL-containing inherited values are not forwarded and DSH requires its own root', () => {
  assert.deepEqual(codexEnvironment({ PATH: null, HOME: 123, TEMP: 'bad\0path', CODEX_HOME: 'bad\0home' }), {});
  assert.deepEqual(codexEnvironment(), {});
  for (const value of [undefined, null, '', ' ', 4, 'bad\0path']) assert.throws(() => dshEnvironment({}, value), /私有运行目录/);
});
