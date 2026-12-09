import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { BridgeError } from '../src/shared/errors.mjs';
import { sendHostMessage } from '../src/sidecar/auto-read.mjs';
import { listRunningConversations, readConversationInfo, readConversationTitle } from '../src/sidecar/conversation-title.mjs';
import { recentUnreadMs } from '../src/sidecar/heartbeat.mjs';
import { startSidecar } from '../src/sidecar/server.mjs';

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
  const offline = new Set();
  const notices = [];
  const reads = [];
  const wakes = [];
  const tasks = new Map();
  let sequence = 0;
  const heartbeat = host => async args => {
    probes.push({ host, ...args });
    if (offline.has(host)) throw new Error('offline fixture');
    const catalog = host === target ? [{
      target: host, sessionId: id, workspacePath: '/mock', title: 'Mock', state,
      activeTurnId: state === 'idle' ? null : latest.id, latestTurn: latest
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
    async sendMessage(...args) { wakes.push(args); await sendMessage?.(...args); },
    adapters: { [target]: { heartbeat: heartbeat(target), read: async (...args) => {
      reads.push(args);
      return readPage ? readPage(latest.id) : {
        messages: [{ text: 'safe answer', role: 'assistant', turnId: latest.id }], pageTruncated: false
      };
    }, ...adapterMethods[target] }, 'win-codex': { heartbeat: heartbeat('win-codex'), ...adapterMethods['win-codex'] },
    ...(configuredDsh && { [configuredDsh]: { heartbeat: heartbeat(configuredDsh), ...adapterMethods[configuredDsh] } }) },
    timers: {
      setTimeout(fn, delay) { const key = ++sequence; tasks.set(key, { fn, delay }); return key; },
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
    app, probes, notices, reads, wakes, files, tasks, offline, extraSessions,
    tick: delta => { now += delta; },
    observe(value, turnId, status = 'inProgress') { state = value; latest = { id: turnId, status }; },
    conclude: () => { state = 'idle'; latest = { id: lastTurn, status: 'completed' }; },
    request: (method, route, value, headers) => endpointRequest(app, method, route, value,
      { 'X-Sidecar-Token': token, ...headers })
  };
}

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
  await f.request('POST', '/api/nudge', { action: 'create', target, sessionId: 'fixture-new' }, headers);
  assert.equal(f.files.get('prefs.json').sessions[target + ':fixture-new'].pairedConversationId, 'fixture_chat');
  assert.deepEqual((await f.request('GET', route(windows))).body, {
    target: windows, projects: [{ path: 'C:\\Mock\\A', label: 'Fixture' }], requiresPrompt: false,
    supportsModel: false, defaultModel: null, defaultThinking: null, models: []
  });
  assert.deepEqual((await f.request('GET', route('win-codex'))).body, {
    target: 'win-codex', projects: [{ path: 'C:\\Mock\\Live', label: 'Live' }], requiresPrompt: true,
    supportsModel: true, defaultModel: null, defaultThinking: null, models: []
  });
});

test('侧栏新建校验输入，标题自动生成，按首轮回执记录跟踪，优先绑定表单对话', async t => {
  const dsh = '101-dsh';
  const calls = [];
  const create = endpoint => async args => {
    calls.push([endpoint, args]);
    if (args.workspacePath === '/missing') return { result: 'not_sent', reason: 'workspace_not_found' };
    if (args.workspacePath === '/uncertain') return { result: 'unknown', reason: 'creation_receipt_unavailable' };
    return { result: 'created', target: endpoint, sessionId: args.workspacePath.slice(1), ...args,
      ...(args.prompt && { promptDelivery: args.title === 'Not sent' ? { result: 'not_sent' } : { result: 'unknown', turnId: 'initial' } }) };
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
    workspacePath: '/fixture', title: '好'.repeat(36), prompt: line + '\nsecond', thinking: 'xhigh', model: 'fixture-model'
  }]);
  assert.equal(created.body.state.prefs.sessions[target + ':fixture'].pairedConversationId, 'body_chat');
  assert.equal(created.body.state.targets[target].sessions.find(row => row.sessionId === 'fixture').tracking.turnId, 'initial');
  await flush();
  assert.equal(f.files.get('prefs.json').sessions[target + ':fixture'].pairedConversationTitle, 'Title body_chat');
  assert.ok(f.tasks.size >= 2);

  const empty = await post({ target: dsh, workspacePath: '/empty' });
  assert.equal(empty.status, 200);
  assert.deepEqual(calls[1], [dsh, { workspacePath: '/empty', title: '新会话' }]);
  assert.equal(empty.body.state.prefs.sessions[dsh + ':empty'].pairedConversationId, 'header_chat');
  assert.ok(!empty.body.state.targets[dsh].sessions.some(row => row.sessionId === 'empty' && row.tracking));
  const unsent = await post({ target: dsh, workspacePath: '/unsent', title: 'Not sent', prompt: 'test fixture' });
  assert.ok(!unsent.body.state.targets[dsh].sessions.some(row => row.sessionId === 'unsent' && row.tracking));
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

