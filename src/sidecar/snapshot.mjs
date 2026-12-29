import { bridgeTargets, sampleAge } from '../shared/bridge-cache.mjs';
import { busy, heartbeatMs, intervalFor, recentUnreadMs } from './heartbeat.mjs';

export const originTrackingMs = 24 * 60 * 60_000;

export function initialSnapshot(value, targets = bridgeTargets) {
  return {
    sampledAt: value?.sampledAt ?? null,
    intervalMs: value?.intervalMs ?? heartbeatMs.idle,
    targets: Object.fromEntries(targets.map(target => {
      const row = value?.targets?.[target];
      return [target, row && Array.isArray(row.sessions) ? row : { reachable: false, sessions: [], failures: 0 }];
    }))
  };
}

export function quotaSummary(value, sampledAt) {
  const bucket = value?.rateLimitsByLimitId?.codex ?? value?.rateLimits;
  if (!bucket) return null;
  const windows = {};
  for (const row of [bucket.primary, bucket.secondary]) {
    if (!Number.isFinite(row?.usedPercent)) continue;
    const name = { 300: '5h', 10080: '7d' }[row.windowDurationMins];
    if (name) windows[name] = {
      remainingPercent: Math.max(0, Math.min(100, 100 - row.usedPercent)),
      resetsAt: Number.isFinite(row.resetsAt) ? row.resetsAt : null,
      ...(row.observedAt && { observedAt: row.observedAt })
    };
  }
  return Object.keys(windows).length ? { sampledAt: value.observedAt ?? sampledAt, windows } : null;
}

export function watchIds(row, fixed, { target, preferences = {} } = {}) {
  const prefix = target + ':';
  const watched = Object.entries(preferences)
    .filter(([key, value]) => key.startsWith(prefix) && key.length > prefix.length
      && value?.hidden !== true && value?.starred === true)
    .map(([key]) => key.slice(prefix.length));
  return [...new Set([
    ...Object.keys(fixed ?? {}),
    ...row.sessions.filter(session => !session.approvalTimedOut && (session.tracking || returnRoutes(session).length || busy(session.state))).map(session => session.sessionId),
    ...watched
  ])];
}

function isUnreadFresh(unread, now) {
  return unread && (unread.kind === 'waiting_approval'
    || (Number.isFinite(unread.at) && now - unread.at <= recentUnreadMs));
}

export function returnRoutes(session) {
  if (Array.isArray(session?.pendingReturns)) return session.pendingReturns;
  const route = session?.tracking;
  const source = route?.mainSession ?? (route?.cageReturn && {
    ...route.cageReturn, target: 'cage-claude', dispatchId: route.cageReturn.operationId, returnEnabled: true
  });
  return source?.returnEnabled && source.dispatchId ? [{
    source, turnId: route.turnId, beforeTurnId: route.beforeTurnId,
    acceptedAt: route.acceptedAt, workspacePath: session.workspacePath
  }] : [];
}

function expireReturns(session, now) {
  const routes = returnRoutes(session);
  const pendingReturns = routes.filter(({ acceptedAt }) => now - acceptedAt < originTrackingMs);
  const returnExpiredAt = pendingReturns.length < routes.length ? now : session?.returnExpiredAt;
  return { pendingReturns, ...(returnExpiredAt && { returnExpiredAt }) };
}

const terminal = new Set(['completed', 'failed', 'interrupted']);

