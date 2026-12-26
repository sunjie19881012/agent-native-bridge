import { codexChoiceAllowed } from '../shared/codex-models.mjs';
import { nativeDispatchOperation, readPublicPage } from '../shared/conversation.mjs';
import { createdSession, creationFailure, matchesWorkspace, workspaceLabel } from '../shared/creation.mjs';
import { BridgeError, notSent, preflightFailure, unknownOutcome, writeFailure } from '../shared/errors.mjs';
import { checkIdentity, sendBlocked, sessionView, withLatest, workspaceKey } from '../shared/state.mjs';

const localThread = thread => [undefined, null, 'local'].includes(thread?.hostId)
  && (!thread?.kind || thread.kind === 'codex');
const maxOutputCharsPerItem = 20_000;
const itemPagePrefix = 'desktop-item-page:';

function supportedOverrides(client, tool, { thinking, model }) {
  return {
    ...(thinking && client.supportsInput?.(tool, 'thinking') && { thinking }),
    ...(model && client.supportsInput?.(tool, 'model') && { model })
  };
}

function parseItemPage(cursor) {
  if (!cursor?.startsWith(itemPagePrefix)) return null;
  try {
    const page = JSON.parse(cursor.slice(itemPagePrefix.length));
    if (typeof page.itemCursor === 'string' && page.itemCursor && typeof page.turnId === 'string' && page.turnId
        && (page.nextTurnCursor === null || typeof page.nextTurnCursor === 'string')) return page;
  } catch { /* reject an invalid continuation below */ }
  throw new BridgeError('INVALID_CURSOR', '桌面管道的轮次消息游标格式有误。');
}

function nextDesktopCursor(itemCursor, turnId, nextTurnCursor) {
  return itemCursor ? itemPagePrefix + JSON.stringify({ itemCursor, turnId, nextTurnCursor: nextTurnCursor ?? null }) : nextTurnCursor;
}

export class DesktopCodex {
  constructor({ target, connect, workspaces, rollout }) {
    this.target = target;
    this.label = target === 'win-codex' ? 'Windows Codex' : '101 Codex 桌面管道';
    this.cursorKind = target === 'win-codex' ? 'win-turns' : 'remote-desktop-turns';
    this.connect = connect;
    this.rollout = rollout;
    this.workspaces = new Map(Object.entries(workspaces[target] ?? {}));
  }

  async withPipe(action) {
    const client = await this.connect();
    try { return await action(client); } finally { client.close(); }
  }

  async snapshot(client, sessionId, options = {}) {
    const turnLimit = options.turnLimit ?? 1;
    const result = await client.call('read_thread', {
      threadId: sessionId, hostId: 'local', turnLimit, includeOutputs: options.includeOutputs === true,
      maxOutputCharsPerItem: options.metadata ? 0 : options.content ? maxOutputCharsPerItem : 256,
      ...(options.metadata && { itemLimit: 1 }),
      ...(options.cursor && { cursor: options.cursor })
    });
    const thread = result?.thread;
    checkIdentity(this.target, thread, sessionId, this.workspaces.get(sessionId), options.expectedWorkspace);
    if (!localThread(thread)) throw new BridgeError('SESSION_IDENTITY_MISMATCH', '桌面管道仅接入该桌面所在主机的 Codex 会话。');
    if (result.page?.order !== 'newest_first' || !Array.isArray(result.turns) || result.turns.length > turnLimit) {
      throw new BridgeError('INVALID_NATIVE_RESPONSE', this.label + ' 会话分页回执格式有误。');
    }
    this.workspaces.set(sessionId, thread.cwd);
    return result;
  }

  async listViews(client, limit) {
    const args = { limit: Math.min(limit, 50) };
    const supports = property => client.supportsInput?.('list_threads', property);
    let listing;
    if (supports('mode') && supports('source') && supports('hostId')) {
      try {
        listing = await client.call('list_threads', {
          mode: 'history', source: 'codex', hostId: 'local', ...(supports('archived') && { archived: false }), ...args
        });
      } catch (error) {
        if (error.code !== 'NATIVE_REJECTED' && error.code !== 'NATIVE_TOOL_FAILED') throw error;
        listing = await client.call('list_threads', args);
      }
    } else {
      listing = await client.call('list_threads', args);
    }
    if (!Array.isArray(listing?.threads) || (listing.pinnedThreads !== undefined && !Array.isArray(listing.pinnedThreads))) {
      throw new BridgeError('INVALID_NATIVE_RESPONSE', this.label + ' 会话列表格式有误。');
    }
    const rows = new Map();
    for (const thread of [...listing.pinnedThreads ?? [], ...listing.threads]) {
      if (!localThread(thread) || typeof thread?.id !== 'string' || rows.has(thread.id)) continue;
      const view = sessionView(this.target, thread);
      if (thread.cwd && !this.workspaces.has(thread.id)) this.workspaces.set(thread.id, thread.cwd);
      rows.set(thread.id, view);
      if (rows.size === limit) break;
    }
    return rows;
  }

