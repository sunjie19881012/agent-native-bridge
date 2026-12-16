import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { AntigravityAcp } from '../src/adapters/antigravity-acp.mjs';
import { createAntigravityCatalog } from '../src/sidecar/antigravity-catalog.mjs';
import { createAntigravityCliStore } from '../src/adapters/antigravity-cli-store.mjs';
import { cliLiveness } from '../src/adapters/antigravity-cli-liveness.mjs';
import { applySamples, initialSnapshot } from '../src/sidecar/snapshot.mjs';
import { nativeRpc } from '../src/shared/rpc.mjs';

test('approval pauses only its own request and resumes the remaining execution budget', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const rpc = nativeRpc(() => {}, 1000);
  let control;
  const prompt = rpc.request('session/prompt', {}, { onTimeoutControl(c) { control = c; } });
  t.mock.timers.tick(400);
  control.pause();
  const unrelated = rpc.request('session/load', {});
  t.mock.timers.tick(7200000);
  await assert.rejects(unrelated, { code: 'NATIVE_TIMEOUT' });
  control.resume();
  t.mock.timers.tick(599);
  let settled = false;
  const result = assert.rejects(prompt, { code: 'NATIVE_TIMEOUT' }).then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await result;
});

function field(number, value) {
  const data = Buffer.from(value);
  const tag = number * 8 + 2;
  return Buffer.concat([Buffer.from(tag < 128 ? [tag, data.length] : [tag % 128 + 128, tag >> 7, data.length]), data]);
}

function fixture(directory = 'antigravity-cli') {
  const id = '8623d791-a8b7-421d-86a8-c39a10fd6919';
  const home = mkdtempSync(path.join(os.tmpdir(), 'bridge-cli-fixture-'));
  const root = path.join(home, '.gemini', directory);
  mkdirSync(path.join(root, 'conversations'), { recursive: true });
  const index = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  index.exec(`CREATE TABLE conversation_summaries (conversation_id, title, workspace_uris, last_modified_time,
    step_count, last_user_input_step_index, status, killed, nesting_depth, parent_conversation_id)`);
  const workspace = path.join(home, 'workspace');
  index.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 3, -1, ?, 0, 0, NULL)')
    .run(id, 'Fixture', JSON.stringify([pathToFileURL(workspace).href]), '2026-12-12T08:00:00Z', 'CASCADE_RUN_STATUS_RUNNING');
  const db = new DatabaseSync(path.join(root, 'conversations', id + '.db'));
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type, status, step_format, step_payload BLOB)');
  const step = db.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?)');
  step.run(0, 14, field(19, field(2, '[AGY_BRIDGE_OP:fixture-operation]\nQuestion')));
  step.run(1, 132, Buffer.from('private tool output'));
  step.run(2, 15, field(20, Buffer.concat([field(1, 'private context'), field(8, 'Public answer')])));
  db.close();
  return { home, id, index, root, workspace };
}

test('AGY 桌面派单只送往原会话，按任务编号读取新回复，服务重启后仍可核对', async t => {
  const { home, root, index, id, workspace } = fixture('antigravity');
  t.after(() => index.close());
  index.exec("ALTER TABLE conversation_summaries ADD COLUMN project_id TEXT DEFAULT 'desktop-project'");
  index.exec("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'");
  const env = { USERPROFILE: home };
  const create = () => new AntigravityAcp({ catalog: createAntigravityCatalog({ env }), cli: createAntigravityCliStore({ env }),
    open: () => assert.fail('desktop must not load through ACP') });
  const adapter = create();
  let runState = 'RUN_STATE_RUNNING';
  const sent = [];
  adapter.setDesktopHost({ available: () => true, messageLimit: () => 12000, conversation: async () => ({ runState }),
    send: async (...args) => sent.push(args) });
  const job = { sessionId: id, expectedWorkspace: workspace, prompt: 'Test', operationId: 'op2' };
  assert.equal((await adapter.send(job)).reason, 'queue_waiting_for_idle');
  assert.equal(sent.length, 0);
  runState = 'RUN_STATE_IDLE';
  assert.equal((await adapter.send(job)).result, 'accepted');
  assert.deepEqual(sent, [[id, '[AGY_BRIDGE_OP:op2]\nTest', { projectId: 'desktop-project' }]]);
  assert.equal((await adapter.status(id)).state, 'pending_start');
  assert.equal((await adapter.send(job)).reason, 'duplicate_send');
  assert.deepEqual((await adapter.read(id, { turnId: 'op2' })).messages, []);
  const db = new DatabaseSync(path.join(root, 'conversations', id + '.db'));
  t.after(() => db.close());
  const step = db.prepare('INSERT INTO steps VALUES (?, ?, 3, 0, ?)');
  step.run(3, 14, field(19, field(2, sent[0][1])));
  index.exec("UPDATE conversation_summaries SET step_count=4, status='CASCADE_RUN_STATUS_RUNNING'");
  assert.equal((await adapter.status(id)).state, 'active');
  step.run(4, 15, field(20, field(8, 'Done')));
  index.exec("UPDATE conversation_summaries SET step_count=5, status='CASCADE_RUN_STATUS_IDLE'");
  for (const instance of [adapter, create()]) {
    const status = await instance.status(id);
    assert.equal(status.cli, undefined);
    assert.deepEqual(status.latestTurn, { id: 'op2', status: 'completed' });
    const page = await instance.read(id, { turnId: 'op2' });
    assert.deepEqual(page.messages.map(row => row.text), ['Test', 'Done']);
    assert.equal(page.cli, undefined);
    const sample = await instance.heartbeat({ overlappingReturns: [id] });
    assert.deepEqual(sample.sessions[0].recentTurns, [{ id: 'fixture-operation', status: 'completed' }]);
    assert.equal(sample.catalog[0].recentTurns, undefined);
    assert.deepEqual((await instance.read(id, { turnId: 'fixture-operation' })).messages.map(row => row.text),
      ['Question', 'Public answer']);
  }
});

