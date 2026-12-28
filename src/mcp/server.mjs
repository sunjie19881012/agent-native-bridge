import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import manifest from '../../package.json' with { type: 'json' };
import { createAdapters } from '../adapters/targets.mjs';
import { startRemoteWatcher } from '../adapters/remote-watcher.mjs';
import { readConfig } from '../shared/config.mjs';
import { thinkingLevels, supportsThinking } from '../shared/creation.mjs';
import { BridgeError, errorDetails } from '../shared/errors.mjs';
import { createTurnControl, turnControls } from '../shared/turn-control.mjs';
import { cachedCatalog, postSidecar, readLocalJson } from '../shared/bridge-cache.mjs';
import { latestQuota } from '../sidecar/snapshot.mjs';
import { antigravityTarget, cageTargets, optionalTargets, toolTargets } from '../shared/targets.mjs';
import { cageNotConfigured } from '../adapters/cage-claude.mjs';
import { validHostId } from '../shared/pairing.mjs';
import { createSupervisor } from './supervisor.mjs';

const versions = ['2025-11-25', '2025-03-26', '2024-11-05'];
const unconfigured = id => id === antigravityTarget ? new BridgeError('ACP_NOT_AVAILABLE', '本机 Antigravity ACP 不可用。')
  : cageTargets.includes(id) ? cageNotConfigured() : new BridgeError('DSH_NOT_CONFIGURED', '该 DSH 目标未配置。');
const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
const number = (maximum, defaultValue) => ({ type: 'integer', minimum: 1, maximum, default: defaultValue });
const sessionId = text(200);
const sessionKeys = ['target', 'sessionId'];
const overrides = { thinking: { type: 'string', enum: thinkingLevels }, model: text(128) };
const writeSessionKeys = [...sessionKeys, 'expectedWorkspace'];
const toolDefinition = (name, description, properties, required, readOnlyHint) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint }
});

