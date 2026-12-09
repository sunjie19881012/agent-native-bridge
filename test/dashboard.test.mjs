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

const mockAdapters = () => {
  const heartbeat = async () => ({ sessions: [], catalog: [] });
  return { '101-codex': { heartbeat }, 'win-codex': { heartbeat } };
};
const start = (directory, mode, options = {}) =>
  startSidecar({ directory, mode, dashboardPort: null, config: {}, adapters: mockAdapters(), ...options });
const baseUrl = port => 'http://127.0.0.1:' + port;
const tokenFrom = html => html.match(/const dashboardToken = "([a-f0-9]{64})"/)?.[1];
const hosted = (directory, port, options = {}) => runSidecar({
  AGENT_NATIVE_BRIDGE_HOME: directory, AGENT_NATIVE_BRIDGE_PORT: String(port),
  ANTIGRAVITY_SIDECAR_UI_TOKEN: 'fixture-ui-token'
}, { config: {}, adapters: mockAdapters(), ...options });

async function unusedPort() {
  const socket = http.createServer();
  const port = await listenLoopback(socket, 0);
  await new Promise(resolve => socket.close(resolve));
  return port;
}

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
  assert.deepEqual(health, { ok: true, mode: 'standalone', port: owner.port, pid: process.pid,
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

test('独立看板优先时 Antigravity 代理保留宿主头，共享状态并在独立实例退出后接管', { timeout: 12_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'bridge-proxy-'));
  const fixed = await unusedPort();
  const adapters = mockAdapters();
  let turn = 'dashboard_turn';
  let busy = true;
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
  let proxy = await hosted(directory, fixed, {
    lookupConversation: async id => { lookups.push(id); return null; },
    sendMessage: async (...args) => { wakes.push(args); }
  });
  t.after(() => proxy.close());
  assert.equal(proxy.mode, 'proxy');
  const endpoint = baseUrl(proxy.port);
  const browser = baseUrl(fixed);
  const hostHeaders = {
    'X-Sidecar-Token': 'fixture-ui-token', 'X-Agy-Conversation-Id': 'proxy_conversation', 'X-Agy-Project-Id': 'proxy_project'
  };
  const proxyPage = await fetch(endpoint + '/');
  assert.equal(proxyPage.status, 200);
  assert.equal(tokenFrom(await proxyPage.text()), undefined);
  assert.equal((await fetch(endpoint + '/api/state')).status, 401);
  assert.equal((await fetch(endpoint + '/api/shutdown', { method: 'POST', headers: hostHeaders })).status, 404);
  assert.equal((await fetch(endpoint + '/api/host-callback', { method: 'POST', headers: hostHeaders })).status, 401);
  assert.equal((await fetch(endpoint + '/api/state', { headers: hostHeaders }).then(response => response.json())).mode, 'antigravity');
  const paired = await fetch(endpoint + '/api/prefs', {
    method: 'POST', headers: { ...hostHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'win-codex', sessionId: 'demo', pairCurrent: true, autoRead: true })
  });
  assert.equal(paired.status, 200);
  const pref = (await paired.json()).prefs.sessions['win-codex:demo'];
  assert.equal(pref.pairedConversationId, 'proxy_conversation');
  assert.equal(pref.autoReadProjectId, 'proxy_project');
  const dashboard = await fetch(dashboardUrlFor(fixed));
  const browserToken = tokenFrom(await dashboard.text());
  assert.ok(browserToken);
  const shared = await fetch(browser + '/api/state', { headers: { 'X-Sidecar-Token': browserToken } }).then(response => response.json());
  assert.equal(shared.mode, 'standalone');
  assert.deepEqual(shared.prefs.sessions['win-codex:demo'], pref);
  async function refresh() {
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await fetch(endpoint + '/api/refresh', {
        method: 'POST', headers: { ...hostHeaders, 'Content-Type': 'application/json' }, body: '{}'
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

  await proxy.close();
  assert.equal((await findSidecar(directory)).mode, 'standalone');
  proxy = await hosted(directory, fixed);
  const hostPort = proxy.port;
  assert.equal((await fetch(baseUrl(hostPort) + '/api/state', { headers: hostHeaders })).status, 200);
  const output = [];
  await runDashboard(['--stop'], { AGENT_NATIVE_BRIDGE_HOME: directory }, { output: line => output.push(JSON.parse(line)) });
  assert.equal(output.at(-1).stopped, true);
  let promoted;
  for (let attempt = 0; attempt < 60; attempt++) {
    promoted = await findSidecar(directory);
    if (promoted?.mode === 'antigravity') break;
    await delay(60);
  }
  assert.equal(promoted?.mode, 'antigravity');
  assert.equal(promoted.port, hostPort);
  assert.equal(promoted.url, dashboardUrlFor(fixed));
  assert.equal((await fetch(dashboardUrlFor(fixed))).status, 200);
  assert.equal((await fetch(baseUrl(hostPort) + '/api/state', { headers: hostHeaders })).status, 200);
});
