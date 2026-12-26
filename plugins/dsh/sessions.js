import { createHash, timingSafeEqual } from 'node:crypto';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const modelId = value => value?.provider && value.model ? value.provider + '/' + value.model : undefined;
const currentModel = ({ agent, events }) =>
  agent?.model?.current() ?? events.findLast(e => e.type === 'model/selection')?.data;
const operation = message => message?.source?.kind === 'user' ? message.source.rpcId : null;
const queued = agent => [...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])];

class RequestError extends Error {}
function reject(code = 'BINDING_MISMATCH') { throw new RequestError(code); }

function activeId(agent) {
  if (agent?.status !== 'running') return null;
  const start = agent.session.snapshotEvents().findLast(e => e.type === 'turn/start');
  return start ? [agent.id, start.seq, start.data.turn].join(':') : null;
}

function approvals(events) {
  const pending = new Set();
  for (const event of events) {
    if (event.type === 'approval/asked') pending.add(event.data.id);
    if (event.type === 'approval/decided') pending.delete(event.data.id);
    if (event.type === 'turn/end') pending.clear();
  }
  return pending.size;
}

// 只读取用户和助手的公开文本。分页位置绑定原会话和创建时间。
function conversation({ header, events }, { cursor, limit = 20 }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 40) reject('INVALID_LIMIT');
  const key = JSON.stringify([header.id, header.cwd, header.createdAt]);
  let before = Infinity;
  if (cursor != null) {
    try {
      const page = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (page.key !== key || !Number.isSafeInteger(page.before) || page.before < 0) reject('INVALID_CURSOR');
      before = page.before;
    } catch { reject('INVALID_CURSOR'); }
  }
  const completed = new Set(), messages = [];
  let size = 0;
  let nextCursor = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const { seq, type, data } = events[i];
    if (type === 'turn/end' && data.reason?.kind === 'completed') completed.add(data.turn);
    if (seq >= before || !['user/message', 'assistant/message'].includes(type)) continue;
    const user = type === 'user/message';
    if (user && data.source && data.source.kind !== 'user') continue;
    const content = user ? data.content : data.message?.content;
    const text = content?.filter(p => p.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n');
    if (!text) continue;
    if (messages.length === limit || size >= 100_000) {
      nextCursor = Buffer.from(JSON.stringify({ key, before: Number(messages.at(-1).id) })).toString('base64url');
      break;
    }
    size += text.length;
    messages.push({ id: String(seq), role: user ? 'user' : 'assistant', text,
      // 续读从这条消息开始，新增消息不会改变分页位置。脱敏后再按字符切分。
      resumeCursor: Buffer.from(JSON.stringify({ key, before: seq + 1 })).toString('base64url'),
      truncated: false, operationId: user ? operation(data) : null,
      turnId: user ? null : String(data.turn), completed: !user && completed.has(data.turn) && !data.interrupted });
  }
  return { messages: messages.reverse(), nextCursor };
}

class Sessions {
  constructor(ctx, waiting) {
    this.ctx = ctx;
    this.waiting = waiting;
    this.controller = ctx.sessionController;
  }

  presets() { return this.ctx.get?.('permissionPresets') ?? this.ctx.permissionPresets; }
  modes() { return (this.presets()?.names ?? []).filter(mode => ['workspace-write', 'auto'].includes(mode)); }
  approval(agent) {
    if (agent?.session) {
      try { return this.presets()?.current(agent.session); } catch { return undefined; }
    }
  }

  workspace(id) {
    const registry = this.ctx.workspaceRegistry;
    if (new Set(registry.archivedSessionIds).has(id)) return;
    return registry.list().find(w => w.sessionIds.includes(id));
  }

  async list() {
    const { items } = await this.controller.list({}, new AbortController().signal);
    const registry = this.ctx.workspaceRegistry;
    const visible = new Set(registry.list().flatMap(w => w.sessionIds));
    for (const id of registry.archivedSessionIds ?? []) visible.delete(id);
    return { tasks: items.filter(s => s.cwd && visible.has(s.sessionId) && !s.parentSessionId && !s.isSeeded
      && s.origin !== 'subagent').map(s => ({
      nativeTaskId: s.sessionId, workspacePath: s.cwd, title: s.projections?.values?.title || s.sessionId,
      approvalMode: this.approval(this.ctx.agents.get(s.sessionId)) ?? s.projections?.values?.permissions?.currentValue,
      running: s.running, updatedAt: s.updatedAt, createdAt: s.createdAt
    })) };
  }

