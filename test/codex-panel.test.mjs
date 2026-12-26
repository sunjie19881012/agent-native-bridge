import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPanelServer } from '../plugins/codex/server.mjs';
import { buildMarketplace } from '../scripts/build-codex-panel.mjs';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import { startRemotePanel } from '../src/sidecar/remote-panel.mjs';

async function fixture(request, html, target) {
  const handle = createPanelServer({ request, html, target });
  let id = 0;
  const rpc = async (method, params) => (await handle({ jsonrpc: '2.0', id: ++id, method, params })).result;
  await rpc('initialize', { protocolVersion: '2025-11-25' });
  const open = async threadId => (await rpc('tools/call', {
    name: 'command_center', arguments: {}, _meta: { threadId }
  }))._meta.panel;
  const send = (panel, threadId, route, body) => rpc('tools/call', {
    name: 'panel_request', arguments: { panel, path: route, body }, _meta: { threadId }
  });
  return { rpc, open, send, handle };
}

test('面板更新只允许同一线程恢复一次，101 根据实际安装的页面判断版本', async () => {
  const f = await fixture(async url => Response.json(String(url).includes('dashboard-session')
    ? { token: 'a'.repeat(64), desktopBinding: true, remoteBinding: true }
    : { versions: { ui: 'bbbbbbbbbbbb', server: 'test' } }), "const panelBuild = 'aaaaaaaaaaaa';", '101-codex');
  const owner = randomUUID(), panel = await f.open(owner), other = randomUUID();
  const draft = { page: 'discussion', message: 'draft' };
  assert.equal((await f.send(panel, owner, '/api/state'))._meta.data.versions.installed, 'aaaaaaaaaaaa');
  assert.equal((await f.send(panel, owner, '/panel/resume', draft))._meta.data.saved, true);
  assert.equal((await f.send(panel, other, '/panel/resume')).isError, true);
  assert.equal((await f.send(await f.open(other), other, '/panel/resume'))._meta.data, null);
  assert.deepEqual((await f.send(await f.open(owner), owner, '/panel/resume'))._meta.data, draft);
  assert.equal((await f.send(panel, owner, '/panel/resume'))._meta.data, null);
});

test('Codex 更新只能由绑定线程读取本插件的固定页面，不接受其他来源或路径', async () => {
  const f = await fixture(assert.fail, 'installed');
  const thread = randomUUID(), panel = await f.open(thread);
  assert.equal((await f.send(panel, thread, '/panel/update'))._meta.data.html, 'installed');
  assert.equal((await f.send(panel, randomUUID(), '/panel/update')).isError, true);
  assert.equal((await f.send(panel, undefined, '/panel/update')).isError, true);
  assert.equal((await f.send(panel, thread, '/panel/update?file=x')).isError, true);
  assert.equal((await f.send(panel, thread, '/panel/update', {})).isError, true);
});

test('Codex 更新保留面板，失败可重试，看板及讨论室均不刷新宿主文档', async () => {
  const source = await readFile(new URL('../src/sidecar/interface.js', import.meta.url), 'utf8');
  for (const page of ['dashboard', 'discussion']) {
    const elements = {};
    const document = { getElementById: id => elements[id] ??= { dataset: {}, setAttribute() {} } };
    const draft = { message: '待发送的草稿' };
    let reloads = 0, attempts = 0, saved;
    const window = {
      location: { reload() { reloads++; } },
      codexCommandCenter: {
        async request(path, body) { if (path === '/panel/resume') saved = body; return { saved: true }; },
        async update(version, data) {
          if (version === 'bbbbbbbbbbbb' && data === saved && ++attempts === 1) throw new Error('加载失败');
        }
      }
    };
    const controls = runInNewContext(source + '\nversionControl', { window, document, panelBuild: 'aaaaaaaaaaaa' });
    controls(page, () => draft).update({ installed: 'bbbbbbbbbbbb' });
    const button = elements['cc-reload'];
    await button.onclick();
    assert.match(elements['cc-update-note'].textContent, /已保留当前页面/);
    assert.equal(button.disabled, false);
    assert.equal(elements.screen.inert, false);
    await button.onclick();
    assert.equal(saved.message, draft.message);
    assert.equal(saved.page, page);
    assert.equal(attempts, 2);
    assert.equal(reloads, 0);
  }
});