function defineTools(targetNames, autoWake, cageOriginStdin, hostId) {
  const target = { type: 'string', enum: targetNames };
  const session = { target, sessionId };
  const writeSession = { ...session, expectedWorkspace: { ...text(4096), description: '目标会话预期的绝对工作区路径。' } };
  return [
    toolDefinition('bridge_list', '列出已配置目标的原生会话，fresh=true 时实时探测。', {
      target: { type: 'string', enum: ['all', ...targetNames], default: 'all' },
      fresh: { type: 'boolean' }, limit: number(100, 30)
    }, [], true),
    toolDefinition('bridge_status', '实时查看指定会话状态、当前轮次和待审批标记。', session, sessionKeys, true),
    ...(cageOriginStdin ? [toolDefinition('bridge_answer', '用已认证的发起会话回复同轮的原生问题。权限审批由用户在界面处理。', {
      ...session, questionId: text(200), optionId: text(200)
    }, [...sessionKeys, 'questionId', 'optionId'], false)] : []),
    ...(cageOriginStdin ? [
      toolDefinition('bridge_discussion_create', '新建讨论室。membersJson 是成员数组，每项含 name、target、role、workspacePath，新会话可选 model、thinking。role 为 host、lead 或 participant。默认给主持人也开独立会话，收尾后自动将结论送回当前发起会话。仅在明确要求沿用现有主持会话时传 existingSessionId，沿用其模型与思考强度。传 self 时使用当前已认证的 Cage 会话主持，不重复回传。', {
        title: text(120), topic: text(24_000), membersJson: text(64_000), requestId: text(120),
        preparationTask: { ...text(12_000), description: '可选，模型确认后先由主持人单独核对资料，完成后将报告分享给全员。' },
        reviewPreparation: { type: 'boolean', description: '有前置任务时默认等老板确认报告后再开始第一轮。传 false 自动分享。' },
        sessionMode: { type: 'string', enum: ['grouped', 'hidden'], description: '默认 grouped，讨论期间分组显示。hidden 全程隐藏专用会话，DSH 原生列表除外。' },
        maxRounds: number(40, 6), maxMessages: number(300, 60)
      }, ['title', 'topic', 'membersJson', 'requestId'], false),
      toolDefinition('bridge_discussion_read', '读取当前发起会话或成员可以查看的讨论。省略 roomId 列出可见讨论，首轮结束后可传 full=true 读取全文。', { roomId: text(80), full: { type: 'boolean' } }, [], true),
      toolDefinition('bridge_discussion_post', '以已认证的发起者或房间主持人身份发言，支持 @成员名。', {
        roomId: text(80), message: text(24_000)
      }, ['roomId', 'message'], false),
      toolDefinition('bridge_discussion_recall', '召回未回应成员，按原轮次和操作编号恢复。memberId 可填成员编号或姓名。', {
        roomId: text(80), memberId: text(80)
      }, ['roomId', 'memberId'], false)
    ] : []),
    toolDefinition('bridge_read', 'DSH 每页默认 50000 字符，传 nextCursor 到 cursor 续读同一条长消息，按消息 id 和 offset 拼接。分页读取原会话的公开问答。派发回执未知时，用 operationId 核对历史。', {
      ...session, cursor: text(16_384), limit: number(20, 3), maxChars: number(50000, 50000)
    }, sessionKeys, true),
    toolDefinition('bridge_send', '向现有原生会话提交一次消息。收到 unknown 时先核对原会话。', {
      ...writeSession, prompt: text(128_000), ...overrides,
      gitSummary: { type: 'boolean', description: '追加派单时附上目标仓库的 Git 摘要，默认开启。' },
      reviewTarget: target, reviewSessionId: sessionId, reviewWorkspace: text(4096),
      mode: { type: 'string', enum: ['queue', 'steer'], default: 'queue' },
      expectedTurnId: { ...text(200), description: '仅插队时必填。先查 bridge_status，turnControls 含 steer 时传 activeTurnId。' },
      operationId: { ...text(128), pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' },
      ...(autoWake && { notifyOnFinish: { type: 'boolean' } }),
      ...((autoWake || cageOriginStdin) && { autoReadOnFinish: { type: 'boolean', description: cageOriginStdin
        ? '默认把本次任务结果回推到发起派单的已授权 Cage 会话。传 false 关闭本轮回推。'
        : '默认将本轮结果回推到发起对话。传 false 关闭本轮回推。' } })
    }, [...writeSessionKeys, 'prompt'], false),
    toolDefinition('bridge_interrupt', '在显式 101 daemon 或已配置的 DSH、Cage 中中断与 expectedTurnId 匹配的当前轮次。', {
      ...writeSession, expectedTurnId: text(200)
    }, [...writeSessionKeys, 'expectedTurnId'], false),
    toolDefinition('bridge_create', '在指定工作区新建原生会话，可提供首条消息。', {
      target, workspacePath: text(4096), title: text(512), prompt: text(128_000), ...overrides,
      temporary: { type: 'boolean', default: false, description: '临时会话需首条消息，完成后归档。原生端是否隐藏取决于客户端。' },
      ...((autoWake || cageOriginStdin) && {
        autoReadOnFinish: { type: 'boolean', default: true,
          description: cageOriginStdin ? '有首条消息时，默认将结果回推到发起派单的已授权 Cage 会话。传 false 关闭。'
            : '有首条消息时，默认将本轮结果回推到发起对话。传 false 关闭。' }
      })
    }, ['target', 'workspacePath', 'title'], false),
    ...(cageOriginStdin || validHostId(hostId) ? [toolDefinition('bridge_notify_main',
      '向当前绑定的主会话主动提问或报告进展。忙时排队，不派单、不自动回推。同一消息重试须沿用 operationId。',
      { message: text(3000), operationId: { ...text(128), pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' } },
      ['message'], false)] : [])
  ];
}
const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function validValue(value, schema) {
  if (!schema) return false;
  if (schema.enum) return schema.enum.includes(value);
  if (schema.type === 'string') {
    return typeof value === 'string' && Boolean(value.trim()) && value.length <= schema.maxLength
      && (!schema.pattern || new RegExp(schema.pattern).test(value));
  }
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
  return typeof value === schema.type;
}

function validateArgs(tool, args) {
  const { properties, required } = tool.inputSchema;
  if (!isObject(args) || required.some(key => !Object.hasOwn(args, key))
      || Object.entries(args).some(([key, value]) => !Object.hasOwn(properties, key) || !validValue(value, properties[key]))) {
    throw new BridgeError('INVALID_ARGUMENTS', '请按工具定义提供参数。');
  }
}

// Only the three public reads are available here. Desktop writes go through
// the sidecar queue, which resolves the return destination from the thread.
export function createDesktopReader(adapters, targets, loadState, clock) {
  const reads = defineTools(targets, false, false)
    .filter(tool => ['bridge_list', 'bridge_status', 'bridge_read'].includes(tool.name));
  const invoke = createToolInvoker(adapters, { clock, loadState, autoWake: false, post: null, env: {} });
  return (name, args) => {
    const tool = reads.find(row => row.name === name);
    if (!tool) throw new BridgeError('INVALID_ARGUMENTS', '仅支持查询会话、状态和公开记录。');
    validateArgs(tool, args);
    return invoke(name, args);
  };
}

export function createToolInvoker(adapters, {
  clock = Date.now, loadState = () => readLocalJson('state.json'), post = postSidecar, launchWatcher, env = process.env,
  excludedTargets = new Set(), autoWake = true, cageOrigin, acpKey,
  dispatchClock = () => performance.timeOrigin + performance.now(),
  queueDispatch = post === postSidecar ? async body => {
    if (!(await readLocalJson('sidecar-runtime.json'))?.dispatchQueue) return undefined;
    return await post('/api/dispatch-queue', body, { timeoutMs: 30_000, json: true }) ||
      { result: 'unknown', reason: 'queue_receipt_unknown', operationId: body.operationId };
  } : undefined,
  acpDispatch = post === postSidecar ? async body => {
    if (!(await readLocalJson('sidecar-runtime.json'))?.dispatchQueue) return undefined;
    return await post('/api/acp', body, { timeoutMs: body.action === 'create' ? 90_000 : 30_000, json: true }) ||
      { result: 'unknown', reason: 'acp_sidecar_unavailable' };
  } : undefined
} = {}) {
  const recentSends = new Map();
  const controlTurn = createTurnControl({ adapters });
  const load = () => Promise.resolve().then(loadState).catch(() => null);
  const notify = (body, reportPhase) => {
    if (autoWake) {
      void Promise.resolve().then(() => post('/api/nudge', body)).catch(() => false)
        .then(ok => reportPhase?.(ok ? 'notified' : 'notify_failed'));
    } else if (body.action === 'send' || body.action === 'interrupt' || (body.action === 'create' && body.tracking === true)) {
      const { autoReadOnFinish, conversationId, projectId, ...dispatch } = body;
      void Promise.resolve().then(() => post('/api/nudge', { ...dispatch, trackingOnly: true })).catch(() => {});
    }
  };
  const host = {
    ...(validHostId(env.ANTIGRAVITY_CONVERSATION_ID) && { conversationId: env.ANTIGRAVITY_CONVERSATION_ID }),
    ...(validHostId(env.ANTIGRAVITY_PROJECT_ID) && { projectId: env.ANTIGRAVITY_PROJECT_ID })
  };
  // 只有宿主 MCP 可请求识别当前 AGY 对话。独立进程和 Cage 不继承宿主环境。
  const dispatchOrigin = cageOrigin !== undefined ? { fromCage: true, ...(cageOrigin && { proof: cageOrigin }) }
    : autoWake ? { ...host, fromCage: false } : { trackingOnly: true };
  const originRequest = (route, body) => Promise.resolve().then(() => post(route, body, { timeoutMs: 8000 })).catch(() => false);
  const originUnavailable = { result: 'not_sent', reason: 'cage_origin_unavailable',
    message: '无法确认发起会话的回推授权。请核对后重试。' };
  const hasCageOrigin = typeof cageOrigin === 'string';
  async function registerHostDispatch(notice, result) {
    const route = await Promise.resolve().then(() => post('/api/nudge', { ...notice, ...dispatchOrigin },
      { timeoutMs: 6000, json: true })).catch(() => null);
    if (route?.returnToOrigin === 'registered') return { ...result, returnToOrigin: 'registered' };
    return { ...result, returnToOrigin: 'unavailable',
      returnMessage: '派单已受理，未确认自动回推登记。请用 bridge_read 核对结果，不要重复派单。' };
  }
  function reportRoute(result, available) {
    return { ...result, returnToOrigin: available ? 'registered' : 'unavailable', ...(!available && {
      returnMessage: hasCageOrigin
        ? '派单已受理，指挥中心未确认回推登记。请用 bridge_read 核对结果，避免重复派单。'
        : '派单已受理，当前 Claude 进程没有 Cage 回推凭证。请用 bridge_read 核对本次结果。后续派单前，请退出当前 Claude Code，从 Cage 项目列表接续同一会话。'
    }) };
  }

  async function list(args) {
    const selected = !args.target || args.target === 'all'
      ? toolTargets.filter(id => !excludedTargets.has(id) && (!optionalTargets.includes(id) || adapters[id])) : [args.target];
    const snapshot = await load();
    const now = clock();
    const live = {};
    const entries = await Promise.all(selected.map(async id => {
      if (optionalTargets.includes(id) && !adapters[id]) {
        if (cageTargets.includes(id)) throw unconfigured(id);
        return [id, { reachable: false, error: errorDetails(unconfigured(id)), sessions: [] }, 0, false];
      }
      const cached = cachedCatalog(snapshot, id, now);
      const limit = args.limit ?? 30;
      const fromCache = value => ({ ...value, sessions: value.sessions.slice(0, limit) });
      if (!args.fresh && cached && !cached.stale) return [id, fromCache(cached.value), cached.age, false];
      try {
        // Only the running sidecar knows whether the AGY desktop relay is attached.
        const hosted = id === antigravityTarget && acpDispatch
          ? await acpDispatch({ action: 'list', target: id, limit }) : null;
        const value = { reachable: true, sessions: hosted?.sessions ?? await adapters[id].list(limit) };
        live[id] = value;
        return [id, value, 0, false];
      } catch (error) {
        const failure = { reachable: false, error: errorDetails(error), sessions: [] };
        if (cached) return [id, { ...fromCache(cached.value), reachable: false, error: failure.error }, cached.age, true];
        return [id, failure, 0, false];
      }
    }));
    if (autoWake && Object.keys(live).length) {
      const update = { sampledAt: new Date(clock()).toISOString(), targets: live };
      await Promise.resolve().then(() => post('/api/catalog', update)).catch(() => {});
    }
    const cacheAgeMs = Math.max(0, ...entries.map(entry => entry[2]));
    return {
      sampledAt: new Date(now - cacheAgeMs).toISOString(), cacheAgeMs, stale: entries.some(entry => entry[3]),
      targets: Object.fromEntries(entries.map(([id, value]) => [id, value]))
    };
  }

  async function send(adapter, args) {
    const dispatchStartedAt = dispatchClock();
    const operationId = args.operationId ?? randomUUID();
    const mode = args.mode ?? 'queue';
    if (mode === 'steer') {
      if (!args.expectedTurnId || ['thinking', 'model', 'gitSummary', 'autoReadOnFinish', 'notifyOnFinish',
        'reviewTarget', 'reviewSessionId', 'reviewWorkspace'].some(key => args[key] !== undefined)) {
        return { result: 'not_sent', reason: 'invalid_turn_control' };
      }
      if (cageOrigin !== undefined && (!hasCageOrigin || !await originRequest('/api/origin-dispatch',
        { target: args.target, action: 'check', proof: cageOrigin }))) return originUnavailable;
      return controlTurn({ ...args, operationId, action: 'steer' }, host.conversationId);
    }
    if (args.expectedTurnId !== undefined) return { result: 'not_sent', reason: 'invalid_turn_control' };
    if (mode === 'queue' && queueDispatch) {
      const queued = await queueDispatch({ ...args, ...dispatchOrigin, operationId, dispatchStartedAt });
      if (queued !== undefined) return queued;
    }
    const now = clock();
    for (const [key, value] of recentSends) if (value.expiresAt <= now) recentSends.delete(key);
    const key = createHash('sha256').update(JSON.stringify([args.target, args.sessionId, args.prompt, args.model, args.thinking])).digest('hex');
    const prior = recentSends.get(key);
    if (prior) return { result: 'not_sent', reason: 'duplicate_send', operationId: prior.operationId };
    const guard = { operationId, expiresAt: Infinity };
    recentSends.set(key, guard);
    const route = { target: args.target, sessionId: args.sessionId, operationId };
    const original = hasCageOrigin;
    let reserved = false;
    try {
      if (original) {
        reserved = await originRequest('/api/origin-dispatch', { ...route, action: 'reserve', proof: cageOrigin });
        if (!reserved) { recentSends.delete(key); return originUnavailable; }
      }
      const result = await adapter.send({
        sessionId: args.sessionId, expectedWorkspace: args.expectedWorkspace, prompt: args.prompt, mode, operationId,
        ...(args.thinking !== undefined && { thinking: args.thinking }),
        ...(args.model !== undefined && { model: args.model })
      });
      if (result.result === 'not_sent') recentSends.delete(key);
      const notice = {
        action: 'send', target: args.target, sessionId: args.sessionId, workspacePath: args.expectedWorkspace,
        mode, turnId: result.turnId, beforeTurnId: result.beforeTurnId,
        ...(result.receipt !== undefined && { receipt: result.receipt }),
        ...host, operationId, dispatchStartedAt,
        ...(args.autoReadOnFinish !== undefined && { autoReadOnFinish: args.autoReadOnFinish })
      };
      if (result.result === 'accepted' && cageOrigin !== undefined) {
        const saved = await originRequest('/api/nudge', { ...notice, ...route, trackingOnly: true,
          returnToCage: original ? 'reserved' : false });
        if (saved && original) reserved = false;
        return args.autoReadOnFinish !== false ? reportRoute(result, original && saved) : result;
      }
      // 队列不可用时仍只发送一次，向支持回推登记的指挥中心核对原生投递结果。
      const checkRoute = result.result === 'accepted' && autoWake && args.autoReadOnFinish !== false && Boolean(queueDispatch);
      const confirmed = checkRoute ? await registerHostDispatch(notice, result) : result;
      if (!checkRoute && result.result === 'accepted') notify(notice);
      if (autoWake && result.result === 'accepted' && args.target === '101-codex' && args.notifyOnFinish === true) {
        let watcher = { started: false, reason: 'watcher_launch_failed' };
        try {
          if (launchWatcher) watcher = await launchWatcher({
            sessionId: args.sessionId, expectedWorkspace: args.expectedWorkspace, operationId,
            turnId: result.turnId, beforeTurnId: result.beforeTurnId
          });
        } catch { /* the accepted native receipt remains valid */ }
        return { ...confirmed, notifyWatcher: watcher };
      }
      return confirmed;
    } finally {
      if (reserved) await originRequest('/api/origin-dispatch', { ...route, action: 'release' });
      guard.expiresAt = clock() + 60_000;
    }
  }

  return async function invokeTool(name, args, reportPhase) {
    if (['bridge_send', 'bridge_create'].includes(name) && args.thinking !== undefined && !supportsThinking(args.target, args.thinking)) {
      throw new BridgeError('INVALID_ARGUMENTS', '目标端不支持所选思考强度。');
    }
    if (excludedTargets.has(args.target)) {
      throw new BridgeError('TARGET_EXCLUDED', '当前 MCP 实例禁止访问该目标。');
    }
    if (name === 'bridge_notify_main') {
      if (cageOrigin !== undefined && !hasCageOrigin) return originUnavailable;
      if (!hasCageOrigin && !host.conversationId && !acpKey) return { result: 'not_sent', reason: 'sender_unavailable' };
      const operationId = args.operationId ?? randomUUID();
      const body = { operationId, message: args.message, allowedTargets: toolTargets.filter(id => !excludedTargets.has(id)),
        ...(hasCageOrigin ? { proof: cageOrigin } : acpKey ? { acpKey } : { conversationId: host.conversationId }) };
      return await post('/api/notify-main-mcp', body, { timeoutMs: 45_000, json: true })
        || { result: 'unknown', operationId, message: '未确认送达，重试请沿用原操作编号' };
    }
    if (name.startsWith('bridge_discussion_')) {
      if (!hasCageOrigin) throw new BridgeError('CAGE_ORIGIN_REQUIRED', '讨论室需要已登记的 Cage 会话。');
      const { membersJson, ...input } = args;
      let members;
      if (membersJson !== undefined) {
        try { members = JSON.parse(membersJson); }
        catch { throw new BridgeError('INVALID_ARGUMENTS', '成员清单须为 JSON 数组。'); }
      }
      const suffix = name.slice('bridge_discussion_'.length);
      const action = suffix === 'read' && !args.roomId ? 'list' : suffix;
      const result = await post('/api/discussion-mcp', { action, ...input, members, proof: cageOrigin },
        { timeoutMs: 8000, json: true });
      return result || { error: '指挥中心讨论室不可用' };
    }
    if (name === 'bridge_answer') {
      const ok = hasCageOrigin && await originRequest('/api/origin-answer', { ...args, proof: cageOrigin });
      return ok ? { result: 'answered' } : { result: 'not_sent', reason: 'answer_not_available' };
    }
    if (name === 'bridge_create' && args.temporary === true) {
      if (cageOrigin !== undefined && !hasCageOrigin) return originUnavailable;
      if (!args.prompt?.trim()) return { result: 'not_sent', reason: 'initial_prompt_required' };
      // 只交给指挥中心创建一次。回执不明时不能改走原生接口再建一次。
      return await post('/api/temporary-create', { ...args, ...dispatchOrigin }, { timeoutMs: 90_000, json: true }).catch(() => false)
        || { result: 'unknown', reason: 'sidecar_unavailable' };
    }
    if (args.target === antigravityTarget && acpDispatch && ['bridge_create', 'bridge_status', 'bridge_read', 'bridge_interrupt'].includes(name)) {
      const result = await acpDispatch({ action: name.slice('bridge_'.length), ...args, ...dispatchOrigin });
      if (result !== undefined) return result;
    }
    if (name === 'bridge_list') return list(args);
    const adapter = adapters[args.target];
    if (!adapter && optionalTargets.includes(args.target)) throw unconfigured(args.target);
    if (name === 'bridge_create') {
      const dispatchStartedAt = dispatchClock();
      const original = hasCageOrigin && args.prompt !== undefined;
      if (original && !await originRequest('/api/origin-dispatch', { target: args.target, action: 'check', proof: cageOrigin })) {
        return originUnavailable;
      }
      const operationId = original || (autoWake && args.prompt !== undefined) ? randomUUID() : undefined;
      const result = await adapter.create({
        workspacePath: args.workspacePath, title: args.title,
        prompt: operationId ? '[AGY_BRIDGE_OP:' + operationId + ']\n' + args.prompt : args.prompt,
        ...(args.thinking !== undefined && { thinking: args.thinking }),
        ...(args.model !== undefined && { model: args.model })
      });
      if (result.result === 'created') {
        const started = args.prompt !== undefined && (result.promptDelivery === undefined || result.promptDelivery.result === 'accepted');
        const notice = {
          action: 'create', target: args.target, sessionId: result.sessionId, workspacePath: result.workspacePath,
          autoReadOnFinish: args.autoReadOnFinish !== false,
          ...host, ...(operationId && { operationId, dispatchStartedAt }),
          ...(started && { tracking: true, turnId: result.promptDelivery?.turnId, beforeTurnId: result.promptDelivery?.beforeTurnId,
            ...(result.promptDelivery?.receipt !== undefined && { receipt: result.promptDelivery.receipt }) })
        };
        if (started && cageOrigin !== undefined) {
          const saved = await originRequest('/api/nudge', { ...notice, trackingOnly: true,
            returnToCage: original ? 'created' : false,
            ...(original && { operationId, proof: cageOrigin }) });
          return args.autoReadOnFinish !== false ? reportRoute(result, original && saved) : result;
        }
        if (started && autoWake && args.autoReadOnFinish !== false) return registerHostDispatch(notice, result);
        notify(notice);
      }
      return result;
    }
    if (name === 'bridge_status') {
      let status;
      try {
        status = await adapter.status(args.sessionId);
      } catch (error) {
        if (!['PIPE_UNAVAILABLE', 'SSH_UNREACHABLE', 'NATIVE_DISCONNECTED', 'NATIVE_TIMEOUT',
          'DSH_UNAUTHORIZED', 'DSH_BRIDGE_AUTH_FAILED', 'DSH_PLUGIN_NOT_LOADED'].includes(error.code)) throw error;
        status = {
          target: args.target, sessionId: args.sessionId, state: 'offline', latestTurn: null,
          activeTurnId: null, activeFlags: [], title: null, workspacePath: null, updatedAt: null, error: errorDetails(error)
        };
      }
      if (status.state === 'active') status = { ...status, turnControls: turnControls(args.target, adapter, status) };
      const rateLimits = latestQuota(await load(), args.target, clock());
      return rateLimits ? { ...status, rateLimits } : status;
    }
    if (name === 'bridge_read') {
      const result = await adapter.read(args.sessionId, args);
      if (Array.isArray(result?.messages) && result.messages.length) {
        const turnId = result.messages.findLast(message => typeof message?.turnId === 'string' && message.turnId)?.turnId;
        notify({ action: 'read', target: args.target, sessionId: args.sessionId, ...(turnId && { turnId }) });
      }
      return result;
    }
    if (name === 'bridge_interrupt') {
      const result = await adapter.interrupt(args, reportPhase);
      if (result.result === 'accepted') {
        reportPhase?.('accepted');
        notify({ action: 'interrupt', target: args.target, sessionId: args.sessionId, turnId: result.turnId }, reportPhase);
      }
      return result;
    }
    return send(adapter, args);
  };
}

export async function serve(adapters, {
  input = process.stdin, output = process.stdout, excludedTargets = new Set(), autoWake = true, cageOriginStdin = false,
  invoke, ...options
} = {}) {
  if (cageOriginStdin) {
    excludedTargets = new Set([...excludedTargets, 'cage-claude']);
    autoWake = false;
  }
  const toolDefinitions = defineTools(toolTargets.filter(id => !excludedTargets.has(id)), autoWake, cageOriginStdin,
    options.acpKey || (options.env ?? process.env).ANTIGRAVITY_CONVERSATION_ID)
    .filter(tool => !options.acpKey || tool.name === 'bridge_notify_main');
  const toolsByName = new Map(toolDefinitions.map(tool => [tool.name, tool]));
  let invokeTool = cageOriginStdin ? null : invoke ?? createToolInvoker(adapters, { ...options, excludedTargets, autoWake });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const tasks = new Set();
  let version;
  let ready = false;
  const respond = (id, body) => ({ jsonrpc: '2.0', id, ...body });
  const error = (id, code, message) => respond(id, { error: { code, message } });

  async function handle(request) {
    if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string'
        || (Object.hasOwn(request, 'id') && typeof request.id !== 'string' && !Number.isSafeInteger(request.id))) {
      return error(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = request;
    // A notification with a write method never runs a tool.
    if (id === undefined) {
      if (method === 'notifications/initialized' && version) ready = true;
      return;
    }
    if (method === 'initialize') {
      if (version || typeof params?.protocolVersion !== 'string') {
        return error(id, -32602, 'Invalid initialization parameters');
      }
      version = versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0];
      return respond(id, { result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'native-bridge', version: manifest.version } } });
    }
    if (method === 'ping') return respond(id, { result: {} });
    if (!ready) return error(id, -32002, 'Server not initialized');
    if (method === 'tools/list') return respond(id, { result: { tools: toolDefinitions } });
    if (method !== 'tools/call') return error(id, -32601, 'Method not found');
    const tool = toolsByName.get(params?.name);
    if (!tool) return error(id, -32602, 'Unknown tool');
    let value;
    let isError = false;
    try {
      const args = params.arguments === undefined ? {} : params.arguments;
      if (excludedTargets.has(args?.target)) {
        throw new BridgeError('TARGET_EXCLUDED', '当前 MCP 实例禁止访问该目标。');
      }
      validateArgs(tool, args);
      value = await invokeTool(tool.name, args);
    } catch (cause) {
      value = { error: errorDetails(cause) };
      isError = true;
    }
    return respond(id, {
      result: {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        ...(version === '2025-11-25' && { structuredContent: value }),
        ...(isError && { isError })
      }
    });
  }

  async function handleLine(line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return error(null, -32700, 'Parse error');
    }
    if (!Array.isArray(request)) return handle(request);
    if (version !== '2025-03-26' || request.length === 0) return error(null, -32600, 'Invalid Request');
    const replies = (await Promise.all(request.map(handle))).filter(Boolean);
    return replies.length ? replies : undefined;
  }

  for await (const line of lines) {
    if (!invokeTool) {
      const proof = /^CAGE-ORIGIN (-|[0-9a-f-]{36}\.[0-9a-f-]{36}\.[0-9a-f]{64})$/.exec(line)?.[1];
      if (!proof) throw new BridgeError('INVALID_CAGE_ORIGIN', 'Cage MCP 发起会话握手失败。');
      invokeTool = createToolInvoker(adapters, { ...options, excludedTargets, autoWake: false, cageOrigin: proof === '-' ? null : proof });
      continue;
    }
    if (!line.trim()) continue;
    const task = handleLine(line).then(response => {
      if (response) output.write(JSON.stringify(response) + '\n');
    });
    tasks.add(task);
    task.then(() => tasks.delete(task), () => tasks.delete(task));
  }
  await Promise.all(tasks);
  await Promise.allSettled(Object.values(adapters).map(adapter => adapter.close?.()));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { values } = parseArgs({
      options: { 'exclude-targets': { type: 'string' }, 'no-auto-wake': { type: 'boolean' },
        'cage-origin-stdin': { type: 'boolean' }, 'notify-main-only': { type: 'boolean' } }
    });
    const exclusions = values['exclude-targets'] ?? process.env.AGENT_BRIDGE_EXCLUDE_TARGETS ?? '';
    const excludedTargets = new Set(exclusions.split(',').map(value => value.trim()).filter(Boolean));
    if ((values['exclude-targets'] !== undefined && excludedTargets.size === 0)
        || [...excludedTargets].some(id => !toolTargets.includes(id))) {
      throw new BridgeError('INVALID_ARGUMENTS', '请为 --exclude-targets 或 AGENT_BRIDGE_EXCLUDE_TARGETS 提供有效目标。');
    }
    if (values['notify-main-only']) {
      const acpKey = process.env.AGENT_BRIDGE_NOTIFY_KEY;
      if (!validHostId(acpKey)) throw new BridgeError('INVALID_ARGUMENTS', '缺少后台会话标识');
      await serve({}, { excludedTargets, acpKey });
    } else {
      const config = await readConfig();
      const originStdin = values['cage-origin-stdin'] || process.env.AGENT_NATIVE_BRIDGE_CAGE_ORIGIN_STDIN === '1';
      if (originStdin || values['no-auto-wake']) {
        await serve(createAdapters(config), {
          excludedTargets, autoWake: false, cageOriginStdin: originStdin,
          launchWatcher: input => startRemoteWatcher(config.remote, input)
        });
      } else {
        const supervisor = createSupervisor({ excludedTargets });
        try { await serve({}, { excludedTargets, invoke: supervisor.invoke }); }
        finally { supervisor.close(); }
      }
    }
  } catch (error) {
    process.stderr.write(errorDetails(error).message + '\n');
    process.exitCode = 1;
  }
}
