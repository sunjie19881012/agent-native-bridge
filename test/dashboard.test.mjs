import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runDashboard } from '../bin/dashboard.mjs';
import { readLocalJson } from '../src/shared/bridge-cache.mjs';
import { listenLoopback } from '../src/sidecar/http.mjs';
import { dashboardUrlFor, findSidecar, runtimeName, startOwnedSidecar } from '../src/sidecar/runtime.mjs';
import { runSidecar, startSidecar } from '../src/sidecar/server.mjs';
import { AntigravityAcp } from '../src/adapters/antigravity-acp.mjs';
import { createToolInvoker } from '../src/mcp/server.mjs';

const mockAdapters = () => {
  const heartbeat = async () => ({ sessions: [], catalog: [] });
  return { '101-codex': { heartbeat }, 'win-codex': { heartbeat } };
};
const start = (directory, mode, options = {}) =>
  startSidecar({ directory, mode, dashboardPort: null, config: {}, adapters: mockAdapters(), ...options });
const baseUrl = port => 'http://127.0.0.1:' + port;
const tokenFrom = html => html.match(/const dashboardToken = "([a-f0-9]{64})"/)?.[1];
// Exercise compatibility with an existing installation that still owns the port.
const hosted = (directory, port, options = {}) => startOwnedSidecar(directory, () =>
  start(directory, 'antigravity', { dashboardPort: port, uiToken: 'fixture-ui-token',
    readAgyQuota: async () => null, warn: () => {}, ...options }));

test('Codex 对话入口仅使用本轮线程 ID，不猜最近会话，不启动服务', async () => {
  const id = '12345678-1234-1234-1234-123456789abc';
  let result;
  await runDashboard(['--codex-link', '--port', '17799'], { CODEX_THREAD_ID: id }, { output: value => { result = value; } });
  assert.equal(result, 'http://127.0.0.1:17799/?dashboard=1#codex=' + id);
  await assert.rejects(runDashboard(['--codex-link'], {}), /CODEX_THREAD_ID/);
});

test('普通看板拒绝嵌入，仅 DSH 专用页允许本地桌面宿主', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-dsh-'));
  const app = await start(directory, 'standalone');
  t.after(() => app.close());
  const root = baseUrl(app.port);
  assert.equal((await fetch(root)).headers.get('x-frame-options'), 'DENY');
  for (const route of ['/', '/discussion.html']) {
    const page = await fetch(root + route + '?dashboard=1&embed=dsh');
    assert.equal(page.headers.get('content-security-policy'), 'frame-ancestors dsh-app://app');
    assert.ok(tokenFrom(await page.text()));
    const web = await fetch(root + route + '?dashboard=1&embed=101-dsh');
    assert.equal(web.headers.get('content-security-policy'), 'frame-ancestors http://127.0.0.1:3081');
    assert.ok(tokenFrom(await web.text()));
  }
});

