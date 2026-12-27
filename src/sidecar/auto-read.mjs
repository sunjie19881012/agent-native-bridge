import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { publicMessage, redact } from '../shared/conversation.mjs';
import { matchesWorkspace } from '../shared/creation.mjs';
import { validHostId } from '../shared/pairing.mjs';
import { antigravityTarget, codexTargets, dshTargets } from '../shared/targets.mjs';
import { originTrackingMs } from './snapshot.mjs';
import { workspaceKey } from '../shared/state.mjs';
export { validHostId };

const cooldownMs = 30_000;
export const priorCageQuotaError = '已达到 Cage 的 5 小时派单上限，请核对原会话';
export const cageUnknownPrefix = 'Cage 回推回执未知，请按 ';
export const cageReturnOperation = (target, key) => 'autoread:' + target + ':' + createHash('sha256').update(key).digest('hex');
const cageRetryReasons = new Set(['queue_waiting_for_idle', 'waiting_approval', 'bridge_not_ready', 'CAGE_LOCKED', 'CAGE_UNAVAILABLE']);
const cageErrors = {
  queue_waiting_for_idle: '克小姐正在处理其他任务',
  waiting_approval: '克小姐在等待 Cage 网页审批',
  bridge_not_ready: '克小姐会话的审批通道尚未就绪',
  cage_rate_limit_exceeded: '已达到 Cage 的 5 小时派单上限',
  CAGE_KILL_SWITCH_ACTIVE: 'Cage 派单停用开关已开启',
  CAGE_KILL_SWITCH_UNAVAILABLE: '无法确认 Cage 派单停用开关状态',
  CAGE_LOCKED: 'Cage 等待解锁',
  CAGE_UNAVAILABLE: 'Cage 连接不可用',
  CAGE_FORBIDDEN: '目标会话无权接收回推',
  CAGE_AUTH_FAILED: 'Cage 桥接凭据不可用'
};
export const cageAutoReadSources = [...codexTargets, ...dshTargets, antigravityTarget];
const receiptLimit = event => event.target.endsWith('-dsh') ? 6000 : 4000;
const terminalLabels = { completed: '已完成', failed: '执行失败', interrupted: '已中断' };
export function sendHostMessage(conversationId, message, { projectId, env = process.env, exec = execFile } = {}) {
  if (!validHostId(conversationId) || (projectId !== undefined && !validHostId(projectId))) {
    return Promise.reject(new Error('Invalid Antigravity destination'));
  }
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE;
  const childEnv = { ...env };
  if (projectId) childEnv.ANTIGRAVITY_PROJECT_ID = projectId;
  const args = [...(exe ? ['agentapi'] : []), 'send-message', conversationId, message];
  return new Promise((resolve, reject) => {
    exec(exe || 'agentapi', args, {
      env: childEnv, windowsHide: true, timeout: 30_000, encoding: 'utf8'
    }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const result = stdout?.trim() ? JSON.parse(stdout) : {};
        if (result?.ok === false || result?.error) throw new Error('Antigravity rejected the message');
        resolve();
      } catch { reject(new Error('Invalid Antigravity send-message response')); }
    });
  });
}

function clip(text, limit) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

