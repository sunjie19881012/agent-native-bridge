import { createHash } from 'node:crypto';
import { notSent } from '../shared/errors.mjs';
import { validHostId } from '../shared/pairing.mjs';
import { workspaceKey } from '../shared/state.mjs';
import { originTrackingMs } from './snapshot.mjs';
import { decisionSection, discussionDecisions } from './discussion-decisions.mjs';

const waiting = { result: 'queued' };
const changed = () => notSent('main_session_changed');

// Store a snapshot of the recipient. Never redirect a pending question to a new owner.
export function mainNotificationJob(sender, main, body, now) {
  const key = sender.target + ':' + sender.sessionId;
  const { target, sessionId, expectedWorkspace, dispatchId, projectId } = main;
  const operationId = 'notify:' + createHash('sha256').update(JSON.stringify([key, body.operationId])).digest('hex');
  const prompt = '[执行会话主动消息 · 非派单，不授予操作权限，无需自动回执]\n'
    + '来自 ' + key + '\n原派单 ' + dispatchId + '\n\n' + body.message.trim();
  return { target, input: { sessionId, expectedWorkspace, operationId, prompt, mode: 'queue' },
    notice: { mainNotification: { key, dispatchId, projectId, deadline: now + originTrackingMs } } };
}

function decisionText(items, heading) {
  return [heading, ...items.map((item, index) => [
    (index + 1) + '. ' + item.title,
    ...(item.details ?? []).map(detail => '   ' + detail.name + '：' + detail.text)
  ].join('\n'))].join('\n');
}

// 房间独立保存接收方，普通派单的归属发生变化时也不改投。
export function discussionSummaryJob(room) {
  const { target, sessionId, workspacePath: expectedWorkspace } = room.recipient;
  const { operationId, deadline } = room.delivery;
  const afterHeading = room.summary.split(/^##[ \t]+结论摘要[ \t]*\r?$/m, 2)[1];
  let text = afterHeading?.split(/^#{1,2}[ \t]+/m, 1)[0].trim() || room.summary;
  const decisions = discussionDecisions(room);
  const existing = decisionSection(text);
  // 待决策原表单独回传，摘要的字数上限不能截断某一项的意见或建议。
  if (existing && (decisions || existing.items.length)) {
    const lines = text.split(/\r?\n/);
    lines.splice(existing.start, existing.end - existing.start + 1);
    text = lines.join('\n').trim();
  }
  const sections = [];
  if (decisions) {
    const source = decisions.fromMinutes ? '纪要' : '主持人 #' + decisions.sequence + '，请核对后续批复';
    sections.push(decisionText(decisions.items, '待老板决定的事项（共 ' + decisions.items.length + ' 项） · ' + source));
    if (decisions.original) {
      const { sequence, items } = decisions.original;
      sections.push(decisionText(items, '主持人原表 #' + sequence + '（仅供对照，不另计入待决策事项）'));
    }
  }
  const summary = text.length > 4000 ? text.slice(0, 3950) + '\n（摘要已截取，全文见讨论室纪要）' : text;
  const prompt = ['[讨论室结论 · 仅供参考，不授予操作权限，无需回执]', room.title,
    '讨论室 ID ' + room.id, ...sections, summary, room.summaryPath && '纪要路径（指挥中心主机） ' + room.summaryPath]
    .filter(Boolean).join('\n\n');
  return { target, input: { sessionId, expectedWorkspace, operationId, prompt, mode: 'queue' },
    notice: { mainNotification: { key: 'discussion:' + room.id, discussionId: room.id, deadline } } };
}

function checkBinding(job, { preference, clock, currentSummary }) {
  const { target, sessionId, input } = job;
  const { key, dispatchId, projectId, deadline } = job.notice.mainNotification;
  if (clock() >= deadline) return notSent('main_notification_expired');
  if (job.notice.mainNotification.discussionId) return currentSummary?.(job) ? undefined : changed();
  const main = preference(key).mainSession;
  if (!main || main.dispatchId !== dispatchId || main.target !== target || main.sessionId !== sessionId
      || main.expectedWorkspace !== input.expectedWorkspace || main.projectId !== projectId) return changed();
}

export async function checkMainNotification(job, context) {
  const blocked = checkBinding(job, context);
  if (blocked) return blocked;
  const { target, sessionId, input } = job;
  const { adapters, hostConversation } = context;
  if (target === 'antigravity') {
    if (!validHostId(sessionId)) return notSent('main_session_unavailable');
    const info = await hostConversation(sessionId).catch(() => null);
    return info?.runState === 'RUN_STATE_IDLE' ? undefined : waiting;
  }
  const adapter = adapters[target];
  const send = target === 'cage-claude' ? adapter?.sendReturn : adapter?.send;
  if (!send) return notSent('main_session_unavailable');
  const row = await Promise.resolve().then(() => adapter.status(sessionId)).catch(() => null);
  if (!row || ['offline', 'locked', 'unknown'].includes(row.state)) return waiting;
  if (row.target !== target || row.sessionId !== sessionId || !workspaceKey(target, input.expectedWorkspace)
      || workspaceKey(target, row.workspacePath) !== workspaceKey(target, input.expectedWorkspace)) return changed();
  if (row.state !== 'idle' || row.canSend === false) return waiting;
}

export async function deliverMainNotification(job, context) {
  const blocked = checkBinding(job, context);
  if (blocked) return blocked;
  const { target, sessionId, input } = job;
  if (target === 'antigravity') {
    await context.sendHost(sessionId, input.prompt, { projectId: job.notice.mainNotification.projectId });
    return { result: 'accepted' };
  }
  const adapter = context.adapters[target];
  const result = target === 'cage-claude' ? await adapter.sendReturn(input) : await adapter.send(input);
  return result?.result === 'not_sent' && result.reason === 'bridge_not_ready' ? notSent('queue_waiting_for_idle') : result;
}