test('桌面看板可以在服务重启后重新获取回环会话', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-dashboard-reconnect-'));
  const fixed = await unusedPort();
  const first = await hosted(directory, fixed);
  const browser = baseUrl(fixed);
  const before = tokenFrom(await fetch(dashboardUrlFor(fixed)).then(response => response.text()));
  await first.close();
  const second = await hosted(directory, fixed);
  t.after(() => second.close());
  const state = token => fetch(browser + '/api/state', { headers: { 'X-Sidecar-Token': token } });
  assert.equal((await state(before)).status, 401);
  const endpoint = browser + '/api/dashboard-session';
  const renewed = await fetch(endpoint);
  assert.equal((await fetch(endpoint + '?dashboard=1&desktop=1').then(r => r.json())).desktopBinding, true);
  assert.equal(renewed.headers.get('cache-control'), 'no-store');
  const { token } = await renewed.json();
  assert.notEqual(token, before);
  assert.equal((await state(token)).status, 200);
  assert.equal((await fetch(endpoint, { headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal((await fetch(baseUrl(second.port) + '/api/dashboard-session')).status, 404);
});

async function unusedPort() {
  const socket = http.createServer();
  const port = await listenLoopback(socket, 0);
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test('吉米尼只读索引在两个入口共用，不能用会话读写 API 操作', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-dashboard-readonly-'));
  const source = { target: 'win-antigravity', sessionId: 'fixture', title: 'index title', state: 'idle' };
  const catalog = { readOnly: true, reachable: true, sessions: [], catalog: { sessions: [source] } };
  const fixed = await unusedPort();
  const app = await hosted(directory, fixed, { readAntigravity: () => catalog, readAgyQuota: async () => ({ error: 'agy 读取超时' }) });
  t.after(() => app.close());
  const browser = baseUrl(app.dashboardPort);
  const html = await fetch(dashboardUrlFor(app.dashboardPort)).then(response => response.text());
  const headers = { 'X-Sidecar-Token': tokenFrom(html), 'Content-Type': 'application/json' };
  const visible = await fetch(browser + '/api/state', { headers }).then(response => response.json());
  const { rateLimits, quotaError, ...actualCatalog } = visible.targets['win-antigravity'];
  assert.deepEqual(actualCatalog, catalog);
  assert.equal(rateLimits, null);
  assert.ok(['正在读取 AGY 额度', 'agy 读取超时'].includes(quotaError));
  const host = await fetch(baseUrl(app.port) + '/api/state', { headers: { 'X-Sidecar-Token': 'fixture-ui-token' } })
    .then(response => response.json());
  const { quotaError: hostQuotaError, ...hostCatalog } = host.targets['win-antigravity'];
  assert.deepEqual(hostCatalog, { ...catalog, rateLimits: null });
  assert.equal(hostQuotaError, 'agy 读取超时');
  assert.equal((await fetch(browser + '/api/summary?target=win-antigravity&sessionId=fixture', { headers })).status, 404);
  assert.equal((await fetch(browser + '/api/create', { method: 'POST', headers, body: JSON.stringify({
    target: 'win-antigravity', workspacePath: 'C:\\fixture', prompt: 'ignored'
  }) })).status, 400);
});

test('独立窗口和宿主侧栏共享按派单登记的主会话', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-dashboard-parity-'));
  const cage = { target: 'cage-claude', sessionId: 'cage-managed', title: 'Cage 主会话', state: 'idle', workspacePath: '/project' };
  const worker = { target: 'win-codex', sessionId: 'worker', title: '任务', state: 'idle', workspacePath: 'C:\\project' };
  const agy = { target: 'win-antigravity', sessionId: 'agy-index', projectId: 'host-project', title: '吉米尼', state: 'idle' };
  const adapters = mockAdapters();
  adapters['cage-claude'] = { heartbeat: async () => ({ sessions: [cage], catalog: [cage] }) };
  adapters['win-codex'] = {
    heartbeat: async () => ({ sessions: [worker], catalog: [worker] }),
    create: async () => ({ result: 'created', target: worker.target, sessionId: 'created-worker', workspacePath: worker.workspacePath })
  };
  const fixed = await unusedPort();
  const app = await hosted(directory, fixed, { adapters, readAntigravity: () => ({
    readOnly: true, reachable: true, sessions: [], catalog: { sessions: [agy] }
  }) });
  t.after(() => app.close());
  const browserToken = tokenFrom(await fetch(dashboardUrlFor(fixed)).then(response => response.text()));
  const local = (route, body) => request(fixed, browserToken, route, body);
  const host = (route, body) => request(app.port, 'fixture-ui-token', route, body, { 'X-Agy-Conversation-Id': 'other-host-chat' });
  function request(port, token, route, body, extra) {
    return fetch(baseUrl(port) + route, { method: body ? 'POST' : 'GET',
      headers: { 'X-Sidecar-Token': token, 'Content-Type': 'application/json', ...extra }, body: body ? JSON.stringify(body) : undefined });
  }
  const state = async call => (await call('/api/state')).json();
  await local('/api/refresh', {});
  const source = { target: worker.target, sessionId: worker.sessionId };
  assert.equal((await local('/api/prefs', { selectedController: 'cage:cage-managed' })).status, 400);
  assert.equal((await host('/api/prefs', { ...source, pairCurrent: true })).status, 400);
  assert.equal((await host('/api/prefs', { ...source, starred: true })).status, 200);
  const stale = await local('/api/create', { target: worker.target, workspacePath: worker.workspacePath,
    prompt: 'fixture', controllerId: 'cage:cage-managed' }).then(response => response.json());
  assert.equal(stale.state.prefs.sessions['win-codex:created-worker'].mainSession, null);
  const created = await host('/api/create', { target: worker.target, workspacePath: worker.workspacePath,
    prompt: 'fixture host' }).then(response => response.json());
  assert.equal(created.created.bound, true);
  const main = (await state(local)).prefs.sessions['win-codex:created-worker'].mainSession;
  assert.equal(main.sessionId, 'other-host-chat');
  assert.deepEqual((await state(host)).prefs.sessions['win-codex:created-worker'].mainSession, main);
  assert.equal((await state(local)).prefs.sessions['win-codex:worker'].starred, true);
});

test('独立看板只有一个状态所有者，健康与关闭可由 CLI 查询并回收自己的记录', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-dashboard-'));
  const env = { AGENT_NATIVE_BRIDGE_HOME: directory };
  const output = [];
  const open = [];
  const cli = args => runDashboard(args, env, { output: text => output.push(JSON.parse(text)), open: url => open.push(url) });
  const startOwner = () => startOwnedSidecar(directory, async () => {
    const app = await start(directory, 'standalone');
    t.after(() => app.close());
    return app;
  });
  const apps = await Promise.all([startOwner(), startOwner()]);
  const owner = apps.find(result => !result.reused);
  assert.equal(apps.filter(result => result.reused).length, 1);
  assert.equal(apps[0].port, apps[1].port);
  assert.equal(owner.server.address().address, '127.0.0.1');
  const base = 'http://127.0.0.1:' + owner.port;
  const health = await fetch(base + '/api/health').then(response => response.json());
  assert.deepEqual(health, { ok: true, version: '0.1.1', mode: 'standalone', port: owner.port, pid: process.pid,
    dashboardPort: owner.port, dashboardUrl: dashboardUrlFor(owner.port) });
  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await fetch(base + '/api/health', { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await fetch(base + '/api/shutdown', { method: 'POST' })).status, 401);
  const page = await fetch(base + '/');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const token = (await page.text()).match(/const dashboardToken = "([a-f0-9]{64})"/)?.[1];
  assert.ok(token);
  const state = await fetch(base + '/api/state', { headers: { 'X-Sidecar-Token': token } });
  assert.equal(state.status, 200);
  assert.equal((await state.json()).mode, 'standalone');
  await cli(['--status']);
  assert.equal(output.at(-1).pid, process.pid);
  await cli(['--open', '--port', String(owner.port === 17788 ? 17789 : 17788)]);
  assert.equal(output.at(-1).reused, true);
  assert.deepEqual(open, [base + '/?dashboard=1']);
  await cli(['--stop']);
  assert.equal(output.at(-1).stopped, true);
  assert.equal(await readLocalJson(runtimeName, { directory }), null);
  assert.equal(await findSidecar(directory), null);
});

test('Antigravity 优先时固定浏览器入口跨宿主换端口重启，关闭命令保护侧栏', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-hosted-'));
  const fixed = await unusedPort();
  const app = await hosted(directory, fixed);
  t.after(() => app.close());
  assert.notEqual(app.port, fixed);
  const env = { AGENT_NATIVE_BRIDGE_HOME: directory, AGENT_NATIVE_BRIDGE_PORT: '' };
  const output = [];
  const options = { output: line => output.push(JSON.parse(line)) };
  await runDashboard([], env, options);
  assert.equal(output.at(-1).reused, true);
  assert.equal(output.at(-1).port, app.port);
  assert.equal(output.at(-1).url, dashboardUrlFor(fixed));
  assert.equal(output.at(-1).dashboardPort, fixed);
  const runtime = await readLocalJson(runtimeName, { directory });
  assert.equal(runtime.dashboardUrl, dashboardUrlFor(fixed));
  const health = await fetch(baseUrl(app.port) + '/api/health').then(response => response.json());
  assert.equal(health.dashboardPort, fixed);
  assert.equal(health.dashboardUrl, dashboardUrlFor(fixed));
  assert.equal((await fetch(baseUrl(app.port) + '/api/state')).status, 401);
  assert.equal((await fetch(baseUrl(app.port) + '/api/state', { headers: { 'X-Sidecar-Token': 'fixture-ui-token' } })).status, 200);
  await runDashboard(['--stop'], env, options);
  assert.equal(output.at(-1).stopped, false);
  assert.equal((await findSidecar(directory)).mode, 'antigravity');
  const page = await fetch(dashboardUrlFor(fixed));
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.ok(tokenFrom(await page.text()));
  assert.equal((await fetch(baseUrl(fixed) + '/api/state', { headers: { 'X-Sidecar-Token': 'fixture-ui-token' } })).status, 401);
  await app.close();
  // Reserve the old ephemeral port to force a different one on the next launch.
  const oldPort = http.createServer();
  await listenLoopback(oldPort, app.port);
  t.after(() => oldPort.close());
  const restarted = await hosted(directory, fixed);
  t.after(() => restarted.close());
  assert.notEqual(restarted.port, app.port);
  assert.equal((await findSidecar(directory)).url, dashboardUrlFor(fixed));
  assert.equal((await fetch(dashboardUrlFor(fixed))).status, 200);
});