  async list(limit) {
    return this.withPipe(async client => {
      const rows = await this.listViews(client, limit);
      for (const [id, view] of rows) {
        if (!['active', 'waiting_approval', 'paused'].includes(view.state) || view.activeTurnId) continue;
        try {
          const { thread, turns } = await this.snapshot(client, id);
          rows.set(id, sessionView(this.target, thread, turns[0]));
        } catch { /* the list remains available even if the chat closed during sampling */ }
      }
      return [...rows.values()];
    });
  }

  async heartbeat({ sessionIds, includeQuota, overlappingReturns = [] }) {
    return this.withPipe(async client => {
      let listingError;
      const catalog = await this.listViews(client, 100).catch(error => {
        listingError = error;
        return new Map();
      });
      const watched = new Set(sessionIds);
      const overlapping = new Set(overlappingReturns);
      for (const row of catalog.values()) {
        if (['active', 'waiting_approval'].includes(row.state)) watched.add(row.sessionId);
      }
      const sessions = [];
      for (const id of watched) {
        try {
          const { thread, turns } = await this.snapshot(client, id, { metadata: true, turnLimit: overlapping.has(id) ? 12 : 1 });
          const status = withLatest(sessionView(this.target, thread, turns[0]), turns[0]);
          if (overlapping.has(id)) status.recentTurns = turns.map(({ id, status }) => ({ id, status }));
          catalog.set(id, status);
          sessions.push(status);
        } catch {
          if (catalog.has(id)) sessions.push(catalog.get(id));
        }
      }
      if (listingError && sessions.length === 0) throw listingError;
      const quota = includeQuota ? await client.call('get_usage_limits', {}, { timeoutMs: 3_000, optional: true }).catch(() => null) : null;
      return { sessions, catalog: [...catalog.values()], catalogAvailable: !listingError, quota };
    });
  }

  async status(sessionId, options) {
    return this.withPipe(async client => {
      const historyTurnId = options?.historyTurnId;
      const lookup = historyTurnId ? { ...options, turnLimit: 12, metadata: true }
        : options?.progressOperation ? { ...options, includeOutputs: true } : options;
      let { thread, turns, page } = await this.snapshot(client, sessionId, lookup);
      const status = withLatest(sessionView(this.target, thread, turns[0]), turns[0]);
      if (options?.progress && status.state === 'active' && Array.isArray(turns[0]?.items)) {
        const items = turns[0].items;
        const replyLength = items.reduce((total, item) =>
          total + (item?.type === 'agentMessage' && typeof item.text === 'string' ? item.text.length : 0), 0);
        status.runtime = { ...status.runtime, activity: items.length, replyLength };
      }
      if (options?.progressOperation && turns[0]?.items?.some(item => item?.type === 'functionCallOutput'
          && nativeDispatchOperation(item, item.output?.text) === options.progressOperation)) {
        status.progressTurnId = turns[0].id;
      }
      if (!historyTurnId || status.latestTurn?.id === historyTurnId) return status;
      const seen = new Set();
      for (let scan = 0; scan < 6; scan++) {
        const match = turns.find(turn => turn.id === historyTurnId);
        if (match) return { ...status, historicalTurn: { id: match.id, status: match.status } };
        const cursor = page.nextCursor;
        if (!cursor || seen.has(cursor) || scan === 5) break;
        seen.add(cursor);
        ({ turns, page } = await this.snapshot(client, sessionId, { ...lookup, cursor }));
      }
      return status;
    });
  }

  async itemPage(client, sessionId, turnId, itemCursor, includeOutputs) {
    const page = await client.call('read_thread', {
      threadId: sessionId, hostId: 'local', includeOutputs, maxOutputCharsPerItem, itemCursor, itemLimit: 32
    });
    if (page?.threadId !== sessionId || page.turnId !== turnId || !Array.isArray(page.items)) {
      throw new BridgeError('INVALID_NATIVE_RESPONSE', this.label + ' 轮次消息回执格式有误。');
    }
    return page;
  }