test('本机和 101 的插件包都带有 Codex 专用技能和本轮操作，通用请求仅供面板', async () => {
  for (const home of [undefined, '/home/test']) {
    const root = await mkdtemp(path.join(tmpdir(), 'codex-bridge-'));
    await buildMarketplace(root, home);
    const dir = path.join(root, 'plugins', 'agent-command-center');
    const skill = await readFile(path.join(dir, 'skills/native-bridge/SKILL.md'), 'utf8');
    const { createPanelServer } = await import(pathToFileURL(path.join(dir, 'server.mjs')));
    const handle = createPanelServer({ target: home ? '101-codex' : 'win-codex', request: assert.fail });
    await handle({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const { result: { tools } } = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(tools.filter(tool => tool._meta?.ui?.visibility?.includes('app')).map(t => t.name), ['panel_request']);
    for (const name of ['bridge_list', 'bridge_status', 'bridge_read', 'bridge_send', 'bridge_quota', 'bridge_queue', 'bridge_cancel', 'bridge_interrupt']) {
      assert.ok(skill.includes(name));
      assert.equal(tools.find(t => t.name === name).annotations.readOnlyHint, !['bridge_send', 'bridge_cancel', 'bridge_interrupt'].includes(name));
    }
  }
});

test('主动读取只带入宿主提供的当前 Codex 对话身份', async () => {
  for (const target of ['win-codex', '101-codex']) {
    const calls = [];
    const { handle } = await fixture(async (url, options) => {
      if (url.includes('dashboard-session')) return Response.json({ token: 'a'.repeat(64), desktopBinding: true, remoteBinding: true });
      calls.push(JSON.parse(options.body));
      return Response.json({ messages: [] });
    }, 'test', target);
    const threadId = randomUUID();
    const args = { target: '101-codex', sessionId: randomUUID() };
    const read = (id, extra) => handle({ jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'bridge_read', arguments: { ...args, ...extra }, _meta: { threadId: id } } });
    await read(threadId);
    await read(null);
    assert.equal((await read(threadId, { desktopSource: {} })).error.code, -32602);
    assert.deepEqual(calls.map(body => body.desktopSource), [{ target, sessionId: threadId }, undefined]);
  }
});

test('Codex 插队和中断只走本轮接口，固定宿主身份，不携带普通派单选项', async () => {
  const writes = [];
  const { handle } = await fixture(async (url, options) => {
    if (url.includes('dashboard-session')) return Response.json({ token: 'a'.repeat(64), desktopBinding: true, remoteBinding: true });
    writes.push([new URL(url).pathname, JSON.parse(options.body)]);
    return Response.json({ result: 'accepted', turnId: 'turn-a' });
  }, 'test', '101-codex');
  const threadId = randomUUID();
  const desktopSource = { target: '101-codex', sessionId: threadId };
  const args = { target: 'win-dsh', sessionId: randomUUID(), expectedWorkspace: 'E:/test', expectedTurnId: 'turn-a' };
  const call = (name, input) => handle({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name, arguments: { ...args, ...input }, _meta: { threadId } } });
  assert.equal((await call('bridge_send', { prompt: 'test', operationId: 'q' })).error.code, -32602);
  assert.equal((await call('bridge_interrupt', { operationId: 'i', prompt: 'test' })).error.code, -32602);
  await call('bridge_send', { mode: 'steer', prompt: '补充', operationId: 's' });
  await call('bridge_interrupt', { operationId: 'i' });
  assert.deepEqual(writes, [
    ['/api/turn-control', { ...args, action: 'steer', desktopSource, prompt: '补充', operationId: 's' }],
    ['/api/turn-control', { ...args, action: 'interrupt', desktopSource, operationId: 'i' }]
  ]);
});