function mergeSession(prior, { dispatchMatches, recentTurns, failureCorrection, ...current }, now, transitions) {
  const latest = current.latestTurn;
  const track = prior?.tracking;
  const isBusy = busy(current.state);
  const priorTurn = prior?.latestTurn?.id ?? prior?.activeTurnId;
  const tracked = track && latest && (track.turnId ? latest.id === track.turnId : latest.id !== track.beforeTurnId);
  const finished = !isBusy && !prior?.approvalTimedOut && terminal.has(latest?.status)
    && (tracked || (!current.cli?.runEvidence && busy(prior?.state) && (!priorTurn || priorTurn === latest.id)));
  // Reconcile a stale Cage badge silently. Replaying a historical completion would
  // generate a false unread message and could trigger a second delivery.
  const cage = current.target === 'cage-claude';
  const correction = cage && !finished && !isBusy && prior?.outcome === 'failed' && failureCorrection;
  const reset = isBusy && !(cage && current.backgroundTurn);
  const outcome = finished ? latest.status : correction ? correction.outcome : reset ? null : prior?.outcome ?? null;
  const next = { ...current, outcome, outcomeAt: finished ? now : reset || correction ? null : prior?.outcomeAt ?? null,
    ...(cage && outcome && { outcomeTurnId: finished ? latest.id : correction?.turnId ?? prior?.outcomeTurnId }),
    unread: correction ? null : prior?.unread ?? null,
    ...(cage && { receipt: current.receipt
      ?? ((prior?.approvalTimedOut || current.backgroundTurn) && current.state === 'idle' ? null : prior?.receipt ?? null) }),
    tracking: track && !finished && !current.approvalTimedOut && now - track.acceptedAt < originTrackingMs ? track : null,
    ...expireReturns(prior, now)
  };
  if (next.tracking && !tracked && next.runtime?.approvalMode?.startsWith('codex-')) {
    next.runtime = { ...next.runtime, approvalMode: 'codex-unknown' };
  }
  const observed = new Map((recentTurns ?? []).map(turn => [turn.id, turn.status]));
  if (latest?.id) observed.set(latest.id, latest.status);
  const identity = { target: current.target, sessionId: current.sessionId, title: current.title };
  const newApproval = current.state === 'waiting_approval' && (prior?.state !== 'waiting_approval'
    || (cage && priorTurn !== current.activeTurnId)
    || (prior.approvalTimedOut && !current.approvalTimedOut));
  if (current.approvalTimedOut && !prior?.approvalTimedOut) {
    const turnId = latest?.id ?? current.activeTurnId;
    next.unread = { kind: 'approval_timeout', at: now, turnId };
    transitions.push({ ...identity, turnId, kind: 'approval_timeout', workspacePath: current.workspacePath });
  } else if (finished || newApproval) {
    const kind = finished ? outcome : 'waiting_approval';
    const turnId = latest?.id ?? current.activeTurnId;
    next.unread = { kind, at: now, turnId };
    transitions.push({ ...identity, turnId, kind, workspacePath: current.workspacePath, ...(finished && latest.reason && { reason: latest.reason }) });
  } else if (isBusy ? current.state !== 'waiting_approval' : prior?.approvalTimedOut
      || (cage && prior?.backgroundTurn && next.unread?.kind === 'waiting_approval') || !isUnreadFresh(next.unread, now)) {
    next.unread = null;
  }

  const ownedTurns = new Set([...(prior?.returnTurnIds ?? []), ...next.pendingReturns.map(route => route.turnId).filter(Boolean)]);
  next.pendingReturns = next.pendingReturns.map(route => {
    const operation = route.source.operationId;
    const turnId = route.turnId ?? (dispatchMatches && Object.hasOwn(dispatchMatches, operation) ? dispatchMatches[operation] : null);
    if (!turnId) return route;
    if (!route.turnId && ownedTurns.has(turnId)) return route;
    ownedTurns.add(turnId);
    const status = observed.get(turnId);
    const result = route.result ?? (terminal.has(status) ? status : null);
    const kind = result ?? (turnId === (current.activeTurnId ?? latest?.id) &&
      (current.approvalTimedOut ? 'approval_timeout' : current.state === 'waiting_approval' ? 'waiting_approval' : null));
    const reason = route.reason ?? (turnId === latest?.id ? latest.reason : undefined);
    if (kind) transitions.push({ ...identity, turnId, kind, workspacePath: route.workspacePath, source: route.source,
      ...(reason && { reason }) });
    return { ...route, turnId, ...(result && { result }), ...(reason && { reason }) };
  });
  if (ownedTurns.size) next.returnTurnIds = [...ownedTurns].slice(-128);
  return next;
}

