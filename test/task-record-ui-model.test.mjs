import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { taskRecordDeletionAllowed, compactableTaskRecords, taskPresentation, viewData } from '../src/desktop/ui/ui-model.mjs';

test('task record deletion requires a known final status and no active operation or approval', () => {
  for (const status of ['completed', 'failed', 'interrupted', 'cancelled', 'stopped', 'expired']) assert.equal(taskRecordDeletionAllowed({ id: 'task', status }), true);
  for (const status of ['running', 'pending', 'inProgress', 'awaiting-user', 'waiting', 'unknown', undefined]) assert.equal(taskRecordDeletionAllowed({ id: 'task', status }), false);
  assert.equal(taskRecordDeletionAllowed({ status: 'failed' }), false);
  assert.equal(taskRecordDeletionAllowed({ id: 'task', status: 'failed' }, { activeTaskId: 'task' }), false);
  assert.equal(taskRecordDeletionAllowed({ id: 'task', status: 'failed' }, { approvals: [{ taskId: 'task' }] }), false);
  assert.equal(taskRecordDeletionAllowed({ id: 'task', status: 'failed' }, { activeTaskId: 'other', approvals: [{ taskId: 'other' }] }), true);
});

test('batch task cleanup selects unsuccessful work only while compact logs remain separate', () => {
  const tasks = ['completed', 'failed', 'interrupted', 'cancelled', 'stopped', 'expired', 'running', 'awaiting-user'].map(status => ({ id: status, status, mode: 'work' }));
  tasks.push({ id: 'chat', status: 'failed', mode: 'casual' });
  assert.deepEqual(compactableTaskRecords(tasks).map(task => task.id), ['failed', 'interrupted', 'cancelled', 'stopped', 'expired']);
  assert.deepEqual(compactableTaskRecords(tasks, { approvals: [{ taskId: 'failed' }] }).map(task => task.id), ['interrupted', 'cancelled', 'stopped', 'expired']);
  assert.deepEqual(taskPresentation('expired'), ['已过期', 'neutral']);
  const log = { taskId: 'old', summary: '仅保留阶段统计' };
  assert.deepEqual(viewData({ projectView: { taskRecordLog: [log] } }).taskRecordLog, [log]);
  assert.deepEqual(viewData().taskRecordLog, []);
});

test('terminal exposes no unscoped task deletion and binds execution to the confirmed plan', async () => {
  const html = await readFile(new URL('../src/desktop/ui/terminal.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../src/desktop/ui/terminal.mjs', import.meta.url), 'utf8');
  const service=await readFile(new URL('../src/local-work.mjs',import.meta.url),'utf8');
  const main=await readFile(new URL('../src/desktop/main.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(html+script,/task-record-delete|deleteTask|taskIds:|window\.confirm|\.innerHTML\s*=|insertAdjacentHTML/);
  // The current terminal can remove one confirmed local task record. Keep the
  // allowlist exact: no blanket SQL, no deletion of project files or folders.
  assert.deepEqual(service.match(/\bDELETE\s+FROM\s+[^'"`\r\n]+/gi),['DELETE FROM local_tasks WHERE id=?']);
  assert.match(service,/prepare\('DELETE FROM local_tasks WHERE id=\?'\)\.run\(t\.id\)/);
  assert.doesNotMatch(service,/\b(?:unlink|rm|rmdir)(?:Sync)?\s*\(/i);
  assert.match(script,/id:t.id,hash:t.hash,batch:t.batch/);
  assert.match(service,/v.hash===signature\(t\)&&t.hash===v.hash/);
  assert.match(main,/t.dir,t.actor\[0\],t.plan,t.hash/);
  assert.match(main,/defaultId:0,cancelId:0/);
  assert.match(main,/result.response!==1/);
});
