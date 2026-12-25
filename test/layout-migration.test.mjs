import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { planLayoutMigration, migrateLayout, rollbackLayout } from '../src/layout-migration.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-layout-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^qq-layout-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const directory of ['src', '.local', 'workspace']) fs.mkdirSync(path.join(root, directory));
  for (const [name, content] of Object.entries({
    'package.json': '{"private":true}', 'README.md': 'app readme', '.gitignore': '.local/\n.env\n',
    'desktop.cmd': '@echo off\r\necho original desktop\r\n', 'start.cmd': '@echo off\r\necho original start\r\n',
    'AGENTS.md': 'root folder boundaries', '整体说明.md': 'root overview', '待做项.md': 'root todo',
    '.env': 'PRIVATE_FIXTURE_ONLY=true\n',
  })) fs.writeFileSync(path.join(root, name), content);
  fs.writeFileSync(path.join(root, 'src', 'main.mjs'), '// app');
  fs.writeFileSync(path.join(root, '.local', 'history.json'), '{"seen":["message-1"]}');
  fs.writeFileSync(path.join(root, 'workspace', 'keep.txt'), 'project artifact');
  return root;
}

test('layout preflight only inventories its app allowlist and leaves root documents and workspace alone', t => {
  const root = fixture(t), before = fs.readdirSync(root).sort();
  fs.writeFileSync(path.join(root, 'unrelated.txt'), 'leave me');
  const plan = planLayoutMigration(root);
  assert.ok(plan.entries.some(entry => entry.name === '.env'));
  assert.ok(plan.entries.some(entry => entry.name === '.gitignore'));
  for (const name of ['workspace', 'AGENTS.md', '整体说明.md', '待做项.md', 'unrelated.txt']) assert.ok(!plan.entries.some(entry => entry.name === name));
  assert.equal(plan.entries[0].name, 'src');
  assert.equal(plan.entries.at(-1).name, '.local');
  assert.deepEqual(fs.readdirSync(root).filter(name => name !== 'unrelated.txt').sort(), before);
  assert.throws(() => planLayoutMigration('.'), /绝对/);
});

test('migration and rollback preserve history, launchers, documents and workspace without overwriting', t => {
  const root = fixture(t), target = path.join(root, '聊天工具');
  const result = migrateLayout(root);
  assert.equal(result.status, 'complete');
  assert.equal(fs.readFileSync(path.join(target, '.local', 'history.json'), 'utf8'), '{"seen":["message-1"]}');
  assert.equal(fs.readFileSync(path.join(root, 'workspace', 'keep.txt'), 'utf8'), 'project artifact');
  assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), 'root folder boundaries');
  assert.equal(fs.existsSync(path.join(target, 'workspace')), false);
  assert.deepEqual(fs.readdirSync(root).filter(f=>f.endsWith('.cmd')),['QiyuTerminal.cmd']);
  assert.match(fs.readFileSync(path.join(root, 'QiyuTerminal.cmd'), 'utf8'), /chcp 65001[\s\S]*聊天工具\\desktop\.vbs/);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /聊天工具\/记忆资料\//);
  assert.equal(fs.existsSync(path.join(target, '.local', 'bridge.lock')), false);
  assert.throws(() => migrateLayout(root), /已有迁移记录/);
  const rolledBack = rollbackLayout(root);
  assert.equal(rolledBack.status, 'rolled-back');
  assert.equal(fs.readFileSync(path.join(root, 'desktop.cmd'), 'utf8'), '@echo off\r\necho original desktop\r\n');
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), '.local/\n.env\n');
  assert.equal(fs.readFileSync(path.join(root, '.local', 'history.json'), 'utf8'), '{"seen":["message-1"]}');
  assert.equal(fs.existsSync(target), false);
  assert.equal(rollbackLayout(root).status, 'rolled-back');
});

test('a failed move automatically rolls back completed moves and releases its migration lock', t => {
  const root = fixture(t); let calls = 0;
  assert.throws(() => migrateLayout(root, { renameSync(source, target) {
    calls++; if (calls === 3) throw new Error('simulated move failure'); fs.renameSync(source, target);
  } }), error => error.migration?.status === 'rolled-back');
  assert.equal(fs.existsSync(path.join(root, 'src', 'main.mjs')), true);
  assert.equal(fs.existsSync(path.join(root, '.local', 'bridge.lock')), false);
  assert.equal(fs.existsSync(path.join(root, '.layout-migration', 'operation.lock')), false);
  assert.equal(fs.existsSync(path.join(root, '聊天工具')), false);
});

test('changed generated entry and occupied original paths block rollback before any move', t => {
  const root = fixture(t); migrateLayout(root);
  const rootLauncher = path.join(root, 'QiyuTerminal.cmd'), generated = fs.readFileSync(rootLauncher, 'utf8');
  fs.writeFileSync(rootLauncher, 'user changed this launcher');
  assert.throws(() => rollbackLayout(root), /已被修改/);
  assert.equal(fs.existsSync(path.join(root, '聊天工具', 'src', 'main.mjs')), true);
  fs.writeFileSync(rootLauncher, generated);
  fs.mkdirSync(path.join(root, 'src')); fs.writeFileSync(path.join(root, 'src', 'new.txt'), 'do not overwrite');
  assert.throws(() => rollbackLayout(root), /原位置已有内容/);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'new.txt'), 'utf8'), 'do not overwrite');
  assert.equal(fs.readFileSync(rootLauncher, 'utf8'), generated);
});

