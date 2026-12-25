import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DesktopController } from '../src/desktop/controller.mjs';
import { CONTROLLER_METHODS } from '../src/desktop/security.mjs';

test('connection startup RPC keeps roles and preferences structured without exposing process or shell control', async () => {
  const calls = [], child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  child.send = (request, callback) => {
    calls.push(request); callback?.(null);
    queueMicrotask(() => child.emit('message', { type: 'response', id: request.id, ok: true, result: { configured: false } }));
  };
  child.disconnect = () => { child.exitCode = 0; child.emit('exit', 0); };
  const controller = new DesktopController({ forkProcess: () => child });
  try {
    await controller.connectAccount('dsh');
    await controller.ensureAccountReady('codex');
    await controller.startConnections({ startBridge: false });
    await controller.stopConnections();
    await controller.saveStartupPreferences({ autoConnect: true });
    assert.deepEqual(calls.map(({ method, params }) => ({ method, params })), [
      { method: 'connectAccount', params: { role: 'dsh' } },
      { method: 'ensureAccountReady', params: { role: 'codex' } },
      { method: 'startConnections', params: { startBridge: false } },
      { method: 'stopConnections', params: undefined },
      { method: 'saveStartupPreferences', params: { autoConnect: true } },
    ]);
    for (const { method } of calls) assert.equal(CONTROLLER_METHODS.has(method), true);
    for (const method of ['dispose', '_call', 'exec', 'spawn', 'launchSnowluma']) assert.equal(CONTROLLER_METHODS.has(method), false);
  } finally { await controller.dispose(); }
});