test('Sidecar 声明是 AUX_PANE，HTTP 服务保护运行时、状态和偏好', { timeout: 10_000 }, async t => {
  const manifest = JSON.parse(readFileSync(new URL('../sidecars/native_bridge/sidecar.json', import.meta.url)));
  assert.equal(manifest.command, 'node');
  assert.deepEqual(manifest.args, ['entry.mjs']);
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.restart_policy, 'always');
  assert.equal(manifest.display_name, 'Agent指挥中心');
  assert.equal(manifest.ui_config.display_name, 'Agent指挥中心');
  assert.equal(manifest.ui_config.views[0].title, 'Agent指挥中心');
  assert.equal(manifest.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');

  const f = await fixture(t);
  const runtime = f.files.get(runtimeName);
  assert.equal(runtime.port, f.app.port);
  assert.equal(runtime.pid, process.pid);
  assert.match(runtime.nudgeToken, /^[a-f0-9]{64}$/);
  assert.ok(runtime.updatedAt);
  const page = await f.request('GET', '/');
  assert.equal(page.status, 200);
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
  f.tick(30_000);
  const next = await f.request('POST', '/api/refresh?reason=focus', {});
  assert.equal(next.body.intervalMs, 30_000);
  assert.equal(f.probes.filter(call => call.host === 'win-codex').length, 2);
  assert.equal(f.probes.filter(call => call.host === target).length, 3);
  f.tick(570_000);
  f.offline.delete('win-codex');
  const retry = await f.request('POST', '/api/refresh?reason=focus', {});
  assert.equal(retry.body.targets['win-codex'].failures, 0);
  assert.equal(retry.body.targets['win-codex'].reachable, true);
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
async function probe(f) {
  const result = await f.request('POST', '/api/refresh?reason=manual', {});
  assert.equal(result.status, 200);
  assert.ok(!result.body.error);
  await flush();
  return result.body;
}

test('自动读取默认关闭，只监控已开启且未隐藏的会话', async t => {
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
  assert.ok(f.probes.filter(call => call.host === target).at(-1).sessionIds.includes(catalog.sessionId));
  await f.request('POST', '/api/prefs', { target, sessionId: catalog.sessionId, hidden: true });
  await probe(f);
  assert.ok(!f.probes.filter(call => call.host === target).at(-1).sessionIds.includes(catalog.sessionId));
});

test('手动、MCP 与自动读取建立会话配对，自定义标签跨窗口保留', async t => {
  const requests = [];
  const f = await fixture(t, {}, undefined, { lookupTitle: async conversationId => {
    requests.push(conversationId);
    if (conversationId === 'unavailable_chat') throw new Error('offline fixture');
    return 'Title\u0000 ' + conversationId + ' password=synthetic-value ' + 'z'.repeat(100);
  } });
  const missing = await autoReadSetting(f, { pairCurrent: true });
  assert.equal(missing.status, 400);
  assert.match(missing.body.message, /请先打开/);
  for (const fields of [{ pairedConversationId: '--help' }, { pairedConversationId: 'not/a/chat' },
    { pairCurrent: 'false' }, { pairLabel: 99 }]) {
    assert.equal((await autoReadSetting(f, fields)).status, 400);
  }
  const saved = await autoReadSetting(f, { pairCurrent: true, conversationId: 'first_chat',
    pairLabel: '我的标签\u001b token=example-value ' + '界'.repeat(80) });
  await flush();
  assert.equal(saved.status, 200);
  assert.equal(autoReadPref(f).pairedConversationId, 'first_chat');
  assert.ok(Date.parse(autoReadPref(f).pairedAt));
  assert.match(autoReadPref(f).pairedConversationTitle, /Title first_chat password=\[已遮盖\]/);
  assert.equal(Array.from(autoReadPref(f).pairedConversationTitle).length, 80);
  assert.equal(Array.from(autoReadPref(f).pairLabel).length, 32);
  const label = autoReadPref(f).pairLabel;
  assert.doesNotMatch(label, /example-value|\u001b/);

  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  f.tick(1000);
  const send = { target, sessionId: id, workspacePath: '/mock', action: 'send', conversationId: 'unavailable_chat' };
  assert.equal((await f.request('POST', '/api/nudge', send, headers)).status, 202);
  await flush();
  assert.equal(autoReadPref(f).pairedConversationId, 'unavailable_chat');
  assert.equal(autoReadPref(f).pairedConversationTitle, null);
  assert.equal(autoReadPref(f).pairLabel, label);
  assert.notEqual(autoReadPref(f).pairedAt, saved.body.prefs.sessions[autoReadKey].pairedAt);

  const otherKey = target + ':created';
  await f.request('POST', '/api/nudge', { ...send, action: 'create', sessionId: 'created', conversationId: 'create_chat' }, headers);
  await flush();
  assert.equal(f.files.get('prefs.json').sessions[otherKey].pairedConversationId, 'create_chat');
  await autoReadSetting(f, { autoRead: true, conversationId: 'wake_chat' });
  assert.equal(autoReadPref(f).pairedConversationId, 'wake_chat');
  assert.equal(autoReadPref(f).autoReadConversationId, 'wake_chat');
  await autoReadSetting(f, { pairedConversationId: 'explicit_chat' });
  assert.equal(autoReadPref(f).pairedConversationId, 'explicit_chat');
  assert.equal(autoReadPref(f).autoReadConversationId, 'wake_chat');
  await autoReadSetting(f, { pairCurrent: false });
  await flush();
  assert.equal(autoReadPref(f).pairedConversationId, null);
  assert.equal(autoReadPref(f).pairedConversationTitle, null);
  assert.equal(autoReadPref(f).pairLabel, label);
  assert.ok(requests.includes('create_chat'));
  assert.ok(requests.includes('unavailable_chat'));
});

test('合法侧栏报到为缺少对话 ID 的发送和新建建立同端与跨端配对，只读不建立配对', async t => {
  const remote = '101-dsh';
  const f = await fixture(t, {}, remote, {
    env: { ANTIGRAVITY_CONVERSATION_ID: 'env_chat' },
    lookupTitle: async conversationId => 'Fixture ' + conversationId
  });
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const nudge = (action, sessionId, host = target, extra = {}, override = {}) =>
    f.request('POST', '/api/nudge', { action, target: host, sessionId, workspacePath: '/mock', ...extra }, { ...headers, ...override });
  const paired = (sessionId, host = target) => f.files.get('prefs.json')?.sessions[host + ':' + sessionId];
  const checkIn = (conversationId, extra = {}) =>
    f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': conversationId, ...extra });

  assert.equal((await checkIn('active_chat')).status, 200);
  assert.equal((await checkIn('denied_chat', { 'X-Sidecar-Token': 'invalid-fixture-token' })).status, 401);
  assert.equal((await checkIn('--invalid')).status, 200);
  for (const [action, sessionId, host] of [['send', 'first', target], ['create', 'second', remote]]) {
    assert.equal((await nudge(action, sessionId, host, {}, { 'X-Agy-Conversation-Id': 'internal_header' })).status, 202);
    assert.equal(paired(sessionId, host).pairedConversationId, 'active_chat');
  }
  await flush();
  assert.equal(paired('second', remote).pairedConversationTitle, 'Fixture active_chat');
  assert.equal((await nudge('read', 'third', remote)).status, 202);
  assert.equal(paired('third', remote), undefined);
  await nudge('send', 'explicit', target, { conversationId: 'explicit_chat' });
  assert.equal(paired('explicit').pairedConversationId, 'explicit_chat');
  await nudge('read', 'explicit-read', target, { conversationId: 'explicit_read_chat' });
  assert.equal(paired('explicit-read'), undefined);
  await checkIn('next_chat');
  await nudge('read', 'first');
  assert.equal(paired('first').pairedConversationId, 'active_chat');

  f.tick(10 * 60_000 - 1);
  await nudge('create', 'still-active');
  assert.equal(paired('still-active').pairedConversationId, 'next_chat');
  f.tick(1);
  await nudge('send', 'expired');
  assert.equal(paired('expired').pairedConversationId, 'env_chat');
});

test('隐式派发和新建保留原配对，自动读取使用已绑定对话，显式派发仍可换绑', async t => {
  const lookups = [];
  const f = await fixture(t, {}, undefined, {
    env: { ANTIGRAVITY_CONVERSATION_ID: 'env_chat', ANTIGRAVITY_PROJECT_ID: 'env_project' },
    lookupTitle: async conversationId => { lookups.push(conversationId); return 'Fixture ' + conversationId; }
  });
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const nudge = (action, fields = {}) =>
    f.request('POST', '/api/nudge', { target, sessionId: id, workspacePath: '/mock', action, ...fields }, headers);
  assert.equal((await nudge('send', { conversationId: 'chat_a', projectId: 'project_a' })).status, 202);
  await flush();
  const original = autoReadPref(f);
  assert.equal(original.pairedConversationTitle, 'Fixture chat_a');
  f.tick(1000);
  await f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': 'chat_b' });
  for (const [action, fields] of [['send', { mode: 'queue' }], ['send', { mode: 'steer' }], ['create', {}]]) {
    assert.equal((await nudge(action, fields)).status, 202);
    assert.deepEqual(autoReadPref(f), original);
  }
  f.tick(10 * 60_000);
  assert.equal((await nudge('send', { mode: 'steer', autoReadOnFinish: true })).status, 202);
  const enabled = autoReadPref(f);
  assert.equal(enabled.autoRead, true);
  assert.equal(enabled.autoReadConversationId, 'chat_a');
  assert.equal(enabled.autoReadProjectId, 'project_a');
  assert.equal(enabled.pairedConversationId, original.pairedConversationId);
  assert.equal(enabled.pairedAt, original.pairedAt);
  assert.equal(enabled.lastDispatchConversationId, original.lastDispatchConversationId);
  assert.equal(enabled.lastDispatchProjectId, original.lastDispatchProjectId);
  assert.deepEqual(lookups, ['chat_a']);

  assert.equal((await nudge('send', { conversationId: 'explicit_chat', projectId: 'explicit_project' })).status, 202);
  await flush();
  assert.equal(autoReadPref(f).pairedConversationId, 'explicit_chat');
  assert.equal(autoReadPref(f).lastDispatchConversationId, 'explicit_chat');
  assert.equal(autoReadPref(f).lastDispatchProjectId, 'explicit_project');
  assert.equal(autoReadPref(f).pairedConversationTitle, 'Fixture explicit_chat');
  assert.deepEqual(lookups, ['chat_a', 'explicit_chat']);
});

test('未配对会话重新派发时优先恢复已授权的自动读取对话', async t => {
  const f = await fixture(t);
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  await autoReadSetting(f, { autoRead: true, conversationId: 'wake_chat', projectId: 'wake_project' });
  for (const action of ['send', 'create']) {
    await autoReadSetting(f, { pairCurrent: false });
    if (action === 'create') {
      await f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': 'chat_b' });
    }
    const response = await f.request('POST', '/api/nudge', { target, sessionId: id, workspacePath: '/mock', action }, headers);
    assert.equal(response.status, 202);
    assert.equal(autoReadPref(f).pairedConversationId, 'wake_chat');
    assert.equal(autoReadPref(f).lastDispatchConversationId, 'wake_chat');
    assert.equal(autoReadPref(f).lastDispatchProjectId, 'wake_project');
    assert.equal(Object.hasOwn(autoReadPref(f), 'pairManualUnbound'), false);
  }
});

test('其他窗口的后台状态轮询不抢占或续期活跃对话，前台状态和偏好请求仍可报到', async t => {
  const f = await fixture(t, {}, undefined, { env: { ANTIGRAVITY_CONVERSATION_ID: 'env_chat' } });
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const checkIn = (conversationId, extra = {}) =>
    f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': conversationId, ...extra });
  const checkPair = async (sessionId, expected) => {
    const response = await f.request('POST', '/api/nudge', { target, sessionId, action: 'create' }, headers);
    assert.equal(response.status, 202);
    assert.equal(f.files.get('prefs.json').sessions[target + ':' + sessionId].pairedConversationId, expected);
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
  const created = await f.request('POST', '/api/nudge', { action: 'create', target, sessionId: 'new-fixture',
    autoReadOnFinish: true }, headers);
  assert.equal(created.status, 202);
  const pair = f.files.get('prefs.json').sessions[target + ':new-fixture'];
  assert.equal(pair.pairedConversationId, 'chat_a');
  assert.equal(pair.autoReadConversationId, 'chat_a');
  assert.equal(pair.autoReadProjectId, 'project_a');
});

test('MCP 新建在侧栏报到过期后从唯一运行对话绑定并默认回读首轮', async t => {
  let lookupCount = 0;
  const remote = 'win-codex';
  const f = await fixture(t, {}, undefined, {
    lookupRunning: async () => {
      lookupCount++;
      return [{ conversationId: 'running_chat', projectId: 'running_project', title: '  Fixture title  ' }];
    },
    adapterMethods: { [remote]: { read: async () => ({
      messages: [{ role: 'assistant', turnId: 'first-turn', text: 'Fixture completed result' }]
    }) } }
  });
  const internal = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const session = { target: remote, sessionId: 'new-fixture', workspacePath: 'C:\\Mock', state: 'active',
    latestTurn: { id: 'first-turn', status: 'inProgress' } };
  f.extraSessions.push(session);
  await f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': 'stale_chat', 'X-Agy-Project-Id': 'stale_project' });
  f.tick(12 * 60_000);
  const newSession = body => f.request('POST', '/api/nudge', { action: 'create', target: remote,
    sessionId: 'new-fixture', workspacePath: 'C:\\Mock', autoReadOnFinish: true, ...body }, internal);
  assert.equal((await newSession({ tracking: true, turnId: 'first-turn' })).status, 202);
  const prefs = id => f.files.get('prefs.json').sessions[remote + ':' + id];
  const binding = prefs('new-fixture');
  assert.deepEqual([binding.pairedConversationId, binding.pairedConversationTitle, binding.lastDispatchProjectId],
    ['running_chat', 'Fixture title', 'running_project']);
  assert.deepEqual([binding.autoRead, binding.autoReadConversationId, binding.autoReadProjectId, binding.autoReadCount],
    [true, 'running_chat', 'running_project', 0]);
  const snapshot = (await f.request('GET', '/api/state')).body;
  assert.equal(snapshot.maxAutoReads, 5);
  assert.equal(snapshot.targets[remote].sessions.find(row => row.sessionId === 'new-fixture').tracking.turnId, 'first-turn');
  await probe(f);
  session.state = 'idle';
  session.latestTurn = { id: 'first-turn', status: 'completed' };
  await probe(f);
  await flush();
  assert.equal(f.wakes.length, 1);
  assert.equal(f.wakes[0][0], 'running_chat');
  assert.match(f.wakes[0][1], /第 1\/5 轮/);
  assert.match(f.wakes[0][1], /Fixture completed result/);
  assert.deepEqual(f.wakes[0][2], { projectId: 'running_project' });

  assert.equal((await newSession({ sessionId: 'opt-out', autoReadOnFinish: false })).status, 202);
  assert.equal(prefs('opt-out').pairedConversationId, 'running_chat');
  assert.equal(prefs('opt-out').autoRead, undefined);
  assert.equal((await newSession({ sessionId: 'explicit', conversationId: 'explicit_chat', projectId: 'explicit_project' })).status, 202);
  assert.equal(prefs('explicit').autoReadConversationId, 'explicit_chat');
  assert.equal(prefs('explicit').autoReadProjectId, 'explicit_project');
  assert.equal(lookupCount, 2);
});

test('多个运行对话按活跃窗口消歧，歧义时保留跟踪，隐式派发沿用已有绑定', async t => {
  let running = [
    { conversationId: 'other_chat', projectId: 'other_project', title: 'Other' },
    { conversationId: 'active_chat', projectId: 'active_project', title: 'Active' }
  ];
  const f = await fixture(t, { 'prefs.json': { sessions: {
    [target + ':already-paired']: { pairedConversationId: 'paired_chat', lastDispatchConversationId: 'paired_chat',
      lastDispatchProjectId: 'paired_project' }
  } } }, undefined, { lookupRunning: async () => running });
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const notify = (sessionId, fields) => f.request('POST', '/api/nudge', { target, sessionId, action: 'create',
    workspacePath: '/mock', autoReadOnFinish: true, ...fields }, headers);
  const pref = id => f.files.get('prefs.json').sessions[target + ':' + id];
  await f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': 'active_chat', 'X-Agy-Project-Id': 'header_project' });
  await f.request('GET', '/api/state', undefined, { 'X-Agy-Conversation-Id': 'other_chat', 'X-Agy-Background-Poll': '1' });
  assert.equal((await notify('matched')).status, 202);
  assert.deepEqual([pref('matched').pairedConversationId, pref('matched').pairedConversationTitle, pref('matched').autoReadProjectId],
    ['active_chat', 'Active', 'active_project']);
  f.tick(10 * 60_000);
  const ambiguous = await notify('ambiguous', { tracking: true, turnId: 'known-turn' });
  assert.equal(ambiguous.status, 400);
  assert.equal(ambiguous.body.error, 'missing_conversation_id');
  assert.equal(pref('ambiguous').pairedConversationId, undefined);
  assert.equal(pref('ambiguous').autoReadError, ambiguous.body.message);
  const row = f.files.get('state.json').targets[target].sessions.find(session => session.sessionId === 'ambiguous');
  assert.equal(row.tracking.turnId, 'known-turn');

  running = running.slice(0, 1);
  assert.equal((await notify('already-paired', { action: 'send' })).status, 202);
  assert.equal(pref('already-paired').pairedConversationId, 'paired_chat');
  assert.equal(pref('already-paired').autoReadConversationId, 'paired_chat');
  assert.equal(pref('already-paired').autoReadProjectId, 'paired_project');
});

test('只读查看不会自动绑定会话，手动绑定、派发、新建或开启自动读取可建立关联并解除解绑保护', async t => {
  const f = await fixture(t);
  const checkIn = { 'X-Agy-Conversation-Id': 'active_chat' };
  await f.request('GET', '/api/state', undefined, checkIn);
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const nudge = (action, extra = {}) => f.request('POST', '/api/nudge', { target, sessionId: id, action, workspacePath: '/mock', ...extra }, headers);
  await nudge('read');
  await nudge('read', { conversationId: 'reader_chat' });
  assert.equal(autoReadPref(f)?.pairedConversationId, undefined);
  for (const [fields, action] of [
    [{ pairCurrent: false }, async () => f.request('POST', '/api/prefs', { target, sessionId: id, pairCurrent: true }, checkIn)],
    [{ pairedConversationId: null }, () => nudge('send')],
    [{ pairCurrent: false }, () => nudge('create')],
    [{ pairCurrent: false }, () => autoReadSetting(f, { autoRead: true, conversationId: 'active_chat' })]
  ]) {
    assert.equal((await autoReadSetting(f, fields)).status, 200);
    assert.equal(autoReadPref(f).pairedConversationId, null);
    assert.equal(autoReadPref(f).pairedConversationTitle, null);
    assert.equal(autoReadPref(f).pairManualUnbound, true);
    await nudge('read', { conversationId: 'reader_chat' });
    await probe(f);
    assert.equal(autoReadPref(f).pairedConversationId, null);
    await action();
    assert.equal(autoReadPref(f).pairedConversationId, 'active_chat');
    assert.equal(Object.hasOwn(autoReadPref(f), 'pairManualUnbound'), false);
  }
});

test('历史自动读取偏好只迁移从未显式配对或解绑的会话', async t => {
  const prefs = { sessions: {
    [autoReadKey]: { autoReadConversationId: 'historical_chat', pairLabel: 'Fixture label' },
    '101-codex:existing': { autoReadConversationId: 'historical_chat', pairedConversationId: 'existing_chat' },
    '101-codex:cleared': { autoReadConversationId: 'historical_chat', pairedConversationId: null },
    '101-codex:blocked': { autoReadConversationId: 'historical_chat', pairManualUnbound: true },
    '101-codex:invalid': { autoReadConversationId: '--invalid' }
  } };
  const f = await fixture(t, { 'prefs.json': prefs }, undefined, { lookupTitle: async () => 'Fixture historical title' });
  await flush();
  const response = await f.request('GET', '/api/state');
  const sessions = response.body.prefs.sessions;
  assert.equal(sessions[autoReadKey].pairedConversationId, 'historical_chat');
  assert.equal(sessions[autoReadKey].pairedConversationTitle, 'Fixture historical title');
  assert.ok(Date.parse(sessions[autoReadKey].pairedAt));
  assert.equal(sessions[autoReadKey].pairLabel, 'Fixture label');
  assert.deepEqual(f.files.get('prefs.json').sessions, sessions);
  for (const key of ['101-codex:existing', '101-codex:blocked', '101-codex:invalid']) {
    assert.deepEqual(sessions[key], prefs.sessions[key]);
  }
  assert.equal(sessions['101-codex:cleared'].pairedConversationId, null);
  assert.equal(sessions['101-codex:cleared'].pairManualUnbound, true);
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  await f.request('POST', '/api/nudge', { target, sessionId: 'cleared', action: 'read', conversationId: 'reader_chat' }, headers);
  assert.equal(f.files.get('prefs.json').sessions['101-codex:cleared'].pairedConversationId, null);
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

test('草稿落盘校验时间和目标，拒绝已有对话及已被其他对话绑定的会话', async t => {
  const draftAt = 1_761_000_000_000;
  const lookups = [];
  const f = await fixture(t, { 'prefs.json': { sessions: {
    [target + ':existing-binding']: { pairedConversationId: 'bound_chat', hidden: true },
    [target + ':taken-session']: { pairedConversationId: 'another_chat' }
  } } }, undefined, { lookupConversation: async conversationId => {
    lookups.push(conversationId);
    const createTime = draftAt - (conversationId === 'old_chat' ? 2001 : 2000);
    return { title: '会话 ' + conversationId, createTime };
  } });
  const draft = (conversationId, extra) => f.request('POST', '/api/prefs', {
    target, sessionId: 'free-session', pairCurrent: true, conversationId, draftAt, ...extra
  });
  for (const extra of [{ draftAt: 0 }, { draftAt: 1.5 }, { draftAt: String(draftAt) }, { draftAt: null }, { pairCurrent: false }]) {
    const invalid = await draft('new_chat', extra);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, 'invalid_draft');
  }
  const existing = await draft('bound_chat');
  assert.deepEqual([existing.status, existing.body.error], [409, 'draft_target_not_new']);
  const taken = await draft('new_chat', { sessionId: 'taken-session' });
  assert.deepEqual([taken.status, taken.body.error], [409, 'draft_session_already_paired']);
  assert.deepEqual(lookups, []);

  const old = await draft('old_chat');
  assert.equal(old.status, 409);
  assert.deepEqual(old.body, { error: 'draft_target_not_new', message: '已切换至既有对话，已跳过草稿自动落盘' });
  const created = await draft('new_chat');
  assert.equal(created.status, 200);
  assert.equal(created.body.prefs.sessions[target + ':free-session'].pairedConversationId, 'new_chat');
  assert.equal(f.files.get('prefs.json').sessions[target + ':free-session'].pairedConversationTitle, '会话 new_chat');
  assert.deepEqual(lookups, ['old_chat', 'new_chat']);
});

test('同批草稿逐条落盘时识别本批绑定，其他批次或已有绑定仍被拦截', async t => {
  const draftAt = 1_761_000_000_000;
  const f = await fixture(t, {}, undefined, { lookupTitle: async id => 'Fixture ' + id });
  const draft = (sessionId, batchId) => f.request('POST', '/api/prefs', {
    target, sessionId, pairCurrent: true, conversationId: 'new_chat', draftAt
  }, { 'X-Agy-Draft-Batch': batchId });
  const first = await draft('first', 'fixture_batch');
  assert.equal(first.status, 200);
  assert.equal(first.body.prefs.sessions[target + ':first'].pairedConversationTitle, 'Fixture new_chat');
  assert.equal((await draft('second', 'different_batch')).status, 409);
  const second = await draft('second', 'fixture_batch');
  assert.equal(second.status, 200);
  assert.equal(second.body.prefs.sessions[target + ':second'].pairedConversationId, 'new_chat');
  await f.request('POST', '/api/prefs', { target, sessionId: 'third', pairCurrent: true, conversationId: 'new_chat' });
  assert.equal((await draft('fourth', 'fixture_batch')).status, 409);
});

test('草稿等待宿主查询期间出现的新绑定会重新校验', async t => {
  let release;
  let entered;
  const querying = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, {}, undefined, {
    lookupTitle: async () => 'Fixture title',
    lookupConversation: () => new Promise(resolve => { release = resolve; entered(); })
  });
  const body = { target, sessionId: 'candidate', pairCurrent: true, conversationId: 'new_chat' };
  const pending = f.request('POST', '/api/prefs', { ...body, draftAt: 1_761_000_000_000 });
  await querying;
  assert.equal((await f.request('POST', '/api/prefs', { ...body, conversationId: 'other_chat' })).status, 200);
  release({ createTime: 1_761_000_000_001, title: 'New chat' });
  const blocked = await pending;
  assert.deepEqual([blocked.status, blocked.body.error], [409, 'draft_session_already_paired']);
  assert.equal(f.files.get('prefs.json').sessions[target + ':candidate'].pairedConversationId, 'other_chat');
});

function cardFixture() {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('  function copyButton('), html.indexOf('  function sessionDrawer('));
  const labelsCode = html.slice(html.indexOf('  const labels ='), html.indexOf('  const byId ='));
  const el = (tag, className, text) => ({
    tag, className, text, children: [], append(...nodes) { this.children.push(...nodes); }, setAttribute() {}, addEventListener() {}
  });
  let current = 'chat_a';
  const { card, groupSessions } = new Function('el', 'currentConversation', 'button', 'autoReadControls', 'summaries',
    'drawers', 'draftPairs', 'dashboardMode', labelsCode + code + '\nreturn { card, groupSessions };')(
    el, () => current, () => el('button'), () => el('span'), new Map(), new Set(), new Map(), () => false
  );
  return { html, card, groupSessions, current: () => current, switchConversation: id => { current = id; } };
}

test('切换当前窗口时卡片高亮与置顶随之切换，仅看当前对话仍可配合搜索', () => {
  const { html, card, groupSessions, current, switchConversation } = cardFixture();
  const first = { target, sessionId: 'a', title: 'Alpha', state: 'idle' };
  const second = { target, sessionId: 'b', title: 'Beta', state: 'waiting_approval' };
  const prefs = {
    [target + ':a']: { pairedConversationId: 'chat_a', pairLabel: 'Alpha label' },
    [target + ':b']: { pairedConversationId: 'chat_b', pairedConversationTitle: 'Beta title' }
  };
  const info = { sessions: [second], catalog: { sessions: [first] } };
  const group = (query, onlyCurrent) => groupSessions(info, row => prefs[target + ':' + row.sessionId], query, current(), onlyCurrent);
  assert.deepEqual(group().visible.map(row => row.sessionId), ['a', 'b']);
  const currentCard = card(first, true, prefs);
  assert.match(currentCard.className, /current-pair/);
  assert.equal(currentCard.children[1].children[0].text, '当前对话 · Alpha label');
  assert.equal(card(second, true, prefs).children[1].children[0].text, '其他对话 · Beta title');
  assert.deepEqual(group('', true).visible.map(row => row.sessionId), ['a']);
  assert.equal(group('beta', true).matched, 0);
  switchConversation('chat_b');
  assert.deepEqual(group('', true).visible.map(row => row.sessionId), ['b']);
  assert.match(card(second, true, prefs).className, /current-pair/);
  assert.match(html, /id="current-only"[^>]*>仅看当前对话/);
});

test('方案 A 图标在插件清单、安装文件、favicon 和顶栏中保持同源', () => {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const logo = read('logo.svg').trim();
  const compact = svg => svg.replace(/>\s+</g, '><');
  assert.match(logo, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 24 24" width="24" height="24" fill="none">[\s\S]+<\/svg>$/);
  assert.match(logo, /id="nbBridgeGrad"[\s\S]+stop-color="#2dd4bf"[\s\S]+stop-color="#60a5fa"/);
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
  const brand = html.match(/class="brand-logo">\s*(<svg[\s\S]+?<\/svg>)/)?.[1];
  assert.ok(brand);
  assert.equal(compact(brand).replaceAll('nbBridgeHeaderGrad', 'nbBridgeGrad')
    .replace('width="16" height="16" aria-hidden="true" focusable="false"', 'width="24" height="24"'), compact(logo));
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
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children.splice(0, this.children.length, ...nodes); },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, handler) { this.events[name] = handler; },
    focus() {},
    set innerHTML(_) { assert.fail('Sidecar must use DOM nodes'); }
  };
}

async function panelFixture(snapshot, conversationId, { systemDark = false, cachedTheme, saveTheme = async () => true,
  summary, clipboard, focused = true, now = Date.now, createRoute, prefsRoute, savedDrafts, locationSearch = '',
  projectId, dashboardToken = '' } = {}) {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const ids = ['sync-status', 'synced', 'usage', 'refresh', 'pause', 'notifications', 'theme-toggle', 'current-only',
    'target-tabs', 'outside-approvals', 'feedback', 'targets', 'search', 'clear-search', 'new-session', 'create-panel',
    'create-target', 'create-thinking', 'create-model', 'create-model-input', 'create-workspace', 'create-workspace-input', 'create-title', 'create-prompt',
    'create-submit', 'create-cancel'];
  const nodes = new Map(ids.map(id => [id, testNode(id)]));
  const get = id => nodes.get(id);
  get('create-panel').hidden = true;
  const requests = [];
  const storage = new Map(cachedTheme ? [['agent-native-bridge.theme', cachedTheme]] : []);
  const draftStorageKey = 'agent-native-bridge.draft-pairs';
  const sessionStorage = new Map(savedDrafts === undefined ? [] : [[draftStorageKey, JSON.stringify(savedDrafts)]]);
  const media = { matches: systemDark, addEventListener(name, fn) { this[name] = fn; } };
  const events = {};
  const window = {
    addEventListener(name, fn) { events[name] = fn; },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    sessionStorage: { getItem: key => sessionStorage.get(key), setItem: (key, value) => sessionStorage.set(key, value),
      removeItem: key => sessionStorage.delete(key) },
    matchMedia: () => media,
    sidecar: {
      conversationId,
      projectId,
      fetch: async (route, options) => {
        requests.push([route, options]);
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
    window, document, { search: locationSearch }, { clipboard }, FixtureDate, setInterval, clearInterval, () => {}, () => {}
  );
  await flush();
  return {
    get, requests, request, storage, startupTheme, intervals, timer: intervals.get(5000), events,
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

test('独立浏览器可选择或取消回推，Cage 卡片不提供自环选项', async () => {
  const source = panelRow('101-codex', 'source', 'waiting_approval');
  const destination = { ...cageRecipient, state: 'waiting_approval' };
  const snapshot = { mode: 'standalone', maxAutoReads: 5, prefs: { sessions: {} }, cageDestinations: [destination],
    targets: { '101-codex': panelTarget([source]), 'cage-claude': panelTarget([destination]) } };
  const edits = [];
  const f = await panelFixture(snapshot, 'ignored_host_chat', { dashboardToken: 'fixture_token', prefsRoute(body) {
    edits.push(body);
    return Response.json({ ...snapshot, prefs: { sessions: { '101-codex:source': body } } });
  } });
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  const choices = () => flatten(f.get('targets')).filter(node => node.attributes['aria-label'] === '回推目标');
  const allTab = flatten(f.get('target-tabs')).find(node => node.tag === 'button' && node.textContent.includes('全部'));
  assert.ok(allTab);
  await allTab.events.click();
  assert.equal(f.get('current-only').hidden, true);
  assert.equal(choices().length, 1);
  assert.deepEqual(choices()[0].children.map(node => node.value), ['', destination.sessionId]);
  choices()[0].value = destination.sessionId;
  await choices()[0].events.change();
  assert.deepEqual(edits[0], { target: '101-codex', sessionId: 'source', ...toCage });
  assert.equal(choices()[0].value, destination.sessionId);
  choices()[0].value = '';
  await choices()[0].events.change();
  assert.deepEqual(edits[1], { target: '101-codex', sessionId: 'source', autoRead: false });
  assert.equal(f.requests.some(([, options]) => options.headers['X-Agy-Conversation-Id']), false);
});

test('空白对话能预绑定和取消，聚焦本地草稿，正式 ID 出现后保存并迁移视图选择', async () => {
  const target = 'win-codex';
  const now = 1_761_000_000_000;
  const first = panelRow(target, 'first', 'active');
  const second = panelRow(target, 'other');
  const snapshot = { prefs: { sessions: {} }, targets: { [target]: panelTarget([first, second]) } };
  const writes = [];
  const f = await panelFixture(snapshot, '', { now: () => now, prefsRoute(body, headers) {
    writes.push([body, headers]);
    return Response.json({ ...snapshot, prefs: { sessions: { [target + ':' + first.sessionId]: { pairedConversationId: body.conversationId } } } });
  } });
  const root = f.get('targets');
  const scope = f.get('current-only');
  const group = () => root.children.find(node => node.tag === 'section');
  const compact = () => group().children.filter(node => node.className === 'compact-row');
  const card = () => group().children.find(node => node.tag === 'article');
  const bind = () => compact()[0].children[2].children.find(node => node.textContent === '绑定');
  assert.match(root.textContent, /新对话未绑定会话/);
  scope.onclick();
  assert.equal(scope.textContent, '仅当前 (0)');
  root.children[0].children.find(node => node.textContent === '显示全部会话').events.click();
  assert.equal(compact().length, 2);

  bind().events.click();
  assert.equal(scope.textContent, '仅当前 (1)');
  assert.equal(scope.attributes['aria-pressed'], 'true');
  assert.doesNotMatch(root.textContent, /other/);
  assert.match(card().textContent, /预绑定 · 发首条消息后生效/);
  assert.match(f.get('feedback').textContent, /已预绑定/);
  assert.deepEqual(f.savedDrafts(), [[target + ':first', now]]);
  const autoRead = card().children.find(node => node.className === 'actions').children[0].children[2].children[0];
  autoRead.events.click();
  assert.equal(f.get('feedback').textContent, '新对话发送首条消息后即可开启自动读取');
  const more = card().children.find(node => node.className === 'actions').children[1].children.at(-1);
  more.events.click();
  const cancel = card().children.find(node => node.className === 'more-panel').children[1].children[0];
  assert.equal(cancel.textContent, '取消绑定');
  cancel.events.click();
  assert.deepEqual(f.savedDrafts(), []);
  assert.equal(compact().length, 2);
  assert.equal(f.intervals.has(800), false);

  bind().events.click();
  scope.onclick();
  assert.equal(scope.textContent, '仅看当前对话');
  f.intervals.get(800).poll();
  assert.deepEqual(f.requests.map(([route]) => route), ['/api/state']);
  f.setConversation('--invalid');
  f.intervals.get(800).poll();
  assert.equal(writes.length, 0);
  f.setConversation('new_chat');
  f.intervals.get(800).poll();
  await flush();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0][0], { target, sessionId: 'first', pairCurrent: true, conversationId: 'new_chat', draftAt: now });
  assert.equal(writes[0][1]['X-Agy-Conversation-Id'], 'new_chat');
  assert.equal(f.intervals.has(800), false);
  assert.deepEqual(f.savedDrafts(), []);
  assert.equal(scope.textContent, '仅看当前对话');
  assert.match(card().textContent, /当前对话/);
  assert.equal(f.get('feedback').textContent, '已自动绑定到当前新对话');
});

test('已存预绑定加载时剔除过期项，切到老对话后静默清空', async () => {
  const target = 'win-codex';
  const now = 1_761_000_000_000;
  const old = panelRow(target, 'expired');
  const fresh = panelRow(target, 'saved');
  const snapshot = { prefs: { sessions: {} }, targets: { [target]: panelTarget([old, fresh]) } };
  const f = await panelFixture(snapshot, '', {
    now: () => now, savedDrafts: [[target + ':expired', now - 30 * 60_000 - 1], [target + ':saved', now - 1000]],
    prefsRoute: () => Response.json({ error: 'draft_target_not_new', message: '目标已存在' }, { status: 409 })
  });
  assert.deepEqual(f.savedDrafts(), [[target + ':saved', now - 1000]]);
  assert.equal(f.get('current-only').textContent, '仅当前 (1)');
  f.switchConversation('old_chat');
  await flush();
  assert.deepEqual(f.savedDrafts(), []);
  assert.equal(f.intervals.has(800), false);
  assert.equal(f.get('feedback').textContent, '');
  assert.doesNotMatch(f.get('targets').textContent, /预绑定 · 发首条消息后生效/);
});

test('空白对话通过更多操作和新建入口添加预绑定，多条草稿逐条自动落盘', async () => {
  const target = 'win-codex';
  const now = 1_761_000_000_000;
  const first = panelRow(target, 'existing');
  const created = panelRow(target, 'new-session');
  const snapshot = { prefs: { sessions: {} }, targets: { [target]: panelTarget([], [first]) } };
  const createdState = { ...snapshot, targets: { [target]: panelTarget([], [first, created]) } };
  const committed = {};
  const writes = [];
  const f = await panelFixture(snapshot, '', { now: () => now, createRoute: route => route === '/api/create'
    ? Response.json({ created: { target, sessionId: created.sessionId }, state: createdState })
    : Response.json({ projects: [{ path: '/fixture/repo' }], requiresPrompt: true }), prefsRoute(body, headers) {
    writes.push([body, headers['X-Agy-Draft-Batch']]);
    committed[target + ':' + body.sessionId] = { pairedConversationId: body.conversationId };
    return Response.json({ ...createdState, prefs: { sessions: committed } });
  } });
  const group = () => f.get('targets').children.find(node => node.tag === 'section');
  const row = group().children.find(node => node.className === 'compact-row');
  row.children[2].children.find(node => node.textContent === '展开').events.click();
  const article = group().children.find(node => node.tag === 'article');
  const actions = article.children.find(node => node.className === 'more-panel').children[1].children;
  actions.find(node => node.textContent === '绑定当前对话').events.click();
  assert.equal(f.get('current-only').textContent, '仅当前 (1)');
  await f.get('new-session').onclick();
  f.get('create-prompt').value = 'Fixture prompt';
  await f.get('create-submit').onclick();
  assert.equal(f.get('feedback').textContent, '已创建并预绑定，发送首条消息后自动生效');
  assert.deepEqual(f.savedDrafts(), [[target + ':existing', now], [target + ':new-session', now]]);
  assert.equal(f.get('current-only').textContent, '仅当前 (2)');
  assert.deepEqual(writes, []);
  f.setConversation('new_chat');
  f.intervals.get(800).poll();
  await flush();
  await flush();
  assert.deepEqual(writes.map(([body]) => body.sessionId), ['existing', 'new-session']);
  assert.ok(writes[0][1]);
  assert.equal(writes[0][1], writes[1][1]);
  assert.deepEqual(f.savedDrafts(), []);
  assert.equal(f.get('feedback').textContent, '已自动绑定到当前新对话');
});

test('关联多个会话时默认聚焦当前对话，手动切换跨刷新保留且审批兜底可查看全部', async () => {
  const fixture = {
    sampledAt: new Date(1000).toISOString(),
    maxAutoReads: 5,
    prefs: { paused: false, notifications: false, sessions: {
      'win-codex:first': { pairedConversationId: 'chat_a' },
      'win-codex:second': { pairedConversationId: 'chat_a' },
      '101-dsh:third': { pairedConversationId: 'chat_a' },
      '101-codex:approval': { pairedConversationId: 'chat_b' },
      'win-codex:hidden': { pairedConversationId: 'chat_a', hidden: true },
      'win-dsh:disabled': { pairedConversationId: 'chat_a' }
    } },
    targets: {
      '101-codex': { ...panelTarget([panelRow('101-codex', 'approval', 'waiting_approval')]),
        rateLimits: { windows: { '5h': { remainingPercent: 42 } } } },
      'win-codex': panelTarget([panelRow('win-codex', 'first', 'active'), panelRow('win-codex', 'hidden', 'waiting_approval')],
        [panelRow('win-codex', 'first'), panelRow('win-codex', 'second')]),
      '101-dsh': panelTarget([], [panelRow('101-dsh', 'third')])
    }
  };
  const f = await panelFixture(fixture, 'chat_a');
  const scope = f.get('current-only');
  const root = f.get('targets');
  const reminder = f.get('outside-approvals');
  const tabs = f.get('target-tabs');
  const groups = () => root.children.filter(group => group.tag === 'section').map(group => group.children[0].children[0].textContent);
  const cards = () => root.children.flatMap(group => group.children.filter(node => node.tag === 'article'))
    .map(card => card.children[0].children[0].children[1].textContent);
  const quota = f.get('usage').children;
  assert.deepEqual(quota.map(pill => pill.textContent), ['5h42%']);
  assert.equal(quota[0].children[1].children[0].style['--fill'], '42%');
  assert.equal(scope.textContent, '仅当前 (3)');
  assert.equal(scope.attributes['aria-pressed'], 'true');
  assert.deepEqual(groups(), ['win-codex', '101-dsh']);
  assert.deepEqual(cards(), ['first', 'second', 'third']);
  assert.equal(tabs.hidden, true);
  assert.equal(reminder.hidden, false);
  assert.equal(reminder.textContent, '其他对话有 1 个待审批 · 查看全部');

  scope.onclick();
  assert.equal(scope.textContent, '仅看当前对话');
  assert.equal(tabs.hidden, false);
  assert.equal(reminder.hidden, false);
  f.update({ ...fixture, sampledAt: new Date(2000).toISOString() });
  assert.equal(scope.attributes['aria-pressed'], 'false');
  assert.deepEqual(groups(), ['win-codex']);

  f.switchConversation('chat_b');
  assert.equal(scope.textContent, '仅当前 (1)');
  assert.deepEqual(groups(), ['101-codex']);
  assert.equal(reminder.hidden, true);
  f.switchConversation('unpaired_chat');
  assert.equal(scope.attributes['aria-pressed'], 'false');
  assert.deepEqual(groups(), ['101-codex']);
  f.switchConversation('chat_a');
  assert.equal(scope.attributes['aria-pressed'], 'false');
  scope.onclick();
  const search = f.get('search');
  search.value = 'no-result';
  search.events.input();
  const fallback = root.children[0].children[1];
  assert.equal(fallback.textContent, '显示全部会话');
  fallback.events.click();
  assert.equal(search.value, '');
  assert.equal(scope.attributes['aria-pressed'], 'false');
  assert.equal(groups().length, 3);

  scope.onclick();
  reminder.onclick();
  assert.equal(reminder.hidden, false);
  assert.equal(tabs.children[0].attributes['aria-pressed'], 'true');
  assert.ok(cards().includes('approval'));
  assert.deepEqual(f.requests.map(([route]) => route), ['/api/state']);
});

test('常规浏览彻底隐藏其他对话已绑定的未审批会话，搜索仍命中', async () => {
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
      { pairedConversationId: 'other_chat', pairLabel: '另一个任务' }])) }
  };
  const f = await panelFixture(snapshot, 'unpaired_chat', { now: () => now });
  const root = f.get('targets');
  const group = () => root.children.find(node => node.tag === 'section');
  const cards = () => group().children.filter(node => node.tag === 'article');
  assert.equal(f.get('target-tabs').hidden, true);
  assert.equal(root.children[0].textContent, '当前对话未绑定会话 · 可从下方快速绑定或右键复制引用');
  assert.equal(cards().length, 0);
  assert.match(group().children.find(node => node.className === 'compact-row').textContent, /expired-reply/);
  assert.equal(group().children.some(node => node.tag === 'details'), false);
  assert.doesNotMatch(group().textContent, /other-completed|other-active|other-idle/);
  assert.match(group().children[0].textContent, /1 个会话/);

  const search = f.get('search');
  search.value = 'other-idle';
  search.events.input();
  assert.equal(cards().length, 1);
  assert.match(cards()[0].textContent, /other-idle/);
  assert.match(cards()[0].textContent, /其他对话 · 另一个任务/);
  assert.equal(group().children.some(node => node.tag === 'details'), false);

  f.get('clear-search').events.click();
  f.update({ ...snapshot, targets: { [target]: panelTarget([finished, active, expired, approval], [idle]) } });
  assert.equal(cards().length, 1);
  assert.match(cards()[0].textContent, /other-approval.*等待原窗口审批/);
  assert.match(f.get('outside-approvals').textContent, /其他对话有 1 个待审批/);
  assert.match(group().children[0].textContent, /2 个会话/);
  assert.equal(root.children.some(node => node.className === 'scope-hint muted'), false);
});

