import assert from 'node:assert/strict';
import test from 'node:test';
import { createDispatchQueue } from '../src/sidecar/dispatch-queue.mjs';

test('AGY 召回使用新派单号时保留旧轮次和召回次数，重启后只投递一次', async () => {
  let previous;
  const deliveries = [];
  const deps = { save(value) { previous = value; }, async deliver(job) {
    deliveries.push([job.recallAttempt, job.notice.resumeAfter]);
    return { result: 'accepted', turnId: job.operationId };
  }, async accepted() {} };
  const request = { target: 'win-antigravity', recallAttempt: 3, notice: { roomId: 'room', resumeAfter: 'old' },
    input: { sessionId: 'same', operationId: 'new', prompt: '原问题及点名补充' } };
  await createDispatchQueue(deps).enqueue(request);
  const queue = createDispatchQueue({ ...deps, previous });
  await queue.tick({ discussionsOnly: true });
  assert.equal((await queue.enqueue(request)).result, 'accepted');
  await queue.tick();
  assert.deepEqual(deliveries, [[3, 'old']]);
});

test('busy dispatch survives restart, keeps origin, and deduplicates after delivery', async () => {
  let previous;
  let busy = true;
  const delivered = [];
  const routes = [];
  const deps = { save: value => { previous = value; }, deliver: async job => {
    if (busy) return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
    delivered.push(job.operationId);
    return { result: 'accepted', turnId: job.operationId + '-turn' };
  }, accepted: async job => { routes.push(job.source.sessionId); } };
  const request = operationId => ({ target: 'win-codex', source: { target: 'cage-claude', sessionId: 'origin' },
    input: { operationId, sessionId: 'executor', prompt: operationId } });
  let queue = createDispatchQueue(deps);
  for (const id of ['first', 'second', 'third']) assert.equal((await queue.enqueue(request(id))).result, 'queued');
  assert.equal(await queue.edit('third', 'up'), true);
  assert.equal(await queue.edit('second', 'cancel'), true);
  queue = createDispatchQueue({ ...deps, previous });
  assert.deepEqual(queue.view().map(row => [row.operationId, row.position]), [['first', 1], ['third', 2]]);
  busy = false;
  await queue.tick();
  await queue.tick();
  assert.equal((await queue.enqueue(request('first'))).result, 'accepted');
  assert.deepEqual(delivered, ['first', 'third']);
  assert.deepEqual(routes, ['origin', 'origin']);
  assert.equal(previous.jobs.some(job => job.input), false);
});

test('recovery never replays an in-flight delivery whose receipt was interrupted', async () => {
  const queue = createDispatchQueue({ previous: { jobs: [{ operationId: 'one', status: 'sending' }] },
    save: async () => {}, deliver: async () => assert.fail('replayed') });
  await queue.tick();
  assert.equal(queue.view()[0].status, 'unknown');
});
