import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cleanupSummary, displayDataSource } from '../src/desktop/ui/data-pages.mjs';

test('memory citations keep attribution while masking account and message identifiers', () => {
  const state = { settings: { ownerId: '123456789', codexQq: '234567890' },
    data: { groups: [{ id: '345678901', name: '外群' }] } };
  const displayed = displayDataSource('DSH v3；群345678901；用户123456789；群消息87654321012345', state);
  assert.match(displayed, /DSH v3/);
  assert.match(displayed, /34••••01/);
  assert.match(displayed, /12••••89/);
  assert.doesNotMatch(displayed, /345678901|123456789|87654321012345/);
});

test('cleanup status reveals a Shanghai timestamp without dumping internal group metadata', () => {
  const displayed = cleanupSummary({ lastCleanupAt: '2026-10-28T00:00:00.000Z', groupId: '123456789', secret: 'private' });
  assert.match(displayed, /08:00/);
  assert.match(displayed, /30天/);
  assert.doesNotMatch(displayed, /123456789|private|groupId/);
  assert.match(cleanupSummary({ lastCleanupAt: 'invalid' }), /尚无完成记录/);
  assert.match(cleanupSummary(null), /不删除主群、长期记忆或工作区产物/);
});

test('data management pages use local controls without a chat composer or HTML insertion', async () => {
  const html = await readFile(new URL('../src/desktop/ui/terminal.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../src/desktop/ui/terminal.mjs', import.meta.url), 'utf8');
  for(const page of ['soul','knowledge','memory','inbox'])assert.ok(script.includes(page+":'"));
  assert.doesNotMatch(html, /contenteditable|name=["']message["']|id=["']composer/i);
  assert.doesNotMatch(html,/messageSyncIntervalMinutes|openQQ/);
  assert.match(script,/operation,p,v.*id:p\?\.id,revision:p\?\.revision/);
  assert.doesNotMatch(script, /\.innerHTML\s*=|insertAdjacentHTML|send_group_msg/);
  assert.match(script,/parent:n&&\{id:n.id,version:n.version\}/);
  assert.match(script,/noteId:r.id,version:r.version,confirm:true/);
  assert.match(script,/who.onchange=.*go\('memory',who.value\)/);
});
