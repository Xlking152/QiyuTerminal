import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findDshBin } from '../src/providers/dsh-command.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-dsh-command-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('qq-dsh-command-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = relative => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '// inert runtime fixture');
    return target;
  };
  const options = { cwd: root, platform: 'win32', env: {}, desktopExecutables: async () => [] };
  return { root, file, options };
}

test('DSH installation directories and desktop executable select the SDK entry', async t => {
  const { root, file, options } = fixture(t);
  const entry = file('DSH & spaces/resources/app/node_modules/@deepseek-ai/dsh/lib/bin.js');
  const gui = file('DSH & spaces/DSH NEXT.exe');
  const legacy=file('legacy/DSH Desktop.exe');
  await assert.rejects(findDshBin({...options,bin:legacy}),/DSH NEXT/);
  for (const selected of [path.dirname(gui), gui, path.join(root, 'DSH & spaces/resources/app'),
    path.join(root, 'DSH & spaces/resources/app/node_modules/@deepseek-ai/dsh'), path.dirname(entry), entry]) {
    assert.equal(await findDshBin({ ...options, bin: selected }), entry);
  }
});

test('DSH npm wrapper maps to its installed SDK without executing wrapper contents', async t => {
  const { file, options } = fixture(t);
  const wrapper = file('npm & spaces/dsh.cmd');
  const entry = file('npm & spaces/node_modules/@deepseek-ai/dsh/lib/bin.js');
  assert.equal(await findDshBin({ ...options, bin: wrapper }), entry);
  assert.equal(await findDshBin({ ...options, bin: 'dsh', env: { pAtH: path.dirname(wrapper) } }), entry);
  const unrelatedWrapper = file('npm & spaces/other.cmd');
  await assert.rejects(findDshBin({ ...options, bin: unrelatedWrapper }), /DSH_BIN/);
});

test('DSH explicit invalid paths and GUI-only installation fail without automatic fallback', async t => {
  const { root, file, options } = fixture(t);
  const gui = file('GUI only/DSH NEXT.exe');
  await assert.rejects(findDshBin({ ...options, bin: gui }), /DSH_BIN/);
  await assert.rejects(findDshBin({ ...options, bin: path.dirname(gui) }), /DSH_BIN/);
  await assert.rejects(findDshBin({ ...options, bin: path.join(root, 'missing.mjs') }), /DSH_BIN/);
  await assert.rejects(findDshBin({ ...options, bin: 'dsh --yolo' }), /DSH_BIN/);
  await assert.rejects(findDshBin({ ...options, bin: `${gui}\n--yolo` }), /不能包含命令参数/);
});