test('未绑定的运行、未读、星标及自动读取使用紧凑行，配对、审批和搜索使用完整卡片', async () => {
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
    ['favorite', 'workspace'], ['auto-read', 'workspace'], ['ordinary', 'workspace']
  ]);
  assert.equal(rows()[0].children[1].children[1].title, active.workspacePath);
  assert.deepEqual(rows()[0].children[2].children.map(node => node.textContent), ['绑定', '引用', '展开']);

  f.get('search').value = 'favorite';
  f.get('search').events.input();
  assert.deepEqual(cards().map(title), ['favorite']);
  assert.equal(rows().length, 0);
  f.get('clear-search').events.click();

  f.update({ ...snapshot, prefs: { sessions: { ...snapshot.prefs.sessions,
    [target + ':active']: { pairedConversationId: 'fixture_chat' } } } });
  assert.deepEqual(cards().map(title), ['active']);
  assert.match(cards()[0].className, /current-pair/);
  f.get('current-only').onclick();
  assert.deepEqual(cards().map(title), ['active', 'approval']);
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

test('近期会话前 8 条直接展示，余项折叠，紧凑行可绑定、复制与展开', async () => {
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
  assert.equal(more.children.slice(1).filter(node => node.className === 'compact-row').length, 20);
  const [, main, actions] = compact()[0].children;
  assert.equal(main.children[0].title, first.title);
  assert.equal(main.children[1].textContent, 'workspace');
  assert.equal(main.children[1].title, first.workspacePath);
  assert.deepEqual(actions.children.map(node => node.textContent), ['绑定', '引用', '展开']);
  const [bind, copy, expand] = actions.children;
  await bind.events.click();
  assert.equal(f.requests.at(-1)[0], '/api/prefs');
  assert.deepEqual(JSON.parse(f.requests.at(-1)[1].body),
    { target, sessionId: first.sessionId, pairCurrent: true, conversationId: 'fixture_chat' });
  await copy.events.click();
  assert.deepEqual(JSON.parse(copied.at(-1)), { target, sessionId: first.sessionId, expectedWorkspace: first.workspacePath });
  let prevented = false;
  await copy.events.contextmenu({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(copied.at(-1), '请使用 win-codex 会话 idle-0（标题：idle-0，工作区：/mock/workspace）：');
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
  get('create-thinking').value = 'high';
  await get('create-submit').onclick();
  assert.deepEqual(JSON.parse(f.requests.at(-1)[1].body), {
    target: codex, workspacePath: '/fixture/repo', prompt: 'Fixture first line', thinking: 'high', conversationId: 'fixture_chat'
  });
  assert.equal(get('create-panel').hidden, false);
  assert.equal(get('create-prompt').value, 'Fixture first line');
  assert.match(get('feedback').textContent, /未在目标端找到/);

  get('create-target').value = dsh;
  await get('create-target').events.change();
  assert.equal(get('create-thinking').disabled, true);
  assert.equal(get('create-thinking').children[0].textContent, 'DSH 沿用默认');
  assert.equal(get('create-model').disabled, true);
  assert.equal(get('create-model').children[0].textContent, '沿用 DSH 默认模型');
  assert.equal(get('create-workspace-input').hidden, false);
  get('create-workspace-input').value = '/fixture/dsh';
  get('create-prompt').value = '';
  const submitted = get('create-submit').onclick();
  assert.equal(get('create-submit').disabled, true);
  assert.equal(get('create-submit').textContent, '创建中…');
  await get('create-submit').onclick();
  assert.equal(f.requests.filter(([route]) => route === '/api/create').length, 2);
  assert.deepEqual(JSON.parse(f.requests.at(-1)[1].body), { target: dsh, workspacePath: '/fixture/dsh', conversationId: 'fixture_chat' });
  finish();
  await submitted;
  assert.equal(get('create-panel').hidden, true);
  assert.equal(get('create-workspace-input').value, '');
  assert.equal(get('create-submit').textContent, '创建并绑定');
  assert.equal(get('feedback').textContent, '已创建并绑定会话');
});

test('顶栏跟随目标显示有效 Codex 窗口和重置时间，DSH 按余额、消耗、次数回退', async () => {
  let now = Date.parse('2026-11-27T12:00:00+08:00');
  const codex = 'win-codex';
  const dsh = '101-dsh';
  const usage = {
    pricingTier: { isPeak: false, label: '谷价', multiplier: 1, reason: '工作日非峰价时段', nextChangeAt: now + 2 * 3600_000, nextLabel: '峰价' },
    balance: 0, todayUsage: 2.4, todayCalls: 6, currency: 'USD', usageCurrency: 'CNY', source: 'deepseek-api'
  };
  const snapshot = { prefs: { sessions: {} }, dshUsage: usage, targets: {
    [codex]: { ...panelTarget([]), rateLimits: { windows: { '7d': { remainingPercent: 66, resetsAt: now / 1000 + 53 * 3600 } } } },
    [dsh]: panelTarget([])
  } };
  const f = await panelFixture(snapshot, '', { now: () => now });
  const quota = () => f.get('usage').children;
  const select = name => f.get('target-tabs').children.find(node => node.textContent === name).events.click();
  assert.deepEqual(quota().map(node => node.textContent), ['7d66%']);
  assert.equal(quota()[0].title, '7d 剩余 66% · 约 2天5小时 后重置');
  now += 3600_000;
  await f.timer.poll();
  await flush();
  assert.equal(quota()[0].title, '7d 剩余 66% · 约 2天4小时 后重置');
  select(dsh);
  assert.deepEqual(quota().map(node => node.textContent), ['谷价 1×', '$0.00']);
  assert.match(quota()[0].className, /quota-tier-valley/);
  assert.match(quota()[0].title, /约 1小时 后切换峰价/);
  assert.match(quota()[1].title, /今日消耗 ¥2\.40.*来源 DeepSeek API/);
  const update = overrides => f.update({ ...snapshot, dshUsage: { ...usage, ...overrides } });
  update({ balance: null, pricingTier: { ...usage.pricingTier, isPeak: true, label: '峰价', multiplier: 2 } });
  assert.equal(quota()[0].textContent, '峰价 2×');
  assert.match(quota()[0].className, /quota-tier-peak/);
  assert.equal(quota()[1].textContent, '今日 ¥2.40');
  update({ balance: null, todayUsage: 0 });
  assert.equal(quota()[1].textContent, '今日 6次');
  update({ balance: null, todayUsage: null, todayCalls: null });
  assert.equal(quota()[1].textContent, '本地账本 —');
  f.update({ ...snapshot, targets: { [codex]: panelTarget([]), [dsh]: panelTarget([]) } });
  select(codex);
  assert.deepEqual(quota().map(node => node.textContent), ['7d—']);
});

test('新建面板联动模型和思考强度，可手动输入，默认值省略且失败保留选择', async () => {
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
  const custom = get('create-model-input');
  const options = node => node.children.map(option => [option.value, option.textContent]);
  const select = value => { model.value = value; model.events.change(); };
  await get('new-session').onclick();
  assert.equal(model.disabled, false);
  assert.deepEqual(options(model), [
    ['', '默认模型 (fixture-base)'], ['fixture-base', 'fixture-base'],
    ['fixture-deep', 'Deep fixture (fixture-deep)'], ['__custom__', '手动输入模型…']
  ]);
  assert.deepEqual(options(thinking), [['', '默认强度 (medium)'], ['low', 'low'], ['medium', 'medium']]);
  thinking.value = 'medium';
  select('fixture-deep');
  assert.deepEqual(options(thinking), [['', '默认强度 (medium)'], ['medium', 'medium'], ['max', 'max']]);
  assert.equal(thinking.value, 'medium');
  thinking.value = 'max';
  get('create-prompt').value = 'Fixture first line';
  await get('create-submit').onclick();
  assert.deepEqual(posted.at(-1), {
    target, workspacePath: '/fixture/repo', prompt: 'Fixture first line', model: 'fixture-deep',
    thinking: 'max', conversationId: 'fixture_chat'
  });
  assert.equal(model.value, 'fixture-deep');
  assert.equal(thinking.value, 'max');

  select('__custom__');
  assert.equal(custom.hidden, false);
  assert.equal(thinking.value, '');
  await get('create-submit').onclick();
  assert.equal(Object.hasOwn(posted.at(-1), 'model'), false);
  assert.equal(Object.hasOwn(posted.at(-1), 'thinking'), false);
  custom.value = '  fixture-manual  ';
  custom.events.input();
  assert.ok(options(thinking).some(([value]) => value === 'max'));
  await get('create-submit').onclick();
  assert.equal(posted.at(-1).model, 'fixture-manual');
  assert.equal(custom.value, '  fixture-manual  ');

  get('create-target').value = dsh;
  await get('create-target').events.change();
  assert.deepEqual(options(model), [['', '沿用 DSH 默认模型']]);
  assert.deepEqual(options(thinking), [['', 'DSH 沿用默认']]);
  assert.ok(model.disabled && thinking.disabled);
  assert.ok(custom.hidden);
  assert.equal(custom.value, '');

  get('create-target').value = target;
  await get('create-target').events.change();
  assert.equal(model.value, '');
  assert.equal(thinking.value, '');
  select('__custom__');
  custom.value = 'fixture-manual';
  custom.events.input();
  thinking.value = 'max';
  createSucceeds = true;
  await get('create-submit').onclick();
  assert.equal(posted.at(-1).model, 'fixture-manual');
  assert.equal(posted.at(-1).thinking, 'max');
  assert.equal(get('create-panel').hidden, true);
  assert.deepEqual([model.value, thinking.value, custom.value, custom.hidden], ['', '', '', true]);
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
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const system = html.match(/:root:not\(\[data-theme="light"\]\)\s*\{([^}]+)\}/)?.[1];
  const forced = html.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/)?.[1];
  const tokens = css => Object.fromEntries([...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]));
  assert.equal(Object.keys(tokens(forced)).length, 20);
  assert.deepEqual(tokens(forced), tokens(system));
  assert.match(forced, /color-scheme: dark/);
  assert.match(html, /:root\[data-theme="light"\]\s*\{\s*color-scheme:\s*light/);
  assert.match(html, /id="notifications"[^>]*>.*<\/button>\s*<button id="theme-toggle"[^>]*class="icon-button"/);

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
    prefs: { sessions: { 'win-codex:fixture-card': { pairedConversationId: 'other_chat', starred: true } } }
  };
  const f = await panelFixture(snapshot, 'current_chat');
  const search = f.get('search');
  search.value = row.title;
  search.events.input();
  const card = () => f.get('targets').children.find(node => node.tag === 'section').children.find(node => node.tag === 'article');
  const primary = card().children.find(node => node.className === 'actions').children[0];
  const secondary = card().children.find(node => node.className === 'actions').children[1];
  assert.deepEqual(primary.children.map(node => node.textContent), ['读会话', '引用', '全自动']);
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
  const [form, actions] = panel().children;
  const input = form.children[0];
  assert.equal(input.maxLength, 32);
  assert.equal(form.children[1].textContent, '保存标签');
  assert.deepEqual(actions.children.map(node => node.textContent), ['绑定当前对话', '取消绑定', '隐藏']);
  input.value = 'Fixture label';
  form.events.submit({ preventDefault() {} });
  await flush();
  assert.deepEqual(JSON.parse(f.requests.at(-1)[1].body), { target: row.target, sessionId: row.sessionId, pairLabel: 'Fixture label' });
  const nextMore = card().children.find(node => node.className === 'actions').children[1].children[1];
  nextMore.events.click();
  assert.equal(panel().hidden, true);
});

