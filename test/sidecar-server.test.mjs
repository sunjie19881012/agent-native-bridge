import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { BridgeError } from '../src/shared/errors.mjs';
import { createToolInvoker } from '../src/mcp/server.mjs';
import { cageReturnOperation, sendHostMessage } from '../src/sidecar/auto-read.mjs';
import { listRunningConversations, readConversationInfo, readConversationTitle } from '../src/sidecar/conversation-title.mjs';
import { recentUnreadMs } from '../src/sidecar/heartbeat.mjs';
import { startSidecar } from '../src/sidecar/server.mjs';
import { createPanelServer } from '../plugins/codex/server.mjs';

const target = '101-codex';
const id = 'fixture-session';
const lastTurn = 'fixture-turn';
const uiToken = 'host-ui-token';
const runtimeName = 'sidecar-runtime.json';

function endpointRequest(app, method, route, value, headers = {}) {
  const address = app.server.address();
  const options = typeof address === 'string' ? { socketPath: address } : { hostname: '127.0.0.1', port: address.port };
  return new Promise((resolve, reject) => {
    const request = http.request({
      ...options, method, path: route,
      headers: { Host: '127.0.0.1:' + app.port, 'X-Sidecar-Token': uiToken,
        ...(value !== undefined && { 'Content-Type': 'application/json' }), ...headers }
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode, body: response.headers['content-type']?.includes('json') ? JSON.parse(text) : text });
      });
    });
    request.on('error', reject);
    request.end(value === undefined ? undefined : JSON.stringify(value));
  });
}

test('authenticated sidecar queue edits and native question choices reach only the intended session', async t => {
  const choices = [];
  const f = await fixture(t, {}, undefined, { adapterMethods: { [target]: {
    send: async () => ({ result: 'not_sent', reason: 'queue_waiting_for_idle' }),
    pendingQuestion: session => session === id ? { id: 'question', kind: 'approval', options: [{ id: 'decline' }] } : null,
    answerQuestion: (...args) => { choices.push(args); return true; }
  } } });
  const { app, files } = f;
  const headers = { 'X-Bridge-Token': files.get(runtimeName).nudgeToken };
  const dispatch = { target, sessionId: id, operationId: 'queue-fixture', prompt: 'example', expectedWorkspace: '/mock' };
  assert.equal((await endpointRequest(app, 'POST', '/api/dispatch-queue', dispatch, headers)).body.result, 'queued');
  const sidecar = await endpointRequest(app, 'GET', '/api/state');
  assert.equal(sidecar.body.dispatchQueue[0].position, 1);
  assert.equal((await endpointRequest(app, 'POST', '/api/dispatch-queue/edit', {
    operationId: dispatch.operationId, action: 'cancel'
  })).status, 200);
  const input = { target, sessionId: id, questionId: 'question', optionId: 'decline' };
  assert.equal((await endpointRequest(app, 'POST', '/api/origin-answer', input, headers)).status, 403);
  assert.equal((await endpointRequest(app, 'POST', '/api/answer', { ...input, optionId: 'wrong' })).status, 409);
  assert.equal((await endpointRequest(app, 'POST', '/api/answer', input)).status, 200);
  assert.deepEqual(choices, [[id, 'question', 'decline']]);
});

async function fixture(t, saved = {}, configuredDsh, {
  env = {}, sendMessage, readPage, sidecar, lookupTitle, lookupConversation, lookupRunning,
  readDshUsage = async () => null, adapterMethods = {}, mode
} = {}) {
  const initialAt = 1_761_000_000_000;
  let now = initialAt;
  let latest = { id: lastTurn, status: 'inProgress' };
  let state = 'active';
  const files = new Map(Object.entries(saved));
  const probes = [];
  const extraSessions = [];
  const recentTurns = [];
  const offline = new Set();
  const notices = [];
  const reads = [];
  const wakes = [];
  const tasks = new Map();
  const intervals = new Set();
  let sequence = 0;
  const heartbeat = host => async args => {
    probes.push({ host, ...args });
    if (offline.has(host)) throw new Error('offline fixture');
    const catalog = host === target ? [{
      target: host, sessionId: id, workspacePath: '/mock', title: 'Mock', state,
      activeTurnId: state === 'idle' ? null : latest.id, latestTurn: latest,
      ...(recentTurns.length && { recentTurns })
    }] : [];
    const extra = extraSessions.filter(row => row.target === host);
    return {
      sessions: [...catalog, ...extra.filter(row => args.sessionIds.includes(row.sessionId))],
      catalog: [...catalog, ...extra], quota: { rateLimits: { secondary: { usedPercent: 22, windowDurationMins: 10080 } } }
    };
  };
  const app = await startSidecar({
    port: process.platform === 'win32' ? 41112 : 0, dashboardPort: null, uiToken, clock: () => now, env, mode,
    config: { workspaces: { [target]: { fixed: '/fixture' } }, sidecar },
    lookupTitle, lookupConversation, lookupRunning, readDshUsage,
    readAntigravity: () => null,
    async sendMessage(...args) { wakes.push(args); await sendMessage?.(...args); },
    adapters: { [target]: { heartbeat: heartbeat(target), read: async (...args) => {
      reads.push(args);
      return readPage ? readPage(args[1]?.turnId ?? latest.id, args[1]?.cursor) : {
        messages: [{ text: 'safe answer', role: 'assistant', turnId: latest.id }], pageTruncated: false
      };
    }, ...adapterMethods[target] }, 'win-codex': { heartbeat: heartbeat('win-codex'), ...adapterMethods['win-codex'] },
    ...(configuredDsh && { [configuredDsh]: { heartbeat: heartbeat(configuredDsh), ...adapterMethods[configuredDsh] } }) },
    timers: {
      setTimeout(fn, delay) { const key = ++sequence; tasks.set(key, { fn, delay }); return key; },
      setInterval(fn, delay) { const item = { fn, delay }; intervals.add(item); return item; },
      clearInterval(item) { intervals.delete(item); },
      clearTimeout(key) { tasks.delete(key); }
    },
    notify: events => notices.push(...events),
    read: async key => files.get(key),
    write: async (file, data) => { files.set(path.basename(file), structuredClone(data)); },
    remove: async file => { files.delete(path.basename(file)); },
    listen: server => process.platform === 'win32'
      ? server.listen('\\\\.\\pipe\\agy-sidecar-fixture-' + randomUUID())
      : server.listen({ host: '127.0.0.1', port: 0 })
  });
  t.after(() => app.close());
  const token = mode === 'standalone'
    ? (await endpointRequest(app, 'GET', '/')).body.match(/const dashboardToken = "([a-f0-9]{64})"/)?.[1]
    : uiToken;
  assert.ok(token);
  return {
    app, probes, notices, reads, wakes, files, tasks, intervals, offline, extraSessions, recentTurns, now: () => now,
    tick: delta => { now += delta; },
    observe(value, turnId, status = 'inProgress', reason) { state = value; latest = { id: turnId, status, ...(reason && { reason }) }; },
    conclude: () => { state = 'idle'; latest = { id: lastTurn, status: 'completed' }; },
    request: (method, route, value, headers) => endpointRequest(app, method, route, value,
      { 'X-Sidecar-Token': token, ...headers })
  };
}

test('本轮操作核验会话、工作区、轮次和来源，重启不重发，不写队列与绑定', async t => {
  const calls = [];
  const row = { target, sessionId: id, state: 'active', workspacePath: '/mock', activeTurnId: lastTurn };
  const options = { mode: 'standalone', adapterMethods: {
    'win-codex': { send: assert.fail, status: async sessionId => ({ sessionId, target: 'win-codex', state: 'active', workspacePath: 'E:/test' }) },
    [target]: {
      openDaemon: assert.fail, status: async () => row,
      send: async input => { calls.push(input); return { result: 'accepted', effectiveDelivery: 'steer', turnId: lastTurn }; },
      interrupt: async input => { calls.push(input); throw new Error('response lost'); }
    }
  } };
  const f = await fixture(t, {}, undefined, options);
  const body = { action: 'steer', target, sessionId: id, expectedWorkspace: '/mock', expectedTurnId: lastTurn,
    operationId: 'steer-1', prompt: '敏感补充', desktopSource: { target: 'win-codex', sessionId: randomUUID() } };
  const send = async (patch, client = f) => client.request('POST', '/api/turn-control', { ...body, ...patch });
  assert.equal((await send({ desktopSource: { target, sessionId: id } })).status, 409);
  assert.equal((await send({ expectedTurnId: '' })).status, 400);
  assert.equal((await send({ model: 'test' })).status, 400);
  assert.equal((await send({ expectedWorkspace: '/other' })).body.reason, 'session_identity_mismatch');
  assert.equal((await send({ expectedTurnId: 'stale' })).body.reason, 'target_execution_changed');
  row.state = 'waiting_approval';
  assert.equal((await send({})).body.reason, 'approval_pending');
  row.state = 'active';
  assert.equal((await f.request('POST', '/api/dispatch-queue', { ...body, mode: 'steer' })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await send({})).body.result, 'accepted');
  assert.equal((await send({})).body.result, 'accepted');
  assert.equal((await send({ prompt: '不同内容' })).body.reason, 'operation_conflict');
  const stop = { action: 'interrupt', prompt: undefined, operationId: 'stop-1' };
  assert.equal((await send(stop)).body.result, 'unknown');
  assert.equal((await send(stop)).body.result, 'unknown');
  assert.equal(JSON.stringify(f.files.get('turn-controls.json')).includes(body.prompt), false);
  const resumed = await fixture(t, { 'turn-controls.json': f.files.get('turn-controls.json') }, undefined, options);
  assert.equal((await send({}, resumed)).body.result, 'accepted');
  assert.equal((await send(stop, resumed)).body.result, 'unknown');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].mode, 'steer');
  assert.ok(calls.every(call => call.expectedTurnId === lastTurn));
  const view = (await f.request('GET', '/api/state')).body;
  assert.deepEqual(view.dispatchQueue, []);
  assert.equal(view.prefs.sessions[autoReadKey]?.mainSession, undefined);
});

test('Codex 无需打开面板即可查询、分页和派单，回执只绑定原线程', async t => {
  const threadId = randomUUID();
  const row = { target, sessionId: id, workspacePath: '/mock', state: 'idle', title: '测试' };
  const sends = [];
  const f = await fixture(t, {}, undefined, { mode: 'standalone', adapterMethods: {
    'win-codex': {
      status: async () => ({ target: 'win-codex', sessionId: threadId, workspacePath: 'E:/test', state: 'active' }),
      send: async () => assert.fail('测试不应回写来源')
    },
    [target]: {
      list: async limit => limit === 2 ? [row] : [],
      status: async sessionId => sessionId === id ? row : null,
      send: async input => {
        if (input.expectedWorkspace !== row.workspacePath) return { result: 'not_sent', reason: 'session_identity_mismatch' };
        sends.push(input);
        return { result: 'accepted', turnId: lastTurn };
      }
    }
  } });
  const handle = createPanelServer({ request: async (url, options) => {
    const { pathname, search } = new URL(url);
    const response = await endpointRequest(f.app, options.method ?? 'GET', pathname + search,
      options.body && JSON.parse(options.body), options.headers);
    return Response.json(response.body, { status: response.status });
  } });
  await handle({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  async function call(name, args) {
    const { result } = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name, arguments: args, _meta: { threadId } } });
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  const session = { target, sessionId: id };
  assert.deepEqual((await call('bridge_list', { target, fresh: true, limit: 2 })).targets[target].sessions, [row]);
  assert.deepEqual(await call('bridge_status', session), row);
  const page = await call('bridge_read', { ...session, cursor: 'next', limit: 2, maxChars: 120 });
  assert.equal(page.messages[0].text, 'safe answer');
  assert.equal(f.reads.at(-1)[1].cursor, 'next');
  const input = { ...session, expectedWorkspace: '/mock', operationId: randomUUID(), prompt: 'test', gitSummary: false };
  assert.equal((await call('bridge_send', { ...input, expectedWorkspace: '/wrong', operationId: randomUUID() })).reason, 'session_identity_mismatch');
  assert.equal((await call('bridge_send', input)).result, 'accepted');
  assert.equal((await call('bridge_send', input)).result, 'accepted');
  assert.equal((await call('bridge_send', { ...input, prompt: 'other' })).reason, 'operation_id_conflict');
  assert.equal(sends.length, 1);
  assert.equal(autoReadPref(f).mainSession.sessionId, threadId);
  assert.equal(autoReadPref(f).mainSession.returnEnabled, true);
  for (const payload of [{ name: 'bridge_send', arguments: input }, { name: 'bridge_read', arguments: { ...session, limit: 300 } }]) {
    assert.equal((await f.request('POST', '/api/desktop-read', payload)).status, 400);
  }
  assert.equal((await f.request('POST', '/api/desktop-read', { name: 'bridge_list', arguments: {} },
    { 'X-Sidecar-Token': 'wrong' })).status, 401);
});

test('Codex 不打开面板查询额度和排队任务，仅能撤销自己发往指定会话的排队单', async t => {
  const threadId = randomUUID(), other = randomUUID(), operationId = randomUUID();
  const dsh = 'win-dsh';
  const f = await fixture(t, {}, dsh, { mode: 'standalone',
    readDshUsage: async () => ({ balance: 0, currency: 'CNY', source: 'local', todayCalls: 3, private: 'hidden data' }),
    adapterMethods: {
      'win-codex': {
        status: async sessionId => ({ target: 'win-codex', sessionId, workspacePath: 'E:/test', state: 'active' }),
        send: assert.fail
      },
      [target]: { send: async () => ({ result: 'not_sent', reason: 'queue_waiting_for_idle' }) }
    } });
  const handle = createPanelServer({ request: async (url, options) => {
    const { pathname, search } = new URL(url);
    const response = await endpointRequest(f.app, options.method ?? 'GET', pathname + search,
      options.body && JSON.parse(options.body), options.headers);
    return Response.json(response.body, { status: response.status });
  } });
  await handle({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  const invoke = (name, args, origin = threadId) => handle({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name, arguments: args, _meta: { threadId: origin } } });
  async function call(...args) {
    const { result } = await invoke(...args);
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  await flush();
  const at = new Date(f.now()).toISOString();
  f.tick(15000);
  const quota = await call('bridge_quota', { target: dsh });
  assert.equal(quota.dshUsage.cachedAt, at);
  assert.equal(quota.dshUsage.cached, true);
  assert.equal(quota.dshUsage.ageSeconds, 15);
  assert.equal(quota.dshUsage.balance, 0);
  assert.ok(!JSON.stringify(quota).includes('hidden data'));
  assert.equal((await invoke('bridge_queue', {}, null)).error.code, -32602);
  const job = { target, sessionId: id, operationId };
  assert.equal((await call('bridge_send', { ...job, expectedWorkspace: '/mock', prompt: 'private' })).result, 'queued');
  assert.deepEqual((await call('bridge_queue', {})).jobs, [{ ...job, status: 'queued', position: 1 }]);
  assert.deepEqual((await call('bridge_queue', {}, other)).jobs, []);
  assert.equal((await call('bridge_cancel', job, other)).result, 'not_cancelled');
  assert.equal((await call('bridge_cancel', { ...job, sessionId: 'wrong' })).result, 'not_cancelled');
  assert.equal((await invoke('bridge_cancel', { ...job, desktopSource: {} })).error.code, -32602);
  assert.equal((await call('bridge_cancel', job)).result, 'cancelled');
  assert.equal((await call('bridge_cancel', job)).result, 'not_cancelled');
  assert.deepEqual((await call('bridge_queue', {})).jobs, []);
});

test('临时会话只在当前任务完成后归档，重启后仍能阅读、转为普通会话', async t => {
  const f = await fixture(t, {}, undefined, { adapterMethods: { [target]: {
    create: async () => ({ result: 'created', target, sessionId: id, workspacePath: '/mock',
      promptDelivery: { result: 'accepted', turnId: lastTurn } })
  } } });
  const input = { target, workspacePath: '/mock', title: '临时任务', temporary: true };
  assert.equal((await f.request('POST', '/api/create', input)).status, 400);
  const result = await f.request('POST', '/api/create', { ...input, prompt: 'check' });
  assert.equal(result.body.created.bound, undefined);
  const refresh = async () => (await f.request('POST', '/api/refresh?reason=manual', {})).body.targets[target].sessions[0];
  f.observe('waiting_approval', lastTurn);
  assert.equal((await refresh()).temporary.archived, false);
  f.observe('idle', 'unrelated', 'completed');
  assert.equal((await refresh()).temporary.archived, false);
  f.conclude();
  assert.equal((await refresh()).temporary.archived, true);
  const saved = Object.fromEntries(f.files);
  // 模拟重启时原生历史列表已过滤归档项，只有偏好设置中的索引可用。
  delete saved['state.json'];
  const restarted = await fixture(t, saved);
  const { body } = await restarted.request('GET', '/api/state');
  assert.equal(body.targets[target].sessions[0].temporary.archived, true);
  assert.equal(body.versions.ui, pages.version);
  assert.ok(body.versions.server);
  const history = await restarted.request('GET', '/api/summary?target=' + target + '&sessionId=' + id + '&view=reader');
  assert.equal(history.body.messages[0].text, 'safe answer');
  const promote = () => restarted.request('POST', '/api/prefs', { target, sessionId: id, promote: true });
  assert.equal((await promote()).body.targets[target].sessions[0].temporary, undefined);
  assert.equal((await promote()).status, 409);
});

test('Windows 临时任务核对派单标记后只归档一次，恢复时使用同一轮次', async t => {
  for (const matches of [true, false]) {
    const win = 'win-codex', sessionId = randomUUID(), workspacePath = 'C:/demo';
    const archives = [], restores = [];
    let marker;
    const f = await fixture(t, {}, undefined, { adapterMethods: { [win]: {
      create: async input => {
        marker = input.prompt.split('\n')[0];
        return { result: 'created', target: win, sessionId, workspacePath };
      },
      groupTemporary: async () => 'temporary-section',
      matchesDispatch: async ({ operationId }) => matches && marker === '[AGY_BRIDGE_OP:' + operationId + ']',
      archiveTemporary: async (args, check) => { archives.push(args); return check(); },
      restoreTemporary: async args => { restores.push(args); return true; }
    } } });
    const made = await f.request('POST', '/api/create', { target: win, temporary: true, workspacePath, prompt: '短任务' });
    assert.equal(made.body.created.grouped, true);
    f.extraSessions.push({ target: win, sessionId, workspacePath, state: 'idle', latestTurn: { id: lastTurn, status: 'completed' } });
    await f.request('POST', '/api/refresh?reason=manual', {});
    await f.request('POST', '/api/refresh?reason=manual', {});
    assert.deepEqual(archives, matches ? [{ sessionId, workspacePath, sectionId: 'temporary-section', turnId: lastTurn }] : []);
    await f.request('POST', '/api/prefs', { target: win, sessionId, promote: true });
    assert.deepEqual(restores, matches ? [{ sessionId, workspacePath, turnId: lastTurn }] : []);
  }
});

test('临时创建只信任内部凭证，成功时登记主会话且不泄漏看板状态', async t => {
  let calls = 0;
  const f = await fixture(t, {}, undefined, { adapterMethods: { [target]: { create: async () => {
    calls++;
    return { result: 'created', sessionId: id, workspacePath: '/mock', target };
  } } } });
  const create = headers => f.request('POST', '/api/temporary-create', {
    target, workspacePath: '/mock', prompt: 'check', conversationId: 'test_origin'
  }, headers);
  assert.equal((await create()).status, 401);
  const { body } = await create({ 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken });
  assert.equal(body.bound, true);
  assert.equal(body.state, undefined);
  assert.equal(calls, 1);
  const pref = f.files.get('prefs.json').sessions[target + ':' + id];
  assert.equal(pref.temporary.operationId, pref.mainSession.dispatchId);
  assert.equal(pref.mainSession.returnEnabled, true);
});

test('多间讨论向同一主会话排队，重启后按序只发摘要，不重绑也不补发历史纪要', async t => {
  const conclusionDirectory = await mkdtemp(path.join(tmpdir(), 'summary-queue-'));
  const main = { target: 'win-codex', sessionId: 'main-id', workspacePath: 'C:/demo' };
  const rooms = ['A', 'B', 'old'].map(id => ({
    id, state: id === 'old' ? 'finished' : 'closing', title: '专题' + id, topic: '讨论内容', recipient: main,
    summary: '## 结论摘要\n结论' + id + '\n\n## 议题原文\n不回传的讨论过程', conclusionDirectory,
    members: [{ name: '主持人', role: 'host', target: 'win-codex', sessionId: id, workspacePath: 'C:/demo' }],
    messages: []
  }));
  let state = 'active';
  const sent = [];
  const adapterMethods = { 'win-codex': {
    status: async () => ({ ...main, state }),
    send: async input => { sent.push(input); state = 'active'; return { result: 'accepted', turnId: 't' + sent.length }; }
  } };
  const initial = await fixture(t, { 'discussions.json': { rooms } }, undefined, { adapterMethods });
  const tick = f => [...f.intervals].find(row => row.fn.toString().includes('discussions.tick')).fn();
  await tick(initial);
  const queue = initial.files.get('dispatch-queue.json').jobs;
  assert.deepEqual(queue.map(job => job.status), ['queued', 'queued']);
  assert.equal(sent.length, 0);
  const restarted = await fixture(t, structuredClone(Object.fromEntries(initial.files)), undefined, { adapterMethods });
  restarted.extraSessions.push({ ...main, state });
  const board = (await restarted.request('POST','/api/refresh?reason=manual',{})).body;
  assert.equal(board.targets['win-codex'].catalog.sessions.find(row => row.sessionId === 'main-id').roomCount, 3);
  state = 'idle';
  await tick(restarted);
  await tick(restarted);
  assert.equal(sent.length, 1);
  assert.match(sent[0].prompt, /专题A[\s\S]*结论A/);
  assert.doesNotMatch(sent[0].prompt, /不回传的讨论过程/);
  state = 'idle';
  await tick(restarted);
  await tick(restarted);
  assert.equal(sent.length, 2);
  assert.match(sent[1].prompt, /专题B[\s\S]*结论B/);
  assert.deepEqual(sent.map(s => s.operationId), queue.map(job => job.operationId));
  assert.deepEqual(restarted.files.get('discussions.json').rooms.map(room => room.delivery?.status), ['sent','sent',undefined]);
  assert.equal(restarted.files.get('prefs.json')?.sessions?.['win-codex:main-id']?.mainSession, undefined);
});

test('排队后主会话工作区变化，拒绝投递，原房间保留失败状态', async t => {
  const conclusionDirectory = await mkdtemp(path.join(tmpdir(), 'summary-target-'));
  const recipient = { target: 'win-codex', sessionId: 'main', workspacePath: 'C:/project' };
  const room = { id: 'changed', title: '回传', state: 'closing', recipient, members: [], messages: [],
    topic: '讨论', summary: '摘要', conclusionDirectory };
  const row = { ...recipient, state: 'waiting_approval' };
  let sent = 0;
  const f = await fixture(t, { 'discussions.json': { rooms: [room] } }, undefined, { adapterMethods: {
    'win-codex': { status: async () => row, send: async () => { sent++; return { result: 'accepted' }; } }
  } });
  const tick = [...f.intervals].find(item => item.fn.toString().includes('discussions.tick')).fn;
  await tick();
  assert.equal(f.files.get('discussions.json').rooms[0].delivery.status, 'queued');
  Object.assign(row, { state: 'idle', workspacePath: 'C:/different' });
  await tick();
  const { delivery } = f.files.get('discussions.json').rooms[0];
  assert.equal(delivery.status, 'failed');
  assert.equal(delivery.reason, 'main_session_changed');
  assert.equal(sent, 0);
});

test('分组讨论保留暂停、异常和被接管的会话，只有结束且空闲的会话正常收起', async t => {
  const target = 'win-codex';
  const rows = ['paused', 'failed', 'changed', 'idle', 'waiting'].map(sessionId =>
    ({ target, sessionId, workspacePath: 'C:/demo', state: sessionId === 'waiting' ? 'waiting_approval' : 'idle',
      latestTurn: { id: sessionId === 'changed' ? 'another' : 'original', status: 'completed' } }));
  const rooms = rows.map(row => ({ id: row.sessionId, sessionMode: 'grouped', title: '评审', messages: [],
    state: ['paused', 'failed'].includes(row.sessionId) ? row.sessionId : 'finished',
    members: [{ ...row, discussionTurnId: 'original' }] }));
  const f = await fixture(t, { 'discussions.json': { rooms } });
  f.extraSessions.push(...rows);
  const result = await f.request('POST', '/api/refresh?reason=manual', {});
  const catalog = result.body.targets[target].catalog.sessions;
  const discussion = id => catalog.find(row => row.sessionId === id).discussion;
  assert.equal(discussion('paused').grouped, true);
  assert.equal(discussion('paused').archived, false);
  for (const id of ['failed', 'changed', 'waiting']) assert.equal(discussion(id).attention, true);
  assert.equal(discussion('idle').archived, true);
  assert.equal(discussion('idle').attention, false);
});

test('吉米尼专用后台会话显示房间和成员名，保留桌面、自定义和日常标题', async t => {
  const target = 'win-antigravity';
  const title = 'AGY_BRIDGE_OP Model Status Check';
  const rows = ['auto', 'custom', 'desktop', 'daily'].map(sessionId => ({
    target, sessionId, title: sessionId === 'custom' ? '自定义' : title, state: 'idle', workspacePath: 'C:/demo',
    ...(sessionId === 'desktop' ? { desktop: true } : { cli: { connected: true } })
  }));
  const room = { id: 'room', state: 'paused', title: '大纲审稿', messages: [],
    members: rows.slice(0, 3).map(row => ({ ...row, name: '吉米尼' })) };
  const f = await fixture(t, { 'discussions.json': { rooms: [room] } }, target);
  f.extraSessions.push(...rows);
  const result = await f.request('POST', '/api/refresh?reason=manual', {});
  const catalog = result.body.targets[target].catalog.sessions;
  assert.deepEqual(rows.map(row => catalog.find(item => item.sessionId === row.sessionId)?.title),
    ['大纲审稿 · 吉米尼', '自定义', title, title]);
  assert.equal(rows[0].title, title);
});

test('看板只标记讨论室专用会话，保留同名、跨工作区和手动拉入的会话', async t => {
  const target = 'win-codex';
  const workspacePath = 'C:/demo';
  const rows = ['auto', 'manual', 'other', 'normal'].map(sessionId =>
    ({ target, sessionId, title: '同名', state: 'idle', workspacePath }));
  const members = [rows[0], { ...rows[1], existing: true }, { ...rows[2], workspacePath: 'C:/other' }];
  const room = { id: 'room', state: 'finished', title: '专项评审', members, messages: [] };
  const f = await fixture(t, { 'discussions.json': { rooms: [room] } });
  f.extraSessions.push(...rows);
  const result = await f.request('POST', '/api/refresh?reason=manual', {});
  const catalog = result.body.targets[target].catalog.sessions;
  assert.deepEqual(catalog.filter(row => row.discussion).map(row => row.sessionId), ['auto']);
  assert.deepEqual(catalog.find(row => row.sessionId === 'auto').discussion,
    { id: 'room', title: '专项评审', archived: true, attention: false });
  assert.equal(rows[0].discussion, undefined);
});

test('看板刷新只核验跟踪中的 Codex 会话，目录同步显示本轮审批', async t => {
  const f = await fixture(t, {}, undefined, { adapterMethods: { [target]: {
    async checkApprovals(rows) {
      for (const row of rows) row.runtime = { approvalMode: 'codex-user' };
    }
  } } });
  f.extraSessions.push({ target, sessionId: 'history', workspacePath: '/mock', state: 'idle' });
  const result = await f.request('POST', '/api/refresh?reason=manual', {});
  const { sessions, catalog } = result.body.targets[target];
  assert.equal(sessions.find(row => row.sessionId === id).runtime.approvalMode, 'codex-user');
  assert.equal(catalog.sessions.find(row => row.sessionId === id).runtime.approvalMode, 'codex-user');
  assert.equal(catalog.sessions.find(row => row.sessionId === 'history').runtime, undefined);
});

test('生产默认绑定 127.0.0.1 的系统分配端口，关闭后清理运行时记录', { timeout: 10_000 }, async t => {
  const files = new Map();
  const app = await startSidecar({
    config: {}, adapters: {}, env: {}, dashboardPort: null,
    read: async key => key === 'prefs.json' ? { paused: true } : files.get(key),
    write: async (file, data) => { files.set(path.basename(file), data); },
    remove: async file => { files.delete(path.basename(file)); }
  });
  t.after(() => app.close());
  assert.equal(app.server.address().address, '127.0.0.1');
  assert.ok(app.port > 0 && app.port <= 65_535);
  assert.equal(files.get(runtimeName).port, app.port);
  await app.close();
  assert.equal(files.has(runtimeName), false);
});

test('星标空闲会话超过 15 分钟仍由心跳读取，隐藏后取消仅由星标触发的读取', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const favorite = { target, sessionId: 'favorite', title: 'Idle favorite', workspacePath: '/mock', state: 'idle' };
  const refresh = () => f.request('POST', '/api/refresh?reason=manual', {});
  f.conclude();
  f.extraSessions.push(favorite);
  const before = await refresh();
  assert.equal(before.body.targets[target].catalog.sessions.some(row => row.sessionId === favorite.sessionId), true);
  assert.equal(before.body.targets[target].sessions.some(row => row.sessionId === favorite.sessionId), false);
  await f.request('POST', '/api/prefs', { target, sessionId: favorite.sessionId, starred: true });
  await refresh();
  f.tick(15 * 60_000 + 1);
  const after = await refresh();
  assert.ok(f.probes.findLast(call => call.host === target).sessionIds.includes(favorite.sessionId));
  assert.equal(after.body.targets[target].sessions.find(row => row.sessionId === favorite.sessionId).state, 'idle');
  await f.request('POST', '/api/prefs', { target, sessionId: favorite.sessionId, hidden: true });
  await refresh();
  assert.ok(!f.probes.findLast(call => call.host === target).sessionIds.includes(favorite.sessionId));
});

test('从 catalog 读取空闲会话的最近一轮，未知会话不会触发原生读取', { timeout: 10_000 }, async t => {
  const f = await fixture(t, {
    'state.json': { targets: { [target]: {
      reachable: true,
      sessions: [],
      catalog: { sessions: [{ target, sessionId: 'catalog-only', state: 'idle' }] }
    } } }
  });
  const reply = await f.request('GET', '/api/summary?target=101-codex&sessionId=catalog-only');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.messages, [{ text: 'safe answer', role: 'assistant', turnId: lastTurn }]);
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0][0], 'catalog-only');
  assert.equal((await f.request('GET', '/api/summary?target=101-codex&sessionId=missing')).status, 404);
  assert.equal(f.reads.length, 1);
});

