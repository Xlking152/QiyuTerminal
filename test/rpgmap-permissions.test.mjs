import {createRpgFixture} from '../test/fixtures/rpg-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRpgHostApi } from '../src/desktop/rpg-host-api.mjs';
import { Host } from '../src/extension-host.mjs';
import { AgentRegistry, AgentAdapters } from '../src/agent-registry.mjs';
import { createLounge } from '../src/lounge.mjs';
import { parseRpgmapToolCall, runRpgmapToolLoop } from '../src/desktop/rpg-lounge-context.mjs';

const block = (args = {}) => '```rpgmap-tool\n' + JSON.stringify({ name:'scene.read', arguments:args }) + '\n```';

async function fixture(t, endpoint = 'http://127.0.0.1:30000/mcp') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-access-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const secret = randomUUID();
  const state = createRpgFixture();
  const roomId = 'room-a', campaignId = state.campaigns[0].id;
  Object.assign(state.session, { boundRoomId:roomId, campaignId, mcpEndpoint:endpoint, mcpSecret:secret });
  const requests = [];
  let beforeReply = async () => {};
  const fetchImpl = async (url, options) => {
    const { method, id, params } = JSON.parse(options.body || '{}');
    requests.push({ method, params, url, authorized:options.headers.Authorization === 'Bearer ' + secret, redirect:options.redirect });
    if (options.method === 'GET') return Response.json({ worldId:'world' });
    await beforeReply(method);
    const result = method === 'initialize' ? { instructions:'use this table' } :
      method === 'tools/list' ? { tools:[{name:'scene.read'}, {name:'scene.write'}] } :
      { content:[{type:'text',text:'{"public":"harbor"}'}] };
    return Response.json({ jsonrpc:'2.0', id, result });
  };
  const api = createRpgHostApi({ dir, fetchImpl });
  const send = (operation, opts = {}) => api.handleRpgmap({operation, ...opts});
  const save = () => api.handleRpg({operation:'saveState', state});
  await save();
  const connect = () => send('ping', {endpoint, secret});
  await connect();
  const cached = await send('getCachedCapabilities');
  const enable = () => send('setLoungeTools', { connectionId:cached.connectionId, names:['scene.read'], roomId, campaignId });
  const ctx = () => api.getLoungeContext(roomId);
  const call = (name = 'scene.read', grantId = ctx().mcpGrantId) => api.callRpgmapTool(name, {}, { roomId, grantId });
  return { api, dir, state, cached, enable, call, ctx, connect, requests, send, save, secret, onReply:fn => { beforeReply = fn; } };
}

test('lounge delivers a single final answer through the real registry after two tool results', async t => {
  const f = await fixture(t);
  const host = new Host(), adapters = new AgentAdapters(), turns = [];
  t.after(() => host.db.close());
  adapters.register({
    id:'fixture.campaign', label:'offline', host:1, protocol:'managed', capabilities:['probe','text'],
    create:() => ({probe:() => ({ok:true, capabilities:['text']})}),
    invoke:(_, request) => {
      turns.push(request.payload.text);
      return { text:turns.length < 3 ? block({ step:turns.length }) : '已抵达港口。' };
    },
  });
  const agents = new AgentRegistry({host, adapters});
  const call = createLounge(host, agents, f.dir, {
    getRpgContext:f.api.getLoungeContext, callRpgmapTool:f.api.callRpgmapTool,
  });
  const profile = await agents.manage({operation:'create', adapterId:'fixture.campaign'});
  const a = await agents.manage({operation:'enable', id:profile.id, revision:profile.revision});
  await agents.manage({operation:'probe', id:a.id, revision:a.revision});
  const id = await call({operation:'create', title:'campaign', members:[a.id]});
  f.state.session.boundRoomId = id;
  await f.save();
  const approved = await f.send('setLoungeTools', {connectionId:f.cached.connectionId, names:['scene.read'],
    roomId:id, campaignId:f.state.session.campaignId});
  assert.equal(approved.ok, true);
  const events = [];
  const status = await call({operation:'send', id, text:'查看场景'}, e => events.push(e));
  assert.equal(status[0].status, 'sent', status[0].reason);
  assert.equal(turns.length, 3);
  assert.match(turns[1], /harbor/);
  assert.match(turns[2], /harbor/);
  assert.equal(f.requests.filter(r => r.method === 'tools/call').length, 2);
  assert.equal(events.filter(e => e.kind === 'rpgmapTool').length, 2);
  assert.deepEqual((await call({operation:'history', id})).map(m => m.body), ['查看场景', '已抵达港口。']);
});

