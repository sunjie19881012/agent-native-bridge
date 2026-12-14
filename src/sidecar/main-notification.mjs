import { createHash } from 'node:crypto';
import { notSent } from '../shared/errors.mjs';
import { validHostId } from '../shared/pairing.mjs';
import { workspaceKey } from '../shared/state.mjs';
import { originTrackingMs } from './snapshot.mjs';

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

function checkBinding(job, { preference, clock }) {
  const { target, sessionId, input } = job;
  const { key, dispatchId, projectId, deadline } = job.notice.mainNotification;
  if (clock() >= deadline) return notSent('main_notification_expired');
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
