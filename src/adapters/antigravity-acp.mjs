import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { nativeRpc } from '../shared/rpc.mjs';
import { workspaceKey } from '../shared/state.mjs';
import { BridgeError, notSent, unknownOutcome } from '../shared/errors.mjs';
import { formatConversation, publicMessage, redact } from '../shared/conversation.mjs';
import { supportsApproval, workspaceProjects } from '../shared/creation.mjs';
import { coversRead, readRequest, regularFile } from './antigravity-reads.mjs';

const target = 'win-antigravity';
const sessionTimeout = { timeoutMs: 60_000 };
const optionValues = option => option?.options?.flatMap(entry => entry.options ?? [entry]) ?? [];
const executionUpdates = new Set(['tool_call', 'tool_call_update', 'plan']);
const notStarted = 'antigravity_start_unconfirmed';
const publicQuestion = question => question && {
  id: question.id, kind: question.kind, options: question.options, summary: question.summary
};

export async function openAntigravityAcp(program, onEvent, onClose, start = spawn) {
  const child = start(program, ['acp', '--stdio'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const send = (message, callback) => child.stdin.write(JSON.stringify(message) + '\n', callback);
  const rpc = nativeRpc(send, 12_000, onEvent);
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { try { rpc.receive(JSON.parse(line)); } catch { /* ignore non-protocol banners */ } });
  let disconnected = false;
  function dispose(exited = false) {
    if (disconnected) return;
    disconnected = true;
    rpc.disconnect();
    onClose(exited);
  }
  child.on('error', () => dispose());
  child.on('exit', () => dispose(true));
  child.stdin.on('error', () => dispose());
  const close = () => { child.stdin.end(); child.kill(); dispose(); };
  try {
    const setup = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    return { ...rpc, close, load: setup?.agentCapabilities?.loadSession === true,
      respond: (id, result) => send({ jsonrpc: '2.0', id, result }),
      reject: id => send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported ACP client request' } }) };
  } catch (error) {
    close();
    throw error;
  }
}

export class AntigravityAcp {
  // Only the owning sidecar can resolve these per-session handles. Never expose
  // them in the catalog, transcript, tool arguments or persisted preferences.
  #notificationKeys = new Map();
  #notificationDirectory;

  enableNotifications(directory) { this.#notificationDirectory = directory; }

  setDesktopHost(host) { this.desktopHost = host; }

  notificationSender(key) { return this.#notificationKeys.get(key); }

  notificationServer() {
    if (!this.#notificationDirectory) return { mcpServers: [], bind() {} };
    const key = randomUUID();
    return {
      mcpServers: [{ name: 'command-center-notify', command: process.execPath,
        args: [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url)), '--notify-main-only'],
        env: [{ name: 'AGENT_BRIDGE_NOTIFY_KEY', value: key },
          { name: 'AGENT_NATIVE_BRIDGE_HOME', value: this.#notificationDirectory }] }],
      bind: id => this.#notificationKeys.set(key, id)
    };
  }

  constructor({ program, catalog, cli, open = openAntigravityAcp, clock = Date.now, timers = globalThis, startTimeoutMs = 60_000, checkFile = regularFile }) {
    this.checkFile = checkFile;
    Object.assign(this, { program, catalog, cli, open, clock, timers, startTimeoutMs });
    this.rows = new Map();
    this.operations = new Set();
    this.desktopPending = new Map();
    this.desktopTurns = new Map();
    this.readingOptions = new Map();
    this.catalogCache = new Map();
    this.modelEfforts = new Map();
  }

  async connection() {
    this.client ??= this.open(this.program, message => this.event(message), exited => {
      this.client = undefined;
      this.#notificationKeys.clear();
      for (const row of this.rows.values()) {
        row.loading = null;
        if (row.prompt) {
          const disk = this.cli?.inspect(row.sessionId, { operationId: row.latestTurn.id });
          this.observeDisk(row, row.prompt, disk);
          if (!row.prompt.finished) {
            if (exited === true) {
              this.finish(row, row.prompt, 'interrupted', 'antigravity_process_exited');
            } else {
              row.state = 'unknown';
              row.latestTurn = { id: row.latestTurn.id, status: 'unknown' };
              row.runtime = { ...row.runtime, stage: '状态待核实' };
            }
          }
          this.timers.clearTimeout(row.prompt.timer);
        }
        row.prompt = null;
        row.question = null;
        row.readGrants = [];
      }
    }).catch(error => { this.client = undefined; throw error; });
    return this.client;
  }

  event({ method, params, id }) {
    const row = this.rows.get(params?.sessionId);
    if (method === 'session/update') {
      const update = params.update;
      if (row && update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        this.setOptions(row, update.configOptions);
        return;
      }
      if (!row?.prompt || row.prompt.finished || !update) return;
      const chunk = ['agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate)
        && update.content?.type === 'text' && Boolean(update.content.text?.trim());
      if (chunk || executionUpdates.has(update.sessionUpdate)) {
        this.started(row);
        row.runtime.activity = (row.runtime.activity ?? 0) + 1;
      }
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        row.reply = (row.reply + update.content.text).slice(0, 128_000);
        row.runtime.replyLength = row.reply.length;
      }
      if (update.sessionUpdate === 'tool_call') row.runtime.stage = redact(String(update.title ?? '调用工具')).slice(0, 120);
      if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate) && typeof update.toolCallId === 'string') {
        const prior = row.toolCalls.get(update.toolCallId);
        row.toolCalls.set(update.toolCallId, {
          title: update.title ? redact(String(update.title)).slice(0, 120) : prior?.title ?? '工具调用',
          status: ['pending', 'in_progress', 'completed', 'failed'].includes(update.status) ? update.status : prior?.status ?? 'pending'
        });
        if (row.toolCalls.size > 30) row.toolCalls.delete(row.toolCalls.keys().next().value);
        row.runtime.toolCount = row.toolCalls.size;
        row.runtime.finishedTools = [...row.toolCalls.values()].filter(tool => ['completed', 'failed'].includes(tool.status)).length;
      }
      const usage = update.usage;
      if (Number.isFinite(usage?.totalTokens)) row.runtime.tokens = usage.totalTokens;
      return;
    }
    if (id == null) return;
    if (method === 'session/request_permission' && row?.prompt && !row.prompt.finished && !row.prompt.cancelRequested) {
      const options = (params.options ?? []).filter(option => typeof option.optionId === 'string')
        .map(option => ({ id: option.optionId, label: redact(String(option.name)).slice(0, 120) }));
      if (options.length) {
        this.started(row);
        const read = readRequest(params);
        const queue = row.prompt.approvals ??= [];
        queue.push({ id: read ? randomUUID() : String(id), nativeId: id, kind: 'approval', options, read,
          summary: read ? '读取文件 ' + read.file : redact(String(params.toolCall?.title ?? 'Antigravity 工具审批')).slice(0, 200) });
        if (queue.length === 1) {
          row.prompt.timeoutControl?.pause();
          void this.showNext(row, row.prompt);
        }
        return;
      }
    }
    void this.connection().then(client => client.reject(id)).catch(() => {});
  }

  history() {
    const snapshot = this.catalog({ fresh: true });
    const rows = snapshot?.catalog?.sessions ?? [];
    return snapshot?.reachable === false ? rows.map(row => ({ ...row, stale: true })) : rows;
  }
  descriptor(id) { return this.cli?.summary(id) ?? this.history().find(row => row.sessionId === id); }
  all() {
    const catalog = [...this.history(), ...this.cli?.list() ?? []];
    return [...new Map([...catalog.map(row => [row.sessionId, row]), ...this.rows]).values()];
  }
  projection(row) {
    const { target, sessionId, workspacePath, title, state, updatedAt, latestTurn, runtime, question } = row;
    const pending = publicQuestion(question);
    const disk = row.desktop ? undefined : row.cli ?? this.cli?.summary(sessionId)?.cli;
    const owned = Boolean(this.client && row.loading);
    const cli = (disk || row.createdInCli || row.readGrants?.length) && { ...disk, connected: owned,
      ...(row.readGrants?.length && { readGrants: row.readGrants }),
      canContinue: owned && state === 'idle' && !row.prompt && Boolean(workspacePath),
      canStop: owned && Boolean(row.prompt && !row.prompt.finished && !row.prompt.cancelRequested),
      stopping: Boolean(row.prompt?.cancelRequested && !row.prompt.finished) };
    if (cli && (row.prompt || state !== 'unknown') && cli.runEvidence === 'unverified') delete cli.runEvidence;
    const exited = latestTurn?.reason === 'antigravity_process_exited';
    return { target, sessionId, workspacePath, title, state: exited ? 'interrupted' : state, updatedAt,
      ...(latestTurn && { latestTurn }), ...(cli && { cli }),
      ...(runtime && { runtime }), ...(pending && { question: pending }),
      ...(['pending_start', 'active', 'waiting_approval'].includes(state) && latestTurn && { activeTurnId: latestTurn.id }) };
  }
  async list(limit = 30, watched = []) {
    return Promise.all(this.all().sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
      .filter((row, index) => index < limit || watched.includes(row.sessionId) || this.desktopPending.has(row.sessionId))
      .map(row => this.inspectStatus(row.sessionId, row)));
  }
  async heartbeat({ sessionIds = [], overlappingReturns = [] } = {}) {
    const sessions = await this.list(100, sessionIds);
    if (!overlappingReturns.length) return { sessions, catalog: sessions };
    // Another message may have arrived before the next heartbeat. Only match
    // earlier dispatches that have a public reply before the next user input.
    const tracked = sessions.map(row => {
      if (!row.desktop || !overlappingReturns.includes(row.sessionId)) return row;
      const history = this.cli?.inspect(row.sessionId, { desktop: row, history: true });
      return history?.recentTurns ? { ...row, recentTurns: history.recentTurns } : row;
    });
    return { sessions: tracked, catalog: sessions };
  }
  async status(id) { return this.inspectStatus(id, this.rows.get(id) ?? this.descriptor(id)); }

  inspectStatus(id, row) {
    if (!row) return undefined;
    if (row.desktop) return this.desktopStatus(row);
    if (row.prompt && !row.prompt.finished) {
      const disk = this.cli?.inspect(id, { operationId: row.latestTurn.id, owned: true });
      this.observeDisk(row, row.prompt, disk);
    } else if (!row.prompt && this.cli) {
      const persisted = this.cli.summary(id);
      if (persisted) {
        const confirmed = ['completed', 'interrupted', 'failed'].includes(row.latestTurn?.status);
        if (!confirmed) {
          const disk = this.cli.inspect(id, { operationId: row.latestTurn?.id });
          const latest = disk.latestTurn;
          if (latest) row = { ...row, cli: disk.row?.cli ?? persisted.cli,
            state: latest.status === 'interrupted' ? 'interrupted' : persisted.state, latestTurn: latest };
        }
      }
    }
    return this.projection(row);
  }

  desktopStatus(row) {
    const { sessionId, updatedAt, stepCount, state } = row;
    const pending = this.desktopPending.get(sessionId);
    const cached = this.desktopTurns.get(sessionId);
    let latestTurn = cached?.latestTurn;
    if (pending || !cached || cached.updatedAt !== updatedAt || cached.stepCount !== stepCount || cached.state !== state) {
      latestTurn = this.cli?.inspect(sessionId, { desktop: row })?.latestTurn;
      if (latestTurn && state === 'idle') {
        if (this.desktopTurns.size >= 128) this.desktopTurns.delete(this.desktopTurns.keys().next().value);
        this.desktopTurns.set(sessionId, { updatedAt, stepCount, state, latestTurn });
      } else this.desktopTurns.delete(sessionId);
    }
    let current = state;
    if (pending) {
      if (latestTurn?.id === pending.id) this.desktopPending.delete(sessionId);
      else if (this.clock() < pending.until) {
        current = 'pending_start';
        latestTurn = { id: pending.id, status: 'queued' };
      } else {
        this.desktopPending.delete(sessionId);
        current = 'unknown';
        latestTurn = { id: pending.id, status: 'unknown' };
      }
    }
    const canSend = Boolean(this.desktopHost?.available() && row.workspacePath && !row.stale && current === 'idle');
    return { ...this.projection({ ...row, state: current, latestTurn }), desktop: true, canSend };
  }
  async projects() { return workspaceProjects(target, this.all().map(row => ({ path: row.workspacePath }))); }
  pendingQuestion(id, scope) {
    const row = this.rows.get(id);
    if (!row?.question) return;
    if (scope) {
      const expected = workspaceKey(target, scope.workspacePath);
      if (!expected || expected !== workspaceKey(target, row.workspacePath)
          || !scope.turnId || scope.turnId !== row.latestTurn?.id
          || row.state !== 'waiting_approval' || !row.prompt || row.prompt.finished || row.prompt.cancelRequested) return;
    }
    return publicQuestion(row.question);
  }
  readGrants(id, workspace) {
    const row = this.rows.get(id);
    const key = workspaceKey(target, workspace);
    return key && key === workspaceKey(target, row?.workspacePath) ? row?.readGrants : undefined;
  }

  revokeReadGrant({ sessionId, expectedWorkspace, grantId }) {
    const grants = this.readGrants(sessionId, expectedWorkspace);
    if (!grants?.some(grant => grant.id === grantId)) return false;
    this.rows.get(sessionId).readGrants = grants.filter(grant => grant.id !== grantId);
    return true;
  }

  async showNext(row, prompt) {
    const live = () => row.prompt === prompt && !prompt.finished && !prompt.cancelRequested;
    while (live() && prompt.approvals.length) {
      const question = prompt.approvals[0];
      const { read } = question;
      if (read && await this.checkFile(read.file)) {
        if (!live()) return;
        // Check after the filesystem lookup so revocation wins over a slow read.
        if (row.readGrants?.some(grant => coversRead(grant, read.file))) {
          try {
            prompt.client.respond(question.nativeId, { outcome: { outcome: 'selected', optionId: 'allow' } });
            prompt.approvals.shift();
            continue;
          } catch { /* Keep the question visible if the transport fails. */ }
        }
        question.options = [
          { id: 'allow', label: '允许一次' },
          { id: randomUUID(), scope: 'file', label: '本会话读此文件' },
          ...(read.directory ? [{ id: randomUUID(), scope: 'directory', label: '本会话读此目录及子目录' }] : []),
          { id: 'deny', label: '拒绝' }
        ];
      }
      if (!live()) return;
      row.question = question;
      row.state = 'waiting_approval';
      return;
    }
    if (live()) prompt.timeoutControl?.resume();
  }

  async answerQuestion(id, questionId, optionId) {
    const row = this.rows.get(id);
    const pending = row?.question;
    const prompt = row?.prompt;
    const option = pending?.options.find(entry => entry.id === optionId);
    if (!option || pending.id !== questionId || !prompt) return false;
    if (option.scope && !await this.checkFile(pending.read.file)) {
      pending.options = pending.options.filter(entry => !entry.scope);
      return false;
    }
    if (row.question !== pending || row.prompt !== prompt || prompt.finished || prompt.cancelRequested
        || !pending.options.includes(option)) return false;
    prompt.client.respond(pending.nativeId, { outcome: { outcome: 'selected', optionId: option.scope ? 'allow' : optionId } });
    if (option.scope) {
      const grant = { id: randomUUID(), scope: option.scope, path: pending.read[option.scope] };
      row.readGrants = [...(row.readGrants ?? []).filter(old => !coversRead(grant, old.path)), grant];
    }
    row.question = null;
    row.state = 'active';
    prompt.approvals.shift();
    void this.showNext(row, prompt);
    return true;
  }

  newRow(sessionId, workspacePath, title) {
    const row = { target, sessionId, workspacePath, title, state: 'idle', messages: [], toolCalls: new Map(), updatedAt: new Date(this.clock()).toISOString() };
    this.rows.set(sessionId, row);
    return row;
  }

  sessionOption(row, category) {
    return row.options?.find(item => item?.type === 'select' && (item.category === category || item.id === category));
  }

  effortOption(row) {
    return this.sessionOption(row, 'thought_level') ?? this.sessionOption(row, 'reasoning');
  }

  setOptions(row, options) {
    row.options = options;
    const approvalMode = this.sessionOption(row, 'mode')?.currentValue;
    if (row.sessionId && approvalMode) row.runtime = { ...row.runtime, approvalMode };
    const id = this.sessionOption(row, 'model')?.currentValue;
    if (id) this.modelEfforts.set(id, optionValues(this.effortOption(row)).map(item => item.value));
  }

  // A cold panel may reuse an idle CLI record for discovery. Never create a
  // conversation, change configuration or send a prompt just to open a menu.
  async inspectOptions(record) {
    if (!record?.workspacePath || record.state !== 'idle') return;
    let client;
    try {
      client = await this.open(this.program, message => {
        if (message.id != null) client?.reject(message.id);
      }, () => {});
      if (!client.load) return;
      const reply = await client.request('session/load',
        { sessionId: record.sessionId, cwd: record.workspacePath, mcpServers: [] }, { timeoutMs: 30_000 });
      return reply.configOptions;
    } finally { client?.close(); }
  }

  async models(sessionId) {
    const row = sessionId && this.rows.get(sessionId);
    let options = row?.options ?? (!sessionId ? this.defaults : undefined);
    const hasModels = options => optionValues(this.sessionOption({ options }, 'model')).length > 0;
    if (!hasModels(options) && this.cli && (!row || row.state === 'idle')) {
      const record = sessionId ? this.cli.summary(sessionId)
        : this.cli.list().find(item => item.state === 'idle' && item.cli?.stepCount === 0);
      if (record) {
        const key = record.sessionId;
        const cached = this.catalogCache.get(key);
        if (cached && cached.updatedAt === record.updatedAt && cached.until > this.clock()) {
          options = cached.options;
        } else {
          if (!this.readingOptions.has(key)) {
            this.readingOptions.set(key, this.inspectOptions(record).finally(() => this.readingOptions.delete(key)));
          }
          options = await this.readingOptions.get(key);
          if (hasModels(options)) {
            if (this.catalogCache.size >= 32) this.catalogCache.delete(this.catalogCache.keys().next().value);
            this.catalogCache.set(key, { options, updatedAt: record.updatedAt, until: this.clock() + 300_000 });
          }
        }
      }
    }
    const source = {};
    this.setOptions(source, options);
    const model = this.sessionOption(source, 'model');
    const mode = this.sessionOption(source, 'mode');
    const approvalModes = optionValues(mode).map(item => item.value).filter(value => supportsApproval(target, value));
    return {
      ...(mode && { approvalModes, defaultApprovalMode: !sessionId && approvalModes.includes('auto') ? 'auto' : mode.currentValue }),
      defaultModel: model?.currentValue, defaultThinking: this.effortOption(source)?.currentValue,
      models: optionValues(model).map(({ value, name }) => ({
        id: value, label: name, efforts: this.modelEfforts.get(value) ?? []
      }))
    };
  }

  async applyOptions(client, row, model, thinking, approvalMode) {
    const update = async (option, value) => {
      if (!option || !optionValues(option).some(item => item.value === value)) return false;
      if (option.currentValue === value) return true;
      try {
        const response = await client.request('session/set_config_option', { sessionId: row.sessionId, configId: option.id, value });
        this.setOptions(row, response.configOptions ?? row.options);
        return row.options.some(item => item.id === option.id && item.currentValue === value);
      } catch { return false; }
    };
    const modelOption = this.sessionOption(row, 'model');
    const effortOption = this.effortOption(row);
    if (thinking && !effortOption) {
      const base = (model ?? modelOption?.currentValue)?.replace(/-(?:minimal|low|medium|high|xhigh|max|ultra)$/, '');
      if (!base) return 'model_unsupported';
      model = base + '-' + thinking;
      thinking = undefined;
    }
    if (model && !await update(modelOption, model)) return 'model_unsupported';
    if (thinking && !await update(this.effortOption(row), thinking)) return 'model_unsupported';
    if (approvalMode !== undefined && (!supportsApproval(target, approvalMode)
        || !await update(this.sessionOption(row, 'mode'), approvalMode))) return 'approval_mode_unsupported';
    // 模式切换可能同时刷新模型和思考强度，发消息前以最后一次回报为准。
    if (model && this.sessionOption(row, 'model')?.currentValue !== model
        || thinking && this.effortOption(row)?.currentValue !== thinking) return 'model_unsupported';
  }

  async create({ workspacePath, title, prompt, model, thinking, approvalMode, operationId = randomUUID() }) {
    if (!workspaceKey(target, workspacePath)) return notSent('workspace_not_found');
    const client = await this.connection().catch(() => null);
    if (!client) return notSent('antigravity_acp_unavailable');
    let reply;
    const notification = this.notificationServer();
    try { reply = await client.request('session/new', { cwd: workspacePath, mcpServers: notification.mcpServers }, sessionTimeout); }
    catch (error) {
      return error.code === 'NATIVE_REJECTED' ? notSent('antigravity_acp_unavailable')
        : { result: 'unknown', reason: 'antigravity_creation_unconfirmed' };
    }
    if (typeof reply?.sessionId !== 'string') throw new BridgeError('INVALID_NATIVE_RESPONSE', 'Antigravity 未返回会话编号。');
    const row = this.newRow(reply.sessionId, workspacePath, title);
    notification.bind(row.sessionId);
    row.createdInCli = true;
    row.loading = Promise.resolve();
    this.setOptions(row, reply.configOptions);
    this.defaults = structuredClone(row.options);
    if (approvalMode === undefined && optionValues(this.sessionOption(row, 'mode')).some(item => item.value === 'auto')) {
      approvalMode = 'auto';
    }
    const failure = await this.applyOptions(client, row, model, thinking, approvalMode);
    if (failure && client.load && !optionValues(this.sessionOption(row, 'model')).length) row.loading = null;
    return { result: 'created', sessionId: row.sessionId, workspacePath, title, ...((prompt || failure) && {
      promptDelivery: failure ? notSent(failure) : this.startPrompt(client, row, prompt, operationId)
    }) };
  }

  async continueCli({ sessionId, expectedWorkspace, prompt }) {
    const row = this.rows.get(sessionId);
    if (!row || !this.projection(row).cli?.connected) return notSent('antigravity_cli_owner_required');
    if (!this.projection(row).cli.canContinue) return notSent('queue_waiting_for_idle');
    return this.send({ sessionId, expectedWorkspace, prompt, operationId: randomUUID(), mode: 'queue' });
  }

  async send({ sessionId, expectedWorkspace, prompt, operationId, mode, model, thinking, approvalMode, recall, resumeAfter }) {
    const existing = this.rows.get(sessionId);
    const descriptor = existing ?? this.descriptor(sessionId);
    const workspace = workspaceKey(target, expectedWorkspace);
    if (!workspace || workspace !== workspaceKey(target, descriptor?.workspacePath)) return notSent('session_identity_mismatch');
    if (existing?.prompt?.finished) return notSent('antigravity_previous_turn_unconfirmed');
    if (mode === 'steer') return notSent('state_changed_before_send');
    if (descriptor.desktop) {
      if (model || thinking) return notSent('model_unsupported');
      if (approvalMode) return notSent('approval_mode_unsupported');
      return this.sendDesktop(descriptor, prompt, operationId, recall && resumeAfter);
    }
    if (recall && resumeAfter) {
      const previous = this.inspectStatus(sessionId, descriptor);
      if (previous.latestTurn?.id !== resumeAfter || !['failed', 'interrupted', 'completed'].includes(previous.latestTurn.status)
          || !['idle', 'interrupted'].includes(previous.state)) return notSent('target_execution_changed');
    } else {
      if (['pending_start', 'active', 'waiting_approval'].includes(descriptor.state)) return notSent('queue_waiting_for_idle');
      if (descriptor.state !== 'idle') return notSent('state_changed_before_send');
    }
    if (this.operations.has(operationId)) {
      if (!recall || existing?.latestTurn?.id !== operationId
          || existing.messages.some(message => message.turnId === operationId && message.phase === 'final_answer')
            && existing.latestTurn.status === 'completed') return notSent('duplicate_send');
      existing.messages = existing.messages.filter(message => message.turnId !== operationId);
      this.operations.delete(operationId);
    }
    const client = await this.connection().catch(() => null);
    if (!client) return notSent('antigravity_acp_unavailable');
    if (!existing && !client.load) return notSent('antigravity_session_read_only');
    const row = this.rows.get(sessionId) ?? this.newRow(sessionId, descriptor.workspacePath, descriptor.title);
    if (!row.loading) {
      if (!client.load) return notSent('antigravity_session_read_only');
      const notification = this.notificationServer();
      row.loading = client.request('session/load', { sessionId, cwd: row.workspacePath, mcpServers: notification.mcpServers }, sessionTimeout).then(reply => {
        notification.bind(sessionId);
        this.setOptions(row, reply.configOptions);
      }).catch(error => {
        row.loading = null;
        throw error;
      });
    }
    try { await row.loading; } catch { return notSent('antigravity_session_load_failed'); }
    if (row.state !== 'idle') return notSent('queue_waiting_for_idle');
    if (this.operations.has(operationId)) return notSent('duplicate_send');
    if ((model || thinking) && !optionValues(this.sessionOption(row, 'model')).length) {
      // A network outage can leave only the mode selector. Retry load on the next explicit send.
      row.loading = null;
      return notSent('antigravity_models_unavailable');
    }
    const failure = await this.applyOptions(client, row, model, thinking, approvalMode);
    if (failure) return notSent(failure);
    if (row.state !== 'idle' || this.operations.has(operationId)) return notSent('queue_waiting_for_idle');
    return this.startPrompt(client, row, prompt, operationId);
  }

  async sendDesktop(row, prompt, operationId, resumeAfter) {
    const host = this.desktopHost;
    const { sessionId, projectId } = row;
    if (!host?.available() || row.stale) return notSent('antigravity_desktop_unavailable');
    if (this.operations.has(operationId)) return notSent('duplicate_send');
    const text = '[AGY_BRIDGE_OP:' + operationId + ']\n' + prompt;
    if (text.length > host.messageLimit()) return notSent('antigravity_desktop_message_too_long');
    const status = this.desktopStatus(row);
    if (['pending_start', 'active'].includes(status.state)) return notSent('queue_waiting_for_idle');
    if (!status.canSend) return notSent('antigravity_session_read_only');
    if (resumeAfter && status.latestTurn?.id !== resumeAfter) return notSent('target_execution_changed');
    const info = await host.conversation(sessionId).catch(() => null);
    if (info?.runState === 'RUN_STATE_RUNNING') return notSent('queue_waiting_for_idle');
    if (info?.runState !== 'RUN_STATE_IDLE' || !host.available()) return notSent('antigravity_desktop_unavailable');
    const fresh = this.descriptor(sessionId);
    if (!fresh?.desktop || fresh.stale || fresh.projectId !== projectId
        || workspaceKey(target, fresh.workspacePath) !== workspaceKey(target, row.workspacePath)) {
      return notSent('session_identity_mismatch');
    }
    if (this.operations.has(operationId)) return notSent('duplicate_send');
    if (fresh.state !== 'idle' || fresh.updatedAt !== row.updatedAt || this.desktopPending.has(sessionId)) {
      return notSent('queue_waiting_for_idle');
    }
    this.operations.add(operationId);
    this.desktopPending.set(sessionId, { id: operationId, until: this.clock() + this.startTimeoutMs });
    try {
      await host.send(sessionId, text, { projectId });
      return { result: 'accepted', sessionId, turnId: operationId, operationId, receipt: 'pending_start' };
    } catch {
      // The host may already have accepted it. Never replay through ACP or create a replacement.
      return unknownOutcome(operationId);
    }
  }

  startPrompt(client, row, prompt, operationId) {
    this.operations.add(operationId);
    const id = operationId;
    const text = '[AGY_BRIDGE_OP:' + operationId + ']\n' + prompt;
    const user = publicMessage({ turnId: id, item: { id: id + '-user', clientId: id, type: 'userMessage',
      content: [{ type: 'text', text: prompt.replace(/^\[AGY_BRIDGE_OP:[A-Za-z0-9_.:-]+\]\r?\n/, '') }] } });
    if (user) row.messages.push(user);
    row.latestTurn = { id, status: 'queued' };
    const model = this.sessionOption(row, 'model')?.currentValue;
    const thinking = this.effortOption(row)?.currentValue
      ?? /-(minimal|low|medium|high|xhigh|max|ultra)$/.exec(model ?? '')?.[1];
    const approvalMode = this.sessionOption(row, 'mode')?.currentValue;
    row.runtime = { stage: '等待 Antigravity 开始', ...(model && { model }), ...(thinking && { thinking }), ...(approvalMode && { approvalMode }) };
    row.state = 'pending_start';
    row.updatedAt = new Date(this.clock()).toISOString();
    row.reply = '';
    row.toolCalls.clear();
    const pending = row.prompt = { client, started: false, finished: false,
      beforeCount: this.cli?.inspect(row.sessionId, { owned: true }).count ?? 0 };
    this.watchStart(row, pending, this.startTimeoutMs);
    void client.request('session/prompt', { sessionId: row.sessionId, prompt: [{ type: 'text', text }] }, {
      timeoutMs: 60 * 60_000,
      onTimeoutControl(control) { pending.timeoutControl = control; }
    })
      .then(answer => {
        this.observeDisk(row, pending, this.cli?.inspect(row.sessionId, { operationId: id, owned: true }));
        if (answer?.stopReason === 'cancelled') this.finish(row, pending, 'interrupted');
        else if (!pending.started) this.finish(row, pending, 'failed', pending.diskUnverified ? 'antigravity_start_not_verified' : notStarted);
        else this.finish(row, pending, 'completed');
      })
      .catch(error => {
        this.observeDisk(row, pending, this.cli?.inspect(row.sessionId, { operationId: id, owned: true }));
        if (error.code === 'NATIVE_TIMEOUT' && row.prompt === pending && !pending.finished) {
          this.timers.clearTimeout(pending.timer);
          row.state = 'unknown';
          row.latestTurn = { id, status: 'unknown' };
          row.runtime.stage = '状态待核实';
          return;
        }
        this.finish(row, pending, 'failed', pending.started ? 'antigravity_prompt_failed'
          : error.code === 'NATIVE_REJECTED' ? 'antigravity_prompt_rejected'
            : pending.diskUnverified ? 'antigravity_start_not_verified' : notStarted);
      })
      .finally(() => { if (row.prompt === pending) row.prompt = null; });
    return { result: 'accepted', sessionId: row.sessionId, turnId: id, operationId, receipt: 'pending_start' };
  }

  observeDisk(row, pending, disk) {
    if (row.prompt !== pending || pending.finished || !disk || pending.approvals?.length) return;
    if (disk.matched && (disk.progressed || disk.latestTurn?.status === 'inProgress')) {
      this.started(row);
      if (disk.row?.updatedAt > row.updatedAt) row.updatedAt = disk.row.updatedAt;
      if (disk.latestTurn?.status === 'interrupted' || !pending.cancelRequested && disk.latestTurn?.status === 'completed') {
        this.finish(row, pending, disk.latestTurn.status);
      }
    }
    pending.diskUnverified = disk.evidence === 'unknown' || disk.generated || !disk.matched && disk.count > pending.beforeCount;
  }

  watchStart(row, pending, delay) {
    pending.timer = this.timers.setTimeout(() => {
      if (row.prompt !== pending || pending.finished || pending.started) return;
      this.observeDisk(row, pending, this.cli?.inspect(row.sessionId, { operationId: row.latestTurn.id, owned: true }));
      if (pending.started) return;
      if (pending.diskUnverified) {
        row.runtime.stage = '等待核对后台步骤';
        this.watchStart(row, pending, 15_000);
        return;
      }
      this.finish(row, pending, 'failed', notStarted);
      this.cancelPrompt(row, pending);
    }, delay);
    pending.timer?.unref?.();
  }

  started(row) {
    if (row.prompt.started) return;
    row.prompt.started = true;
    this.timers.clearTimeout(row.prompt.timer);
    row.latestTurn.status = 'inProgress';
    row.state = 'active';
    row.updatedAt = new Date(this.clock()).toISOString();
    row.runtime = { ...row.runtime, stage: '处理中', startedAt: this.clock() };
  }

  cancelPrompt(row, pending) {
    try {
      pending.client.notify('session/cancel', { sessionId: row.sessionId });
      return 'requested';
    } catch { return 'unconfirmed'; }
  }

  async interrupt({ sessionId, expectedWorkspace, expectedTurnId }) {
    const row = this.rows.get(sessionId);
    const descriptor = row ?? this.descriptor(sessionId);
    if (!descriptor || !workspaceKey(target, expectedWorkspace)
        || workspaceKey(target, expectedWorkspace) !== workspaceKey(target, descriptor.workspacePath)) return notSent('session_identity_mismatch');
    if (!row?.prompt && (descriptor.cli || this.cli?.summary(sessionId))) {
      return { ...notSent('antigravity_cli_owner_required'),
        message: '当前指挥中心没有这条后台会话的 ACP 连接，请由启动该会话的终端中断。' };
    }
    if (!row?.prompt || row.latestTurn?.id !== expectedTurnId) return notSent('target_execution_changed');
    this.observeDisk(row, row.prompt, this.cli?.inspect(sessionId, { operationId: expectedTurnId, owned: true }));
    if (row.prompt.finished) return notSent('target_execution_changed');
    if (row.prompt.cancelRequested) return { result: 'accepted', sessionId, turnId: expectedTurnId, nativeCancellation: 'requested' };
    const nativeCancellation = this.cancelPrompt(row, row.prompt);
    if (nativeCancellation === 'unconfirmed') return notSent('antigravity_cancel_not_sent');
    row.prompt.cancelRequested = true;
    row.prompt.timeoutControl?.resume();
    row.prompt.approvals = [];
    row.question = null;
    if (row.state === 'waiting_approval') row.state = 'active';
    this.timers.clearTimeout(row.prompt.timer);
    row.runtime.stage = '等待中断确认';
    return { result: 'accepted', sessionId, turnId: expectedTurnId, nativeCancellation };
  }

  finish(row, pending, status, reason) {
    if (row.prompt !== pending || pending.finished) return;
    pending.finished = true;
    this.timers.clearTimeout(pending.timer);
    const { id } = row.latestTurn;
    const message = publicMessage({ turnId: id, item: { id: id + '-assistant', type: 'agentMessage', phase: 'final_answer', text: row.reply } });
    if (message) row.messages.push(message);
    row.messages = row.messages.slice(-120);
    row.latestTurn = { id, status, ...(reason && { reason }) };
    row.state = 'idle';
    row.question = null;
    row.runtime = { ...row.runtime, stage: reason === notStarted ? '未开始 · 投递失败'
      : status === 'completed' ? '已完成' : status === 'interrupted' ? '已中断'
        : pending.started ? '执行失败' : '投递失败', endedAt: this.clock() };
    row.updatedAt = new Date(this.clock()).toISOString();
  }

  async read(sessionId, { limit = 3, maxChars = 12_000, turnId } = {}) {
    const row = this.rows.get(sessionId);
    const descriptor = row ?? this.descriptor(sessionId);
    const disk = this.cli?.inspect(sessionId, { turnId: turnId ?? row?.latestTurn?.id, read: true, owned: Boolean(row?.prompt),
      ...(descriptor?.desktop && { desktop: descriptor }) });
    const native = (row?.messages ?? []).filter(message => !turnId || message.turnId === turnId);
    const matched = disk?.messages ?? [];
    const messages = [...native];
    for (const message of matched) {
      if (!messages.some(existing => existing.turnId === message.turnId && existing.role === message.role
          && (existing.text === message.text || message.role === 'user'))) messages.push(message);
    }
    const page = formatConversation({ target, sessionId, workspacePath: descriptor?.workspacePath ?? disk?.row?.workspacePath,
      messages: messages.slice(-limit).reverse() }, maxChars);
    const toolCalls = row?.latestTurn?.id && (!turnId || turnId === row.latestTurn.id) ? [...row.toolCalls.values()] : [];
    return { ...page, ...(toolCalls.length && { toolCalls }),
      ...(!descriptor?.desktop && disk?.steps && { steps: disk.steps, cli: { ...disk.row?.cli, stepCount: disk.count } }) };
  }

  async close() {
    this.#notificationKeys.clear();
    const client = await this.client?.catch(() => null);
    client?.close();
  }
}
