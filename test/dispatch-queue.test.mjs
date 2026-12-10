import assert from 'node:assert/strict';
import test from 'node:test';
import { createDispatchQueue } from '../src/sidecar/dispatch-queue.mjs';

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