  async read(sessionId, options) {
    return this.withPipe(async client => {
      const identity = { target: this.target, sessionId };
      return readPublicPage(identity, options, async ({ native, kind }) => {
        if (kind && kind !== this.cursorKind) throw new BridgeError('INVALID_CURSOR', this.label + ' 的历史游标不匹配。');
        const itemPage = parseItemPage(native);
        if (itemPage) {
          if (!identity.workspacePath) identity.workspacePath = (await this.snapshot(client, sessionId)).thread.cwd;
          const page = await this.itemPage(client, sessionId, itemPage.turnId, itemPage.itemCursor, false);
          return {
            kind: this.cursorKind, anchor: page.turnId,
            nextCursor: nextDesktopCursor(page.nextItemCursor, page.turnId, itemPage.nextTurnCursor),
            entries: [...page.items].reverse().map(item => ({ turnId: page.turnId, item })),
            truncated: page.truncated === true
          };
        }
        const page = await this.snapshot(client, sessionId, { cursor: native, content: true });
        identity.workspacePath = page.thread.cwd;
        const turn = page.turns[0];
        const items = Array.isArray(turn?.items) ? [...turn.items] : [];
        if (this.rollout && turn?.status === 'completed'
            && !items.some(item => item?.type === 'agentMessage' && item.phase === 'final_answer' && item.text?.trim?.())) {
          const final = await this.rollout(sessionId, page.thread.cwd, turn.id).catch(() => null);
          if (final) items.push({ id: turn.id + ':final_answer', type: 'agentMessage', phase: 'final_answer', ...final });
        }
        return {
          kind: this.cursorKind, anchor: turn?.id,
          nextCursor: nextDesktopCursor(turn?.nextItemCursor, turn?.id, options?.turnId === turn?.id ? null : page.page.nextCursor),
          entries: items.reverse().map(item => ({ turnId: turn.id, item })),
          truncated: page.page.pageTruncated === true || page.page.truncated === true || turn?.truncated === true
        };
      });
    });
  }

  async matchesDispatch({ sessionId, expectedWorkspace, turnId, operationId }) {
    if (typeof operationId !== 'string' || !operationId) return false;
    const found = await this.findDispatches({ sessionId, expectedWorkspace, operationIds: [operationId], turnLimit: 1 });
    return found[operationId] === turnId;
  }

