import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { registerSessions } from '../plugins/dsh/sessions.js';
import { DshAdapter } from '../src/adapters/dsh.mjs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairDsh } from '../scripts/pair-dsh.mjs';

test('配对只轮换选中的指挥中心令牌，保留 Bridge 认证和另一端配置', async () => {
  const root = await mkdtemp(join(tmpdir(), 'command-center-pair-'));
  const env = { AGENT_NATIVE_BRIDGE_HOME: root };
  const config = join(root, 'config.json'), output = join(root, 'win-dsh.json');
  const win = fixture('win-dsh').endpoint, remote = fixture().endpoint;
  win.bridgeToken = 'bridge-access';
  await writeFile(config, JSON.stringify({ dsh: { 'win-dsh': win, '101-dsh': remote } }));
  await pairDsh('win-dsh', output, { rotate: true, env });
  const actual = JSON.parse(await readFile(config, 'utf8'));
  const token = actual.dsh['win-dsh'].token;
  assert.notEqual(token, win.token);
  assert.deepEqual(actual.dsh, { 'win-dsh': { ...win, token }, '101-dsh': remote });
  const verifier = await readFile(output, 'utf8');
  assert.equal(verifier.includes(token), false);
  assert.equal(JSON.parse(verifier).tokenHash, createHash('sha256').update(token).digest('hex'));
  await pairDsh('win-dsh', output, { env });
  assert.equal(await readFile(output, 'utf8'), verifier);
  await assert.rejects(pairDsh('101-dsh', output, { env }));
});

function fixture(target = '101-dsh') {
  const token = randomBytes(32).toString('hex');
  const pairing = { target, hostId: target + '-host', environmentId: 'test', tokenHash: createHash('sha256').update(token).digest('hex') };
  const endpoint = { id: pairing.hostId, environmentId: pairing.environmentId, token, requestTimeoutMs: 1000,
    baseUrl: 'http://127.0.0.1:8000' };
  const cwd = target === '101-dsh' ? '/work' : 'E:\\work';
  const agents = new Map(), listeners = {}, calls = [];
  const workspace = { id: 'ws', sessionIds: [] };
  function add(id) {
    const session = { header: { id, cwd, createdAt: 123456 }, events: [], snapshotEvents() { return this.events; } };
    const agent = { session, id, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
      model: { current() { return this.selected; }, select(value) { this.selected = value; } } };
    workspace.sessionIds.push(id);
    agents.set(id, agent);
    return agent;
  }
  const original = add('original');
  let route;
  const ctx = {
    agents, connection: { fetch: { register(value) { route = value; } } }, on(event, fn) { listeners[event] = fn; },
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: new Set() },
    llm: { async resolveCallConfig() {} },
    permissionPresets: { names: ['auto', 'workspace-write'], current: s => s.mode, set(s, mode) { s.mode = mode; } },
    sessionController: {
      async list() { return { items: workspace.sessionIds.map(sessionId => ({ sessionId, cwd,
        running: agents.get(sessionId)?.status === 'running' })) }; },
      async prompt(input) {
        calls.push(input);
        const agent = agents.get(input.sessionId);
        const data = { content: input.content, source: { kind: 'user', rpcId: input.requestId } };
        if (agent.status === 'running') agent.inbox[input.mode === 'steer' ? 'nextStep' : 'nextTurn'].push(data);
        else agent.session.events.push({ type: 'user/message', seq: 1, data });
        return { accepted: true };
      },
      async create({ sessionId, workspaceId }) { assert.equal(workspaceId, workspace.id); add(sessionId); return { sessionId }; },
      async rename({ sessionId, title }) { agents.get(sessionId).session.events.push({ type: 'session/title', seq: 0, data: { title } }); },
      async modelCatalog() {
        return { groups: [{ name: 'Test', id: 'ds', models: [{ id: 'chat', name: 'Chat', reasoning: { efforts: [{ id: 'high' }] } }] }] };
      },
      cancel({ sessionId }) { calls.push('cancel'); agents.get(sessionId).status = 'idle'; return { accepted: true }; }
    }
  };
  registerSessions(ctx, pairing, target);
  assert.equal(route.path, '/api/agent-command-center');
  const adapter = new DshAdapter(target, { dsh: { [target]: endpoint }, workspaces: {} }, {
    fetch(url, options) {
      assert.equal(url.pathname, route.path);
      return route.fetch(new Request(url, options));
    }
  });
  const send = { sessionId: original.id, expectedWorkspace: cwd, prompt: 'hello', operationId: 'send-test' };
  return { adapter, ctx, endpoint, original, send, calls, listeners, agents, cwd, route };
}

