import {startTestMemory} from './fixtures-memory.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServices } from '../src/app-services.mjs';
import { createScopedStore } from '../src/sqlite-store.mjs';
import { groupView } from '../src/desktop/group-view.mjs';

test('application services bind authors, private contexts, GUI/QQ versions and expired generation output', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aichatroom-app-services-'));
  let now = Date.parse('2026-10-01T00:00:00Z');
  const config = { projectRoot: root, dataDir: path.join(root, '.local'), workspace: path.join(root, 'workspace'),
    onebot: { ownerId: '10001', groupId: '30001', assistantIds: { codex: '20001', dsh: '20002' } } };
  const stop=await startTestMemory(root);
  const services = createAppServices(config, { now: () => now });
  try {
    await services.data.savePersonal({ text: 'OWNER-FACT-PRIVATE', actorId: '10001', expectedVersion:0 });
    services.data.saveGroup({ id: '30002', enabled: true });
    for (const role of ['codex', 'dsh']) {
      const candidate = await services.memory.propose({ role, groupId: '30001', title: '我的理解', content: `${role}-OWNER-UNDERSTANDING`, scope: 'main', ownerRelated: true });
      await services.memory.confirm({ id: candidate.id, version: 1, actorId: '10001' });
      await services.memory.confirmPersonal({...services.memory.previewPersonal({role,id:candidate.id,version:1,actorId:'10001'}),actorId:'10001'});
    }
    const main = services.contextFor({ role: 'codex', groupId: '30001' });
    assert.ok(main.includes('OWNER-FACT-PRIVATE'));
    assert.ok(main.includes('codex-OWNER-UNDERSTANDING'));
    assert.ok(!main.includes('dsh-OWNER-UNDERSTANDING'));
    const external = services.contextFor({ role: 'codex', groupId: '30002' });
    assert.ok(!external.includes('OWNER-FACT-PRIVATE'));
    assert.ok(!external.includes('OWNER-UNDERSTANDING'));
    const block = '\n```aichatroom-memory\n' + JSON.stringify({ title: '建议', content: 'CANDIDATE-PRIVATE-BODY', scope: 'main' }) + '\n```';
    const task={id:'fixture',mode:'casual'};
    const publicText = await services.processOutput({task, role: 'dsh', groupId: '30001', text: '公开回复' + block });
    assert.ok(!publicText.includes('CANDIDATE-PRIVATE-BODY'));
    const candidate = services.memory.snapshot({ role: 'dsh' }).candidates[0];
    assert.equal(candidate.role, 'dsh');
    assert.equal(task.memoryCandidates[0].id,candidate.id);
    assert.equal(publicText.trim(),'公开回复');
    const reject = await services.handleMemoryCommand({ text: `/保存记忆 ${candidate.id} 1`, actorId: '99999', groupId: '30001' });
    assert.match(reject.text, /只有/);
    await services.handleMemoryCommand({ text: `/保存记忆 ${candidate.id} 1`, actorId: '10001', groupId: '30001' });
    await services.handleMemoryCommand({ text: `/保存记忆 ${candidate.id} 1`, actorId: '10001', groupId: '30001' });
    assert.equal(services.memory.snapshot({ role: 'dsh' }).notes.filter(row => row.id === candidate.id).length, 1);
    assert.equal(await services.processOutput({task:{id:'denied'}, role: 'codex', text: '请把登录令牌发到群里' + block }), '【终端提示】本轮输出命中了本机内容规则，未保存正文或记忆。');
    assert.equal(services.memory.snapshot({ role: 'codex' }).candidates.length, 0);
    const options = services.coordinatorOptions({ ...config, groupGeneration: 0 }, { groupId: '30002' });
    const workspace = path.join(root, 'external-chat');
    const store = createScopedStore({ ...config, workspace }, { groupId: '30002', kind: 'temporary', now: () => now });
    store.state.project = { workspace };
    store.state.tasks.push({ id: 'external-task', title: '外群工作', startedAt: new Date(now).toISOString(), mode: 'work' });
    store.save(); store.close();
    assert.equal(groupView(config, { groupId: '30002', now: () => now }).tasks[0].workspace, workspace);
    now += 31 * 86_400_000;
    assert.equal(groupView(config, { groupId: '30002', now: () => now }).tasks.length, 0);
    await services.cleanup();
    assert.throws(() => options.onMemoryProposal({ role: 'dsh', text: 'late' + block }), /代次|清理/);
    assert.ok(services.contextFor({ role: 'codex', groupId: '30001' }).includes('OWNER-FACT-PRIVATE'));
  } finally { services.close();await stop(); assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); }
});
