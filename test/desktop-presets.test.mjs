import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openPrivateDatabase } from '../src/sqlite-store.mjs';
import { acquireRuntimeLock } from '../src/runtime-lock.mjs';
import { readPersistentEnv, writePersistentEnv, readDesktopPreferences, saveDesktopPreferences } from '../src/desktop/presets.mjs';

const scope = { ownerId: '10001', groupId: '30001' };
const configuration = { QQ_OWNER_ID: scope.ownerId, QQ_GROUP_ID: scope.groupId, ONEBOT_CODEX_QQ: '20001', ONEBOT_DSH_QQ: '20002',
  ONEBOT_CODEX_TOKEN: 'synthetic-token-codex', ONEBOT_DSH_TOKEN: 'synthetic-token-dsh', DISCUSSION_ROUNDS: '4',
  CODEX_BIN: 'C:\\助手目录\\codex.exe', DSH_BIN: 'C:\\DSH & Tools\\dsh.exe', UNKNOWN_SETTING: 'manual-literal-$value', QUOTED_EXTRA: "owner's C:\\new folder" };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-desktop-presets-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}
function bindDatabase(root, identity = scope) {
  const db = openPrivateDatabase(path.join(root, '.local', 'databases', 'control.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,payload TEXT NOT NULL)');
    db.prepare("INSERT OR REPLACE INTO settings VALUES('identity',?)").run(JSON.stringify({ ownerId: identity.ownerId, mainGroupId: identity.groupId }));
  } finally { db.close(); }
}

test('confirmed environment survives missing .env and manual main edits always take precedence', t => {
  const root = fixture(t), file = path.join(root, '.env');
  assert.deepEqual(readPersistentEnv(root), {});
  writePersistentEnv(root, configuration);
  const original = fs.readFileSync(file, 'utf8');
  bindDatabase(root);
  fs.unlinkSync(file);
  assert.deepEqual({ ...readPersistentEnv(root) }, configuration);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const edited = original.replace("DISCUSSION_ROUNDS='4'", "DISCUSSION_ROUNDS='6'") + "EXTRA_HAND_EDIT='keep me'\n";
  fs.writeFileSync(file, edited);
  assert.equal(readPersistentEnv(root).DISCUSSION_ROUNDS, '6');
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
  fs.unlinkSync(file);
  const restored = readPersistentEnv(root);
  assert.equal(restored.DISCUSSION_ROUNDS, '6');
  assert.equal(restored.EXTRA_HAND_EDIT, 'keep me');
  assert.equal(restored.UNKNOWN_SETTING, configuration.UNKNOWN_SETTING);
  assert.equal(fs.existsSync(path.join(root, '.local', 'bridge.lock')), false);
});

test('bad main files and damaged backups never silently overwrite the primary configuration', t => {
  const root = fixture(t), file = path.join(root, '.env');
  writePersistentEnv(root, configuration);
  const backupFile = path.join(root, '.local', 'desktop-presets', 'environment.json');
  const originalBackup = fs.readFileSync(backupFile, 'utf8');
  for (const damaged of ["QQ_OWNER_ID='10001", 'truncated assignment', 'DISCUSSION_ROUNDS=not-a-number\n']) {
    fs.writeFileSync(file, damaged);
    assert.throws(() => readPersistentEnv(root));
    assert.equal(fs.readFileSync(file, 'utf8'), damaged);
    assert.equal(fs.readFileSync(backupFile, 'utf8'), originalBackup);
  }
  fs.unlinkSync(file); fs.writeFileSync(backupFile, '{broken-private-preset');
  assert.throws(() => readPersistentEnv(root), /预设损坏/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(root, '.local', 'bridge.lock')), false);
});

test('restore verifies database ownership, app location and live bridge locks before writing', t => {
  const root = fixture(t), file = path.join(root, '.env');
  writePersistentEnv(root, configuration); bindDatabase(root, { ownerId: '99999', groupId: '30001' });
  fs.unlinkSync(file);
  assert.throws(() => readPersistentEnv(root), /主人或主群不一致/);
  assert.equal(fs.existsSync(file), false);
  const badIdentity = openPrivateDatabase(path.join(root, '.local', 'databases', 'control.sqlite'));
  badIdentity.prepare("UPDATE settings SET payload=? WHERE key='identity'").run('{synthetic-private-identity'); badIdentity.close();
  assert.throws(() => readPersistentEnv(root), error => /身份记录无效/.test(error.message) && !error.message.includes('synthetic-private-identity'));
  bindDatabase(root);
  const lock = acquireRuntimeLock(path.join(root, '.local', 'bridge.lock'));
  try { assert.throws(() => readPersistentEnv(root), /已有中转/); }
  finally { lock.release(); }
  const backup = path.join(root, '.local', 'desktop-presets', 'environment.json');
  const record = JSON.parse(fs.readFileSync(backup, 'utf8'));
  record.applicationRoot = path.join(root, 'another-installation'); fs.writeFileSync(backup, JSON.stringify(record));
  assert.throws(() => readPersistentEnv(root), /不属于当前程序/);
  assert.equal(fs.existsSync(file), false);
});

test('view preferences are scoped, survive reopen and never accept credentials or process IDs', t => {
  const root = fixture(t);
  bindDatabase(root);
  assert.equal(readDesktopPreferences(root, scope).autoConnect, false);
  const value = saveDesktopPreferences(root, { selectedGroupId: '30002', groupTopics: { 30001: 'default', 30002: 'topic-readonly' }, autoConnect: true }, scope);
  assert.deepEqual(readDesktopPreferences(root, scope), value);
  const switched = readDesktopPreferences(root, { ownerId: '99999', groupId: '30003' });
  assert.equal(switched.autoConnect, false); assert.equal(switched.selectedGroupId, null);
  assert.deepEqual(switched.groupTopics, {});
  assert.throws(() => saveDesktopPreferences(root, { password: 'must-not-be-saved' }, scope), /只接受群/);
  assert.throws(() => saveDesktopPreferences(root, { pid: 123 }, scope), /只接受群/);
  assert.throws(() => saveDesktopPreferences(root, { autoConnect: 'true' }, scope), /格式无效/);
  assert.throws(() => saveDesktopPreferences(root, { groupTopics: { 30002: '../bad' } }, scope), /话题关联/);
  assert.equal(JSON.stringify(readDesktopPreferences(root, scope)).includes('token'), false);
  assert.equal(JSON.stringify(readDesktopPreferences(root, scope)).includes('password'), false);
});

test('preset paths reject links and primary-write failures restore the previous recovery copy', t => {
  const root = fixture(t), file = path.join(root, '.env');
  writePersistentEnv(root, configuration);
  const backup = path.join(root, '.local', 'desktop-presets', 'environment.json');
  const before = fs.readFileSync(backup, 'utf8');
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.throws(() => writePersistentEnv(root, { ...configuration, DISCUSSION_ROUNDS: '7' }));
  assert.equal(fs.readFileSync(backup, 'utf8'), before);
  fs.rmdirSync(file);
  const outside = path.join(root, 'unrelated'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, '.env'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readPersistentEnv(root), /目录联接或符号链接/);
  assert.deepEqual(fs.readdirSync(outside), []);
});
