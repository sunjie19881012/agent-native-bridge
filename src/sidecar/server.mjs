import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, unlink } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import manifest from '../../package.json' with { type: 'json' };
import { bridgeTargets, quotaPeriodMs, readLocalJson } from '../shared/bridge-cache.mjs';
import { combineCodexCatalog, normalizeCodexModel } from '../shared/codex-models.mjs';
import { stateDirectory, writeJsonAtomic } from '../shared/config.mjs';
import { hasDispatchedTurn } from '../shared/conversation.mjs';
import { supportsApproval, supportsThinking, workspaceProjects } from '../shared/creation.mjs';
import { getDeepSeekPricingTier, readDshUsageSummary } from '../shared/dsh-usage.mjs';
import { errorDetails } from '../shared/errors.mjs';
import { createDesktopReader } from '../mcp/server.mjs';
import { workspaceKey } from '../shared/state.mjs';
import { createTurnControl, turnControls } from '../shared/turn-control.mjs';
import { cageTargets, codexTargets, dshTargets, optionalTargets } from '../shared/targets.mjs';
import { cleanPairText, validHostId } from '../shared/pairing.mjs';
import { antigravityCatalogTarget, createAntigravityCatalog } from './antigravity-catalog.mjs';
import { agyPollMs, readAntigravityQuota } from './antigravity-quota.mjs';
import { quotaReport } from './quota-report.mjs';
import { cageAutoReadSources, cageReturnOperation, cageUnknownPrefix, checkReceiptOrigin, createAutoRead, desktopReceiptKey, priorCageQuotaError, sendHostMessage } from './auto-read.mjs';
import { listRunningConversations, readConversationInfo } from './conversation-title.mjs';
import { createDispatchQueue } from './dispatch-queue.mjs';
import { mainNotificationJob, discussionSummaryJob, checkMainNotification, deliverMainNotification } from './main-notification.mjs';
import { createDiscussions, discussionTargets } from './discussions.mjs';
import { liveInterface } from './interface.mjs';
import { gitDispatchSummary, gitRunner } from './git-summary.mjs';
import { reviewDispatch } from './review-dispatch.mjs';
import { createHeartbeat, heartbeatMs } from './heartbeat.mjs';
import { startRemotePanel } from './remote-panel.mjs';
import { desktopMessageLimit, startHostProxy } from './host-proxy.mjs';
import { bodyJson, isLoopbackHost, isLoopbackOrigin, listenLoopback, sendJson, tokenMatches } from './http.mjs';
import { dashboardUrlFor, defaultDashboardPort, runtimeName, runtimeUrl, validPort } from './runtime.mjs';
import { applySamples, initialSnapshot, latestQuota, originTrackingMs, quotaSummary, recordDispatch, returnRoutes, watchIds } from './snapshot.mjs';

const activeConversationMs = 10 * 60_000;
const cageQuotaPeriodMs = 310_000;
const matchingRetryMs = 2 * 60_000;
const originReservationMs = 120_000;
const historicalCageQuotaNotice = '上次回推因 Cage 限额未发出，请在执行会话查看';
const terminalReturnStatus = new Set(['completed', 'failed', 'interrupted']);
const validOperationId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const themeModes = new Set(['auto', 'dark', 'light']);
const creationMessages = {
  model_unsupported: '目标端未确认模型或思考强度，请重新读取模型列表后再试',
  approval_mode_unsupported: '目标端未确认审批模式，消息未发送。请重新读取可选模式',
  initial_prompt_required: '该端新建会话需要填写首条消息',
  workspace_not_found: '未在目标端找到匹配的工作区项目',
  workspace_ambiguous: '目标端有多个同路径的工作区项目，请在原窗口核对',
  antigravity_acp_unavailable: 'Antigravity 暂不可派单',
  delivery_mode_unsupported: '目标端暂不支持通过侧栏新建会话'
};
const isSession = value => typeof value === 'string' && value.trim() && value.length <= 200;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const invalidHostIds = body => ['conversationId', 'projectId'].some(key =>
  body[key] !== undefined && body[key] !== '' && !validHostId(body[key]));

function notifyWindows(events) {
  if (process.platform !== 'win32') return;
  const action = {
    waiting_approval: '等待原窗口审批',
    approval_timeout: 'Cage 网页审批已超时，等待处理',
    completed: '已完成',
    failed: '执行失败',
    interrupted: '已中断'
  };
  const message = events.map(event => event.target + ' ' + action[event.kind]).slice(0, 4).join('\n');
  const script = [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms, System.Drawing',
    '$notice=[System.Windows.Forms.NotifyIcon]::new()',
    'try { $notice.Icon=[System.Drawing.SystemIcons]::Information; $notice.Visible=$true',
    '$notice.ShowBalloonTip(4500, "Agent指挥中心", $env:AGY_BRIDGE_NOTIFICATION, "Info")',
    'Start-Sleep -Seconds 5 } finally { $notice.Dispose() }'
  ].join('; ');
  const child = spawn('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true, stdio: 'ignore', env: { ...process.env, AGY_BRIDGE_NOTIFICATION: message }
  });
  child.on('error', () => {});
  child.unref();
}

function asPrefs(value) {
  const sessions = Object.fromEntries(Object.entries(object(value?.sessions) ? value.sessions : {}).filter(([, row]) => object(row))
    .map(([key, row]) => [key, Object.fromEntries(Object.entries(row).filter(([field]) =>
      !/^(autoRead|pairedConversation|pairLabel|pairedAt|pairManualUnbound|lastAutoRead|lastDispatchConversation|lastDispatchProject|lastOriginReturn|dispatchOrder)/.test(field)))]));
  return { paused: value?.paused === true, notifications: value?.notifications === true,
    theme: themeModes.has(value?.theme) ? value.theme : 'auto', sessions };
}

function dispatchRank(source) {
  return { startedAt: source?.dispatchStartedAt ?? source?.acceptedAt ?? 0, id: source?.dispatchId ?? '' };
}

function compareDispatch(left, right) {
  return left.startedAt - right.startedAt || left.id.localeCompare(right.id);
}

function sessionPreference(body) {
  return Object.fromEntries(['starred', 'hidden'].filter(key => typeof body[key] === 'boolean').map(key => [key, body[key]]));
}