test('固定端口被其他程序占用时，Antigravity 侧栏记录警告并继续使用自己的端口', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-port-busy-'));
  const occupied = http.createServer((_, response) => response.end('unrelated'));
  const fixed = await listenLoopback(occupied, 0);
  t.after(() => occupied.close());
  const warnings = [];
  const app = await startOwnedSidecar(directory, () => start(directory, 'antigravity', {
    dashboardPort: fixed, warn: message => warnings.push(message)
  }));
  t.after(() => app.close());
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EADDRINUSE/);
  assert.equal((await findSidecar(directory)).dashboardPort, null);
  assert.equal((await findSidecar(directory)).url, dashboardUrlFor(app.port));
  assert.equal(await fetch(baseUrl(fixed)).then(response => response.text()), 'unrelated');
});

test('吉米尼桌面派单经过独立服务和原生宿主，断开时只读，忙时排队，回执丢失不重投', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-native-dispatch-'));
  const target = 'win-antigravity';
  const row = { target, desktop: true, sessionId: 'native-fixture', projectId: 'fixture-project',
    workspacePath: 'E:\\fixture', state: 'idle' };
  let loaded = 0;
  const adapter = new AntigravityAcp({ catalog: () => ({ catalog: { sessions: [row] } }),
    open: async () => { loaded++; throw new Error('unexpected ACP'); } });
  const app = await startOwnedSidecar(directory, () => start(directory, 'standalone', {
    adapters: { ...mockAdapters(), [target]: adapter }, readAgyQuota: async () => null, readAntigravity: () => null, warn: () => {}
  }));
  t.after(() => app.close());
  const runtime = await readLocalJson(runtimeName, { directory });
  const post = async (route, data) => {
    const response = await fetch(baseUrl(runtime.port) + route, { method: 'POST', body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': runtime.nudgeToken } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const invoke = createToolInvoker({ [target]: adapter }, { autoWake: false, loadState: async () => null,
    acpDispatch: data => post('/api/acp', data), queueDispatch: data => post('/api/dispatch-queue', data) });
  const list = async () => (await invoke('bridge_list', { target, fresh: true })).targets[target].sessions[0];
  const send = async (operationId, prompt = '模拟消息', override = {}, waitForReceipt = true) => {
    const args = { target, operationId, prompt, sessionId: row.sessionId, expectedWorkspace: row.workspacePath, ...override };
    let result = await invoke('bridge_send', args);
    for (let i = 0; waitForReceipt && result.result === 'queued' && i < 30; i++) {
      await delay(20);
      result = await invoke('bridge_send', args);
    }
    return result;
  };
  assert.equal((await list()).canSend, false);
  assert.equal((await send('offline')).reason, 'antigravity_desktop_unavailable');
  let runState = 'RUN_STATE_IDLE';
  const sent = [];
  const proxy = await runSidecar({ AGENT_NATIVE_BRIDGE_HOME: directory, ANTIGRAVITY_SIDECAR_UI_TOKEN: 'test-token' }, {
    lookupConversation: async id => id === row.sessionId ? { runState } : null,
    sendMessage: async (...args) => { sent.push(args); throw new Error('lost receipt'); }
  });
  t.after(() => proxy.close());
  await fetch(baseUrl(proxy.port) + '/api/state', { headers: { 'X-Sidecar-Token': 'test-token' } });
  assert.equal((await list()).canSend, true);
  assert.equal((await send('wrong', '模拟', { expectedWorkspace: 'E:\\other' })).reason, 'session_identity_mismatch');
  const oversized = await send('too-long', '字'.repeat(12000));
  assert.equal(oversized.reason, 'antigravity_desktop_message_too_long', JSON.stringify(oversized));
  assert.equal((await send('override', '模拟', { thinking: 'high' })).reason, 'model_unsupported');
  runState = 'RUN_STATE_UNKNOWN';
  assert.equal((await send('unknown-state')).result, 'not_sent');
  assert.equal(sent.length, 0);
  runState = 'RUN_STATE_IDLE';
  const long = '模拟'.repeat(2100);
  assert.equal((await send('lost', long)).result, 'unknown');
  assert.equal((await send('lost', long)).result, 'unknown');
  assert.deepEqual(sent, [[row.sessionId, '[AGY_BRIDGE_OP:lost]\n' + long, { projectId: row.projectId }]]);
  runState = 'RUN_STATE_RUNNING';
  assert.equal((await send('busy', '稍后再发', {}, false)).result, 'queued');
  assert.equal(loaded, 0);
});