export function applySamples(state, results, now) {
  const sampledAt = new Date(now).toISOString();
  const targets = { ...state.targets };
  const transitions = [];
  for (const [target, sample] of results) {
    const before = targets[target];
    if (sample.error) {
      const failures = (before.failures ?? 0) + 1;
      targets[target] = {
        ...before, reachable: false, error: sample.error, sampledAt, failures,
        sessions: before.sessions.map(session => ({ ...session, ...expireReturns(session, now) })),
        retryAt: now + Math.min(heartbeatMs.offline, 15_000 * 2 ** (failures - 1))
      };
      continue;
    }
    const old = new Map(before.sessions.map(session => [session.sessionId, session]));
    const sessions = sample.sessions.map(session => {
      const prior = old.get(session.sessionId);
      old.delete(session.sessionId);
      return mergeSession(prior, session, now, transitions);
    });
    const missing = new Set(sample.missingSessionIds);
    for (const session of old.values()) {
      const unreadFresh = isUnreadFresh(session.unread, now);
      const returns = expireReturns(session, now);
      if (target === 'cage-claude' && (missing.has(session.sessionId) || session.cageMissing)) {
        // Retain only outstanding delivery bookkeeping, never an archived unread card.
        if (returns.pendingReturns.length || (session.tracking && now - session.tracking.acceptedAt < originTrackingMs)) {
          sessions.push({ ...session, ...returns, cageMissing: true, state: 'unknown', activeTurnId: null, unread: null });
        }
        continue;
      }
      const retained = session.tracking || returns.pendingReturns.length || returns.returnExpiredAt || busy(session.state) || unreadFresh
        || (session.outcomeAt && now - session.outcomeAt <= recentUnreadMs);
      if (!retained) continue;
      const unread = unreadFresh ? session.unread : null;
      sessions.push(busy(session.state) && !session.tracking
        ? { ...session, ...returns, unread, state: 'unknown', activeTurnId: null } : { ...session, ...returns, unread });
    }
    targets[target] = {
      reachable: true, failures: 0, retryAt: null, sampledAt, sessions,
      catalog: sample.catalogAvailable === false ? before.catalog ?? null
        : { reachable: true, sampledAt, sessions: sample.catalog },
      quotaCheckedAt: sample.quotaChecked ? now : before.quotaCheckedAt,
      rateLimits: quotaSummary(sample.quota, sampledAt) ?? before.rateLimits ?? null
    };
  }
  return {
    state: { sampledAt, intervalMs: intervalFor(targets), targets },
    transitions
  };
}

export function recordDispatch(state, notice, now, primary = true) {
  if (notice.action !== 'send' && !(notice.action === 'create' && notice.tracking === true)) return state;
  const row = state.targets[notice.target];
  const previous = row.sessions.find(session => session.sessionId === notice.sessionId);
  const pendingReturns = returnRoutes(previous);
  const source = notice.mainSession;
  const turnId = notice.turnId ?? null;
  // Steering an existing native turn does not start a new turn.
  const sameTurn = turnId && (previous?.returnTurnIds?.includes(turnId) || pendingReturns.some(route => route.turnId === turnId));
  const append = source?.returnEnabled && !sameTurn;
  const session = {
    target: notice.target, sessionId: notice.sessionId, title: '', state: 'unknown',
    workspacePath: notice.workspacePath, activeTurnId: null, activeFlags: [], updatedAt: null,
    ...previous,
    ...(primary && !sameTurn && previous?.runtime?.approvalMode?.startsWith('codex-')
      && { runtime: { ...previous.runtime, approvalMode: 'codex-unknown' } }),
    pendingReturns: append ? [...pendingReturns, { source, turnId, beforeTurnId: notice.beforeTurnId ?? null,
      acceptedAt: now, workspacePath: notice.workspacePath }] : pendingReturns,
    ...(primary && { unread: null, returnExpiredAt: null }),
    ...(primary && notice.target === 'cage-claude' && { receipt: notice.receipt ?? 'accepted', approvalSince: null, approvalTimedOut: false }),
    ...(primary && { tracking: { turnId, beforeTurnId: notice.beforeTurnId ?? null, mode: notice.mode, acceptedAt: now } })
  };
  return {
    ...state, targets: { ...state.targets, [notice.target]: {
      ...row, sessions: [...row.sessions.filter(item => item.sessionId !== notice.sessionId), session]
    } }
  };
}

export function latestQuota(state, target, now) {
  const value = state?.targets?.[target]?.rateLimits;
  const age = sampleAge(value?.sampledAt, now);
  return age !== null && age <= heartbeatMs.offline ? value : null;
}
