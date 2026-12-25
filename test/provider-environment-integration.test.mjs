import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { codexChildEnv } from '../src/providers/codex.mjs';
import { dshChildEnv } from '../src/providers/dsh.mjs';

test('both actual provider launch wrappers prevent synthetic bridge secrets and preload hooks reaching Node', () => {
  const source = { SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: process.env.PATH || '',
    CODEX_HOME: 'existing-account-pointer', DSH_HOME: 'ambient-profile',
    ONEBOT_CODEX_TOKEN: 'synthetic-bridge-canary', QQ_DSH_APP_SECRET: 'synthetic-app-canary',
    UNKNOWN_SERVICE_PASSWORD: 'synthetic-password-canary', CHAT_WORKSPACE: 'private-project-location',
    NODE_OPTIONS: '--require unavailable_attack_module', NODE_PATH: 'untrusted-modules',
    HTTP_PROXY: 'http://user:synthetic-password@127.0.0.1:1', OPENAI_API_KEY: 'synthetic-api-canary' };
  const keys = ['ONEBOT_CODEX_TOKEN', 'QQ_DSH_APP_SECRET', 'UNKNOWN_SERVICE_PASSWORD', 'CHAT_WORKSPACE',
    'NODE_OPTIONS', 'NODE_PATH', 'HTTP_PROXY', 'OPENAI_API_KEY'];
  const script = `const keys=${JSON.stringify(keys)}; process.stdout.write(JSON.stringify({secretNames:keys.filter(k=>process.env[k]!==undefined),codexHome:process.env.CODEX_HOME??null,dshHome:process.env.DSH_HOME??null}));`;
  for (const role of ['codex', 'dsh']) {
    const env = role === 'codex' ? codexChildEnv(source) : dshChildEnv(source, 'explicit-private-profile');
    const result = JSON.parse(execFileSync(process.execPath, ['-e', script], { env, windowsHide: true, encoding: 'utf8', timeout: 5000 }));
    assert.deepEqual(result.secretNames, []);
    assert.equal(result.codexHome, role === 'codex' ? 'existing-account-pointer' : null);
    assert.equal(result.dshHome, role === 'dsh' ? 'explicit-private-profile' : null);
  }
});