  async inspectStored(id) {
    if (typeof this.controller.inspect === 'function') return this.controller.inspect(id);
    // DSH 0.3 将只读观察移到 sessionQuery。及时释放读取快照，避免激活历史会话。
    const query = this.ctx.get?.('sessionQuery') ?? this.ctx.sessionQuery;
    const observation = await query.observeSession(id);
    try { return { meta: observation.header, events: observation.events }; }
    finally { observation[Symbol.dispose](); }
  }

  async read({ nativeTaskId: id, workspacePath }) {
    if (!id || typeof id !== 'string' || !workspacePath || typeof workspacePath !== 'string' || !this.workspace(id)) reject();
    const agent = this.ctx.agents.get(id);
    const { meta: header, events } = agent?.session
      ? { meta: agent.session.header, events: agent.session.snapshotEvents() }
      : await this.inspectStored(id);
    if (header.id !== id || header.cwd !== workspacePath || header.parentSession || header.isSeeded
        || header.origin === 'subagent') reject();
    return { agent, header, events };
  }

  snapshot({ agent, header, events }) {
    const pending = this.waiting.get(header.id) || approvals(events);
    const last = events.findLast(e => e.type === 'turn/start');
    const end = last && events.findLast(e => e.type === 'turn/end' && e.seq > last.seq && e.data.turn === last.data.turn);
    const activeExecutionId = activeId(agent);
    const paused = !agent && last && !end;
    const state = pending ? 'approval' : paused ? 'paused' : agent?.status === 'running' ? 'active' : 'idle';
    const status = activeExecutionId ? 'inProgress' : end?.data.reason?.kind;
    return {
      nativeTaskId: header.id, workspacePath: header.cwd, independent: true, state, activeExecutionId,
      title: events.findLast(e => e.type === 'session/title')?.data.title || header.id,
      latestTurn: status && last ? { id: String(last.data.turn), status } : null,
      deliveryModes: ['queue', 'steer', 'interrupt'], turnBoundSteer: true, approvalCount: pending,
      createdAt: header.createdAt, updatedAt: events.at(-1)?.timestamp,
      model: currentModel({ agent, events }), approvalMode: this.approval(agent)
    };
  }

  catalog() {
    if (typeof this.controller.modelCatalog === 'function') return this.controller.modelCatalog();
    const models = this.ctx.get?.('modelController') ?? this.ctx.modelController;
    return models.catalog();
  }

  async models(input) {
    const catalog = await this.catalog();
    const models = catalog.groups.flatMap(group => group.models.map(item => ({
      id: group.id + '/' + item.id, label: group.name + ' · ' + item.name,
      efforts: item.reasoning?.efforts?.map(e => e.id) ?? [], defaultThinking: item.reasoning?.defaultEffort
    })));
    const approvalModes = this.modes();
    const result = { models, defaultModel: modelId(catalog.default), approvalModes,
      defaultApprovalMode: approvalModes.includes('auto') ? 'auto' : this.presets()?.defaultPreset,
      defaultThinking: catalog.default?.reasoningEffort ?? models.find(m => m.id === modelId(catalog.default))?.defaultThinking };
    if (input.nativeTaskId) {
      const observed = await this.read(input), actual = currentModel(observed);
      result.session = { model: modelId(actual), thinking: actual?.reasoningEffort, approvalMode: this.approval(observed.agent) };
    }
    return result;
  }

  async selection(input, current) {
    if (input.approvalMode !== undefined && !this.modes().includes(input.approvalMode)) reject('APPROVAL_MODE_UNSUPPORTED');
    if (input.model === undefined && input.thinking === undefined) return;
    const catalog = await this.catalog();
    const id = input.model ?? modelId(current ?? catalog.default);
    const matches = catalog.groups.flatMap(group => group.models.filter(m => group.id + '/' + m.id === id)
      .map(entry => ({ provider: group.id, entry })));
    if (matches.length !== 1) reject('MODEL_UNSUPPORTED');
    const { provider, entry } = matches[0];
    if (input.thinking !== undefined && !entry.reasoning?.efforts?.some(e => e.id === input.thinking)) reject('MODEL_UNSUPPORTED');
    const selected = { provider, model: entry.id, ...(input.thinking && { reasoningEffort: input.thinking }) };
    await this.ctx.llm.resolveCallConfig(selected);
    return selected;
  }