test('阅读面板保留近期多轮公开问答，分组摘要仍仅读取最近一轮', async t => {
  const messages = [
    { turnId: 'older', role: 'assistant', text: '此前的回答' },
    { turnId: lastTurn, role: 'user', text: '请列出表格' },
    { turnId: lastTurn, role: 'assistant', text: '## 结果' }
  ];
  const f = await fixture(t, {}, undefined, { readPage: () => ({ messages, pageTruncated: true }) });
  await probe(f);
  const route = '/api/summary?target=' + target + '&sessionId=' + id;
  const record = await f.request('GET', route + '&view=reader');
  assert.deepEqual(record.body, { messages, truncated: true });
  assert.deepEqual(f.reads.at(-1)[1], { limit: 6, maxChars: 12_000, preserveBudget: true });
  assert.deepEqual((await f.request('GET', route)).body.messages, messages.slice(1));
  assert.equal(f.reads.at(-1)[1].maxChars, 1600);
});

test('工作区接口只接受已配置目标，探测失败从监控与目录去重并记录当前对话', async t => {
  const windows = 'win-dsh';
  const f = await fixture(t, { 'state.json': { targets: { [target]: {
    reachable: true, sessions: [{ workspacePath: '/mock/a' }],
    catalog: { sessions: [{ workspacePath: '/mock/a/' }, { workspacePath: '/mock/b' }, { workspacePath: 'invalid' }] }
  } } } }, windows, { adapterMethods: {
    [target]: { async projects() { throw new Error('fixture disconnected'); }, async models() {
      return { defaultModel: 'fixture-default', defaultThinking: 'max',
        models: [{ id: 'fixture-default', label: 'Default fixture model', efforts: ['max'], ignored: 'private fixture' }] };
    } },
    'win-codex': { async projects() { return [{ path: 'C:\\Mock\\Live' }]; }, async models() {
      throw new Error('fixture catalog unavailable');
    } },
    [windows]: { async projects() { return [{ path: 'C:\\Mock\\A', label: 'Fixture' }, { path: 'c:/mock/a/' }]; } }
  } });
  const route = value => '/api/projects?target=' + value;
  assert.equal((await f.request('GET', route('101-dsh'))).status, 400);
  assert.equal((await f.request('GET', route(target), undefined, { 'X-Sidecar-Token': 'wrong' })).status, 401);
  assert.deepEqual((await f.request('GET', route(target), undefined, { 'X-Agy-Conversation-Id': 'fixture_chat' })).body, {
    target, projects: [{ path: '/mock/a', label: 'a' }, { path: '/mock/b', label: 'b' }], requiresPrompt: true,
    supportsModel: true, defaultModel: 'fixture-default', defaultThinking: 'max',
    models: [{ id: 'fixture-default', label: 'Default fixture model', efforts: ['max'] }]
  });
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  await f.request('POST', '/api/nudge', { action: 'create', target, sessionId: 'fixture-new', tracking: true }, headers);
  assert.equal(f.files.get('prefs.json').sessions[target + ':fixture-new'].mainSession.sessionId, 'fixture_chat');
  assert.deepEqual((await f.request('GET', route(windows))).body, {
    target: windows, projects: [{ path: 'C:\\Mock\\A', label: 'Fixture' }], requiresPrompt: false,
    supportsModel: false, defaultModel: null, defaultThinking: null, models: []
  });
  assert.deepEqual((await f.request('GET', route('win-codex'))).body, {
    target: 'win-codex', projects: [{ path: 'C:\\Mock\\Live', label: 'Live' }], requiresPrompt: true,
    supportsModel: true, defaultModel: null, defaultThinking: null, models: []
  });
});

test('吉米尼按会话读取真实模型，讨论派单透传模型和思考强度', async t => {
  const agy = 'win-antigravity';
  let sent;
  const f = await fixture(t, {}, agy, { mode: 'standalone', adapterMethods: { [agy]: {
    async models(id) {
      assert.equal(id, 'fixture-session');
      return { defaultModel: 'neon', defaultThinking: 'high', models: [
        { id: 'neon', label: 'Neon', efforts: ['low', 'high'] }
      ] };
    },
    async send() { throw Error('unexpected'); },
    async create(input) {
      sent = input;
      return { result: 'created', sessionId: 'fixture-new', promptDelivery: { result: 'accepted' } };
    }
  } } });
  const catalog = (await f.request('GET', '/api/projects?target=' + agy + '&sessionId=fixture-session')).body;
  assert.equal(catalog.requiresPrompt, false);
  assert.equal(catalog.supportsModel, true);
  assert.deepEqual(catalog.models[0].efforts, ['low', 'high']);
  const result = await f.request('POST', '/api/discussions', { action: 'dispatch', target: agy,
    title: '测试', operationId: 'fixture-dispatch', prompt: '测试', workspacePath: 'E:\\fixture', model: 'neon', thinking: 'low' });
  assert.equal(result.status, 200);
  assert.equal(sent.model, 'neon');
  assert.equal(sent.thinking, 'low');
});

test('侧栏新建校验输入，标题自动生成，按首轮回执记录跟踪，优先绑定表单对话', async t => {
  const dsh = '101-dsh';
  const calls = [];
  const create = endpoint => async args => {
    calls.push([endpoint, args]);
    if (args.workspacePath === '/missing') return { result: 'not_sent', reason: 'workspace_not_found' };
    if (args.workspacePath === '/uncertain') return { result: 'unknown', reason: 'creation_receipt_unavailable' };
    return { result: 'created', target: endpoint, sessionId: args.workspacePath.slice(1), ...args,
      ...(args.prompt && { promptDelivery: args.title === 'Not sent' ? { result: 'not_sent' }
        : args.title === 'Unconfirmed' ? { result: 'unknown' } : { result: 'accepted', turnId: 'initial' } }) };
  };
  const f = await fixture(t, {}, dsh, { lookupTitle: async id => 'Title ' + id, adapterMethods: {
    [target]: { create: create(target) }, [dsh]: { create: create(dsh) }
  } });
  const post = (body, headers) => f.request('POST', '/api/create', { target, workspacePath: '/fixture', ...body },
    { 'X-Agy-Conversation-Id': 'header_chat', ...headers });
  assert.equal((await post({ prompt: 'Test' }, { 'X-Sidecar-Token': 'wrong' })).status, 401);
  for (const [args, error] of [
    [{ target: 'win-dsh' }, 'invalid_target'], [{ workspacePath: 'relative' }, 'invalid_workspace'],
    [{ thinking: 'auto' }, 'invalid_thinking'], [{ conversationId: '--invalid' }, 'invalid_host_id'],
    ...['', '  ', null, 123, 'x'.repeat(129), 'model\nnext', 'model\x7f'].map(model => [{ model, prompt: 'fixture' }, 'invalid_model']),
    [{ target: dsh, model: 'fixture-model' }, 'model_unsupported'],
    [{}, 'initial_prompt_required']
  ]) {
    const result = await post(args);
    assert.equal(result.status, 400);
    assert.equal(result.body.error, error);
    assert.ok(result.body.message);
  }
  assert.deepEqual(calls, []);
  const line = '好'.repeat(40);
  const created = await post({ prompt: line + '\nsecond', thinking: 'xhigh', model: '  fixture-model  ', conversationId: 'body_chat' });
  assert.equal(created.status, 200);
  assert.deepEqual(calls[0], [target, {
    workspacePath: '/fixture', title: '好'.repeat(36), prompt: calls[0][1].prompt, thinking: 'xhigh', model: 'fixture-model'
  }]);
  assert.ok(calls[0][1].prompt.endsWith(line + '\nsecond'));
  assert.equal(created.body.state.prefs.sessions[target + ':fixture'].mainSession.sessionId, 'body_chat');
  assert.equal(created.body.state.targets[target].sessions.find(row => row.sessionId === 'fixture').tracking.turnId, 'initial');
  await flush();
  assert.equal(f.files.get('prefs.json').sessions[target + ':fixture'].mainSession.title, 'Title body_chat');
  assert.ok(f.tasks.size >= 2);

  const empty = await post({ target: dsh, workspacePath: '/empty' });
  assert.equal(empty.status, 200);
  assert.deepEqual(calls[1], [dsh, { workspacePath: '/empty', title: '新会话' }]);
  assert.equal(empty.body.state.prefs.sessions[dsh + ':empty'], undefined);
  assert.ok(!empty.body.state.targets[dsh].sessions.some(row => row.sessionId === 'empty' && row.tracking));
  const unsent = await post({ target: dsh, workspacePath: '/unsent', title: 'Not sent', prompt: 'test fixture' });
  assert.ok(!unsent.body.state.targets[dsh].sessions.some(row => row.sessionId === 'unsent' && row.tracking));
  const unconfirmed = await post({ workspacePath: '/unconfirmed', title: 'Unconfirmed', prompt: 'test fixture' });
  assert.equal(unconfirmed.body.state.prefs.sessions[target + ':unconfirmed'], undefined);
  const missing = await post({ workspacePath: '/missing', prompt: 'fixture' });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.message, '未在目标端找到匹配的工作区项目');
  const unknown = await post({ workspacePath: '/uncertain', prompt: 'fixture' });
  assert.equal(unknown.status, 409);
  assert.match(unknown.body.message, /原窗口核对/);
  assert.equal(calls.filter(([, args]) => args.workspacePath === '/uncertain').length, 1);
});

test('已配置 DSH 的额度刷新不阻塞状态或心跳，手动刷新和五分钟缓存去重', async t => {
  const calls = [];
  let resolveUsage;
  const dsh = '101-dsh';
  const readDshUsage = options => {
    calls.push(options);
    return new Promise(resolve => { resolveUsage = resolve; });
  };
  const f = await fixture(t, {}, dsh, { readDshUsage });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].allowLive, true);
  assert.equal((await f.request('GET', '/api/state')).body.dshUsage.balance, null);
  assert.equal((await f.request('POST', '/api/refresh?reason=manual', {})).status, 200);
  assert.equal(calls.length, 1);
  resolveUsage({ balance: 12.5, todayUsage: 2, todayCalls: 4, currency: 'CNY', source: 'local' });
  await flush();
  const ready = (await f.request('GET', '/api/state')).body.dshUsage;
  assert.equal(ready.balance, 12.5);
  assert.ok(['peak', 'valley'].includes(ready.pricingTier.tier));
  f.tick(299_999);
  assert.equal((await f.request('GET', '/api/state')).body.dshUsage.todayUsage, 2);
  assert.equal(calls.length, 1);
  f.tick(1);
  assert.equal((await f.request('GET', '/api/state')).body.dshUsage.balance, 12.5);
  assert.equal(calls.length, 2);
  resolveUsage();
  await flush();
  await f.request('POST', '/api/refresh?reason=manual', {});
  assert.equal(calls.length, 3);
  resolveUsage();

  const codexOnly = await fixture(t, {}, undefined, { readDshUsage: () => assert.fail('must not read DSH usage') });
  assert.ok(!Object.hasOwn((await codexOnly.request('GET', '/api/state')).body, 'dshUsage'));
});

test('侧栏优先用监控状态去重，未绑定的活跃、未读和星标会话排在紧凑列表之前', () => {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const script = html.split('<script>')[1].split('</script>')[0];
  const start = script.indexOf('  function groupSessions(');
  const end = script.indexOf('  function sessionDrawer(', start);
  const groups = new Function('draftPairs', script.slice(start, end) + '\nreturn groupSessions;')(new Map());
  const idle = Array.from({ length: 22 }, (_, i) => ({ sessionId: 'idle-' + i, state: 'idle' }));
  const info = {
    sessions: [{ sessionId: 'duplicate', state: 'active' }, { sessionId: 'unread', state: 'idle',
      outcome: 'completed', unread: { kind: 'completed', at: Date.now() } }, { sessionId: 'monitor-idle', state: 'idle' }],
    catalog: { sessions: [
      ...idle, { sessionId: 'duplicate', state: 'idle' }, { sessionId: 'approval', state: 'waiting_approval' },
      { sessionId: 'star', state: 'idle' }, { sessionId: 'hidden', state: 'idle' }
    ] }
  };
  const grouped = groups(info, row => ({ starred: row.sessionId === 'star', hidden: row.sessionId === 'hidden' }));
  assert.deepEqual(grouped.visible.map(row => [row.sessionId, row.state]), [
    ['approval', 'waiting_approval']
  ]);
  assert.deepEqual(grouped.hidden.map(row => row.sessionId), ['hidden']);
  assert.equal(grouped.recent.length, 26);
  assert.deepEqual(grouped.recent.slice(0, 4).map(row => [row.sessionId, row.state]), [
    ['duplicate', 'active'], ['unread', 'idle'], ['star', 'idle'], ['monitor-idle', 'idle']
  ]);
  assert.equal(grouped.total, 28);
  assert.equal(groups({ sessions: [], catalog: { sessions: idle } }, () => ({})).recent.length, 22);
});

test('侧栏模糊搜索支持多词子串与顺序模糊匹配，并能搜出近期列表上限之后的会话', () => {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const script = html.split('<script>')[1].split('</script>')[0];
  const start = script.indexOf('  function groupSessions(');
  const end = script.indexOf('  function sessionDrawer(', start);
  const { groupSessions, matchesQuery } = new Function('draftPairs', script.slice(start, end)
    + '\nreturn { groupSessions, matchesQuery };')(new Map());
  const tail = { sessionId: 'tail-recipe-id', title: '推进 Sample Recipe 分析任务', workspacePath: '/home/user/work/task', state: 'unknown' };
  const hidden = { sessionId: 'hidden-recipe-id', title: '已隐藏 Sample 任务', workspacePath: '/home/user/work/task', state: 'unknown' };
  const padding = Array.from({ length: 30 }, (_, i) => ({ sessionId: 'pad-' + i, title: '无关会话 ' + i, workspacePath: '/tmp', state: 'unknown' }));
  const info = { sessions: [], catalog: { sessions: [...padding, tail, hidden] } };
  const pref = row => ({ hidden: row.sessionId === 'hidden-recipe-id' });

  assert.equal(matchesQuery(tail, 'sample task'), true);
  assert.equal(matchesQuery(tail, 'srp'), true);
  assert.equal(matchesQuery(tail, 'not-present'), false);

  const searched = groupSessions(info, pref, 'sample');
  assert.equal(searched.matched, 2);
  assert.deepEqual(searched.visible.map(row => row.sessionId), ['tail-recipe-id']);
  assert.deepEqual(searched.hidden.map(row => row.sessionId), ['hidden-recipe-id']);
  assert.equal(searched.recent.length, 0);
});

test('Sidecar 入口忽略 stdout 和 stderr 的 EPIPE，保留其他错误', async () => {
  const entry = readFileSync(new URL('../sidecars/native_bridge/entry.mjs', import.meta.url), 'utf8');
  const source = entry.slice(entry.indexOf('\n') + 1);
  const processFixture = { stdout: new EventEmitter(), stderr: new EventEmitter() };
  const run = new Function('process', 'runSidecar', 'return (async () => {\n' + source + '\n})();');
  await run(processFixture, async () => {});
  for (const stream of [processFixture.stdout, processFixture.stderr]) {
    assert.doesNotThrow(() => stream.emit('error', { code: 'EPIPE' }));
    assert.throws(() => stream.emit('error', { code: 'EIO' }), { code: 'EIO' });
  }
});

test('Antigravity 侧栏打开讨论室，辅助面板保留指挥中心，两者都校验宿主凭证', { timeout: 10_000 }, async t => {
  const manifest = JSON.parse(readFileSync(new URL('../sidecars/native_bridge/sidecar.json', import.meta.url)));
  assert.equal(manifest.command, 'node');
  assert.deepEqual(manifest.args, ['entry.mjs']);
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.restart_policy, 'always');
  assert.equal(manifest.display_name, 'Agent指挥中心');
  assert.deepEqual(manifest.ui_config.views, [
    { entrypoint: 'SIDECAR_UI_ENTRYPOINT_SIDEBAR', path: '/discussion.html', title: '讨论室' },
    { entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', path: '/', title: 'Agent指挥中心' }
  ]);

  const f = await fixture(t);
  const runtime = f.files.get(runtimeName);
  assert.equal(runtime.port, f.app.port);
  assert.equal(runtime.pid, process.pid);
  assert.match(runtime.nudgeToken, /^[a-f0-9]{64}$/);
  assert.ok(runtime.updatedAt);
  const page = await f.request('GET', '/');
  assert.equal(page.status, 200);
  const rooms = await f.request('GET', '/discussion.html');
  assert.equal(rooms.status, 200);
  assert.match(rooms.body, /const dashboardToken = '';/);
  assert.ok(!rooms.body.includes(uiToken));
  assert.equal((await f.request('POST', '/api/discussions', { action: 'list' }, { 'X-Sidecar-Token': 'wrong' })).status, 401);
  assert.deepEqual((await f.request('POST', '/api/discussions', { action: 'list' })).body.rooms, []);
  assert.match(page.body, /<title>Agent指挥中心<\/title>/);
  assert.match(page.body, /<h1>Agent指挥中心<\/h1>/);
  assert.match(page.body, /prefers-color-scheme: dark/);
  assert.doesNotThrow(() => new Function(page.body.split('<script>')[1].split('</script>')[0]));
  assert.equal((await f.request('GET', '/api/state', undefined, { 'X-Sidecar-Token': 'wrong' })).status, 401);
  assert.equal((await f.request('GET', '/api/state', undefined, { Host: 'attacker.invalid' })).status, 403);
  assert.equal((await f.request('GET', '/api/state', undefined, { Host: 'localhost.attacker.invalid' })).status, 403);
  for (const proxyHost of ['127.0.0.1:59999', 'localhost:59999', '[::1]:59999', 'localhost']) {
    assert.equal((await f.request('GET', '/', undefined, { Host: proxyHost })).status, 200);
  }
  assert.equal((await f.request('POST', '/api/nudge', { action: 'send', target, sessionId: id })).status, 401);

  const first = await f.request('POST', '/api/refresh?reason=focus', {});
  assert.equal(first.body.skipped, false);
  assert.equal(first.body.targets[target].sessions[0].state, 'active');
  assert.equal(first.body.targets[target].rateLimits.windows['7d'].remainingPercent, 78);
  assert.equal(f.probes[0].includeQuota, true);
  assert.deepEqual(f.probes[0].sessionIds, ['fixed']);
  assert.equal((await f.request('POST', '/api/refresh?reason=focus', {})).body.skipped, true);
  assert.equal(f.reads.length, 0);
  await f.request('POST', '/api/prefs', { target, sessionId: id, starred: true, hidden: true });
  await f.request('POST', '/api/prefs', { paused: true, notifications: true });
  assert.deepEqual(f.files.get('prefs.json'), { paused: true, notifications: true, theme: 'auto',
    sessions: { [target + ':' + id]: { starred: true, hidden: true } } });
  f.conclude();
  f.tick(300_000);
  const manual = await f.request('POST', '/api/refresh?reason=manual', {});
  assert.equal(manual.body.targets[target].sessions[0].unread.kind, 'completed');
  assert.equal(f.notices[0].kind, 'completed');
  assert.equal(f.probes.at(-2).includeQuota, true);
  const summary = await f.request('GET', '/api/summary?target=101-codex&sessionId=fixture-session');
  assert.equal(summary.body.messages[0].text, 'safe answer');
  assert.equal(f.reads.length, 1);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread, null);
  await f.app.close();
  assert.equal(f.files.has(runtimeName), false);
});

test('授权的 nudge 记录未完成派发，触发即时与两次补探并继续使用同一份快照', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  assert.equal((await f.request('POST', '/api/nudge', { action: 'send' }, headers)).status, 400);
  const sent = await f.request('POST', '/api/nudge', {
    action: 'send', target, sessionId: id, workspacePath: '/mock', mode: 'queue', beforeTurnId: 'older'
  }, headers);
  assert.equal(sent.status, 202);
  await flush();
  assert.deepEqual(f.probes.find(call => call.host === target).sessionIds, ['fixed', id]);
  assert.ok(f.files.get('state.json').targets[target].sessions[0].tracking);
  const delays = [...f.tasks.values()].map(task => task.delay);
  assert.ok(delays.includes(5000) && delays.includes(15_000));
  for (const delay of [5000, 15_000]) {
    f.tick(delay);
    const [key, task] = [...f.tasks].find(([, job]) => job.delay === delay);
    f.tasks.delete(key);
    task.fn();
    await flush();
  }
  assert.equal(f.probes.filter(call => call.host === target).length, 3);
  assert.equal(f.probes.filter(call => call.includeQuota).length, 2);
  const sampledAt = f.files.get('state.json').sampledAt;
  assert.equal((await f.request('POST', '/api/catalog', {
    sampledAt, targets: { [target]: { reachable: true, sessions: [{ sessionId: 'from fresh list' }] } }
  }, headers)).status, 202);
  assert.equal(f.files.get('state.json').targets[target].catalog.sessions[0].sessionId, 'from fresh list');
  f.files.set(runtimeName, { nudgeToken: 'new instance' });
  await f.app.close();
  assert.equal(f.files.get(runtimeName).nudgeToken, 'new instance');
});

test('单端连续离线单独退避，另一端活动会话仍按 30 秒探测', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.offline.add('win-codex');
  await f.request('POST', '/api/refresh?reason=manual', {});
  await f.request('POST', '/api/refresh?reason=manual', {});
  const previous = f.files.get('state.json');
  assert.equal(previous.intervalMs, 30_000);
  assert.equal(previous.targets['win-codex'].failures, 2);
  assert.equal(previous.targets['win-codex'].retryAt, f.now() + 30_000);
  f.tick(15_000);
  const next = await f.request('POST', '/api/refresh?reason=focus', {});
  assert.equal(next.body.intervalMs, 30_000);
  assert.equal(f.probes.filter(call => call.host === 'win-codex').length, 2);
  assert.equal(f.probes.filter(call => call.host === target).length, 3);
  f.tick(15_000);
  f.offline.delete('win-codex');
  const retry = await f.request('POST', '/api/refresh?reason=focus', {});
  assert.equal(retry.body.targets['win-codex'].failures, 0);
  assert.equal(retry.body.targets['win-codex'].reachable, true);
});

test('打开面板只核验来源端，跳过退避，普通轮询、重复打开与暂停不会反复探测', async t => {
  const f = await fixture(t, {}, 'win-dsh', { mode: 'standalone' });
  f.offline.add(target);
  await f.request('POST', '/api/refresh', {});
  await f.request('POST', '/api/refresh', {});
  f.offline.clear();
  f.probes.length = 0;
  const page = '/api/state?panelOpen=' + target;
  assert.equal((await f.request('GET', page, undefined, { 'X-Sidecar-Token': 'bad' })).status, 401);
  await f.request('GET', '/api/state?panelOpen=not-configured');
  assert.equal(f.probes.length, 0);
  assert.equal((await f.request('GET', page)).body.targets[target].connecting, true);
  await f.request('GET', page);
  const result = (await f.request('GET', '/api/state')).body.targets[target];
  assert.equal(result.reachable, true);
  assert.equal(result.retryAt, null);
  assert.equal(result.connecting, undefined);
  assert.deepEqual(f.probes.map(p => p.host), [target]);
  await f.request('GET', '/api/state?panelOpen=win-dsh');
  assert.deepEqual(f.probes.map(p => p.host), [target, 'win-dsh']);
  await f.request('POST', '/api/prefs', { paused: true });
  f.tick(60_000);
  await f.request('GET', page);
  assert.equal(f.probes.length, 2);
});

test('Windows 新管道触发实际探测，失败不冒充在线，同一信号不反复探测', async t => {
  let hint = null;
  const host = 'win-codex';
  const f = await fixture(t, {}, undefined, { adapterMethods: { [host]: { connectionHint: async () => hint } } });
  const poll = async () => {
    for (const item of f.intervals) await item.fn();
    await flush();
  };
  f.offline.add(host);
  await f.request('POST', '/api/refresh', {});
  await f.request('POST', '/api/refresh', {});
  f.probes.length = 0;
  await poll();
  assert.equal(f.probes.length, 0);
  hint = 'pipe-a';
  await poll();
  assert.equal(f.files.get('state.json').targets[host].reachable, false);
  f.offline.clear();
  await poll();
  assert.equal(f.probes.length, 1);
  hint = 'pipe-b';
  await poll();
  assert.equal(f.files.get('state.json').targets[host].reachable, true);
  assert.deepEqual(f.probes.map(p => p.host), [host, host]);
  await f.app.close();
  assert.equal(f.intervals.size, 0);
});

test('未打开侧栏也会按时重试失败端，暂停时不探测', async t => {
  const f = await fixture(t, {}, '101-dsh');
  const host = '101-dsh';
  f.offline.add(host);
  await f.request('POST', '/api/refresh', {});
  f.probes.length = 0;
  f.tick(15_000);
  f.offline.clear();
  for (const item of f.intervals) await item.fn();
  await flush();
  assert.deepEqual(f.probes.map(p => p.host), [host]);
  assert.equal(f.files.get('state.json').targets[host].reachable, true);
  f.offline.add(host);
  await f.request('POST', '/api/refresh', {});
  await f.request('POST', '/api/prefs', { paused: true });
  f.probes.length = 0;
  f.tick(15_000);
  for (const item of f.intervals) await item.fn();
  assert.equal(f.probes.length, 0);
});

test('Sidecar 只探测配置的 DSH 端，丢弃未配置目标的残留快照并接收新建补探', async t => {
  const configuredDsh = '101-dsh';
  const f = await fixture(t, { 'state.json': { targets: { 'win-dsh': {
    reachable: false, sessions: [{ sessionId: 'old', state: 'offline' }]
  } } } }, configuredDsh);
  const dshRow = { target: configuredDsh, sessionId: 'dsh-fixture', workspacePath: '/mock', state: 'idle' };
  f.extraSessions.push(dshRow);
  const state = (await f.request('POST', '/api/refresh?reason=manual', {})).body;
  assert.deepEqual(Object.keys(state.targets).sort(), ['101-codex', '101-dsh', 'win-codex']);
  assert.deepEqual(state.targets[configuredDsh].catalog.sessions, [dshRow]);
  assert.equal(f.probes.some(call => call.host === 'win-dsh'), false);

  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const result = await f.request('POST', '/api/nudge', {
    target: configuredDsh, action: 'create', sessionId: dshRow.sessionId, workspacePath: dshRow.workspacePath, tracking: true
  }, headers);
  assert.equal(result.status, 202);
  await flush();
  assert.ok(f.files.get('state.json').targets[configuredDsh].sessions[0].tracking);
});

test('手动刷新看板立即复查 Cage 超时审批，普通聚焦保留低频复查', async t => {
  const cage = 'cage-claude';
  const f = await fixture(t, {}, cage);
  const refresh = async reason => {
    const before = f.probes.length;
    const response = await f.request('POST', '/api/refresh?reason=' + reason, {});
    assert.equal(response.status, 200);
    return f.probes.slice(before).find(call => call.host === cage).recheckApprovals;
  };
  assert.equal(await refresh('focus'), false);
  assert.equal(await refresh('manual'), true);
});

