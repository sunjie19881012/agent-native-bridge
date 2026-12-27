import { createHash } from 'node:crypto';

const belongs = (left, right) => left.target === right.target && left.sessionId === right.sessionId;
const ownedDispatch = (job, owner) => job.source && belongs(job.source, owner)
  && job.notice?.operationId === job.operationId && !job.notice.roomId && !job.notice.desktopReturn
  && !job.notice.mainNotification && !job.notice.cageReturn;
const fingerprint = (target, input, source, notice) => createHash('sha256')
  .update(JSON.stringify([target, input, source?.target, source?.sessionId,
    notice?.reviewer, notice?.gitSummary, notice?.autoReadOnFinish])).digest('hex');
const resultFor = job => job.result ?? { result: 'queued', operationId: job.operationId };

export function createDispatchQueue({ previous, save, deliver, accepted, deliverCageReturn, checkNotification, wasRead, wasStopped, checkOrigin }) {
  const jobs = Array.isArray(previous?.jobs) ? previous.jobs.filter(job => job?.operationId) : [];
  for (const job of jobs) {
    if (job.status === 'sending') {
      job.status = 'unknown';
      job.result = { result: 'unknown', reason: 'dispatch_restarted', operationId: job.operationId };
      delete job.input;
    }
  }
  const active = new Map();
  const persist = () => save({ jobs: structuredClone(jobs) });

  // 只合并同一个收件会话连续积压的普通完成通知，遇到其他类型时保持原队列顺序。
  function* desktopBacklog(first) {
    const workspace = first.input.expectedWorkspace;
    for (const row of jobs.slice(jobs.indexOf(first))) {
      if (!belongs(first, row) || row.status !== 'queued') continue;
      if (!row.notice?.desktopReturn || !row.notice.receipt || row.input.expectedWorkspace !== workspace) break;
      yield row;
    }
  }

  async function checkOrigins(first) {
    const origins = new Map();
    for (const row of desktopBacklog(first)) {
      const receipt = row.notice.receipt;
      if (!receipt.originTurnId || origins.has(receipt.originTurnId) || wasRead?.(receipt)) continue;
      const state = await checkOrigin?.(row);
      origins.set(receipt.originTurnId, state);
      if (state === 'busy' || first.status !== 'queued') break;
    }
    return origins;
  }

  function desktopBatch(first, origins) {
    const batch = [];
    let prompt = '【合并派单回执】以下各轮均已完成。请一次汇报尚未处理的结果，已核对的内容不重复汇报。';
    for (const row of desktopBacklog(first)) {
      const receipt = row.notice.receipt;
      const origin = origins.get(receipt.originTurnId);
      const reason = origin === 'stopped' ? 'origin_stopped' : wasStopped?.(receipt) ? 'task_stopped' : null;
      if (reason || wasRead?.(receipt)) {
        row.status = 'done';
        row.result = { result: 'handled', operationId: row.operationId, ...(reason && { reason }) };
        delete row.input;
        continue;
      }
      // 核对期间可能发生撤单、调序、新回执入队或主会话读取，按最新队列重新选取。
      if (origin === 'busy' || receipt.originTurnId && !origins.has(receipt.originTurnId)) break;
      const block = '\n\n派单编号 ' + receipt.dispatchId + '\n' + row.input.prompt;
      if (batch.length && Buffer.byteLength(JSON.stringify(prompt + block)) > 96 * 1024) break;
      batch.push(row);
      prompt += block;
    }
    return { batch, prompt };
  }

  async function flushAccepted(job) {
    await accepted(job);
    job.status = 'done';
    delete job.input;
    delete job.source;
    await persist();
  }

  function run(job) {
    const key = job.target + ':' + job.sessionId;
    // Cancellation can arrive while enqueue is waiting for the initial save.
    // 落盘期间心跳可能先接手队首。入队方也要等本次投递结束，避免把已签收的消息报成排队。
    if (active.has(key)) return active.get(key);
    if (!['queued', 'accepted'].includes(job.status)) return;
    const pending = (async () => {
      if (job.status === 'accepted') return flushAccepted(job);
      if (job.notice?.cageReturn) {
        // Keep the original route on disk until auto-read has committed the
        // receipt. Cage reconciles an interrupted attempt by stable request ID.
        const outcome = await deliverCageReturn(job.notice.cageReturn);
        if (outcome?.result === 'queued') {
          if (job.waitReason === outcome.reason) return;
          job.waitReason = outcome.reason;
        } else {
          jobs.splice(jobs.indexOf(job), 1);
        }
        await persist();
        return;
      }
      let result;
      if (job.notice?.mainNotification) {
        // A status lookup is safe to repeat after a restart. Persist 'sending'
        // only at the boundary of a real write, and respect concurrent edits.
        result = await checkNotification(job);
        if (job.status !== 'queued' || result?.result === 'queued'
            || jobs.find(row => belongs(row, job) && row.status === 'queued') !== job) return;
      }
      let batch = [job];
      let outgoing = job;
      if (job.notice?.desktopReturn && job.notice.receipt) {
        const origins = await checkOrigins(job);
        if (job.status !== 'queued' || jobs.find(row => belongs(row, job) && row.status === 'queued') !== job) return;
        const group = desktopBatch(job, origins);
        batch = group.batch;
        if (!batch.length) return job.status === 'done' ? persist() : undefined;
        outgoing = batch[0];
        if (batch.length > 1) outgoing = { ...outgoing, input: { ...outgoing.input, prompt: group.prompt } };
      }
      if (!result) {
        for (const row of batch) row.status = 'sending';
        await persist();
        try {
          result = await deliver(outgoing);
        } catch {
          result = { result: 'unknown', reason: 'dispatch_receipt_unknown' };
        }
      }
      if (result?.result === 'not_sent' && ['queue_waiting_for_idle', 'state_changed_before_send', 'waiting_approval'].includes(result.reason)) {
        for (const row of batch) row.status = 'queued';
        await persist();
        return;
      }
      if (job.notice?.desktopReturn) {
        // 一次投递的所有成员一起落盘。进程中断时整组保持 unknown，不能单独重发。
        for (const row of batch) {
          row.result = { ...(result ?? { result: 'unknown' }), operationId: row.operationId };
          row.status = result?.result === 'accepted' ? 'done' : result?.result === 'not_sent' ? 'failed' : 'unknown';
          if (batch.length > 1) row.result.batchOperationId = outgoing.operationId;
          delete row.input;
        }
        await persist();
        return;
      }
      job.result = { ...(result ?? { result: 'unknown' }), operationId: job.operationId };
      job.status = result?.result === 'accepted' ? 'accepted' : result?.result === 'not_sent' ? 'failed' : 'unknown';
      if (job.status !== 'accepted') delete job.input;
      await persist();
      if (job.status === 'accepted') await flushAccepted(job);
    })().finally(() => active.delete(key));
    active.set(key, pending);
    return pending;
  }

  return {
    desktopResult(operationId) {
      const job = jobs.find(row => row.operationId === operationId && row.notice?.desktopReturn);
      return job && resultFor(job);
    },
    async enqueue({ target, input, source, notice, recallAttempt }) {
      const signature = fingerprint(target, input, source, notice);
      const prior = jobs.find(row => row.operationId === input.operationId);
      if (prior) {
        if (prior.signature !== signature) return { result: 'not_sent', reason: 'operation_id_conflict' };
        if (notice?.roomId && Number.isSafeInteger(recallAttempt) && recallAttempt > (prior.recallAttempt ?? 0)
            && ['done', 'failed', 'unknown', 'cancelled'].includes(prior.status)) {
          prior.recallAttempt = recallAttempt;
          Object.assign(prior, { input, source, notice, status: 'queued', result: undefined });
          // Move the retry to the tail so it cannot jump ahead of accepted work.
          jobs.splice(jobs.indexOf(prior), 1);
          jobs.push(prior);
          await persist();
        }
        // 只有明确未投递的额度或通道拒绝，才允许发起方用原编号和原内容显式重试。
        if (target !== 'cage-claude' || prior.status !== 'failed' || prior.result?.result !== 'not_sent'
            || !['cage_rate_limit_exceeded', 'bridge_not_ready'].includes(prior.result.reason)) return resultFor(prior);
      }
      if (jobs.filter(row => ['queued', 'sending', 'accepted'].includes(row.status)).length >= 250) {
        return { result: 'not_sent', reason: 'dispatch_queue_full' };
      }
      if (prior) jobs.splice(jobs.indexOf(prior), 1);
      const job = { target, sessionId: input.sessionId, operationId: input.operationId, signature, input, source, notice,
        ...(notice?.roomId && Number.isSafeInteger(recallAttempt) && { recallAttempt }), status: 'queued' };
      const wait = jobs.some(row => belongs(row, job) && ['queued', 'sending', 'accepted'].includes(row.status));
      jobs.push(job);
      await persist();
      if (!wait && !notice?.cageReturn) await run(job);
      return resultFor(job);
    },
    async tick({ discussionsOnly = false, returnsOnly = false, includeNotifications = false } = {}) {
      const next = new Map();
      for (const job of jobs) {
        if (!['queued', 'accepted'].includes(job.status)) continue;
        const key = job.target + ':' + job.sessionId;
        if (!next.has(key)) next.set(key, job);
      }
      const ready = [...next.values()].filter(job => (!discussionsOnly || job.notice?.roomId || includeNotifications && job.notice?.mainNotification)
        && (!returnsOnly || job.notice?.cageReturn));
      await Promise.allSettled(ready.map(run));
    },
    async edit(operationId, action, owner) {
      const index = jobs.findIndex(job => job.operationId === operationId && job.status === 'queued');
      if (index < 0) return false;
      const job = jobs[index];
      if (owner && (action !== 'cancel' || !ownedDispatch(job, owner))) return false;
      if (job.notice?.cageReturn) return false;
      if (action === 'cancel') {
        job.status = 'cancelled';
        job.result = { result: 'not_sent', reason: 'queue_cancelled', operationId };
        delete job.input;
      } else {
        const matching = jobs.filter(row => belongs(row, job) && row.status === 'queued');
        const other = jobs.indexOf(matching[matching.indexOf(job) + (action === 'up' ? -1 : 1)]);
        if (other < 0 || jobs[other].notice?.cageReturn) return false;
        [jobs[index], jobs[other]] = [jobs[other], jobs[index]];
      }
      await persist();
      return true;
    },
    view(owner) {
      const positions = new Map();
      const totals = new Map();
      for (const job of jobs) {
        if (job.status !== 'queued') continue;
        const key = job.target + ':' + job.sessionId;
        totals.set(key, (totals.get(key) ?? 0) + 1);
      }
      const rows = jobs.filter(row => ['queued', 'sending', 'unknown', 'failed'].includes(row.status)).map(job => {
        const { target, sessionId, operationId, status } = job;
        const key = target + ':' + sessionId;
        let position;
        if (status === 'queued') {
          position = (positions.get(key) ?? 0) + 1;
          positions.set(key, position);
        }
        if (owner && (!ownedDispatch(job, owner) || !['queued', 'sending'].includes(status))) return null;
        const receipt = job.notice?.cageReturn;
        return { target, sessionId, operationId, status, position, reason: job.result?.reason,
          ...(job.notice?.mainNotification && { notificationFrom: job.notice.mainNotification.key }),
          ...(receipt && { returnFor: receipt.sessionKey, total: totals.get(key), waitReason: job.waitReason }) };
      });
      return rows.filter(Boolean);
    },
    async close() { await Promise.allSettled(active.values()); }
  };
}
