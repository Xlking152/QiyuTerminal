import test from 'node:test';
import assert from 'node:assert/strict';
import { chatReadiness } from '../src/desktop/ui/ui-model.mjs';

const snapshot = (bridge = 'stopped', codex = 'online', dsh = 'online') => ({ configured: true, bridge: { state: bridge },
  accounts: { codex: { connectionState: codex }, dsh: { connectionState: dsh } } });

test('online accounts do not imply chat readiness while the bridge is stopped or failed', () => {
  const connected = snapshot(); connected.connectionStartup = { state: 'connected', detail: 'old connection success' };
  const value = chatReadiness(connected);
  assert.equal(value.ready, false); assert.equal(value.label, '中转未启动'); assert.equal(value.kind, 'warning');
  assert.equal(value.detail, '小号在线，启动中转后才会回复。');
  assert.equal(value.mirror, '本地记录 · 中转未启动'); assert.notEqual(value.dot, 'online');
  assert.equal(chatReadiness(snapshot('error')).ready, false);
  assert.equal(chatReadiness(snapshot('error')).mirror, '本地记录 · 聊天已暂停');
});

test('running chat requires both verified online accounts, including accepted connection aliases', () => {
  for (const codex of ['online', 'connected', 'verified']) for (const dsh of ['online', 'connected', 'verified']) {
    const value = chatReadiness(snapshot('running', codex, dsh));
    assert.equal(value.ready, true); assert.equal(value.label, 'QQ聊天已就绪');
    assert.equal(value.dot, 'online'); assert.equal(value.kind, 'success');
  }
  const ingressLost = chatReadiness(snapshot('running', 'offline'));
  assert.match(ingressLost.label, /入口离线.*暂停/); assert.equal(ingressLost.ready, false);
  const dshLost = chatReadiness(snapshot('running', 'online', 'offline'));
  assert.match(dshLost.label, /DSH离线.*暂停/); assert.equal(dshLost.mirror, '本地记录 · 聊天已暂停');
});

test('transitions and account checks cannot appear as a ready or live mirror', () => {
  for (const [state, label] of [['starting', '中转启动中'], ['stopping', '中转停止中']]) {
    const value = chatReadiness(snapshot(state)); assert.equal(value.label, label); assert.equal(value.kind, 'pending'); assert.equal(value.ready, false);
  }
  const connecting = snapshot(); connecting.connectionStartup = { state: 'starting' }; connecting.accounts.dsh.connectionState = 'checking';
  assert.equal(chatReadiness(connecting).label, '小号连接中');
  assert.match(chatReadiness(snapshot('running', 'reconnecting')).label, /入口连接中.*暂停/);
  assert.match(chatReadiness(snapshot('running', 'online', 'pending')).label, /DSH连接中.*暂停/);
  const loading = snapshot('stopped', 'offline', 'offline'); loading.accounts.codex.processState = 'launching';
  assert.equal(chatReadiness(loading).label, '小号连接中');
});

test('preview and absent service snapshots never claim a ready QQ chat', () => {
  const value = chatReadiness({ ...snapshot('running'), preview: true });
  assert.equal(value.ready, false); assert.equal(value.mirror, '离线界面演示 · 示例数据'); assert.notEqual(value.dot, 'online');
  const missing = chatReadiness(); assert.equal(missing.ready, false); assert.match(missing.detail, /先保存/);
});