  async findDispatches({ sessionId, expectedWorkspace, operationIds, turnLimit = 12, beforeTurnId }) {
    const wanted = new Set(operationIds);
    return this.withPipe(async client => {
      // Multi-turn reads can silently replace whole delegations with previews.
      const found = Object.create(null);
      const visited = new Set();
      let cursor;
      for (let n = 0; wanted.size && n < Math.min(turnLimit, 12); n++) {
        const { thread, turns, page } = await this.snapshot(client, sessionId, {
          expectedWorkspace, content: true, includeOutputs: true, turnLimit: 1, cursor
        });
        const turn = turns[0];
        if (!turn?.id || turn.id === beforeTurnId || visited.has(turn.id)) break;
        visited.add(turn.id);
        let part = turn;
        const cursors = new Set();
        let hasEnvelope = false;
        while (wanted.size) {
          for (const item of Array.isArray(part.items) ? part.items : []) {
            if (item?.type !== 'functionCallOutput') continue;
            const id = nativeDispatchOperation(item, item.output?.text);
            if (!id) continue;
            hasEnvelope = true;
            if (wanted.delete(id)) found[id] = turn.id;
          }
          const next = part.nextItemCursor;
          if (!wanted.size || !next || cursors.has(next) || cursors.size >= 19) break;
          cursors.add(next);
          part = await this.itemPage(client, sessionId, turn.id, next, true);
        }
        if (!hasEnvelope && turn.status === 'completed' && this.rollout?.findDispatch) {
          const id = await this.rollout.findDispatch(sessionId, thread.cwd, turn.id).catch(() => null);
          if (id && wanted.delete(id)) found[id] = turn.id;
        }
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return found;
    });
  }

  async send({ sessionId, expectedWorkspace, prompt, operationId, mode, thinking, model }) {
    if (mode === 'steer') return notSent('delivery_mode_unsupported');
    try {
      if (!await codexChoiceAllowed(this, model, thinking)) return notSent('model_unsupported');
      return await this.withPipe(async client => {
        const { thread, turns } = await this.snapshot(client, sessionId, { expectedWorkspace: expectedWorkspace ?? null });
        const blocked = sendBlocked(sessionView(this.target, thread, turns[0]), mode);
        if (blocked) return blocked;
        const overrides = supportedOverrides(client, 'send_message_to_thread', { thinking, model });
        if (model && !overrides.model || thinking && !overrides.thinking) return notSent('model_unsupported');
        try {
          const receipt = await client.call('send_message_to_thread', {
            threadId: sessionId, hostId: 'local', prompt: '[AGY_BRIDGE_OP:' + operationId + ']\n' + prompt,
            ...overrides
          });
          if (receipt?.threadId !== sessionId) return unknownOutcome(operationId);
          return {
            result: 'accepted', operationId, sessionId, turnId: null,
            beforeTurnId: turns[0]?.id ?? null, effectiveDelivery: 'unconfirmed'
          };
        } catch (error) {
          if (error.code === 'NATIVE_TOOL_UNAVAILABLE') return notSent('delivery_mode_unsupported');
          return writeFailure(error, operationId);
        }
      });
    } catch (error) {
      return preflightFailure(error, operationId);
    }
  }

  async interrupt({ sessionId, expectedWorkspace, expectedTurnId }) {
    try {
      const current = await this.status(sessionId, { expectedWorkspace: expectedWorkspace ?? null });
      if (current.state !== 'active' || current.activeTurnId !== expectedTurnId) return notSent('target_execution_changed');
      return notSent('delivery_mode_unsupported');
    } catch (error) {
      return preflightFailure(error);
    }
  }

  async localProjects(client) {
    const catalog = await client.call('list_projects', {});
    if (!Array.isArray(catalog?.projects)) {
      throw new BridgeError('INVALID_NATIVE_RESPONSE', this.label + ' 项目列表格式有误。');
    }
    return catalog.projects.filter(project => localThread(project) && workspaceKey(this.target, project?.path));
  }

  async projects(onCapabilities) {
    return this.withPipe(async client => {
      const inputs = tool => ({
        model: Boolean(client.supportsInput?.(tool, 'model')),
        thinking: Boolean(client.supportsInput?.(tool, 'thinking'))
      });
      onCapabilities?.({ create: inputs('create_thread'), send: inputs('send_message_to_thread') });
      return (await this.localProjects(client))
        .filter(project => typeof project.projectId === 'string' && project.projectId)
        .map(({ projectId, path, label, name }) => ({
          projectId, path, label: [label, name].find(value => typeof value === 'string' && value.trim()) ?? workspaceLabel(path)
        }));
    });
  }

  async create({ workspacePath, title, prompt, thinking, model }) {
    try {
      if (!await codexChoiceAllowed(this, model, thinking)) return notSent('model_unsupported');
      return await this.withPipe(async client => {
        const projects = (await this.localProjects(client)).filter(project => matchesWorkspace(this.target, project.path, workspacePath));
        if (projects.length !== 1) return notSent(projects.length ? 'workspace_ambiguous' : 'workspace_not_found');
        const project = projects[0];
        if (typeof project.projectId !== 'string' || !project.projectId) return notSent('workspace_not_found');
        if (prompt === undefined && client.requiresInput('create_thread', 'prompt')) {
          return notSent('initial_prompt_required');
        }
        const overrides = supportedOverrides(client, 'create_thread', { thinking, model });
        if (model && !overrides.model || thinking && !overrides.thinking) return notSent('model_unsupported');
        try {
          const result = await client.call('create_thread', {
            title, ...(prompt !== undefined && { prompt }),
            ...overrides,
            target: { type: 'project', projectId: project.projectId, environment: { type: 'local' } }
          });
          if (!localThread(result) || typeof result?.threadId !== 'string' || !result.threadId
              || (result.cwd !== undefined && !matchesWorkspace(this.target, result.cwd, workspacePath))) {
            return { ...creationFailure(), ...(typeof result?.clientThreadId === 'string' && { clientThreadId: result.clientThreadId }) };
          }
          return createdSession(this.target, result.threadId, project.path, title);
        } catch (error) {
          return creationFailure(error);
        }
      });
    } catch (error) {
      return preflightFailure(error);
    }
  }
}
