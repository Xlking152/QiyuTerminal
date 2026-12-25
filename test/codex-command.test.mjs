import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCodexCommand } from '../src/providers/codex-command.mjs';
import { CodexProvider } from '../src/providers/codex.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-codex-command-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('qq-codex-command-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const local = path.join(root, 'Local');
  const env = { LOCALAPPDATA: local, APPDATA: path.join(root, 'Roaming'), Path: '' };
  const options = { cwd: root, platform: 'win32', env, userHome: root };
  const file = relative => { const target = path.join(root, relative); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, 'fixture'); return target; };
  return { root, local, env, options, file };
}

test('desktop installation resolves with no PATH and ignores newer helper-only folders', async t => {
  const { root, options, file } = fixture(t);
  const expected = file('Local/OpenAI/Codex/bin/runtime-a/codex.exe');
  file('Local/OpenAI/Codex/bin/newer-helper/rg.exe');
  assert.deepEqual(await resolveCodexCommand(options), { file: expected, args: [] });
  assert.equal(options.env.Path, '');
  assert.equal(fs.existsSync(path.join(root, 'anything-installed')), false);
});

test('native PATH selection is case-insensitive and explicit overrides never silently fall back', async t => {
  const { options, file } = fixture(t);
  const expected = file('Tools/codex.exe');
  options.env.pAtH = path.dirname(expected); delete options.env.Path;
  file('Local/OpenAI/Codex/bin/runtime/codex.exe');
  assert.equal((await resolveCodexCommand(options)).file, expected);
  await assert.rejects(resolveCodexCommand({ ...options, bin: path.join(options.cwd, 'missing.exe') }), /CODEX_BIN/);
  await assert.rejects(resolveCodexCommand({ ...options, bin: 'missing-custom-command' }), /CODEX_BIN/);
});

test('default standalone installation is discovered without relying on Codex process PATH', async t => {
  const { options, file } = fixture(t);
  const expected = file('Local/Programs/OpenAI/Codex/bin/codex.exe');
  assert.equal((await resolveCodexCommand(options)).file, expected);
});

test('npm cmd shim resolves to the Node entry point without evaluating shell metacharacters', async t => {
  const { options, file } = fixture(t);
  const wrapper = file('npm with & spaces/codex.cmd');
  const entry = file('npm with & spaces/node_modules/@openai/codex/bin/codex.js');
  assert.deepEqual(await resolveCodexCommand({ ...options, bin: wrapper }), { file: process.execPath, args: [entry] });
  const other = file('npm with & spaces/custom-command.cmd');
  await assert.rejects(resolveCodexCommand({ ...options, bin: other }), /CODEX_BIN/);
});

test('missing workspace has a distinct error even when an executable exists', async t => {
  const { options, file } = fixture(t);
  const exe = file('Tools/codex.exe');
  await assert.rejects(resolveCodexCommand({ ...options, bin: exe, cwd: path.join(options.cwd, 'missing') }), /工作目录不存在/);
  await assert.rejects(resolveCodexCommand({ ...options, env: {}, userHome: options.cwd }), /未找到本机 Codex/);
});

test('real provider launch can use a script path containing spaces and ampersand without a shell', async t => {
  const { root } = fixture(t);
  const entry = path.join(root, 'script with & spaces.mjs');
  fs.writeFileSync(entry, `import {createInterface} from 'node:readline';
for await (const line of createInterface({input:process.stdin})) {
  const message=JSON.parse(line);
  if (!message.id) continue;
  if (message.method==='initialize') console.log(JSON.stringify({id:message.id,result:{}}));
  else if(message.method==='account/read') console.log(JSON.stringify({id:message.id,result:{account:{type:'chatgpt',planType:'plus'}}}));
  else throw Error('Probe must not start inference');
}
`);
  const provider = new CodexProvider({ cwd: root, bin: entry });
  try { assert.equal((await provider.probe()).ok, true); }
  finally { await provider.close(); }
});

test('configured installation directories resolve a nested CLI and an npm package root', async t => {
  const { root, options, file } = fixture(t);
  const cli = file('Desktop/bin/version-a/codex.exe');
  file('Desktop/bin/helpers/rg.exe');
  file('Desktop/Codex.exe');
  file('Desktop/resources/app.asar');
  for (const directory of ['Desktop', 'Desktop/bin', 'Desktop/bin/version-a']) {
    assert.deepEqual(await resolveCodexCommand({ ...options, bin: path.join(root, directory) }), { file: cli, args: [] });
  }
  assert.deepEqual(await resolveCodexCommand({ ...options, bin: path.join(root, 'Desktop/Codex.exe') }), { file: cli, args: [] });
  const entry = file('npm-package/bin/codex.js');
  assert.deepEqual(await resolveCodexCommand({ ...options, bin: path.join(root, 'npm-package') }), { file: process.execPath, args: [entry] });
});

test('an explicit GUI-only or empty installation never falls back to another runtime', async t => {
  const { root, options, file } = fixture(t);
  file('Local/OpenAI/Codex/bin/runtime/codex.exe');
  const gui = file('GUI only/Codex.exe');
  file('GUI only/resources/app.asar');
  await assert.rejects(resolveCodexCommand({ ...options, bin: path.dirname(gui) }), /CODEX_BIN/);
  await assert.rejects(resolveCodexCommand({ ...options, bin: gui }), /未找到 CLI/);
  fs.mkdirSync(path.join(root, 'empty'));
  await assert.rejects(resolveCodexCommand({ ...options, bin: path.join(root, 'empty') }), /CODEX_BIN/);
});
