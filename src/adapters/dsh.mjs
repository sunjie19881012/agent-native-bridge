import { createHash, randomUUID } from 'node:crypto';
import { formatConversation, publicMessage } from '../shared/conversation.mjs';
import { createdSession, creationFailure, matchesWorkspace, workspaceProjects } from '../shared/creation.mjs';
import { BridgeError, notSent, preflightFailure, unknownOutcome } from '../shared/errors.mjs';
import { checkIdentity, sendBlocked, sessionView, uuidPattern, withLatest, workspaceKey } from '../shared/state.mjs';

const actions = new Set(['list', 'inspect', 'conversation', 'models', 'createWithModel', 'sendWithModel',
  'createWithSettings', 'sendWithSettings', 'create', 'send', 'interrupt']);
const mismatch = () => new BridgeError('SESSION_IDENTITY_MISMATCH', 'DSH 会话、主机或工作区与目标不符。');
const invalid = () => new BridgeError('DSH_INVALID_RESPONSE', 'DSH Bridge 回执格式有误。');

function nativeRequestId(target, sessionId, operationId) {
  if (uuidPattern.test(operationId)) return operationId;
  const bytes = createHash('sha256').update(JSON.stringify([target, sessionId, operationId])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function latestTurn(view) {
  if (typeof view.latestTurn?.id === 'string' && typeof view.latestTurn.status === 'string') {
    return { id: view.latestTurn.id, status: view.latestTurn.status };
  }
  if (typeof view.activeExecutionId === 'string' && view.activeExecutionId) {
    const ordinal = /:\d+:(\d+)$/.exec(view.activeExecutionId)?.[1];
    return { id: ordinal ?? view.activeExecutionId, status: 'inProgress' };
  }
  const final = Array.isArray(view.messages) && view.messages.findLast(message => message?.role === 'assistant'
    && message.completed === true && typeof message.turnId === 'string');
  return final ? { id: final.turnId, status: 'completed' } : null;
}

function toPublicMessage(row, conceal) {
  if (!['user', 'assistant'].includes(row?.role) || typeof row.text !== 'string') return null;
  const user = row.role === 'user';
  return publicMessage({
    turnId: row.turnId,
    item: {
      id: row.id, type: user ? 'userMessage' : 'agentMessage', truncated: row.truncated === true,
      ...(user ? {
        clientId: row.text.startsWith('[AGY_BRIDGE_OP:') ? undefined : row.operationId,
        content: [{ type: 'text', text: conceal(row.text) }]
      }
        : { text: conceal(row.text), phase: row.phase ?? (row.completed ? 'final_answer' : 'commentary') })
    }
  });
}

export class DshAdapter {
  constructor(target, config, { fetch = globalThis.fetch } = {}) {
    this.target = target;
    this.endpoint = config.dsh[target];
    this.workspaces = config.workspaces[target] ?? {};
    this.fetch = fetch;
    this.cookie = undefined;
    this.login = undefined;
  }

  async exchangeCookie() {
    this.login ??= (async () => {
      const { baseUrl, bridgeToken, requestTimeoutMs } = this.endpoint;
      const url = new URL('/', baseUrl);
      url.searchParams.set('auth', bridgeToken);
      try {
        const response = await this.fetch(url, {
          method: 'GET', redirect: 'manual', headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(requestTimeoutMs)
        });
        const cookie = response.headers.get('set-cookie')?.match(/(?:^|,\s*)(dsh_bridge_auth=[a-f0-9]{48})(?:;|$)/i)?.[1];
        if (response.status !== 302 || response.headers.get('location') !== '/' || !cookie) throw invalid();
        this.cookie = cookie;
        return cookie;
      } catch {
        throw new BridgeError('DSH_BRIDGE_AUTH_FAILED', 'DSH Bridge 访问令牌无法建立会话。');
      }
    })().finally(() => { this.login = undefined; });
    return this.login;
  }

  async call(action, input = {}) {
    if (!actions.has(action)) throw new BridgeError('NATIVE_TOOL_UNAVAILABLE', 'DSH 不支持此桥接操作。');
    const { baseUrl, token, bridgeToken, requestTimeoutMs, id, environmentId } = this.endpoint;
    const body = JSON.stringify({ action, input, hostId: id, environmentId, target: this.target });
    if (Buffer.byteLength(body) > 128 * 1024) throw new BridgeError('DSH_REQUEST_TOO_LARGE', 'DSH 请求超过 128 KiB。');
    const post = async cookie => {
      try {
        return await this.fetch(new URL('/api/agent-command-center', baseUrl), {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
          headers: { 'Content-Type': 'application/json', 'X-Command-Center-Token': token, ...(cookie && { Cookie: cookie }) }, body
        });
      } catch (error) {
        if (['TimeoutError', 'AbortError'].includes(error?.name)) throw new BridgeError('NATIVE_TIMEOUT', 'DSH Bridge 请求超时。');
        throw new BridgeError('NATIVE_DISCONNECTED', 'DSH Bridge 连接中断。');
      }
    };
    const used = this.cookie;
    let response = await post(used);
    // A definite authentication rejection happens before the collaboration action.
    if (response.status === 401 && bridgeToken) {
      const cookie = this.cookie && this.cookie !== used ? this.cookie : await this.exchangeCookie();
      response = await post(cookie);
    }
    if (response.status === 401 || response.status === 403) throw new BridgeError('DSH_UNAUTHORIZED', 'DSH 指挥中心连接未授权。');
    if (response.status === 404) throw new BridgeError('DSH_PLUGIN_NOT_LOADED', '请检查 DSH 指挥中心插件版本及配对配置。');
    let envelope;
    try { envelope = await response.json(); } catch { throw invalid(); }
    if (!response.ok || envelope?.ok !== true) {
      const rejected = new BridgeError('DSH_REJECTED', 'DSH Bridge 拒绝了请求。');
      if (envelope?.error?.code === 'BINDING_MISMATCH') throw mismatch();
      if (envelope?.error?.code === 'OPERATION_CONFLICT') throw new BridgeError('OPERATION_CONFLICT', '该操作编号已用于其他消息。');
      if (['MODEL_UNSUPPORTED', 'APPROVAL_MODE_UNSUPPORTED', 'UNKNOWN_ACTION', 'MODEL_BUSY'].includes(envelope?.error?.code)) {
        throw new BridgeError(envelope.error.code, 'DSH 未应用会话设置');
      }
      throw rejected;
    }
    if (!envelope.result || typeof envelope.result !== 'object') throw invalid();
    return envelope.result;
  }

  checkHost(value) {
    if (value?.hostId !== this.endpoint.id
        || (value.environmentId !== undefined && value.environmentId !== this.endpoint.environmentId)) throw mismatch();
  }

  conceal(text) {
    if (typeof text !== 'string') return text;
    const credentials = [this.endpoint.token, this.endpoint.bridgeToken, this.cookie?.split('=')[1]];
    for (const value of credentials) {
      if (value) text = text.replaceAll(value, '[已遮盖]');
    }
    return text;
  }

  async directory() {
    const result = await this.call('list');
    this.checkHost(result);
    if (!Array.isArray(result.tasks)) throw invalid();
    return result.tasks.filter(task => typeof task?.nativeTaskId === 'string' && task.nativeTaskId
      && workspaceKey(this.target, task.workspacePath));
  }

  identity(sessionId, tasks, expectedWorkspace) {
    const candidates = tasks.filter(task => task.nativeTaskId === sessionId);
    if (candidates.length !== 1) throw mismatch();
    const task = candidates[0];
    const identity = { id: task.nativeTaskId, cwd: task.workspacePath };
    const pinned = Object.hasOwn(this.workspaces, sessionId) ? this.workspaces[sessionId] : undefined;
    checkIdentity(this.target, identity, sessionId, pinned, expectedWorkspace);
    return { nativeTaskId: sessionId, workspacePath: task.workspacePath };
  }

  checkSession(view, identity, independent = true) {
    this.checkHost(view);
    checkIdentity(this.target, { id: view.nativeTaskId, cwd: view.workspacePath }, identity.nativeTaskId, identity.workspacePath);
    if (independent && view.independent !== true) throw mismatch();
  }

  async models(sessionId) {
    const tasks = sessionId ? await this.directory() : [];
    const identity = sessionId ? this.identity(sessionId, tasks) : {};
    const result = await this.call('models', identity);
    this.checkHost(result);
    if (result.session) result.session.approvalMode ??= tasks.find(task => task.nativeTaskId === sessionId)?.approvalMode;
    return result;
  }

  view(row, identity) {
    const approval = row.state === 'approval' || row.state === 'waiting_approval' || row.approvalCount > 0;
    const latest = latestTurn(row);
    const thread = {
      id: identity.nativeTaskId, cwd: identity.workspacePath, title: this.conceal(row.title),
      model: row.model?.provider && row.model?.model ? row.model.provider + '/' + row.model.model : undefined,
      reasoningEffort: row.model?.reasoningEffort,
      status: { type: row.state, activeFlags: approval ? ['waitingOnApproval'] : [] },
      activeTurnId: row.activeExecutionId, updatedAt: row.updatedAt ?? row.createdAt
    };
    const view = withLatest(sessionView(this.target, thread, null, approval), latest);
    if (typeof row.approvalMode === 'string') view.runtime = { ...view.runtime, approvalMode: row.approvalMode };
    if (view.state === 'active' && row.activeExecutionId) {
      const modes = Array.isArray(row.deliveryModes) ? row.deliveryModes : [];
      view.turnControls = modes.filter(mode => mode === 'interrupt' || (mode === 'steer' && row.turnBoundSteer === true));
    }
    return { ...view, activeTurnId: row.activeExecutionId ?? null };
  }

  async inspect(sessionId, expectedWorkspace, tasks) {
    tasks ??= await this.directory();
    const identity = this.identity(sessionId, tasks, expectedWorkspace);
    const result = await this.call('inspect', identity);
    this.checkSession(result, identity);
    result.approvalMode ??= tasks.find(task => task.nativeTaskId === sessionId)?.approvalMode;
    return { identity, status: this.view(result, identity), deliveryModes: result.deliveryModes };
  }

  listed(task) {
    const view = sessionView(this.target, {
      id: task.nativeTaskId, cwd: task.workspacePath, title: this.conceal(task.title),
      status: task.running ? 'active' : 'idle', updatedAt: task.updatedAt ?? task.createdAt
    });
    if (typeof task.approvalMode === 'string') view.runtime = { ...view.runtime, approvalMode: task.approvalMode };
    return view;
  }

  async projects() {
    return workspaceProjects(this.target, (await this.directory()).map(task => ({ path: task.workspacePath })));
  }

  async list(limit) {
    const tasks = (await this.directory()).slice(0, limit);
    return Promise.all(tasks.map(async task => {
      if (!task.running) return this.listed(task);
      try { return (await this.inspect(task.nativeTaskId, undefined, tasks)).status; }
      catch { return this.listed(task); }
    }));
  }

  async heartbeat({ sessionIds }) {
    const tasks = await this.directory();
    const ids = new Set([...sessionIds, ...tasks.filter(task => task.running).map(task => task.nativeTaskId)]);
    const sessions = [];
    for (const id of ids) {
      try { sessions.push((await this.inspect(id, undefined, tasks)).status); }
      catch { /* another listed session may still be readable */ }
    }
    const exact = new Map(sessions.map(row => [row.sessionId, row]));
    return { sessions, catalog: tasks.slice(0, 100).map(task => exact.get(task.nativeTaskId) ?? this.listed(task)) };
  }

  async status(sessionId) {
    return (await this.inspect(sessionId)).status;
  }

  async read(sessionId, { limit = 3, cursor, maxChars = 50_000, turnId, includeTurnStatus = false } = {}) {
    const identity = this.identity(sessionId, await this.directory());
    const selected = [];
    const completed = new Set();
    const seen = new Set();
    let offset = 0;
    if (typeof cursor === 'string' && cursor.startsWith('part:')) {
      const match = /^part:(\d+):([A-Za-z0-9_-]+)$/.exec(cursor);
      if (!match || !Number.isSafeInteger(Number(match[1]))) throw invalid();
      offset = Number(match[1]);
      cursor = match[2];
    }
    let nextCursor = cursor;
    let response;
    let observedMessages;
    for (let page = 0; page < (turnId ? 12 : 1); page++) {
      response = await this.call('conversation', { ...identity, limit, ...(nextCursor && { cursor: nextCursor }) });
      this.checkSession(response, identity, false);
      if (!Array.isArray(response.messages)) throw invalid();
      if (!observedMessages && response.messages.some(row => row?.role === 'assistant' && typeof row.turnId === 'string'
          && typeof row.id === 'string' && row.completed === undefined && !row.phase)) {
        const observed = await this.call('inspect', identity);
        this.checkSession(observed, identity);
        observedMessages = new Map((observed.messages ?? []).filter(row => typeof row?.id === 'string').map(row => [row.id, row]));
      }
      let nextAssistantTurn;
      for (const raw of response.messages.slice(-limit).reverse()) {
        let message = raw;
        if (raw?.role === 'assistant') {
          const observed = observedMessages?.get(raw.id);
          nextAssistantTurn = raw.turnId;
          if (observed?.turnId === raw.turnId && typeof observed?.completed === 'boolean') {
            message = { ...raw, completed: raw.completed ?? observed.completed };
          }
        } else if (raw?.role === 'user') {
          if (!raw.turnId && nextAssistantTurn) message = { ...raw, turnId: nextAssistantTurn };
          nextAssistantTurn = undefined;
        }
        if (includeTurnStatus && message?.role === 'assistant' && message.completed === true && typeof message.turnId === 'string') {
          completed.add(message.turnId);
        }
        if (!turnId || message?.turnId === turnId) selected.push(message);
      }
      nextCursor = typeof response.nextCursor === 'string' ? response.nextCursor : null;
      if (selected.length >= limit || !nextCursor || seen.has(nextCursor)) break;
      seen.add(nextCursor);
    }
    const messages = [];
    let remaining = Math.min(maxChars, 50_000);
    for (const row of selected.slice(0, limit)) {
      const message = toPublicMessage(row, text => this.conceal(text));
      if (!message) continue;
      if (offset > message.text.length || (offset && /[\uDC00-\uDFFF]/.test(message.text.charAt(offset)))) throw invalid();
      const total = message.text.length;
      let end = Math.min(total, offset + remaining);
      if (end < total && /[\uD800-\uDBFF]/.test(message.text[end - 1])) end--;
      if (end === offset && !messages.length && total > offset) throw new BridgeError('INVALID_LIMIT', '请将 maxChars 提高到至少 2。');
      if (end > offset) messages.push({ ...message, text: message.text.slice(offset, end),
        truncated: message.truncated || end < total,
        ...((offset || end < total) && { offset, totalChars: total }) });
      if (end < total) {
        if (row.resumeCursor) nextCursor = 'part:' + end + ':' + row.resumeCursor;
        break;
      }
      remaining -= end - offset;
      offset = 0;
    }
    const view = formatConversation({
      target: this.target, sessionId, workspacePath: identity.workspacePath,
      messages,
      nextCursor,
      pageTruncated: response.pageTruncated === true || response.messages.length > limit
    }, maxChars);
    return includeTurnStatus ? { ...view, recentTurns: [...completed].map(id => ({ id, status: 'completed' })) } : view;
  }

  async send({ sessionId, expectedWorkspace, prompt, operationId = randomUUID(), mode = 'queue', expectedTurnId, model, thinking, approvalMode }) {
    let observed;
    try { observed = await this.inspect(sessionId, expectedWorkspace ?? null); }
    catch (error) { return preflightFailure(error, operationId); }
    if (mode === 'steer') {
      if (!expectedTurnId || observed.status.state !== 'active' || observed.status.activeTurnId !== expectedTurnId) {
        return notSent('target_execution_changed');
      }
      if (!observed.status.turnControls?.includes('steer') || model || thinking || approvalMode) return notSent('delivery_mode_unsupported');
    }
    const blocked = sendBlocked(observed.status, mode);
    if (blocked) return blocked;
    if (Array.isArray(observed.deliveryModes) && !observed.deliveryModes.includes(mode)) return notSent('delivery_mode_unsupported');
    const nativeId = nativeRequestId(this.target, sessionId, operationId);
    try {
      const result = await this.call(approvalMode ? 'sendWithSettings' : model || thinking ? 'sendWithModel' : 'send', {
        ...(approvalMode && { approvalMode }),
        ...(model && { model }), ...(thinking && { thinking }),
        ...(mode === 'steer' && { expectedExecutionId: expectedTurnId }),
        ...observed.identity, operationId: nativeId, deliveryMode: mode, prompt: '[AGY_BRIDGE_OP:' + operationId + ']\n' + prompt
      });
      if (result.result === 'not_sent' && result.reason === 'execution_changed') return notSent('target_execution_changed');
      if (result.result === 'not_sent') return notSent(['approval_pending', 'native_resume_required'].includes(result.reason) ? result.reason : 'native_rejected');
      if (result.result !== 'accepted' || result.receipt?.nativeTaskId !== sessionId
          || result.receipt.nativeOperationId !== nativeId) return unknownOutcome(operationId);
      if (mode === 'steer') return result.receipt.steeredExecutionId === expectedTurnId
        ? { result: 'accepted', operationId, sessionId, turnId: expectedTurnId, effectiveDelivery: 'steer' }
        : unknownOutcome(operationId);
      return { result: 'accepted', operationId, sessionId, turnId: null, beforeTurnId: observed.status.latestTurn?.id ?? null };
    } catch (error) {
      if (error.code === 'MODEL_BUSY') return notSent(mode === 'queue' ? 'queue_waiting_for_idle' : 'state_changed_before_send');
      if (error.code === 'OPERATION_CONFLICT') return notSent('operation_conflict');
      if (error.code === 'APPROVAL_MODE_UNSUPPORTED' || approvalMode && error.code === 'UNKNOWN_ACTION') return notSent('approval_mode_unsupported');
      if (['MODEL_UNSUPPORTED', 'UNKNOWN_ACTION'].includes(error.code)) return notSent('model_unsupported');
      if (['DSH_REQUEST_TOO_LARGE', 'DSH_UNAUTHORIZED', 'DSH_BRIDGE_AUTH_FAILED', 'SESSION_IDENTITY_MISMATCH'].includes(error.code)) {
        return preflightFailure(error, operationId);
      }
      return unknownOutcome(operationId);
    }
  }

  async interrupt({ sessionId, expectedWorkspace, expectedTurnId }) {
    let observed;
    try { observed = await this.inspect(sessionId, expectedWorkspace ?? null); }
    catch (error) { return preflightFailure(error); }
    if (observed.status.state !== 'active' || observed.status.activeTurnId !== expectedTurnId) return notSent('target_execution_changed');
    if (Array.isArray(observed.deliveryModes) && !observed.deliveryModes.includes('interrupt')) return notSent('delivery_mode_unsupported');
    try {
      const result = await this.call('interrupt', { ...observed.identity, expectedExecutionId: expectedTurnId, operationId: randomUUID() });
      if (result.result === 'not_sent') return notSent(result.reason === 'approval_pending' ? 'approval_pending' : 'target_execution_changed');
      return result.result === 'accepted' && result.receipt?.stoppedExecutionId === expectedTurnId
        ? { result: 'accepted', sessionId, turnId: expectedTurnId } : unknownOutcome();
    } catch { return unknownOutcome(); }
  }

  async create({ workspacePath, title, prompt, operationId, model, thinking, approvalMode }) {
    const suffix = operationId
      ? nativeRequestId(this.target, 'create:' + workspaceKey(this.target, workspacePath), operationId) : randomUUID();
    let sessionId = 'session-command-center-' + suffix;
    let anchor, view;
    try {
      const tasks = await this.directory();
      // 升级前已受理的同一操作沿用原会话，避免重试时重复创建。
      if (operationId && !tasks.some(entry => entry.nativeTaskId === sessionId)
          && tasks.some(entry => entry.nativeTaskId === 'session-collab-' + suffix)) sessionId = 'session-collab-' + suffix;
      if (operationId && tasks.some(entry => entry.nativeTaskId === sessionId)) {
        const existing = await this.inspect(sessionId, workspacePath, tasks);
        view = existing.status;
      } else {
        const task = tasks.find(entry => matchesWorkspace(this.target, entry.workspacePath, workspacePath));
        if (!task) return notSent('workspace_not_found');
        anchor = (await this.inspect(task.nativeTaskId, workspacePath, tasks)).identity;
      }
    } catch (error) {
      return preflightFailure(error);
    }
    try {
      if (!view) {
        view = await this.call(approvalMode ? 'createWithSettings' : model || thinking ? 'createWithModel' : 'create', { ...anchor, sessionId, title,
          ...(approvalMode ? { approvalMode } : { preferAuto: true }),
          ...(model && { model }), ...(thinking && { thinking }) });
        this.checkSession(view, { nativeTaskId: sessionId, workspacePath: anchor.workspacePath });
      }
    } catch (error) {
      if (error.code === 'APPROVAL_MODE_UNSUPPORTED' || approvalMode && error.code === 'UNKNOWN_ACTION') return { ...notSent('approval_mode_unsupported'), sessionId };
      if (['MODEL_UNSUPPORTED', 'UNKNOWN_ACTION', 'MODEL_BUSY'].includes(error.code)) return { ...notSent('model_unsupported'), sessionId };
      return { ...creationFailure(error), sessionId };
    }
    const actual = view.runtime ?? this.view(view, { nativeTaskId: sessionId, workspacePath }).runtime;
    if (approvalMode && actual?.approvalMode !== approvalMode) return { ...notSent('approval_mode_unsupported'), sessionId };
    if (model && actual?.model !== model || thinking && actual?.thinking !== thinking) {
      return { ...notSent('model_unsupported'), sessionId };
    }
    const created = createdSession(this.target, sessionId, view.workspacePath, title);
    if (prompt !== undefined) created.promptDelivery = await this.send({ sessionId, expectedWorkspace: view.workspacePath, prompt, operationId });
    return created;
  }
}