test('101 Codex 撤单丢失回执只报未知，不重试也不打开面板', async () => {
  const writes = [];
  const { handle } = await fixture(async (url, options) => {
    if (url.includes('dashboard-session')) return Response.json({ token: 'a'.repeat(64), desktopBinding: true, remoteBinding: true });
    writes.push([new URL(url).pathname, JSON.parse(options.body)]);
    throw new Error('response lost');
  }, 'test', '101-codex');
  const threadId = randomUUID();
  const args = { target: 'win-dsh', sessionId: randomUUID(), operationId: randomUUID() };
  const { result } = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'bridge_cancel', arguments: args, _meta: { threadId } } });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).result, 'unknown');
  assert.deepEqual(writes, [['/api/desktop-queue', { ...args, action: 'cancel', desktopSource: { target: '101-codex', sessionId: threadId } }]]);
});

test('直接派单拒绝冒用来源、无绑定、自发和越权参数，掉线后不换号再发', async () => {
  const writes = [];
  const { handle } = await fixture(async (url, options) => {
    if (url.includes('dashboard-session')) return Response.json({ token: 'a'.repeat(64), desktopBinding: true, remoteBinding: true });
    writes.push(JSON.parse(options.body));
    throw new Error('response lost');
  }, 'test', '101-codex');
  const threadId = randomUUID();
  const args = { target: 'win-codex', sessionId: randomUUID(), expectedWorkspace: 'E:/test', prompt: '测试', operationId: randomUUID() };
  const call = (changes, id = threadId) => handle({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'bridge_send', arguments: { ...args, ...changes }, _meta: { threadId: id } } });
  for (const change of [{ desktopSource: {} }, { approvalMode: 'auto' }, { mode: 'steer' }, { path: '/api/create' },
    { expectedWorkspace: ' ' }, { operationId: '' }, { operationId: 'a/b' }]) {
    assert.equal((await call(change)).error.code, -32602);
  }
  assert.equal((await call({}, null)).error.code, -32602);
  const receipt = async changes => JSON.parse((await call(changes)).result.content[0].text);
  assert.equal((await receipt({ target: '101-codex', sessionId: threadId })).reason, 'same_session');
  assert.equal(writes.length, 0);
  assert.equal((await receipt({})).result, 'unknown');
  assert.deepEqual(await receipt({ operationId: randomUUID() }), {
    result: 'not_sent', reason: 'duplicate_send', operationId: args.operationId });
  assert.deepEqual(writes, [{ ...args, desktopSource: { target: '101-codex', sessionId: threadId } }]);
});

test('Codex 本地市场包含线程入口、内置看板和讨论室，面板请求工具不向模型开放', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-market-'));
  await buildMarketplace(root);
  const read = file => readFile(path.join(root, file), 'utf8');
  const { plugins: [entry] } = JSON.parse(await read('.agents/plugins/marketplace.json'));
  const base = entry.source.path;
  assert.equal(JSON.parse(await read(base + '/plugin.json')).name, entry.name);
  const server = JSON.parse(await read(base + '/mcp.json')).mcpServers['command-center'];
  assert.equal(server.type, 'stdio');
  assert.match(await read(path.join(base, server.args[0])), /createPanelServer/);
  const html = await read(base + '/panel.html');
  const { rpc } = await fixture(assert.fail, html);
  const [open, request] = (await rpc('tools/list')).tools;
  assert.deepEqual(open._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);
  assert.deepEqual(request._meta.ui.visibility, ['app']);
  const [resource] = (await rpc('resources/read', { uri: open._meta.ui.resourceUri })).contents;
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
  assert.match(resource.text, /function dashboardView/);
  assert.match(resource.text, /function discussionView/);
  const script = resource.text.match(/<script id="cc-views">([\s\S]*?)<\/script>/)[1];
  const currentScript = {};
  runInNewContext(script, { document: { currentScript } });
  assert.match(currentScript.views.build, /^[0-9a-f]{12}$/);
  assert.equal(typeof currentScript.views.dashboard, 'function');
  assert.equal(typeof currentScript.views.discussion, 'function');
  assert.equal(resource.text.match(/function renderMarkdown\(text\)/g)?.length, 2);
  assert.doesNotMatch(resource.text, /INCLUDE (shared Markdown|interface|sessions)/);
  assert.equal(resource.text.match(/data:image\/webp;base64,/g)?.length, 16);
  assert.match(resource.text, /function renderSessions/);
  assert.match(resource.text, /function setupGallery/);
  assert.doesNotMatch(resource.text, /<iframe|http:\/\/127\.0\.0\.1:17788/);
  assert.deepEqual(resource._meta.ui.csp.connectDomains, []);
});