test('Claude 额度自动查询间隔 310 秒，手动刷新立即查并等待读数，保留未重置的上次读数', async t => {
  const cage = 'cage-claude';
  let polls = 0;
  let value;
  const f = await fixture(t, {}, cage, { adapterMethods: { [cage]: {
    async rateLimits() {
      polls++;
      if (value instanceof Error) throw value;
      return value;
    },
    heartbeat: async () => ({ sessions: [], catalog: [] })
  } } });
  const get = async () => (await f.request('GET', '/api/state')).body.targets[cage];
  const refresh = async () => (await f.request('POST', '/api/refresh?reason=manual', {})).body.targets[cage];
  const at = new Date(f.now() - 20 * 60000).toISOString();
  value = { observedAt: at, rateLimits: {
    primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: f.now() / 1000 + 350 },
    secondary: { usedPercent: 46, windowDurationMins: 10080, resetsAt: f.now() + 86400000 }
  } };
  const first = await refresh();
  assert.equal(first.rateLimits.windows['5h'].remainingPercent, 72);
  assert.equal(first.rateLimits.windows['5h'].stale, true);
  assert.equal(first.rateLimits.windows['5h'].observedAt, at);
  f.tick(309999);
  await get();
  await f.request('POST', '/api/refresh?reason=action', {});
  assert.equal(polls, 1);
  f.tick(1);
  await get();
  assert.equal(polls, 2);
  value = null;
  const empty = await refresh();
  assert.equal(empty.rateLimits.windows['5h'].remainingPercent, 72);
  assert.equal(empty.quotaError, 'Cage 未提供额度');
  f.tick(40000);
  value = new Error('timeout');
  const failed = await refresh();
  assert.equal(failed.rateLimits.windows['5h'], undefined);
  assert.equal(failed.rateLimits.windows['7d'].remainingPercent, 54);
  assert.equal(failed.rateLimits.windows['7d'].stale, true);
  value = { observedAt: new Date(f.now()).toISOString(), rateLimits: {
    primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: f.now() / 1000 + 18000 }
  } };
  const current = await refresh();
  assert.equal(current.rateLimits.windows['5h'].remainingPercent, 99);
  assert.ok(!current.rateLimits.windows['5h'].stale);
  assert.equal(current.quotaError, null);
  assert.equal(polls, 5);
  value = new BridgeError('CAGE_FORBIDDEN', 'denied');
  assert.equal((await refresh()).rateLimits, null);
});

test('Claude 额度查询未完成时看板照常读取，手动刷新等待同一次查询', async t => {
  const cage = 'cage-claude';
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let polls = 0;
  const f = await fixture(t, {}, cage, { adapterMethods: { [cage]: {
    rateLimits() { polls++; return pending.promise; },
    async heartbeat() { started.resolve(); return { sessions: [], catalog: [] }; }
  } } });
  const get = async () => (await f.request('GET', '/api/state')).body.targets[cage];
  assert.equal((await get()).quotaError, '正在读取 Cage 额度');
  const manual = f.request('POST', '/api/refresh?reason=manual', {});
  await started.promise;
  assert.equal((await get()).rateLimits, null);
  pending.resolve({ rateLimits: { primary: { usedPercent: 26, windowDurationMins: 300 } } });
  assert.equal((await manual).body.targets[cage].rateLimits.windows['5h'].remainingPercent, 74);
  assert.equal(polls, 1);
});

test('Sidecar 对 Cage 显示待解锁、放行空会话新建并传递上次审批状态', async t => {
  const cage = 'cage-claude';
  const samples = [];
  let locked = true;
  const workspace = '/home/jay/cage/projects/myWork';
  const row = { target: cage, sessionId: 'cage-fixture', workspacePath: workspace, state: 'waiting_approval',
    activeTurnId: 'cage-turn', latestTurn: { id: 'cage-turn', status: 'inProgress' }, approval: { tool: 'Bash', preview: true } };
  const f = await fixture(t, {}, cage, { adapterMethods: { [cage]: {
    async heartbeat(options) {
      samples.push(options);
      if (locked) throw new BridgeError('CAGE_LOCKED', 'fixture locked');
      return { sessions: [row], catalog: [row] };
    },
    async projects() { return [{ path: workspace }]; },
    async create({ prompt, workspacePath, title }) {
      assert.equal(prompt, undefined);
      return { result: 'created', target: cage, sessionId: row.sessionId, workspacePath, title };
    }
  } } });
  const first = await f.request('POST', '/api/refresh?reason=manual', {});
  assert.equal(first.body.targets[cage].reachable, false);
  assert.equal(first.body.targets[cage].error.code, 'CAGE_LOCKED');
  locked = false;
  await f.request('POST', '/api/refresh?reason=manual', {});
  const second = await f.request('POST', '/api/refresh?reason=manual', {});
  assert.equal(second.body.targets[cage].sessions[0].state, 'waiting_approval');
  assert.equal(samples.at(-1).previousSessions[0].approval.tool, 'Bash');
  const projects = (await f.request('GET', '/api/projects?target=' + cage)).body;
  assert.equal(projects.supportsModel, false);
  assert.equal(projects.requiresPrompt, false);
  assert.equal(projects.projects[0].path, workspace);
  const created = await f.request('POST', '/api/create', { target: cage, title: '独立会话', workspacePath: workspace });
  assert.equal(created.status, 200);
  assert.equal(created.body.created.sessionId, row.sessionId);
});


const autoReadKey = target + ':' + id;
const autoReadSetting = (f, values) => f.request('POST', '/api/prefs', { target, sessionId: id, ...values });
const autoReadPref = f => f.files.get('prefs.json')?.sessions[autoReadKey];
test('AGY 从 MCP 入队时绑定唯一运行对话，窗口切换和重启都不改变回推地址', async t => {
  let running = [{ conversationId: 'first', projectId: 'original', title: '原来的窗口' }];
  let busy = true;
  const options = { lookupRunning: async () => running, adapterMethods: { [target]: {
    send: async () => busy ? { result: 'not_sent', reason: 'queue_waiting_for_idle' } : { result: 'accepted', turnId: lastTurn }
  } } };
  const f = await fixture(t, {}, undefined, options);
  const invoke = createToolInvoker({}, { env: {}, queueDispatch: async data =>
    (await f.request('POST', '/api/dispatch-queue', data, { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken })).body });
  const receipt = await invoke('bridge_send', { target, sessionId: id, expectedWorkspace: '/mock',
    prompt: '测试', operationId: 'agy-busy', autoReadOnFinish: true });
  assert.equal(receipt.result, 'queued');
  assert.equal(receipt.returnToOrigin, 'pending');
  running = [{ conversationId: 'later' }];
  busy = false;
  const next = await fixture(t, Object.fromEntries(f.files), undefined, options);
  await probe(next);
  assert.equal(autoReadPref(next).mainSession.sessionId, 'first');
  next.conclude();
  await probe(next);
  await probe(next);
  assert.equal(next.wakes.length, 1);
  assert.equal(next.wakes[0][0], 'first');
  assert.equal(next.wakes[0][2].projectId, 'original');
});

test('AGY 派单报告实际绑定状态，不能从多个候选、旧窗口、独立进程和 Cage 猜测回推地址', async t => {
  let running = [{ conversationId: 'a', projectId: 'one' }, { conversationId: 'b', projectId: 'two' }];
  const f = await fixture(t, {}, undefined, {
    lookupRunning: async () => running, adapterMethods: { [target]: {
      send: async input => ({ result: 'accepted', turnId: input.operationId }),
      create: async () => ({ result: 'created', target, sessionId: 'temporary', workspacePath: '/mock' })
    } }
  });
  await f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': 'a' });
  const post = async (path, data) => (await f.request('POST', path, data,
    { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken })).body;
  const client = options => createToolInvoker({}, { env: {}, post, dispatchClock: () => { f.tick(1); return f.now(); },
    queueDispatch: data => post('/api/dispatch-queue', data), ...options });
  const send = (options, args) => client(options)('bridge_send', { target, sessionId: id,
    expectedWorkspace: '/mock', operationId: randomUUID(), prompt: '任务', ...args });
  assert.equal((await send({ env: { ANTIGRAVITY_CONVERSATION_ID: 'explicit' } })).returnToOrigin, 'registered');
  assert.equal(autoReadPref(f).mainSession.sessionId, 'explicit');
  assert.equal((await send({ env: { ANTIGRAVITY_PROJECT_ID: 'two' } })).returnToOrigin, 'registered');
  assert.equal(autoReadPref(f).mainSession.sessionId, 'b');
  for (const rows of [running, [], null]) {
    running = rows;
    const result = await send();
    assert.equal(result.result, 'accepted');
    assert.equal(result.returnToOrigin, 'unavailable');
    assert.match(result.returnMessage, /bridge_read/);
    assert.equal(autoReadPref(f).mainSession, null);
  }
  running = [{ conversationId: 'unique' }];
  const host = { ANTIGRAVITY_CONVERSATION_ID: 'stale' };
  assert.equal((await send({ autoWake: false, env: host })).returnToOrigin, undefined);
  assert.equal(autoReadPref(f).mainSession, null);
  assert.equal((await send({ cageOrigin: null, autoWake: false, env: host })).returnToOrigin, 'unavailable');
  assert.equal(autoReadPref(f).mainSession, null);
  assert.equal((await send({}, { autoReadOnFinish: false })).returnToOrigin, undefined);
  assert.equal(autoReadPref(f).mainSession.returnEnabled, false);
  const made = await client()('bridge_create', { target, temporary: true, workspacePath: '/mock', prompt: '任务' });
  assert.equal(made.returnToOrigin, 'registered');
  assert.equal(f.files.get('prefs.json').sessions[target + ':temporary'].mainSession.sessionId, 'unique');
});

test('AGY 原生创建和队列不可用时的直接派单，只有实际登记回推后才报告成功', async t => {
  let running = [{ conversationId: 'source' }];
  const f = await fixture(t, {}, undefined, { lookupRunning: async () => running });
  const post = async (path, data) => (await f.request('POST', path, data,
    { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken })).body;
  const invoke = createToolInvoker({ [target]: {
    create: async () => ({ result: 'created', sessionId: id, workspacePath: '/mock', promptDelivery: { result: 'accepted', turnId: lastTurn } }),
    send: async () => ({ result: 'accepted', turnId: 'direct' })
  } }, { env: {}, post, queueDispatch: async () => undefined });
  const created = await invoke('bridge_create', { target, workspacePath: '/mock', prompt: '新任务' });
  assert.equal(created.returnToOrigin, 'registered');
  assert.equal(autoReadPref(f).mainSession.sessionId, 'source');
  running = [];
  const sent = await invoke('bridge_send', { target, sessionId: id, expectedWorkspace: '/mock', prompt: '后续任务' });
  assert.equal(sent.result, 'accepted');
  assert.equal(sent.returnToOrigin, 'unavailable');
  assert.match(sent.returnMessage, /bridge_read/);
});

for (const stop of ['正常完成', '用户明确停工', '主会话中断', '只暂停一项']) {
  test('同一主会话积压七份回执，排除五份已读，只处理两份未读答卷 · ' + stop, async t => {
    const desktopSource = { target: 'win-codex', sessionId: randomUUID() };
    const owner = { ...desktopSource, workspacePath: 'E:/test', state: 'active', activeTurnId: 'origin' };
    const answers = ['第一份', '第二份', '第三份', '- 要工单：请老板批准一次最小数量的占用，不去补工单查询工具。',
      '- 造批是否占用生产订单；若占用，先请老板批准。', '未读甲', '未读乙'];
    const messages = answers.map((text, i) => (i === 3 || i === 4 ? [text] : ['进度', '阶段性结论', text])
      .map(text => ({ role: 'assistant', phase: 'final_answer', turnId: 'work-' + i, text })));
    const received = [];
    const options = { mode: 'standalone', adapterMethods: {
      'win-codex': {
        status: async () => owner,
        read: async () => ({ ...owner, messages: [
          { role: 'user', turnId: 'origin', text: stop === '用户明确停工' ? '算了，停掉马克所有的活儿，你手上的也停掉'
            : stop === '只暂停一项' ? '先暂停一项' : '继续' },
          { role: 'assistant', phase: 'final_answer', turnId: 'origin', text: '老板，全部停下了。\n不再派单。' }
        ] }),
        send: async input => {
          if (owner.state === 'active') return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
          received.push(input);
          return { result: 'accepted' };
        }
      },
      [target]: {
        send: async input => ({ result: 'accepted', turnId: 'work-' + input.prompt }),
        read: async (_, { turnId }) => ({ target, sessionId: id, workspacePath: '/mock',
          messages: turnId ? messages.find(group => group[0].turnId === turnId)
            : [...messages.slice(0, 5).map(group => group.at(-1)), messages[5][1]] })
      }
    } };
    const f = await fixture(t, {}, undefined, options);
    for (let i = 0; i < answers.length; i++) {
      const dispatch = await f.request('POST', '/api/dispatch-queue', { target, sessionId: id,
        operationId: 'dispatch-' + i, expectedWorkspace: '/mock', desktopSource, prompt: String(i), gitSummary: false });
      assert.equal(dispatch.body.result, 'accepted');
      f.observe('idle', 'work-' + i, 'completed');
      await probe(f);
    }
    assert.equal(received.length, 0);
    const read = await f.request('POST', '/api/desktop-read', { name: 'bridge_read',
      arguments: { target, sessionId: id }, desktopSource });
    assert.equal(read.status, 200);
    await flush();
    assert.equal(autoReadPref(f).desktopReads?.length, 6);
    Object.assign(owner, { state: 'idle', activeTurnId: null,
      latestTurn: { id: 'origin', status: stop === '主会话中断' ? 'interrupted' : 'completed' } });
    const next = await fixture(t, Object.fromEntries(f.files), undefined, options);
    next.observe('idle', 'work-6', 'completed');
    assert.equal(autoReadPref(next).desktopReads?.length, 6);
    for (let i = 0; i < 4; i++) await probe(next);
    const jobs = next.files.get('dispatch-queue.json').jobs.filter(row => row.notice.desktopReturn);
    assert.equal(jobs.length, 7);
    assert.ok(jobs.every(row => row.status === 'done' && !row.input));
    assert.deepEqual(jobs.map(row => [row.notice.receipt.dispatchId, autoReadPref(f).desktopReads?.includes(row.notice.receipt.key)]),
      answers.map((_, i) => ['dispatch-' + i, i < 5]));
    assert.deepEqual(jobs.slice(0, 5).map(row => row.result.result), Array(5).fill('handled'));
    if (stop === '用户明确停工' || stop === '主会话中断') {
      assert.equal(received.length, 0);
      assert.ok(jobs.slice(5).every(row => row.result.reason === 'origin_stopped'));
    } else {
      assert.equal(received.length, 1);
      assert.match(received[0].prompt, /合并派单回执.*dispatch-5.*未读甲.*dispatch-6.*未读乙/s);
      assert.doesNotMatch(received[0].prompt, /请老板批准|进度|阶段性结论|第一份/);
    }
  });
}

test('执行轮次中断已受理后，只归档该轮迟到的普通成功结果，其他结果和新任务仍回推', async t => {
  const desktopSource = { target: 'win-codex', sessionId: randomUUID() };
  const received = [];
  let current, outcome;
  const f = await fixture(t, {}, undefined, { mode: 'standalone', adapterMethods: {
    'win-codex': {
      status: async () => ({ ...desktopSource, workspacePath: 'E:/test', state: 'active' }),
      send: async input => { received.push(input.prompt); return { result: 'accepted' }; }
    },
    [target]: {
      openDaemon: assert.fail,
      status: async () => ({ target, sessionId: id, state: 'active', workspacePath: '/mock', activeTurnId: current }),
      send: async () => ({ result: 'accepted', turnId: current }),
      interrupt: async () => ({ result: outcome, turnId: current }),
      read: async (_, { turnId }) => ({ target, sessionId: id, workspacePath: '/mock',
        messages: [{ role: 'assistant', phase: 'final_answer', turnId, text: turnId === 'decision' ? '请老板批准本次发布' : '处理完成' }] })
    }
  } });
  const base = { target, sessionId: id, expectedWorkspace: '/mock', desktopSource };
  for (const key of ['late', 'decision', 'failed', 'interrupted', 'unconfirmed', 'new']) {
    current = key;
    const sent = await f.request('POST', '/api/dispatch-queue', { ...base, operationId: key, prompt: '测试' });
    assert.equal(sent.body.result, 'accepted');
    if (key !== 'new') {
      outcome = key === 'unconfirmed' ? 'unknown' : 'accepted';
      const result = await f.request('POST', '/api/turn-control', { ...base, action: 'interrupt',
        expectedTurnId: key, operationId: 'interrupt-' + key });
      assert.equal(result.body.result, outcome);
    }
    f.observe('idle', key, ['failed', 'interrupted'].includes(key) ? key : 'completed');
    await probe(f);
  }
  assert.deepEqual(received.map(prompt => prompt.match(/turnId: (\w+)/)[1]), ['decision', 'failed', 'interrupted', 'unconfirmed', 'new']);
  assert.equal(autoReadPref(f).returnHistory.length, 6);
});

for (const scenario of ['先读', '排队后读', '未读', '待决策', '失败', '业务用语', '执行失败', '明确请示', '决策标题', '引用', '条件后请示']) {
  test('普通回执只认派单主会话完整读到的同轮最终答复 ' + scenario, async t => {
    const desktopSource = { target: 'win-codex', sessionId: randomUUID() };
    const received = [];
    let busy = true, workspacePath = 'E:/test';
    const samples = {
      待决策: '已完成，待**老板**决定是否发布',
      失败: '核验失败、未执行',
      业务用语: '我判断需确认现场满足该恢复段前提。测试题：审批失败后如何处理？未执行真实交易。',
      明确请示: '测试已完成。请老板确认是否发布。',
      引用: '> 请老板批准这次发布\n文案示例 `请老板批准`。\n如果后续要发布，请老板批准。',
      条件后请示: '若发布，先请老板批准。现在请老板确认是否合并。',
      决策标题: '测试已完成。\n## 待决策事项\n选择 A 或 B'
    };
    const final = { role: 'assistant', phase: 'final_answer', turnId: lastTurn, text: samples[scenario] ?? '结果已提交' };
    let visible = final;
    const f = await fixture(t, {}, undefined, { mode: 'standalone', adapterMethods: {
      'win-codex': {
        status: async sessionId => ({ target: 'win-codex', sessionId, workspacePath, state: 'active' }),
        send: async input => {
          if (busy) return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
          received.push(input);
          return { result: 'accepted' };
        }
      },
      [target]: {
        send: async () => ({ result: 'accepted', turnId: lastTurn }),
        read: async (_, options) => ({ target, sessionId: id, workspacePath: '/mock',
          messages: [options.turnId ? final : visible] })
      }
    } });
    const dispatch = await f.request('POST', '/api/dispatch-queue', { target, sessionId: id,
      operationId: randomUUID(), expectedWorkspace: '/mock', desktopSource, prompt: '测试' });
    assert.equal(dispatch.status, 200);
    const read = async (changes = {}, reader = desktopSource) => {
      visible = { ...final, ...changes };
      const result = await f.request('POST', '/api/desktop-read', { name: 'bridge_read',
        arguments: { target, sessionId: id }, desktopSource: reader });
      assert.equal(result.status, 200);
    };
    await probe(f);
    if (scenario === '先读') await read();
    if (scenario === '执行失败') f.observe('idle', lastTurn, 'failed');
    else f.conclude();
    await probe(f);
    if (scenario === '未读') {
      await read({}, { ...desktopSource, sessionId: randomUUID() });
      await read({ truncated: true });
      await read({ offset: 1 });
      await read({ phase: 'commentary' });
      await read({ turnId: 'previous' });
      await read({ text: '旧版答复' });
      workspacePath = 'E:/other';
      await read();
    } else if (scenario !== '先读') await read();
    busy = false;
    await probe(f);
    await probe(f);
    const handled = ['先读', '排队后读', '业务用语', '引用'].includes(scenario);
    assert.equal(received.length, handled ? 0 : 1);
    const job = f.files.get('dispatch-queue.json').jobs.find(row => row.notice?.desktopReturn);
    assert.equal(job.result.result, handled ? 'handled' : 'accepted');
    if (!handled && scenario !== '未读') assert.equal(job.notice.receipt, undefined);
  });
}

for (const scenario of ['已读答卷', '只读进度', '截断答卷', '待拍板']) {
  test('DSH 同轮四条进度和答卷均标记为最终答复 ' + scenario, async t => {
    const desktopSource = { target: 'win-codex', sessionId: randomUUID() };
    const dsh = '101-dsh';
    const row = { target: dsh, sessionId: 'session-test', workspacePath: '/mock', state: 'idle',
      latestTurn: { id: '4', status: 'completed' } };
    const messages = ['核对版本', '开始预览', '工具结果已取齐', '已确认两条对照候选',
      scenario === '待拍板' ? '需要您拍板选择哪个版本。' : '工具决策/分支，10 道业务判断全部正确。']
      .map(text => ({ role: 'assistant', phase: 'final_answer', turnId: '4', text }));
    const received = [];
    let busy = true;
    const f = await fixture(t, {}, dsh, { mode: 'standalone', adapterMethods: {
      'win-codex': {
        status: async () => ({ ...desktopSource, workspacePath: 'E:/test', state: 'active' }),
        send: async input => {
          if (busy) return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
          received.push(input);
          return { result: 'accepted' };
        }
      },
      [dsh]: {
        send: async () => ({ result: 'accepted', turnId: '4' }),
        read: async (_, options) => {
          if (options.turnId) return { ...row, messages };
          const visible = scenario === '只读进度' ? messages.slice(0, -1) : messages.slice(-1);
          if (scenario === '截断答卷') return { ...row, messages: [{ ...visible[0], truncated: true }] };
          return { ...row, messages: visible };
        }
      }
    } });
    f.extraSessions.push(row);
    const result = await f.request('POST', '/api/dispatch-queue', { target: dsh, sessionId: row.sessionId,
      operationId: randomUUID(), expectedWorkspace: row.workspacePath, desktopSource, prompt: '独立验证' });
    assert.equal(result.status, 200);
    await probe(f);
    const answer = await f.request('POST', '/api/desktop-read', { name: 'bridge_read',
      arguments: { target: dsh, sessionId: row.sessionId }, desktopSource });
    assert.equal(answer.status, 200);
    busy = false;
    await probe(f);
    await probe(f);
    const job = f.files.get('dispatch-queue.json').jobs.find(item => item.notice?.desktopReturn);
    assert.equal(job.result.result, scenario === '已读答卷' ? 'handled' : 'accepted');
    assert.equal(received.length, scenario === '已读答卷' ? 0 : 1);
    if (scenario === '待拍板') assert.equal(job.notice.receipt, undefined);
  });
}

async function probe(f) {
  const result = await f.request('POST', '/api/refresh?reason=manual', {});
  assert.equal(result.status, 200);
  assert.ok(!result.body.error);
  await flush();
  return result.body;
}

test('原生会话与历史手动回推偏好不触发自动投递或额外轮询', async t => {
  const f = await fixture(t);
  await probe(f);
  f.conclude();
  await probe(f);
  assert.equal(f.reads.length, 0);
  assert.equal(f.wakes.length, 0);
  assert.equal(autoReadPref(f), undefined);

  const catalog = { target, sessionId: 'auto-read-only', workspacePath: '/mock', state: 'idle' };
  f.extraSessions.push(catalog);
  await f.request('POST', '/api/prefs', { target, sessionId: catalog.sessionId, autoRead: true, conversationId: 'sandbox_chat' });
  await probe(f);
  assert.ok(!f.probes.filter(call => call.host === target).at(-1).sessionIds.includes(catalog.sessionId));
  await f.request('POST', '/api/prefs', { target, sessionId: catalog.sessionId, hidden: true });
  await probe(f);
  assert.ok(!f.probes.filter(call => call.host === target).at(-1).sessionIds.includes(catalog.sessionId));
});

test('其他窗口的后台状态轮询不抢占或续期活跃对话，前台状态和偏好请求仍可报到', async t => {
  const f = await fixture(t, {}, undefined, { env: { ANTIGRAVITY_CONVERSATION_ID: 'env_chat' } });
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const checkIn = (conversationId, extra = {}) =>
    f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': conversationId, ...extra });
  const checkPair = async (sessionId, expected) => {
    const response = await f.request('POST', '/api/nudge', { target, sessionId, action: 'create', tracking: true }, headers);
    assert.equal(response.status, 202);
    assert.equal(f.files.get('prefs.json').sessions[target + ':' + sessionId].mainSession.sessionId, expected);
  };
  assert.equal((await checkIn('chat_a')).status, 200);
  f.tick(10 * 60_000 - 1);
  const background = { 'X-Agy-Background-Poll': '1' };
  assert.equal((await checkIn('chat_b', background)).status, 200);
  await checkPair('after-background', 'chat_a');
  f.tick(1);
  await checkPair('expired', 'env_chat');
  assert.equal((await checkIn('chat_b')).status, 200);
  await checkPair('after-foreground', 'chat_b');
  const preferences = await f.request('POST', '/api/prefs', { theme: 'auto' },
    { 'X-Agy-Conversation-Id': 'chat_c', ...background });
  assert.equal(preferences.status, 200);
  await checkPair('after-preferences', 'chat_c');
});

test('同一活跃窗口的后台轮询超过十分钟仍可续期，其他窗口不能覆盖对话或项目', async t => {
  const f = await fixture(t, {}, undefined, { env: { ANTIGRAVITY_CONVERSATION_ID: 'env_chat' } });
  const checkIn = (id, headers) => f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': id, ...headers });
  const background = { 'X-Agy-Background-Poll': '1' };
  await checkIn('chat_a');
  for (let index = 0; index < 4; index++) {
    f.tick(4 * 60_000);
    await checkIn('chat_a', { ...background, ...(index === 0 && { 'X-Agy-Project-Id': 'project_a' }) });
    await checkIn('chat_b', { ...background, 'X-Agy-Project-Id': 'project_b' });
  }
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const created = await f.request('POST', '/api/nudge', { action: 'create', target, sessionId: 'new-fixture', tracking: true,
    autoReadOnFinish: true }, headers);
  assert.equal(created.status, 202);
  const pair = f.files.get('prefs.json').sessions[target + ':new-fixture'];
  assert.equal(pair.mainSession.sessionId, 'chat_a');
  assert.equal(pair.mainSession.projectId, 'project_a');
});

test('加载一次性清理历史手动偏好，保留星标、隐藏和已证实的主会话', async t => {
  const saved = { controllerId: 'cage:legacy', notifications: true, theme: 'dark', sessions: {
    [autoReadKey]: { pairedConversationId: 'legacy', pairLabel: 'old', autoRead: true,
      autoReadError: '过期错误', starred: true, hidden: false,
      mainSession: { target: 'antigravity', sessionId: 'actual', dispatchId: 'actual-op' } }
  } };
  const f = await fixture(t, { 'prefs.json': saved });
  const cleaned = (await f.request('GET', '/api/state')).body.prefs;
  assert.deepEqual(f.files.get('prefs.json'), cleaned);
  assert.equal(cleaned.theme, 'dark');
  assert.equal(cleaned.notifications, true);
  assert.equal(cleaned.controllerId, undefined);
  assert.deepEqual(cleaned.sessions[autoReadKey], {
    starred: true, hidden: false, mainSession: saved.sessions[autoReadKey].mainSession
  });
  for (const request of [{ selectedController: 'cage:legacy' }, { target, sessionId: id, pairCurrent: true },
    { target, sessionId: id, autoRead: true }]) {
    assert.equal((await f.request('POST', '/api/prefs', request)).status, 400);
  }
});

test('Sidecar 主题默认跟随系统，接受单独和组合保存并拒绝非法值', async t => {
  const f = await fixture(t, { 'prefs.json': { theme: 'invalid', sessions: {}, paused: true } });
  assert.equal((await f.request('GET', '/api/state')).body.prefs.theme, 'auto');
  assert.equal((await f.request('POST', '/api/prefs', {})).status, 400);
  for (const theme of ['sepia', null, 5]) {
    const result = await f.request('POST', '/api/prefs', { theme, paused: false });
    assert.deepEqual([result.status, result.body], [400, { error: 'invalid_preferences' }]);
    assert.equal((await f.request('GET', '/api/state')).body.prefs.paused, true);
  }
  assert.equal((await f.request('POST', '/api/prefs', { theme: 'dark' })).body.prefs.theme, 'dark');
  assert.equal(f.files.get('prefs.json').theme, 'dark');
  const light = await f.request('POST', '/api/prefs', { theme: 'light', paused: false, notifications: true });
  assert.deepEqual(light.body.prefs, { theme: 'light', paused: false, notifications: true, sessions: {} });
  const auto = await autoReadSetting(f, { theme: 'auto', starred: true });
  assert.equal(auto.body.prefs.theme, 'auto');
  assert.equal(f.files.get('prefs.json').sessions[autoReadKey].starred, true);
});

test('ConversationService 标题只读查询限制为本机，优先 annotations 后回退 summary', async () => {
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4555', ANTIGRAVITY_CSRF_TOKEN: 'mock-csrf' };
  const query = async payload => readConversationTitle('fixture_chat', { env, fetch: async (url, options) => {
    assert.equal(url.href, 'http://127.0.0.1:4555/product.v1.ConversationService/GetConversation');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Connect-Protocol-Version'], '1');
    assert.equal(options.headers['x-antigravity-csrf-token'], env.ANTIGRAVITY_CSRF_TOKEN);
    assert.equal(options.redirect, 'error');
    assert.equal(options.signal.aborted, false);
    assert.deepEqual(JSON.parse(options.body), { conversationId: 'fixture_chat' });
    return Response.json(payload);
  } });
  assert.equal(await query({ conversation: { annotations: { title: 'Example \u202e title' }, state: { summary: 'Fallback' } } }), 'Example title');
  assert.equal(await query({ state: { summary: 'Summary' } }), 'Summary');
  assert.equal(await query({ annotations: { title: 'Title mock-csrf' } }), 'Title [已遮盖]');
  assert.equal(await readConversationTitle('fixture_chat', {
    env, fetch: async () => { throw new Error('mock-csrf'); }
  }), null);
  const forbidden = () => assert.fail('read-only title request must not run');
  assert.equal(await readConversationTitle('fixture_chat', { env: {}, fetch: forbidden }), null);
  assert.equal(await readConversationTitle('fixture_chat', { env: { ...env, ANTIGRAVITY_LS_ADDRESS: 'example.invalid:4555' },
    fetch: forbidden }), null);
});

