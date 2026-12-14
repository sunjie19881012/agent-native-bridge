import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { registerNotification } from '../plugins/dsh/index.js';
import { AntigravityAcp } from '../src/adapters/antigravity-acp.mjs';
import { Readable, Writable } from 'node:stream';
import { createPanelServer } from '../plugins/codex/server.mjs';
import { createToolInvoker, serve } from '../src/mcp/server.mjs';
import { postSidecar } from '../src/shared/bridge-cache.mjs';
import { startSidecar } from '../src/sidecar/server.mjs';

const parent = randomUUID(), child = randomUUID();
const proof = parent + '.' + randomUUID() + '.' + 'a'.repeat(64);
const workspace = '/project';
const message = '需求有两种理解，请确认范围。';

// No production ports, user data, real conversations or external services.
async function setup(t, worker = 'win-codex', options = {}) {
  const files = new Map([['prefs.json', { paused: true, sessions: {} }]]);
  const deliveries = [];
  const workerPath = worker.startsWith('101-') ? '/work' : 'E:/work';
  const control = { state: 'idle', workspace };
  const cage = {
    verifyOrigin: async value => value === proof ? { sessionId: parent, expectedWorkspace: workspace } : null,
    status: async sessionId => ({ target: 'cage-claude', sessionId, state: control.state,
      workspacePath: control.workspace, canSend: true }),
    send: async () => assert.fail('must not use the quota-limited dispatch path'),
    sendReturn: async input => { deliveries.push(input); return { result: 'accepted', turnId: randomUUID() }; }
  };
  const adapter = {
    status: async sessionId => sessionId === child
      ? { target: worker, sessionId, workspacePath: workerPath, state: 'active' } : null,
    send: async () => ({ result: 'accepted', turnId: randomUUID() })
  };
  const read = async key => files.get(key);
  const post = (route, body, options) => postSidecar(route, body, { ...options, read, json: true });
  let app, handle, token;
  async function boot() {
    if (app) await app.close();
    app = await startSidecar({ config: {}, mode: 'standalone', ...options, dashboardPort: null, env: {}, read,
      adapters: { [worker]: adapter, 'cage-claude': cage },
      readAntigravity: () => null, readDshUsage: () => ({}), readAgyQuota: async () => null,
      write: async (file, value) => files.set(path.basename(file), structuredClone(value)),
      remove: async () => {}, timers: { setTimeout() {}, clearTimeout() {},
        setInterval(fn) { control.tick = fn; }, clearInterval() {} } });
    const origin = 'http://127.0.0.1:' + app.port;
    token = (await (await fetch(origin + '/api/dashboard-session?dashboard=1&desktop=1')).json()).token;
    if (worker.endsWith('codex')) {
      handle = createPanelServer({ port: app.port, target: worker, html: 'fixture' });
      await handle({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    }
  }
  await boot();
  t.after(() => app.close());
  const ui = async (route, body) => (await fetch('http://127.0.0.1:' + app.port + route, {
    method: body ? 'POST' : 'GET', headers: { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body) })).json();
  const bind = async () => {
    const result = await post('/api/dispatch-queue', { target: worker, sessionId: child, proof,
      operationId: randomUUID(), prompt: '只读核对', expectedWorkspace: workerPath, gitSummary: false });
    assert.equal(result.result, 'accepted');
  };
  const notify = async (operationId, text = message, threadId = child, extra = {}) => {
    const reply = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'bridge_notify_main', _meta: { threadId }, arguments: { operationId, message: text, ...extra }
    } });
    return reply.error ?? JSON.parse(reply.result.content[0].text);
  };
  return { boot, notify, ui, bind, deliveries, control, post, adapter, cage, workerPath, files };
}

for (const worker of ['win-codex', '101-codex']) {
  test(worker + ' 从插件直接联系 Cage，无需先开面板，保留原派单和回推', async t => {
    const f = await setup(t, worker);
    assert.equal((await f.notify('unbound')).reason, 'main_session_unavailable');
    await f.bind();
    const before = await f.ui('/api/state');
    assert.equal((await f.notify('a', message, null)).code, -32602);
    assert.equal((await f.notify('a', message, child, { sessionId: parent })).code, -32602);
    assert.equal((await f.notify('a', message, randomUUID())).result, 'not_sent');
    assert.deepEqual(await f.notify('a'), { result: 'accepted', operationId: 'a' });
    assert.equal((await f.notify('a')).result, 'accepted');
    assert.equal((await f.notify('a', '改过的内容')).reason, 'operation_id_conflict');
    assert.equal(f.deliveries.length, 1);
    assert.equal(f.deliveries[0].sessionId, parent);
    assert.ok(f.deliveries[0].prompt.includes(message));
    assert.ok(f.deliveries[0].prompt.includes(worker + ':' + child));
    assert.equal(f.deliveries[0].mode, 'queue');
    const after = await f.ui('/api/state');
    assert.deepEqual(after.prefs.sessions, before.prefs.sessions);
    assert.deepEqual(after.targets[worker].sessions, before.targets[worker].sessions);
    assert.deepEqual(after.targets['cage-claude'].sessions, before.targets['cage-claude'].sessions);
    assert.ok(!JSON.stringify([...f.files]).includes(proof));
  });
}