for (const target of ['win-dsh', '101-dsh']) {
  test(target + ' 预检后换轮，原生插件拒绝将旧指令插入新一轮', async () => {
    const { adapter, original, send, calls } = fixture(target);
    original.status = 'running';
    original.session.events.push({ seq: 1, type: 'turn/start', data: { turn: 1 } });
    const { activeTurnId } = await adapter.status(original.id);
    const invoke = adapter.call.bind(adapter);
    adapter.call = async (action, input) => {
      if (action === 'send') original.session.events.push({ seq: 2, type: 'turn/start', data: { turn: 2 } });
      return invoke(action, input);
    };
    const ack = await adapter.send({ ...send, mode: 'steer', expectedTurnId: activeTurnId });
    assert.equal(ack.reason, 'target_execution_changed');
    assert.deepEqual(calls, []);
    assert.deepEqual(original.inbox, { nextTurn: [], nextStep: [] });
  });

  test(target + ' 长回复按原文续读，新增消息不干扰历史分页', async () => {
    const { adapter, original, send } = fixture(target);
    await adapter.send(send);
    const text = '甲'.repeat(49999) + '😀' + '乙'.repeat(52000);
    const push = (seq, text) => original.session.events.push({ seq, type: 'assistant/message',
      data: { turn: 1, message: { content: [{ type: 'text', text }] } } });
    push(3, text);
    const first = await adapter.read(original.id);
    assert.equal(first.messages[0].text.length, 49999);
    push(4, '新消息');
    const second = await adapter.read(original.id, { cursor: first.nextCursor });
    assert.equal(second.messages[0].offset, 49999);
    const last = await adapter.read(original.id, { cursor: second.nextCursor });
    assert.equal(first.messages[0].text + second.messages[0].text + last.messages.at(-1).text, text);
    const older = await adapter.read(original.id, { cursor: last.nextCursor });
    assert.equal(older.messages[0].operationId, send.operationId);
    assert.equal(older.nextCursor, null);
  });

  test(target + ' 指挥中心独立提供列表、状态、模型、创建和会话级设置', async () => {
    const { adapter, original, agents, cwd } = fixture(target);
    assert.equal((await adapter.list(10))[0].sessionId, original.id);
    assert.equal((await adapter.models()).models[0].id, 'ds/chat');
    const args = { workspacePath: cwd, title: 'test', operationId: 'new-session', model: 'ds/chat', thinking: 'high', approvalMode: 'auto' };
    const created = await adapter.create(args);
    assert.equal(created.result, 'created');
    assert.equal((await adapter.create(args)).sessionId, created.sessionId);
    assert.equal(agents.size, 2);
    const view = await adapter.status(created.sessionId);
    assert.equal(view.runtime.thinking, 'high');
    assert.equal(view.runtime.approvalMode, 'auto');
    assert.equal(original.session.mode, undefined);
    assert.equal(original.model.current(), undefined);
  });

  test(target + ' 同一派单并发、重试、排队均不重复投递，历史只返回公开文本', async () => {
    const { adapter, original, calls, send } = fixture(target);
    const results = await Promise.all([adapter.send(send), adapter.send(send)]);
    assert.deepEqual(results.map(r => r.result), ['accepted', 'accepted']);
    assert.equal((await adapter.send(send)).result, 'accepted');
    assert.equal((await adapter.send({ ...send, prompt: 'changed' })).result, 'not_sent');
    assert.equal(calls.length, 1);
    original.session.events.push(
      { seq: 2, type: 'turn/start', data: { turn: 1 } },
      { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [
        { type: 'reasoning', text: 'private' }, { type: 'text', text: 'public' }] } } },
      { seq: 4, type: 'user/message', data: { source: { kind: 'tool' }, content: [{ type: 'text', text: 'private' }] } },
      { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    const page = await adapter.read(original.id, { limit: 1 });
    assert.equal(page.messages[0].text, 'public');
    assert.equal(page.messages[0].phase, 'final_answer');
    const next = await adapter.read(original.id, { limit: 1, cursor: page.nextCursor });
    assert.equal(next.messages[0].operationId, send.operationId);
    assert.equal(next.nextCursor, null);
    original.status = 'running';
    original.session.events.push({ seq: 6, type: 'turn/start', data: { turn: 2 } });
    assert.equal((await adapter.send({ ...send, operationId: 'queue-test' })).reason, 'queue_waiting_for_idle');
    assert.equal(original.inbox.nextTurn.length, 0);
    const status = await adapter.status(original.id);
    assert.deepEqual(status.turnControls, ['steer', 'interrupt']);
    const steer = { ...send, mode: 'steer', operationId: 'steer-test', expectedTurnId: status.activeTurnId };
    assert.equal((await adapter.send({ ...steer, expectedTurnId: 'old' })).reason, 'target_execution_changed');
    assert.equal((await adapter.send(steer)).result, 'accepted');
    assert.equal((await adapter.send(steer)).result, 'accepted');
    assert.equal(original.inbox.nextStep.length, 1);
    assert.equal(calls.length, 2);
  });
}