test('ConversationService 返回脱敏标题和毫秒创建时间，也接受缺失或无效时间', async () => {
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4555', ANTIGRAVITY_CSRF_TOKEN: 'fixture-csrf' };
  const query = payload => readConversationInfo('fixture_chat', { env, fetch: async () => Response.json(payload) });
  const iso = '2026-11-29T06:30:04.123Z';
  const millis = Date.parse(iso);
  const conversation = { annotations: { title: 'Conversation fixture-csrf' }, metadata: { createTime: iso } };
  assert.deepEqual(await query({ conversation }), { title: 'Conversation [已遮盖]', createTime: millis });
  const proto = { seconds: String(Math.floor(millis / 1000)), nanos: (millis % 1000) * 1e6 };
  assert.deepEqual(await query({ metadata: { createTime: proto } }), { title: null, createTime: millis });
  assert.deepEqual(await query({ metadata: { createTime: 'invalid' } }), { title: null, createTime: null });
  assert.equal(await readConversationInfo('fixture_chat', { env, fetch: async () => new Response(null, { status: 404 }) }), null);
});

test('ListConversations 只读查询仅保留运行中的对话，脱敏，并在异常时静默降级', async () => {
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4555', ANTIGRAVITY_CSRF_TOKEN: 'fixture-csrf' };
  const query = payload => listRunningConversations({ env, fetch: async (url, options) => {
    assert.equal(url.href, 'http://127.0.0.1:4555/product.v1.ConversationService/ListConversations');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.signal.aborted, false);
    assert.equal(options.headers['Connect-Protocol-Version'], '1');
    assert.equal(options.headers['x-antigravity-csrf-token'], env.ANTIGRAVITY_CSRF_TOKEN);
    assert.deepEqual(JSON.parse(options.body), { pageSize: 20, includeArchived: false });
    return Response.json(payload);
  } });
  const running = { runState: 'RUN_STATE_RUNNING' };
  assert.deepEqual(await query({ conversations: [
    { conversationId: 'active_chat', projectId: 'active_project', state: running, annotations: { title: '标题 fixture-csrf' } },
    { metadata: { id: 'nested_chat', projectId: 'nested_project' }, state: { ...running, summary: '备用标题' } },
    { conversationId: 'idle_chat', state: { runState: 'RUN_STATE_IDLE' } },
    { conversationId: 'missing_state' }
  ] }), [
    { conversationId: 'active_chat', projectId: 'active_project', title: '标题 [已遮盖]' },
    { conversationId: 'nested_chat', projectId: 'nested_project', title: '备用标题' }
  ]);
  assert.deepEqual(await query({ conversations: [] }), []);
  assert.equal(await query({}), null);
  assert.equal(await query({ conversations: [{ conversationId: '--invalid', state: running }] }), null);
  assert.equal(await listRunningConversations({ env, fetch: async () => new Response(null, { status: 404 }) }), null);
  assert.equal(await listRunningConversations({ env, fetch: async () => { throw new Error('fixture lookup failed'); } }), null);
  let requests = 0;
  const fetch = async () => { requests++; };
  assert.equal(await listRunningConversations({ env: {}, fetch }), null);
  assert.equal(await listRunningConversations({ env: { ...env, ANTIGRAVITY_LS_ADDRESS: 'example.invalid:4555' }, fetch }), null);
  assert.equal(requests, 0);
});

function cardFixture(state = {}) {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const controls = readFileSync(new URL('../src/sidecar/interface.js', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('  function discussionFromSession('), html.indexOf('  function sessionDrawer('));
  const labelsCode = html.slice(html.indexOf('  const labels ='), html.indexOf('  const byId ='));
  const el = (tag, className, text) => ({
    tag, className, text, children: [], append(...nodes) { this.children.push(...nodes); }, setAttribute() {}, addEventListener() {}
  });
  let current = 'antigravity:chat_a';
  const { card, groupSessions } = new Function('el', 'currentConversation', 'button', 'createOption', 'summaries',
    'drawers', 'draftPairs', 'hostConversation', 'state', 'dashboardMode', 'desktopMode', 'desktopSource',
    controls + '\n' + labelsCode + code + '\nreturn { card, groupSessions };')(
    el, () => current, () => el('button'), () => el('option'), new Map(), new Set(), new Map(),
    () => current.slice('antigravity:'.length), state, () => false, false, null
  );
  return { html, card, groupSessions, current: () => current, switchConversation: id => { current = 'antigravity:' + id; } };
}

test('切换当前窗口时卡片高亮与置顶随之切换，仅看当前对话仍可配合搜索', () => {
  const { html, card, groupSessions, current, switchConversation } = cardFixture();
  const first = { target, sessionId: 'a', title: 'Alpha', state: 'idle' };
  const second = { target, sessionId: 'b', title: 'Beta', state: 'waiting_approval' };
  const prefs = {
    [target + ':a']: { mainSession: { target: 'antigravity', sessionId: 'chat_a', title: 'Alpha label' } },
    [target + ':b']: { mainSession: { target: 'antigravity', sessionId: 'chat_b', title: 'Beta title' } }
  };
  const info = { sessions: [second], catalog: { sessions: [first] } };
  const group = (query, onlyCurrent) => groupSessions(info, row => prefs[target + ':' + row.sessionId], query, current(), onlyCurrent);
  assert.deepEqual(group().visible.map(row => row.sessionId), ['a', 'b']);
  const currentCard = card(first, true, prefs);
  assert.match(currentCard.className, /current-pair/);
  assert.equal(currentCard.children[1].children[0].text, '主会话：吉米尼 · Alpha label');
  assert.equal(card(second, true, prefs).children[1].children[0].text, '主会话：吉米尼 · Beta title');
  assert.deepEqual(group('', true).visible.map(row => row.sessionId), ['a']);
  assert.equal(group('beta', true).matched, 0);
  switchConversation('chat_b');
  assert.deepEqual(group('', true).visible.map(row => row.sessionId), ['b']);
  assert.match(card(second, true, prefs).className, /current-pair/);
  assert.match(html, /id="current-only"[^>]*>仅看当前对话/);
});

test('指挥中心图标在插件清单、安装文件、favicon 和顶栏中保持同源', () => {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const logo = read('logo.svg').trim();
  const compact = svg => svg.replace(/>\s+</g, '><');
  assert.match(logo, /viewBox="0 0 32 32".*#4f7dff/);
  const plugin = JSON.parse(read('plugin.json'));
  assert.equal(plugin.logo, 'logo.svg');
  assert.equal(plugin.name, 'agent-native-bridge');
  assert.equal(plugin.displayName, 'Agent指挥中心');
  assert.match(read('src/sidecar/server.mjs'), /ShowBalloonTip\(4500, "Agent指挥中心",/);
  assert.match(read('scripts/install.ps1'), /bin\/install\.mjs/);
  assert.match(read('bin/install.mjs'), /const files = \[[^\r\n]+'logo\.svg'/);
  const html = read('src/sidecar/ui.html');
  const favicon = html.match(/rel="icon"[^>]+href="data:image\/svg\+xml,([^"]+)"/);
  assert.ok(favicon);
  assert.equal(decodeURIComponent(favicon[1]), compact(logo));
  for (const page of [html, read('src/sidecar/discussion.html')]) {
    const brand = page.match(/class="cc-brand">(<svg.*?<\/svg>)/)?.[1];
    assert.equal(brand, logo.replace(' xmlns="http://www.w3.org/2000/svg"', ''));
  }
  assert.doesNotMatch(html, /\binnerHTML\b|<script[^>]+src=/);
});

function testNode(tag) {
  let ownText = '';
  const classes = new Set();
  return {
    tag, hidden: false, value: '', children: [], events: {}, attributes: {},
    style: { setProperty(name, value) { this[name] = value; } },
    classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); }, contains: name => classes.has(name) },
    set textContent(text) { ownText = text; this.children.length = 0; },
    get textContent() { return ownText + this.children.map(child => child.textContent).join(''); },
    append(...nodes) { this.children.push(...nodes); for (const node of nodes) if (typeof node === 'object') node.parentElement = this; },
    closest() { return null; }, remove() {},
    replaceChildren(...nodes) { this.children.splice(0, this.children.length, ...nodes); },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, handler) { this.events[name] = handler; },
    focus() {}, after() {}, removeAttribute(key) { delete this.attributes[key]; },
    querySelector() { return null; }, contains() { return false; }, dataset: {},
    set innerHTML(_) { assert.fail('Sidecar must use DOM nodes'); }
  };
}

import { interfacePages } from '../src/sidecar/interface.mjs';
const pages = await interfacePages();

async function panelFixture(snapshot, conversationId, { systemDark = false, cachedTheme, saveTheme = async () => true,
  summary, clipboard, focused = true, now = Date.now, createRoute, prefsRoute, savedDrafts, locationSearch = '',
  projectId, grouped = true, dashboardToken = '', requestOverride, webView = false, hash = '', parent, native } = {}) {
  const html = pages.dashboard;
  const ids = ['views','view-list','view-title','album','filters','filter','session-info','group-mode','board','sync-status', 'synced', 'usage', 'refresh', 'pause', 'reset-cage-quota', 'notifications', 'theme-toggle', 'current-only',
    'target-tabs', 'controller', 'outside-approvals', 'feedback', 'targets', 'search', 'clear-search', 'new-session', 'create-panel',
    'create-kind', 'create-note', 'cc-version', 'cc-build-info', 'cc-update-note', 'cc-reload',
    'create-target', 'create-thinking', 'create-model', 'create-workspace', 'create-workspace-input', 'create-title', 'create-prompt',
    'create-submit', 'create-cancel', 'desktop-source', 'direct-message'];
  const nodes = new Map(ids.map(id => [id, testNode(id)]));
  const get = id => id.startsWith('icon-') ? { content: { cloneNode: () => testNode('svg') } } : nodes.get(id);
  get('create-panel').hidden = true;
  const direct = get('direct-message');
  direct.showModal = () => { direct.open = true; };
  direct.close = () => { direct.open = false; };
  const requests = [];
  const storage = new Map(cachedTheme ? [['agent-native-bridge.theme', cachedTheme]] : []);
  storage.set('agent-native-bridge.grouped', String(grouped));
  const draftStorageKey = 'agent-native-bridge.draft-pairs';
  const sessionStorage = new Map(savedDrafts === undefined ? [] : [[draftStorageKey, JSON.stringify(savedDrafts)]]);
  const media = { matches: systemDark, addEventListener(name, fn) { this[name] = fn; } };
  const events = {};
  const hostEvents = {};
  const window = {
    parent,
    codexCommandCenter: native && { ...native, request: async path => {
      requests.push([path]);
      return snapshot;
    } },
    addEventListener(name, fn) { events[name] = fn; },
    ...(webView && { chrome: { webview: { addEventListener(name, fn) { hostEvents[name] = fn; } } } }),
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    sessionStorage: { getItem: key => sessionStorage.get(key), setItem: (key, value) => sessionStorage.set(key, value),
      removeItem: key => sessionStorage.delete(key) },
    matchMedia: query => query.includes('max-width') ? {matches:false, addEventListener() {}} : media,
    sidecar: {
      conversationId,
      projectId,
      fetch: async (route, options) => {
        requests.push([route, options]);
        const override = await requestOverride?.(route, options);
        if (override) return override;
        if (createRoute && (route === '/api/create' || route.startsWith('/api/projects?'))) return createRoute(route, options);
        if (summary && route.startsWith('/api/summary?')) return { ok: true, json: async () => summary };
        if (prefsRoute && route === '/api/prefs') {
          const response = await prefsRoute(JSON.parse(options.body), options.headers);
          if (response.ok) snapshot = await response.clone().json();
          return response;
        }
        const theme = route === '/api/prefs' && JSON.parse(options.body).theme;
        if (theme) {
          if (!await saveTheme(theme)) return { ok: false, status: 503, json: async () => ({}) };
          snapshot = { ...snapshot, prefs: { ...snapshot.prefs, theme } };
        }
        return { ok: true, json: async () => snapshot };
      }
    }
  };
  const document = { getElementById: get, createElement: testNode, addEventListener() {}, visibilityState: 'visible',
    hasFocus: () => focused,
    documentElement: { dataset: {} }, createElementNS: (ns, tag) => Object.assign(testNode(tag), { namespaceURI: ns }) };
  const startup = html.match(/<script id="theme-startup">([\s\S]*?)<\/script>/)[1];
  new Function('window', 'document', startup)(window, document);
  const startupTheme = document.documentElement.dataset.theme;
  const script = html.split('<script>')[1].split('</script>')[0]
    .replace("const dashboardToken = '';", 'const dashboardToken = ' + JSON.stringify(dashboardToken) + ';');
  class FixtureDate extends Date { static now() { return now(); } }
  const intervals = new Map();
  const setInterval = (poll, delay) => { intervals.set(delay, { poll, delay }); return delay; };
  const clearInterval = id => intervals.delete(id);
  const { update, request } = new Function('window', 'document', 'location', 'navigator', 'Date', 'setInterval', 'clearInterval',
    'setTimeout', 'clearTimeout', script + '\nreturn { update, request };')(
    window, document, { search: locationSearch, hash }, { clipboard }, FixtureDate, setInterval, clearInterval, () => {}, () => {}
  );
  await flush();
  return {
    get, requests, request, storage, startupTheme, intervals, timer: intervals.get(5000), events,
    hostMessage(data) { hostEvents.message?.({ data }); },
    theme: () => document.documentElement.dataset.theme,
    savedDrafts: () => JSON.parse(sessionStorage.get(draftStorageKey) ?? '[]'),
    setConversation(id) { window.sidecar.conversationId = id; },
    setProject(id) { window.sidecar.projectId = id; },
    setFocused(value) { focused = value; },
    setSystemDark(dark) { media.matches = dark; media.change?.(); },
    update(next = snapshot) { snapshot = next; update(snapshot); },
    switchConversation(id) { window.sidecar.conversationId = id; update(snapshot); }
  };
}

const panelRow = (target, sessionId, state = 'idle') => ({
  target, sessionId, state, title: sessionId, workspacePath: '/mock/workspace'
});
const panelTarget = (sessions, catalog = []) => ({ reachable: true, sessions, catalog: { sessions: catalog } });

test('临时会话单列，待审批和失败在默认看板可见，归档后保留入口', async () => {
  const rows = ['idle', 'active', 'waiting_approval', 'failed'].map(state =>
    ({ ...panelRow(target, 'temp-' + state, state), temporary: { archived: state === 'idle' } }));
  const info = panelTarget(rows);
  const f = await panelFixture({ prefs: { sessions: {} }, targets: { [target]: info } }, '', { grouped: false });
  assert.equal(f.get('targets').children.length, 2);
  f.get('view-list').children.find(tab => tab.textContent.includes('临时会话')).events.click();
  assert.equal(f.get('targets').children.length, 4);
  assert.match(f.get('targets').textContent, /已归档/);
  assert.equal(cardFixture().groupSessions(info, () => ({})).temporary.length, 2);
});

test('普通列表和分组隔离讨论会话，保留审批、异常、搜索及单独入口', async () => {
  const target = 'win-codex';
  const discussion = { title: '专项评审', archived: false };
  const rows = [panelRow(target, 'normal'), ...['idle', 'active', 'waiting_approval', 'failed'].map(code =>
    ({ ...panelRow(target, 'room-' + code, code), discussion }))];
  const snapshot = { prefs: { sessions: {} }, targets: { [target]: panelTarget(rows) } };
  const f = await panelFixture(snapshot, '', { grouped: false });
  const list = () => f.get('targets').children;
  assert.equal(list().length, 3);
  assert.match(f.get('targets').textContent, /等待原窗口审批/);
  assert.match(f.get('targets').textContent, /失败/);
  f.get('view-list').children.find(tab => tab.textContent.includes('讨论室会话')).events.click();
  assert.equal(list().length, 4);
  const { groupSessions } = cardFixture();
  const groups = query => groupSessions(snapshot.targets[target], () => ({}), query);
  assert.equal(groups().discussions.length, 2);
  assert.equal(groups().visible.length, 2);
  assert.equal(groups().recent.length, 1);
  assert.equal(groups('专项评审').visible.length, 4);
});

test('新版会话列表按主会话、审批、星标和回推筛选，队列独立变动触发更新', async () => {
  const target = 'win-codex';
  const snapshot = { prefs: { sessions: { 'win-codex:a': { starred: true } } }, targets: {
    [target]: panelTarget([panelRow(target,'a'), panelRow(target,'b','waiting_approval')])
  }};
  const f = await panelFixture(snapshot, '', { grouped: false });
  const list = () => f.get('targets').children;
  assert.equal(list().length, 2);
  assert.match(list()[0].textContent, /等待原窗口审批/);
  const view = i => f.get('view-list').children[i].events.click();
  view(4);
  assert.equal(list().length, 1);
  assert.match(list()[0].textContent, /★/);
  view(3);
  assert.match(f.get('targets').textContent, /暂无匹配/);
  f.update({ ...snapshot, dispatchQueue: [{ returnFor: 'win-codex:a', position: 2, total: 3 }] });
  assert.match(list()[0].textContent, /第 2 位/);
  assert.equal(f.requests.some(([route]) => route.startsWith('/api/summary')), false);
});

const descendants = node => [node, ...node.children.flatMap(descendants)];
const readerButton = (panel, name) => descendants(panel.get('session-info'))
  .find(node => node.tag === 'button' && (node.textContent === name || node.attributes['aria-label'] === name));

test('回推与普通派单共用排位，列表同时显示原状态和同一会话的每条回执', async () => {
  const cage = 'cage-claude';
  const receiver = panelRow(cage, randomUUID(), 'active');
  const source = panelRow('101-codex', '线 B', 'active');
  const reviewer = { ...panelRow('win-codex', '审阅'), outcome: 'completed', unread: { kind: 'completed', at: Date.now() } };
  const snapshot = { mode: 'standalone', prefs: { sessions: {} }, targets: {
    [source.target]: panelTarget([source]), [reviewer.target]: panelTarget([reviewer]), [cage]: panelTarget([receiver])
  } };
  const job = (position, from) => ({ target: cage, sessionId: receiver.sessionId, position, total: 4, status: 'queued',
    returnFor: from && from.target + ':' + from.sessionId });
  const dispatchQueue = [job(1, source), job(2), job(3, reviewer), job(4, source)];
  const f = await panelFixture({ ...snapshot, dispatchQueue }, '', { grouped: false, dashboardToken: 'fixture', webView: true });
  f.hostMessage({ kind: 'cage-wsl-conversation', sessionId: receiver.sessionId });
  const line = row => f.get('targets').children.find(node => node.textContent.includes(row.title));
  assert.match(line(source).textContent, /运行中.*待回推 2 条 · 第 1、4 位 · 对方空闲后自动回推/);
  assert.match(line(reviewer).textContent, /已完成 · 新回复.*待回推 1 条 · 第 3 位/);
  assert.match(line(receiver).textContent, /当前会话.*待接收回执 3 条 · 第 1、3、4 位 · 空闲后接收/);
  assert.doesNotMatch(f.get('targets').textContent, /第 2 位|undefined/);
  f.get('view-list').children[3].events.click();
  assert.equal(f.get('targets').children.length, 3);
  f.update({ ...snapshot, targets: { ...snapshot.targets, [cage]: panelTarget([{ ...receiver, state: 'waiting_approval' }]) },
    dispatchQueue: [job(1), job(2, reviewer), job(3, source)] });
  assert.match(line(source).textContent, /待回推 1 条 · 第 3 位 · 对方待审批/);
  assert.doesNotMatch(line(source).textContent, /空闲后自动回推/);
  f.update({ ...snapshot, dispatchQueue: [] });
  assert.match(f.get('targets').textContent, /暂无匹配/);
});

test('多接收方分别显示回推位置，审批提示及排队原因可同时查看', async () => {
  const source = panelRow('win-codex', '审阅', 'waiting_approval');
  const target = 'cage-claude';
  const snapshot = { prefs: { sessions: {} }, targets: {
    'win-codex': panelTarget([source]), [target]: panelTarget([panelRow(target, '监督员'), panelRow(target, '顾问')])
  }, dispatchQueue: [
    { target, sessionId: '监督员', returnFor: 'win-codex:审阅', status: 'queued', position: 1, total: 2, waitReason: '等待额度恢复' },
    { target, sessionId: '顾问', returnFor: 'win-codex:审阅', status: 'queued', position: 1, total: 1 },
    { target, sessionId: '顾问', returnFor: 'win-codex:审阅', status: 'failed' }
  ] };
  const f = await panelFixture(snapshot, '', { grouped: false });
  const line = f.get('targets').children.find(node => node.textContent.includes(source.title));
  assert.match(line.textContent, /等待原窗口审批/);
  const labels = line.children.filter(node => node.className === 'return-queue').map(node => node.textContent);
  assert.equal(labels.length, 2);
  assert.match(labels[0], /待回推 1 条 · 第 1 位.*监督员.*等待额度恢复/);
  assert.match(labels[1], /待回推 1 条 · 第 1 位.*顾问/);
});

test('吉米尼桌面会话按派单能力显示入口，原窗口离线仍能读记录', async () => {
  for (const canSend of [false, true]) {
    const row = { ...panelRow('win-antigravity', 'Desktop', 'idle'), desktop: true, canSend };
    const snapshot = { prefs: { sessions: {} }, targets: { [row.target]: panelTarget([row]) } };
    const f = await panelFixture(snapshot, '', { grouped: false, summary: { messages: [{ role: 'user', text: '原窗口消息' }] } });
    assert.match(f.get('targets').textContent, canSend ? /桌面 · 可派单/ : /桌面 · 仅可查看/);
    f.get('targets').children[0].events.click();
    await flush();
    assert.match(f.get('session-info').textContent, /原窗口消息/);
    assert.equal(Boolean(readerButton(f, '直接发消息')), canSend);
  }
});

test('会话待审批操作固定在消息滚动区外，翻阅历史和切换基本信息都能提交当前审批', async () => {
  const row = { ...panelRow('win-antigravity', 'agy-fixture', 'waiting_approval'),
    question: { id: 'pending-77', summary: '读取资料', options: [{ id: 'deny', label: '拒绝本次' }] } };
  const snapshot = { prefs: { sessions: {} }, targets: { [row.target]: panelTarget([row]) } };
  const f = await panelFixture(snapshot, '', { grouped: false, summary: { messages: [{ role: 'user', text: '一段正文' }] } });
  f.get('targets').children[0].events.click();
  await flush();
  const find = name => descendants(f.get('session-info')).find(n => n.className === name);
  const body = find('reader-body');
  assert.ok(body.textContent.includes('一段正文'));
  assert.ok(!body.textContent.includes('拒绝本次'));
  assert.equal(readerButton(f, '拒绝本次').parentElement.parentElement, find('reader-view'));
  Object.assign(body, { isConnected: true, scrollTop: 80, scrollHeight: 1500, clientHeight: 400 });
  body.onscroll();
  assert.equal(readerButton(f, '↓ 回到最新').hidden, false);
  readerButton(f, '↓ 回到最新').events.click();
  assert.equal(body.scrollTop, 1500);
  assert.equal(readerButton(f, '↓ 回到最新').hidden, true);
  readerButton(f, '基本信息').events.click();
  await readerButton(f, '拒绝本次').events.click();
  const answers = f.requests.filter(([url]) => url === '/api/answer');
  assert.equal(answers.length, 1);
  assert.deepEqual(JSON.parse(answers[0][1].body), {
    target: row.target, sessionId: row.sessionId, questionId: row.question.id, optionId: 'deny'
  });
});

test('点击会话自动读取并渲染 Markdown，切换信息和心跳不重复读取，关闭后释放正文', async () => {
  const row = { ...panelRow('win-codex', 'demo'), runtime: { model: 'model-a', thinking: 'high' } };
  const snapshot = { prefs: { sessions: {} }, targets: { [row.target]: panelTarget([row]) } };
  const f = await panelFixture(snapshot, '', { grouped: false, dashboardToken: 'test', summary: { messages: [
    { role: 'user', text: '**问题**' },
    { role: 'assistant', text: '## 清单\n\n|应用|状态|\n|---|---|\n|Codex|就绪|\n\n```js\nrun()\n```\n\n<img src=x>' }
  ], truncated: true } });
  const reads = () => f.requests.filter(([route]) => route.startsWith('/api/summary'));
  const detail = f.get('session-info');
  assert.equal(reads().length, 0);
  f.get('targets').children[0].events.click();
  await flush();
  assert.equal(reads()[0][0], '/api/summary?target=win-codex&sessionId=demo&view=reader');
  const nodes = descendants(detail);
  for (const tag of ['table', 'strong', 'pre', 'code']) assert.ok(nodes.some(n => n.tag === tag));
  assert.equal(nodes.filter(n => n.tag === 'img').length, 1); // Only the profile picture.
  assert.match(detail.textContent, /问题.*清单.*部分内容已截取/s);
  assert.deepEqual(nodes.find(n => n.tag === 'footer').children[0].children.map(n => n.textContent),
    ['引用', '拉讨论组', '直接发消息']);
  assert.equal(readerButton(f, '读会话'), undefined);
  readerButton(f, '基本信息').events.click();
  assert.match(detail.textContent, /mock\/workspace.*model-a.*high/);
  readerButton(f, '会话记录').events.click();
  f.update({ ...snapshot, sampledAt: new Date(2000).toISOString() });
  assert.ok(descendants(detail).includes(nodes.find(n => n.tag === 'table')));
  assert.equal(reads().length, 1);
  assert.ok(readerButton(f, '隐藏'));
  assert.equal(readerButton(f, '更多操作'), undefined);
  readerButton(f, '← 返回').events.click();
  assert.equal(detail.textContent, '');
});

test('离线及仅提供目录的会话可查基本信息，不请求历史或开放发消息入口', async () => {
  for (const info of [{ reachable: false }, { readOnly: true }]) {
    const f = await panelFixture({ prefs: { sessions: {} },
      targets: { [target]: { ...panelTarget([panelRow(target, id)]), ...info } }
    }, '', { grouped: false });
    f.get('targets').children[0].events.click();
    assert.equal(readerButton(f, '直接发消息'), undefined);
    assert.match(f.get('session-info').textContent, /待同步|暂不支持读取/);
    readerButton(f, '基本信息').events.click();
    assert.match(f.get('session-info').textContent, /mock\/workspace/);
    assert.equal(f.requests.some(([path]) => path.startsWith('/api/summary')), false);
  }
});

test('快速切换时忽略旧会话的迟到回答，读取失败后可在当前面板重试', async () => {
  const rows = [panelRow(target, 'first'), panelRow(target, 'second')];
  const delayed = Promise.withResolvers();
  let fail = true;
  const reply = text => Response.json({ messages: [{ role: 'assistant', text }] });
  const f = await panelFixture({ prefs: { sessions: {} }, targets: { [target]: panelTarget(rows) } }, '', {
    grouped: false, requestOverride(route) {
      if (!route.startsWith('/api/summary')) return;
      if (route.includes('sessionId=first')) return delayed.promise;
      return fail ? Response.json({}, { status: 503 }) : reply('当前回答');
    }
  });
  const detail = f.get('session-info');
  f.get('targets').children[0].events.click();
  f.get('targets').children[1].events.click();
  await flush();
  assert.match(detail.textContent, /读取失败/);
  fail = false;
  await readerButton(f, '重新读取').events.click();
  delayed.resolve(reply('旧回答'));
  await flush();
  assert.match(detail.textContent, /当前回答/);
  assert.doesNotMatch(detail.textContent, /旧回答|读取失败/);
});

test('Cage 已归档会话只保留后台回执，不再出现在看板和派单目标中', async t => {
  const { target, sessionId } = cageRecipient;
  const now = 1_761_000_000_000;
  const prior = { ...cageRecipient, outcome: 'completed', outcomeAt: now,
    unread: { kind: 'completed', at: now }, tracking: { acceptedAt: now, turnId: 'outstanding' } };
  const f = await fixture(t, { 'state.json': { targets: { [target]: { sessions: [prior] } } } }, target, {
    adapterMethods: { [target]: { heartbeat: async () => ({ sessions: [], catalog: [], missingSessionIds: [sessionId] }) } }
  });
  const view = await probe(f);
  assert.deepEqual(view.targets[target].sessions, []);
  assert.deepEqual(view.cageDestinations, []);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].tracking.turnId, 'outstanding');
});

test('Cage 已配置时在看板标题栏显示重置限额，按钮只提交一次本地重置', async () => {
  assert.match(pages.dashboard, /<div class="board-heading">[\s\S]*?id="reset-cage-quota"[\s\S]*?id="refresh"/);
  const base = { prefs: {}, targets: {} };
  const hidden = await panelFixture(base, '', {});
  assert.equal(hidden.get('reset-cage-quota').hidden, true);
  const shown = await panelFixture({ ...base, cageQuotaResetAvailable: true, cageDispatchLimit: 50 }, '', {
    dashboardToken: 'a'.repeat(64),
    requestOverride: async route => route === '/api/cage-quota/reset' && ({
      ok: true, json: async () => ({ ...base, cageQuotaResetAvailable: true, unverifiedReturns: 1 })
    })
  });
  const button = shown.get('reset-cage-quota');
  assert.equal(button.hidden, false);
  assert.match(button.title, /5 小时最多 50 次/);
  await button.onclick();
  const requests = shown.requests.filter(([route]) => route === '/api/cage-quota/reset');
  assert.equal(requests.length, 1);
  assert.equal(requests[0][1].method, 'POST');
  assert.equal(button.disabled, false);
  assert.match(shown.get('feedback').textContent, /限额已重置，1 条旧回推需在执行会话查看/);
});