function field(value, limit) {
  return clip(redact(String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ')), limit);
}

function reference(event) {
  return [
    'target: ' + field(event.target, 40), 'sessionId: ' + field(event.sessionId, 200),
    'title: ' + field(event.title, 160), 'expectedWorkspace: ' + field(event.workspacePath, 1800),
    'turnId: ' + field(event.turnId, 200)
  ].join('\n');
}

function approvalMessage(event) {
  if (event.kind === 'approval_timeout') return '【Cage 网页审批等待超时】\n' + reference(event)
    + '\n本轮自动跟进已停止。请在 Cage 网页查看并处理审批。';
  if (event.target === 'cage-claude') return '【Cage 网页等待审批】\n' + reference(event)
    + '\n请提醒老板在 Cage 网页处理本轮审批，处理前暂停派发。';
  return '【原会话等待审批】\n' + reference(event)
    + '\n请提醒老板到原窗口确认。当前轮次需要人工审批，请停止后续派发。';
}

const verificationFailure = /^核验失败、未执行(?:[\s。；，：:！!]|$)/;

function terminalMessage(event, messages) {
  const final = messages.findLast(message => message.role === 'assistant' && message.phase === 'final_answer');
  const verificationFailed = verificationFailure.test(final?.text.trimStart() ?? '');
  const introduction = [
    '【本次派单回执】' + (verificationFailed ? '核验失败、未执行'
      : event.reason === 'antigravity_start_unconfirmed' ? 'Antigravity 未确认开始，投递失败'
        : event.reason === 'antigravity_start_not_verified' ? '无法核对 Antigravity 后台会话，请先检查原会话'
        : event.reason === 'antigravity_prompt_rejected' ? 'Antigravity 拒绝派单' : terminalLabels[event.kind]),
    reference(event),
    verificationFailed ? '请核对本次派单的身份校验状态，再决定如何继续。'
      : '请核对本次派单结果并向老板汇报。需要继续派单时可以直接派。',
    ...(messages.length ? [] : ['本轮暂无公开问答，请在原会话核对。'])
  ].join('\n');
  const summary = messages.map(message => {
    const text = message.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
    return (message.role === 'user' ? '用户' : '会话回复') + '：\n' + text;
  }).join('\n\n');
  return clip(summary ? introduction + '\n\n' + summary : introduction, receiptLimit(event));
}

function readPublicTurn(page, event) {
  if (!Array.isArray(page?.messages)
      || (page.target !== undefined && page.target !== event.target)
      || (page.sessionId !== undefined && page.sessionId !== event.sessionId)
      || (page.workspacePath !== undefined && !matchesWorkspace(event.target, page.workspacePath, event.workspacePath))) {
    throw new Error('Native conversation identity changed');
  }
  return page.messages.filter(row => row?.turnId === event.turnId).map(row => {
    if (row.role === 'user') return publicMessage({ turnId: row.turnId,
      item: { type: 'userMessage', content: [{ type: 'text', text: row.text }] } });
    if (row.role === 'assistant') return publicMessage({ turnId: row.turnId,
      item: { type: 'agentMessage', phase: row.phase ?? 'final_answer', text: row.text,
        truncated: !row.phase || row.truncated === true || row.offset > 0 } });
    return null;
  }).filter(Boolean);
}

// 只有能核对到完整最终答复的普通成功回执，才能合并或按主会话的读取记录消除。
export function desktopReceiptKey(source, page, message) {
  if (!source?.dispatchId || !source.expectedWorkspace || !page.workspacePath || !message?.turnId
      || message.role !== 'assistant' || message.phase !== 'final_answer' || message.truncated || message.offset
      || typeof message.text !== 'string' || !message.text.trim()) return null;
  const origin = workspaceKey(source.target, source.expectedWorkspace);
  const destination = workspaceKey(page.target, page.workspacePath);
  if (!origin || !destination) return null;
  const identity = [source.target, source.sessionId, origin, source.dispatchId,
    page.target, page.sessionId, destination, message.turnId, message.text];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

const decisionHeading = /^【?(?:待决策|待拍板|待审批|待授权|待确认|需要确认|请示)(?:事项|问题|清单)?(?:[：:】·]|$)/;
const decisionRequest = /^(?:待|需要?|请|等待?|交由|留给|由)(?:老板|用户|您|你|人工)(?:来)?(?:决策|决定|拍板|选择|裁定|确认|批准|审批|授权|回复|答复|定夺|介入|输入)/;
const directRequest = /^(?:请(?:确认|批准|授权|选择|决定|拍板|指示)|是否(?:同意|批准|允许)|需要(?:批准|授权))/;

// 原生审批单独投递。已完成的答复只识别直接请示，方案分支、引用和代码示例不算。
function requestsDecision(answer) {
  const lines = answer.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, '').split(/\r?\n/);
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    const plain = line.replace(/[*_~]/g, '').trim().replace(/^(?:#+|[-+•]|\d+[.、])\s*/, '');
    if (/^(?:(?:approval|decision|confirmation) (?:required|needed)|please (?:confirm|approve|choose))\b/i.test(plain)) return true;
    const text = plain.replace(/[ \t]/g, '');
    if (decisionHeading.test(text)) return true;
    for (const sentence of text.split(/[。！？；]/)) {
      for (const clause of sentence.split(/[，,]/)) {
        if (/^(?:若|如果|如需|假如|一旦|后续|将来|届时|到时|未来|当.+时)/.test(clause)) break;
        const request = clause.replace(/^(?:我|这里|当前|现在|本次|正在|下一步|目前)?(?:仍|还)?/, '');
        if (decisionRequest.test(request) || directRequest.test(request)) return true;
      }
    }
  }
  return false;
}

function ordinaryReceipt(event, final) {
  const key = desktopReceiptKey(event.source, event, final);
  if (!key) return;
  return { key, sessionKey: event.target + ':' + event.sessionId, dispatchId: event.source.dispatchId, turnId: event.turnId,
    ...(event.source.originTurnId && { originTurnId: event.source.originTurnId }) };
}

function confirmedFullStop(request, answer) {
  if (!request || request.truncated || request.operationId || request.offset || answer?.role !== 'assistant'
      || answer.phase !== 'final_answer' || answer.truncated || answer.offset) return false;
  const command = request.text.trim().replace(/[ \t]/g, '').replace(/[吧。！!]+$/, '');
  const clauses = command.replace(/^(?:算了|好了)[，,。]/, '').split(/[，,。]/);
  const last = clauses.at(-1).replace(/^(?:请|先)/, '');
  const all = /^(?:全部|全都|都|所有(?:的)?(?:任务|工作))(?:先)?停(?:掉|下|止|工)?$/.test(last)
    || /^停(?:止|掉|下)(?:所有|全部)(?:的)?(?:任务|工作|活儿?)$/.test(last);
  const includingOwner = /^(?:你|你这边|你手上)(?:的任务|的工作|的)?也(?:都|全部)?停(?:掉|下|止|工)?$/.test(last)
    && clauses.slice(0, -1).some(part => /^停(?:止|掉|下)[\p{L}\d]{1,24}(?:全部|所有)(?:的)?(?:任务|工作|活儿?)$/u.test(part));
  if (!(all && clauses.length === 1) && !includingOwner) return false;
  const confirmation = answer.text.trim().replace(/[ \t*_]/g, '').replace(/^老板[，,]/, '');
  return /^(?:已(?:经)?)?(?:全部|全都|都|所有(?:任务|工作))(?:已(?:经)?)?停(?:止|下|掉|工)(?:了)?(?:[。！!\n]|$)/.test(confirmation);
}

// 只认派单所在轮次最后一条用户指令和随后的明确停工确认。单个成员暂停、引用或问句不关闭整轮。
export async function checkReceiptOrigin(adapter, { target, sessionId, input, notice }) {
  const turnId = notice.receipt.originTurnId;
  if (!turnId || !codexTargets.includes(target)) return;
  const matches = row => row?.target === target && row.sessionId === sessionId
    && matchesWorkspace(target, row.workspacePath, input.expectedWorkspace);
  try {
    const row = await adapter.status(sessionId, { historyTurnId: turnId });
    if (!matches(row)) return;
    const turn = [row.latestTurn, row.historicalTurn].find(item => item?.id === turnId);
    if (turn?.status === 'interrupted') return 'stopped';
    if (row.state === 'active' || row.state === 'waiting_approval') return 'busy';
    if (turn?.status !== 'completed') return;
    const page = await adapter.read(sessionId, { turnId, limit: 8, maxChars: 4000 });
    if (!matches(page)) return;
    const messages = page.messages.filter(m => m.turnId === turnId);
    if (confirmedFullStop(messages.findLast(m => m.role === 'user'), messages.at(-1))) return 'stopped';
  } catch { /* 无法确认停工时保留原回执，仍由发送端核对会话和工作区。 */ }
}

const deliveredTags = preference => Array.isArray(preference.returnHistory) ? preference.returnHistory : [];

export function createAutoRead({
  getPreference, updatePreference, read, sendMessage, sendCage, cageQueue, sendModerator, sendDesktop, allowHost, approvalPending,
  markRead, complete, clock, timers, paused, desktopResult, wasStopped
}) {
  const jobs = new Map();
  const quotaTimers = new Map();
  let stopped = false;
  let quotaRevision = 0;

  async function record(job, notice, unknown = false) {
    await updatePreference(job.sessionKey, preference => {
      const unknownReturns = { ...preference.unknownReturns };
      delete unknownReturns[job.key];
      if (unknown) unknownReturns[job.key] = job.event;
      return {
        ...preference, returnError: notice,
        returnHistory: unknown ? deliveredTags(preference) : [...deliveredTags(preference).slice(-127), job.key],
        unknownReturns: Object.fromEntries(Object.entries(unknownReturns).slice(-128))
      };
    });
    if (!job.approval) await complete?.(job.event);
  }

  function report(job, message) {
    return updatePreference(job.sessionKey, preference => ({ ...preference, returnError: message }));
  }

  function retry(job, message) {
    if (job.event.source.target === 'cage-claude') {
      return { result: 'queued', reason: message === cageErrors.queue_waiting_for_idle ? undefined : message };
    }
    if (!stopped && clock() < job.deadline) {
      job.timer = timers.setTimeout(() => {
        job.timer = undefined;
        wake(job);
      }, Math.min(cooldownMs, job.deadline - clock()));
      return report(job, message + '，30 秒后重新检查');
    }
    return record(job, '回推已过期，请在原会话查看');
  }

  async function deliver(job) {
    const { event, approval } = job;
    const { source } = event;
    if (clock() >= job.deadline) return record(job, '回推已过期，请在原会话查看');
    if (approval && event.kind === 'waiting_approval' && approvalPending && !approvalPending(event)) return;
    if (deliveredTags(getPreference(job.sessionKey)).includes(job.key)) {
      if (!approval) await complete?.(event);
      return;
    }
    const desktop = dshTargets.includes(source.target) || codexTargets.includes(source.target);
    const desktopId = desktop && 'desktop-return-' + createHash('sha256').update(job.key).digest('hex');
    const prior = desktopId && desktopResult?.(desktopId);
    if (prior) {
      if (prior.result === 'queued') return retry(job, '主会话忙，回推正在排队');
      if (!['accepted', 'handled'].includes(prior.result)) return record(job, '回推未确认，请查看主会话和派单队列');
      await record(job, null);
      if (!approval && !stopped) await markRead?.(event);
      return;
    }
    let messages = [];
    if (!approval) {
      try {
        const seen = new Set();
        const maxChars = desktop ? (dshTargets.includes(event.target) ? 50_000 : 24_000) : receiptLimit(event);
        let cursor;
        for (let scan = 0; scan < 4; scan++) {
          const page = await read(event.target, event.sessionId, { limit: 20, maxChars, turnId: event.turnId, ...(cursor && { cursor }) });
          messages = readPublicTurn(page, event);
          cursor = page.nextCursor;
          if (messages.length || !cursor || seen.has(cursor)) break;
          seen.add(cursor);
        }
      }
      catch { return retry(job, '自动读取公开问答失败'); }
    }
    if (approval && event.kind === 'waiting_approval' && approvalPending && !approvalPending(event)) return;
    if (stopped || paused()) return { result: 'queued' };
    // Codex 和 DSH 都可能把中途进度标成最终答复。只能核对最后一条，不能回退到已读的进度。
    const final = messages.findLast(m => m.role === 'assistant' && m.phase === 'final_answer');
    const ordinary = event.kind === 'completed' && !event.reason && final && !final.truncated
      && !verificationFailure.test(final.text.trimStart()) && !requestsDecision(final.text);
    if (ordinary && wasStopped?.(job.sessionKey, source.dispatchId, event.turnId)) {
      await record(job, null);
      await markRead?.(event);
      return;
    }
    const receipt = desktop && ordinary ? ordinaryReceipt(event, final) : undefined;
    const prompt = approval ? approvalMessage(event) : terminalMessage(event, desktop && final && messages.length > 1
      ? [final] : messages);
    if (desktop) {
      const result = await sendDesktop(source, prompt.slice(0, 128_000), desktopId, receipt);
      if (result?.result === 'queued') return retry(job, '主会话忙，回推正在排队');
      if (!['accepted', 'handled'].includes(result?.result)) return record(job, '回推未确认，请查看主会话和派单队列');
      await record(job, null);
    } else if (source.target === 'discussion-moderator') {
      const id = 'e8-return-' + createHash('sha256').update(job.key).digest('hex');
      const result = await sendModerator(source, prompt.slice(0, 128_000), id);
      if (result?.result === 'queued') return retry(job, '主持人正在处理其他消息');
      if (result?.result !== 'accepted') return record(job, '主持人回推失败，请核对原会话');
      await record(job, null);
    } else if (source.target === 'antigravity') {
      if (allowHost && !allowHost()) return retry(job, '吉米尼暂时离线');
      if (!validHostId(source.sessionId)) return record(job, '发起对话无法接收回推，请在原会话查看');
      // The host API does not accept idempotency keys. Save the attempt before
      // sending so an interrupted or unknown response cannot resend the result.
      await record(job, '回推吉米尼的回执未知，请在原对话核对');
      if (stopped) return;
      try { await sendMessage(source.sessionId, prompt, { projectId: validHostId(source.projectId) ? source.projectId : undefined }); }
      catch { return; }
      await report(job, null);
    } else {
      const operationId = cageReturnOperation(event.target, job.key);
      const startingQuotaRevision = quotaRevision;
      let result;
      try { result = await sendCage({ sessionId: source.sessionId, expectedWorkspace: source.expectedWorkspace,
        mode: 'queue', operationId, prompt }); }
      catch (error) {
        // The Cage adapter reports an uncertain write as an unknown receipt.
        // A thrown transient error occurred before the write was submitted.
        if (cageRetryReasons.has(error?.code)) return retry(job, cageErrors[error.code]);
        return record(job, (cageErrors[error?.code] ?? 'Cage 回推失败') + '，请核对原会话');
      }
      if (result?.result !== 'accepted') {
        if (result?.reason === 'cage_rate_limit_exceeded') {
          const delay = startingQuotaRevision !== quotaRevision ? 0 : Number.isFinite(result.retryAtMs)
            ? Math.max(250, result.retryAtMs - clock()) : cooldownMs;
          if (!stopped) quotaTimers.set(job.key, timers.setTimeout(() => {
            quotaTimers.delete(job.key);
            void cageQueue.tick({ returnsOnly: true });
          }, Math.min(delay, Math.max(0, job.deadline - clock()))));
          return { result: 'queued', reason: '等待额度恢复' };
        }
        if (cageRetryReasons.has(result?.reason)) return retry(job, cageErrors[result.reason]);
        if (result?.result === 'unknown') return record(job,
          cageUnknownPrefix + operationId + ' 核对，也可刷新后再次核对', true);
        return record(job, (cageErrors[result?.reason] ?? cageErrors[result?.code] ?? 'Cage 未接收回推') + '，请核对原会话');
      }
      await record(job, null);
    }
    if (!approval && !stopped) await markRead?.(event);
  }

  function run(job) {
    if (stopped || paused() || job.pending || job.timer !== undefined) return;
    job.pending = deliver(job).catch(() => report(job, '回推状态保存失败').catch(() => {})).finally(() => {
      job.pending = undefined;
      if (job.wakeWhenIdle) {
        job.wakeWhenIdle = false;
        run(job);
      } else if (job.timer === undefined && !paused()) jobs.delete(job.key);
    });
  }

  function wake(job) {
    if (job.pending) job.wakeWhenIdle = true;
    else run(job);
  }

  return {
    async deliverCageReturn(job) {
      if (stopped || paused() || !sendCage || quotaTimers.has(job.key)) {
        return { result: 'queued', reason: quotaTimers.has(job.key) ? '等待额度恢复' : undefined };
      }
      if (!job.retryUnknown && getPreference(job.sessionKey).unknownReturns?.[job.key]) return;
      try { return await deliver(job); }
      catch { return { result: 'queued', reason: '回推状态保存失败，等待重新核对' }; }
    },
    offer(events, retryUnknown = false) {
      for (const event of events) {
        const { source } = event;
        if (!source?.returnEnabled || !event.turnId || !event.workspacePath) continue;
        if (source.target === 'cage-claude' && (!sendCage || !cageAutoReadSources.includes(event.target))) continue;
        const desktop = dshTargets.includes(source.target) || codexTargets.includes(source.target);
        if (!desktop && !['cage-claude', 'antigravity', 'discussion-moderator'].includes(source.target)
            || desktop && !sendDesktop
            || source.target === 'discussion-moderator' && !sendModerator) continue;
        const sessionKey = event.target + ':' + event.sessionId;
        const approval = event.kind === 'waiting_approval' || event.kind === 'approval_timeout';
        const key = JSON.stringify([sessionKey, source.dispatchId, event.turnId, approval ? event.kind : 'terminal']);
        if (jobs.has(key)) continue;
        if (!retryUnknown && getPreference(sessionKey).unknownReturns?.[key]) continue;
        if (deliveredTags(getPreference(sessionKey)).includes(key)) {
          if (!approval) void Promise.resolve().then(() => complete?.(event)).catch(() => {});
          continue;
        }
        const job = { event, sessionKey, key, approval, deadline: (source.acceptedAt ?? clock()) + originTrackingMs };
        if (source.target === 'cage-claude') {
          // Reserve the FIFO slot before reading the public turn. Different
          // agents can finish reading in a different order than they replied.
          const operationId = cageReturnOperation(event.target, key);
          void cageQueue.enqueue({ target: source.target,
            input: { sessionId: source.sessionId, expectedWorkspace: source.expectedWorkspace, operationId },
            notice: { cageReturn: { ...job, retryUnknown } }
          }).then(result => {
            if (result.result === 'not_sent') return report(job, '回推未能入队，等待重新核对');
          }).catch(() => report(job, '回推队列保存失败').catch(() => {}));
          continue;
        }
        jobs.set(key, job);
        run(job);
      }
      if (retryUnknown && events.length) void cageQueue.tick({ returnsOnly: true });
    },
    resume() { for (const job of jobs.values()) run(job); },
    resetCageQuota() {
      quotaRevision++;
      if (quotaTimers.size) {
        for (const timer of quotaTimers.values()) timers.clearTimeout(timer);
        quotaTimers.clear();
        void cageQueue.tick({ returnsOnly: true });
      }
    },
    stop() {
      stopped = true;
      for (const timer of quotaTimers.values()) timers.clearTimeout(timer);
      quotaTimers.clear();
      const pending = [];
      for (const job of jobs.values()) {
        if (job.timer !== undefined) timers.clearTimeout(job.timer);
        if (job.pending) pending.push(job.pending);
      }
      jobs.clear();
      return Promise.allSettled(pending);
    }
  };
}