test('「读会话」展开现有摘要，切换收起内容时不重新请求', async () => {
  const row = panelRow('win-codex', 'fixture-summary', 'active');
  const snapshot = { maxAutoReads: 5, targets: { [row.target]: panelTarget([row]) },
    prefs: { sessions: { [row.target + ':' + row.sessionId]: { pairedConversationId: 'fixture_chat' } } } };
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
    ['/api/state', '/api/summary?target=win-codex&sessionId=fixture-summary', '/api/state']);
});

test('「引用」左键复制 JSON，右键禁止菜单并复制可续写提示词', async () => {
  const row = { ...panelRow('win-codex', 'fixture-reference', 'active'),
    title: ' \x00Draft\nreview\x7f ', workspacePath: '\t/mock/a\tb\r ', activeTurnId: 'fixture-turn' };
  const snapshot = { maxAutoReads: 5, targets: { [row.target]: panelTarget([row]) },
    prefs: { sessions: { [row.target + ':' + row.sessionId]: { pairedConversationId: 'fixture_chat' } } } };
  const writes = [];
  const f = await panelFixture(snapshot, 'fixture_chat', { clipboard: { writeText: async text => writes.push(text) } });
  const copy = () => f.get('targets').children[0].children.find(node => node.tag === 'article')
    .children.find(node => node.className === 'actions').children[0].children[1];
  assert.equal(copy().textContent, '引用');
  assert.equal(copy().title, '左键复制引用 JSON；右键复制可续写提示词');
  await copy().events.click();
  assert.deepEqual(JSON.parse(writes.at(-1)), { target: row.target, sessionId: row.sessionId,
    expectedWorkspace: row.workspacePath, expectedTurnId: row.activeTurnId });
  assert.equal(f.get('feedback').textContent, '已复制会话引用');

  let prevented = 0;
  const contextmenu = () => copy().events.contextmenu({ preventDefault() { prevented++; } });
  await contextmenu();
  assert.equal(writes.at(-1), '请使用 win-codex 会话 fixture-reference（标题：Draft review，工作区：/mock/a b，当前轮次：fixture-turn）：');
  assert.equal(f.get('feedback').textContent, '已复制可续写提示词，粘贴到对话框即可补充需求');

  const partial = { ...row, title: '\n\x7f', workspacePath: '/mock/workspace', activeTurnId: null };
  f.update({ ...snapshot, targets: { [row.target]: panelTarget([partial]) } });
  await contextmenu();
  assert.equal(writes.at(-1), '请使用 win-codex 会话 fixture-reference（工作区：/mock/workspace）：');
  await copy().events.click();
  assert.equal('expectedTurnId' in JSON.parse(writes.at(-1)), false);
  f.update({ ...snapshot, targets: { [row.target]: panelTarget([{ ...partial, workspacePath: undefined }]) } });
  await contextmenu();
  assert.equal(writes.at(-1), '请使用 win-codex 会话 fixture-reference：');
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
  assert.equal(badge({ state: 'idle', outcome: 'completed', unread: old }, false), '离线');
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

test('终态读取精确轮次，脱敏并过滤私有输出，含完整引用且不超过 4000 字符', async t => {
  const f = await fixture(t, {}, undefined, { readPage: turnId => ({ workspacePath: '/mock', messages: [
    { role: 'user', turnId: 'prior', text: 'old turn private fixture' },
    { role: 'system', turnId, text: 'private instructions fixture' },
    { role: 'assistant', phase: 'analysis', turnId, text: 'private reasoning fixture' },
    { role: 'tool', turnId, text: 'private output fixture' },
    { role: 'user', turnId, text: '样例问题 password=mock_secret' },
    { role: 'assistant', phase: 'final_answer', turnId, text: '样例答复 api_key=mock_api\n' + '好'.repeat(4000) }
  ] }) });
  assert.equal((await autoReadSetting(f, { autoRead: true, conversationId: 'bound_chat', projectId: 'bound_project' })).status, 200);
  await probe(f);
  f.conclude();
  await probe(f);
  assert.equal(f.wakes.length, 1);
  assert.deepEqual(f.reads, [[id, { limit: 20, maxChars: 4000 }]]);
  const [conversationId, message, options] = f.wakes[0];
  assert.equal(conversationId, 'bound_chat');
  assert.deepEqual(options, { projectId: 'bound_project' });
  for (const value of ['第 1/5 轮', 'target: 101-codex', 'sessionId: ' + id, 'title: Mock',
    'expectedWorkspace: /mock', 'turnId: ' + lastTurn, '样例问题', '样例答复', '[已遮盖]']) {
    assert.ok(message.includes(value), value);
  }
  assert.doesNotMatch(message, /private|mock_secret|mock_api/);
  assert.ok(message.includes('请按本 Antigravity 对话中已获授权的原任务目标做大脑验收。'
    + '需要继续排查、翻查代码或较大修改时，默认通过 bridge_send 派发给协作窗口执行并自测，不在本端铺开查改；仅思考输出、几行微调或用户明确要求时才在本端直接动手。'));
  assert.equal(message.length, 4000);
  assert.equal(autoReadPref(f).lastAutoReadTurnId, lastTurn);
  assert.equal(autoReadPref(f).autoReadCount, 1);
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
  await autoReadSetting(f, { autoRead: true, conversationId: 'approval_chat' });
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
  assert.equal(autoReadPref(f).autoReadCount, 0);
  assert.equal(autoReadPref(f).lastAutoReadApprovalTurnId, lastTurn);
  assert.match(f.wakes[0][1], /等待审批.*到原窗口确认/s);
  assert.doesNotMatch(f.wakes[0][1], /可继续推进|第 \d/);

  f.observe('idle', lastTurn, 'interrupted');
  const result = await probe(f);
  assert.equal(result.targets[target].sessions[0].outcome, 'interrupted');
  assert.equal(f.wakes.length, 2);
  assert.match(f.wakes[1][1], /已中断 · 第 1\/5 轮/);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread, null);
});

const cageRecipient = { target: 'cage-claude', sessionId: 'cage-discussion',
  title: '克小姐调度会话', workspacePath: '/cage/myWork', state: 'idle' };
const toCage = { autoRead: true, autoReadTarget: 'cage-claude', autoReadSessionId: cageRecipient.sessionId,
  autoReadWorkspacePath: cageRecipient.workspacePath };

test('独立看板只向显式绑定的 Cage 托管会话回推，通知审批并熔断，不唤醒 Antigravity', async t => {
  const sends = [];
  const f = await fixture(t, {}, 'cage-claude', {
    mode: 'standalone', env: { ANTIGRAVITY_CONVERSATION_ID: 'legacy_chat' },
    lookupRunning: () => assert.fail('Standalone must not look up Antigravity chats'),
    adapterMethods: { 'cage-claude': { send: async args => { sends.push(args); return { result: 'accepted' }; } } }
  });
  f.extraSessions.push(cageRecipient);
  await probe(f);
  const wrongSource = await f.request('POST', '/api/prefs', { ...toCage, ...cageRecipient });
  assert.equal(wrongSource.body.error, 'invalid_auto_read_source');
  const wrongDestination = await autoReadSetting(f, { ...toCage, autoReadWorkspacePath: '/other' });
  assert.equal(wrongDestination.body.error, 'invalid_auto_read_destination');
  assert.equal((await autoReadSetting(f, { ...toCage, autoReadLimit: 1 })).status, 200);
  const tracking = await f.request('POST', '/api/nudge', { target, sessionId: id, workspacePath: '/mock',
    action: 'send', turnId: lastTurn, trackingOnly: true, autoReadOnFinish: true, conversationId: 'wrong_chat' },
    { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken });
  assert.equal(tracking.status, 202);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].tracking.turnId, lastTurn);
  assert.equal(autoReadPref(f).pairedConversationId, undefined);
  f.observe('waiting_approval', lastTurn);
  await probe(f);
  assert.equal(sends.length, 1);
  assert.match(sends[0].prompt, /等待审批.*到原窗口确认/s);
  assert.equal(f.reads.length, 0);
  assert.equal(autoReadPref(f).autoReadCount, 0);
  f.observe('idle', lastTurn, 'interrupted');
  await probe(f);
  assert.equal(sends.length, 1);
  f.tick(30_000);
  const cooldown = [...f.tasks].find(([, job]) => job.delay === 30_000);
  assert.ok(cooldown);
  f.tasks.delete(cooldown[0]);
  cooldown[1].fn();
  await flush();
  assert.equal(sends.length, 2);
  assert.equal(sends[1].sessionId, cageRecipient.sessionId);
  assert.equal(sends[1].expectedWorkspace, cageRecipient.workspacePath);
  assert.equal(sends[1].mode, 'queue');
  assert.notEqual(sends[0].operationId, sends[1].operationId);
  assert.match(sends[1].prompt, /已中断.*native-bridge.*safe answer/s);
  assert.doesNotMatch(sends[1].prompt, /Antigravity/);
  assert.equal(autoReadPref(f).autoReadCount, 1);
  assert.equal(autoReadPref(f).autoRead, false);
  assert.equal(autoReadPref(f).autoReadLimitReached, true);
  assert.deepEqual(f.wakes, []);
});