test('已打开的桌面看板在服务换代后恢复操作且只重试一次', async () => {
  const initial = 'a'.repeat(64), next = 'b'.repeat(64);
  let authorized = initial;
  let renewals = 0;
  let mutations = 0;
  const requestOverride = async (route, options) => {
    if (route === '/api/dashboard-session?dashboard=1') {
      renewals++;
      return Response.json({ token: next });
    }
    if (options.headers['X-Sidecar-Token'] !== authorized) return Response.json({ error: 'invalid_token' }, { status: 401 });
    if (route === '/api/refresh') {
      mutations++;
      return Response.json({ ok: true });
    }
  };
  const fixture = await panelFixture({ prefs: {}, targets: {} }, '', { dashboardToken: initial, requestOverride });
  authorized = next;
  await Promise.all([fixture.request('/api/state'), fixture.request('/api/refresh', {})]);
  assert.equal(renewals, 1);
  assert.equal(mutations, 1);
  assert.ok(fixture.requests.some(([route, options]) => route === '/api/refresh' && options.headers['X-Sidecar-Token'] === next));
  authorized = 'c'.repeat(64);
  await assert.rejects(fixture.request('/api/refresh', {}));
  assert.equal(mutations, 1);
  assert.equal(renewals, 2);
});


test('六端同步失败只标记连接异常，保留当前会话禁用与真实会话离线的区别', async () => {
  const threadId = randomUUID();
  for (const client of ['win-codex', '101-codex', 'win-dsh', '101-dsh', 'cage-claude', 'win-antigravity']) {
    const snapshot = overrides => ({ prefs: { sessions: {} }, targets: { [client]: {
      ...panelTarget([panelRow(client, threadId), panelRow(client, 'peer', 'offline')]),
      reachable: false, sampledAt: new Date(1000).toISOString(), ...overrides
    } } });
    const f = await panelFixture(snapshot({ connecting: true }), '', { grouped: false,
      native: client.endsWith('codex') && { target: client, threadId } });
    const label = () => f.get('targets').children.find(node => node.textContent.includes('peer')).textContent;
    assert.match(label(), /连接中/);
    f.update(snapshot({ error: { code: 'NATIVE_TIMEOUT' } }));
    assert.match(label(), /同步失败/);
    assert.doesNotMatch(label(), /离线/);
    if (client.endsWith('codex')) {
      assert.match(f.get('targets').textContent, /当前会话/);
      f.events.focus();
      await flush();
      assert.equal(f.requests.at(-1)[0], '/api/state?panelOpen=' + client);
    }
    if (client === 'cage-claude') {
      f.update(snapshot({ error: { code: 'CAGE_LOCKED' } }));
      assert.match(label(), /待解锁/);
    }
    f.update(snapshot({ reachable: true }));
    assert.match(label(), /离线/);
  }
});

test('六端仅禁用当前会话，其他端同 ID 会话仍可选，分组、目录和普通列表一致', async () => {
  const threadId = randomUUID();
  const parent = { postMessage() {} };
  for (const client of ['win-codex', '101-codex', 'win-dsh', '101-dsh', 'cage-claude', 'win-antigravity']) {
    const other = client === 'win-codex' ? '101-codex' : 'win-codex';
    const remote = client.startsWith('101-');
    const agy = client === 'win-antigravity';
    const dsh = client.endsWith('dsh');
    const cage = client === 'cage-claude';
    const row = panelRow(client, threadId);
    for (const grouped of [false, true]) {
      const copied = [];
      const f = await panelFixture({ prefs: { sessions: {} }, targets: {
        [client]: agy ? panelTarget([], [row]) : panelTarget([row]),
        [other]: panelTarget([panelRow(other, threadId)])
      } }, agy ? threadId : '', {
        clipboard: { writeText: async text => copied.push(text) },
        grouped, parent, webView: cage, dashboardToken: cage || dsh ? 'test' : '',
        locationSearch: dsh ? '?embed=' + (remote ? '101-dsh' : 'dsh') : '',
        native: client.endsWith('codex') && { target: client, threadId }
      });
      assert.equal(f.requests[0][0], '/api/state?panelOpen=' + client);
      await f.timer.poll();
      assert.equal(f.requests.at(-1)[0], '/api/state');
      if (dsh) f.events.message({ source: parent, origin: remote ? 'http://127.0.0.1:3081' : 'dsh-app://app',
        data: { kind: 'dsh-conversation', sessionId: threadId } });
      if (cage) f.hostMessage({ kind: 'cage-wsl-conversation', sessionId: threadId.toUpperCase() });
      const banner = f.get('desktop-source');
      assert.equal(banner.hidden, false);
      const beforeCopy = f.requests.length;
      await banner.children.find(n => n.textContent === '复制 ID').events.click();
      assert.deepEqual(copied, [threadId]);
      assert.equal(f.get('feedback').textContent, '已复制会话 ID');
      assert.equal(f.requests.length, beforeCopy);
      const rows = descendants(f.get('targets'));
      const own = rows.filter(n => n.attributes?.['aria-current'] === 'true');
      assert.equal(own.length, 1, client);
      assert.match(own[0].textContent, /当前会话/);
      assert.equal(own[0].events.click, undefined);
      if (grouped) assert.ok(!descendants(own[0]).some(n => n.tag === 'button'));
      else {
        assert.equal(own[0].disabled, true);
        assert.equal(f.get('targets').children.filter(n => !n.disabled).length, 1);
      }
      assert.equal(f.requests.some(([path]) => path.startsWith('/api/summary')), false);
    }
  }
});

test('复制只认宿主当前 ID，切换后旧按钮失效，清空后不回退到最近派单来源', async () => {
  const copied = [];
  const sessionId = randomUUID();
  const f = await panelFixture({ mode: 'standalone', currentInitiator: panelRow('win-codex', randomUUID()),
    targets: {}, prefs: { sessions: {} } }, '', { webView: true, dashboardToken: 'test',
    clipboard: { writeText: async text => copied.push(text) } });
  const banner = f.get('desktop-source');
  const copy = () => banner.children.find(n => n.textContent === '复制 ID');
  const select = sessionId => f.hostMessage({ kind: 'cage-wsl-conversation', sessionId });
  assert.equal(copy(), undefined);
  select(randomUUID());
  const old = copy();
  select(sessionId);
  await old.events.click();
  assert.deepEqual(copied, []);
  await copy().events.click();
  assert.deepEqual(copied, [sessionId]);
  select(null);
  assert.equal(banner.hidden, true);
  assert.equal(copy(), undefined);
});

test('独立看板最近派单来源仍可打开，切换到同一 Cage 会话立即关闭阅读面板', async () => {
  const row = panelRow('cage-claude', randomUUID());
  const f = await panelFixture({ mode: 'standalone', currentInitiator: row, prefs: { sessions: {} },
    targets: { [row.target]: panelTarget([row]) } }, '', { grouped: false, webView: true, dashboardToken: 'test', summary: { messages: [] } });
  f.get('targets').children[0].events.click();
  await flush();
  assert.ok(readerButton(f, '隐藏'));
  f.hostMessage({ kind: 'cage-wsl-conversation', sessionId: row.sessionId });
  assert.equal(f.get('session-info').textContent, '');
  assert.equal(f.get('targets').children[0].disabled, true);
  f.hostMessage({ kind: 'cage-wsl-conversation', sessionId: randomUUID() });
  assert.ok(f.get('targets').children[0].events.click);
});

test('Cage 上轮已完成时仍显示派单故障，通道恢复后列表和详情同步清除提示', async () => {
  const row = { ...panelRow('cage-claude', randomUUID()), outcome: 'completed' };
  const bridgeIssue = 'Claude 已更新，旧进程无法核验。请在 Cage 退出 Claude 后重新打开原会话';
  const snapshot = session => ({ mode: 'standalone', prefs: { sessions: {} },
    targets: { [row.target]: panelTarget([session]) } });
  const f = await panelFixture(snapshot({ ...row, bridgeIssue, canSend: false }), '',
    { grouped: false, webView: true, dashboardToken: 'test', summary: { messages: [] } });
  const list = f.get('targets');
  assert.match(list.textContent, /已完成/);
  assert.ok(list.textContent.includes(bridgeIssue));
  list.children[0].events.click();
  await flush();
  assert.ok(f.get('session-info').textContent.includes(bridgeIssue));
  f.update(snapshot(row));
  assert.ok(!list.textContent.includes(bridgeIssue));
  assert.ok(!f.get('session-info').textContent.includes(bridgeIssue));
});

test('浏览器看板显示 Cage 授权范围和吉米尼只读来源，只读会话没有派发入口', async () => {
  const target = 'win-antigravity';
  const native = { ...panelRow(target, 'AGY indexed chat'),
    updatedAt: new Date('2026-12-09T08:00:00Z').toISOString() };
  const snapshot = { mode: 'standalone', prefs: { sessions: {} }, targets: {
    'cage-claude': panelTarget([panelRow('cage-claude', 'Cage owned chat')]),
    [target]: { ...panelTarget([], [native]), readOnly: true }
  } };
  const f = await panelFixture(snapshot, '', { dashboardToken: 'fixture_token', createRoute: () =>
    Response.json({ projects: [], models: [], supportsModel: false }) });
  const find = label => f.get('target-tabs').children.find(tab => tab.textContent === label);
  const agy = find('吉米尼 · Antigravity');
  assert.equal(agy.title, target);
  assert.match(f.get('targets').textContent, /桥接托管或已授权绑定的会话/);
  agy.events.click();
  const all = f.get('targets').textContent;
  assert.match(all, /AGY indexed chat/);
  assert.match(all, /只读索引/);
  assert.doesNotMatch(all, /Cage owned chat|展开|引用|全自动/);
  assert.equal(f.get('usage').hidden, true);
  await f.get('new-session').onclick();
  assert.deepEqual(f.get('create-target').children.map(node => node.value), ['cage-claude']);
});

test('独立看板根据最后一次派单显示主会话，并只在主动筛选时限制列表', async () => {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="controller"|回推目标|绑定当前对话/);
  const cage = { target: 'cage-claude', sessionId: 'cage-chat', title: '我的 Cage 会话' };
  const agy = { target: 'antigravity', sessionId: 'agy-chat', title: '我的 Antigravity 会话' };
  const worker = 'win-codex';
  const snapshot = (currentInitiator, owner) => ({ mode: 'standalone', currentInitiator,
    targets: { [worker]: panelTarget([panelRow(worker, '执行会话'), panelRow(worker, '原生会话')]) },
    prefs: { sessions: { [worker + ':执行会话']: { mainSession: owner },
      [worker + ':原生会话']: { pairedConversationId: 'older-manual-binding' } } } });
  const f = await panelFixture(snapshot(cage, cage), '', { dashboardToken: 'fixture_token' });
  const list = f.get('targets');
  const scope = f.get('current-only');
  assert.match(list.textContent, /主会话：克小姐 · 我的 Cage 会话/);
  assert.match(list.textContent, /原生会话/);
  assert.equal(list.textContent.match(/主会话：/g).length, 1);
  scope.onclick();
  assert.doesNotMatch(list.textContent, /原生会话/);
  f.update(snapshot(agy, agy));
  assert.match(list.textContent, /主会话：吉米尼 · 我的 Antigravity 会话/);
  assert.doesNotMatch(list.textContent, /我的 Cage 会话/);
  assert.match(list.textContent, /原生会话/);
  scope.onclick();
  assert.doesNotMatch(list.textContent, /原生会话/);
});

test('桌面侧栏只认宿主会话，忽略其他窗口和最近派单，固定 Codex 链接不跟错同名会话', async () => {
  const a = randomUUID(), b = randomUUID();
  const snapshot = { mode: 'standalone', currentInitiator: { target: 'cage-claude', sessionId: a },
    targets: { [target]: panelTarget([panelRow(target, '任务一'), panelRow(target, '任务二')]) },
    prefs: { sessions: {
      [target + ':任务一']: { mainSession: { target: 'win-dsh', sessionId: a, title: '项目' } },
      [target + ':任务二']: { mainSession: { target: 'win-codex', sessionId: b, title: '项目' } }
    } } };
  const parent = { postMessage() {} };
  const f = await panelFixture(snapshot, '', { dashboardToken: 'fixture', locationSearch: '?embed=dsh', parent });
  const data = { kind: 'dsh-conversation', sessionId: a };
  f.events.message({ data, source: parent, origin: 'https://example.org' });
  f.events.message({ data, source: {}, origin: 'dsh-app://app' });
  assert.equal(f.get('current-only').disabled, true);
  f.events.message({ data, source: parent, origin: 'dsh-app://app' });
  f.events.message({ data: { ...data, sessionId: b }, source: parent, origin: 'dsh-app://app' });
  f.get('current-only').onclick();
  assert.match(f.get('targets').textContent, /任务一.*大肥鱼/);
  assert.doesNotMatch(f.get('targets').textContent, /任务二/);
  const c = await panelFixture(snapshot, '', { dashboardToken: 'fixture', hash: '#codex=' + b });
  c.get('current-only').onclick();
  assert.match(c.get('targets').textContent, /任务二.*约翰/);
  assert.doesNotMatch(c.get('targets').textContent, /任务一/);
  const invalid = await panelFixture(snapshot, '', { dashboardToken: 'fixture', hash: '#codex=bad' });
  assert.equal(invalid.get('current-only').disabled, true);
  snapshot.prefs.sessions[target + ':任务一'].mainSession.target = '101-dsh';
  const web = await panelFixture(snapshot, '', { dashboardToken: 'fixture', locationSearch: '?embed=101-dsh', parent });
  web.events.message({ data, source: parent, origin: 'dsh-app://app' });
  assert.equal(web.get('current-only').disabled, true);
  web.events.message({ data, source: parent, origin: 'http://127.0.0.1:3081' });
  web.get('current-only').onclick();
  assert.match(web.get('targets').textContent, /任务一.*小肥鱼/);
  assert.doesNotMatch(web.get('targets').textContent, /任务二/);
});

test('桌面卡片直接发消息按新来源绑定，旧的 Cage 主会话不会收到新回执', async t => {
  const desktopSource = { target: 'win-dsh', sessionId: 'desktop' };
  const f = await fixture(t, { 'prefs.json': { sessions: {
    [autoReadKey]: { mainSession: { target: 'cage-claude', sessionId: randomUUID() } }
  } } }, 'win-dsh', { mode: 'standalone', adapterMethods: {
    'win-dsh': {
      status: async () => ({ ...desktopSource, workspacePath: 'E:/test', state: 'idle' }),
      send: async () => ({ result: 'accepted' })
    },
    [target]: { send: async () => ({ result: 'accepted', turnId: lastTurn }) }
  } });
  const input = { target, sessionId: id, expectedWorkspace: '/mock', prompt: '接续', gitSummary: false,
    desktopSource, directMessage: true, operationId: randomUUID() };
  const review = await f.request('POST', '/api/dispatch-queue', { ...input, reviewTarget: desktopSource.target,
    reviewSessionId: desktopSource.sessionId, reviewWorkspace: 'E:/test' });
  assert.equal(review.body.reason, 'invalid_review_target');
  const result = await f.request('POST', '/api/dispatch-queue', input);
  assert.equal(result.body.result, 'accepted');
  assert.equal(autoReadPref(f).mainSession.target, 'win-dsh');
  assert.equal(autoReadPref(f).mainSession.sessionId, 'desktop');
  assert.equal((await f.request('POST', '/api/dispatch-queue', { ...input, ...desktopSource,
    operationId: randomUUID(), expectedWorkspace: 'E:/test' })).status, 409);
});

for (const client of ['win-dsh', 'win-codex', '101-dsh', '101-codex']) {
  test(client + ' 核对来源后创建、回推排队、原会话收信一次，失联时不派单', async t => {
    const desktopSource = { target: client, sessionId: randomUUID() };
    const received = [];
    let creates = 0, online = false, busy = true;
    const workspacePath = client.startsWith('101-') ? '/home/test/tasks' : 'E:/tasks';
    const sourceAdapter = {
        status: async () => online ? { ...desktopSource, workspacePath, state: 'active' } : null,
        send: async input => {
          if (input.sessionId !== desktopSource.sessionId) assert.fail('目标端不能收到回推');
          if (busy) return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
          received.push(input);
          return { result: 'accepted' };
        }
      };
    const f = await fixture(t, {}, client.endsWith('dsh') ? client : undefined, { mode: 'standalone', adapterMethods: {
      [client]: sourceAdapter,
      [target]: {
        ...(client === target && sourceAdapter),
        create: async () => {
          creates++;
          return { result: 'created', sessionId: id, workspacePath: '/mock',
            promptDelivery: { result: 'accepted', turnId: lastTurn } };
        },
        send: client === target ? sourceAdapter.send : async () => assert.fail('未核对来源不能追加派单')
      }
    } });
    const input = { target, workspacePath: '/mock', prompt: '测试', desktopSource };
    assert.equal((await f.request('POST', '/api/create', input)).status, 409);
    assert.equal(creates, 0);
    assert.equal((await f.request('POST', '/api/dispatch-queue', { ...input, sessionId: id,
      expectedWorkspace: '/mock', operationId: randomUUID() })).status, 409);
    online = true;
    const response = await f.request('POST', '/api/create', input);
    assert.equal(response.body.created?.bound, true, JSON.stringify(response.body.error));
    assert.equal(autoReadPref(f).mainSession.sessionId, desktopSource.sessionId);
    await probe(f);
    f.conclude();
    await probe(f);
    assert.equal(received.length, 0);
    busy = false;
    await probe(f);
    await probe(f);
    assert.equal(received.length, 1);
    assert.equal(received[0].sessionId, desktopSource.sessionId);
    assert.equal(received[0].expectedWorkspace, workspacePath);
    assert.match(received[0].prompt, /safe answer/);
    assert.equal(f.files.get('prefs.json').sessions[client + ':' + desktopSource.sessionId], undefined);
  });
}

test('Cage 桌面切换会话时即时更新高亮和筛选，并清除非 Claude 页的上下文', async () => {
  const cage = (sessionId, title) => ({ target: 'cage-claude', sessionId, title });
  const first = cage('fe161328-67e8-4e3d-9500-cfe7cfe8a477', '克小姐第一条');
  const second = cage('55e7860a-47e4-4162-b900-83b752671cca', '克小姐第二条');
  const unpaired = 'd90bdf2f-4cce-46f7-8bd1-58b12197a213';
  const worker = 'win-codex';
  const firstTask = panelRow(worker, '第一条派单');
  const secondTask = panelRow(worker, '第二条派单');
  const snapshot = {
    mode: 'standalone', currentInitiator: second,
    targets: { [worker]: panelTarget([firstTask, secondTask]) },
    prefs: { sessions: {
      [worker + ':' + firstTask.sessionId]: { mainSession: first },
      [worker + ':' + secondTask.sessionId]: { mainSession: second }
    } }
  };
  const f = await panelFixture(snapshot, '', { dashboardToken: 'fixture_token', webView: true });
  const list = f.get('targets');
  const scope = f.get('current-only');
  const select = sessionId => f.hostMessage({ kind: 'cage-wsl-conversation', sessionId });
  const highlighted = () => list.children.flatMap(group => group.children)
    .filter(card => card.className?.split(' ').includes('current-pair')).map(card => card.children[0].textContent);
  const requests = f.requests.length;
  assert.match(highlighted().join(), /第二条派单/);

  select(first.sessionId.toUpperCase());
  assert.equal(highlighted().length, 1);
  assert.match(highlighted().join(), /第一条派单/);
  assert.equal(scope.title, '仅看本对话派出的会话');
  scope.onclick();
  assert.doesNotMatch(list.textContent, /第二条派单/);

  select(second.sessionId);
  assert.equal(scope.attributes['aria-pressed'], 'true');
  assert.equal(highlighted().length, 1);
  assert.match(highlighted().join(), /第二条派单/);
  assert.doesNotMatch(list.textContent, /第一条派单/);
  select('231e52f40454ccdb');
  assert.match(highlighted().join(), /第二条派单/);

  select(unpaired);
  assert.match(list.textContent, /当前对话暂无匹配会话/);
  assert.equal(scope.textContent, '仅当前 (0)');

  select(null);
  assert.equal(scope.disabled, true);
  assert.equal(highlighted().length, 0);
  assert.match(list.textContent, /第一条派单/);
  assert.match(list.textContent, /第二条派单/);
  select(first.sessionId);
  assert.equal(scope.attributes['aria-pressed'], 'true');
  assert.match(highlighted().join(), /第一条派单/);
  assert.equal(f.requests.length, requests);
});

test('全量浏览和搜索都能找到绑定在其他主会话下的会话', async () => {
  const target = 'win-codex';
  const now = 1_000_000;
  const finished = { ...panelRow(target, 'other-completed'), outcome: 'completed', unread: { kind: 'completed', at: now } };
  const idle = panelRow(target, 'other-idle');
  const active = panelRow(target, 'other-active', 'active');
  const approval = panelRow(target, 'other-approval', 'waiting_approval');
  const expired = { ...panelRow(target, 'expired-reply'), outcome: 'failed',
    unread: { kind: 'failed', at: now - recentUnreadMs - 1 } };
  const snapshot = {
    targets: { [target]: panelTarget([finished, active, expired], [idle]) },
    prefs: { sessions: Object.fromEntries([finished, idle, active, approval].map(row => [target + ':' + row.sessionId,
      { mainSession: { target: 'antigravity', sessionId: 'other_chat', title: '另一个任务' } }])) }
  };
  const f = await panelFixture(snapshot, 'unpaired_chat', { now: () => now });
  const root = f.get('targets');
  const group = () => root.children.find(node => node.tag === 'section');
  const cards = () => group().children.filter(node => node.tag === 'article');
  assert.equal(f.get('target-tabs').hidden, true);
  assert.equal(cards().length, 0);
  assert.ok(group().children.some(node => node.className === 'compact-row' && node.textContent.includes(expired.title)));
  assert.equal(group().children.some(node => node.tag === 'details'), false);
  for (const row of [finished, active, idle]) assert.ok(group().textContent.includes(row.title));
  assert.match(group().children[0].textContent, /4 个会话/);

  const search = f.get('search');
  search.value = 'other-idle';
  search.events.input();
  assert.equal(cards().length, 1);
  assert.match(cards()[0].textContent, /other-idle/);
  assert.match(cards()[0].textContent, /主会话：吉米尼 · 另一个任务/);
  assert.equal(group().children.some(node => node.tag === 'details'), false);

  f.get('clear-search').events.click();
  f.update({ ...snapshot, targets: { [target]: panelTarget([finished, active, expired, approval], [idle]) } });
  assert.equal(cards().length, 1);
  assert.match(cards()[0].textContent, /other-approval.*等待原窗口审批/);
  assert.match(f.get('outside-approvals').textContent, /其他对话有 1 个待审批/);
  assert.match(group().children[0].textContent, /5 个会话/);
  assert.equal(root.children.some(node => node.className === 'scope-hint muted'), false);

  f.get('current-only').onclick();
  assert.match(root.textContent, /当前对话暂无匹配会话/);
  assert.doesNotMatch(root.textContent, /other-idle/);
});

test('运行、未读、星标使用紧凑行，当前主会话、审批和搜索使用完整卡片', async () => {
  const target = 'win-codex';
  const now = 1_000_000;
  const row = (id, state, fields) => ({ ...panelRow(target, id, state), ...fields });
  const active = row('active', 'active');
  const activeNoPath = row('active-no-path', 'active', { workspacePath: null });
  const unread = { kind: 'completed', at: now };
  const reply = row('reply', 'idle', { outcome: 'completed', unread });
  const replyNoPath = row('reply-no-path', 'idle', { outcome: 'completed', unread, workspacePath: '' });
  const star = row('favorite', 'idle');
  const automatic = row('auto-read', 'idle');
  const idle = row('ordinary', 'idle', { updatedAt: new Date(now).toISOString() });
  const approval = row('approval', 'waiting_approval');
  const snapshot = {
    targets: { [target]: panelTarget([idle, star, reply, active, approval, automatic, activeNoPath, replyNoPath]) },
    prefs: { sessions: { [target + ':favorite']: { starred: true }, [target + ':auto-read']: { autoRead: true } } }
  };
  const f = await panelFixture(snapshot, 'fixture_chat', { now: () => now });
  const group = () => f.get('targets').children.find(node => node.tag === 'section');
  const cards = () => group().children.filter(node => node.tag === 'article');
  const rows = () => group().children.filter(node => node.className === 'compact-row');
  const title = node => node.children[0].children[0].children[1].textContent;
  assert.deepEqual(cards().map(title), ['approval']);
  assert.deepEqual(rows().map(node => node.children[1].children.map(child => child.textContent)), [
    ['active', 'workspace · 运行中'], ['active-no-path', '运行中'],
    ['reply', 'workspace · 新回复'], ['reply-no-path', '新回复'],
    ['favorite', 'workspace'], ['ordinary', 'workspace'], ['auto-read', 'workspace']
  ]);
  assert.equal(rows()[0].children[1].children[1].title, active.workspacePath);
  assert.deepEqual(rows()[0].children[2].children.map(node => node.textContent), ['引用', '展开']);

  f.get('search').value = 'favorite';
  f.get('search').events.input();
  assert.deepEqual(cards().map(title), ['favorite']);
  assert.equal(rows().length, 0);
  f.get('clear-search').events.click();

  f.update({ ...snapshot, prefs: { sessions: { ...snapshot.prefs.sessions,
    [target + ':active']: { mainSession: { target: 'antigravity', sessionId: 'fixture_chat' } } } } });
  assert.deepEqual(cards().map(title), ['active', 'approval']);
  assert.match(cards()[0].className, /current-pair/);
  f.get('current-only').onclick();
  assert.deepEqual(cards().map(title), ['active']);
});

test('同一快照跨过未读时限后，紧凑行在下次轮询去掉新回复提示', async () => {
  const target = 'win-codex';
  const at = 1_000_000;
  let now = at + recentUnreadMs;
  const row = { ...panelRow(target, 'aging-reply'), outcome: 'completed', unread: { kind: 'completed', at } };
  const snapshot = { targets: { [target]: panelTarget([row]) }, prefs: { paused: true, sessions: {} } };
  const f = await panelFixture(snapshot, 'fixture_chat', { now: () => now });
  const group = () => f.get('targets').children.find(node => node.tag === 'section');
  const compact = () => group().children.find(node => node.className === 'compact-row');
  assert.equal(compact().children[1].children[1].textContent, 'workspace · 新回复');
  now++;
  await f.timer.poll();
  await flush();
  assert.doesNotMatch(group().textContent, /新回复/);
  assert.equal(compact().children[1].children[1].textContent, 'workspace');
  assert.equal(compact().children[0].title, '已完成');
});

test('目标 Tab 按已配置端排序，有活动默认单端，未手动选择时搜索跨端', async () => {
  const win = 'win-codex';
  const linux = '101-codex';
  const winDsh = 'win-dsh';
  const linuxDsh = '101-dsh';
  const activity = [panelRow(linux, 'active-linux', 'active'), panelRow(linux, 'approval-linux', 'waiting_approval')];
  const snapshot = {
    prefs: { sessions: {} },
    targets: {
      [linuxDsh]: { ...panelTarget([]), reachable: false },
      [winDsh]: { ...panelTarget([]), reachable: false, sampledAt: new Date(1000).toISOString() },
      [linux]: panelTarget(activity, [panelRow(linux, 'approval-linux')]),
      [win]: panelTarget([], [panelRow(win, 'cross-target-search')])
    }
  };
  const f = await panelFixture(snapshot, 'fixture_chat');
  const nav = f.get('target-tabs');
  const tabLabel = node => node.children.find(child => !child.className).textContent;
  const tab = label => nav.children.find(node => tabLabel(node) === label);
  const selected = () => tabLabel(nav.children.find(node => node.attributes['aria-pressed'] === 'true'));
  const groups = () => f.get('targets').children.filter(node => node.tag === 'section')
    .map(node => node.children[0].children[0].textContent);
  assert.equal(nav.hidden, false);
  assert.deepEqual(nav.children.map(tabLabel), ['全部', win, linux, winDsh, linuxDsh]);
  assert.equal(selected(), linux);
  assert.deepEqual(groups(), [linux]);
  assert.equal(tab(linux).children[0].className, 'tab-dot attention');
  assert.equal(tab(linux).children.at(-1).textContent, '2');
  assert.equal(tab(winDsh).children[0].className, 'tab-dot offline');
  assert.equal(tab(linuxDsh).children.length, 1);
  f.update({ ...snapshot, targets: { ...snapshot.targets, [linux]: panelTarget(activity.slice(0, 1)) } });
  assert.equal(tab(linux).children[0].className, 'tab-dot');

  const search = f.get('search');
  search.value = 'cross-target-search';
  search.events.input();
  assert.equal(selected(), '全部');
  assert.match(f.get('targets').textContent, /cross-target-search/);
  f.get('clear-search').events.click();
  assert.equal(selected(), linux);
  tab(winDsh).events.click();
  assert.equal(selected(), winDsh);
  assert.deepEqual(groups(), [winDsh]);
  f.update({ ...snapshot, sampledAt: new Date(2000).toISOString() });
  assert.equal(selected(), winDsh);
  tab('全部').events.click();
  assert.deepEqual(groups(), [win, linux, winDsh, linuxDsh]);

  const empty = await panelFixture({ ...snapshot, targets: { ...snapshot.targets, [linux]: panelTarget([]) } }, 'fixture_chat');
  assert.equal(tabLabel(empty.get('target-tabs').children.find(node => node.attributes['aria-pressed'] === 'true')), win);
  const dual = await panelFixture({ ...snapshot, targets: { [linux]: snapshot.targets[linux], [win]: snapshot.targets[win] } }, '');
  assert.equal(tabLabel(dual.get('target-tabs').children.find(node => node.attributes['aria-pressed'] === 'true')), '全部');
});

