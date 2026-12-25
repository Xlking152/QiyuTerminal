import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../src/extension-host.mjs';
import { AgentAdapters, AgentRegistry } from '../src/agent-registry.mjs';
import { localWork } from '../src/local-work.mjs';
import { createSoulSync, buildCompactSoul } from '../src/desktop/soul-sync.mjs';
import { createHandoffWatcher } from '../src/desktop/handoff-watcher.mjs';
import { pluginCenter } from '../src/desktop/plugin-center.mjs';

function makeTempDir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('SOUL.md compact export enforces length limit, atomic write, and path isolation', async t => {
  const root = makeTempDir('qiyu-soul-');
  const host = new Host();
  const adapters = new AgentAdapters().register({
    id: 'mock.soul',
    label: 'MockSoul',
    host: 1,
    protocol: 'managed',
    capabilities: ['probe', 'text'],
    create: () => ({ probe: () => ({ ok: true, capabilities: ['text'] }) }),
  });
  const agents = new AgentRegistry({ host, adapters, root });
  t.after(() => { host.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const created = await agents.manage({ operation: 'create', name: '示例乙', adapterId: 'mock.soul' });
  await agents.manage({ operation: 'edit', id: created.id, revision: created.revision, name: '示例乙', bio: '测试档案，用于验证文本导出。' });
  const latest = agents.profile(created.id);
  await agents.manage({ operation: 'memory', id: latest.id, category: '自我理解', content: '核对列名后再汇总。', confirm: true });
  await agents.manage({ operation: 'memory', id: latest.id, category: '重要经历', content: '已完成样例任务。', confirm: true });
  await agents.manage({ operation: 'memory', id: latest.id, category: '工程经验', content: '表格第一行是标题。', confirm: true });

  const soul = createSoulSync(host, agents, root);
  const exported = await soul({ operation: 'export', id: latest.id });
  const expectedPath = path.join(root, '记忆资料', 'SOUL', `${latest.id}.md`);
  assert.equal(exported.filePath, expectedPath);
  assert.ok(fs.existsSync(expectedPath));
  const disk = fs.readFileSync(expectedPath, 'utf8');
  assert.equal(disk, exported.markdown);
  assert.ok(disk.length <= 2400);
  assert.match(disk, /# 示例乙 · SOUL\.md/);
  assert.match(disk, /唯一主真源/);
  assert.match(disk, /自我理解/);
  assert.match(disk, /重要经历/);
  assert.match(disk, /核心补充记忆/);

  // Long notes must stay compact within budget
  const huge = buildCompactSoul({
    profile: { id: 'p1', name: 'Test', revision: 3, bio: 'B'.repeat(2000) },
    notes: Array.from({ length: 10 }, (_, i) => ({ title: '重要经历', content: 'E'.repeat(1000) + i, updated_at: i })),
  });
  assert.ok(huge.length <= 2400);

  // Path traversal rejected
  await assert.rejects(() => soul({ operation: 'export', id: '../evil' }), /编号无效/);
  await assert.rejects(() => soul({ operation: 'preview', id: 'a/b' }), /编号无效/);

  // Symlink directory rejected
  const outside = makeTempDir('qiyu-soul-outside-');
  const soulRoot = path.join(root, '记忆资料', 'SOUL');
  fs.rmSync(soulRoot, { recursive: true, force: true });
  let linked = false;
  try {
    fs.symlinkSync(outside, soulRoot, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {}
  if (linked) {
    t.after(() => { try { fs.unlinkSync(soulRoot); } catch {} fs.rmSync(outside, { recursive: true, force: true }); });
    await assert.rejects(() => soul({ operation: 'export', id: latest.id }), /符号链接|目录联接/);
  } else {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('handoff watcher parses drops, never auto-executes, writes done receipt, and prevents replay', async t => {
  const root = makeTempDir('qiyu-ho-root-');
  const handoffDir = path.join(root, 'handoff');
  const workDir = makeTempDir('qiyu-ho-work-');
  const host = new Host();
  const calls = [];
  const adapters = new AgentAdapters().register({
    id: 'mock.ho',
    label: 'MockHO',
    host: 1,
    protocol: 'managed',
    capabilities: ['probe', 'read', 'execute'],
    create: () => ({ probe: () => ({ ok: true, capabilities: ['read', 'execute'] }) }),
    invoke: async (_c, { capability }) => {
      calls.push(capability);
      if (capability === 'execute') return { text: '已实施完成' };
      return { text: calls.length === 1 ? '只读计划：检查并更新模块' : '复核通过：文件已就位' };
    },
  });
  const agents = new AgentRegistry({ host, adapters, root, config: () => ({ workspace: workDir }) });
  const p = await agents.manage({ operation: 'create', name: 'Worker', adapterId: 'mock.ho' });
  const e = await agents.manage({ operation: 'enable', id: p.id, revision: p.revision });
  await agents.manage({ operation: 'probe', id: e.id, revision: e.revision });

  const hoEvents = [];
  let watcher;
  const work = localWork(host, agents, { notify: ev => { void watcher?.onWorkEvent?.(ev); } });
  watcher = createHandoffWatcher(host, agents, work, root, {
    handoffDir,
    pollMs: 0,
    notify: ev => hoEvents.push(ev),
  });
  t.after(() => { watcher.stop(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(workDir, { recursive: true, force: true }); });

  // Drop valid, oversized (>64KB), and traversal-id files
  fs.writeFileSync(path.join(handoffDir, 'pending', 'job-1.json'), JSON.stringify({
    id: 'job-1',
    title: '外部投递测试',
    goal: '完善测试模块',
    dir: workDir,
    mode: 'single',
    source: 'external-cli',
  }));
  fs.writeFileSync(path.join(handoffDir, 'pending', 'job-ignore.json'), JSON.stringify({
    id: 'job-ignore',
    goal: '待忽略任务',
  }));
  fs.writeFileSync(path.join(handoffDir, 'pending', 'huge.json'), JSON.stringify({ id: 'huge', goal: 'x'.repeat(70 * 1024) }));
  fs.writeFileSync(path.join(handoffDir, 'pending', 'bad.json'), JSON.stringify({ id: '../evil', goal: 'escape' }));

  const listed = await watcher.manage({ operation: 'list' });
  assert.deepEqual(listed.map(x => x.id).sort(), ['job-1', 'job-ignore']);
  assert.ok(watcher.rejectedFiles.has('huge.json'));
  assert.ok(watcher.rejectedFiles.has('bad.json'));
  assert.deepEqual(calls, [], 'scan must NEVER call model or execute');

  // Ignore archives cleanly
  await watcher.manage({ operation: 'ignore', id: 'job-ignore' });
  const ignoredReceipt = JSON.parse(fs.readFileSync(path.join(handoffDir, 'done', 'job-ignore.json'), 'utf8'));
  assert.equal(ignoredReceipt.status, 'ignored');
  assert.equal(fs.existsSync(path.join(handoffDir, 'pending', 'job-ignore.json')), false);

  // Load & read-only draft (MUST NOT execute!)
  const drafted = await watcher.manage({ operation: 'draft', id: 'job-1' });
  assert.equal(drafted.task.status, 'pending');
  assert.deepEqual(calls, ['read']);

  // Human approves execute -> triggers receipt in done/
  const reviewed = await work({ operation: 'execute', id: drafted.task.id, hash: drafted.task.hash, confirm: true });
  assert.equal(reviewed.status, 'reviewed');
  await new Promise(r => setTimeout(r, 30));

  const receiptPath = path.join(handoffDir, 'done', 'job-1.json');
  assert.ok(fs.existsSync(receiptPath));
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.id, 'job-1');
  assert.equal(receipt.taskId, drafted.task.id);
  assert.equal(receipt.status, 'reviewed');
  assert.equal(receipt.summary, '已实施完成');
  assert.equal(receipt.review, '复核通过：文件已就位');
  assert.equal(fs.existsSync(path.join(handoffDir, 'pending', 'job-1.json')), false);

  // Complete updates receipt to completed
  await work({ operation: 'complete', id: drafted.task.id, batch: drafted.task.batch });
  await new Promise(r => setTimeout(r, 30));
  const doneReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(doneReceipt.status, 'completed');

  // Re-dropping same id after restart must NOT re-trigger
  fs.writeFileSync(path.join(handoffDir, 'pending', 'job-1.json'), JSON.stringify({ id: 'job-1', goal: '重复投递' }));
  const watcher2 = createHandoffWatcher(host, agents, work, root, { handoffDir, pollMs: 0 });
  const listedAfter = await watcher2.manage({ operation: 'list' });
  watcher2.stop();
  assert.equal(listedAfter.length, 0);
  assert.equal(fs.existsSync(path.join(handoffDir, 'pending', 'job-1.json')), false);
});

test('QQ owner remote /task and /hive with 6-digit one-time code strictly enforces whitelist, expiry, hash lock, and single-use', async t => {
  const root = makeTempDir('qiyu-qq-task-');
  const workDir = makeTempDir('qiyu-qq-work-');
  const host = new Host();
  const calls = [];
  let execCount = 0;

  const adapters = new AgentAdapters().register({
    id: 'builtin.dsh',
    label: 'MockQQ',
    host: 1,
    protocol: 'managed',
    capabilities: ['probe', 'text', 'read', 'execute'],
    create: () => ({
      probe: () => ({ ok: true, capabilities: ['text', 'read', 'execute'] }),
      probeExternalChat: () => ({ ok: true, toolsDisabled: true }),
    }),
    invoke: async (_c, { operation, capability, payload }) => {
      calls.push({ operation, capability, text: String(payload?.text || '').slice(0, 40) });
      if (operation === 'work' && capability === 'read' && String(payload?.text).includes('总控规划者')) {
        return { text: JSON.stringify({ plan: '蜂巢计划', subtasks: [{ id: 's1', title: '子任务1', scope: ['src'], prompt: 'do s1' }] }) };
      }
      if (operation === 'work' && capability === 'execute') {
        execCount++;
        return { text: '执行完毕：改动已应用' };
      }
      if (operation === 'work' && capability === 'read') {
        return { text: String(payload?.text).includes('核对结果') || String(payload?.text).includes('独立只读复核者') ? '复核通过：无越界' : '计划：按范围修改文件' };
      }
      return { text: '普通闲聊回复' };
    },
  });

  const agents = new AgentRegistry({ host, adapters, root, config: () => ({ workspace: workDir }) });
  const created = await agents.manage({ operation: 'create', name: '示例乙', adapterId: 'builtin.dsh' });
  const enabled = await agents.manage({ operation: 'enable', id: created.id, revision: created.revision });
  await agents.manage({ operation: 'probe', id: enabled.id, revision: enabled.revision });

  const work = localWork(host, agents);
  const sent = [];
  let onMessageHandler = null;
  let fakeNow = Date.now();

  class FakeBot {
    constructor(opts) {
      this.opts = opts;
      this.status = { state: 'online' };
      onMessageHandler = opts.onMessage;
    }
    async start() {
      this.opts.onStatus?.({ state: 'online' });
      return true;
    }
    stop() { this.status = { state: 'offline' }; }
    setOwnerQq(v) { this.opts.ownerQq = v; }
    async _rpc(method) {
      if (method === 'get_group_list') {
        return [
          { group_id: '555001', group_name: '私密工作群', member_count: 2 },
          { group_id: '555002', group_name: '公开水群', member_count: 50 },
        ];
      }
      return [];
    }
    async groupMembership() { return { joined: true }; }
    async send(msg) { sent.push(msg); return true; }
  }

  const pc = pluginCenter(host, agents, FakeBot, () => {}, { work, now: () => fakeNow });
  t.after(async () => { await pc.stop(); host.db.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(workDir, { recursive: true, force: true }); });

  await pc.manage({ operation: 'toggle' });
  await pc.manage({ operation: 'owner', value: '10001', confirm: true });
  await pc.manage({ operation: 'account', id: enabled.id, qq: '20001', port: 3011, token: 'tok', confirm: true });
  await pc.manage({ operation: 'connect', id: enabled.id });
  await new Promise(r => setTimeout(r, 20));
  await pc.manage({ operation: 'addGroup', id: '555001', name: '私密工作群' });
  await pc.manage({ operation: 'addGroup', id: '555002', name: '公开水群' });
  await pc.manage({ operation: 'listItem', key: 'groupsAllow', id: '555001', value: true });
  await pc.manage({ operation: 'listItem', key: 'groupsAllow', id: '555002', value: true });
  await pc.manage({ operation: 'policy', id: '555001', key: 'privacy', value: 'private' });
  await pc.manage({ operation: 'policy', id: '555001', key: 'speakers', agent: enabled.id, value: true });
  await pc.manage({ operation: 'policy', id: '555002', key: 'privacy', value: 'public' });
  await pc.manage({ operation: 'policy', id: '555002', key: 'speakers', agent: enabled.id, value: true });

  let msgId = 1;
  const waitTurn = () => new Promise(r => setTimeout(r, 40));
  const sendPrivate = async (userId, text) => {
    onMessageHandler({ channel: 'private', id: String(msgId++), userId, timestamp: Date.now(), text, mentions: [] });
    await waitTurn();
  };
  const sendGroup = async (groupId, userId, text) => {
    onMessageHandler({ channel: 'group', groupId, id: String(msgId++), userId, timestamp: Date.now(), text, mentions: [] });
    await waitTurn();
  };
  const extractCode = () => {
    for (let i = sent.length - 1; i >= 0; i--) {
      const m = /确认短码：(\d{6})/.exec(sent[i].text || '');
      if (m) return m[1];
    }
    return '';
  };

  // 1) Non-owner in private work group -> ignored completely
  await sendGroup('555001', '99999', '/task 非法派活');
  assert.equal((await work({ operation: 'list' })).length, 0);

  // 2) Owner in PUBLIC group -> ignored by task dispatcher
  await sendGroup('555002', '10001', '/task 公开群不要派活');
  assert.equal((await work({ operation: 'list' })).length, 0);

  // 3) Owner private /task -> drafts read-only & issues 6-digit code
  await sendPrivate('10001', `/task 修一个小Bug --dir "${workDir}"`);
  const code1 = extractCode();
  assert.match(code1, /^\d{6}$/);
  assert.equal(execCount, 0);

  // Wrong code -> rejected
  await sendPrivate('10001', '/ok 000000');
  assert.match(sent.at(-1).text, /无效|过期/);
  assert.equal(execCount, 0);

  // Expired code -> rejected
  fakeNow += 11 * 60 * 1000;
  await sendPrivate('10001', `/ok ${code1}`);
  assert.match(sent.at(-1).text, /无效|过期/);
  assert.equal(execCount, 0);

  // 4) Owner private group /hive -> tamper hash via updateSubtasks -> /ok hard-rejected!
  fakeNow = Date.now();
  await sendGroup('555001', '10001', '/hive 蜂巢测试任务');
  const code2 = extractCode();
  assert.match(code2, /^\d{6}$/);
  const [hiveTask] = await work({ operation: 'list' });
  await work({
    operation: 'updateSubtasks',
    id: hiveTask.id,
    batch: hiveTask.batch,
    hash: hiveTask.hash,
    subtasks: [{ id: 's1', skipped: true }],
  });
  await sendGroup('555001', '10001', `/ok ${code2}`);
  assert.match(sent.at(-1).text, /哈希已变化|作废/);
  assert.equal(execCount, 0);

  // 5) Owner private /task -> approve with Chinese alias `确认 <code>` -> executes once & returns review; replay blocked!
  await sendPrivate('10001', '/task 真正执行一次');
  const code3 = extractCode();
  await sendPrivate('10001', `确认 ${code3}`);
  assert.equal(execCount, 1);
  assert.ok(sent.some(m => m.text.includes('任务已执行并完成只读复核') && m.text.includes('复核通过')));

  await sendPrivate('10001', `/ok ${code3}`);
  assert.equal(execCount, 1, 'one-time short code must never replay');
  assert.match(sent.at(-1).text, /无效|已使用|过期/);

  // 6) /cancel voids code & /task status reports latest 3 tasks
  await sendPrivate('10001', '/task 马上取消');
  const code4 = extractCode();
  await sendPrivate('10001', `/cancel ${code4}`);
  assert.match(sent.at(-1).text, /取消/);
  await sendPrivate('10001', `/ok ${code4}`);
  assert.equal(execCount, 1);

  await sendPrivate('10001', '/task status');
  assert.match(sent.at(-1).text, /最近任务状态/);
});