test('only selected names reach the bound endpoint and a reconnect invalidates the old grant', async t => {
  const f = await fixture(t);
  assert.equal(f.ctx().hasMcpTools, false);
  assert.equal(JSON.stringify(f.cached).includes(f.secret), false);
  assert.equal((await f.enable()).ok, true);
  const ctx = f.ctx();
  assert.match(ctx.systemContext, /scene\.read/);
  assert.doesNotMatch(ctx.systemContext, /scene\.write/);
  assert.equal((await f.call('scene.write')).denied, true);
  assert.equal((await f.call()).ok, true);
  assert.equal(f.requests.filter(r => r.method === 'tools/call').length, 1);
  assert.ok(f.requests.every(r => r.authorized && r.redirect === 'error'));
  await f.connect();
  assert.equal(f.ctx().hasMcpTools, false);
  assert.equal((await f.call('scene.read', ctx.mcpGrantId)).denied, true);
  assert.equal((await f.enable()).ok, false);
});

test('changing campaign or credential revokes the selection even when changed back', async t => {
  const f = await fixture(t);
  for (const key of ['campaignId','mcpSecret','mcpEndpoint','boundRoomId']) {
    assert.equal((await f.enable()).ok, true);
    const previous = f.state.session[key];
    f.state.session[key] = 'other';
    await f.save();
    f.state.session[key] = previous;
    await f.save();
    assert.equal(f.ctx().hasMcpTools, false);
  }
});

test('a manual remote connection cannot authorize dynamic lounge tools', async t => {
  const f = await fixture(t, 'https://example.invalid/mcp');
  assert.equal((await f.enable()).ok, false);
  assert.equal((await f.call()).denied, true);
});

test('disconnect during a call or handshake discards late results and stale cache entries', async t => {
  const f = await fixture(t);
  await f.enable();
  f.onReply(async method => { if (method === 'tools/call' || method === 'tools/list') await f.send('disconnect'); });
  assert.equal((await f.call()).denied, true);
  await f.connect();
  assert.equal((await f.send('getCachedCapabilities')).connected, false);
});

test('quoted examples, malformed arguments and mixed prose do not request tools', () => {
  for (const text of ['example ' + block(), block([]), block(null), block() + block(), block() + ' text']) {
    assert.equal(parseRpgmapToolCall(text), null);
  }
});

test('blind results and private fields stay out of follow-up prompts', async () => {
  for (const [args,payload] of [
    [{blind:true}, {roll:'private-roll'}],
    [{visibility:'gm'}, {result:'private-roll'}],
    [{}, {visible:true, gmNotes:'private-roll', entries:[{hidden:true, value:'private-roll'}]}],
  ]) {
    let followUp;
    await runRpgmapToolLoop({
      invoke:async (text, step) => {
        if (!step) return { text:block(args) };
        followUp = text;
        return { text:'done' };
      },
      callTool:async () => ({ ok:true, payload, raw:'private-roll' }),
    });
    assert.doesNotMatch(followUp, /private-roll/);
  }
});

test('the five-call ceiling, direct denial and abort all stop tool execution', async () => {
  let count = 0;
  const invoke = async () => ({ text:block() });
  const result = await runRpgmapToolLoop({ invoke, maxCalls:100, callTool:async () => ({ok:true, payload:++count}) });
  assert.equal(count, 5);
  assert.equal(parseRpgmapToolCall(result.text), null);
  const denied = await runRpgmapToolLoop({ invoke, callTool:async () => ({ok:false, denied:true}) });
  assert.equal(denied.toolCalls.length, 1);
  await assert.rejects(runRpgmapToolLoop({ invoke:async () => assert.fail(), signal:AbortSignal.abort() }), { name:'AbortError' });
});