  async configure(identity, selected, mode, expectedModel) {
    if (!selected && mode === undefined) return;
    const agent = this.ctx.agents.get(identity.nativeTaskId) ?? (await this.controller.resolveAgent(identity.nativeTaskId)).agent;
    const observed = await this.read(identity);
    if (!agent?.session || agent !== observed.agent || agent.status !== 'idle' || this.snapshot(observed).state !== 'idle'
        || queued(agent).length) reject('MODEL_BUSY');
    // 只调整目标会话，保留 DSH 的原生审批准入检查和全局默认设置。
    if (selected) {
      if (expectedModel && modelId(currentModel(observed)) !== expectedModel) reject('MODEL_BUSY');
      agent.model.select(selected);
      const actual = agent.model.current();
      if (modelId(actual) !== modelId(selected) || selected.reasoningEffort && actual.reasoningEffort !== selected.reasoningEffort)
        reject('MODEL_UNSUPPORTED');
    }
    if (mode !== undefined) {
      if (!this.modes().includes(mode)) reject('APPROVAL_MODE_UNSUPPORTED');
      try { this.presets().set(agent.session, mode); } catch { reject('APPROVAL_MODE_UNSUPPORTED'); }
      if (this.approval(agent) !== mode) reject('APPROVAL_MODE_UNSUPPORTED');
    }
  }

  async create(input) {
    const { sessionId, title } = input;
    if (typeof sessionId !== 'string' || !sessionId.startsWith('session-command-center-')
        || !uuid.test(sessionId.slice('session-command-center-'.length)) || typeof title !== 'string' || !title.trim()) reject('INVALID_CREATE');
    const selected = await this.selection(input);
    await this.read(input);
    const workspace = this.workspace(input.nativeTaskId);
    if (!workspace) reject();
    const created = await this.controller.create({ sessionId, workspaceId: workspace.id });
    if (created.sessionId !== sessionId) reject();
    const identity = { nativeTaskId: sessionId, workspacePath: input.workspacePath };
    await this.read(identity);
    const mode = input.approvalMode ?? (input.preferAuto === true && this.modes().includes('auto') ? 'auto' : undefined);
    await this.configure(identity, selected, mode);
    await this.controller.rename({ sessionId, title });
    return this.snapshot(await this.read(identity));
  }

  async send(input) {
    const { nativeTaskId: sessionId, operationId: requestId, deliveryMode: mode, prompt } = input;
    if (typeof requestId !== 'string' || !uuid.test(requestId) || !['queue', 'steer'].includes(mode)
        || typeof prompt !== 'string' || !prompt.trim()) reject('INVALID_SEND');
    const observed = await this.read(input);
    const receipt = { result: 'accepted', receipt: { nativeOperationId: requestId, nativeTaskId: sessionId } };
    if (mode === 'steer') {
      const before = this.snapshot(observed);
      if (before.approvalCount) return { result: 'not_sent', reason: 'approval_pending' };
      if (!before.activeExecutionId || input.expectedExecutionId !== before.activeExecutionId) {
        return { result: 'not_sent', reason: 'execution_changed' };
      }
      if (input.model || input.thinking || input.approvalMode) reject('INVALID_SEND');
      receipt.receipt.steeredExecutionId = before.activeExecutionId;
    }
    const previous = observed.events.find(e => e.type === 'user/message' && operation(e.data) === requestId)?.data
      ?? queued(observed.agent).find(m => operation(m) === requestId);
    if (previous) {
      if (previous.content?.length !== 1 || previous.content[0].text !== prompt) reject('OPERATION_CONFLICT');
      return receipt;
    }
    // 插队核对轮次后直接调用原生接口，不切换设置或异步等待。
    if (mode === 'queue') {
      const current = currentModel(observed);
      const selected = await this.selection(input, current);
      await this.configure(input, selected, input.approvalMode, input.model ? undefined : modelId(current));
      const before = this.snapshot(await this.read(input));
      if (before.state === 'approval') return { result: 'not_sent', reason: 'approval_pending' };
      if (before.state === 'paused') return { result: 'not_sent', reason: 'native_resume_required' };
    }
    const result = await this.controller.prompt({ sessionId, requestId, mode, content: [{ type: 'text', text: prompt }] },
      new AbortController().signal);
    return result.accepted === true ? receipt : { result: 'unknown' };
  }