test('Codex 面板更新和重新发现工具时保留原入口，当前线程和重连的旧标签仍能读取新版', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-panel-update-'));
  await buildMarketplace(root);
  const dir = path.join(root, 'plugins', 'agent-command-center');
  const { createPanelServer } = await import(pathToFileURL(path.join(dir, 'server.mjs')));
  const connect = async () => {
    const handle = createPanelServer();
    const rpc = (method, params = {}) => handle({ jsonrpc: '2.0', id: 1, method, params });
    await rpc('initialize');
    return rpc;
  };
  const rpc = await connect();
  const tools = (await rpc('tools/list')).result.tools;
  const first = tools[0]._meta.ui.resourceUri;
  assert.equal(first, 'ui://command-center/panel-95c1048e8337881a.html');
  const _meta = { threadId: randomUUID() };
  const { panel } = (await rpc('tools/call', { name: 'command_center', arguments: {}, _meta })).result._meta;
  const updated = '<html>更新后的会话面板</html>';
  await writeFile(path.join(dir, 'panel.html'), updated);
  const result = await rpc('tools/call', { name: 'panel_request', arguments: { panel, path: '/panel/update' }, _meta });
  assert.equal(result.result._meta.data.html, updated);
  for (const client of [rpc, await connect()]) {
    assert.deepEqual((await client('tools/list')).result.tools, tools);
    assert.equal((await client('resources/list')).result.resources[0].uri, first);
    for (const uri of ['ui://command-center/panel.html', 'ui://command-center/panel-2421180ccaa56e95.html', first]) {
      const [page] = (await client('resources/read', { uri })).result.contents;
      assert.equal(page.uri, uri);
      assert.equal(page.text, updated);
    }
    for (const uri of [first + '?x', 'ui://command-center/../server.mjs', 'ui://other/panel.html', [first]]) {
      assert.equal((await client('resources/read', { uri })).error.code, -32002);
    }
  }
});

function dashboard(calls, version = true) {
  return async (url, options) => {
    const route = new URL(url).pathname;
    calls.push({ route, options });
    if (route === '/api/dashboard-session') return Response.json({ token: 'd'.repeat(64), desktopBinding: version });
    return Response.json({ ok: true });
  };
}

test('面板仅使用宿主线程，拒绝跨线程、伪造来源、无身份写入和非看板接口', async () => {
  const calls = [];
  const { open, send, handle } = await fixture(dashboard(calls));
  const a = randomUUID(), b = randomUUID();
  const first = await open(a), second = await open(b), missing = await open(undefined);
  const prompt = { prompt: '测试' };
  assert.equal((await send(first, b, '/api/state')).isError, true);
  assert.equal((await send(first, a, '/api/create', { ...prompt,
    desktopSource: { target: 'win-codex', sessionId: b } })).isError, true);
  assert.equal((await send(missing, undefined, '/api/create', prompt)).isError, true);
  assert.equal((await send(first, undefined, '/api/refresh', {})).isError, true);
  for (const url of ['/api/shutdown', '/api/dashboard-session', '/api/../api/nudge', '//example.org/']) {
    assert.equal((await send(first, a, url, {})).isError, true);
  }
  await handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'panel_request', _meta: { threadId: a },
    arguments: { panel: first, path: '/api/create', body: prompt } } });
  assert.equal(calls.length, 0);
  for (const [panel, id, route] of [[first, a, '/api/create'], [second, b, '/api/dispatch-queue']]) {
    const response = await send(panel, id, route, { ...prompt });
    assert.equal(response._meta.status, 200);
    assert.ok(!JSON.stringify(response).includes('d'.repeat(64)));
    const input = JSON.parse(calls.at(-1).options.body);
    assert.deepEqual(input.desktopSource, { target: 'win-codex', sessionId: id });
  }
});