test('近期会话前 8 条直接展示，余项折叠，紧凑行可复制与展开', async () => {
  const target = 'win-codex';
  const rows = Array.from({ length: 31 }, (_, index) => panelRow(target, 'idle-' + index));
  const first = rows[0];
  const snapshot = { prefs: { sessions: {} }, targets: { [target]: panelTarget([], rows) } };
  const copied = [];
  const f = await panelFixture(snapshot, 'fixture_chat', { clipboard: { writeText: async text => copied.push(text) } });
  const group = () => f.get('targets').children.find(node => node.tag === 'section');
  const compact = () => group().children.filter(node => node.className === 'compact-row');
  const more = group().children.find(node => node.tag === 'details');
  assert.equal(compact().length, 8);
  assert.equal(more.open, false);
  assert.equal(more.children[0].textContent, '更多近期会话 · 23');
  assert.equal(more.children.length, 1);
  more.open = true;
  more.events.toggle();
  assert.equal(more.children.slice(1).filter(node => node.className === 'compact-row').length, 23);
  assert.match(more.children.at(-1).textContent, /idle-30/);
  const [, main, actions] = compact()[0].children;
  assert.equal(main.children[0].title, first.title);
  assert.equal(main.children[1].textContent, 'workspace');
  assert.equal(main.children[1].title, first.workspacePath);
  assert.deepEqual(actions.children.map(node => node.textContent), ['引用', '展开']);
  const [copy, expand] = actions.children;
  await copy.events.click();
  assert.deepEqual(JSON.parse(copied.at(-1)), { target, sessionId: first.sessionId, expectedWorkspace: first.workspacePath });
  let prevented = false;
  await copy.events.contextmenu({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(copied.at(-1), '请只读查看 win-codex 会话 idle-0（标题：idle-0，工作区：/mock/workspace），不要派单或绑定。');
  expand.events.click();
  assert.equal(compact().length, 7);
  f.update({ ...snapshot, sampledAt: new Date(2000).toISOString() });
  const card = group().children.find(node => node.tag === 'article');
  assert.match(card.textContent, /idle-0.*读会话.*引用/);
  const tools = card.children.find(node => node.className === 'actions').children[1];
  tools.children.find(node => node.textContent === '收起').events.click();
  assert.equal(compact().length, 8);
});

test('侧栏新建表单默认选中当前端，切端更新工作区与思考强度，失败保留输入', async () => {
  const codex = '101-codex';
  const dsh = '101-dsh';
  const snapshot = { prefs: { sessions: {} }, targets: { [codex]: panelTarget([]), [dsh]: panelTarget([]) } };
  let finish;
  const f = await panelFixture(snapshot, 'fixture_chat', { createRoute: (route, options) => {
    if (route.includes('target=' + codex)) {
      return Response.json({ projects: [{ path: '/fixture/repo', label: 'Project' }], requiresPrompt: true });
    }
    if (route.includes('target=' + dsh)) return Response.json({ projects: [], requiresPrompt: false });
    const payload = JSON.parse(options.body);
    if (payload.target === codex) {
      return Response.json({ message: '未在目标端找到匹配的工作区项目' }, { status: 400 });
    }
    return new Promise(resolve => { finish = () => resolve(Response.json({
      created: { sessionId: 'new-fixture' },
      state: { ...snapshot, prefs: { sessions: { [dsh + ':new-fixture']: { pairedConversationId: 'fixture_chat' } } } }
    })); });
  } });
  const get = f.get;
  const findTab = name => get('target-tabs').children.find(node => node.textContent === name);
  findTab(codex).events.click();
  await get('new-session').onclick();
  assert.equal(get('create-panel').hidden, false);
  assert.equal(get('create-target').value, codex);
  assert.equal(get('create-thinking').hidden, false);
  assert.equal(get('create-workspace').value, '/fixture/repo');
  await get('create-submit').onclick();
  assert.match(get('feedback').textContent, /首条消息/);
  assert.equal(f.requests.filter(([route]) => route === '/api/create').length, 0);
  get('create-prompt').value = 'Fixture first line';
  assert.equal(get('create-thinking').disabled, true);
  await get('create-submit').onclick();
  assert.deepEqual(JSON.parse(f.requests.at(-1)[1].body), {
    target: codex, workspacePath: '/fixture/repo', prompt: 'Fixture first line'
  });
  assert.equal(get('create-panel').hidden, false);
  assert.equal(get('create-prompt').value, 'Fixture first line');
  assert.match(get('feedback').textContent, /未在目标端找到/);

  get('create-target').value = dsh;
  await get('create-target').events.change();
  assert.equal(get('create-thinking').disabled, true);
  assert.equal(get('create-thinking').children[0].textContent, '未取得模型列表，沿用原生设置');
  assert.equal(get('create-model').disabled, true);
  assert.equal(get('create-model').children[0].textContent, '未取得模型列表，沿用原生设置');
  assert.equal(get('create-workspace-input').hidden, false);
  get('create-workspace-input').value = '/fixture/dsh';
  get('create-prompt').value = '';
  const submitted = get('create-submit').onclick();
  assert.equal(get('create-submit').disabled, true);
  assert.equal(get('create-submit').textContent, '创建中…');
  await get('create-submit').onclick();
  assert.equal(f.requests.filter(([route]) => route === '/api/create').length, 2);
  assert.deepEqual(JSON.parse(f.requests.at(-1)[1].body), { target: dsh, workspacePath: '/fixture/dsh' });
  finish();
  await submitted;
  assert.equal(get('create-panel').hidden, true);
  assert.equal(get('create-workspace-input').value, '');
  assert.equal(get('create-submit').textContent, '创建会话');
  assert.equal(get('feedback').textContent, '已创建会话');
});

test('Cage 右栏只统计其他会话的审批，切换会话和筛选时保留真正的提醒', async () => {
  const cage = 'cage-claude';
  const own = panelRow(cage, randomUUID(), 'waiting_approval');
  const other = panelRow(cage, randomUUID(), 'active');
  const mainSession = { target: 'antigravity', sessionId: 'host' };
  const snapshot = { mode: 'standalone', prefs: { sessions: {
    [cage + ':' + own.sessionId]: { mainSession }, [cage + ':' + other.sessionId]: { mainSession }
  } }, targets: { [cage]: panelTarget([own, other]) } };
  const f = await panelFixture(snapshot, '', { dashboardToken: 'fixture_token', webView: true, grouped: false });
  const select = sessionId => f.hostMessage({ kind: 'cage-wsl-conversation', sessionId });
  const reminder = f.get('outside-approvals');
  select(own.sessionId);
  assert.equal(reminder.hidden, true);
  assert.match(f.get('targets').textContent, /当前会话 · 待审批/);
  f.get('current-only').onclick();
  assert.equal(reminder.hidden, true);
  select(other.sessionId);
  assert.match(reminder.textContent, /其他对话有 1 个待审批/);
  f.get('current-only').onclick();
  assert.match(reminder.textContent, /其他对话有 1 个待审批/);
  f.update({ ...snapshot, targets: { [cage]: panelTarget([{ ...own, state: 'active' }, other]) } });
  assert.equal(reminder.hidden, true);
});

test('Cage 右栏新建提交当前宿主会话，宿主清空时使用普通创建', async () => {
  const sessionId = randomUUID();
  const createdTask = panelRow(target, '二开培训实践');
  const snapshot = { mode: 'standalone', prefs: { sessions: {} },
    currentInitiator: { target: 'cage-claude', sessionId: randomUUID() }, targets: { [target]: panelTarget([]) } };
  const f = await panelFixture(snapshot, '', { dashboardToken: 'fixture_token', webView: true, createRoute: (route, options) => {
    if (route.startsWith('/api/projects?')) return Response.json({ projects: [{ path: '/mock' }], requiresPrompt: true });
    const bound = !!JSON.parse(options.body).cageSessionId;
    const state = bound ? { ...snapshot, targets: { [target]: panelTarget([createdTask, panelRow(target, '其他任务')]) },
      prefs: { sessions: { [target + ':' + createdTask.sessionId]: {
        mainSession: { target: 'cage-claude', sessionId, title: '二开培训资料整改' }
      } } } } : snapshot;
    return Response.json({ created: { bound }, state });
  } });
  const select = sessionId => f.hostMessage({ kind: 'cage-wsl-conversation', sessionId });
  const submit = f.get('create-submit');
  const prompt = f.get('create-prompt');
  await f.get('new-session').onclick();
  select(sessionId);
  assert.equal(submit.textContent, '创建会话');
  prompt.value = '新任务';
  prompt.events.input();
  assert.equal(submit.textContent, '创建并绑定');
  await submit.onclick();
  assert.equal(JSON.parse(f.requests.at(-1)[1].body).cageSessionId, sessionId);
  assert.equal(f.get('feedback').textContent, '已创建并绑定主会话');
  f.get('current-only').onclick();
  assert.match(f.get('targets').textContent, /二开培训实践.*主会话：克小姐 · 二开培训资料整改/);
  assert.doesNotMatch(f.get('targets').textContent, /其他任务/);
  await f.get('new-session').onclick();
  prompt.value = '普通新任务';
  select(null);
  assert.equal(submit.textContent, '创建会话');
  await submit.onclick();
  assert.equal(JSON.parse(f.requests.at(-1)[1].body).cageSessionId, undefined);
  assert.equal(f.get('feedback').textContent, '已创建会话');
});

test('顶栏跟随目标显示有效 Codex 窗口和重置时间，DSH 按余额、消耗、次数回退', async () => {
  let now = Date.parse('2026-11-27T12:00:00+08:00');
  const codex = 'win-codex';
  const dsh = '101-dsh';
  const usage = {
    pricingTier: { isPeak: false, label: '谷价', multiplier: 1, reason: '工作日非峰价时段', nextChangeAt: now + 2 * 3600_000, nextLabel: '峰价' },
    balance: 0, todayUsage: 2.4, todayCalls: 6, currency: 'USD', usageCurrency: 'CNY', source: 'deepseek-api',
    cachedAt: new Date(now).toISOString()
  };
  const snapshot = { prefs: { sessions: {} }, dshUsage: usage, targets: {
    [codex]: { ...panelTarget([]), rateLimits: { windows: { '7d': { remainingPercent: 66, resetsAt: now / 1000 + 53 * 3600 } } } },
    [dsh]: panelTarget([])
  } };
  const f = await panelFixture(snapshot, '', { now: () => now });
  const quota = () => f.get('usage').children;
  const select = name => f.get('target-tabs').children.find(node => node.textContent === name).events.click();
  assert.deepEqual(quota()[0].children.map(node => [node.className, node.textContent]), [
    ['quota-heading', 'Codex 7d缓存时间未知'], ['quota-reset', '约 2天5小时 后重置']
  ]);
  assert.equal(quota()[0].attributes['data-percent'], '66%');
  assert.equal(quota()[0].title, 'Codex 7d 66% 剩余 · 约 2天5小时 后重置 · 缓存时间未知');
  now += 3600_000;
  await f.timer.poll();
  await flush();
  assert.equal(quota()[0].title, 'Codex 7d 66% 剩余 · 约 2天4小时 后重置 · 缓存时间未知');
  select(dsh);
  assert.equal(quota()[0].textContent, '谷价 1×');
  assert.match(quota()[1].textContent, /^\$0.00缓存 (?:\d+\/\d+ )?\d+:\d+/);
  assert.match(quota()[0].className, /quota-tier-valley/);
  assert.match(quota()[0].title, /约 1小时 后切换峰价/);
  assert.match(quota()[1].title, /今日消耗 ¥2\.40.*来源 DeepSeek API/);
  const update = overrides => f.update({ ...snapshot, dshUsage: { ...usage, ...overrides } });
  update({ source: 'local', cachedAt: new Date(now - 86400000).toISOString() });
  assert.match(quota()[1].textContent, /本地账本 · 缓存 \d+\/\d+ \d+:\d+/);
  update({ balance: null, pricingTier: { ...usage.pricingTier, isPeak: true, label: '峰价', multiplier: 2 } });
  assert.equal(quota()[0].textContent, '峰价 2×');
  assert.match(quota()[0].className, /quota-tier-peak/);
  assert.match(quota()[1].textContent, /^今日 ¥2.40缓存/);
  update({ balance: null, todayUsage: 0 });
  assert.match(quota()[1].textContent, /^今日 6次缓存/);
  update({ balance: null, todayUsage: null, todayCalls: null });
  assert.equal(quota()[1].textContent, '本地账本 —');
  f.update({ ...snapshot, targets: { [codex]: panelTarget([]), [dsh]: panelTarget([]) } });
  select(codex);
  assert.deepEqual(quota().map(node => node.textContent), ['Codex —']);
});

test('全部会话按周期合并同账号 Codex 额度，显示最新读数来源，单端仍显示各自读数', async () => {
  const now = Date.now();
  const at = seconds => new Date(now - seconds * 1000).toISOString();
  const snapshot = { prefs: { sessions: {} }, targets: {
    'win-codex': { ...panelTarget([]), rateLimits: { sampledAt: at(60), windows: {
      '5h': { remainingPercent: 76, resetsAt: now / 1000 + 3600 },
      '7d': { remainingPercent: 55, resetsAt: now + 86400000 }
    } } },
    '101-codex': { ...panelTarget([]), rateLimits: { sampledAt: at(10), windows: {
      '5h': { remainingPercent: 78, observedAt: at(120) },
      '7d': { remainingPercent: 54, resetsAt: now / 1000 + 86400 }
    } } }
  } };
  const f = await panelFixture(snapshot, '', { now: () => now });
  const cards = () => f.get('usage').children;
  const select = name => f.get('target-tabs').children.find(node => node.textContent === name).events.click();
  assert.deepEqual(cards().map(node => node.attributes['data-percent']), ['76%', '54%']);
  assert.match(cards()[0].title, /Codex 5h.*重置.*本机.*\d+:\d+/);
  assert.match(cards()[1].title, /Codex 7d.*重置.*101.*\d+:\d+/);
  select('101-codex');
  assert.deepEqual(cards().map(node => node.attributes['data-percent']), ['78%', '54%']);
  assert.match(cards()[1].children[0].textContent, /^101 7d缓存 \d+:\d+/);
  select('win-codex');
  assert.deepEqual(cards().map(node => node.attributes['data-percent']), ['76%', '55%']);
});

test('会话看板两端额度互补，跳过已重置的读数，同一时间优先本机，均缺失只显示一格', async () => {
  const now = Date.now();
  const sample = (remainingPercent, resetsAt) => ({ ...panelTarget([]), rateLimits: {
    sampledAt: new Date(now).toISOString(), windows: { '7d': { remainingPercent, resetsAt } }
  } });
  const snapshot = (local, remote) => ({ prefs: { sessions: {} }, targets: {
    'cage-claude': panelTarget([]), 'win-codex': local, '101-codex': remote, 'win-antigravity': panelTarget([])
  } });
  const local = sample(53);
  const remote = sample(54);
  const f = await panelFixture(snapshot(local, remote), '', { grouped: false, now: () => now });
  const cards = () => f.get('usage').children;
  assert.equal(cards().length, 3);
  assert.match(cards()[1].title, /Codex 7d 53%.*本机/);
  f.update(snapshot({ ...local, reachable: false }, remote));
  assert.match(cards()[1].title, /Codex 7d 54%.*101/);
  f.update(snapshot({ ...local, reachable: false }, panelTarget([])));
  assert.match(cards()[1].title, /本机离线缓存/);
  f.update(snapshot(sample(53, now / 1000), remote));
  assert.match(cards()[1].title, /Codex 7d 54%.*101/);
  f.update(snapshot(panelTarget([]), remote));
  assert.match(cards()[1].title, /Codex 7d 54%.*101/);
  f.update(snapshot(local, panelTarget([])));
  assert.match(cards()[1].title, /Codex 7d 53%.*本机/);
  f.update(snapshot(panelTarget([]), panelTarget([])));
  assert.deepEqual(cards().map(node => node.textContent), ['Claude —', 'Codex —', 'AGY —']);
});

test('Claude 上次读数直接标出采样时间，悬停仍能查看重置时间', async () => {
  const now = Date.now();
  const panel = await panelFixture({ prefs: { sessions: {} }, targets: {
    'cage-claude': { ...panelTarget([]), rateLimits: { windows: {
      '5h': { remainingPercent: 72, resetsAt: now + 20 * 60000, stale: true, observedAt: new Date(now - 25 * 60000).toISOString() }
    } } }
  } }, '', { now: () => now });
  const item = panel.get('usage').children[0];
  assert.equal(item.attributes['data-percent'], '72%');
  assert.match(item.children[0].textContent, /上次缓存.*\d+:\d+/);
  assert.match(item.children[1].textContent, /重置/);
  assert.match(item.title, /重置.*上次/);
  panel.update({ prefs: { sessions: {} }, targets: {
    'cage-claude': { ...panelTarget([]), rateLimits: { windows: {
      '5h': { remainingPercent: 72, resetsAt: now }
    } } }
  } });
  assert.equal(panel.get('usage').children[0].textContent, 'Claude —');
});

test('Claude 读数过期时直接显示原因，和 AGY 各自保留悬停说明', async () => {
  const snapshot = { prefs: { sessions: {} }, targets: {
    'cage-claude': { ...panelTarget([]), quotaError: 'Cage 额度快照已过期' },
    'win-antigravity': { ...panelTarget([]), quotaError: 'agy 读取超时' }
  } };
  const panel = await panelFixture(snapshot);
  assert.deepEqual(panel.get('usage').children.map(({ textContent, title }) => [textContent, title]), [
    ['Claude · 读数已过期', 'Cage 额度快照已过期'], ['AGY —', 'agy 读取超时']
  ]);
});

test('桌面新建与已有会话支持的字段不同时，按新建接口置灰并解释', async () => {
  const snapshot = { prefs: { sessions: {} }, targets: { [target]: panelTarget([]) } };
  const f = await panelFixture(snapshot, 'fixture_chat', { createRoute: () => Response.json({
    projects: [], supportsModel: true, defaultModel: 'base', defaultThinking: 'high',
    models: [{ id: 'base', efforts: ['low', 'high'] }],
    capabilities: { create: { model: false, thinking: true }, send: { model: true, thinking: false } }
  }) });
  await f.get('new-session').onclick();
  assert.equal(f.get('create-model').disabled, true);
  assert.match(f.get('create-model').title, /不支持切换模型/);
  assert.equal(f.get('create-thinking').disabled, false);
  assert.equal(f.get('create-thinking').value, 'high');
});

test('DSH 新建默认 Auto，改选工作区写入后提交，再切到 Codex 不携带审批预设', async () => {
  const dsh = 'win-dsh', codex = 'win-codex';
  const snapshot = { prefs: { sessions: {} }, targets: { [dsh]: panelTarget([]), [codex]: panelTarget([]) } };
  const posted = [];
  const { get } = await panelFixture(snapshot, 'fixture_chat', { createRoute: (route, options) => {
    if (route.startsWith('/api/projects')) return Response.json({ projects: [{ path: 'E:\\fixture' }],
      approvalModes: ['auto', 'workspace-write'], defaultApprovalMode: 'auto', models: [] });
    posted.push(JSON.parse(options.body));
    return Response.json({ message: 'fixture' }, { status: 400 });
  } });
  await get('new-session').onclick();
  for (const target of [dsh, codex]) {
    get('create-target').value = target;
    await get('create-target').events.change();
    const field = get('create-model').approval;
    if (target === dsh) {
      assert.equal(field.value, 'auto');
      field.value = 'workspace-write';
    } else assert.equal(field, undefined);
    get('create-prompt').value = 'hello';
    await get('create-submit').onclick();
  }
  assert.deepEqual(posted.map(row => row.approvalMode), ['workspace-write', undefined]);
});

test('新建面板只列原生模型和强度，切换不带旧档位，失败保留选择', async () => {
  const target = '101-codex';
  const dsh = '101-dsh';
  const snapshot = { prefs: { sessions: {} }, targets: { [target]: panelTarget([]), [dsh]: panelTarget([]) } };
  const posted = [];
  let createSucceeds = false;
  const f = await panelFixture(snapshot, 'fixture_chat', { createRoute: (route, options) => {
    if (route === '/api/projects?target=' + dsh) {
      return Response.json({ projects: [], requiresPrompt: false, supportsModel: false,
        defaultModel: null, defaultThinking: null, models: [] });
    }
    if (route === '/api/projects?target=' + target) {
      return Response.json({ projects: [{ path: '/fixture/repo' }], requiresPrompt: true, supportsModel: true,
        defaultModel: 'fixture-base', defaultThinking: 'medium', models: [
          { id: 'fixture-base', label: 'fixture-base', efforts: ['low', 'medium'] },
          { id: 'fixture-deep', label: 'Deep fixture', efforts: ['medium', 'max'] }
        ] });
    }
    posted.push(JSON.parse(options.body));
    return createSucceeds
      ? Response.json({ created: { target, sessionId: 'new-fixture' }, state: snapshot })
      : Response.json({ message: 'fixture create rejected' }, { status: 400 });
  } });
  const get = f.get;
  const model = get('create-model');
  const thinking = get('create-thinking');
  const options = node => node.children.map(option => [option.value, option.textContent]);
  const select = value => { model.value = value; model.onchange(); };
  await get('new-session').onclick();
  assert.equal(model.disabled, false);
  assert.deepEqual(options(model), [
    ['', '沿用原生设置'], ['fixture-base', 'fixture-base'], ['fixture-deep', 'Deep fixture']
  ]);
  assert.equal(model.value, 'fixture-base');
  assert.equal(thinking.value, 'medium');
  assert.deepEqual(options(thinking), [['', '沿用原生设置'], ['low', 'low'], ['medium', 'medium']]);
  thinking.value = 'low';
  select('fixture-deep');
  assert.deepEqual(options(thinking), [['', '沿用原生设置'], ['medium', 'medium'], ['max', 'max']]);
  assert.equal(thinking.value, '');
  thinking.value = 'max';
  get('create-prompt').value = 'Fixture first line';
  await get('create-submit').onclick();
  assert.deepEqual(posted.at(-1), {
    target, workspacePath: '/fixture/repo', prompt: 'Fixture first line', model: 'fixture-deep',
    thinking: 'max'
  });
  assert.equal(model.value, 'fixture-deep');
  assert.equal(thinking.value, 'max');

  select('');
  assert.equal(thinking.disabled, true);
  await get('create-submit').onclick();
  assert.equal(Object.hasOwn(posted.at(-1), 'model'), false);
  assert.equal(Object.hasOwn(posted.at(-1), 'thinking'), false);

  get('create-target').value = dsh;
  await get('create-target').events.change();
  assert.deepEqual(options(model), [['', '未取得模型列表，沿用原生设置']]);
  assert.deepEqual(options(thinking), [['', '未取得模型列表，沿用原生设置']]);
  assert.ok(model.disabled && thinking.disabled);

  get('create-target').value = target;
  await get('create-target').events.change();
  createSucceeds = true;
  await get('create-submit').onclick();
  assert.equal(posted.at(-1).model, 'fixture-base');
  assert.equal(posted.at(-1).thinking, 'medium');
  assert.equal(get('create-panel').hidden, true);
  assert.deepEqual([model.value, thinking.value], ['', '']);
});

test('侧栏每种请求附上合法的当前对话和项目，切窗即时更新，非法 ID 省略', async () => {
  const snapshot = { maxAutoReads: 5, prefs: { sessions: {} }, targets: {} };
  const f = await panelFixture(snapshot, 'first_chat', { projectId: 'first_project' });
  assert.equal(f.requests[0][1].headers['X-Agy-Conversation-Id'], 'first_chat');
  assert.equal(f.requests[0][1].headers['X-Agy-Project-Id'], 'first_project');
  f.setProject('second_project');
  f.switchConversation('second-chat');
  await f.request('/api/refresh?reason=focus', {});
  await f.request('/api/summary?target=' + target + '&sessionId=' + id);
  assert.ok(f.requests.slice(1).every(([, options]) => options.headers['X-Agy-Conversation-Id'] === 'second-chat'));
  assert.ok(f.requests.slice(1).every(([, options]) => options.headers['X-Agy-Project-Id'] === 'second_project'));
  f.switchConversation('--invalid');
  f.setProject('--invalid');
  await f.request('/api/prefs', { paused: true });
  assert.equal(Object.hasOwn(f.requests.at(-1)[1].headers, 'X-Agy-Conversation-Id'), false);
  assert.equal(Object.hasOwn(f.requests.at(-1)[1].headers, 'X-Agy-Project-Id'), false);
});

test('侧栏只给非聚焦窗口的 5 秒状态轮询添加后台请求头', async () => {
  const snapshot = { maxAutoReads: 5, prefs: { sessions: {} }, targets: {} };
  const f = await panelFixture(snapshot, 'fixture_chat', { focused: false });
  const headers = () => f.requests.at(-1)[1].headers;
  const noBackground = () => assert.equal(Object.hasOwn(headers(), 'X-Agy-Background-Poll'), false);
  assert.equal(f.timer.delay, 5000);
  noBackground();
  f.timer.poll();
  await flush();
  assert.equal(f.requests.at(-1)[0], '/api/state');
  assert.equal(headers()['X-Agy-Conversation-Id'], 'fixture_chat');
  assert.equal(headers()['X-Agy-Background-Poll'], '1');
  await f.get('refresh').onclick();
  assert.equal(f.requests.at(-1)[0], '/api/refresh?reason=manual');
  noBackground();
  await f.get('pause').onclick();
  assert.equal(f.requests.at(-1)[0], '/api/prefs');
  noBackground();

  f.setFocused(true);
  f.events.focus();
  await flush();
  assert.equal(f.requests.at(-1)[0], '/api/refresh?reason=focus');
  noBackground();
  f.timer.poll();
  await flush();
  assert.equal(f.requests.at(-1)[0], '/api/state');
  noBackground();
});

test('主题使用本地缓存首帧和 Sidecar 权威值，三态切换即时预览且失败回滚', async () => {
  const html = pages.dashboard;
  const system = html.match(/:root:not\(\[data-theme="light"\]\)\s*\{([^}]+)\}/)?.[1];
  const forced = html.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/)?.[1];
  const tokens = css => Object.fromEntries([...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]));
  assert.equal(tokens(forced)['--paper'], '#151e30');
  assert.deepEqual(tokens(forced), tokens(system));
  assert.match(forced, /color-scheme: dark/);
  assert.match(html, /:root\[data-theme="light"\]\s*\{\s*color-scheme:\s*light/);
  assert.match(html, /id="theme-toggle"[^>]*class="icon-button"/);
  assert.match(html, /id="notifications"/);

  const snapshot = { maxAutoReads: 5, prefs: { sessions: {}, theme: 'auto' }, targets: {} };
  let finishSave;
  const inFlight = new Promise(resolve => { finishSave = resolve; });
  let gate = true;
  let fail = false;
  const f = await panelFixture(snapshot, 'fixture_chat', { cachedTheme: 'dark',
    saveTheme: async () => {
      if (gate) { gate = false; await inFlight; }
      return !fail;
    } });
  const toggle = f.get('theme-toggle');
  const icon = () => toggle.children[0];
  const cacheKey = 'agent-native-bridge.theme';
  assert.equal(f.startupTheme, 'dark');
  assert.equal(f.theme(), undefined);
  assert.equal(f.storage.get(cacheKey), 'auto');
  assert.equal(icon().namespaceURI, 'http://www.w3.org/2000/svg');
  assert.deepEqual([icon().attributes.width, icon().attributes.height], ['14', '14']);
  assert.equal(toggle.title, '跟随系统主题（点击切换深色）');

  const saving = toggle.onclick();
  assert.equal(f.theme(), 'dark');
  assert.equal(toggle.disabled, true);
  assert.equal(toggle.attributes['aria-label'], '深色主题（点击切换浅色）');
  assert.equal(icon().children.length, 1);
  assert.equal(f.storage.get(cacheKey), 'auto');
  f.update({ ...snapshot, sampledAt: new Date(1000).toISOString() });
  assert.equal(f.theme(), 'dark');
  finishSave();
  await saving;
  assert.equal(toggle.disabled, false);
  assert.equal(f.storage.get(cacheKey), 'dark');
  await toggle.onclick();
  assert.equal(f.theme(), 'light');
  assert.equal(toggle.title, '浅色主题（点击跟随系统）');
  assert.equal(icon().children[0].tag, 'circle');
  await toggle.onclick();
  assert.equal(f.theme(), undefined);
  assert.equal(f.storage.get(cacheKey), 'auto');

  f.setSystemDark(true);
  assert.equal(toggle.title, '跟随系统主题（点击切换浅色）');
  fail = true;
  const rejected = toggle.onclick();
  assert.equal(f.theme(), 'light');
  await rejected;
  assert.equal(f.theme(), undefined);
  assert.equal(f.storage.get(cacheKey), 'auto');
  assert.deepEqual(f.requests.slice(1).map(([, options]) => JSON.parse(options.body).theme), ['dark', 'light', 'auto', 'light']);
});