test('DSH 0.3 通过原生观察接口读取历史和模型，读完释放快照且不激活会话', async () => {
  const { adapter, original, ctx, agents, calls } = fixture('win-dsh');
  agents.clear();
  ctx.modelController = { catalog: ctx.sessionController.modelCatalog };
  delete ctx.sessionController.modelCatalog;
  let released = 0;
  ctx.sessionQuery = { async observeSession(id) {
    assert.equal(id, original.id);
    return { header: original.session.header, events: [
      { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'stored' }] } }
    ], [Symbol.dispose]() { released++; } };
  } };
  assert.equal((await adapter.status(original.id)).state, 'idle');
  assert.equal((await adapter.read(original.id)).messages[0].text, 'stored');
  assert.equal((await adapter.models(original.id)).models[0].id, 'ds/chat');
  assert.equal(released, 3);
  assert.equal(agents.size, 0);
  assert.equal(calls.length, 0);
});

test('指挥中心拒绝错误令牌、主机、环境、目标端、工作区、归档及子会话', async () => {
  const { adapter, endpoint, original, ctx, calls, send, route } = fixture();
  const raw = (body, token = endpoint.token) => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { 'X-Command-Center-Token': token }, body: JSON.stringify({
      target: '101-dsh', hostId: endpoint.id, environmentId: endpoint.environmentId, input: {}, action: 'list', ...body })
  }));
  assert.equal((await raw({}, 'x'.repeat(64))).status, 403);
  for (const change of [{ hostId: 'wrong' }, { environmentId: 'wrong' }, { target: 'win-dsh' }, { action: 'approve' }])
    assert.equal((await raw(change)).status, 409);
  assert.equal((await adapter.send({ ...send, expectedWorkspace: '/wrong' })).result, 'not_sent');
  original.session.header.origin = 'subagent';
  assert.equal((await adapter.send(send)).result, 'not_sent');
  ctx.workspaceRegistry.archivedSessionIds.add(original.id);
  assert.deepEqual(await adapter.list(10), []);
  assert.equal(calls.length, 0);
});

test('等待审批和提问时拒发，只允许打断匹配的运行轮次', async () => {
  const { adapter, original, listeners, send, calls } = fixture();
  original.status = 'running';
  original.session.events.push({ seq: 10, type: 'turn/start', data: { turn: 3 } });
  const expectedTurnId = (await adapter.status(original.id)).activeTurnId;
  for (const event of Object.values(listeners)) await event({ agent: original }, async () => {
    assert.equal((await adapter.status(original.id)).state, 'waiting_approval');
    assert.equal((await adapter.send(send)).result, 'not_sent');
  });
  assert.equal((await adapter.interrupt({ ...send, expectedTurnId: 'wrong' })).result, 'not_sent');
  assert.equal((await adapter.interrupt({ ...send, expectedTurnId })).result, 'accepted');
  assert.deepEqual(calls, ['cancel']);
});