test('CLI records expose steps and public answers without exposing internal payloads', async () => {
  const { home, id, index, workspace } = fixture();
  let time = 1000;
  const cli = createAntigravityCliStore({ env: { USERPROFILE: home }, clock: () => time });
  const adapter = new AntigravityAcp({ catalog: () => null, cli,
    open() { assert.fail('Reading or rejecting an unowned cancellation must not launch ACP'); } });
  const status = await adapter.status(id);
  assert.equal(status.latestTurn.status, 'unknown');
  assert.equal(status.cli.runEvidence, 'unverified');
  assert.equal(cli.inspect(id, { owned: true }).latestTurn.status, 'inProgress');
  assert.equal((await adapter.interrupt({ sessionId: id, expectedWorkspace: workspace,
    expectedTurnId: 'fixture-operation' })).reason, 'antigravity_cli_owner_required');
  const read = await adapter.read(id);
  assert.deepEqual(read.messages.map(message => message.text), ['Question', 'Public answer']);
  assert.equal(read.messages[0].operationId, 'fixture-operation');
  assert.equal(read.steps[1].label, '工具执行');
  assert.equal(read.cli.stepCount, 3);
  assert.match(read.cli.directory, /\.system_generated[/\\]steps$/);
  assert.doesNotMatch(JSON.stringify(read), /private/);
  assert.equal(cli.inspect(id, { operationId: 'different' }).matched, undefined);
  assert.equal(cli.inspect('../test').evidence, 'missing');
  index.exec("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', step_count=2");
  time += 2000;
  assert.equal((await adapter.status(id)).latestTurn, undefined);
  index.exec('UPDATE conversation_summaries SET step_count=3');
  index.close();
  time += 2000;
  assert.deepEqual((await adapter.status(id)).latestTurn, { id: 'fixture-operation', status: 'completed' });
});

test('stale RUNNING before reboot corrects the dashboard without faking a new reply', async () => {
  const { home, id, index, root } = fixture();
  index.close();
  const boot = Date.parse('2026-12-15T02:17:19Z');
  const file = path.join(root, 'conversations', id + '.db');
  const before = new Date(boot - 120_000);
  utimesSync(file, before, before);
  const after = new Date(boot + 10_000);
  writeFileSync(file + '-wal', '');
  utimesSync(file + '-wal', after, after);
  const cli = createAntigravityCliStore({ env: { USERPROFILE: home }, processInfo: { boot } });
  const adapter = new AntigravityAcp({ catalog: () => null, cli });
  const sample = await adapter.heartbeat();
  const [row] = sample.sessions;
  assert.equal(row.state, 'interrupted');
  assert.equal(row.cli.runEvidence, 'reboot');
  assert.equal(row.activeTurnId, undefined);
  assert.equal((await adapter.status(id)).latestTurn.status, 'interrupted');
  const prev = initialSnapshot(undefined, [row.target]);
  const prior = { ...row, state: 'active', latestTurn: { id: row.latestTurn.id, status: 'inProgress' } };
  prev.targets[row.target].sessions = [prior];
  const sampleAgain = () => applySamples(prev, [[row.target, sample]], Date.now());
  assert.deepEqual(sampleAgain().transitions, []);
  prior.tracking = { turnId: row.latestTurn.id, acceptedAt: Date.now() };
  assert.equal(sampleAgain().transitions[0].kind, 'interrupted');
  utimesSync(file, after, after);
  assert.equal((await adapter.status(id)).state, 'unknown');
  utimesSync(file, before, before);
  writeFileSync(file + '-wal', 'new WAL data');
  utimesSync(file + '-wal', after, after);
  assert.equal(cliLiveness(root, { boot })(id, null, before.getTime()), 'unverified');
});