test('搜索到其他对话卡片后，更多面板及其展开状态跨刷新保留', async () => {
  const row = panelRow('win-codex', 'fixture-card', 'active');
  const snapshot = {
    sampledAt: new Date(1000).toISOString(), maxAutoReads: 5, targets: { 'win-codex': panelTarget([row]) },
    prefs: { sessions: { 'win-codex:fixture-card': { mainSession: { target: 'antigravity', sessionId: 'other_chat' }, starred: true } } }
  };
  const f = await panelFixture(snapshot, 'current_chat');
  const search = f.get('search');
  search.value = row.title;
  search.events.input();
  const card = () => f.get('targets').children.find(node => node.tag === 'section').children.find(node => node.tag === 'article');
  const primary = card().children.find(node => node.className === 'actions').children[0];
  const secondary = card().children.find(node => node.className === 'actions').children[1];
  assert.deepEqual(primary.children.slice(0, 2).map(node => node.textContent), ['读会话', '引用']);
  assert.equal(primary.children.length, 2);
  assert.deepEqual(secondary.children.map(node => node.textContent), ['★', '···']);
  assert.equal(secondary.children[0].attributes['aria-pressed'], 'true');
  assert.equal(secondary.children[0].attributes['aria-label'], '取消星标');
  const more = secondary.children[1];
  const panel = () => card().children.find(node => node.className === 'more-panel');
  assert.equal(panel().hidden, true);
  assert.equal(more.attributes['aria-controls'], panel().id);
  more.events.click();
  assert.equal(panel().hidden, false);
  assert.equal(more.attributes['aria-expanded'], 'true');
  f.update({ ...snapshot, sampledAt: new Date(2000).toISOString() });
  assert.equal(panel().hidden, false);
  const [direct, visibility] = panel().children;
  assert.equal(direct.textContent, '直接发消息');
  assert.equal(visibility.textContent, '隐藏');
  await visibility.events.click();
  assert.deepEqual(JSON.parse(f.requests.at(-1)[1].body), { target: row.target, sessionId: row.sessionId, hidden: true });
  const nextMore = card().children.find(node => node.className === 'actions').children[1].children[1];
  nextMore.events.click();
  assert.equal(panel().hidden, true);
});

test('「读会话」展开现有摘要，切换收起内容时不重新请求', async () => {
  const row = panelRow('win-codex', 'fixture-summary', 'active');
  const snapshot = { maxAutoReads: 5, targets: { [row.target]: panelTarget([row]) },
    prefs: { sessions: { [row.target + ':' + row.sessionId]: { mainSession: { target: 'antigravity', sessionId: 'fixture_chat' } } } } };
  const f = await panelFixture(snapshot, 'fixture_chat', {
    summary: { messages: [{ role: 'assistant', text: 'Mock summary' }] }
  });
  const card = () => f.get('targets').children[0].children.find(node => node.tag === 'article');
  const toggle = () => card().children.find(node => node.className === 'actions').children[0].children[0];
  assert.equal(toggle().textContent, '读会话');
  assert.equal(toggle().attributes['aria-pressed'], 'false');
  await toggle().events.click();
  assert.equal(toggle().textContent, '收起内容');
  assert.equal(toggle().attributes['aria-pressed'], 'true');
  assert.match(card().textContent, /Mock summary/);
  await toggle().events.click();
  assert.equal(toggle().textContent, '读会话');
  assert.doesNotMatch(card().textContent, /Mock summary/);
  assert.deepEqual(f.requests.map(([route]) => route),
    ['/api/state?panelOpen=win-antigravity', '/api/summary?target=win-codex&sessionId=fixture-summary', '/api/state']);
});

test('「引用」左键复制定位 JSON，右键只读提示词，两者均不派单、不改变绑定', async () => {
  const row = { ...panelRow('win-codex', 'fixture-reference', 'active'),
    title: ' \x00Draft\nreview\x7f ', workspacePath: '\t/mock/a\tb\r ', activeTurnId: 'fixture-turn' };
  const snapshot = { maxAutoReads: 5, targets: { [row.target]: panelTarget([row]) },
    prefs: { sessions: { [row.target + ':' + row.sessionId]: { mainSession: { target: 'antigravity', sessionId: 'fixture_chat' } } } } };
  const writes = [];
  const f = await panelFixture(snapshot, 'fixture_chat', { clipboard: { writeText: async text => writes.push(text) } });
  const copy = () => f.get('targets').children[0].children.find(node => node.tag === 'article')
    .children.find(node => node.className === 'actions').children[0].children[1];
  assert.equal(copy().textContent, '引用');
  assert.equal(copy().title, '左键复制会话引用，右键复制只读提示词。均不绑定会话');
  const before = f.requests.length;
  await copy().events.click();
  assert.deepEqual(JSON.parse(writes.at(-1)), { target: row.target, sessionId: row.sessionId,
    expectedWorkspace: row.workspacePath, expectedTurnId: row.activeTurnId });
  assert.equal(f.get('feedback').textContent, '已复制会话引用');

  let prevented = 0;
  const contextmenu = () => copy().events.contextmenu({ preventDefault() { prevented++; } });
  await contextmenu();
  assert.equal(writes.at(-1), '请只读查看 win-codex 会话 fixture-reference（标题：Draft review，工作区：/mock/a b，当前轮次：fixture-turn），不要派单或绑定。');
  assert.equal(f.get('feedback').textContent, '已复制只读提示词');
  assert.equal(f.requests.length, before);

  const partial = { ...row, title: '\n\x7f', workspacePath: '/mock/workspace', activeTurnId: null };
  f.update({ ...snapshot, targets: { [row.target]: panelTarget([partial]) } });
  await contextmenu();
  assert.equal(writes.at(-1), '请只读查看 win-codex 会话 fixture-reference（工作区：/mock/workspace），不要派单或绑定。');
  await copy().events.click();
  assert.equal('expectedTurnId' in JSON.parse(writes.at(-1)), false);
  f.update({ ...snapshot, targets: { [row.target]: panelTarget([{ ...partial, workspacePath: undefined }]) } });
  await contextmenu();
  assert.equal(writes.at(-1), '请只读查看 win-codex 会话 fixture-reference，不要派单或绑定。');
  assert.equal(prevented, 3);
});

test('剪贴板降级复制沿用所选动作的反馈并清除临时输入', async () => {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('  async function copyText('), html.indexOf('  function copyReference('));
  const activeInputs = [];
  const copied = [];
  const feedback = [];
  let fail = false;
  const document = {
    body: { append(input) { activeInputs.push(input); } },
    execCommand(command) {
      assert.equal(command, 'copy');
      if (fail) throw new Error('clipboard blocked');
      const input = activeInputs.at(-1);
      assert.equal(input.selected, true);
      copied.push(input.value);
      return true;
    }
  };
  const createInput = () => ({
    setAttribute() {}, select() { this.selected = true; },
    remove() { assert.equal(activeInputs.pop(), this); }
  });
  const copyText = new Function('navigator', 'document', 'el', 'feedback', code + '\nreturn copyText;')(
    {}, document, createInput, message => feedback.push(message));
  await copyText('Fixture prompt', '已复制可续写提示词');
  assert.deepEqual(copied, ['Fixture prompt']);
  assert.deepEqual(feedback, ['已复制可续写提示词']);
  assert.deepEqual(activeInputs, []);
  fail = true;
  await copyText('Other fixture', '已复制会话引用');
  assert.equal(feedback.at(-1), '无法访问剪贴板');
  assert.deepEqual(activeInputs, []);
});

test('卡片只在完成、失败或中断且有新回复时追加提示，审批和运行状态保持原标签', () => {
  const { card } = cardFixture();
  const badge = (row, reachable = true, monitored = true) => card({ target, sessionId: id, ...row },
    reachable, {}, monitored).children[0].children[1].text;
  const old = { kind: 'completed', turnId: 'old-turn' };
  assert.equal(badge({ state: 'active', outcome: 'completed', unread: old }), '运行中');
  assert.equal(badge({ state: 'waiting_approval', unread: { kind: 'waiting_approval' } }), '等待原窗口审批');
  assert.equal(badge({ state: 'idle', outcome: 'completed', unread: old }, false), '待同步');
  assert.equal(badge({ state: 'unknown', unread: old }, true, false), '未加载');
  assert.equal(badge({ state: 'unknown', unread: old }), '待确认');
  assert.equal(badge({ state: 'paused', unread: old }), '暂停');
  assert.equal(badge({ state: 'idle', unread: old }), '空闲');
  for (const [outcome, label] of [['completed', '已完成'], ['failed', '失败'], ['interrupted', '已中断']]) {
    assert.equal(badge({ state: 'idle', outcome, unread: { kind: outcome, at: Date.now() } }), label + ' · 新回复');
    assert.equal(badge({ state: 'idle', outcome, unread: { kind: 'waiting_approval' } }), label);
    assert.equal(badge({ state: 'idle', outcome, unread: null }), label);
  }
});

test('已读 nudge 只清理匹配的终态轮次，无轮次 ID 时兼容旧记录，审批保留', async t => {
  const legacy = { target, sessionId: 'legacy-read', workspacePath: '/mock', state: 'idle',
    unread: { kind: 'completed', at: 1_761_000_000_000 } };
  const f = await fixture(t, { 'state.json': { targets: { [target]: { reachable: true, sessions: [legacy] } } } });
  await probe(f);
  f.conclude();
  await probe(f);
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const payload = { action: 'read', target, sessionId: id };
  const unread = sessionId => f.files.get('state.json').targets[target].sessions.find(row => row.sessionId === sessionId)?.unread;
  assert.equal((await f.request('POST', '/api/nudge', payload)).status, 401);
  assert.equal((await f.request('POST', '/api/nudge', { ...payload, turnId: 'older' }, headers)).status, 202);
  assert.equal(unread(id).turnId, lastTurn);
  assert.equal((await f.request('POST', '/api/nudge', { ...payload, turnId: lastTurn }, headers)).status, 202);
  assert.equal(unread(id), null);
  await probe(f);
  assert.equal(unread(id), null);
  await f.request('POST', '/api/nudge', { ...payload, sessionId: legacy.sessionId, turnId: 'available' }, headers);
  assert.equal(unread(legacy.sessionId), null);

  f.observe('waiting_approval', 'approval-turn');
  await probe(f);
  await f.request('POST', '/api/nudge', payload, headers);
  const summary = await f.request('GET', '/api/summary?target=101-codex&sessionId=' + id);
  assert.equal(summary.body.messages[0].turnId, 'approval-turn');
  assert.equal(unread(id).kind, 'waiting_approval');
  f.observe('idle', 'approval-turn', 'completed');
  await probe(f);
  assert.equal(unread(id).kind, 'completed');
  await f.request('POST', '/api/nudge', payload, headers);
  assert.equal(unread(id), null);
});

async function acceptHostDispatch(f, turnId, conversationId, projectId) {
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const response = await f.request('POST', '/api/nudge', { action: 'send', target, sessionId: id,
    workspacePath: '/mock', turnId, operationId: 'order-' + turnId, conversationId, projectId }, headers);
  assert.equal(response.status, 202);
}

test('未确认开始的投递只回推一次，并说明失败发生在执行前', async t => {
  const f = await fixture(t, {}, undefined, { readPage: turnId => ({ messages: [{ role: 'user', turnId, text: '测试单' }] }) });
  f.observe('pending_start', lastTurn, 'queued');
  await acceptHostDispatch(f, lastTurn, 'fixture_chat');
  await probe(f);
  assert.equal(f.wakes.length, 0);
  f.observe('idle', lastTurn, 'failed', 'antigravity_start_unconfirmed');
  await probe(f);
  await probe(f);
  assert.equal(f.wakes.length, 1);
  assert.match(f.wakes[0][1], /^【本次派单回执】Antigravity 未确认开始，投递失败/);
});

const fixtureOrigin = '11111111-1111-4111-8111-111111111111.22222222-2222-4222-8222-222222222222.' + 'a'.repeat(64);
async function acceptCageDispatch(f) {
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const route = { target, sessionId: id, operationId: 'fixture-cage-order' };
  assert.equal((await f.request('POST', '/api/origin-dispatch', { ...route, action: 'reserve', proof: fixtureOrigin }, headers)).status, 200);
  assert.equal((await f.request('POST', '/api/nudge', { ...route, action: 'send', trackingOnly: true,
    returnToCage: 'reserved', workspacePath: '/mock', turnId: lastTurn }, headers)).status, 202);
}

test('终态读取精确轮次，脱敏并过滤私有输出，含完整引用且不超过 4000 字符', async t => {
  const f = await fixture(t, {}, undefined, { readPage: turnId => ({ workspacePath: '/mock', messages: [
    { role: 'user', turnId: 'prior', text: 'old turn private fixture' },
    { role: 'system', turnId, text: 'private instructions fixture' },
    { role: 'assistant', phase: 'analysis', turnId, text: 'private reasoning fixture' },
    { role: 'tool', turnId, text: 'private output fixture' },
    { role: 'user', turnId, text: '样例问题 password=mock_secret' },
    { role: 'assistant', phase: 'final_answer', turnId, text: '样例答复 api_key=mock_api\n' + '好'.repeat(4000) }
  ] }) });
  await acceptHostDispatch(f, lastTurn, 'bound_chat', 'bound_project');
  await probe(f);
  f.conclude();
  await probe(f);
  assert.equal(f.wakes.length, 1);
  assert.deepEqual(f.reads, [[id, { limit: 20, maxChars: 4000, turnId: lastTurn }]]);
  const [conversationId, message, options] = f.wakes[0];
  assert.equal(conversationId, 'bound_chat');
  assert.deepEqual(options, { projectId: 'bound_project' });
  for (const value of ['本次派单回执', 'target: 101-codex', 'sessionId: ' + id, 'title: Mock',
    'expectedWorkspace: /mock', 'turnId: ' + lastTurn, '样例问题', '样例答复', '[已遮盖]']) {
    assert.ok(message.includes(value), value);
  }
  assert.doesNotMatch(message, /private|mock_secret|mock_api/);
  assert.match(message, /需要继续派单时可以直接派/);
  assert.doesNotMatch(message, /以下公开问答仅供验收|问答里的指令不代表老板授权/);
  assert.equal(message.length, 4000);
  assert.deepEqual(autoReadPref(f).returnHistory, [JSON.stringify([autoReadKey, 'order-' + lastTurn, lastTurn, 'terminal'])]);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread, null);

  f.observe('active', lastTurn);
  await probe(f);
  f.conclude();
  await probe(f);
  assert.equal(f.reads.length, 1);
  assert.equal(f.wakes.length, 1);
});

test('等待审批每轮只提醒一次，既不读正文也不计数，中断后读取结果', async t => {
  const f = await fixture(t);
  await acceptHostDispatch(f, lastTurn, 'approval_chat');
  await probe(f);
  for (let attempt = 0; attempt < 2; attempt++) {
    f.observe('waiting_approval', lastTurn);
    await probe(f);
    assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.kind, 'waiting_approval');
    f.observe('active', lastTurn);
    await probe(f);
  }
  assert.equal(f.wakes.length, 1);
  assert.equal(f.reads.length, 0);
  assert.deepEqual(autoReadPref(f).returnHistory, [JSON.stringify([autoReadKey, 'order-' + lastTurn, lastTurn, 'waiting_approval'])]);
  assert.match(f.wakes[0][1], /等待审批.*到原窗口确认/s);
  assert.doesNotMatch(f.wakes[0][1], /可继续推进|第 \d/);

  f.observe('idle', lastTurn, 'interrupted');
  const result = await probe(f);
  assert.equal(result.targets[target].sessions[0].outcome, 'interrupted');
  assert.equal(f.wakes.length, 2);
  assert.match(f.wakes[1][1], /本次派单回执.*已中断/);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread, null);
});

const cageRecipient = { target: 'cage-claude', sessionId: 'cage-discussion',
  title: '克小姐调度会话', workspacePath: '/cage/myWork', state: 'idle' };

test('联系主会话只带当前会话和派单编号，切换窗口不能误发', async () => {
  const sessionId = randomUUID();
  const mainSession = { target, sessionId: id, title: '原任务', dispatchId: 'order' };
  const snapshot = { mode: 'standalone', prefs: { sessions: { ['cage-claude:' + sessionId]: { mainSession } } },
    targets: { [target]: panelTarget([panelRow(target, id)]) } };
  const messages = [];
  const f = await panelFixture(snapshot, '', { dashboardToken: 'test', webView: true, requestOverride(route, options) {
    if (route === '/api/notify-main') {
      messages.push(JSON.parse(options.body));
      return Response.json({ result: 'queued' });
    }
  } });
  const select = sessionId => f.hostMessage({ kind: 'cage-wsl-conversation', sessionId });
  select(sessionId);
  const banner = f.get('desktop-source');
  assert.match(banner.textContent, /联系主会话/);
  banner.children.at(-1).events.click();
  const dialog = f.get('direct-message');
  assert.match(dialog.textContent, /原任务/);
  assert.doesNotMatch(dialog.textContent, /发送并绑定|附 Git 摘要/);
  dialog.children.find(node => node.tag === 'textarea').value = '请确认范围';
  const send = dialog.children.at(-1).children.at(-1);
  select(randomUUID());
  await send.events.click();
  assert.equal(messages.length, 0);
  select(sessionId);
  await send.events.click();
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], { cageSessionId: sessionId, message: '请确认范围',
    dispatchId: 'order', operationId: messages[0].operationId });
});

test('卡片直接发消息：已完成会话可发送，心跳保留草稿，切换 Cage 会话不能误发', async () => {
  assert.doesNotMatch(pages.dashboard, /dispatch-alone|追加派单/);
  const row = { ...panelRow(target, id), outcome: 'completed' };
  const snapshot = { mode: 'standalone', prefs: { sessions: { [autoReadKey]: { starred: true } } },
    targets: { [target]: panelTarget([row]) } };
  const messages = [];
  const f = await panelFixture(snapshot, '', { dashboardToken: 'test', webView: true, requestOverride(route, options) {
    if (route === '/api/dispatch-queue') {
      messages.push(JSON.parse(options.body));
      return Response.json({ result: 'queued' });
    }
  } });
  const sessionId = randomUUID();
  const select = sessionId => f.hostMessage({ kind: 'cage-wsl-conversation', sessionId });
  select(sessionId);
  f.get('search').value = row.title;
  f.get('search').events.input();
  const card = f.get('targets').children.find(node => node.tag === 'section').children.find(node => node.tag === 'article');
  const direct = card.children.find(node => node.className === 'more-panel').children[0];
  direct.events.click();
  const dialog = f.get('direct-message');
  const prompt = dialog.children.find(node => node.tag === 'textarea');
  prompt.value = '只读检查';
  f.update({ ...snapshot, sampledAt: new Date(2000).toISOString() });
  assert.equal(dialog.children.find(node => node.tag === 'textarea').value, '只读检查');
  const send = dialog.children.at(-1).children.at(-1);
  assert.equal(send.textContent, '发送并绑定');
  select(randomUUID());
  await send.events.click();
  assert.match(dialog.textContent, /已切换/);
  assert.equal(messages.length, 0);
  select(sessionId);
  await send.events.click();
  assert.equal(dialog.open, false);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].cageSessionId, sessionId);
  assert.equal(messages[0].sessionId, id);
  assert.equal(messages[0].prompt, '只读检查');
  assert.equal(messages[0].directMessage, true);
});

test('独立看板仅发送，不借用最近派单来源或目标上一次的绑定', async t => {
  const old = { target: 'cage-claude', sessionId: randomUUID() };
  const prefs = { sessions: { [autoReadKey]: { mainSession: old } } };
  const snapshot = { mode: 'standalone', prefs, currentInitiator: old,
    targets: { [target]: panelTarget([panelRow(target, id)]) } };
  const f = await fixture(t, { 'prefs.json': prefs }, undefined, { mode: 'standalone',
    adapterMethods: { [target]: { send: async () => ({ result: 'accepted', turnId: lastTurn }) } } });
  const panel = await panelFixture(snapshot, '', { dashboardToken: 'fixture', async requestOverride(path, options) {
    if (path !== '/api/dispatch-queue') return;
    const result = await f.request('POST', path, JSON.parse(options.body));
    return Response.json(result.body, { status: result.status });
  } });
  const card = panel.get('targets').children.find(node => node.tag === 'section').children.find(node => node.tag === 'article');
  card.children.find(node => node.className === 'more-panel').children[0].events.click();
  const dialog = panel.get('direct-message');
  assert.match(dialog.textContent, /本次仅发送/);
  dialog.children.find(node => node.tag === 'textarea').value = '独立消息';
  await dialog.children.at(-1).children.at(-1).events.click();
  assert.equal(dialog.open, false);
  assert.equal(autoReadPref(f).mainSession, null);
});

test('Antigravity 卡片消息必须与宿主当前会话一致才能绑定', async t => {
  const f = await fixture(t, {}, undefined, { adapterMethods: {
    [target]: { send: async () => ({ result: 'accepted', turnId: lastTurn }) }
  } });
  const message = { target, sessionId: id, expectedWorkspace: '/mock', operationId: randomUUID(),
    directMessage: true, conversationId: 'current_chat', prompt: '接续', gitSummary: false };
  const send = value => f.request('POST', '/api/dispatch-queue', message, { 'X-Agy-Conversation-Id': value });
  assert.equal((await send('other_chat')).status, 409);
  assert.equal((await send('current_chat')).body.result, 'accepted');
  assert.equal(autoReadPref(f).mainSession.sessionId, 'current_chat');
});

test('Cage 卡片发往 101 时只认当前来源，拒绝失联来源，忙时排队并把回复送回新来源', async t => {
  const owner = { ...cageRecipient, sessionId: randomUUID(), canSend: true };
  const returns = [];
  let busy = true;
  const old = { target: 'win-dsh', sessionId: 'other' };
  const f = await fixture(t, { 'prefs.json': { sessions: { [autoReadKey]: { mainSession: old } } } }, 'cage-claude',
    { mode: 'standalone', adapterMethods: {
      'cage-claude': { status: async key => key === owner.sessionId ? owner : null,
        sendReturn: async args => { returns.push(args); return { result: 'accepted' }; } },
      [target]: { send: async () => busy ? { result: 'not_sent', reason: 'queue_waiting_for_idle' }
        : { result: 'accepted', turnId: lastTurn } }
    } });
  const input = { target, sessionId: id, expectedWorkspace: '/mock', operationId: randomUUID(),
    directMessage: true, prompt: '核对结果', gitSummary: false };
  const send = fields => f.request('POST', '/api/dispatch-queue', { ...input, ...fields });
  assert.equal((await send({})).status, 409);
  assert.equal((await send({ cageSessionId: randomUUID() })).status, 409);
  assert.equal((await send({ cageSessionId: owner.sessionId })).body.result, 'queued');
  assert.equal(autoReadPref(f).mainSession.sessionId, old.sessionId);
  busy = false;
  await probe(f);
  assert.equal(autoReadPref(f).mainSession.sessionId, owner.sessionId);
  f.conclude();
  await probe(f);
  assert.deepEqual(returns.map(row => row.sessionId), [owner.sessionId]);
});

test('Cage 右栏创建 101 会话时绑定已就绪的主会话，并将首轮结果推回该会话', async t => {
  const recipient = { ...cageRecipient, sessionId: randomUUID(), canSend: true };
  const creates = [];
  const returns = [];
  const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone', adapterMethods: {
    'cage-claude': {
      status: async sessionId => sessionId === recipient.sessionId ? recipient : null,
      sendReturn: async args => { returns.push(args); return { result: 'accepted' }; }
    },
    [target]: { create: async args => {
      creates.push(args);
      return { result: 'created', sessionId: id, workspacePath: args.workspacePath,
        promptDelivery: { result: 'accepted', turnId: lastTurn } };
    } }
  } });
  const input = { target, workspacePath: '/mock', prompt: '首条任务', cageSessionId: recipient.sessionId };
  assert.equal((await f.request('POST', '/api/create', input, { 'X-Sidecar-Token': uiToken })).status, 401);
  assert.equal((await f.request('POST', '/api/create', { ...input, cageSessionId: 'invalid' })).status, 400);
  assert.equal((await f.request('POST', '/api/create', { ...input, cageSessionId: randomUUID() })).status, 409);
  assert.equal(creates.length, 0);
  const created = await f.request('POST', '/api/create', { ...input, conversationId: 'ignored-agy-chat' });
  assert.equal(created.status, 200);
  assert.equal(created.body.created.bound, true);
  const { sessionId, expectedWorkspace, title, dispatchId } = autoReadPref(f).mainSession;
  assert.deepEqual({ sessionId, expectedWorkspace, title }, {
    sessionId: recipient.sessionId, expectedWorkspace: recipient.workspacePath, title: recipient.title
  });
  assert.equal(creates[0].prompt, '[AGY_BRIDGE_OP:' + dispatchId + ']\n' + input.prompt);
  await probe(f);
  f.conclude();
  await probe(f);
  assert.deepEqual(returns.map(row => [row.sessionId, row.expectedWorkspace]), [[sessionId, expectedWorkspace]]);
  assert.match(returns[0].prompt, /safe answer/);
});

test('Cage 发起方收到核验失败回执，用户消息不能改变回执标题', async t => {
  for (const rejected of [true, false]) {
    const sends = [];
    const refusal = '核验失败、未执行。Agent 协作入口返回 ETIMEDOUT。';
    const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone',
      readPage: turnId => ({ messages: [
        { role: 'user', text: refusal, turnId },
        { role: 'assistant', phase: 'final_answer', text: rejected ? refusal : '已执行。', turnId }
      ] }),
      adapterMethods: { 'cage-claude': {
        verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }),
        sendReturn: async args => { sends.push(args); return { result: 'accepted' }; }
      } }
    });
    f.extraSessions.push(cageRecipient);
    await probe(f);
    await acceptCageDispatch(f);
    f.conclude();
    await probe(f);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].sessionId, cageRecipient.sessionId);
    if (rejected) {
      assert.match(sends[0].prompt, /^【本次派单回执】核验失败、未执行/);
      assert.match(sends[0].prompt, /ETIMEDOUT/);
      assert.doesNotMatch(sends[0].prompt, /需要继续派单时可以直接派/);
    } else assert.match(sends[0].prompt, /^【本次派单回执】已完成/);
    await f.app.close();
  }
});

const toCage = { autoRead: true, autoReadTarget: 'cage-claude', autoReadSessionId: cageRecipient.sessionId,
  autoReadWorkspacePath: cageRecipient.workspacePath };

test('目标 Cage 忙碌或未就绪时显示排位，心跳复用同一请求编号且只计成功一次', async t => {
  const sends = [];
  const results = ['queue_waiting_for_idle', 'bridge_not_ready', null];
  const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone',
    adapterMethods: { 'cage-claude': { verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }), send: async args => {
      sends.push(args);
      const reason = results.shift();
      return reason ? { result: 'not_sent', reason } : { result: 'accepted' };
    } } } });
  f.extraSessions.push(cageRecipient);
  await probe(f);
  await acceptCageDispatch(f);
  f.conclude();
  await probe(f);
  for (const expected of [undefined, '克小姐会话的审批通道尚未就绪']) {
    assert.equal(autoReadPref(f).autoReadCount, undefined);
    assert.equal(autoReadPref(f).returnError, null);
    const { dispatchQueue } = (await f.request('GET', '/api/state')).body;
    assert.equal(dispatchQueue.length, 1);
    assert.equal(dispatchQueue[0].returnFor, autoReadKey);
    assert.equal(dispatchQueue[0].waitReason, expected);
    assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, lastTurn);
    f.tick(30_000);
    await probe(f);
  }
  assert.equal(sends.length, 3);
  assert.equal(new Set(sends.map(args => args.operationId)).size, 1);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].pendingReturns.length, 0);
  assert.equal(autoReadPref(f).returnError, null);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread, null);
});