test('existing destinations, live bridge processes and junctions are rejected in preflight', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, '聊天工具'));
  assert.throws(() => planLayoutMigration(root), /目标目录已存在/);
  fs.rmdirSync(path.join(root, '聊天工具'));
  fs.writeFileSync(path.join(root, '.local', 'bridge.lock'), JSON.stringify({ pid: process.pid }));
  assert.throws(() => planLayoutMigration(root), /仍在运行/);
  fs.unlinkSync(path.join(root, '.local', 'bridge.lock'));
  fs.symlinkSync(path.join(root, 'workspace'), path.join(root, 'src', 'forbidden-link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => planLayoutMigration(root), /符号链接或目录联接/);
  assert.equal(fs.readFileSync(path.join(root, 'workspace', 'keep.txt'), 'utf8'), 'project artifact');
});

test('active SQLite access prevents migration and a closed database remains intact', t => {
  const root = fixture(t), file = path.join(root, '.local', 'control.sqlite');
  const db = new DatabaseSync(file); db.exec('CREATE TABLE test(value TEXT); INSERT INTO test VALUES(\'preserved\'); BEGIN EXCLUSIVE;');
  try { assert.throws(() => planLayoutMigration(root), /数据库/); }
  finally { db.exec('ROLLBACK'); db.close(); }
  assert.equal(planLayoutMigration(root).databaseCount, 1);
  const reopened = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(reopened.prepare('SELECT value FROM test').get().value, 'preserved'); }
  finally { reopened.close(); }
});

test('rollback recovers a rename interrupted before its journal update and rejects escaped entries', t => {
  const root = fixture(t), plan = planLayoutMigration(root), target = path.join(root, '聊天工具');
  fs.mkdirSync(target); fs.mkdirSync(path.join(root, '.layout-migration'));
  fs.renameSync(path.join(root, 'src'), path.join(target, 'src'));
  const manifest = { version: 1, root, target, status: 'moving', generated: [],
    entries: plan.entries.map(entry => ({ name: entry.name, kind: entry.kind, state: 'pending' })) };
  const journal = path.join(root, '.layout-migration', 'manifest.json');
  fs.writeFileSync(journal, JSON.stringify(manifest));
  fs.writeFileSync(path.join(root, '.layout-migration', 'operation.lock'), JSON.stringify({ pid: 2147483647, nonce: 'interrupted-process' }));
  assert.equal(rollbackLayout(root).status, 'rolled-back');
  assert.equal(fs.existsSync(path.join(root, 'src', 'main.mjs')), true);
  manifest.status = 'rolling-back'; manifest.entries.find(entry => entry.name === 'src').state = 'moved';
  fs.writeFileSync(journal, JSON.stringify(manifest));
  assert.equal(rollbackLayout(root).status, 'rolled-back');
  manifest.status = 'moving'; manifest.entries[0].name = '..\\workspace';
  fs.writeFileSync(journal, JSON.stringify(manifest));
  assert.throws(() => rollbackLayout(root), /条目无效/);
  assert.equal(fs.readFileSync(path.join(root, 'workspace', 'keep.txt'), 'utf8'), 'project artifact');
});

test('v1 launcher records still roll back without accepting modified launchers', t=>{
 const root=fixture(t);
 const {manifestFile}=migrateLayout(root);
 const m=JSON.parse(fs.readFileSync(manifestFile,'utf8'));
 assert.equal(m.version,2);
 m.version=1;
 const item=m.generated.find(x=>x.name==='QiyuTerminal.cmd');
 const original=path.join(root,item.name);
 item.name='desktop.cmd';
 fs.renameSync(original,path.join(root,item.name));
 fs.copyFileSync(path.join(root,item.name),path.join(root,'start.cmd'));
 m.generated.push({...item,name:'start.cmd'});
 fs.writeFileSync(manifestFile,JSON.stringify(m));
 const file=path.join(root,'start.cmd'),saved=fs.readFileSync(file);
 fs.appendFileSync(file,'changed');
 assert.throws(()=>rollbackLayout(root),/回滚不会覆盖/);
 fs.writeFileSync(file,saved);
 assert.equal(rollbackLayout(root).status,'rolled-back');
 assert.match(fs.readFileSync(file,'utf8'),/original start/);
});
test('new layout refuses a legacy generated name injected into its journal',t=>{
 const root=fixture(t);
 const {manifestFile}=migrateLayout(root);
 const m=JSON.parse(fs.readFileSync(manifestFile,'utf8'));
 m.generated[0].name='desktop.cmd';
 fs.writeFileSync(manifestFile,JSON.stringify(m));
 assert.throws(()=>rollbackLayout(root),/迁移记录无效/);
 assert.ok(fs.existsSync(path.join(root,'QiyuTerminal.cmd')));
});
