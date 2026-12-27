import assert from 'node:assert/strict';
import test from 'node:test';
import { createDispatchQueue } from '../src/sidecar/dispatch-queue.mjs';

test('首次入队落盘期间撤单也不会发送', async () => {
  const owner = { target: 'win-codex', sessionId: 'source' };
  let sends = 0;
  const queue = createDispatchQueue({ save: async () => {}, deliver: () => { sends++; } });
  const pending = queue.enqueue({ target: 'win-dsh', source: owner, notice: { operationId: 'early' },
    input: { sessionId: 'dsh', operationId: 'early', prompt: 'test' } });
  assert.equal(await queue.edit('early', 'cancel', owner), true);
  assert.equal((await pending).reason, 'queue_cancelled');
  await queue.tick();
  assert.equal(sends, 0);
});

test('主会话忙时连续完成的回执重启后消除已读、合并未读，保留单独通知和工作区边界', async () => {
  let previous, busy = true;
  const sent = [];
  const deps = {
    save(value) { previous = value; },
    wasRead: receipt => !busy && receipt.key === 'a',
    async deliver(job) {
      if (busy) return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
      sent.push(job.input.prompt);
      return { result: 'accepted' };
    }
  };
  let queue = createDispatchQueue(deps);
  for (const key of ['a', 'b', 'c', 'approval', 'd', 'e']) {
    const receipt = { key, dispatchId: 'dispatch-' + key, turnId: 'turn-' + key };
    await queue.enqueue({ target: 'win-codex', input: { sessionId: 'main', operationId: key,
      expectedWorkspace: key === 'e' ? 'E:/other' : 'E:/main', prompt: '正文-' + key + ' turn-' + key },
      notice: { desktopReturn: true, ...(key !== 'approval' && { receipt }) } });
  }
  await queue.tick();
  busy = false;
  queue = createDispatchQueue({ ...deps, previous });
  for (let i = 0; i < 6; i++) await queue.tick();
  assert.equal(sent.length, 4);
  assert.match(sent[0], /dispatch-b.*正文-b turn-b.*dispatch-c.*正文-c turn-c/s);
  assert.deepEqual(sent.slice(1), ['正文-approval turn-approval', '正文-d turn-d', '正文-e turn-e']);
  assert.equal(queue.desktopResult('a').result, 'handled');
  assert.equal(queue.desktopResult('c').batchOperationId, 'b');
  assert.ok(previous.jobs.every(job => job.status === 'done' && !job.input));
  await createDispatchQueue({ ...deps, previous }).tick();
  assert.equal(sent.length, 4);
});

test('同一收件会话按发起轮次核对停工，混合积压时只唤醒一次，旧任务不影响新派单', async () => {
  const sent = [], checked = [];
  const queue = createDispatchQueue({ save: async () => {}, checkOrigin: async job => {
    const { originTurnId } = job.notice.receipt;
    checked.push(originTurnId);
    if (originTurnId === 'stopped') return 'stopped';
  }, deliver: async job => { sent.push(job.input.prompt); return { result: 'accepted' }; } });
  await Promise.all(['a', 'stopped', 'b', 'b'].map((originTurnId, i) => queue.enqueue({ target: 'win-codex',
    input: { sessionId: 'main', operationId: String(i), expectedWorkspace: 'C:/main', prompt: '答复' + i },
    notice: { desktopReturn: true, receipt: { originTurnId, dispatchId: 'task-' + i, turnId: 'work-' + i } } })));
  await queue.tick();
  assert.deepEqual(checked, ['a', 'stopped', 'b']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /答复0.*答复2.*答复3/s);
  assert.doesNotMatch(sent[0], /答复1/);
  assert.equal(queue.desktopResult('1').reason, 'origin_stopped');
});

test('等待核对主会话时仍可撤回普通回执，不得投递或改写撤单结果', async () => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let sends = 0;
  const queue = createDispatchQueue({ save: async () => {}, checkOrigin: () => { started.resolve(); return pending.promise; },
    deliver: async () => { sends++; } });
  const result = queue.enqueue({ target: 'win-codex', input: { sessionId: 'main', operationId: 'early', prompt: 'test' },
    notice: { desktopReturn: true, receipt: { originTurnId: 'original' } } });
  await started.promise;
  assert.equal(await queue.edit('early', 'cancel'), true);
  pending.resolve();
  assert.equal((await result).reason, 'queue_cancelled');
  assert.equal(sends, 0);
});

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