test('目标 Cage 忙碌或未就绪时保留轮次，冷却后复用同一请求编号且只计成功一次', async t => {
  const sends = [];
  const results = ['queue_waiting_for_idle', 'bridge_not_ready', null];
  const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone',
    adapterMethods: { 'cage-claude': { send: async args => {
      sends.push(args);
      const reason = results.shift();
      return reason ? { result: 'not_sent', reason } : { result: 'accepted' };
    } } } });
  f.extraSessions.push(cageRecipient);
  await probe(f);
  await autoReadSetting(f, toCage);
  f.conclude();
  await probe(f);
  for (const expected of [/正在处理/, /尚未就绪/]) {
    assert.equal(autoReadPref(f).autoReadCount, 0);
    assert.match(autoReadPref(f).autoReadError, expected);
    assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, lastTurn);
    f.tick(30_000);
    const retry = [...f.tasks].find(([, job]) => job.delay === 30_000);
    assert.ok(retry);
    f.tasks.delete(retry[0]);
    retry[1].fn();
    await flush();
  }
  assert.equal(sends.length, 3);
  assert.equal(new Set(sends.map(args => args.operationId)).size, 1);
  assert.equal(autoReadPref(f).autoReadCount, 1);
  assert.equal(autoReadPref(f).autoReadError, null);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread, null);
});