test('Antigravity 侧栏和宿主回调共用独立看板，重启后自动重连且不接管端口', { timeout: 12_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-proxy-'));
  const fixed = await unusedPort();
  const adapters = mockAdapters();
  let turn = 'dashboard_turn';
  let busy = true;
  adapters['win-antigravity'] = { heartbeat: async () => ({ sessions: [], catalog: [] }) };
  adapters['win-codex'] = {
    async heartbeat() {
      const row = { target: 'win-codex', sessionId: 'demo', workspacePath: 'C:\\fixture', state: busy ? 'active' : 'idle',
        latestTurn: { id: turn, status: busy ? 'inProgress' : 'completed' } };
      return { sessions: [row], catalog: [row] };
    },
    async read() { return { messages: [{ role: 'assistant', text: 'fixture result', turnId: turn }] }; }
  };
  const standalone = await startOwnedSidecar(directory, () => start(directory, 'standalone', { port: fixed, adapters }));
  t.after(() => standalone.close());
  const wakes = [];
  const lookups = [];
  const proxy = await runSidecar({ AGENT_NATIVE_BRIDGE_HOME: directory, ANTIGRAVITY_SIDECAR_UI_TOKEN: 'host-only-token' }, {
    lookupConversation: async id => { lookups.push(id); return null; },
    sendMessage: async (...args) => { wakes.push(args); }
  });
  t.after(() => proxy.close());
  assert.equal(proxy.mode, 'proxy');
  const endpoint = baseUrl(proxy.port);
  const browser = baseUrl(fixed);
  const headers = { 'X-Sidecar-Token': 'host-only-token', 'Content-Type': 'application/json' };
  const hostState = () => fetch(endpoint + '/api/state?dashboard=1', { headers });
  const post = (route, data) => fetch(endpoint + route, { method: 'POST', headers, body: JSON.stringify(data) });
  for (const route of ['/', '/ui.html', '/discussion.html', '/discussion.html?dashboard=1']) {
    const html = await fetch(endpoint + route).then(r => r.text());
    assert.match(html, route.startsWith('/discussion') ? /room-approvals/ : /reader-latest/);
    assert.doesNotMatch(html, /host-only-token/);
    assert.equal(tokenFrom(html), undefined);
  }
  assert.equal((await fetch(endpoint + '/api/state')).status, 401);
  assert.equal((await fetch(endpoint + '/api/state?token=host-only-token')).status, 401);
  assert.equal((await fetch(endpoint + '/api/dashboard-session', { headers })).status, 404);
  assert.equal((await post('/api/shutdown', {})).status, 404);
  assert.equal((await post('/api/discussion-mcp', {})).status, 404);
  assert.equal((await (await hostState()).json()).mode, 'antigravity');
  assert.equal((await post('/api/discussions', { action: 'list' })).status, 200);
  assert.equal((await post('/api/answer', { target: 'win-antigravity', roomId: 'room', sessionId: 'stale',
    questionId: 'stale', optionId: 'allow' })).status, 409);
  assert.equal((await fetch(endpoint + '/api/host-callback', { method: 'POST' })).status, 401);
  const dashboard = await fetch(dashboardUrlFor(fixed));
  const browserToken = tokenFrom(await dashboard.text());
  assert.ok(browserToken);
  const shared = await fetch(browser + '/api/state', { headers: { 'X-Sidecar-Token': browserToken } }).then(response => response.json());
  assert.equal(shared.mode, 'standalone');
  assert.equal(shared.antigravityConnected, true);
  async function refresh() {
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await fetch(browser + '/api/refresh', {
        method: 'POST', headers: { 'X-Sidecar-Token': browserToken, 'Content-Type': 'application/json' }, body: '{}'
      });
      assert.equal(response.status, 200);
      const current = (await response.json()).targets['win-codex'].sessions[0];
      if (current?.state === (busy ? 'active' : 'idle') && current.latestTurn?.id === turn) return;
      await delay(10);
    }
    assert.fail('刷新未观察到预期轮次');
  }
  const runtime = await readLocalJson(runtimeName, { directory });
  await refresh();
  const tracking = await fetch(browser + '/api/nudge', { method: 'POST',
    headers: { 'X-Bridge-Token': runtime.nudgeToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'win-codex', sessionId: 'demo', action: 'send', trackingOnly: true, turnId: turn })
  });
  assert.equal(tracking.status, 202);
  busy = false;
  await refresh();
  await delay(25);
  assert.deepEqual(wakes, []);
  busy = true;
  turn = 'hosted_turn';
  const dispatched = await fetch(browser + '/api/nudge', { method: 'POST',
    headers: { 'X-Bridge-Token': runtime.nudgeToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'win-codex', sessionId: 'demo', action: 'send', turnId: turn,
      operationId: 'hosted-dispatch', workspacePath: 'C:\\fixture', conversationId: 'proxy_conversation', projectId: 'proxy_project' })
  });
  assert.equal(dispatched.status, 202);
  await refresh();
  busy = false;
  await refresh();
  for (let attempt = 0; attempt < 20 && !wakes.length; attempt++) await delay(25);
  const after = await fetch(browser + '/api/state', { headers: { 'X-Sidecar-Token': browserToken } }).then(response => response.json());
  assert.equal(wakes.length, 1, JSON.stringify({
    lookups, preference: after.prefs.sessions['win-codex:demo'], session: after.targets['win-codex'].sessions[0]
  }));
  assert.equal(wakes[0][0], 'proxy_conversation');
  assert.match(wakes[0][1], /fixture result/);
  assert.deepEqual(wakes[0][2], { projectId: 'proxy_project' });

  await standalone.close();
  await delay(1300);
  assert.equal((await hostState()).status, 503);
  assert.equal(await findSidecar(directory), null);
  const next = await startOwnedSidecar(directory, () => start(directory, 'standalone', { port: fixed }));
  t.after(() => next.close());
  const token = tokenFrom(await fetch(dashboardUrlFor(fixed)).then(r => r.text()));
  const connected = () => fetch(browser + '/api/state', { headers: { 'X-Sidecar-Token': token } })
    .then(r => r.json()).then(state => state.antigravityConnected);
  for (let attempt = 0; attempt < 30 && !await connected(); attempt++) await delay(100);
  assert.equal(await connected(), true);
  assert.equal((await hostState()).status, 200);
  await proxy.close();
  assert.equal(await connected(), false);
  assert.equal((await findSidecar(directory)).mode, 'standalone');
});

test('先启动 Antigravity 连接不会启动看板或占用独立端口', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-callback-only-'));
  const fixed = await unusedPort();
  const relay = await runSidecar({ AGENT_NATIVE_BRIDGE_HOME: directory, AGENT_NATIVE_BRIDGE_PORT: String(fixed) });
  t.after(() => relay.close());
  assert.equal((await fetch(baseUrl(relay.port) + '/')).status, 404);
  assert.equal(await findSidecar(directory), null);
  const other = http.createServer();
  await listenLoopback(other, fixed);
  t.after(() => other.close());
});
