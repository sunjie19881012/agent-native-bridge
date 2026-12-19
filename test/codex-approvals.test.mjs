import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createApprovalCheck } from '../src/adapters/codex-approvals.mjs';
import { applySamples, initialSnapshot, recordDispatch } from '../src/sidecar/snapshot.mjs';

const sessionId = '01a27dd9-cba9-75f1-89fb-000000000000';
const target = 'win-codex';
const cwd = 'C:\\fixture';
const turn = (id, reviewer, sandbox = 'workspace-write', policy = 'on-request') => JSON.stringify({
  type: 'turn_context', payload: { cwd, turn_id: id, approvals_reviewer: reviewer,
    approval_policy: policy, sandbox_policy: { type: sandbox } }
}) + '\n';

async function splitRollout() {
  const home = await mkdtemp(path.join(tmpdir(), 'codex-split-'));
  const sessionsRoot = path.join(home, 'sessions');
  const original = path.join(sessionsRoot, '2026', '12', '15', 'rollout-fixture-' + sessionId + '.jsonl');
  const file = path.join(sessionsRoot, '2026', '12', '26', 'rollout-fixture-' + sessionId + '_' + randomUUID() + '.jsonl');
  for (const name of [original, file]) await mkdir(path.dirname(name), { recursive: true });
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
    db.prepare('INSERT INTO threads VALUES (?, ?)').run(sessionId, path.toNamespacedPath(file));
  } finally { db.close(); }
  const row = { sessionId, workspacePath: cwd, latestTurn: { id: randomUUID() } };
  const check = createApprovalCheck(target, { win: { sessionsRoot } });
  const meta = JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } }) + '\n';
  return { home, original, file, row, meta, verify: async mode => {
    await check([row]);
    assert.equal(row.runtime.approvalMode, 'codex-' + mode);
  } };
}

test('按索引读取跨日期分卷，原卷已压缩且当前轮次距文件尾超过 8 MiB', async () => {
  const { original, file, row, meta, verify } = await splitRollout();
  await writeFile(original + '.zst', 'compressed');
  await writeFile(file, meta + turn(row.latestTurn.id, 'auto_review')
    + JSON.stringify({ type: 'response_item', payload: 'x'.repeat(9 * 1024 * 1024) }) + '\n');
  await verify('auto');
  row.latestTurn.id = randomUUID();
  await verify('unknown');
  await appendFile(file, turn(row.latestTurn.id, 'user'));
  await verify('user');
});

test('分卷缺失、身份不符或越出会话目录时保持未知，不借用原卷', async () => {
  const { original, file, row, meta, home, verify } = await splitRollout();
  const record = turn(row.latestTurn.id, 'auto_review');
  await writeFile(original, meta + record);
  await verify('unknown');
  await writeFile(file, meta.replace(sessionId, randomUUID()) + record);
  await verify('unknown');
  await writeFile(file, meta + record);
  row.workspacePath = cwd + '-other';
  await verify('unknown');
  row.workspacePath = cwd;
  const outside = path.join(home, 'other', '2026', '12', '26', path.basename(file));
  await mkdir(path.dirname(outside), { recursive: true });
  await writeFile(outside, meta + record);
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  try { db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(outside, sessionId); }
  finally { db.close(); }
  await verify('unknown');
});

test('Windows 按会话、工作区和轮次核验启动审批，不能借用上一轮设置', async () => {
  const sessionsRoot = await mkdtemp(path.join(tmpdir(), 'codex-approval-'));
  const directory = path.join(sessionsRoot, '2026', '12', '15');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'rollout-fixture-' + sessionId + '.jsonl');
  const meta = id => JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n';
  const check = createApprovalCheck(target, { win: { sessionsRoot } });
  const row = { sessionId, workspacePath: cwd, latestTurn: { id: randomUUID() }, runtime: { model: 'fixture' } };
  const verify = async expected => {
    await check([row]);
    assert.deepEqual(row.runtime, { model: 'fixture', approvalMode: 'codex-' + expected });
  };
  await writeFile(file, meta(randomUUID()) + turn(row.latestTurn.id, 'auto_review'));
  await verify('unknown');
  await writeFile(file, meta(sessionId) + turn(row.latestTurn.id, 'user') + JSON.stringify({ type: 'response_item', payload: '工具'.repeat(140000) }) + '\n');
  row.workspacePath = cwd + '-other';
  await verify('unknown');
  row.workspacePath = cwd;
  await verify('user');
  for (const [expected, reviewer, sandbox, policy] of [
    ['auto', 'auto_review'], ['unknown', undefined], ['full', 'user', 'danger-full-access', 'never'],
    ['never', 'user', 'workspace-write', 'never'], ['custom', 'other']
  ]) {
    row.latestTurn.id = randomUUID();
    await verify('unknown');
    await appendFile(file, turn(row.latestTurn.id, reviewer, sandbox, policy));
    await verify(expected);
  }
});

test('101 批量核验，失败时不猜测，已确认的同一轮次不反复启动 SSH', async () => {
  const rows = [sessionId, randomUUID()].map(id => ({ sessionId: id, workspacePath: '/tmp/fixture', latestTurn: { id: randomUUID() } }));
  let count = 0;
  const check = createApprovalCheck('101-codex', { remote: { sshTarget: 'fixture' } }, async (cmd, args, options) => {
    count++;
    assert.equal(cmd, 'ssh');
    assert.equal(options.windowsHide, true);
    assert.ok(args.at(-1).includes(sessionId));
    if (count === 1) throw Error('offline');
    return { stdout: JSON.stringify(rows.map(r => ({ id: r.sessionId, cwd: r.workspacePath,
      turnId: r.latestTurn.id, mode: 'codex-auto' }))) };
  });
  await check(rows);
  assert.ok(rows.every(r => r.runtime.approvalMode === 'codex-unknown'));
  await check(rows);
  await check(rows);
  assert.ok(rows.every(r => r.runtime.approvalMode === 'codex-auto'));
  assert.equal(count, 2);
});

test('续发未被原生端确认前，看板清除上轮的帮我批准', () => {
  const latestTurn = { id: randomUUID(), status: 'completed' };
  const prior = { target, sessionId, workspacePath: cwd, state: 'idle', latestTurn, runtime: { approvalMode: 'codex-auto' } };
  const snapshot = initialSnapshot(null, [target]);
  snapshot.targets[target].sessions.push(prior);
  const next = recordDispatch(snapshot, { action: 'send', target, sessionId, beforeTurnId: latestTurn.id, workspacePath: cwd }, 100);
  assert.equal(next.targets[target].sessions[0].runtime.approvalMode, 'codex-unknown');
  const sample = { sessions: [prior], catalog: [prior] };
  const { state } = applySamples(next, [[target, sample]], 200);
  assert.equal(state.targets[target].sessions[0].runtime.approvalMode, 'codex-unknown');
  assert.equal(prior.runtime.approvalMode, 'codex-auto');
});
