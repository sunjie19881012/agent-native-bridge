import { createHash } from 'node:crypto';
import { notSent, unknownOutcome } from './errors.mjs';
import { workspaceKey } from './state.mjs';
import { antigravityTarget, dshTargets } from './targets.mjs';

export function turnControls(target, adapter, row) {
  if (!adapter || row?.state !== 'active' || !row.activeTurnId || row.activeFlags?.some(flag => /approval|input/i.test(flag))) return [];
  if (dshTargets.includes(target)) return row.turnControls ?? [];
  if (target === '101-codex' && adapter.openDaemon) return ['steer', 'interrupt'];
  if (target === 'cage-claude' && row.latestTurn?.status === 'inProgress' && row.latestTurn.id === row.activeTurnId) return ['interrupt'];
  if (target === antigravityTarget && row.cli?.canStop && !row.desktop) return ['interrupt'];
  return [];
}

const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

// 本轮操作不进入派单队列，也不接管原任务的回推。原生调用前先留下未知回执，崩溃后不自动补发。
export function createTurnControl({ adapters, receipts = [], persist = async () => {} }) {
  const history = new Map(Array.isArray(receipts) ? receipts : []);
  const running = new Map();
  return async function control({ action, target, sessionId, expectedWorkspace, expectedTurnId, operationId, prompt }, source) {
    const adapter = adapters[target];
    const workspace = workspaceKey(target, expectedWorkspace);
    const key = digest([source, operationId]);
    const fingerprint = digest([action, target, sessionId, workspace, expectedTurnId, prompt]);
    const previous = history.get(key);
    if (previous) return previous.fingerprint === fingerprint ? { ...previous.result, operationId } : notSent('operation_conflict');
    if (running.has(key)) return running.get(key) === fingerprint ? unknownOutcome(operationId) : notSent('operation_conflict');
    if (!workspace || !expectedTurnId || !adapter) return notSent('session_identity_mismatch');
    const unknown = unknownOutcome(operationId);
    running.set(key, fingerprint);
    try {
      let row;
      try { row = await adapter.status(sessionId); }
      catch { return notSent('preflight_failed'); }
      if (row?.target !== target || row.sessionId !== sessionId || workspaceKey(target, row.workspacePath) !== workspace) {
        return notSent('session_identity_mismatch');
      }
      if (row.state === 'waiting_approval') return notSent('approval_pending');
      if (row.state !== 'active' || row.activeTurnId !== expectedTurnId) return notSent('target_execution_changed');
      if (!turnControls(target, adapter, row).includes(action)) return notSent('delivery_mode_unsupported');
      history.set(key, { fingerprint, result: unknown });
      for (const id of history.keys()) {
        if (history.size <= 512) break;
        if (!running.has(id)) history.delete(id);
      }
      try { await persist([...history]); }
      catch { history.delete(key); return notSent('preflight_failed'); }
      const input = { sessionId, expectedWorkspace, expectedTurnId, operationId };
      let result = unknown;
      try {
        const ack = action === 'steer' ? await adapter.send({ ...input, mode: 'steer', prompt }) : await adapter.interrupt(input);
        if (ack?.result === 'not_sent') result = notSent(ack.reason, ack.code);
        if (ack?.result === 'accepted' && ack.turnId === expectedTurnId && (!ack.sessionId || ack.sessionId === sessionId)
            && (action !== 'steer' || ack.effectiveDelivery === 'steer')) {
          result = { result: 'accepted', sessionId, turnId: expectedTurnId, effectiveDelivery: action };
        }
      } catch { /* 原生响应丢失时保留未知回执。 */ }
      history.set(key, { fingerprint, result });
      await persist([...history]).catch(() => {});
      return { ...result, operationId };
    } finally {
      running.delete(key);
    }
  };
}