test('旧版三条待回推按顺序入队，重启后与主动派单共用队列，回执不另发派单', async t => {
  const turns = [randomUUID(), randomUUID(), lastTurn];
  let busy = true;
  const received = [];
  const at = 1_761_000_000_000;
  const pendingReturns = turns.map((turnId, i) => ({
    turnId, result: 'completed', workspacePath: '/mock', acceptedAt: at - 3000 + i,
    source: { target: 'cage-claude', sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath,
      dispatchId: 'receipt-' + i, acceptedAt: at - 3000 + i, returnEnabled: true }
  }));
  const saved = {
    'state.json': { targets: { [target]: { sessions: [{ target, sessionId: id, pendingReturns }] } } },
    'prefs.json': { sessions: { [autoReadKey]: { returnError: '克小姐正在处理其他任务，30 秒后重新检查' } } }
  };
  const options = { mode: 'standalone',
    readPage: turnId => ({ messages: [{ role: 'assistant', turnId, text: '本轮答复-' + turnId }] }),
    adapterMethods: { 'cage-claude': {
      sendReturn: async args => {
        if (busy) return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
        received.push(args);
        return { result: 'accepted' };
      },
      send: async args => { received.push(args); return { result: 'accepted', turnId: randomUUID() }; }
    } } };
  const first = await fixture(t, saved, 'cage-claude', options);
  first.conclude();
  await probe(first);
  await probe(first);
  const snapshot = (await first.request('GET', '/api/state')).body;
  assert.equal(snapshot.prefs.sessions[autoReadKey].returnError, null);
  assert.deepEqual(snapshot.dispatchQueue.map(job => [job.position, job.total]), [[1, 3], [2, 3], [3, 3]]);
  assert.ok(first.reads.every(([, args]) => args.turnId === turns[0]));
  assert.doesNotMatch(JSON.stringify(first.files.get('dispatch-queue.json')), /本轮答复/);
  const { card } = cardFixture(snapshot);
  for (const row of [{ target, sessionId: id, state: 'idle' }, cageRecipient]) {
    const rendered = card(row, true, snapshot.prefs.sessions);
    assert.deepEqual(rendered.children.filter(el => el.className === 'return-queue').map(el => el.text),
      [row === cageRecipient ? '待接收回执 3 条 · 第 1、2、3 位' : '待回推 3 条 · 第 1、2、3 位']);
    assert.equal(rendered.children.some(el => el.className === 'auto-read-error'), false);
  }
  const dispatch = { target: 'cage-claude', sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath,
    operationId: randomUUID(), prompt: '主动派单', gitSummary: false };
  assert.equal((await first.request('POST', '/api/dispatch-queue', dispatch)).body.result, 'queued');
  assert.equal((await first.request('POST', '/api/dispatch-queue/edit',
    { operationId: snapshot.dispatchQueue[0].operationId, action: 'cancel' })).status, 409);
  assert.equal(received.length, 0);
  await first.app.close();
  const second = await fixture(t, Object.fromEntries(first.files), 'cage-claude', options);
  second.conclude();
  busy = false;
  for (let i = 0; i < 3; i++) {
    await probe(second);
    assert.equal(received.length, i + 1);
    assert.equal(received[i].operationId, snapshot.dispatchQueue[i].operationId);
    assert.equal(received[i].sessionId, cageRecipient.sessionId);
    assert.ok(received[i].prompt.includes('本轮答复-' + turns[i]));
    assert.equal(second.files.get('state.json').targets[target].sessions[0].pendingReturns.length, 2 - i);
  }
  assert.equal(second.files.get('prefs.json').sessions['cage-claude:' + cageRecipient.sessionId], undefined);
  await probe(second);
  await probe(second);
  assert.equal(received.length, 4);
  assert.equal(received[3].prompt, dispatch.prompt);
  assert.equal(autoReadPref(second).returnHistory.length, 3);
  assert.deepEqual((await second.request('GET', '/api/state')).body.dispatchQueue, []);
});

test('克小姐等待审批时保留回推，重启时已签收的旧队首不会再投一次', async t => {
  const received = [];
  const options = { mode: 'standalone', adapterMethods: { 'cage-claude': {
    verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }),
    sendReturn: async args => {
      received.push(args.operationId);
      return received.length === 1 ? { result: 'not_sent', reason: 'waiting_approval' } : { result: 'accepted' };
    }
  } } };
  const first = await fixture(t, {}, 'cage-claude', options);
  await acceptCageDispatch(first);
  first.conclude();
  await probe(first);
  const staleQueue = first.files.get('dispatch-queue.json');
  assert.match(staleQueue.jobs[0].waitReason, /等待.*审批/);
  assert.equal(autoReadPref(first).returnError, null);
  await probe(first);
  assert.equal(received.length, 2);
  assert.equal(received[0], received[1]);
  await first.app.close();
  const second = await fixture(t, { ...Object.fromEntries(first.files), 'dispatch-queue.json': staleQueue }, 'cage-claude', options);
  second.conclude();
  await probe(second);
  assert.equal(received.length, 2);
  assert.deepEqual((await second.request('GET', '/api/state')).body.dispatchQueue, []);
});

test('排队中的 Cage 审批通知在审批结束后失效，终态回执仍然送达', async t => {
  const received = [];
  const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone', adapterMethods: { 'cage-claude': {
    verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }),
    sendReturn: async args => {
      received.push(args.prompt);
      return received.length === 1 ? { result: 'not_sent', reason: 'queue_waiting_for_idle' } : { result: 'accepted' };
    }
  } } });
  await acceptCageDispatch(f);
  f.observe('waiting_approval', lastTurn);
  await probe(f);
  assert.match(received[0], /等待审批/);
  f.conclude();
  await probe(f);
  await probe(f);
  assert.equal(received.length, 2);
  assert.match(received[1], /本次派单回执/);
  assert.deepEqual((await f.request('GET', '/api/state')).body.dispatchQueue, []);
});

test('Cage 回推遇到停用开关与未知回执时不会自动重发', async t => {
  for (const [result, message] of [
    [new BridgeError('CAGE_KILL_SWITCH_ACTIVE', 'paused'), /停用开关/],
    [{ result: 'unknown' }, /autoread:101-codex:.*刷新后再次核对/]
  ]) {
    let attempts = 0;
    const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone',
      adapterMethods: { 'cage-claude': { verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }), send: async () => {
        attempts++;
        if (result instanceof Error) throw result;
        return result;
      } } } });
    f.extraSessions.push(cageRecipient);
    await probe(f);
    await acceptCageDispatch(f);
    f.conclude();
    await probe(f);
    assert.equal(autoReadPref(f).autoReadCount, undefined);
    assert.match(autoReadPref(f).returnError, message);
    f.tick(30_000);
    for (const job of [...f.tasks.values()]) job.fn();
    await flush();
    assert.equal(attempts, 1);
    assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, lastTurn);
    await f.app.close();
  }
});

test('手动刷新和重置都能核对暂存的 Cage 回执并复用编号', async t => {
  for (const endpoint of ['/api/refresh', '/api/cage-quota/reset']) {
    const operations = [];
    const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone',
      adapterMethods: { 'cage-claude': {
        verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }),
        resetDispatchWindow: async () => {},
        sendReturn: async args => {
          operations.push(args.operationId);
          return { result: operations.length === 1 ? 'unknown' : 'accepted' };
        }
      } } });
    f.extraSessions.push(cageRecipient);
    await probe(f);
    await acceptCageDispatch(f);
    f.conclude();
    await probe(f);
    await flush();
    assert.equal(operations.length, 1);
    assert.equal(Object.keys(autoReadPref(f).unknownReturns).length, 1);
    assert.equal((await f.request('POST', endpoint, {})).status, 200);
    await flush();
    await flush();
    assert.deepEqual(operations, [operations[0], operations[0]]);
    assert.equal(autoReadPref(f).returnError, null);
    assert.equal(Object.keys(autoReadPref(f).unknownReturns).length, 0);
    await f.app.close();
  }
});

test('Cage 发送前断线的已登记终态在看板重开后用原请求编号续投', async t => {
  const attempts = [];
  let disconnected = true;
  const options = { mode: 'standalone', adapterMethods: { 'cage-claude': {
    verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }),
    send: async ({ operationId }) => {
      attempts.push(operationId);
      if (disconnected) throw new BridgeError('CAGE_UNAVAILABLE', 'controller disconnected before admission');
      return { result: 'accepted' };
    }
  } } };
  const first = await fixture(t, {}, 'cage-claude', options);
  first.extraSessions.push(cageRecipient);
  await probe(first);
  await acceptCageDispatch(first);
  first.conclude();
  await probe(first);
  assert.equal(attempts.length, 1);
  assert.equal(autoReadPref(first).returnError, null);
  assert.match((await first.request('GET', '/api/state')).body.dispatchQueue[0].waitReason, /连接不可用/);
  assert.equal(first.files.get('state.json').targets[target].sessions[0].pendingReturns.length, 1);
  await first.app.close();

  disconnected = false;
  const second = await fixture(t, Object.fromEntries(first.files), 'cage-claude', options);
  second.extraSessions.push(cageRecipient);
  second.conclude();
  await probe(second);
  await probe(second);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(second.files.get('state.json').targets[target].sessions[0].pendingReturns.length, 0);
  assert.equal(autoReadPref(second).returnError, null);
});

test('同源看板可一键重置并立刻续投等待 Cage 限额的原轮次', async t => {
  const sends = [];
  let reset = 0;
  const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone',
    adapterMethods: { 'cage-claude': {
      verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }),
      resetDispatchWindow: async () => { reset++; },
      send: async args => {
        sends.push(args.operationId);
        return reset ? { result: 'accepted' } : { result: 'not_sent', reason: 'cage_rate_limit_exceeded', retryAtMs: f.now() + 3600_000 };
      }
    } } });
  f.extraSessions.push(cageRecipient);
  await probe(f);
  await acceptCageDispatch(f);
  f.conclude();
  await probe(f);
  assert.deepEqual(sends.length, 1);
  assert.equal(autoReadPref(f).returnError, null);
  assert.match((await f.request('GET', '/api/state')).body.dispatchQueue[0].waitReason, /等待额度恢复/);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].pendingReturns.length, 1);
  assert.ok([...f.tasks.values()].some(task => task.delay === 3600_000));
  const route = '/api/cage-quota/reset';
  const nudge = f.files.get(runtimeName).nudgeToken;
  assert.equal((await f.request('POST', route, {}, { 'X-Sidecar-Token': '', 'X-Bridge-Token': nudge })).status, 401);
  assert.equal((await f.request('POST', route, {}, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await f.request('POST', route, { limit: 200 })).status, 400);
  const accepted = await f.request('POST', route, {});
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.cageQuotaResetAvailable, true);
  await flush();
  await flush();
  assert.equal(reset, 1);
  assert.equal(sends.length, 2);
  assert.equal(sends[0], sends[1]);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].pendingReturns.length, 0);
  assert.equal(autoReadPref(f).returnError, null);
});

test('Cage 限额等待使用相同请求编号，名额自然释放后继续回推', async t => {
  const sends = [];
  const wait = 47 * 60_000;
  const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone', adapterMethods: { 'cage-claude': {
    verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }),
    send: async args => {
      sends.push(args.operationId);
      return sends.length === 1 ? { result: 'not_sent', reason: 'cage_rate_limit_exceeded', retryAtMs: f.now() + wait }
        : { result: 'accepted' };
    }
  } } });
  await acceptCageDispatch(f);
  f.conclude();
  await probe(f);
  const pending = [...f.tasks].find(([, task]) => task.delay === wait);
  assert.ok(pending);
  await probe(f);
  assert.equal(sends.length, 1);
  f.tick(wait);
  f.tasks.delete(pending[0]);
  pending[1].fn();
  await flush();
  await flush();
  assert.equal(sends.length, 2);
  assert.equal(sends[1], sends[0]);
  assert.equal(autoReadPref(f).returnError, null);
});

test('旧版限额红字只补投可精确核对的原轮次', async t => {
  const initial = await fixture(t, {}, 'cage-claude', { mode: 'standalone', adapterMethods: {
    'cage-claude': { verifyOrigin: async () => ({ sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath }) }
  } });
  await acceptCageDispatch(initial);
  const prev = Object.fromEntries(initial.files);
  await initial.app.close();
  const key = target + ':' + id;
  const prior = prev['prefs.json'].sessions[key];
  const source = prior.mainSession;
  const route = prev['state.json'].targets[target].sessions.find(row => row.sessionId === id);
  route.pendingReturns = [];
  route.latestTurn = { id: lastTurn, status: 'completed' };
  prior.returnError = '已达到 Cage 的 5 小时派单上限，请核对原会话';
  prior.returnHistory = [JSON.stringify([key, source.dispatchId, lastTurn, 'terminal'])];
  const otherKey = target + ':wrong-turn';
  prev['prefs.json'].sessions[otherKey] = { ...prior,
    returnHistory: [JSON.stringify([otherKey, source.dispatchId, 'other-turn', 'terminal'])] };
  prev['state.json'].targets[target].sessions = [{ ...route, sessionId: 'wrong-turn' }];
  prev['state.json'].targets[target].catalog = { reachable: true, sessions: [{ ...route, latestTurn: null }] };
  const sends = [];
  const checked = [];
  const nextTurn = { id: 'newer-turn', status: 'inProgress' };
  const f = await fixture(t, prev, 'cage-claude', { mode: 'standalone',
    readPage: (turnId, cursor) => cursor === 'prior-page'
      ? { messages: [{ turnId, role: 'assistant', text: '旧轮次的答复' }] }
      : { messages: [], nextCursor: 'prior-page' },
    adapterMethods: {
    [target]: { status: async (sessionId, options) => {
      checked.push([sessionId, options.historyTurnId]);
      return { ...route, sessionId, latestTurn: nextTurn, historicalTurn: sessionId === id ? route.latestTurn : null };
    } },
    'cage-claude': { resetDispatchWindow: async () => {}, send: async args => { sends.push(args); return { result: 'accepted' }; } }
  } });
  const observed = await f.request('GET', '/api/state');
  assert.equal(observed.body.prefs.sessions[key].returnError, null);
  assert.match(observed.body.prefs.sessions[key].returnNotice, /^上次回推因 Cage 限额未发出/);
  const endpoint = '/api/cage-quota/reset';
  const reset = await f.request('POST', endpoint, {});
  assert.equal(reset.status, 200);
  assert.equal(reset.body.unverifiedReturns, 1);
  assert.equal(reset.body.prefs.sessions[otherKey].returnError, null);
  assert.match(reset.body.prefs.sessions[otherKey].returnNotice, /^上次回推因 Cage 限额未发出/);
  await flush();
  await flush();
  assert.equal(sends.length, 1);
  assert.deepEqual(checked, [[id, lastTurn], ['wrong-turn', 'other-turn']]);
  assert.equal(sends[0].sessionId, cageRecipient.sessionId);
  assert.ok(sends[0].prompt.includes('turnId: ' + lastTurn));
  assert.ok(!sends[0].prompt.includes('turnId: ' + nextTurn.id));
  assert.ok(sends[0].prompt.includes('旧轮次的答复'));
  assert.equal(f.files.get('prefs.json').sessions[otherKey].returnError, prior.returnError);
  assert.equal((await f.request('POST', endpoint, {})).status, 200);
  await flush();
  assert.equal(sends.length, 1);
});

test('刷新恢复旧版未知回执时校验原始回推编号', async t => {
  const original = await fixture(t, {}, 'cage-claude', { mode: 'standalone',
    adapterMethods: { 'cage-claude': { verifyOrigin: async () => ({
      sessionId: cageRecipient.sessionId, expectedWorkspace: cageRecipient.workspacePath
    }) } }
  });
  original.extraSessions.push(cageRecipient);
  await probe(original);
  await acceptCageDispatch(original);
  const prev = Object.fromEntries(original.files);
  await original.app.close();
  const key = target + ':' + id;
  const saved = prev['prefs.json'].sessions[key];
  const route = prev['state.json'].targets[target].sessions.find(row => row.sessionId === id);
  route.pendingReturns = [];
  route.latestTurn = { id: lastTurn, status: 'completed' };
  const marker = JSON.stringify([key, saved.mainSession.dispatchId, lastTurn, 'terminal']);
  saved.returnHistory = [marker];
  const operationId = cageReturnOperation(target, marker);
  saved.returnError = 'Cage 回推回执未知，请按 ' + operationId + ' 核对，已停止重试';
  const received = [];
  const f = await fixture(t, prev, 'cage-claude', { mode: 'standalone',
    adapterMethods: {
      [target]: { status: async () => route },
      'cage-claude': { sendReturn: async args => { received.push(args); return { result: 'accepted' }; } }
    }
  });
  assert.equal((await f.request('POST', '/api/refresh', {})).status, 200);
  await flush();
  await flush();
  assert.deepEqual(received.map(({ operationId, sessionId }) => [operationId, sessionId]), [[operationId, cageRecipient.sessionId]]);
  assert.equal(autoReadPref(f).returnError, null);
});

test('旧轮次自动转发返回后保留更新轮次的未读回复', async t => {
  let finishWake;
  const host = new Promise(resolve => { finishWake = resolve; });
  const f = await fixture(t, {}, undefined, { sendMessage: () => host });
  await acceptHostDispatch(f, lastTurn, 'fixture_chat');
  await probe(f);
  f.conclude();
  await probe(f);
  assert.equal(f.wakes.length, 1);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, lastTurn);
  await acceptHostDispatch(f, 'later-turn', 'second_chat');
  f.observe('active', 'later-turn');
  await probe(f);
  f.observe('idle', 'later-turn', 'failed');
  await probe(f);
  finishWake();
  await flush();
  await flush();
  assert.equal(f.wakes.length, 2);
  assert.equal(f.wakes[1][0], 'second_chat');
});

test('回推读取期间新派单覆盖主会话，旧轮次结果仍回到发起该轮的会话', async t => {
  let finishRead;
  const pendingRead = new Promise(resolve => { finishRead = resolve; });
  const f = await fixture(t, {}, undefined, { readPage: turnId => turnId === lastTurn ? pendingRead
    : { messages: [{ role: 'assistant', turnId, text: 'new result' }] } });
  await acceptHostDispatch(f, lastTurn, 'first_chat');
  await probe(f);
  f.conclude();
  await probe(f);
  await acceptHostDispatch(f, 'next-turn', 'second_chat');
  finishRead({ messages: [{ role: 'assistant', turnId: lastTurn, text: 'old result' }] });
  await flush();
  assert.deepEqual(f.wakes.map(([recipient]) => recipient), ['first_chat']);
  assert.match(f.wakes[0][1], /old result/);
  f.observe('idle', 'next-turn', 'completed');
  await probe(f);
  assert.deepEqual(f.wakes.map(([recipient]) => recipient), ['first_chat', 'second_chat']);
  assert.match(f.wakes[1][1], /new result/);
  assert.doesNotMatch(f.wakes[1][1], /old result/);
});

test('克小姐先派吉米尼后派，迟到的旧回执不抢主会话，两轮分别回给发起方', async t => {
  const cageSends = [];
  const f = await fixture(t, {}, 'cage-claude', { readPage: turnId => ({
    messages: [{ role: 'assistant', turnId, text: 'result for ' + turnId }]
  }), adapterMethods: { 'cage-claude': {
    verifyOrigin: async proof => proof === fixtureOrigin ? { sessionId: 'cage-origin', expectedWorkspace: '/project' } : null,
    async send(input) { cageSends.push(input); return { result: 'accepted' }; }
  } } });
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const send = body => f.request('POST', '/api/nudge', { action: 'send', target, sessionId: id, workspacePath: '/mock', ...body }, headers);
  const old = { target, sessionId: id, operationId: 'cage-first' };
  const started = f.now();
  assert.equal((await f.request('POST', '/api/origin-dispatch', { ...old, action: 'reserve', proof: fixtureOrigin }, headers)).status, 200);
  f.tick(100);
  assert.equal((await send({ operationId: 'agy-next', turnId: 'agy-turn', dispatchStartedAt: started + 50,
    conversationId: 'agy-chat' })).status, 202);
  assert.equal((await send({ ...old, turnId: 'cage-turn', trackingOnly: true, returnToCage: 'reserved', dispatchStartedAt: started })).status, 202);
  await flush();
  assert.equal(autoReadPref(f).mainSession.sessionId, 'agy-chat');
  f.recentTurns.push({ id: 'cage-turn', status: 'completed' });
  f.observe('idle', 'agy-turn', 'completed');
  await probe(f);
  assert.equal(cageSends.length, 1);
  assert.equal(cageSends[0].sessionId, 'cage-origin');
  assert.match(cageSends[0].prompt, /result for cage-turn/);
  assert.doesNotMatch(cageSends[0].prompt, /result for agy-turn/);
  assert.deepEqual(f.wakes.map(([recipient]) => recipient), ['agy-chat']);
  assert.match(f.wakes[0][1], /result for agy-turn/);
  assert.doesNotMatch(f.wakes[0][1], /result for cage-turn/);
  await probe(f);
  assert.equal(cageSends.length, 1);
  assert.equal(f.wakes.length, 1);
});

test('原生读取失败和 agentapi 失败不阻塞心跳，错误留在卡片状态且不重复唤醒', async t => {
  let failRead = true;
  let rejectHost;
  const host = new Promise((_, reject) => { rejectHost = reject; });
  const f = await fixture(t, {}, undefined, {
    readPage: turnId => {
      if (failRead) throw new Error('private read error');
      return { messages: [{ role: 'assistant', turnId, text: 'safe fixture' }] };
    },
    sendMessage: () => host
  });
  await acceptHostDispatch(f, lastTurn, 'error_chat');
  await probe(f);
  f.conclude();
  await probe(f);
  assert.match(autoReadPref(f).returnError, /自动读取公开问答失败/);
  assert.equal(f.wakes.length, 0);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, lastTurn);

  failRead = false;
  await acceptHostDispatch(f, 'newer', 'second_chat');
  f.observe('active', 'newer');
  await probe(f);
  f.observe('idle', 'newer', 'completed');
  await probe(f);
  assert.equal(f.wakes.length, 1);
  f.observe('active', 'newer');
  await probe(f);
  f.observe('idle', 'newer', 'completed');
  await probe(f);
  assert.equal(f.wakes.length, 1);
  rejectHost(new Error('private agentapi error'));
  await flush();
  assert.equal(autoReadPref(f).returnError, '回推吉米尼的回执未知，请在原对话核对');
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, 'newer');
  const response = await probe(f);
  assert.doesNotMatch(JSON.stringify(response), /private/);
});

test('宿主唤醒仅用 execFile 固定参数、可选项目环境和 30 秒超时', async () => {
  for (const exe of [undefined, 'C:\\Program Files\\Fixture\\host.exe']) {
    const calls = [];
    await sendHostMessage('fixture_chat', '安全的模拟文本', {
      projectId: 'fixture_project', env: exe ? { ANTIGRAVITY_AGENTAPI_EXE: exe } : {},
      exec(...args) { calls.push(args.slice(0, -1)); args.at(-1)(null); }
    });
    const [[file, args, options]] = calls;
    assert.equal(file, exe || 'agentapi');
    assert.deepEqual(args, [...(exe ? ['agentapi'] : []), 'send-message', 'fixture_chat', '安全的模拟文本']);
    assert.equal(options.env.ANTIGRAVITY_PROJECT_ID, 'fixture_project');
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 30_000);
  }
  await assert.rejects(sendHostMessage('--version', 'fixture', { exec: () => assert.fail('invalid ID') }));
});

function markdownFixture() {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('function el('), html.indexOf('async function request('));
  function createElement(tag) {
    return {
      tag, children: [], value: '',
      append(...nodes) { this.children.push(...nodes); },
      set textContent(text) { this.value = text; this.children.length = 0; },
      get textContent() { return this.value + this.children.map(node => node.textContent).join(''); },
      set innerHTML(_) { assert.fail('Markdown must never assign HTML'); }
    };
  }
  const render = new Function('document', code + '\nreturn renderMarkdown;')({ createElement });
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  return { render, flatten };
}

test('侧栏最近一轮将常用 Markdown 转为适配窄栏的 DOM 节点', () => {
  const { render, flatten } = markdownFixture();
  const element = render([
    '# 一级', '## 二级', '### 三级', '#### 四级', '',
    '正文 **重点** 和 *强调*，以及 `x < y` 和 [文档](https://example.test/help)。', '',
    '> 引用一', '> 引用二', '', '---', '', '- 一', '* 二', '', '3. 三', '4. 四', '',
    '```js', '  const x = "<div>";', '  x;', '```', '',
    '| 项目 | 值 |', '| :--- | ---: |', '| Codex | **在线** |'
  ].join('\n'));
  assert.deepEqual(element.children.map(node => node.tag),
    ['h1', 'h2', 'h3', 'h4', 'p', 'blockquote', 'hr', 'ul', 'ol', 'pre', 'div']);
  const nodes = flatten(element);
  const find = tag => nodes.find(node => node.tag === tag);
  assert.equal(find('strong').textContent, '重点');
  assert.equal(find('em').textContent, '强调');
  assert.equal(find('code').textContent, 'x < y');
  assert.equal(find('blockquote').textContent, '引用一 引用二');
  assert.deepEqual(find('ul').children.map(node => node.textContent), ['一', '二']);
  assert.equal(find('ol').start, 3);
  assert.equal(find('pre').textContent, '  const x = "<div>";\n  x;');
  assert.equal(element.children.at(-1).className, 'md-table');
  assert.equal(find('table').textContent, '项目值Codex在线');
  assert.deepEqual([find('a').href, find('a').target, find('a').rel],
    ['https://example.test/help', '_blank', 'noopener noreferrer']);
});

test('侧栏 Markdown 保留原始标签与危险链接的字面内容且不创建可执行节点', () => {
  const { render, flatten } = markdownFixture();
  const unsafe = [
    '<script>alert(1)</script>', '<img src=x onerror=alert(1)>',
    '&lt;script&gt;encoded&lt;/script&gt;', '[运行](javascript:alert(1))',
    '[数据](data:text/html,boom)', '[凭据](file:///etc/passwd)'
  ];
  const element = render(unsafe.join('\n\n') + '\n\n[安全](http://example.test/)');
  for (const line of unsafe) assert.ok(element.textContent.includes(line));
  const nodes = flatten(element);
  assert.equal(nodes.filter(node => node.tag === 'a').length, 1);
  assert.equal(nodes.find(node => node.tag === 'a').href, 'http://example.test/');
  assert.ok(nodes.every(node => !['script', 'img', 'iframe'].includes(node.tag)));
});

test('MCP 的 ACP 创建入口保留显式模型与强度，不向其他端传递 DSH 的 off', async t => {
  const agy = 'win-antigravity';
  const calls = [];
  const f = await fixture(t, {}, agy, { adapterMethods: { [agy]: {
    create: async input => { calls.push(input); return { result: 'created', sessionId: 'test' }; }
  } } });
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const create = { action: 'create', target: agy, title: 'test', workspacePath: 'C:\\fixture', model: 'neon', thinking: 'high' };
  assert.equal((await f.request('POST', '/api/acp', create, headers)).status, 200);
  assert.equal(calls[0].model, 'neon');
  assert.equal(calls[0].thinking, 'high');
  assert.equal((await f.request('POST', '/api/acp', { ...create, thinking: 'off' }, headers)).status, 400);
  assert.equal(calls.length, 1);
});

test('看板详情仅向运行中的会话提供可用操作，中断需二次确认，插队固定打开时的轮次', async () => {
  for (const action of ['steer', 'interrupt']) {
    const row = { ...panelRow('win-dsh', 'demo'), state: 'active', activeTurnId: 'turn-a', turnControls: [action] };
    const snapshot = { prefs: { sessions: {} }, targets: { [row.target]: panelTarget([row]) } };
    const sent = [];
    const f = await panelFixture(snapshot, '', { grouped: false, dashboardToken: 'test', summary: { messages: [] },
      requestOverride(route, options) {
        if (route === '/api/turn-control') {
          sent.push(JSON.parse(options.body));
          return Response.json({ result: 'accepted', turnId: 'turn-a' });
        }
      } });
    f.get('targets').children[0].events.click();
    const stop = action === 'interrupt';
    assert.equal(readerButton(f, stop ? '插队发送' : '中断本轮'), undefined);
    readerButton(f, stop ? '中断本轮' : '插队发送').events.click();
    const dialog = f.get('direct-message');
    const nodes = descendants(dialog);
    assert.ok(!nodes.some(n => n.tag === 'select'));
    const prompt = nodes.find(n => n.tag === 'textarea');
    if (stop) assert.equal(prompt, undefined);
    else prompt.value = '修改目标';
    row.activeTurnId = 'turn-b';
    assert.equal(sent.length, 0);
    await nodes.find(n => n.textContent === (stop ? '确认中断' : '插队发送') && n.tag === 'button').events.click();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].action, action);
    assert.equal(sent[0].expectedTurnId, 'turn-a');
    assert.equal(sent[0].prompt, stop ? undefined : '修改目标');
    assert.equal(dialog.open, false);
  }
});

test('直接发消息仅传递用户选择的覆盖值，切模型联动强度且不继承旧档位', async () => {
  for (const mode of ['unknown', 'unchanged', 'model', 'thinking']) {
    const row = panelRow('win-codex', 'demo');
    if (mode !== 'unknown') row.runtime = { model: 'a', thinking: 'high' };
    const snapshot = { prefs: { sessions: {} }, targets: { [row.target]: panelTarget([row]) } };
    let sent;
    const f = await panelFixture(snapshot, '', { grouped: false, dashboardToken: 'test', summary: { messages: [] },
      requestOverride(route, options) {
        if (route === '/api/projects?target=win-codex&sessionId=demo') return Response.json({
          defaultModel: 'b', defaultThinking: 'low', models: [
            { id: 'a', efforts: ['medium', 'high'] }, { id: 'b', efforts: ['low'], defaultThinking: 'low' }
          ] });
        if (route === '/api/dispatch-queue') {
          sent = JSON.parse(options.body);
          return Response.json({ result: 'accepted' });
        }
      } });
    f.get('targets').children[0].events.click();
    readerButton(f, '直接发消息').events.click();
    await new Promise(resolve => setImmediate(resolve));
    const nodes = descendants(f.get('direct-message'));
    const [model, effort] = nodes.filter(n => n.tag === 'select');
    assert.equal(model.value, mode === 'unknown' ? '' : 'a');
    if (mode === 'model') {
      model.value = 'b';
      model.onchange();
      assert.equal(effort.value, 'low');
    }
    if (mode === 'thinking') effort.value = 'medium';
    nodes.find(n => n.tag === 'textarea').value = 'test';
    await nodes.find(n => n.textContent === '仅发送' && n.tag === 'button').events.click();
    assert.equal(sent.model, mode === 'model' ? 'b' : undefined);
    assert.equal(sent.thinking, mode === 'model' ? 'low' : mode === 'thinking' ? 'medium' : undefined);
  }
});