test('Cage 回推保留限频、停用开关与未知回执，不计数或自动重发', async t => {
  for (const [result, message] of [
    [{ result: 'not_sent', reason: 'cage_rate_limit_exceeded' }, /5 小时/],
    [new BridgeError('CAGE_KILL_SWITCH_ACTIVE', 'paused'), /停用开关/],
    [{ result: 'unknown' }, /autoread:101-codex:.*停止重试/]
  ]) {
    let attempts = 0;
    const f = await fixture(t, {}, 'cage-claude', { mode: 'standalone',
      adapterMethods: { 'cage-claude': { send: async () => {
        attempts++;
        if (result instanceof Error) throw result;
        return result;
      } } } });
    f.extraSessions.push(cageRecipient);
    await probe(f);
    await autoReadSetting(f, toCage);
    f.conclude();
    await probe(f);
    assert.equal(autoReadPref(f).autoReadCount, 0);
    assert.match(autoReadPref(f).autoReadError, message);
    f.tick(30_000);
    for (const job of [...f.tasks.values()]) job.fn();
    await flush();
    assert.equal(attempts, 1);
    assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, lastTurn);
    await f.app.close();
  }
});

test('旧轮次自动转发返回后保留更新轮次的未读回复', async t => {
  let finishWake;
  const host = new Promise(resolve => { finishWake = resolve; });
  const f = await fixture(t, {}, undefined, { sendMessage: () => host });
  await autoReadSetting(f, { autoRead: true, conversationId: 'fixture_chat' });
  await probe(f);
  f.conclude();
  await probe(f);
  assert.equal(f.wakes.length, 1);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, lastTurn);
  f.observe('active', 'later-turn');
  await probe(f);
  f.observe('idle', 'later-turn', 'failed');
  await probe(f);
  finishWake();
  await flush();
  assert.equal(f.wakes.length, 1);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, 'later-turn');
});