test('101 插件使用 Codex 允许的命令和包内启动脚本', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-101-'));
  await buildMarketplace(root, '/home/test');
  const read = file => readFile(path.join(root, 'plugins/agent-command-center', file), 'utf8');
  const server = JSON.parse(await read('mcp.json')).mcpServers['command-center'];
  assert.equal(server.command, 'sh');
  assert.match(await read(server.args[0]), /deepseek-harness\/bin\/node/);
  assert.equal(server.env.AGENT_COMMAND_CENTER_SOCKET_DIR, '/home/test/.local/share/agent-command-center');
});

test('101 面板只接受 101 的线程来源，要求新版看板并保留发起端', async () => {
  const calls = [], id = randomUUID();
  const { send, open } = await fixture(async (url, options) => {
    if (url.includes('dashboard-session')) return Response.json({
      token: 'd'.repeat(64), desktopBinding: true, remoteBinding: true });
    calls.push(JSON.parse(options.body));
    return Response.json({ ok: true });
  }, undefined, '101-codex');
  const panel = await open(id);
  assert.equal((await send(panel, id, '/api/create', { prompt: 'test',
    desktopSource: { target: 'win-codex', sessionId: id } })).isError, true);
  await send(panel, id, '/api/create', { prompt: 'test' });
  assert.deepEqual(calls, [{ prompt: 'test', desktopSource: { target: '101-codex', sessionId: id } }]);
  const legacy = await fixture(dashboard([]), undefined, '101-codex');
  assert.equal((await legacy.send(await legacy.open(id), id, '/api/state')).isError, true);
});

test('反向连接仅在明确配置后启动，绑定私有套接字，随看板退出', () => {
  const server = new EventEmitter(), child = new EventEmitter();
  let ended = false;
  child.stdin = { end() { ended = true; } };
  startRemotePanel(server, 17788, {}, assert.fail);
  const remote = { panelHome: '/home/test', sshTarget: 'fixture' };
  startRemotePanel(server, 17788, remote, (bin, argv) => {
    assert.equal(bin, 'ssh');
    assert.match(argv[argv.indexOf('-R') + 1], /^\/home\/test\/\.local\/share\/agent-command-center\/panel-[a-f0-9]{16}\.sock:127\.0\.0\.1:17788$/);
    assert.equal(argv.at(-2), 'fixture');
    assert.match(argv.at(-1), /:700/);
    return child;
  });
  server.emit('close');
  assert.ok(ended);
  child.emit('close');
});

test('旧版看板不允许静默丢失回推，网络失败不会重发派单', async () => {
  const calls = [];
  const id = randomUUID();
  const legacy = await fixture(dashboard(calls, false));
  const unsupported = await legacy.send(await legacy.open(id), id, '/api/create', { prompt: 'test' });
  assert.match(unsupported.content[0].text, /请先更新/);
  assert.deepEqual(calls.map(c => c.route), ['/api/dashboard-session']);
  let writes = 0;
  const current = await fixture((url, options) => {
    if (options.method === 'POST') { writes++; throw new TypeError('offline'); }
    return dashboard(calls)(url, options);
  });
  const result = await current.send(await current.open(id), id, '/api/create', { prompt: 'test' });
  assert.equal(result.isError, true);
  assert.equal(writes, 1);
});
