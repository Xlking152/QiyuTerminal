import test from 'node:test';
import assert from 'node:assert/strict';
import { emitPublicEvent, modelMetadata } from '../src/providers/telemetry.mjs';

test('provider observer data is bounded, copied, redacted and restricted to display fields', () => {
  const events = [];
  const source = {
    type: 'file', id: 'file-1', text: 'x'.repeat(30_000), command: 'npm test --password VERY_PRIVATE_PASSWORD',
    frame: { reasoning: 'PRIVATE_REASONING' }, arguments: { token: 'PRIVATE_TOOL_ARGUMENT' },
    model: 'runtime-model', modelSource: 'runtime', configuredModel: 'choice',
    changes: Array.from({ length: 30 }, (_, index) => ({ path: `src/file-${index}.mjs`, kind: { type: 'update', move_path: 'PRIVATE_EXTRA' }, diff: '+'.repeat(10_000), raw: 'PRIVATE_EXTRA' })),
    usage: { inputTokens: 4, outputTokens: -1, totalTokens: NaN, bearer: 'PRIVATE_USAGE_EXTRA' },
  };
  emitPublicEvent(event => events.push(event), source);
  assert.equal(events.length, 1);
  const event = events[0];
  assert.ok(event.text.length < 12_100);
  assert.ok(event.changes.length <= 12);
  assert.ok(event.changes.every(change => change.diff.length < 6100));
  assert.deepEqual(event.usage, { inputTokens: 4 });
  assert.doesNotMatch(JSON.stringify(event), /PRIVATE_|VERY_PRIVATE_PASSWORD|arguments|reasoning|frame|bearer/);
  source.changes[0].path = 'mutated';
  source.usage.inputTokens = 999;
  assert.equal(event.changes[0].path, 'src/file-0.mjs');
  assert.equal(event.usage.inputTokens, 4);
  emitPublicEvent(value => events.push(value), { type: 'reasoning', text: 'PRIVATE_REASONING' });
  assert.equal(events.length, 1);
});

test('credential paths, environment assignments, auth headers and token URLs are hidden from observers', () => {
  let event;
  emitPublicEvent(value => { event = value; }, {
    type: 'command', command: 'Get-Content C:\\Users\\test\\.codex\\auth.json',
    path: '.env.local', changes: [{ path: '.credentials.yaml', diff: 'PRIVATE_CREDENTIAL_FILE' }],
    text: 'OPENAI_API_KEY=PRIVATE_KEY Authorization: Bearer PRIVATE_BEARER https://127.0.0.1/?token=PRIVATE_URL_TOKEN',
  });
  assert.equal(event.path, undefined);
  assert.deepEqual(event.changes, []);
  assert.doesNotMatch(JSON.stringify(event), /PRIVATE_|auth\.json|credentials\.yaml|\.env/);
});

test('runtime and configured model metadata remain distinct and absent model information stays absent', () => {
  assert.deepEqual(modelMetadata('choice', 'actual'), { configuredModel: 'choice', model: 'actual', modelSource: 'runtime' });
  assert.deepEqual(modelMetadata('choice'), { configuredModel: 'choice', model: 'choice', modelSource: 'configured' });
  assert.deepEqual(modelMetadata(undefined, 'actual'), { model: 'actual', modelSource: 'runtime' });
  assert.deepEqual(modelMetadata(), {});
});