test('忙和审批中都不打断，重启后同一收件人按顺序收到两条', async t => {
  const f = await setup(t);
  await f.bind();
  f.control.state = 'active';
  assert.equal((await f.notify('a')).result, 'queued');
  assert.equal((await f.notify('b', '进展')).result, 'queued');
  await f.boot();
  f.control.state = 'waiting_approval';
  await f.control.tick();
  assert.equal(f.deliveries.length, 0);
  f.control.state = 'idle';
  await f.control.tick();
  await f.control.tick();
  assert.deepEqual(f.deliveries.map(d => d.prompt.split('\n').at(-1)), [message, '进展']);
  assert.equal((await f.notify('a')).result, 'accepted');
  assert.equal(f.deliveries.length, 2);
});

test('Cage 重启后上锁时缺少工作区，解锁后再核对并发送', async t => {
  const f = await setup(t);
  await f.bind();
  f.control.state = 'locked';
  f.control.workspace = null;
  assert.equal((await f.notify('locked')).result, 'queued');
  assert.equal(f.deliveries.length, 0);
  f.control.state = 'idle';
  f.control.workspace = workspace;
  await f.control.tick();
  assert.equal(f.deliveries.length, 1);
});

test('投递回执丢失，重启和同编号重试都不能再次发送', async t => {
  const f = await setup(t);
  await f.bind();
  let attempts = 0;
  f.cage.sendReturn = async () => { attempts++; throw new Error('lost'); };
  assert.equal((await f.notify('uncertain')).result, 'unknown');
  await f.boot();
  await f.control.tick();
  assert.equal((await f.notify('uncertain')).result, 'unknown');
  assert.equal(attempts, 1);
});

test('核对主会话空闲期间取消消息，查询返回后不再发出', async t => {
  const f = await setup(t);
  await f.bind();
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const status = f.cage.status;
  f.cage.status = async id => { started.resolve(); await release.promise; return status(id); };
  const pending = f.notify('cancel');
  await started.promise;
  try {
    const [job] = (await f.ui('/api/state')).dispatchQueue;
    assert.equal(job.notificationFrom, 'win-codex:' + child);
    await f.ui('/api/dispatch-queue/edit', { action: 'cancel', operationId: job.operationId });
  } finally { release.resolve(); }
  assert.equal((await pending).reason, 'queue_cancelled');
  await f.control.tick();
  assert.equal(f.deliveries.length, 0);
});

test('排队期间换绑或工作区改变，消息不发给任何人', async t => {
  const f = await setup(t);
  await f.bind();
  f.control.state = 'active';
  assert.equal((await f.notify('held')).result, 'queued');
  await f.bind();
  f.control.state = 'idle';
  await f.control.tick();
  assert.equal((await f.ui('/api/state')).dispatchQueue[0].reason, 'main_session_changed');
  f.control.workspace = '/another';
  assert.equal((await f.notify('new')).reason, 'main_session_changed');
  assert.equal(f.deliveries.length, 0);
});

for (const worker of ['win-dsh', '101-dsh']) {
  test(worker + ' 原生工具从执行上下文获取身份，拒绝子会话和伪造来源', async t => {
    const f = await setup(t, worker);
    await f.bind();
    let tool;
    const agent = { id: child, session: { header: {} } };
    const directory = await mkdtemp(path.join(tmpdir(), 'dsh-notification-'));
    await writeFile(path.join(directory, 'current'), 'panel-1234567890abcdef.sock');
    registerNotification({ tools: { register(spec) { tool = spec; } }, agents: new Map([[child, agent]]) },
      { platform: worker === 'win-dsh' ? 'win32' : 'linux', directory,
        send: async (route, options) => {
          assert.equal(!!options.socketPath, worker === '101-dsh');
          if (!options.body) return { token: 'a'.repeat(64), desktopBinding: true, remoteBinding: true };
          return f.ui(route, options.body);
        } });
    await assert.rejects(tool.execute({ message }, { agent: { ...agent } }));
    agent.session.header.parentSession = 'another';
    await assert.rejects(tool.execute({ message }, { agent }));
    delete agent.session.header.parentSession;
    assert.equal(JSON.parse(await tool.execute({ message, sessionId: parent }, { agent })).result, 'accepted');
    assert.equal(f.deliveries.length, 1);
  });

  test(worker + ' 面板核对当前会话和弹窗打开时的派单编号', async t => {
    const f = await setup(t, worker);
    await f.bind();
    const send = dispatchId => f.ui('/api/notify-main', { desktopSource: { target: worker, sessionId: child },
      dispatchId, operationId: 'question', message });
    assert.equal((await send('old')).reason, 'main_session_changed');
    const current = (await f.ui('/api/state')).prefs.sessions[worker + ':' + child].mainSession;
    assert.equal((await send(current.dispatchId)).result, 'accepted');
    assert.equal(f.deliveries.length, 1);
  });
}