test('连续跟进默认五轮，30 秒冷却期间不丢轮，熔断后派发参数无法重开', async t => {
  const f = await fixture(t);
  await autoReadSetting(f, { autoRead: true, conversationId: 'fuse_chat' });
  for (let number = 1; number <= 5; number++) {
    const round = 'round-' + number;
    f.observe('active', round);
    await probe(f);
    f.observe('idle', round, number === 3 ? 'failed' : 'completed');
    await probe(f);
    if (number > 1) {
      assert.equal(f.wakes.length, number - 1);
      f.tick(30_000);
      const scheduled = [...f.tasks].find(([, job]) => job.delay === 30_000);
      assert.ok(scheduled);
      f.tasks.delete(scheduled[0]);
      scheduled[1].fn();
      await flush();
    }
    assert.equal(f.wakes.length, number);
    assert.match(f.wakes.at(-1)[1], new RegExp('第 ' + number + '/5 轮'));
  }
  const final = f.wakes.at(-1)[1];
  assert.match(final, /已达连续自动跟进上限（5 轮）.*停止派发/);
  assert.doesNotMatch(final, /可继续推进/);
  assert.equal(autoReadPref(f).autoRead, false);
  assert.equal(autoReadPref(f).autoReadCount, 5);
  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const sent = await f.request('POST', '/api/nudge', { target, sessionId: id, action: 'send', workspacePath: '/mock',
    autoReadOnFinish: true, conversationId: 'other_chat' }, headers);
  assert.equal(sent.status, 202);
  assert.equal(autoReadPref(f).autoRead, false);
  await autoReadSetting(f, { autoRead: true, conversationId: 'fuse_chat' });
  assert.equal(autoReadPref(f).autoReadCount, 0);
  f.observe('active', 'round-1');
  await probe(f);
  f.observe('idle', 'round-1', 'completed');
  await probe(f);
  assert.equal(f.wakes.length, 5);
});

