import test from 'node:test';
import assert from 'node:assert/strict';
import { startupEnvironment } from '../src/startup-environment.mjs';
import { controllerChildEnv } from '../src/desktop/controller.mjs';

test('trusted launchers reject ambient loader injections without removing bridge configuration', () => {
  const input = { PATH: 'system', NODE_OPTIONS: '--require untrusted.js', node_path: 'untrusted-modules',
    Electron_Run_As_Node: '1', ONEBOT_CODEX_TOKEN: 'synthetic-test-value', CHAT_WORKSPACE: 'D:\\project' };
  const result = startupEnvironment(input);
  assert.deepEqual(result, { PATH: 'system', ONEBOT_CODEX_TOKEN: 'synthetic-test-value', CHAT_WORKSPACE: 'D:\\project' });
  assert.equal(input.NODE_OPTIONS, '--require untrusted.js');
  assert.deepEqual(controllerChildEnv(input, 'D:\\app'), { ...result, AICHATROOM_ROOT: 'D:\\app' });
});
