import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { AntigravityAcp } from '../src/adapters/antigravity-acp.mjs';
import { createAntigravityCliStore } from '../src/adapters/antigravity-cli-store.mjs';

function field(number, value) {
  const data = Buffer.from(value);
  const tag = number * 8 + 2;
  return Buffer.concat([Buffer.from(tag < 128 ? [tag, data.length] : [tag % 128 + 128, tag >> 7, data.length]), data]);
}

test('CLI records expose steps and public answers without exposing internal payloads', async () => {
  const id = '8623d791-a8b7-421d-86a8-c39a10fd6919';
  const home = mkdtempSync(path.join(os.tmpdir(), 'bridge-cli-fixture-'));
  const root = path.join(home, '.gemini', 'antigravity-cli');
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
  let time = 1000;
  const cli = createAntigravityCliStore({ env: { USERPROFILE: home }, clock: () => time });
  const adapter = new AntigravityAcp({ catalog: () => null, cli,
    open() { assert.fail('Reading or rejecting an unowned cancellation must not launch ACP'); } });
  const status = await adapter.status(id);
  assert.equal(status.latestTurn.status, 'inProgress');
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