test('会话自定义跟进上限优先于全局配置，达到上限关闭，拒绝非法值', async t => {
  const f = await fixture(t, {}, undefined, { sidecar: { maxAutoReads: 3 } });
  const initial = await autoReadSetting(f, { autoRead: true, conversationId: 'limit_chat' });
  assert.equal(initial.body.maxAutoReads, 3);
  for (const limit of [0, -1, 21, 1.5, '3', null]) {
    const invalid = await autoReadSetting(f, { autoReadLimit: limit });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, 'invalid_auto_read_limit');
  }
  assert.equal(autoReadPref(f).autoReadLimit, undefined);
  const changed = await autoReadSetting(f, { autoReadLimit: 1 });
  assert.equal(changed.status, 200);
  assert.equal(autoReadPref(f).autoReadLimit, 1);
  await probe(f);
  f.conclude();
  await probe(f);
  assert.match(f.wakes[0][1], /第 1\/1 轮.*跟进上限（1 轮）/s);
  assert.equal(autoReadPref(f).autoRead, false);
});

test('自动读取绑定按前端、最近派发、Sidecar 环境依次回退，并拒绝缺失或非法 ID', async t => {
  const empty = await fixture(t);
  const missing = await autoReadSetting(empty, { autoRead: true });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.message, '请先打开要唤醒的 Antigravity 对话后再开启自动读取');
  for (const conversationId of ['" ; echo x', '--help', 'x'.repeat(129)]) {
    const invalid = await autoReadSetting(empty, { autoRead: true, conversationId });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, 'invalid_host_id');
  }
  const f = await fixture(t, {}, undefined, { env: { ANTIGRAVITY_CONVERSATION_ID: 'env_chat', ANTIGRAVITY_PROJECT_ID: 'env_project' } });
  assert.equal((await autoReadSetting(f, { autoRead: true })).status, 200);
  assert.equal(autoReadPref(f).autoReadConversationId, 'env_chat');
  await autoReadSetting(f, { autoRead: false });

  const headers = { 'X-Bridge-Token': f.files.get(runtimeName).nudgeToken };
  const payload = { action: 'send', target, sessionId: id, workspacePath: '/mock', beforeTurnId: 'older' };
  assert.equal((await f.request('POST', '/api/nudge', { ...payload, conversationId: 'x/bad' }, headers)).status, 400);
  assert.equal((await f.request('POST', '/api/nudge', { ...payload, conversationId: 'dispatch_chat', projectId: 'dispatch_project' }, headers)).status, 202);
  assert.equal(autoReadPref(f).autoRead, false);
  assert.equal(autoReadPref(f).lastDispatchConversationId, 'dispatch_chat');
  await autoReadSetting(f, { autoRead: true, conversationId: '' });
  assert.equal(autoReadPref(f).autoReadConversationId, 'dispatch_chat');
  assert.equal(autoReadPref(f).autoReadProjectId, 'dispatch_project');
  await autoReadSetting(f, { autoRead: false });
  await autoReadSetting(f, { autoRead: true, conversationId: 'panel_chat', projectId: 'panel_project' });
  assert.equal(autoReadPref(f).autoReadConversationId, 'panel_chat');

  const opted = await f.request('POST', '/api/nudge', { ...payload, sessionId: 'other-fixture',
    autoReadOnFinish: true, conversationId: 'mcp_opted' }, headers);
  assert.equal(opted.status, 202);
  assert.equal(f.files.get('prefs.json').sessions[target + ':other-fixture'].autoReadConversationId, 'mcp_opted');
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
  await autoReadSetting(f, { autoRead: true, conversationId: 'error_chat' });
  await probe(f);
  f.conclude();
  await probe(f);
  assert.equal(autoReadPref(f).autoReadError, '自动读取公开问答失败');
  assert.equal(f.wakes.length, 0);
  assert.equal(f.files.get('state.json').targets[target].sessions[0].unread.turnId, lastTurn);

  failRead = false;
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
  assert.equal(autoReadPref(f).autoReadError, '唤醒 Antigravity 失败，请在原对话核对');
  assert.equal(autoReadPref(f).lastAutoReadTurnId, 'newer');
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

test('自动读取控件只在开启后显示轮数，直接提交编辑值和当前绑定', async () => {
  const html = readFileSync(new URL('../src/sidecar/ui.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('function button('), html.indexOf('function card('));
  const el = (tag, className, text) => ({
    tag, className, text, children: [], events: {}, attributes: {},
    append(...nodes) { this.children.push(...nodes); },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, callback) { this.events[name] = callback; }
  });
  const controls = new Function('el', 'state', 'window', 'currentConversation', code + '\nreturn autoReadControls;')(
    el, { maxAutoReads: 5 }, { sidecar: { projectId: 'local_project' } }, () => 'local_chat'
  );
  const edits = [];
  const change = async edit => { edits.push(edit); return edit.autoReadLimit !== 21; };
  const off = controls({}, change);
  assert.deepEqual(off.children.map(child => child.tag), ['button']);
  assert.equal(off.children[0].text, '全自动');
  assert.equal(off.children[0].attributes['aria-label'], '全自动');
  assert.equal(off.children[0].attributes['aria-pressed'], 'false');
  off.children[0].events.click();
  assert.deepEqual(edits[0], { autoRead: true, conversationId: 'local_chat', projectId: 'local_project' });

  const on = controls({ autoRead: true, autoReadCount: 1, autoReadLimit: 4, autoReadConversationId: 'local_chat' }, change);
  const [toggle, input] = on.children;
  assert.equal(toggle.text, '自动 1/4');
  assert.equal(toggle.attributes['aria-label'], '自动读取 1/4');
  assert.equal(toggle.attributes['aria-pressed'], 'true');
  assert.equal(toggle.title, '绑定对话 local_ch');
  assert.deepEqual([input.type, input.min, input.max, input.value], ['number', '1', '20', '4']);
  input.value = '2';
  await input.events.change();
  assert.deepEqual(edits.at(-1), { autoReadLimit: 2 });
  input.value = '21';
  await input.events.change();
  assert.equal(input.value, '4');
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
