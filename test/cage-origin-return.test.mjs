import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { DesktopCodex } from '../src/adapters/desktop-codex.mjs';
import { createToolInvoker, serve } from '../src/mcp/server.mjs';
import { postSidecar } from '../src/shared/bridge-cache.mjs';
import { startSidecar } from '../src/sidecar/server.mjs';

const token = n => `11111111-1111-4111-8111-11111111111${n}.22222222-2222-4222-8222-222222222222.${'a'.repeat(64)}`;
const workspace = 'C:\\fixture';
const target = 'win-codex';
const args = sessionId => ({ target, sessionId, expectedWorkspace: workspace, prompt: 'fixture' });

test('two Cage initiators receive only their own dispatch, independently of the fixed return target', async t => {
  let clock = Date.now();
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-origin-'));
  const outcomes = new Map();
  const deliveries = [];
  const requests = new Map();
  const calls = [];
  const reads = [];
  const snapshots = new Map();
  const worker = {
    async heartbeat() { return { sessions: [...outcomes.values()], catalog: [...outcomes.values()] }; },
    async send(input) {
      requests.set(input.sessionId, input.operationId);
      return { result: 'accepted', turnId: input.sessionId === 'one' ? 'one-turn' : null, beforeTurnId: 'before' };
    },
    async create(input) {
      const match = /^\[AGY_BRIDGE_OP:([A-Za-z0-9_-]+)\]/.exec(input.prompt);
      assert.ok(match);
      requests.set('created', match[1]);
      return { result: 'created', sessionId: 'created', workspacePath: workspace };
    },
    async read(id, options) {
      reads.push([id, options]);
      return { messages: [
        ...(id === 'created' ? [] : [{ role: 'user', turnId: id + '-turn', text: 'fixture', operationId: requests.get(id) }]),
        { role: 'assistant', turnId: id + '-turn', text: 'verified ' + id }
      ] };
    },
    async matchesDispatch({ sessionId, expectedWorkspace, turnId, operationId }) {
      return sessionId === 'created' && expectedWorkspace === workspace
        && turnId === 'created-turn' && operationId === requests.get(sessionId);
    }
  };
  const hostDeliveries = [];
  const app = await startSidecar({ mode: 'antigravity', directory, config: {}, dashboardPort: null, clock: () => clock,
    sendMessage: async (...args) => { hostDeliveries.push(args); },
    adapters: { 'win-codex': worker, '101-codex': { heartbeat: () => ({ sessions: [], catalog: [] }) },
      'cage-claude': {
        heartbeat: () => ({ sessions: [], catalog: [] }),
        async verifyOrigin(proof) {
          if (proof === token(1)) return { sessionId: 'claude-one', expectedWorkspace: '/project' };
          if (proof === token(2)) return { sessionId: 'claude-two', expectedWorkspace: '/project' };
          return null;
        },
        async send(input) { deliveries.push(input); return { result: 'accepted' }; }
      } },
    readAntigravity: () => null,
    read: async name => name === 'prefs.json' ? { sessions: {
      'win-codex:one': { autoRead: true, autoReadTarget: 'cage-claude', autoReadSessionId: 'old-fixed',
        autoReadWorkspacePath: '/project', autoReadRunId: 'old-run', autoReadCount: 3 }
    } } : null,
    write: async (file, value) => snapshots.set(path.basename(file), structuredClone(value)),
    remove: async () => {}, timers: { setTimeout() {}, clearTimeout() {} }
  });
  t.after(() => app.close());
  const origin = 'http://127.0.0.1:' + app.port;
  const dashboard = await fetch(origin + '/?dashboard=1').then(response => response.text());
  const uiToken = /const dashboardToken = "([a-f0-9]{64})"/.exec(dashboard)[1];
  const post = (route, body, options) => postSidecar(route, body, {
    ...options, read: async name => snapshots.get(name)
  });
  const invoke = n => createToolInvoker({ [target]: worker }, { cageOrigin: n === null ? null : token(n), autoWake: false, post });
  const one = invoke(1);
  const two = invoke(2);
  const refresh = () => fetch(origin + '/api/refresh', { method: 'POST', body: '{}',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': uiToken } }).then(response => response.json());
  function finish(id) {
    outcomes.set(id, { target, sessionId: id, workspacePath: workspace, state: 'idle',
      latestTurn: { id: id + '-turn', status: 'completed' } });
  }
  async function waitForCount(count) {
    for (let i = 0; i < 100 && deliveries.length < count; i++) await wait(10);
    assert.equal(deliveries.length, count);
  }

  assert.equal((await invoke(3)('bridge_send', args('invalid'))).reason, 'cage_origin_unavailable');
  assert.equal(requests.has('invalid'), false);
  assert.equal((await one('bridge_send', args('one'))).returnToOrigin, 'registered');
  assert.equal((await two('bridge_send', args('two'))).returnToOrigin, 'registered');
  finish('two');
  finish('one');
  const afterCage = await refresh();
  await waitForCount(2);
  assert.equal(afterCage.prefs.sessions['win-codex:one'].mainSession.sessionId, 'claude-one');
  assert.equal(afterCage.prefs.sessions['win-codex:two'].mainSession.sessionId, 'claude-two');
  assert.deepEqual(new Set(deliveries.map(item => item.sessionId)), new Set(['claude-one', 'claude-two']));
  assert.match(deliveries.find(item => item.sessionId === 'claude-one').prompt, /verified one/);
  assert.match(deliveries.find(item => item.sessionId === 'claude-two').prompt, /verified two/);
  assert.equal(snapshots.get('prefs.json').sessions['win-codex:one'].autoReadCount, undefined);
  assert.doesNotMatch(JSON.stringify([...snapshots.values()]), new RegExp(token(1).replaceAll('.', '\\.')));

  assert.equal((await one('bridge_send', args('unproven'))).returnToOrigin, 'registered');
  const unproven = requests.get('unproven');
  requests.set('unproven', 'manual-work');
  finish('unproven');
  await refresh();
  assert.equal(deliveries.length, 2);
  assert.equal(reads.filter(([id, options]) => id === 'unproven' && options.limit === 40).length, 1);
  await refresh();
  assert.equal(reads.filter(([id, options]) => id === 'unproven' && options.limit === 40).length, 1);
  requests.set('unproven', unproven);
  clock += 120_000;
  await refresh();
  await waitForCount(3);
  assert.equal(deliveries[2].sessionId, 'claude-one');
  assert.equal((await two('bridge_create', { target, title: 'new task', workspacePath: workspace, prompt: 'first' })).returnToOrigin, 'registered');
  finish('created');
  await refresh();
  await waitForCount(4);
  assert.equal(deliveries[3].sessionId, 'claude-two');
  const personal = await invoke(null)('bridge_send', args('personal'));
  assert.equal(personal.returnToOrigin, 'unavailable');
  assert.match(personal.returnMessage, /当前 Claude 进程没有 Cage 回推凭证/);
  assert.match(personal.returnMessage, /从 Cage 项目列表接续同一会话/);
  finish('personal');
  await refresh();
  assert.equal(deliveries.length, 4);

  assert.equal((await one('bridge_send', args('overwrite'))).returnToOrigin, 'registered');
  assert.equal((await two('bridge_send', { ...args('overwrite'), prompt: 'later Cage order' })).returnToOrigin, 'registered');
  const stillCage = await refresh();
  assert.equal(stillCage.prefs.sessions['win-codex:overwrite'].mainSession.sessionId, 'claude-two');
  assert.equal(await post('/api/nudge', { action: 'send', target, sessionId: 'overwrite', workspacePath: workspace,
    turnId: 'overwrite-turn', operationId: 'host-order', conversationId: 'gemini_chat', projectId: 'gemini_project' }), true);
  finish('overwrite');
  await refresh();
  for (let i = 0; i < 100 && !hostDeliveries.length; i++) await wait(10);
  assert.equal(hostDeliveries.length, 1);
  assert.equal(hostDeliveries[0][0], 'gemini_chat');
  assert.match(hostDeliveries[0][1], /verified overwrite/);
  assert.deepEqual(hostDeliveries[0][2], { projectId: 'gemini_project' });
  assert.equal(snapshots.get('prefs.json').sessions['win-codex:overwrite'].mainSession.target, 'antigravity');
  assert.equal(deliveries.length, 4);
});

test('Codex desktop confirms the exact turn from native delegation without exposing its output', async () => {
  const trusted = { type: 'functionCallOutput', name: 'create_thread', namespace: 'codex_app',
    output: { text: '<codex_delegation>\n  <source_thread_id>aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa</source_thread_id>'
      + '\n  <input>[AGY_BRIDGE_OP:expected-op]\nPrivate input</input>\n</codex_delegation>' } };
  let item = trusted;
  const requests = [];
  const adapter = new DesktopCodex({ target, workspaces: {}, connect: async () => ({
    close() {},
    async call(tool, request) {
      assert.equal(tool, 'read_thread');
      requests.push(request);
      return { thread: { id: 'worker', cwd: workspace }, page: { order: 'newest_first' },
        turns: [{ id: 'turn-one', items: [item, { type: 'agentMessage', phase: 'final_answer', text: 'public reply' }] }] };
    }
  }) });
  const input = { sessionId: 'worker', expectedWorkspace: workspace, turnId: 'turn-one', operationId: 'expected-op' };
  assert.equal(await adapter.matchesDispatch(input), true);
  assert.equal(await adapter.matchesDispatch({ ...input, turnId: 'another-turn' }), false);
  assert.equal(await adapter.matchesDispatch({ ...input, operationId: 'another-op' }), false);
  item = { ...trusted, namespace: 'other_tool' };
  assert.equal(await adapter.matchesDispatch(input), false);
  item = { ...trusted, name: 'send_message_to_thread' };
  assert.equal(await adapter.matchesDispatch(input), true);
  assert.ok(requests.every(request => request.includeOutputs));
  const page = await adapter.read('worker', { limit: 4 });
  assert.equal(requests.at(-1).includeOutputs, false);
  assert.deepEqual(page.messages.map(message => message.text), ['public reply']);
});

test('Windows 与 101 桌面分轮核对派单并追到轮内下一页，不认截断预览和错位回执', async () => {
  for (const host of ['win-codex', '101-codex']) {
    const cwd = host === 'win-codex' ? workspace : '/home/fixture';
    const args = { sessionId: 'worker', expectedWorkspace: cwd, operationIds: ['expected-op'], turnLimit: 12 };
    const text = '<codex_delegation><source_thread_id>aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa</source_thread_id>'
      + '<input>[AGY_BRIDGE_OP:expected-op]\nPrivate input</input></codex_delegation>';
    let calls = 0;
    let receipt = { threadId: 'worker', turnId: 'previous', items: [
      { type: 'functionCallOutput', name: 'send_message_to_thread', namespace: 'codex_app', output: { text } }
    ] };
    const adapter = new DesktopCodex({ target: host, workspaces: {}, connect: async () => ({
      close() {},
      async call(tool, request) {
        calls++;
        assert.equal(tool, 'read_thread');
        assert.equal(request.includeOutputs, true);
        if (request.itemCursor) {
          assert.equal(request.itemCursor, 'more-items');
          assert.equal(request.itemLimit, 32);
          return receipt;
        }
        assert.equal(request.turnLimit, 1);
        const turn = request.cursor ? { id: 'previous', items: [], nextItemCursor: 'more-items' }
          : { id: 'latest', items: [{ type: 'functionCallOutput', truncated: true, preview: text }] };
        return { thread: { id: 'worker', cwd }, page: { order: 'newest_first', nextCursor: 'older' }, turns: [turn] };
      }
    }) });
    assert.deepEqual({ ...await adapter.findDispatches(args) }, { 'expected-op': 'previous' });
    assert.equal(calls, 3);
    assert.deepEqual(Object.keys(await adapter.findDispatches({ ...args, beforeTurnId: 'previous' })), []);
    receipt = { ...receipt, turnId: 'other' };
    await assert.rejects(adapter.findDispatches(args), { code: 'INVALID_NATIVE_RESPONSE' });
    receipt = { ...receipt, turnId: 'previous', threadId: 'other' };
    await assert.rejects(adapter.findDispatches(args), { code: 'INVALID_NATIVE_RESPONSE' });
    receipt = { threadId: 'worker', turnId: 'previous', items: [], nextItemCursor: 'more-items' };
    assert.deepEqual(Object.keys(await adapter.findDispatches(args)), []);
  }
});

test('origin is private stdio metadata and never a model tool argument', async () => {
  const calls = [];
  const lines = [];
  const request = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  const input = Readable.from([
    'CAGE-ORIGIN ' + token(1) + '\n', request(1, 'initialize', { protocolVersion: '2025-11-25' }),
    request(undefined, 'notifications/initialized'), request(2, 'tools/list'), request(3, 'tools/call', {
      name: 'bridge_send', arguments: { ...args('worker'), cageOrigin: token(2) }
    })
  ]);
  const output = new Writable({ write(chunk, _, done) { lines.push(JSON.parse(chunk)); done(); } });
  await serve({ [target]: { async send() { calls.push('send'); } } }, { input, output, cageOriginStdin: true, autoWake: false });
  const definition = lines.find(row => row.id === 2).result.tools.find(tool => tool.name === 'bridge_send');
  assert.ok(definition.inputSchema.properties.autoReadOnFinish);
  assert.equal(definition.inputSchema.properties.cageOrigin, undefined);
  assert.equal(definition.inputSchema.properties.target.enum.includes('cage-claude'), false);
  assert.equal(lines.find(row => row.id === 3).result.isError, true);
  assert.deepEqual(calls, []);
  assert.doesNotMatch(JSON.stringify(lines), /11111111-1111-4111/);
});
