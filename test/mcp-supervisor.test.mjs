import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '../src/mcp/server.mjs';
import { createSupervisor } from '../src/mcp/supervisor.mjs';

const session = { target: 'cage-claude', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
const stop = { ...session, expectedWorkspace: '/fixture', expectedTurnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
const desktop = { target: 'win-codex', sessionId: 'fixture-session' };
const send = { ...desktop, expectedWorkspace: 'E:/fixture', prompt: 'private prompt', operationId: 'dispatch-1' };
const timeout = { timeout: 10_000 };

function fixture(t, modes, options = {}) {
  const children = [], logs = [], actions = [];
  const changed = Promise.withResolvers();
  const supervisor = createSupervisor({
    delays: [15, 25, 35], ...options,
    log(event) {
      logs.push(event);
      if (event.event === 'worker_recovered') changed.resolve();
    },
    start() {
      const mode = modes[children.length] ?? 'recovered';
      const child = fork(new URL('./fixtures/mcp-worker.mjs', import.meta.url), [mode], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, execArgv: []
      });
      children.push(child);
      child.on('message', packet => { if (packet.fixture) actions.push(packet.fixture); });
      return child;
    }
  });
  t.after(async () => {
    supervisor.close();
    await Promise.all(children.filter(child => child.exitCode === null && !child.signalCode).map(child => once(child, 'exit')));
  });
  return { ...supervisor, children, logs, actions, recovered: changed.promise };
}

test('Cage 中断已签收后进程退出，AGY 同一条连接自动恢复，无需第二次初始化', timeout, async t => {
  const f = fixture(t, ['after-stop']);
  const input = new PassThrough(), output = new PassThrough();
  const replies = createInterface({ input: output })[Symbol.asyncIterator]();
  const serving = serve({}, { input, output, invoke: f.invoke });
  let id = 0;
  async function call(method, params) {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, id);
    return reply.result;
  }
  await call('initialize', { protocolVersion: '2025-11-25' });
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const accepted = await call('tools/call', { name: 'bridge_interrupt', arguments: stop });
  assert.equal(accepted.structuredContent.result, 'accepted');
  await f.recovered;
  assert.equal(f.children.length, 2);
  assert.deepEqual(await call('ping'), {});
  const status = await call('tools/call', { name: 'bridge_status', arguments: session });
  assert.equal(status.structuredContent.activeTurnId, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  assert.deepEqual(f.actions, ['detail', 'stop', 'notice', 'detail']);
  const failure = f.logs.find(row => row.event === 'worker_exit');
  if (process.platform === 'win32') assert.equal(failure.exitCode, '0xc0000409');
  assert.equal(failure.interrupt.phase, 'notified');
  assert.equal(failure.interrupt.result, 'accepted');
  assert.deepEqual(failure.pending, []);
  assert.doesNotMatch(JSON.stringify(f.logs), /aaaaaaaa|bbbbbbbb|cccccccc|fixture/);
  input.end();
  await serving;
});

test('Cage 中断写出后没有回执，保留原轮次并且不重发', timeout, async t => {
  const f = fixture(t, ['during-stop']);
  const answer = await f.invoke('bridge_interrupt', stop);
  assert.equal(answer.result, 'unknown');
  assert.equal(answer.expectedTurnId, stop.expectedTurnId);
  assert.equal(f.logs[0].pending[0].phase, 'stop');
  const next = await f.invoke('bridge_status', session);
  assert.notEqual(next.activeTurnId, stop.expectedTurnId);
  assert.deepEqual(f.actions, ['detail', 'stop', 'detail']);
});

test('同一进程有查询和派单时崩溃，只有查询重试，保留派单编号', timeout, async t => {
  const f = fixture(t, ['mixed']);
  const [status, sent] = await Promise.all([f.invoke('bridge_status', desktop), f.invoke('bridge_send', send)]);
  assert.equal(status.state, 'idle');
  assert.equal(sent.result, 'unknown');
  assert.equal(sent.operationId, send.operationId);
  assert.deepEqual(f.actions, ['status', 'send', 'status']);
  assert.equal(f.children.length, 2);
  assert.doesNotMatch(JSON.stringify(f.logs), /fixture|dispatch-1|private prompt/);
});

test('新建会话回执丢失不自动重建，查询重试最多一次，诊断不写原始 stderr', timeout, async t => {
  const f = fixture(t, ['create', 'query', 'query']);
  const created = await f.invoke('bridge_create', { target: desktop.target, workspacePath: 'E:/fixture', title: 'private title' });
  assert.equal(created.result, 'unknown');
  await assert.rejects(f.invoke('bridge_status', desktop), { code: 'MCP_WORKER_UNAVAILABLE' });
  assert.deepEqual(f.actions, ['create', 'status', 'query-exit', 'status', 'query-exit']);
  assert.equal(f.logs.filter(row => row.fault === 'assertion').length, 2);
  assert.doesNotMatch(JSON.stringify(f.logs), /private|fixture/);
});

test('启动连续失败限制重启次数，冷却期间不接受写入，之后可恢复', timeout, async t => {
  const f = fixture(t, ['startup', 'startup'], { delays: [10], cooldownMs: 200 });
  await assert.rejects(f.invoke('bridge_status', desktop), { code: 'MCP_WORKER_UNAVAILABLE' });
  await assert.rejects(f.invoke('bridge_send', send), { code: 'MCP_WORKER_UNAVAILABLE' });
  assert.equal(f.children.length, 2);
  await delay(225);
  assert.equal((await f.invoke('bridge_status', desktop)).state, 'idle');
  assert.deepEqual(f.actions, ['status']);
});

test('宿主在退避期间退出，不留下自启动进程', timeout, async t => {
  const f = fixture(t, ['during-stop'], { delays: [100] });
  await f.invoke('bridge_interrupt', stop);
  f.close();
  await delay(140);
  assert.equal(f.children.length, 1);
});

test('子进程通信断开后迟迟没有退出，原请求能恢复，旧进程退出不影响新连接', timeout, async t => {
  const f = fixture(t, ['disconnect']);
  const status = await f.invoke('bridge_status', desktop);
  assert.equal(status.state, 'idle');
  assert.equal(f.logs[0].fault, 'ipc_disconnected');
  assert.equal(f.children.length, 2);
  if (f.children[0].exitCode === null) await once(f.children[0], 'close');
  assert.equal((await f.invoke('bridge_status', desktop)).state, 'idle');
  assert.equal(f.children.length, 2);
  assert.deepEqual(f.actions, ['status', 'status', 'status']);
});

test('恢复后仍核对 Cage 当前轮次，拒绝将中断请求追到下一轮', timeout, async t => {
  const f = fixture(t, ['after-stop']);
  assert.equal((await f.invoke('bridge_interrupt', stop)).result, 'accepted');
  await f.recovered;
  const late = await f.invoke('bridge_interrupt', stop);
  assert.equal(late.reason, 'turn_mismatch');
  assert.deepEqual(f.actions, ['detail', 'stop', 'notice', 'detail']);
});