test('only a missing process matched to the same session and input proves an exit', async () => {
  const { home, id, index, root } = fixture();
  index.exec("ALTER TABLE conversation_summaries ADD COLUMN last_user_input_time");
  index.exec("UPDATE conversation_summaries SET last_modified_time='2026-12-15T02:09:00', last_user_input_time='2026-12-15T02:08:34.887'");
  index.close();
  mkdirSync(path.join(root, 'log'));
  const log = path.join(root, 'log', 'acp-server-20261215_020821-59432.log');
  const entry = 'I1215 02:08:34.880843     433 server.go:2094] Sending user message to conversation ' + id + ' (items=1)\n';
  writeFileSync(log, entry.replace('08:34', '08:10') + entry.replace(id, 'a'.repeat(36)));
  let time = 0, alive;
  const cli = createAntigravityCliStore({ env: { USERPROFILE: home }, clock: () => time,
    processInfo: { boot: 0, exists(pid) { assert.equal(pid, 59432); return alive; } } });
  const adapter = new AntigravityAcp({ catalog: () => null, cli });
  alive = false;
  assert.equal((await adapter.status(id)).state, 'unknown');
  writeFileSync(log, entry);
  time += 2000;
  const row = await adapter.status(id);
  assert.equal(row.cli.runEvidence, 'exited');
  assert.equal(row.latestTurn.status, 'interrupted');
  for (alive of [true, undefined]) assert.equal((await adapter.status(id)).state, 'unknown');
});

test('a broken control connection differs from a confirmed child exit during approval', async () => {
  for (const exited of [false, true]) {
    let events, disconnect;
    const adapter = new AntigravityAcp({ catalog: () => null, open: async (_, onEvent, onClose) => {
      events = onEvent;
      disconnect = onClose;
      return { request(method) {
        if (method === 'session/new') return Promise.resolve({ sessionId: 'fixture' });
        return new Promise(() => {});
      } };
    } });
    const { sessionId } = await adapter.create({ workspacePath: 'E:/fixture', title: 'test', prompt: 'Question' });
    events({ id: 1, method: 'session/request_permission', params: { sessionId, toolCall: { title: 'test' },
      options: [{ name: 'Allow', optionId: 'allow', kind: 'allow_once' }] } });
    assert.equal((await adapter.status(sessionId)).state, 'waiting_approval');
    disconnect(exited);
    const after = await adapter.status(sessionId);
    assert.equal(after.state, exited ? 'interrupted' : 'unknown');
    assert.equal(after.latestTurn.status, exited ? 'interrupted' : 'unknown');
    assert.equal(after.activeTurnId, undefined);
    assert.equal(after.question, undefined);
    assert.equal(after.cli.connected, false);
  }
});

test('disk progress prevents a false timeout and native cancellation confirms the stop', async () => {
  let evidence = { evidence: 'unknown' }, timer, finish;
  const cancels = [];
  const workspacePath = 'E:\\Projects\\fixture';
  const adapter = new AntigravityAcp({ program: 'fixture', catalog: () => null,
    cli: { summary: () => null, inspect: () => evidence },
    timers: { setTimeout(callback) { timer = callback; }, clearTimeout() {} },
    open: async () => ({ notify: (...args) => cancels.push(args), request(method) {
      if (method === 'session/new') return Promise.resolve({ sessionId: 'cli-fixture' });
      return new Promise(resolve => { finish = resolve; });
    } }) });
  const { sessionId, promptDelivery } = await adapter.create({ workspacePath, title: 'fixture', prompt: 'Question' });
  timer();
  assert.equal((await adapter.status(sessionId)).state, 'pending_start');
  evidence = { evidence: 'read', matched: true, progressed: true, count: 2 };
  timer();
  assert.equal((await adapter.status(sessionId)).state, 'active');
  assert.equal((await adapter.interrupt({ sessionId, expectedWorkspace: workspacePath,
    expectedTurnId: promptDelivery.turnId })).nativeCancellation, 'requested');
  assert.equal((await adapter.status(sessionId)).latestTurn.status, 'inProgress');
  assert.deepEqual(cancels, [['session/cancel', { sessionId }]]);
  finish({ stopReason: 'cancelled' });
  await Promise.resolve();
  assert.equal((await adapter.status(sessionId)).latestTurn.status, 'interrupted');
});