test('Cage 只能凭当前会话凭证联系绑定的 Codex，工具排除规则仍有效', async t => {
  const f = await setup(t);
  const sent = [];
  f.cage.send = async () => ({ result: 'accepted', turnId: randomUUID() });
  const result = await f.ui('/api/dispatch-queue', { desktopSource: { target: 'win-codex', sessionId: child },
    target: 'cage-claude', sessionId: parent, expectedWorkspace: workspace, prompt: '只读核对',
    operationId: randomUUID(), gitSummary: false });
  assert.equal(result.result, 'accepted');
  f.adapter.status = async sessionId => ({ target: 'win-codex', sessionId, workspacePath: f.workerPath, state: 'idle' });
  f.adapter.send = async args => { sent.push(args); return { result: 'accepted' }; };
  const call = (cageOrigin, excludedTargets) => createToolInvoker({}, { post: f.post, cageOrigin, excludedTargets })(
    'bridge_notify_main', { message, operationId: 'contact' });
  assert.equal((await call(null)).result, 'not_sent');
  assert.equal((await call('invalid')).result, 'not_sent');
  assert.equal((await call(proof, new Set(['win-codex']))).result, 'not_sent');
  assert.equal((await call(proof)).result, 'accepted');
  assert.deepEqual(sent.map(row => row.sessionId), [child]);
});

test('Antigravity 主会话必须明确空闲，再向原对话和原项目发送', async t => {
  let runState;
  const sent = [], projectId = randomUUID();
  const f = await setup(t, 'win-codex', { mode: 'antigravity',
    lookupConversation: async id => id === parent ? { runState, title: '测试主会话' } : null,
    sendMessage: async (...args) => sent.push(args)
  });
  const bound = await f.post('/api/dispatch-queue', { target: 'win-codex', sessionId: child,
    conversationId: parent, projectId, operationId: randomUUID(), prompt: '只读核对',
    expectedWorkspace: f.workerPath, gitSummary: false });
  assert.equal(bound.result, 'accepted');
  assert.equal((await f.notify('check')).result, 'queued');
  runState = 'RUN_STATE_RUNNING';
  await f.control.tick();
  assert.equal(sent.length, 0);
  runState = 'RUN_STATE_IDLE';
  await f.control.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], parent);
  assert.ok(sent[0][1].includes(message));
  assert.deepEqual(sent[0][2], { projectId });
});

test('超过 24 小时仍未发出的消息失效', async t => {
  let now = Date.now();
  const f = await setup(t, 'win-codex', { clock: () => now });
  await f.bind();
  f.control.state = 'offline';
  assert.equal((await f.notify('expired')).result, 'queued');
  now += 24 * 60 * 60 * 1000;
  f.control.state = 'idle';
  await f.control.tick();
  assert.equal((await f.notify('expired')).reason, 'main_notification_expired');
  assert.equal(f.deliveries.length, 0);
});

test('Antigravity 后台 CLI 只获得当前会话的联系工具，断开后标识失效', async t => {
  const f = await setup(t, 'win-antigravity');
  let server, disconnect;
  const acp = new AntigravityAcp({ catalog: () => null, open: async (_, __, close) => {
    disconnect = close;
    return { request: async (method, args) => {
      assert.equal(method, 'session/new');
      [server] = args.mcpServers;
      return { sessionId: child };
    } };
  } });
  acp.enableNotifications('test');
  await acp.create({ workspacePath: f.workerPath, title: 'Test' });
  f.adapter.notificationSender = key => acp.notificationSender(key);
  await f.bind();
  const acpKey = server.env.find(e => e.name === 'AGENT_BRIDGE_NOTIFY_KEY').value;
  assert.equal(server.args[1], '--notify-main-only');
  const calls = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'bridge_notify_main', arguments: { message } } }
  ];
  const replies = new Map();
  await serve({}, { acpKey, post: f.post,
    input: Readable.from(calls.map(c => JSON.stringify({ jsonrpc: '2.0', ...c }) + '\n')),
    output: new Writable({ write(bytes, _, done) { const row = JSON.parse(bytes); replies.set(row.id, row.result); done(); } }) });
  assert.deepEqual(replies.get(2).tools.map(t => t.name), ['bridge_notify_main']);
  assert.equal(replies.get(3).structuredContent.result, 'accepted');
  disconnect();
  assert.equal((await createToolInvoker({}, { acpKey, post: f.post })('bridge_notify_main', { message })).result, 'not_sent');
  assert.equal(f.deliveries.length, 1);
  assert.ok(!JSON.stringify([...f.files]).includes(acpKey));
});