export async function startSidecar({
  config, adapters, directory = stateDirectory(), port = 0, uiToken = '', mode = 'antigravity', clock = Date.now,
  dashboardPort = defaultDashboardPort, primary, warn = message => process.stderr.write(message + '\n'),
  timers = globalThis, notify = notifyWindows, read = readLocalJson, write = writeJsonAtomic,
  env = process.env, sendMessage = (id, message, options) => sendHostMessage(id, message, { ...options, env }),
  lookupTitle,
  lookupConversation = lookupTitle ? async id => ({ title: await lookupTitle(id), createTime: null })
    : id => readConversationInfo(id, { env }),
  lookupRunning = () => listRunningConversations({ env }),
  readAntigravity = createAntigravityCatalog({ env, clock }),
  readAgyQuota = options => readAntigravityQuota({ ...options, env }),
  readDshUsage = options => readDshUsageSummary({ ...options, env }),
  remove = unlink, listen = server => server.listen({ host: '127.0.0.1', port })
} = {}) {
  const load = name => read(name, { directory });
  const [previous, savedPrefs, pages, savedQueue, savedDiscussions] = await Promise.all([
    load('state.json'), load('prefs.json').then(value => value ?? load('preferences.json')), liveInterface(),
    load('dispatch-queue.json'), load('discussions.json')
  ]);
  const targets = [...bridgeTargets, ...optionalTargets.filter(target => adapters[target])];
  const serviceBuild = manifest.version + '+' + createHash('sha256')
    .update(await readFile(new URL(import.meta.url))).digest('hex').slice(0, 10);
  const versions = async () => ({ ui: (await pages()).version, server: serviceBuild });
  const cage = adapters['cage-claude'];
  adapters['win-antigravity']?.enableNotifications?.(directory);
  const hasDsh = targets.some(target => dshTargets.includes(target));
  const isTarget = value => targets.includes(value);
  let state = initialSnapshot(previous, targets);
  const desktopRead = createDesktopReader(adapters, targets, () => state, clock);
  let prefs = asPrefs(savedPrefs);
  const migrated = savedPrefs && JSON.stringify(prefs) !== JSON.stringify(savedPrefs);
  let activeConversation;
  let writes = Promise.resolve();
  let closing = false;
  const matchAttempts = new Map();
  const originReservations = new Map();
  const nudgeToken = randomBytes(32).toString('hex');
  const dashboardToken = randomBytes(32).toString('hex');
  const independent = mode === 'standalone';
  let companion;
  const hasHost = () => !independent || (companion?.expiresAt ?? 0) > clock();
  let usageInFlight;
  let usageCheckedAt = -Infinity;
  let agyQuotaCheckedAt = -Infinity;
  let agyQuotaInFlight;
  let agyQuotaError;
  let agyQuota = null;
  let cageQuotaCheckedAt = -Infinity;
  let cageQuotaInFlight;
  let cageQuotaError;
  let cageQuota = state.targets['cage-claude']?.rateLimits;
  let dshUsage = { balance: null, todayUsage: null, todayCalls: null, currency: 'CNY', source: 'local' };

  async function callHost(action, local, args, required = false) {
    if (!independent) return local(...args);
    const current = companion;
    if (!hasHost()) {
      if (required) throw new Error('Antigravity relay is unavailable');
      return null;
    }
    try {
      const result = await fetch(runtimeUrl(current.port) + '/api/host-callback', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(required ? 32_000 : 4000),
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Callback-Token': current.token },
        body: JSON.stringify({ action, args })
      });
      if (!result.ok) throw new Error('Antigravity callback failed');
      return (await result.json()).value;
    } catch (error) {
      if (required) throw error;
      return null;
    }
  }

  const hostConversation = id => callHost('conversation', lookupConversation, [id]);
  adapters[antigravityCatalogTarget]?.setDesktopHost?.({
    available: hasHost,
    messageLimit: () => independent ? companion?.messageLimit ?? 4000 : desktopMessageLimit,
    conversation: hostConversation,
    send: (...args) => callHost('send', sendMessage, args, true)
  });
  function refreshDshUsage(force = false) {
    const nowMs = clock();
    if (!hasDsh || closing || usageInFlight || (!force && nowMs - usageCheckedAt < quotaPeriodMs)) return;
    usageCheckedAt = nowMs;
    usageInFlight = Promise.resolve().then(() => readDshUsage({ nowMs, allowLive: true })).then(result => {
      if (result && !closing) dshUsage = { ...result, cachedAt: new Date(nowMs).toISOString() };
    }).catch(() => {}).finally(() => { usageInFlight = undefined; });
  }

  function refreshAgyQuota(now) {
    if (closing || agyQuotaInFlight || now - agyQuotaCheckedAt < agyPollMs) return;
    agyQuotaCheckedAt = now;
    agyQuotaInFlight = Promise.resolve().then(() => readAgyQuota({ now })).then(value => {
      const error = value?.windows ? null : value?.error ?? 'agy 未提供额度';
      if (error && agyQuotaError !== error) warn('[quota] ' + error);
      agyQuotaError = error;
      if (value?.windows) agyQuota = value;
      else if (process.platform === 'win32') agyQuota = null;
    }).catch(() => { agyQuotaError = 'agy 额度查询失败'; })
      .finally(() => { agyQuotaInFlight = undefined; });
  }

  function refreshCageQuota(now, force = false) {
    if (!cage?.rateLimits || closing) return;
    if (cageQuotaInFlight) return cageQuotaInFlight;
    if (!force && now - cageQuotaCheckedAt < cageQuotaPeriodMs) return;
    cageQuotaCheckedAt = now;
    cageQuotaInFlight = Promise.resolve().then(() => cage.rateLimits({ refresh: independent })).then(value => {
      const next = quotaSummary(value, new Date(now).toISOString());
      if (next) cageQuota = next;
      cageQuotaError = next ? null : 'Cage 未提供额度';
    }).catch(error => {
      if (['CAGE_LOCKED', 'CAGE_AUTH_FAILED', 'CAGE_FORBIDDEN'].includes(error.code)) cageQuota = null;
      cageQuotaError = error.nativeCode === 'CLI_TIMEOUT' ? 'Cage 读取超时' : error.code === 'CAGE_LOCKED' ? 'Cage 尚未解锁'
        : error.code === 'CAGE_AUTH_FAILED' || error.code === 'CAGE_FORBIDDEN' ? 'Cage 额度凭据无权访问' : 'Cage 额度查询失败';
    }).finally(() => { cageQuotaInFlight = undefined; });
    return cageQuotaInFlight;
  }

  function cageQuotaView(now) {
    const entries = Object.entries(cageQuota?.windows ?? {});
    const windows = {};
    for (const [period, window] of entries) {
      const observedAt = window.observedAt ?? cageQuota.sampledAt;
      const sampled = Date.parse(observedAt);
      const reset = window.resetsAt && (window.resetsAt < 1e12 ? window.resetsAt * 1000 : window.resetsAt);
      if (!Number.isFinite(sampled) || sampled > now || (reset && reset <= now)) continue;
      const old = now - sampled > 15 * 60_000;
      if (old && !reset) continue;
      windows[period] = old || cageQuotaError ? { ...window, stale: true, observedAt } : window;
    }
    const rateLimits = Object.keys(windows).length ? { ...cageQuota, windows } : null;
    return { rateLimits, quotaError: cageQuotaError ?? (rateLimits ? null : cageQuotaInFlight
      ? '正在读取 Cage 额度' : entries.length ? 'Cage 额度快照已过期' : 'Cage 未提供额度') };
  }

  function save(name, value) {
    const pending = writes.catch(() => {}).then(() => write(path.join(directory, name), value));
    writes = pending;
    return pending;
  }

  const commit = next => { state = next; return save('state.json', next); };
  const controlTurn = createTurnControl({ adapters, receipts: await load('turn-controls.json'),
    persist: receipts => save('turn-controls.json', receipts) });
  const dispatchQueue = createDispatchQueue({ previous: savedQueue,
    wasRead: receipt => preference(receipt.sessionKey).desktopReads?.includes(receipt.key),
    wasStopped: receipt => wasStopped(receipt.sessionKey, receipt.dispatchId, receipt.turnId),
    checkOrigin: job => checkReceiptOrigin(adapters[job.target], job),
    save: value => save('dispatch-queue.json', value),
    checkNotification: job => checkMainNotification(job, { preference, adapters, hostConversation, clock, currentSummary: discussions.currentSummary }),
    async deliverCageReturn(job) {
      await writes; // Do not call Cage until the route is durable.
      return autoRead.deliverCageReturn(job);
    },
    async deliver(job) {
      if (job.notice.mainNotification) {
        return deliverMainNotification(job, { preference, adapters, clock, currentSummary: discussions.currentSummary,
          sendHost: (...args) => callHost('send', sendMessage, args, true) });
      }
      if (job.notice.roomId && discussions.paused(job.notice.roomId)) return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
      const adapter = adapters[job.target];
      if (job.notice.existingModerator) {
        if (clock() >= (job.notice.deadline ?? Infinity)) return { result: 'not_sent', reason: 'discussion_turn_expired' };
        const native = await Promise.resolve().then(() => adapter.status(job.sessionId)).catch(() => null);
        if (!native || ['active', 'waiting_approval', 'offline', 'unknown'].includes(native.state)) {
          return { result: 'not_sent', reason: 'queue_waiting_for_idle' };
        }
      }
      const key = job.target + ':' + job.sessionId;
      const previousHead = preference(key).dispatchGitHead;
      let git = {};
      const runner = job.notice.gitSummary !== false && !job.notice.reviewOf && gitRunner(job.target, config);
      if (runner) {
        const observed = state.targets[job.target]?.catalog?.sessions?.find(row => row.sessionId === job.sessionId)
          ?? state.targets[job.target]?.sessions?.find(row => row.sessionId === job.sessionId)
          ?? await Promise.resolve().then(() => adapter.status?.(job.sessionId)).catch(() => null);
        if (workspaceKey(job.target, observed?.workspacePath) === workspaceKey(job.target, job.input.expectedWorkspace)) {
          git = await gitDispatchSummary(job.input.expectedWorkspace, previousHead, runner);
        }
      }
      const send = job.notice.roomId && typeof adapter.sendDiscussion === 'function' ? adapter.sendDiscussion : adapter.send;
      const result = await send.call(adapter, { ...job.input, ...(job.recallAttempt && { recall: true }),
        ...(job.notice.resumeAfter && { resumeAfter: job.notice.resumeAfter }), ...(git.summary && {
        prompt: job.input.prompt.slice(0, 124_000) + '\n\n[接续时的本地 Git 摘要]\n' + git.summary
      }) });
      if (result?.result === 'accepted' && git.head) job.notice.dispatchGitHead = git.head;
      return result;
    },
    async accepted(job) {
      const { target, sessionId, result, source, notice } = job;
      if (notice.roomId || notice.desktopReturn || notice.mainNotification) return;
      const bound = await rememberDispatch({ ...notice, target, sessionId, action: 'send', turnId: result.turnId,
        beforeTurnId: result.beforeTurnId, receipt: result.receipt }, source);
      if (notice.reportOrigin) job.result = reportMcpRoute(notice, result, bound);
    }
  });

  const discussions = createDiscussions({
    previous: savedDiscussions, directory, config: config.discussion, adapters, clock,
    sendSummary: room => dispatchQueue.enqueue(discussionSummaryJob(room)),
    keepNative({ target, sessionId }) {
      const pref = preference(target + ':' + sessionId);
      return pref.starred || pref.mainSession || dispatchQueue.view().some(job => job.target === target && job.sessionId === sessionId);
    },
    save: value => save('discussions.json', value),
    cancelDispatch: operationId => dispatchQueue.edit(operationId, 'cancel'),
    dispatch: (member, job, roomId) => enqueueDiscussion(member.target === 'cage-claude' ? { ...member, model: undefined, thinking: undefined }
      : { ...member, approvalMode: job.approvalMode },
      job.prompt, job.operationId, { roomId, existingModerator: member.existing === true, deadline: job.deadline, resumeAfter: job.resumeAfter },
      null, job.retryDelivery ? job.recallAttempt : undefined)
  });

  function enqueueDiscussion(destination, prompt, operationId, notice = {}, source = null, recallAttempt) {
    const { target, sessionId, workspacePath, model, thinking, approvalMode } = destination;
    return dispatchQueue.enqueue({ target, source, recallAttempt,
      input: { sessionId, expectedWorkspace: workspacePath, operationId, prompt, model, thinking, ...(approvalMode && { approvalMode }), mode: 'queue' },
      notice: { operationId, workspacePath, gitSummary: false, ...notice } });
  }

  function markRead({ target, sessionId, turnId }, expectedUnread) {
    const row = state.targets[target];
    const session = row.sessions.find(item => item.sessionId === sessionId);
    const unread = session?.unread;
    if (!unread || unread.kind === 'waiting_approval' || (expectedUnread && unread !== expectedUnread)
        || (unread.turnId && turnId && unread.turnId !== turnId)) return;
    const sessions = row.sessions.map(item => item === session ? { ...item, unread: null } : item);
    return commit({ ...state, targets: { ...state.targets, [target]: { ...row, sessions } } });
  }

  const preference = key => prefs.sessions[key] ?? {};
  function updatePreference(key, change) {
    const previous = preference(key);
    const next = change(previous);
    if (next === previous) return Promise.resolve();
    prefs = { ...prefs, sessions: { ...prefs.sessions, [key]: next } };
    return save('prefs.json', prefs);
  }

  function wasStopped(key, dispatchId, turnId) {
    return preference(key).stoppedReturns?.includes(JSON.stringify([dispatchId, turnId]));
  }

  // 中断已受理时，执行端仍可能恰好正常结束。只标记已绑定到该轮的派单。
  function rememberInterrupt(target, sessionId, turnId) {
    if (!isSession(turnId)) return;
    const session = state.targets[target].sessions.find(row => row.sessionId === sessionId);
    const route = returnRoutes(session).find(row => row.turnId === turnId);
    if (!route) return;
    const key = target + ':' + sessionId;
    const dispatchId = route.source.dispatchId;
    if (wasStopped(key, dispatchId, turnId)) return;
    return updatePreference(key, prior => ({ ...prior,
      stoppedReturns: [...(prior.stoppedReturns ?? []).slice(-127), JSON.stringify([dispatchId, turnId])] }));
  }
  function applyGlobalPreferences(body) {
    const paused = typeof body.paused === 'boolean' ? body.paused : prefs.paused;
    if (paused !== prefs.paused) {
      heartbeat.setPaused(paused);
      prefs = { ...prefs, paused };
      if (!paused) autoRead.resume();
    }
    prefs = { ...prefs, theme: body.theme ?? prefs.theme,
      notifications: typeof body.notifications === 'boolean' ? body.notifications : prefs.notifications };
  }

  function recentActiveConversation() {
    const age = activeConversation ? clock() - activeConversation.at : Infinity;
    return age >= 0 && age < activeConversationMs ? activeConversation : null;
  }

  function nudgeConversation(body) {
    if (validHostId(body.conversationId)) {
      return { conversationId: body.conversationId, projectId: body.projectId, explicit: true };
    }
    const active = recentActiveConversation();
    if (active) return { conversationId: active.id, projectId: active.projectId, explicit: false };
    return validHostId(env.ANTIGRAVITY_CONVERSATION_ID)
      ? { conversationId: env.ANTIGRAVITY_CONVERSATION_ID, projectId: env.ANTIGRAVITY_PROJECT_ID, explicit: false }
      : { explicit: false };
  }

  async function resolveNudgeConversation(body, requireRunning = false) {
    if (validHostId(body.conversationId) || !['create', 'send'].includes(body.action)) return nudgeConversation(body);
    const rows = await Promise.resolve().then(() => callHost('running', lookupRunning, [])).catch(() => null);
    const running = requireRunning && validHostId(body.projectId) && Array.isArray(rows)
      ? rows.filter(row => row.projectId === body.projectId) : rows;
    // 后台轮询会续期前台窗口。队列不能把仍在显示的对话当成发起方。
    if (requireRunning && (!Array.isArray(running) || running.length !== 1)) return {};
    const active = recentActiveConversation();
    const selected = Array.isArray(running) && (running.length === 1 ? running[0]
      : running.find(row => row?.conversationId === active?.id));
    if (validHostId(selected?.conversationId)) {
      const projectId = validHostId(selected.projectId) ? selected.projectId
        : active?.id === selected.conversationId ? active.projectId : undefined;
      return { conversationId: selected.conversationId, projectId, title: selected.title, explicit: false, fromRunning: true };
    }
    if (requireRunning || (Array.isArray(running) && running.length > 1)) return { explicit: false };
    return nudgeConversation(body);
  }

  async function mcpSource(body, action) {
    if (body.trackingOnly === true || body.fromCage === true) return null;
    if (!validHostId(body.conversationId) && (body.fromCage !== false || !hasHost())) return null;
    const origin = await resolveNudgeConversation({ ...body, action }, true);
    return validHostId(origin.conversationId) ? { target: 'antigravity', sessionId: origin.conversationId,
      projectId: origin.projectId, title: cleanPairText(origin.title, 80) } : null;
  }

  function reportMcpRoute(body, result, bound) {
    if (body.autoReadOnFinish === false || body.trackingOnly === true) return result;
    if (bound) return { ...result, returnToOrigin: result.result === 'queued' ? 'pending' : 'registered' };
    return { ...result, returnToOrigin: 'unavailable',
      returnMessage: (result.result === 'queued' ? '派单已排队' : '派单已受理')
        + '，未能确认发起会话，无法自动回推。请用 bridge_read 核对结果，不要重复派单。' };
  }
  const autoRead = createAutoRead({
    getPreference: preference, updatePreference, cageQueue: dispatchQueue, wasStopped,
    read: (target, id, options) => adapters[target].read(id, options), markRead,
    sendMessage: (id, message, options) => callHost('send', sendMessage, [id, message, options], true),
    sendCage: cage && (args => typeof cage.sendReturn === 'function' ? cage.sendReturn(args) : cage.send(args)),
    desktopResult: operationId => dispatchQueue.desktopResult(operationId),
    sendDesktop: (source, prompt, operationId, receipt) => enqueueDiscussion(
      { target: source.target, sessionId: source.sessionId, workspacePath: source.expectedWorkspace },
      prompt, operationId, { desktopReturn: true, ...(receipt && { receipt }) }),
    sendModerator: (source, prompt, operationId) => enqueueDiscussion(
      { target: source.memberTarget, sessionId: source.sessionId, workspacePath: source.expectedWorkspace }, prompt, operationId),
    approvalPending: event => state.targets[event.target]?.sessions.some(row => row.sessionId === event.sessionId
      && row.state === 'waiting_approval' && (row.activeTurnId ?? row.latestTurn?.id) === event.turnId
      && Boolean(row.approvalTimedOut) === (event.kind === 'approval_timeout')),
    allowHost: hasHost,
    complete: ({ target, sessionId, source }) => {
      const row = state.targets[target];
      const session = row.sessions.find(item => item.sessionId === sessionId);
      const pendingReturns = returnRoutes(session).filter(route => route.source.dispatchId !== source.dispatchId);
      if (!session || pendingReturns.length === returnRoutes(session).length) return;
      const sessions = row.sessions.map(item => item === session ? { ...item, pendingReturns } : item);
      return commit({ ...state, targets: { ...state.targets, [target]: { ...row, sessions } } });
    },
    clock, timers, paused: () => prefs.paused
  });

  // Recover terminal results finalized by older builds only when the exact
  // turn and its original owner can still be verified.
  async function recoverCageReturns() {
    const now = clock();
    const pending = Object.entries(prefs.sessions).filter(([, pref]) => pref.returnError === priorCageQuotaError
      || (typeof pref.returnError === 'string' && pref.returnError.startsWith(cageUnknownPrefix)
        && !Object.keys(pref.unknownReturns ?? {}).length));
    const candidates = (await Promise.all(pending.map(async ([key, prior]) => {
      const source = prior.mainSession;
      if (source?.target !== 'cage-claude' || !source.returnEnabled
          || !Number.isFinite(source.acceptedAt) || source.acceptedAt > now || now - source.acceptedAt >= originTrackingMs
          || typeof source.expectedWorkspace !== 'string' || !Array.isArray(prior.returnHistory)) return null;
      const separator = key.indexOf(':');
      const target = key.slice(0, separator), sessionId = key.slice(separator + 1);
      if (!cageAutoReadSources.includes(target) || !isSession(sessionId)) return null;
      const deliveryKey = prior.returnHistory.at(-1);
      if (prior.returnError !== priorCageQuotaError &&
          (typeof deliveryKey !== 'string' || !prior.returnError.startsWith(cageUnknownPrefix + cageReturnOperation(target, deliveryKey) + ' '))) return null;
      let marker;
      try { marker = JSON.parse(deliveryKey); } catch { return null; }
      if (!Array.isArray(marker) || marker.length !== 4 || marker[0] !== key || marker[1] !== source.dispatchId
          || !isSession(marker[2]) || marker[3] !== 'terminal') return null;
      const row = state.targets[target];
      const cached = row?.sessions.find(session => session.sessionId === sessionId);
      const known = cached ?? row?.catalog?.sessions?.find(session => session.sessionId === sessionId);
      const workspace = workspaceKey(target, known?.workspacePath);
      if (!workspace) return null;
      // A newer turn can be running while the original result is ready to return.
      const turnId = marker[2];
      const current = cached?.latestTurn?.id === turnId && terminalReturnStatus.has(cached.latestTurn.status) ? cached
        : await Promise.resolve().then(() => adapters[target]?.status?.(sessionId, { historyTurnId: turnId })).catch(() => null);
      if (current?.sessionId !== sessionId || workspaceKey(target, current.workspacePath) !== workspace) return null;
      const turn = [current.latestTurn, current.historicalTurn].find(item => item?.id === turnId);
      let kind = turn?.status;
      if (!turn && dshTargets.includes(target)) {
        const history = await Promise.resolve().then(() => adapters[target].read(sessionId,
          { turnId, limit: 10, maxChars: 1000, includeTurnStatus: true })).catch(() => null);
        if (history?.sessionId === sessionId && workspaceKey(target, history.workspacePath) === workspace) {
          kind = history.recentTurns?.find(item => item.id === turnId)?.status;
        }
      }
      if (!terminalReturnStatus.has(kind)) return null;
      const { historicalTurn, ...session } = current;
      return { key, prior, deliveryKey, session: { ...known, ...session }, event: { target, sessionId, title: current.title,
        workspacePath: current.workspacePath, turnId, kind, source } };
    }))).filter(Boolean);
    const recovered = [];
    const updatedTargets = { ...state.targets };
    for (const candidate of candidates) {
      const { target, sessionId, source, workspacePath, turnId, kind } = candidate.event;
      const row = updatedTargets[target];
      const session = row.sessions.find(item => item.sessionId === sessionId) ?? candidate.session;
      if (preference(candidate.key) !== candidate.prior
          || returnRoutes(session).some(route => route.source.dispatchId === source.dispatchId)) continue;
      const pending = { ...session, pendingReturns: [...returnRoutes(session), { source, acceptedAt: source.acceptedAt,
        workspacePath, turnId, result: kind }] };
      updatedTargets[target] = { ...row, sessions: [...row.sessions.filter(item => item.sessionId !== sessionId), pending] };
      recovered.push(candidate);
    }
    if (recovered.length) {
      await Promise.all([commit({ ...state, targets: updatedTargets }), ...recovered.map(({ key, deliveryKey }) =>
        updatePreference(key, prior => ({ ...prior, returnError: '正在核对 Cage 回推',
          returnHistory: prior.returnHistory.filter(value => value !== deliveryKey) })))]);
    }
    return { events: [...recovered.map(item => item.event), ...Object.values(prefs.sessions).flatMap(pref => Object.values(pref.unknownReturns ?? {}))
      .filter(event => now < (event.source?.acceptedAt ?? 0) + originTrackingMs)],
      unverifiedReturns: pending.filter(([key, previous]) => preference(key) === previous).length };
  }

  function rememberDispatch(notice, source) {
    const at = clock();
    const operationId = validOperationId(notice.operationId) ? notice.operationId : randomUUID();
    const key = notice.target + ':' + notice.sessionId;
    const previous = preference(key);
    const operations = previous.dispatchOperations ?? [];
    const bound = snapshot => returnRoutes(snapshot.targets[notice.target].sessions.find(row => row.sessionId === notice.sessionId))
      .some(route => route.source.dispatchId === operationId);
    if (operations.includes(operationId)) return Promise.resolve(bound(state));
    const startedAt = notice.dispatchStartedAt > 0 && Number.isFinite(notice.dispatchStartedAt)
      && notice.dispatchStartedAt <= at + 5_000 ? notice.dispatchStartedAt : at;
    const rank = { startedAt, id: operationId };
    const primary = compareDispatch(rank, previous.latestDispatch ?? dispatchRank(previous.mainSession)) >= 0;
    const mainSession = source ? { ...source, operationId, dispatchId: operationId, dispatchStartedAt: startedAt,
      acceptedAt: at, returnEnabled: notice.autoReadOnFinish !== false } : null;
    const next = recordDispatch(state, { ...notice, mainSession }, at, primary);
    if (next === state) return Promise.resolve();
    const saved = updatePreference(key, prior => ({ ...prior, dispatchOperations: [...operations.slice(-127), operationId],
      ...(notice.dispatchGitHead && { dispatchGitHead: notice.dispatchGitHead }),
      ...(notice.reviewer && source && { dispatchReviews: { ...prior.dispatchReviews, [operationId]: notice.reviewer } }),
      ...(notice.reviewOf && { reviewOf: notice.reviewOf, reviewRound: notice.reviewRound,
        reviewParents: { ...prior.reviewParents, [operationId]: { key: notice.reviewParentKey, id: notice.reviewOf, round: notice.reviewRound } } }),
      ...(primary && { mainSession, latestDispatch: rank, returnError: null }) }));
    const committed = commit(next);
    if (primary && mainSession && !mainSession.title && mainSession.target === 'antigravity') {
      const lookup = !independent && lookupTitle ? Promise.resolve().then(() => lookupTitle(mainSession.sessionId))
        : hostConversation(mainSession.sessionId).then(info => info?.title);
      void lookup.then(value => {
        const title = cleanPairText(value, 80);
        if (title && !closing) return updatePreference(key, prior => prior.mainSession?.dispatchId === mainSession.dispatchId
          ? { ...prior, mainSession: { ...prior.mainSession, title } } : prior);
      }).catch(() => {});
    }
    return Promise.all([saved, committed]).then(() => bound(next));
  }

  async function verifyOrigin(proof) {
    if (typeof proof !== 'string' || !/^[0-9a-f-]{36}\.[0-9a-f-]{36}\.[0-9a-f]{64}$/.test(proof)) return null;
    return await Promise.resolve().then(() => adapters['cage-claude']?.verifyOrigin(proof)).catch(() => null);
  }

  async function reserveOrigin(body, answer) {
    if (!isTarget(body.target) || !cageAutoReadSources.includes(body.target)) return answer(400, { error: 'invalid_origin_target' });
    if (body.action === 'check') return (await verifyOrigin(body.proof))
      ? answer(200, { ok: true }) : answer(403, { error: 'invalid_cage_origin' });
    if (!isSession(body.sessionId) || !validOperationId(body.operationId)) return answer(400, { error: 'invalid_origin_dispatch' });
    const key = body.target + ':' + body.sessionId + ':' + body.operationId;
    if (body.action === 'release') {
      originReservations.delete(key);
      return answer(200, { ok: true });
    }
    if (body.action !== 'reserve') return answer(400, { error: 'invalid_origin_dispatch' });
    const destination = await verifyOrigin(body.proof);
    if (!destination) return answer(403, { error: 'invalid_cage_origin' });
    const now = clock();
    for (const [worker, reservation] of originReservations) if (reservation.expiresAt <= now) originReservations.delete(worker);
    originReservations.set(key, { operationId: body.operationId, destination, expiresAt: now + originReservationMs });
    return answer(200, { ok: true });
  }

  async function matchOriginTurns(target, adapter, priorRows, sample) {
    const now = clock();
    const pending = new Map(priorRows.map(row => [row.sessionId,
      returnRoutes(row).filter(route => !route.result && now - route.acceptedAt < originTrackingMs)]));
    for (const [key, attempt] of matchAttempts) {
      if (now - attempt.at >= matchingRetryMs) matchAttempts.delete(key);
    }
    const sessions = await Promise.all(sample.sessions.map(async row => {
      const routes = pending.get(row.sessionId);
      const latest = row.latestTurn;
      if (!routes?.length || !latest?.id) return row;
      const known = [latest.id, ...(row.recentTurns ?? []).map(turn => turn.id)];
      const needsHistory = dshTargets.includes(target) && (routes.length > 1
        || routes.some(route => route.turnId && route.turnId !== latest.id));
      const candidates = routes.filter(route => !route.turnId && (needsHistory || known.some(id => id !== route.beforeTurnId)));
      if (!candidates.length && !needsHistory) return row;
      const key = target + ':' + row.sessionId;
      const signature = JSON.stringify([known, latest.status, routes.map(route => route.source.dispatchId)]);
      if (matchAttempts.get(key)?.signature === signature) return row;
      matchAttempts.set(key, { at: now, signature });
      const page = await Promise.resolve().then(() => adapter.read(row.sessionId, { limit: 40, maxChars: 24_000,
        ...(needsHistory && { includeTurnStatus: true }) })).catch(() => null);
      const recentTurns = [...row.recentTurns ?? [], ...page?.recentTurns ?? []];
      const candidateIds = [...new Set([latest.id, ...recentTurns.map(turn => turn.id)])];
      const matches = Object.assign(Object.create(null), Object.fromEntries(candidates.flatMap(route => {
        const { operationId } = route.source;
        const turn = candidateIds.find(id => id !== route.beforeTurnId && hasDispatchedTurn(page?.messages, id, operationId));
        return turn ? [[operationId, turn]] : [];
      })));
      const unmatched = candidates.filter(route => !matches[route.source.operationId]);
      if (unmatched.length && adapter.findDispatches) {
        const found = await adapter.findDispatches({ sessionId: row.sessionId, expectedWorkspace: row.workspacePath,
          operationIds: unmatched.map(route => route.source.operationId), turnLimit: candidateIds.length }).catch(() => ({}));
        for (const { source, beforeTurnId } of unmatched) {
          if (found[source.operationId] && found[source.operationId] !== beforeTurnId) matches[source.operationId] = found[source.operationId];
        }
      } else {
        for (const { source, beforeTurnId } of unmatched) {
          if (latest.id !== beforeTurnId && await Promise.resolve().then(() => adapter.matchesDispatch?.({
            sessionId: row.sessionId, expectedWorkspace: row.workspacePath, turnId: latest.id, operationId: source.operationId
          })).catch(() => false)) matches[source.operationId] = latest.id;
        }
      }
      return { ...row, recentTurns, dispatchMatches: matches };
    }));
    return { ...sample, sessions };
  }

  const reconnecting = new Set();
  const lastPanelCheck = new Map();
  let lastPipeHint;
  let checkingPipe = false;
  async function reconnect(target) {
    if (closing || prefs.paused || reconnecting.has(target)) return;
    reconnecting.add(target);
    try { await heartbeat.refresh('reconnect', target); }
    finally { reconnecting.delete(target); }
  }

  async function checkConnections() {
    if (closing || prefs.paused) return;
    const now = clock();
    for (const target of targets) {
      const row = state.targets[target];
      if (!row.reachable && row.retryAt && row.retryAt <= now) void reconnect(target);
    }
    const target = 'win-codex';
    const row = state.targets[target];
    if (!adapters[target]?.connectionHint || checkingPipe || reconnecting.has(target) || !row.failures) return;
    checkingPipe = true;
    try {
      const hint = await adapters[target].connectionHint();
      if (state.targets[target].reachable || hint === lastPipeHint) return;
      lastPipeHint = hint;
      if (hint) await reconnect(target);
    } catch { /* Regular heartbeats remain available when discovery fails. */ }
    finally { checkingPipe = false; }
  }

  const heartbeat = createHeartbeat({
    clock, timers, paused: prefs.paused,
    async probe({ reason, target: forcedTarget }) {
      const now = clock();
      const targeted = reason === 'reconnect';
      if (!targeted) {
        refreshDshUsage();
        if (adapters[antigravityCatalogTarget] || readAntigravity()) refreshAgyQuota(now);
        refreshCageQuota(now);
      }
      const snapshots = await Promise.all((targeted ? [forcedTarget] : targets).map(async target => {
        const row = state.targets[target];
        if (!targeted && row.retryAt > now && !['startup', 'manual'].includes(reason)
            && !(reason === 'action' && target === forcedTarget)) return null;
        const includeQuota = target !== 'cage-claude' && (!Number.isFinite(row.quotaCheckedAt) || now - row.quotaCheckedAt >= quotaPeriodMs);
        try {
          const sample = await adapters[target].heartbeat({
            sessionIds: watchIds(row, config.workspaces?.[target], { target, preferences: prefs.sessions }), includeQuota,
            overlappingReturns: row.sessions.filter(session => returnRoutes(session).length > 1
              || returnRoutes(session).some(route => route.turnId && route.turnId !== session.latestTurn?.id)).map(session => session.sessionId),
            ...(cageTargets.includes(target) && { previousSessions: row.sessions,
              recheckApprovals: ['manual', 'startup', 'reconnect'].includes(reason) })
          });
          // Codex 目录与跟踪列表共享会话对象，历史目录无需逐条核验。
          await adapters[target].checkApprovals?.(sample.sessions);
          return [target, { ...await matchOriginTurns(target, adapters[target], row.sessions, sample), quotaChecked: includeQuota }];
        } catch (error) {
          return [target, { error: errorDetails(error) }];
        }
      }));
      const next = applySamples(state, snapshots.filter(Boolean), clock());
      if (next.state.targets['win-codex']?.reachable) lastPipeHint = undefined;
      await commit(next.state);
      autoRead.offer(next.transitions);
      await archiveCompletedTemporary();
      if (!closing) void dispatchQueue.tick();
      for (const event of next.transitions) {
        const id = event.source?.operationId;
        const key = event.target + ':' + event.sessionId;
        const reviewParent = preference(key).reviewParents?.[id];
        if (event.kind === 'completed' && reviewParent?.key) {
          await updatePreference(reviewParent.key, prior => prior.reviewRecord?.id === reviewParent.id
            && prior.reviewRecord.round === reviewParent.round ? { ...prior, reviewNotice: '交叉审查已回推，等待分诊',
              reviewRecord: { ...prior.reviewRecord, status: 'ready' } } : prior);
        }
        const reviewer = preference(key).dispatchReviews?.[id];
        const row = state.targets[event.target]?.sessions?.find(session => session.sessionId === event.sessionId);
        if (event.kind !== 'completed' || !reviewer || !row?.workspacePath || closing) continue;
        const job = reviewDispatch({ operationId: id, reviewedTitle: row.title, reviewedWorkspace: row.workspacePath,
          reviewers: reviewer, parent: event.source });
        if (!job) continue;
        job.notice.reviewParentKey = key;
        await updatePreference(key, prior => ({ ...prior, reviewNotice: '已安排交叉审查',
          reviewRecord: { id, round: 1, status: 'pending', reviewer, origin: event.source, title: row.title, workspace: row.workspacePath },
          dispatchReviews: Object.fromEntries(Object.entries(prior.dispatchReviews ?? {}).filter(([operation]) => operation !== id))
        }));
        void dispatchQueue.enqueue(job).then(result => {
          if (result.result === 'not_sent') return updatePreference(key, prior => ({ ...prior, reviewNotice: '交叉审查未受理' }));
        }).catch(() => {});
      }
      if (prefs.notifications && next.transitions.length) {
        try { notify(next.transitions.filter(event => !event.source)); } catch { /* notifications are optional */ }
      }
      return { intervalMs: next.state.intervalMs };
    }
  });

  const temporaryLocks = new Set();
  async function archiveCompletedTemporary() {
    for (const [target, info] of Object.entries(state.targets)) {
      if (!info.reachable || closing) continue;
      for (const row of info.sessions) {
        const { sessionId, latestTurn } = row;
        const key = target + ':' + sessionId;
        const temp = preference(key).temporary;
        if (!temp || temp.archived || !temp.started || temp.keepOpen || temporaryLocks.has(key)
            || row.state !== 'idle' || row.outcome !== 'completed' || latestTurn?.status !== 'completed'
            || !latestTurn.id || row.pendingReturns?.length || row.returnExpiredAt || row.approvalTimedOut || row.question
            || workspaceKey(target, row.workspacePath) !== workspaceKey(target, temp.workspacePath)
            || (temp.turnId && latestTurn.id !== temp.turnId)) continue;
        const dedicated = () => preference(key).temporary === temp && preference(key).latestDispatch?.id === temp.operationId
          && !preference(key).returnError && !discussions.sessionIndex().has(key) && !discussions.recipientIndex()(row)
          && !dispatchQueue.view().some(job => job.returnFor === key || (job.target === target && job.sessionId === sessionId));
        if (!dedicated()) continue;
        temporaryLocks.add(key);
        try {
          const turnId = latestTurn.id;
          const adapter = adapters[target];
          let nativeArchived = false;
          if (temp.sectionId && !temp.turnId && adapter.matchesDispatch) {
            const matched = await Promise.resolve().then(() => adapter.matchesDispatch({
              sessionId, expectedWorkspace: temp.workspacePath, operationId: temp.operationId, turnId
            })).catch(() => false);
            if (!dedicated()) continue;
            if (!matched) {
              await updatePreference(key, prior => ({ ...prior, temporary: { ...temp, keepOpen: true } }));
              continue;
            }
          }
          if (temp.sectionId && adapter.archiveTemporary && (temp.turnId || adapter.matchesDispatch)) {
            nativeArchived = await adapter.archiveTemporary({
              sessionId, workspacePath: temp.workspacePath, sectionId: temp.sectionId, turnId
            }, dedicated).catch(() => false);
          }
          await updatePreference(key, prior => prior.temporary !== temp ? prior : { ...prior,
            temporary: { ...temp, archived: true, archivedAt: clock(), nativeArchived, turnId } });
        } finally { temporaryLocks.delete(key); }
      }
    }
  }

  function temporaryRecord(target, sessionId) {
    const temp = preference(target + ':' + sessionId).temporary;
    if (!temp) return null;
    return { target, sessionId, title: temp.title, workspacePath: temp.workspacePath,
      updatedAt: new Date(temp.archivedAt ?? temp.createdAt).toISOString(),
      state: temp.archived ? 'idle' : 'unknown', ...(temp.archived && { outcome: 'completed',
        latestTurn: { id: temp.turnId, status: 'completed' } }) };
  }

  function cageDestinations() {
    const row = state.targets['cage-claude'];
    if (!row?.reachable) return [];
    return [...new Map([...row.catalog?.sessions ?? [], ...row.sessions].map(session => [session.sessionId, session])).values()]
      .filter(session => isSession(session.sessionId) && typeof session.workspacePath === 'string'
        && path.posix.isAbsolute(session.workspacePath) && !['offline', 'locked', 'unknown'].includes(session.state))
      .map(({ sessionId, title, workspacePath }) => ({ sessionId, title, workspacePath }));
  }

  function quotaSnapshot(now, refreshCatalog = false) {
    refreshDshUsage();
    const visibleTargets = Object.fromEntries(targets.map(target => [
      target, { ...state.targets[target], rateLimits: latestQuota(state, target, now),
        ...(reconnecting.has(target) && { connecting: true }) }
    ]));
    const localCatalog = readAntigravity({ fresh: refreshCatalog });
    if (cage?.rateLimits) {
      refreshCageQuota(now);
      Object.assign(visibleTargets['cage-claude'], cageQuotaView(now));
    }
    if (localCatalog || visibleTargets[antigravityCatalogTarget]) {
      refreshAgyQuota(now);
      const acp = visibleTargets[antigravityCatalogTarget];
      const currentQuota = agyQuota && now - Date.parse(agyQuota.sampledAt) < quotaPeriodMs * 2 ? agyQuota : null;
      visibleTargets[antigravityCatalogTarget] = { ...localCatalog, ...acp, readOnly: !acp,
        catalog: acp?.catalog ?? localCatalog?.catalog,
        rateLimits: currentQuota,
        quotaError: agyQuotaError ?? (currentQuota ? null : agyQuota ? 'AGY 额度快照已过期'
          : agyQuotaInFlight ? '正在读取 AGY 额度' : 'agy 未提供额度') };
    }
    return { targets: visibleTargets, ...(hasDsh && { dshUsage }) };
  }

  const view = (hostView = false, refreshCatalog = false) => {
    const now = clock();
    const { targets: visibleTargets } = quotaSnapshot(now, refreshCatalog);
    const discussionIndex = discussions.sessionIndex();
    const receivingRooms = discussions.recipientIndex();
    for (const [target, info] of Object.entries(visibleTargets)) {
      const describe = row => {
        const temp = preference(target + ':' + row.sessionId).temporary;
        if (temp && workspaceKey(target, row.workspacePath) === workspaceKey(target, temp.workspacePath)) {
          row = { ...row, title: row.title || temp.title, temporary: { deliveryIssue: !temp.started,
            archived: temp.archived && !['active', 'waiting_approval'].includes(row.state)
              && (!row.latestTurn || row.latestTurn.id === temp.turnId), nativeArchived: temp.nativeArchived } };
        }
        if (target === antigravityCatalogTarget && row.desktop) {
          row = { ...row, canSend: Boolean(row.canSend && hasHost() && info.reachable && !info.readOnly) };
        }
        if (row.state === 'active' || row.turnControls) {
          row = { ...row, turnControls: info.readOnly || !info.reachable ? [] : turnControls(target, adapters[target], row) };
        }
        const roomCount = receivingRooms(row);
        if (roomCount) return { ...row, roomCount };
        const entry = discussionIndex.get(target + ':' + row.sessionId);
        if (!entry || entry.workspace !== workspaceKey(target, row.workspacePath)) return row;
        const { id, title, archived, attention, grouped, turnId } = entry;
        const inUse = grouped && archived && (row.state === 'active' || row.state === 'waiting_approval'
          || (turnId && row.latestTurn?.id && row.latestTurn.id !== turnId)
          || preference(target + ':' + row.sessionId).mainSession);
        const autoTitle = entry.displayTitle && row.cli && !row.desktop
          && (!row.title || row.title === row.sessionId || /^\s*\[?AGY_BRIDGE_OP\b/i.test(row.title));
        return { ...row, ...(autoTitle && { title: entry.displayTitle }),
          discussion: { id, title, archived, attention: attention || Boolean(inUse), ...(grouped && { grouped }) } };
      };
      if (info.sessions) info.sessions = info.sessions.filter(row => !row.cageMissing).map(describe);
      if (info.catalog?.sessions) info.catalog = { ...info.catalog, sessions: info.catalog.sessions.map(describe) };
      const known = new Set([...(info.sessions ?? []), ...(info.catalog?.sessions ?? [])].map(row => row.sessionId));
      for (const [key, pref] of Object.entries(prefs.sessions)) {
        if (!pref.temporary || !key.startsWith(target + ':')) continue;
        const id = key.slice(target.length + 1);
        if (!known.has(id)) (info.sessions ??= []).push(describe(temporaryRecord(target, id)));
      }
    }
    const currentInitiator = Object.values(prefs.sessions).reduce((latest, row) => row?.mainSession
      && (!latest || compareDispatch(dispatchRank(row.mainSession), dispatchRank(latest)) > 0) ? row.mainSession : latest, null);
    const queue = dispatchQueue.view();
    const visiblePrefs = { ...prefs, sessions: Object.fromEntries(Object.entries(prefs.sessions).map(([key, { unknownReturns, desktopReads, stoppedReturns, ...pref }]) => {
      if (pref.returnError === priorCageQuotaError) return [key, { ...pref, returnError: null, returnNotice: historicalCageQuotaNotice }];
      if (pref.returnError?.endsWith('，30 秒后重新检查') && queue.some(job => job.returnFor === key)) pref.returnError = null;
      return [key, pref];
    })) };
    return {
      ...state, prefs: visiblePrefs, mode: hostView ? 'antigravity' : mode, cageDestinations: cageDestinations(),
      antigravityConnected: hasHost(), currentInitiator, cageQuotaResetAvailable: typeof cage?.resetDispatchWindow === 'function',
      cageDispatchLimit: cage?.config?.maxSendsPer5h,
      ...(hasDsh && { dshUsage: { ...dshUsage, pricingTier: getDeepSeekPricingTier(now) } }),
      targets: visibleTargets, dispatchQueue: queue
    };
  };

  async function listProjects(target, onCapabilities) {
    const adapter = adapters[target];
    const live = await Promise.resolve().then(() => adapter.projects?.(onCapabilities)).catch(() => null);
    if (Array.isArray(live)) {
      const projects = workspaceProjects(target, live.filter(object).map(project => ({
        path: project.path, label: typeof project.label === 'string' ? project.label : undefined
      })));
      if (projects.length) return projects;
    }
    const row = state.targets[target];
    return workspaceProjects(target, [...row.sessions, ...row.catalog?.sessions ?? []].map(session => ({ path: session.workspacePath })));
  }

  async function listModels(target, sessionId) {
    const catalog = await Promise.resolve().then(() => adapters[target].models?.(sessionId)).catch(() => null);
    const result = combineCodexCatalog(catalog, catalog?.models);
    if (Array.isArray(catalog?.approvalModes)) {
      result.approvalModes = catalog.approvalModes.filter(mode => supportsApproval(target, mode));
      if (result.approvalModes.includes(catalog.defaultApprovalMode)) result.defaultApprovalMode = catalog.defaultApprovalMode;
    }
    if (sessionId && codexTargets.includes(target)) {
      const row = await Promise.resolve().then(() => adapters[target].status(sessionId)).catch(() => null);
      if (row?.sessionId === sessionId && row.runtime) {
        result.session = { model: normalizeCodexModel(row.runtime.model), thinking: normalizeCodexModel(row.runtime.thinking) };
      }
    } else if (sessionId && (target === 'win-antigravity' || catalog?.session)) {
      result.session = catalog?.session ?? { model: result.defaultModel, thinking: result.defaultThinking,
        ...(result.defaultApprovalMode && { approvalMode: result.defaultApprovalMode }) };
    }
    return result;
  }

  // A selection in the dashboard is a return address only. Verify it against the
  // local adapter before dispatch and pin that workspace for the return trip.
  async function desktopDestination(body, fromDashboard) {
    const { target, sessionId } = body.desktopSource ?? {};
    if (!fromDashboard || !(dshTargets.includes(target) || codexTargets.includes(target)) || !isSession(sessionId)
        || !adapters[target]?.send || body.cageSessionId !== undefined || body.proof !== undefined
        || (body.target === target && body.sessionId === sessionId)) return null;
    const row = await Promise.resolve().then(() => adapters[target].status(sessionId)).catch(() => null);
    if (row?.target !== target || row.sessionId !== sessionId || !workspaceKey(target, row.workspacePath)
        || ['offline', 'unknown'].includes(row.state)) return null;
    return { target, sessionId, expectedWorkspace: row.workspacePath, title: cleanPairText(row.title, 80),
      ...(codexTargets.includes(target) && row.state === 'active' && isSession(row.activeTurnId) && { originTurnId: row.activeTurnId }) };
  }

  const desktopUnavailable = { error: 'desktop_source_unavailable', message: '无法核对来源会话或目标与来源相同，本次操作未执行' };

  async function trackDesktopRead(body, page, response) {
    const reader = body.desktopSource;
    if (body.name !== 'bridge_read' || !codexTargets.includes(reader?.target) || !Array.isArray(page?.messages)
        || page.target !== body.arguments.target || page.sessionId !== body.arguments.sessionId) return;
    const session = state.targets[page.target]?.sessions.find(row => row.sessionId === page.sessionId);
    const routes = returnRoutes(session).filter(({ source, workspacePath }) => source.returnEnabled
      && source.target === reader.target && source.sessionId === reader.sessionId
      && workspaceKey(page.target, workspacePath) === workspaceKey(page.target, page.workspacePath));
    if (!routes.length) return;
    const hashes = [];
    for (const route of routes) {
      for (const message of page.messages) {
        // 心跳可能还没绑定轮次。最终投递时还要用实际轮次和正文重新计算并比对。
        if (route.turnId ? message?.turnId !== route.turnId : message?.turnId === route.beforeTurnId) continue;
        const hash = desktopReceiptKey(route.source, page, message);
        if (hash) hashes.push({ hash, workspace: workspaceKey(reader.target, route.source.expectedWorkspace) });
      }
    }
    if (!hashes.length) return;
    const caller = await desktopDestination({ ...body, target: page.target, sessionId: page.sessionId }, true);
    if (!caller) return;
    const confirmed = hashes.filter(row => row.workspace === workspaceKey(reader.target, caller.expectedWorkspace));
    if (!confirmed.length) return;
    response.once('finish', () => {
      void updatePreference(page.target + ':' + page.sessionId, prior => {
        const previous = prior.desktopReads ?? [];
        const added = confirmed.map(row => row.hash).filter(hash => !previous.includes(hash));
        return added.length ? { ...prior, desktopReads: [...new Set([...previous, ...added])].slice(-128) } : prior;
      }).catch(() => {});
    });
  }

  async function notifyMain(body, viaMcp, fromDashboard) {
    const refused = (reason, message) => ({ result: 'not_sent', reason, message });
    if (!validOperationId(body.operationId) || typeof body.message !== 'string' || !body.message.trim()
        || body.message.length > 3000 || body.message.includes('\0')) {
      return refused('invalid_notification', '请填写 1 到 3000 字的消息和有效的操作编号');
    }
    let sender;
    if (viaMcp && body.proof !== undefined) {
      const origin = await verifyOrigin(body.proof);
      if (origin) sender = { ...origin, target: 'cage-claude' };
    } else if (viaMcp && body.acpKey !== undefined) {
      const id = adapters['win-antigravity']?.notificationSender?.(body.acpKey);
      if (validHostId(id)) sender = { target: 'win-antigravity', sessionId: id };
    } else if (viaMcp && validHostId(body.conversationId)) {
      sender = { target: 'win-antigravity', sessionId: body.conversationId };
    } else if (!viaMcp && fromDashboard) {
      if (body.cageSessionId !== undefined) {
        if (isSession(body.cageSessionId)) sender = await cageDestination(body.cageSessionId);
      } else sender = await desktopDestination(body, true);
    }
    if (!sender) return refused('sender_unavailable', '无法核对当前执行会话，消息未发送');
    const key = sender.target + ':' + sender.sessionId;
    const main = preference(key).mainSession;
    if (!main?.dispatchId || !isSession(main.sessionId) || main.target === 'discussion-moderator') {
      return refused('main_session_unavailable', '当前会话没有可联系的主会话');
    }
    const target = main.target === 'antigravity' ? 'win-antigravity' : main.target;
    if ((target === sender.target && main.sessionId === sender.sessionId)
        || (body.dispatchId !== undefined && body.dispatchId !== main.dispatchId)
        || (viaMcp && (!Array.isArray(body.allowedTargets) || !body.allowedTargets.includes(target)))
        || (main.target !== 'antigravity' && (!isTarget(target) || !workspaceKey(target, main.expectedWorkspace)))) {
      return refused('main_session_changed', '主会话已变化或不可访问，请重新核对绑定');
    }
    const result = await dispatchQueue.enqueue(mainNotificationJob(sender, main, body, clock()));
    return { result: result.result, operationId: body.operationId, ...(result.reason && { reason: result.reason }) };
  }

  // A dashboard return address is not a credential for MCP dispatch.
  async function cageDestination(sessionId) {
    const destination = await Promise.resolve().then(() => cage?.status(sessionId)).catch(() => null);
    if (destination?.sessionId !== sessionId || destination.canSend !== true
        || typeof destination.workspacePath !== 'string' || !path.posix.isAbsolute(destination.workspacePath)) return null;
    return { target: 'cage-claude', sessionId, expectedWorkspace: destination.workspacePath,
      title: cleanPairText(destination.title, 80) };
  }

  async function createSession(body, uiConversationId, answer, hostView, fromDashboard, verifiedSource) {
    if (body.temporary !== undefined && typeof body.temporary !== 'boolean') return answer(400, { error: 'invalid_create' });
    const { target, workspacePath, thinking, approvalMode } = body;
    if (approvalMode !== undefined && !supportsApproval(target, approvalMode)) {
      return answer(400, { error: 'approval_mode_unsupported', message: '请选择目标端支持的审批模式' });
    }
    if (!isTarget(target) || !adapters[target]?.create) return answer(400, { error: 'invalid_target', message: '请选择已配置的目标端' });
    if (typeof workspacePath !== 'string' || workspacePath.length > 4096 || !workspaceKey(target, workspacePath)) {
      return answer(400, { error: 'invalid_workspace', message: '请填写目标端的工作区绝对路径' });
    }
    if (thinking !== undefined && !supportsThinking(target, thinking)) {
      return answer(400, { error: 'invalid_thinking', message: '请选择有效的思考强度' });
    }
    const model = normalizeCodexModel(body.model);
    if (body.model !== undefined && !model) return answer(400, { error: 'invalid_model', message: '模型名称格式无效' });
    if ((model || thinking) && optionalTargets.includes(target) && target !== 'win-antigravity' && !adapters[target].models)
      return answer(400, { error: 'model_unsupported', message: '此端暂不支持指定模型或思考强度' });
    if (invalidHostIds(body)) return answer(400, { error: 'invalid_host_id', message: 'Antigravity 对话 ID 格式无效' });
    if ((body.title !== undefined && (typeof body.title !== 'string' || body.title.length > (body.temporary ? 512 : 120)))
        || (body.prompt !== undefined && (typeof body.prompt !== 'string' || body.prompt.length > 128_000))) {
      return answer(400, { error: 'invalid_create', message: '标题或首条消息格式无效' });
    }
    const prompt = body.prompt?.trim() ? body.prompt : undefined;
    if (!prompt && (body.temporary || !optionalTargets.includes(target))) {
      return answer(400, { error: 'initial_prompt_required', message: creationMessages.initial_prompt_required });
    }
    const title = body.title?.trim() || [...(prompt?.trim().split(/\r?\n/, 1)[0] ?? '')].slice(0, 36).join('') || '新会话';
    const conversationId = validHostId(body.conversationId) ? body.conversationId : uiConversationId;
    let source = validHostId(conversationId)
      ? { target: 'antigravity', sessionId: conversationId, projectId: body.projectId } : null;
    if (body.desktopSource !== undefined) {
      source = prompt && await desktopDestination(body, fromDashboard);
      if (!source) return answer(409, desktopUnavailable);
    }
    if (body.cageSessionId !== undefined) {
      if (!fromDashboard) return answer(403, { error: 'invalid_dashboard_source', message: '请在 Cage 右栏创建并绑定会话' });
      const sessionId = body.cageSessionId;
      if (typeof sessionId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId)
          || !prompt || !cageAutoReadSources.includes(target)) {
        return answer(400, { error: 'invalid_create_binding', message: '请选择支持回推的目标端并填写首条消息' });
      }
      source = await cageDestination(sessionId);
      if (!source) {
        return answer(409, { error: 'cage_create_binding_unavailable', message: '当前 Cage 会话暂不可接收回推，尚未创建目标会话' });
      }
    }
    if (verifiedSource) source = verifiedSource;
    const operationId = (source || body.temporary) && prompt !== undefined ? randomUUID() : undefined;
    const dispatchStartedAt = clock();
    const result = await adapters[target].create({
      workspacePath, title, ...(prompt !== undefined && { prompt: operationId ? '[AGY_BRIDGE_OP:' + operationId + ']\n' + prompt : prompt }),
      ...(target === antigravityCatalogTarget && operationId && { operationId }),
      ...(thinking && { thinking }), ...(model && { model }), ...(approvalMode && { approvalMode })
    });
    if (result.result !== 'created') {
      const unknown = result.result === 'unknown';
      const message = unknown ? '新建回执未确认，请在原窗口核对后再操作'
        : Object.hasOwn(creationMessages, result.reason) ? creationMessages[result.reason] : '目标端未创建会话，请核对工作区和连接状态';
      return answer(unknown ? 409 : 400, { error: result.reason ?? 'create_failed', message });
    }
    const started = prompt !== undefined && (result.promptDelivery?.result === 'accepted'
      || (!cageTargets.includes(target) && result.promptDelivery === undefined));
    if (started) {
      await rememberDispatch({ action: 'create', target, sessionId: result.sessionId, workspacePath: result.workspacePath, tracking: true, operationId, dispatchStartedAt,
        autoReadOnFinish: body.autoReadOnFinish,
        turnId: result.promptDelivery?.turnId, beforeTurnId: result.promptDelivery?.beforeTurnId, receipt: result.promptDelivery?.receipt
      }, source);
    }
    let sectionId;
    if (body.temporary) {
      const { sessionId } = result;
      const key = target + ':' + sessionId;
      const temporary = { title, workspacePath: result.workspacePath || workspacePath, operationId, started,
        createdAt: dispatchStartedAt, archived: false, turnId: result.promptDelivery?.turnId };
      temporaryLocks.add(key);
      try {
        await updatePreference(key, prior => ({ ...prior, temporary }));
        sectionId = await adapters[target].groupTemporary?.({ sessionId, workspacePath: temporary.workspacePath }).catch(() => null);
        if (sectionId) await updatePreference(key, prior => ({ ...prior, temporary: { ...temporary, sectionId } }));
      } finally { temporaryLocks.delete(key); }
    }
    heartbeat.nudge(target);
    return answer(200, { created: { ...result, ...(started && source && { bound: true }),
      ...(body.temporary && { temporary: true, grouped: Boolean(sectionId) }) }, state: view(hostView) });
  }

  async function discussionDispatch(body, answer) {
    const { target, sessionId, workspacePath, operationId, model, thinking, approvalMode } = body;
    if (approvalMode !== undefined && !supportsApproval(target, approvalMode)) return answer(400, { error: '请选择有效的审批模式' });
    if (!isTarget(target) || !adapters[target]?.send || !workspaceKey(target, workspacePath)
        || !validOperationId(operationId) || typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 110_000
        || model !== undefined && !normalizeCodexModel(model) || thinking !== undefined && !supportsThinking(target, thinking)) {
      return answer(400, { error: '请核对目标、工作区、模型与派单内容' });
    }
    if (sessionId && cageTargets.includes(target) && (model || thinking)) return answer(400, { error: '此端沿用原生模型与思考强度' });
    const room = body.roomId ? (await discussions.action({ action: 'read', roomId: body.roomId })).room : null;
    const moderator = room?.members.find(member => member.role === 'host');
    if (body.returnToHost && (!moderator?.sessionId || target === moderator.target && sessionId === moderator.sessionId)) {
      return answer(400, { error: '请选择可回推的主持人和其他执行会话' });
    }
    const source = body.returnToHost ? { target: 'discussion-moderator', roomId: room.id, memberTarget: moderator.target,
      sessionId: moderator.sessionId, expectedWorkspace: moderator.workspacePath, title: moderator.name } : null;
    const tail = [body.includeSummary && room?.summary && (target.startsWith('win-') && room.summaryPath
      ? '纪要路径：' + room.summaryPath : body.prompt !== room.summary && '纪要内容：\n' + room.summary),
      body.includeAttachments && room?.attachments.map(item => item.name + '：' + (item.paths?.[target] ?? item.path)).join('\n')]
      .filter(Boolean).join('\n');
    if (body.includeAttachments && !target.startsWith('win-') && room?.attachments.some(item => !item.paths?.[target])) {
      return answer(400, { error: '派单端缺少附件共享路径' });
    }
    const prompt = body.prompt + (tail ? '\n\n' + tail : '');
    if (prompt.length > 128_000) return answer(400, { error: '派单内容与附件说明合计过长' });
    if (sessionId !== undefined) {
      if (!isSession(sessionId)) return answer(400, { error: '请选择现有会话' });
      const result = await enqueueDiscussion({ target, sessionId, workspacePath, model, thinking, approvalMode }, prompt, operationId, {}, source);
      heartbeat.nudge(target);
      return answer(200, result);
    }
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 120) return answer(400, { error: '请填写新会话标题' });
    const result = await discussions.dispatchNew(operationId, () => adapters[target].create({ workspacePath,
      title: body.title.trim(), prompt: '[AGY_BRIDGE_OP:' + operationId + ']\n' + prompt, model, thinking, operationId, ...(approvalMode && { approvalMode }) }),
    async receipt => {
      if (receipt.result === 'created' && (receipt.promptDelivery?.result === 'accepted' || receipt.promptDelivery === undefined)) {
        await rememberDispatch({ target, sessionId: receipt.sessionId, workspacePath, action: 'create', tracking: true, operationId,
          turnId: receipt.promptDelivery?.turnId, beforeTurnId: receipt.promptDelivery?.beforeTurnId }, source);
      }
    });
    heartbeat.nudge(target);
    return answer(200, result);
  }

  function mergeCatalog(body) {
    const at = Date.parse(body.sampledAt);
    if (!object(body.targets) || !Number.isFinite(at) || at > clock()) return null;
    const nextTargets = { ...state.targets };
    for (const target of targets) {
      const value = body.targets[target];
      if (!object(value) || value.reachable !== true || !Array.isArray(value.sessions)
          || at < (Date.parse(nextTargets[target].catalog?.sampledAt) || 0)) continue;
      nextTargets[target] = {
        ...nextTargets[target],
        catalog: { reachable: true, sampledAt: body.sampledAt, sessions: value.sessions.slice(0, 100) }
      };
    }
    return commit({ ...state, targets: nextTargets });
  }

  let selectedPort;
  let fixedPort = null;
  let dashboardUrl;
  let closePromise;
  async function handle(request, response, dashboardListener = false) {
    const answer = (status, data) => sendJson(response, status, data);
    try {
      const host = request.headers.host;
      if (!isLoopbackHost(host)) return answer(403, { error: 'invalid_host' });
      const url = new URL(request.url, 'http://127.0.0.1');
      const relayed = !dashboardListener && tokenMatches(request.headers['x-bridge-relay-token'], nudgeToken);
      const fromDashboard = tokenMatches(request.headers['x-sidecar-token'], dashboardToken);
      const dashboard = dashboardListener || fromDashboard || (independent && !relayed);
      const dashboardPage = dashboard || url.searchParams.get('dashboard') === '1';
      if (request.headers.origin && (dashboardPage || (!uiToken && !relayed)) && !isLoopbackOrigin(request.headers.origin)) {
        return answer(403, { error: 'invalid_origin' });
      }
      const embed = url.searchParams.get('embed');
      const dshFrame = dashboardPage && (embed === 'dsh' || embed === '101-dsh');
      const dshPolicy = { 'Content-Security-Policy': embed === '101-dsh'
        ? 'frame-ancestors http://127.0.0.1:3081' : 'frame-ancestors dsh-app://app' };
      if (request.method === 'GET' && url.pathname === '/discussion.html' && (dashboardPage || uiToken)) {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          ...(dshFrame ? dshPolicy : dashboardPage && { 'Content-Security-Policy': "frame-ancestors 'self'" }) });
        const { discussion } = await pages(true);
        return response.end(dashboardPage ? discussion.replace("const dashboardToken = '';",
          'const dashboardToken = ' + JSON.stringify(dashboardToken) + ';') : discussion);
      }
      if (request.method === 'GET' && ['/', '/ui.html'].includes(url.pathname)) {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', ...(dshFrame ? dshPolicy : dashboardPage && { 'X-Frame-Options': 'DENY' }) });
        const { dashboard: ui } = await pages(true);
        return response.end(dashboardPage ? ui.replace("const dashboardToken = '';", 'const dashboardToken = ' + JSON.stringify(dashboardToken) + ';') : ui);
      }
      if (!url.pathname.startsWith('/api/')) return answer(404, { error: 'not_found' });
      if (request.method === 'GET' && url.pathname === '/api/dashboard-session') {
        if (!dashboardPage) return answer(404, { error: 'not_found' });
        return answer(closing ? 503 : 200, closing ? { error: 'unavailable' } : {
          token: dashboardToken, ...(url.searchParams.get('desktop') === '1' && { desktopBinding: true, remoteBinding: true })
        });
      }
      if (request.method === 'GET' && url.pathname === '/api/health') {
        if (request.headers['x-bridge-token'] !== undefined
            && !tokenMatches(request.headers['x-bridge-token'], nudgeToken)) return answer(401, { error: 'invalid_token' });
        return answer(closing ? 503 : 200, { ok: !closing, version: manifest.version, mode, port: selectedPort, pid: process.pid,
          dashboardPort: fixedPort, dashboardUrl });
      }
      if (request.method === 'POST' && url.pathname === '/api/shutdown') {
        if (!independent) return answer(404, { error: 'not_found' });
        if (!tokenMatches(request.headers['x-bridge-token'], nudgeToken)) return answer(401, { error: 'invalid_token' });
        response.once('finish', () => { void close(); });
        return answer(202, { ok: true });
      }
      if (request.method === 'POST' && url.pathname === '/api/host-attach') {
        if (!independent || !relayed) return answer(404, { error: 'not_found' });
        const peer = await bodyJson(request);
        if (!validPort(peer?.port) || peer.port === selectedPort || !/^[a-f0-9]{64}$/.test(peer?.token ?? '')) {
          return answer(400, { error: 'invalid_host_relay' });
        }
        const connected = hasHost();
        if (peer.detach === true) {
          if (peer.port === companion?.port && tokenMatches(peer.token, companion.token)) companion = undefined;
        } else companion = { port: peer.port, token: peer.token, expiresAt: clock() + 15_000,
          messageLimit: peer.desktopMessageLimit === desktopMessageLimit ? desktopMessageLimit : 4000 };
        if (connected !== hasHost() && adapters[antigravityCatalogTarget]?.setDesktopHost) heartbeat.nudge(antigravityCatalogTarget);
        return answer(200, { ok: true });
      }
      const authenticatedUi = fromDashboard || relayed || (uiToken && tokenMatches(request.headers['x-sidecar-token'], uiToken));
      const queueViaUi = url.pathname === '/api/dispatch-queue' && !request.headers['x-bridge-token'] && authenticatedUi;
      const internal = !queueViaUi && ['/api/nudge', '/api/catalog', '/api/origin-dispatch', '/api/dispatch-queue', '/api/origin-answer', '/api/acp', '/api/temporary-create', '/api/discussion-mcp', '/api/notify-main-mcp'].includes(url.pathname);
      if (internal && !tokenMatches(request.headers['x-bridge-token'], nudgeToken)) return answer(401, { error: 'invalid_token' });
      if (!internal && !fromDashboard && !relayed && (dashboardListener || independent
          || (uiToken && !tokenMatches(request.headers['x-sidecar-token'], uiToken)))) {
        return answer(401, { error: 'invalid_token' });
      }
      const fromUi = (request.method === 'GET' && ['/api/state', '/api/summary', '/api/projects'].includes(url.pathname))
        || (request.method === 'POST' && ['/api/refresh', '/api/prefs', '/api/create'].includes(url.pathname));
      const backgroundPoll = request.method === 'GET' && url.pathname === '/api/state'
        && request.headers['x-agy-background-poll'] === '1';
      const uiConversationId = dashboard ? undefined : request.headers['x-agy-conversation-id'];
      const uiProjectId = dashboard ? undefined : request.headers['x-agy-project-id'];
      const sameConversation = activeConversation?.id === uiConversationId;
      if (fromUi && validHostId(uiConversationId) && (!backgroundPoll || sameConversation)) {
        const projectId = validHostId(uiProjectId) ? uiProjectId : sameConversation ? activeConversation.projectId : undefined;
        activeConversation = { id: uiConversationId, projectId, at: clock() };
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        const target = url.searchParams.get('panelOpen');
        if ((fromDashboard || relayed || uiToken) && isTarget(target) && !prefs.paused
            && clock() - (lastPanelCheck.get(target) ?? -Infinity) >= heartbeatMs.focus) {
          lastPanelCheck.set(target, clock());
          void reconnect(target);
        }
        return answer(200, { ...view(relayed), versions: await versions() });
      }
      if (request.method === 'GET' && url.pathname === '/api/projects') {
        const target = url.searchParams.get('target');
        if (!isTarget(target) || !adapters[target]) return answer(400, { error: 'invalid_target', message: '请选择已配置的目标端' });
        const sessionId = url.searchParams.get('sessionId');
        if (sessionId !== null && !isSession(sessionId)) return answer(400, { error: 'invalid_session' });
        const requiresPrompt = !optionalTargets.includes(target);
        const desktop = sessionId && target === antigravityCatalogTarget && adapters[target].descriptor?.(sessionId)?.desktop;
        const supportsModel = !desktop && (requiresPrompt || target === 'win-antigravity'
          || !!adapters[target].models && !(sessionId && cageTargets.includes(target)));
        let capabilities;
        const [projects, catalog] = await Promise.all([
          listProjects(target, value => { capabilities = value; }), supportsModel ? listModels(target, sessionId ?? undefined) : combineCodexCatalog(null, [])
        ]);
        return answer(200, { target, projects, requiresPrompt, supportsModel, capabilities, ...catalog });
      }
      if (request.method === 'GET' && url.pathname === '/api/summary') {
        const target = url.searchParams.get('target');
        const id = url.searchParams.get('sessionId');
        if (!isTarget(target) || !isSession(id)) return answer(404, { error: 'session_not_found' });
        const row = state.targets[target];
        const matches = session => session.sessionId === id;
        const selected = row.sessions.find(matches) ?? row.catalog?.sessions?.find(matches) ?? temporaryRecord(target, id);
        if (!selected) return answer(404, { error: 'session_not_found' });
        const event = selected.unread;
        const reader = url.searchParams.get('view') === 'reader';
        const dsh = target.endsWith('-dsh');
        const cursor = dsh && reader ? url.searchParams.get('cursor') : null;
        const page = await adapters[target].read(id, selected.cli ? { limit: 20, maxChars: 12_000 }
          : reader ? { limit: 6, maxChars: dsh ? 50_000 : 12_000, preserveBudget: true, ...(cursor && { cursor }) }
            : { limit: 6, maxChars: dsh ? 500 : 1600 });
        const turnId = selected.cli ? page.messages.at(-1)?.turnId ?? selected.latestTurn?.id
          : selected.latestTurn?.id ?? page.messages.at(-1)?.turnId;
        const messages = reader ? page.messages : page.messages.filter(message => message.turnId === turnId);
        if (event && messages.some(message => message.turnId === turnId)) await markRead({ target, sessionId: id, turnId }, event);
        return answer(200, { messages, truncated: page.pageTruncated, ...(dsh && reader && { nextCursor: page.nextCursor }), ...(selected.cli && { turnId }),
          ...(page.steps && { steps: page.steps, cli: page.cli }),
          ...(page.toolCalls && { toolCalls: page.toolCalls }) });
      }
      if (request.method !== 'POST') return answer(404, { error: 'not_found' });
      const bodyLimit = url.pathname === '/api/discussions' ? 24 * 1024 * 1024
        : ['/api/dispatch-queue', '/api/turn-control', '/api/acp', '/api/temporary-create'].includes(url.pathname) ? 800 * 1024 : undefined;
      const body = await bodyJson(request, bodyLimit);
      if (!object(body)) return answer(400, { error: 'invalid_json' });
      if (url.pathname === '/api/desktop-queue') {
        if (!fromDashboard) return answer(403, { error: 'desktop_only' });
        const { target, sessionId, operationId, action } = body;
        if (!['list', 'cancel'].includes(action) || !codexTargets.includes(body.desktopSource?.target)
            || (target !== undefined && !isTarget(target)) || (sessionId !== undefined && !isSession(sessionId))
            || (operationId !== undefined && !validOperationId(operationId))
            || (action === 'cancel' && (!target || !sessionId || !operationId))) {
          return answer(400, { error: 'invalid_queue_request' });
        }
        const owner = await desktopDestination(body, fromDashboard);
        if (!owner) return answer(409, desktopUnavailable);
        const jobs = dispatchQueue.view(owner).filter(row => (!target || row.target === target)
          && (!sessionId || row.sessionId === sessionId) && (!operationId || row.operationId === operationId));
        if (action === 'list') return answer(200, { jobs });
        const cancelled = jobs[0]?.status === 'queued' && await dispatchQueue.edit(operationId, 'cancel', owner);
        return answer(200, { operationId, result: cancelled ? 'cancelled' : 'not_cancelled',
          ...(!cancelled && { reason: 'no_matching_queued_dispatch' }) });
      }
      if (url.pathname === '/api/desktop-read') {
        if (!fromDashboard) return answer(403, { error: 'desktop_only' });
        try {
          if (body.name === 'bridge_quota') {
            const target = body.arguments?.target ?? 'all';
            if (!object(body.arguments) || Object.keys(body.arguments).some(key => key !== 'target')
                || (target !== 'all' && !isTarget(target) && target !== antigravityCatalogTarget)) {
              return answer(400, { error: 'invalid_quota_request' });
            }
            const now = clock();
            return answer(200, await quotaReport(quotaSnapshot(now), target, now, cage));
          }
          const page = await desktopRead(body.name, body.arguments);
          await trackDesktopRead(body, page, response);
          return answer(200, page);
        } catch (error) {
          const detail = errorDetails(error);
          return answer(detail.code === 'INVALID_ARGUMENTS' ? 400 : 503, detail);
        }
      }
      if (url.pathname === '/api/temporary-create') {
        const origin = body.proof === undefined ? null : await verifyOrigin(body.proof);
        if (body.proof !== undefined && !origin) return answer(200, { result: 'not_sent', reason: 'cage_origin_unavailable' });
        if (invalidHostIds(body)) return answer(400, { error: 'invalid_host_id' });
        const { target, workspacePath, title, prompt, thinking, model, autoReadOnFinish } = body;
        const source = origin ? { ...origin, target: 'cage-claude' } : await mcpSource(body, 'create');
        return await createSession({ target, workspacePath, title, prompt, thinking, model, autoReadOnFinish, temporary: true },
          undefined, (status, { created, error }) => {
            if (!created) return answer(200, { result: status === 409 ? 'unknown' : 'not_sent', reason: error });
            if (created.promptDelivery && created.promptDelivery.result !== 'accepted') return answer(200, created);
            return answer(200, reportMcpRoute(body, created, created.bound));
          }, false, false, source);
      }
      if (url.pathname === '/api/notify-main' || url.pathname === '/api/notify-main-mcp') {
        return answer(200, await notifyMain(body, internal, fromDashboard));
      }
      if (url.pathname === '/api/agy-cli') {
        const target = antigravityCatalogTarget;
        const adapter = adapters[target];
        if (!adapter?.continueCli || !isSession(body.sessionId) || !workspaceKey(target, body.expectedWorkspace)) {
          return answer(400, { error: 'invalid_cli_action', message: '缺少有效的后台会话工作区。' });
        }
        const args = { sessionId: body.sessionId, expectedWorkspace: body.expectedWorkspace };
        if (body.action === 'revoke-read') {
          if (!(fromDashboard || relayed)) return answer(403, { error: 'human_answer_required' });
          if (!isSession(body.grantId) || !adapter.revokeReadGrant?.({ ...args, grantId: body.grantId })) {
            return answer(409, { error: 'grant_changed', message: '读取授权已变化，请刷新后确认。' });
          }
          heartbeat.nudge(target);
          return answer(200, { ok: true });
        }
        const current = await adapter.status(args.sessionId);
        if (!current?.cli?.connected) return answer(409, { error: 'antigravity_cli_owner_required', message: '控制权已断开。' });
        const result = body.action === 'stop' && isSession(body.expectedTurnId)
          ? await adapter.interrupt({ ...args, expectedTurnId: body.expectedTurnId })
          : body.action === 'continue' && typeof body.prompt === 'string' && body.prompt.trim() && body.prompt.length <= 24_000
            ? await adapter.continueCli({ ...args, prompt: body.prompt.trim() }) : null;
        if (!result) return answer(400, { error: 'invalid_cli_action', message: '请选择后台会话操作或填写消息。' });
        if (result.result !== 'accepted') return answer(409, { error: result.reason, message: '会话状态已变化，请刷新后再试。' });
        if (body.action === 'stop' && result.turnId === body.expectedTurnId) await rememberInterrupt(target, body.sessionId, result.turnId);
        heartbeat.nudge(target);
        return answer(200, result);
      }
      if (['/api/discussions', '/api/discussion-mcp'].includes(url.pathname)) {
        const viaMcp = url.pathname === '/api/discussion-mcp';
        if (!viaMcp && !authenticatedUi) return answer(401, { error: 'invalid_token' });
        const origin = viaMcp && await verifyOrigin(body.proof);
        if (viaMcp && !origin) return answer(200, { error: '当前 Cage 会话的发起凭证不可用' });
        if (viaMcp && !['create', 'read', 'post', 'list', 'recall'].includes(body.action)) return answer(200, { error: '讨论室操作不可用' });
        try {
          if (!viaMcp && body.action === 'dispatch') return await discussionDispatch(body, answer);
          if (!viaMcp && body.action === 'targets') return answer(200, { targets: discussionTargets });
          const result = await discussions.action(body, origin ? { target: 'cage-claude', sessionId: origin.sessionId, expectedWorkspace: origin.expectedWorkspace } : null);
          if (!viaMcp && body.action === 'list') return answer(200, { ...result, versions: await versions() });
          return answer(200, result);
        } catch (error) {
          if (!error.status) throw error;
          return answer(viaMcp ? 200 : error.status, { error: error.message });
        }
      }
      if (url.pathname === '/api/acp') {
        const target = antigravityCatalogTarget;
        const adapter = adapters[target];
        if (!adapter || body.target !== target) return answer(200, { result: 'not_sent', reason: 'antigravity_acp_unavailable' });
        if (body.action === 'list') {
          const limit = Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, 100) : 30;
          return answer(200, { sessions: await adapter.list(limit) });
        }
        if (body.action === 'status' && isSession(body.sessionId)) return answer(200, await adapter.status(body.sessionId) ?? {});
        if (body.action === 'interrupt' && isSession(body.sessionId) && isSession(body.expectedTurnId)
            && workspaceKey(target, body.expectedWorkspace)) {
          const result = await adapter.interrupt({ sessionId: body.sessionId, expectedTurnId: body.expectedTurnId,
            expectedWorkspace: body.expectedWorkspace });
          if (result.result === 'accepted' && result.turnId === body.expectedTurnId) await rememberInterrupt(target, body.sessionId, result.turnId);
          heartbeat.nudge(target);
          return answer(200, result);
        }
        if (body.action === 'read' && isSession(body.sessionId)) {
          const limit = Number.isInteger(body.limit) && body.limit >= 1 && body.limit <= 20 ? body.limit : 3;
          const maxChars = Number.isInteger(body.maxChars) && body.maxChars >= 1 && body.maxChars <= 24_000 ? body.maxChars : 12_000;
          return answer(200, await adapter.read(body.sessionId, { limit, maxChars,
            ...(isSession(body.turnId) && { turnId: body.turnId }) }));
        }
        if (body.action !== 'create' || !workspaceKey(target, body.workspacePath) || !isSession(body.title)
            || (body.prompt !== undefined && (typeof body.prompt !== 'string' || body.prompt.length > 128_000))) {
          return answer(400, { error: 'invalid_acp_request' });
        }
        const origin = body.proof === undefined ? null : await verifyOrigin(body.proof);
        if (body.proof !== undefined && !origin) return answer(200, { result: 'not_sent', reason: 'cage_origin_unavailable' });
        const source = origin ? { ...origin, target: 'cage-claude' } : await mcpSource(body, 'create');
        const operationId = randomUUID();
        if (body.model !== undefined && !normalizeCodexModel(body.model)
            || body.thinking !== undefined && !supportsThinking(target, body.thinking)) {
          return answer(400, { error: 'model_unsupported' });
        }
        const result = await adapter.create({ workspacePath: body.workspacePath, title: body.title, prompt: body.prompt, operationId,
          ...(body.model && { model: normalizeCodexModel(body.model) }), ...(body.thinking && { thinking: body.thinking }) });
        if (result.promptDelivery?.result === 'accepted') {
          await rememberDispatch({ action: 'create', target, sessionId: result.sessionId, workspacePath: result.workspacePath,
            tracking: true, operationId, turnId: result.promptDelivery.turnId, autoReadOnFinish: body.autoReadOnFinish }, source);
        }
        heartbeat.nudge(target);
        return answer(200, result.promptDelivery?.result === 'accepted' ? reportMcpRoute(body, result, source) : result);
      }
      if (['/api/answer', '/api/origin-answer'].includes(url.pathname)) {
        const { target, sessionId, questionId, optionId } = body;
        if (!isTarget(target) || !isSession(sessionId) || !isSession(questionId) || !isSession(optionId)) {
          return answer(400, { error: 'invalid_answer' });
        }
        const adapter = adapters[target];
        const inRoom = body.roomId !== undefined;
        if (inRoom && (!(fromDashboard || relayed) || url.pathname !== '/api/answer')) return answer(403, { error: 'human_answer_required' });
        const pending = inRoom ? discussions.pendingApproval(body) : await adapter.pendingQuestion?.(sessionId);
        if (!pending || pending.id !== questionId || !pending.options.some(option => option.id === optionId)) {
          return answer(409, { error: 'question_already_changed' });
        }
        if (pending.options.some(option => option.id === optionId && option.scope)
            && (!(fromDashboard || relayed) || url.pathname !== '/api/answer')) {
          return answer(403, { error: 'human_answer_required' });
        }
        if (url.pathname === '/api/origin-answer') {
          const origin = await verifyOrigin(body.proof);
          const owner = preference(target + ':' + sessionId).mainSession;
          if (!origin || owner?.target !== 'cage-claude' || owner.sessionId !== origin.sessionId || pending.kind !== 'question') {
            return answer(403, { error: 'human_answer_required' });
          }
        }
        const responder = inRoom && target === 'win-codex' ? adapter.backgroundDiscussion : adapter;
        if (!await responder?.answerQuestion?.(sessionId, questionId, optionId)) {
          return answer(409, { error: 'question_already_changed' });
        }
        heartbeat.nudge(target);
        return answer(200, { ok: true });
      }
      if (url.pathname === '/api/turn-control') {
        const { action, target, sessionId, expectedWorkspace, expectedTurnId, operationId, prompt, desktopSource } = body;
        if (!authenticatedUi) return answer(401, { error: 'invalid_token' });
        if (!isTarget(target) || !adapters[target] || !isSession(sessionId) || !isSession(expectedTurnId)
            || !validOperationId(operationId) || !workspaceKey(target, expectedWorkspace)
            || !['steer', 'interrupt'].includes(action)
            || (action === 'steer' ? typeof prompt !== 'string' || !prompt.trim() || prompt.length > 128_000 : prompt !== undefined)
            || Object.keys(body).some(key => !['action', 'target', 'sessionId', 'expectedWorkspace', 'expectedTurnId',
              'operationId', 'prompt', 'desktopSource'].includes(key))) return answer(400, { error: 'invalid_turn_control' });
        if (desktopSource !== undefined && !await desktopDestination(body, fromDashboard)) return answer(409, desktopUnavailable);
        if (state.targets[target]?.readOnly) return answer(200, { result: 'not_sent', reason: 'delivery_mode_unsupported' });
        const source = desktopSource ? [desktopSource.target, desktopSource.sessionId] : 'dashboard';
        const receipt = await controlTurn(body, source);
        if (action === 'interrupt' && receipt.result === 'accepted') await rememberInterrupt(target, sessionId, receipt.turnId);
        if (receipt.result !== 'not_sent') heartbeat.nudge(target);
        return answer(200, receipt);
      }
      if (url.pathname === '/api/dispatch-queue') {
        if ((body.mode !== undefined && body.mode !== 'queue') || body.expectedTurnId !== undefined) {
          return answer(400, { error: 'invalid_queued_dispatch' });
        }
        const { target, sessionId, expectedWorkspace, operationId, prompt, model, thinking, approvalMode, proof,
          conversationId, dispatchStartedAt, autoReadOnFinish, gitSummary, reviewTarget, reviewSessionId, reviewWorkspace } = body;
        if (!isTarget(target) || !adapters[target]?.send || !isSession(sessionId) || !validOperationId(operationId)
            || !workspaceKey(target, expectedWorkspace) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 128_000
            || invalidHostIds(body) || (model !== undefined && !normalizeCodexModel(model))
            || approvalMode !== undefined && (!queueViaUi || !supportsApproval(target, approvalMode))
            || (thinking !== undefined && !supportsThinking(target, thinking))) {
          return answer(400, { error: 'invalid_queued_dispatch' });
        }
        const destination = proof === undefined ? undefined : await verifyOrigin(proof);
        if (proof !== undefined && !destination) return answer(200, { result: 'not_sent', reason: 'cage_origin_unavailable' });
        const desktop = body.desktopSource !== undefined;
        let source;
        if (desktop) {
          source = await desktopDestination(body, queueViaUi && fromDashboard);
          if (!source) return answer(409, desktopUnavailable);
        } else if (body.directMessage === true || body.cageSessionId !== undefined) {
          // Never inherit an earlier sender when writing from a session card.
          if (!queueViaUi || proof !== undefined || body.directMessage !== true) return answer(403, desktopUnavailable);
          if (body.cageSessionId !== undefined) {
            if (!fromDashboard || !cageAutoReadSources.includes(target) || typeof body.cageSessionId !== 'string'
                || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.cageSessionId)) return answer(400, desktopUnavailable);
            source = await cageDestination(body.cageSessionId);
            if (!source) return answer(409, { error: 'cage_source_unavailable', message: '当前 Cage 会话暂不可接收回推，消息未发送' });
          } else if (validHostId(uiConversationId) && uiConversationId === conversationId) {
            source = { target: 'antigravity', sessionId: uiConversationId,
              projectId: validHostId(uiProjectId) ? uiProjectId : undefined };
          } else if (fromDashboard && body.unbound === true && conversationId === undefined) {
            source = null;
          } else return answer(409, desktopUnavailable);
        } else {
          if (destination) source = { ...destination, target: 'cage-claude' };
          else if (queueViaUi) {
            // 看板追加任务沿用收件地址，不继承上一笔派单的停工范围。
            const previous = preference(target + ':' + sessionId).mainSession;
            source = previous ? { ...previous, originTurnId: undefined } : null;
          } else source = await mcpSource(body, 'send');
        }
        const sourceTarget = source?.target === 'antigravity' ? antigravityCatalogTarget : source?.target;
        if (sourceTarget === target && source.sessionId === sessionId) return answer(409, desktopUnavailable);
        const reviewer = reviewTarget === undefined ? undefined
          : { target: reviewTarget, sessionId: reviewSessionId, workspacePath: reviewWorkspace };
        if (reviewer && (!source || !adapters[reviewer.target]?.send || !isSession(reviewer.sessionId)
            || !workspaceKey(reviewer.target, reviewer.workspacePath) || reviewer.target === target && reviewer.sessionId === sessionId
            || reviewer.target === sourceTarget && reviewer.sessionId === source.sessionId)) {
          return answer(200, { result: 'not_sent', reason: 'invalid_review_target' });
        }
        const reportOrigin = !queueViaUi && body.trackingOnly !== true && autoReadOnFinish !== false;
        const result = await dispatchQueue.enqueue({ target, source,
          input: { sessionId, expectedWorkspace, operationId, prompt, model, thinking, ...(approvalMode && { approvalMode }), mode: 'queue' },
          notice: { operationId, workspacePath: expectedWorkspace, dispatchStartedAt, autoReadOnFinish, gitSummary, reviewer,
            ...(reportOrigin && { reportOrigin }) }
        });
        heartbeat.nudge(target);
        if (reportOrigin && !result.returnToOrigin && ['accepted', 'queued'].includes(result.result)) {
          return answer(200, reportMcpRoute(body, result, result.result === 'queued' && source));
        }
        return answer(200, result);
      }
      if (url.pathname === '/api/dispatch-queue/edit') {
        if (!validOperationId(body.operationId) || !['cancel', 'up', 'down'].includes(body.action)) {
          return answer(400, { error: 'invalid_queue_edit' });
        }
        const changed = await dispatchQueue.edit(body.operationId, body.action);
        return answer(changed ? 200 : 409, changed ? view(relayed) : { error: 'queue_already_changed' });
      }
      if (url.pathname === '/api/review-triage') {
        if (!isTarget(body.target) || !isSession(body.sessionId) || !['accept', 'dismiss', 'recheck'].includes(body.choice)) {
          return answer(400, { error: 'invalid_review_triage' });
        }
        const key = body.target + ':' + body.sessionId;
        const current = preference(key).reviewRecord;
        if (current?.id !== body.operationId || current?.status !== 'ready' || body.choice === 'recheck' && current.round >= 2) {
          return answer(409, { error: 'review_already_changed' });
        }
        const recheck = body.choice === 'recheck';
        const next = { ...current, status: recheck ? 'pending' : 'triaged', choice: body.choice,
          round: current.round + Number(recheck) };
        await updatePreference(key, prior => ({ ...prior, reviewRecord: next,
          reviewNotice: { accept: '已采纳审查结果', dismiss: '已驳回审查结果', recheck: '已安排第二轮交叉审查' }[body.choice] }));
        if (recheck) {
          const job = reviewDispatch({ operationId: current.id, reviewedTitle: current.title, reviewedWorkspace: current.workspace,
            reviewers: current.reviewer, parent: current.origin, stage: next.round });
          job.notice.reviewParentKey = key;
          const result = await dispatchQueue.enqueue(job);
          if (result.result === 'not_sent') return answer(409, { error: result.reason });
        }
        return answer(200, view(relayed));
      }
      if (url.pathname === '/api/cage-quota/reset') {
        if (!authenticatedUi) {
          return answer(401, { error: 'invalid_token' });
        }
        if (Object.keys(body).length) return answer(400, { error: 'invalid_quota_reset' });
        if (typeof cage?.resetDispatchWindow !== 'function') return answer(404, { error: 'not_found' });
        await cage.resetDispatchWindow();
        autoRead.resetCageQuota();
        const { events, unverifiedReturns } = await recoverCageReturns();
        autoRead.offer(events, true);
        return answer(200, { ...view(relayed), unverifiedReturns });
      }
      if (url.pathname === '/api/origin-dispatch') return await reserveOrigin(body, answer);
      if (url.pathname === '/api/create') {
        return await createSession(dashboard ? { ...body, conversationId: undefined, projectId: undefined } : body,
          uiConversationId, answer, relayed, fromDashboard);
      }
      if (url.pathname === '/api/refresh') {
        const requested = url.searchParams.get('reason');
        const reason = requested === 'focus' ? 'focus' : 'manual';
        refreshDshUsage(reason === 'manual');
        const [result] = await Promise.all([
          heartbeat.refresh(reason),
          requested === 'manual' ? refreshCageQuota(clock(), true) : undefined
        ]);
        if (cage && reason === 'manual') {
          const { events } = await recoverCageReturns();
          autoRead.offer(events, true);
        }
        return answer(200, { ...view(relayed, reason === 'manual'), ...result });
      }
      if (url.pathname === '/api/prefs') {
        if (body.promote === true && isTarget(body.target) && isSession(body.sessionId)) {
          const key = body.target + ':' + body.sessionId;
          const temp = preference(key).temporary;
          if (!temp || temporaryLocks.has(key)) return answer(409, { error: 'temporary_unavailable', message: '会话状态已变化，请刷新后重试' });
          temporaryLocks.add(key);
          try {
            if (temp.nativeArchived && !await adapters[body.target].restoreTemporary?.({ sessionId: body.sessionId,
              workspacePath: temp.workspacePath, turnId: temp.turnId })) {
              return answer(409, { error: 'restore_failed', message: '未能恢复原生会话，已保留临时记录' });
            }
            const target = body.target;
            const info = state.targets[target];
            if (!info.sessions.some(row => row.sessionId === body.sessionId)
                && !info.catalog?.sessions?.some(row => row.sessionId === body.sessionId)) {
              // 恢复原生目录之前，让转为普通会话的记录立即可见。
              const restored = { ...temporaryRecord(target, body.sessionId), outcomeAt: clock() };
              await commit({ ...state, targets: { ...state.targets,
                [target]: { ...info, sessions: [restored, ...info.sessions] } } });
            }
            await updatePreference(key, ({ temporary, ...prior }) => ({ ...prior, hidden: false }));
            heartbeat.nudge(body.target);
            return answer(200, view(relayed));
          } finally { temporaryLocks.delete(key); }
        }
        if (Object.keys(body).some(key => !['target', 'sessionId', 'starred', 'hidden', 'theme', 'paused', 'notifications'].includes(key))
            || (Object.hasOwn(body, 'theme') && !themeModes.has(body.theme))
            || ['paused', 'notifications', 'starred', 'hidden'].some(key => Object.hasOwn(body, key) && typeof body[key] !== 'boolean')) {
          return answer(400, { error: 'invalid_preferences' });
        }
        const sessionFields = sessionPreference(body);
        const sessionEdit = Object.keys(sessionFields).length > 0;
        const globalEdit = ['theme', 'paused', 'notifications'].some(key => Object.hasOwn(body, key));
        if ((sessionEdit && (!isTarget(body.target) || !isSession(body.sessionId))) || (!sessionEdit && !globalEdit)) {
          return answer(400, { error: 'invalid_preferences' });
        }
        applyGlobalPreferences(body);
        if (sessionEdit) await updatePreference(body.target + ':' + body.sessionId, prior => ({ ...prior, ...sessionFields }));
        else await save('prefs.json', prefs);
        return answer(200, view(relayed));
      }
      if (url.pathname === '/api/nudge') {
        if (!isTarget(body.target) || !isSession(body.sessionId) || !['send', 'interrupt', 'create', 'read'].includes(body.action)) {
          return answer(400, { error: 'invalid_action' });
        }
        if (invalidHostIds(body)) return answer(400, { error: 'invalid_host_id' });
        if (body.action === 'read') {
          await markRead(body);
          return answer(202, { ok: true });
        }
        if (body.action === 'interrupt') await rememberInterrupt(body.target, body.sessionId, body.turnId);
        if (body.returnToCage === 'reserved' || body.returnToCage === 'created') {
          if (body.trackingOnly !== true || !cageAutoReadSources.includes(body.target) || !validOperationId(body.operationId)) {
            return answer(400, { error: 'invalid_origin_dispatch' });
          }
          const key = body.target + ':' + body.sessionId;
          if (preference(key).dispatchOperations?.includes(body.operationId)) return answer(202, { ok: true });
          const reservationKey = key + ':' + body.operationId;
          const reservation = originReservations.get(reservationKey);
          let destination;
          if (body.returnToCage === 'reserved' && body.action === 'send'
              && reservation?.operationId === body.operationId && reservation.expiresAt > clock()) destination = reservation.destination;
          if (body.returnToCage === 'created' && body.action === 'create' && body.tracking === true) {
            destination = await verifyOrigin(body.proof);
          }
          if (!destination) return answer(403, { error: 'invalid_cage_origin' });
          const { proof, ...notice } = body;
          originReservations.delete(reservationKey);
          const title = cageDestinations().find(row => row.sessionId === destination.sessionId)?.title;
          await rememberDispatch(notice, { ...destination, target: 'cage-claude', title });
          heartbeat.nudge(body.target);
          return answer(202, { ok: true });
        }
        if (body.action === 'send' || (body.action === 'create' && body.tracking === true)) {
          if (body.fromCage === false) {
            const bound = await rememberDispatch(body, await mcpSource(body, body.action));
            heartbeat.nudge(body.target);
            return answer(202, reportMcpRoute(body, { ok: true }, bound));
          }
          const destination = body.trackingOnly === true || (!hasHost() && !validHostId(body.conversationId))
            ? {} : await resolveNudgeConversation(body);
          await rememberDispatch(body, validHostId(destination.conversationId) && { target: 'antigravity',
            sessionId: destination.conversationId, projectId: destination.projectId, title: cleanPairText(destination.title, 80) });
        }
        heartbeat.nudge(body.target);
        return answer(202, { ok: true });
      }
      if (url.pathname === '/api/catalog') {
        const updated = mergeCatalog(body);
        if (!updated) return answer(400, { error: 'invalid_catalog' });
        await updated;
        return answer(202, { ok: true });
      }
      return answer(404, { error: 'not_found' });
    } catch (error) {
      if (!response.headersSent && !response.destroyed) answer(503, { error: errorDetails(error) });
    }
  }

  const server = primary?.server ?? http.createServer(handle);
  if (!primary) {
    const listening = once(server, 'listening');
    listen(server);
    await listening;
  }
  const address = server.address();
  selectedPort = typeof address === 'object' ? address.port : port;
  let browserServer;
  if (independent || (validPort(dashboardPort) && selectedPort === dashboardPort)) {
    fixedPort = selectedPort;
  } else if (validPort(dashboardPort)) {
    const browser = http.createServer((request, response) => handle(request, response, true));
    try {
      fixedPort = await listenLoopback(browser, dashboardPort);
      browserServer = browser;
    } catch (error) {
      warn('Agent指挥中心无法绑定固定端口 ' + dashboardPort + '（' + (error.code ?? 'listen_failed') + '），内嵌侧栏继续运行。');
    }
  }
  dashboardUrl = dashboardUrlFor(fixedPort ?? selectedPort);
  try {
    if (migrated) await save('prefs.json', prefs);
    await save(runtimeName, { port: selectedPort, pid: process.pid, mode,
      dashboardPort: fixedPort, dashboardUrl, trackingOnlyNudge: true, dispatchQueue: true,
      updatedAt: new Date(clock()).toISOString(), nudgeToken });
  } catch (error) {
    browserServer?.close();
    if (!primary) server.close();
    throw error;
  }
  if (fixedPort && config.remote?.panelHome) startRemotePanel(server, fixedPort, config.remote);
  primary?.setHandler(handle);
  refreshDshUsage();
  heartbeat.start();
  const connectionTimer = timers.setInterval?.(checkConnections, 4000);
  connectionTimer?.unref?.();
  const discussionTimer = timers.setInterval?.(async () => {
    try {
      await dispatchQueue.tick({ discussionsOnly: true, includeNotifications: true });
      await discussions.tick();
    } catch { /* The next tick retries persisted state. */ }
  }, 4000);
  discussionTimer?.unref?.();
  function close() {
    return closePromise ??= (async () => {
      closing = true;
      if (connectionTimer !== undefined) timers.clearInterval(connectionTimer);
      if (discussionTimer !== undefined) timers.clearInterval(discussionTimer);
      const deliveries = autoRead.stop();
      const stopped = heartbeat.stop();
      const httpClosed = [server, browserServer].filter(Boolean).map(listener =>
        new Promise(resolve => listener.close(resolve)));
      await Promise.allSettled([stopped, ...httpClosed, deliveries, dispatchQueue.close(), discussions.close()]);
      await Promise.allSettled(Object.values(adapters).map(adapter => adapter.close?.()));
      await writes.catch(() => {});
      const runtime = await load(runtimeName);
      if (runtime?.nudgeToken === nudgeToken) await remove(path.join(directory, runtimeName)).catch(() => {});
    })();
  }
  return { port: selectedPort, dashboardPort: fixedPort, dashboardUrl, server, mode, close };
}

export async function runSidecar(env = process.env, options = {}) {
  const port = Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Antigravity Sidecar 端口无效。');
  const directory = stateDirectory(env);
  const app = await startHostProxy({
    port, directory, uiToken: env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
    callbacks: {
      running: options.lookupRunning ?? (() => listRunningConversations({ env })),
      conversation: options.lookupConversation ?? (id => readConversationInfo(id, { env })),
      send: options.sendMessage ?? ((id, message, settings) => sendHostMessage(id, message, { ...settings, env }))
    }
  });
  const shutdown = () => { void app.close(); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  app.server.once('close', () => {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
  });
  return app;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await runSidecar(); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