  async interrupt(input) {
    const observed = await this.read(input);
    const active = activeId(observed.agent);
    if (!active || active !== input.expectedExecutionId) return { result: 'not_sent', reason: 'execution_changed' };
    if (this.snapshot(observed).approvalCount) return { result: 'not_sent', reason: 'approval_pending' };
    // 核对与取消之间不异步等待，避免打断之后启动的轮次。
    const result = this.controller.cancel({ sessionId: input.nativeTaskId });
    return result.accepted === true ? { result: 'accepted', receipt: { stoppedExecutionId: active } } : { result: 'unknown' };
  }

  async call(action, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) reject('INVALID_INPUT');
    if (action === 'list') return this.list();
    if (action === 'models') return this.models(input);
    if (action === 'inspect') return this.snapshot(await this.read(input));
    if (action === 'conversation') {
      const observed = await this.read(input);
      return { ...this.snapshot(observed), ...conversation(observed, input) };
    }
    if (action === 'interrupt') return this.interrupt(input);
    if (['sendWithSettings', 'createWithSettings'].includes(action)) {
      if (!this.modes().includes(input.approvalMode)) reject('APPROVAL_MODE_UNSUPPORTED');
    } else if (input.approvalMode !== undefined) reject('UNKNOWN_ACTION');
    if (['create', 'createWithModel', 'createWithSettings'].includes(action)) return this.create(input);
    if (['send', 'sendWithModel', 'sendWithSettings'].includes(action)) return this.send(input);
    reject('UNKNOWN_ACTION');
  }
}

export function registerSessions(ctx, pairing, target) {
  const { hostId, environmentId, tokenHash } = pairing;
  if (target !== pairing.target || typeof hostId !== 'string' || !hostId.trim() || typeof environmentId !== 'string'
      || !environmentId.trim() || typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) reject('INVALID_PAIRING');
  const expected = Buffer.from(tokenHash, 'hex');
  const waiting = new Map();
  const sessions = new Sessions(ctx, waiting);
  const sending = new Map();
  for (const event of ['approval/request', 'user-questions/request']) {
    ctx.on(event, async (request, next) => {
      const id = request.agent?.id;
      if (!id) return next();
      waiting.set(id, (waiting.get(id) ?? 0) + 1);
      try { return await next(); }
      finally {
        const count = waiting.get(id) - 1;
        if (count) waiting.set(id, count);
        else waiting.delete(id);
      }
    });
  }
  const error = (status, code) => Response.json({ ok: false, error: { code } }, { status });
  ctx.connection.fetch.register({
    path: '/api/agent-command-center', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.method !== 'POST') return error(405, 'METHOD_NOT_ALLOWED');
      const token = request.headers.get('x-command-center-token');
      if (!token || token.length < 32 || !timingSafeEqual(createHash('sha256').update(token).digest(), expected))
        return error(403, 'UNAUTHORIZED');
      try {
        const raw = await request.text();
        if (Buffer.byteLength(raw) > 128 * 1024) return error(413, 'TOO_LARGE');
        const body = JSON.parse(raw);
        if (body.target !== target || body.hostId !== hostId || body.environmentId !== environmentId) reject();
        const { action, input } = body;
        let result;
        if (['send', 'sendWithSettings', 'sendWithModel'].includes(action)) {
          const key = JSON.stringify([input.nativeTaskId, input.operationId]);
          const existing = sending.get(key);
          if (existing && existing.raw !== raw) reject('OPERATION_CONFLICT');
          if (!existing) {
            const promise = sessions.call(action, input).finally(() => sending.delete(key));
            sending.set(key, { raw, promise });
          }
          result = await sending.get(key).promise;
        } else result = await sessions.call(action, input);
        return Response.json({ ok: true, result: { ...result, hostId, environmentId } }, { headers: { 'Cache-Control': 'no-store' } });
      } catch (e) { return error(409, e instanceof RequestError ? e.message : 'DSH_ERROR'); }
    }
  });
}
