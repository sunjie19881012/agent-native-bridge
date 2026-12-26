import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { connectDaemon } from './ssh-daemon.mjs';
import { connectRemoteDesktop } from './ssh-desktop.mjs';
import { DesktopCodex } from './desktop-codex.mjs';
import { createApprovalCheck } from './codex-approvals.mjs';
import { sshRelayArgs } from './ssh-relay.mjs';
import { codexChoiceAllowed, codexModelsRelay, combineCodexCatalog } from '../shared/codex-models.mjs';
import { readPublicPage } from '../shared/conversation.mjs';
import { createdSession, creationFailure } from '../shared/creation.mjs';
import { BridgeError, notSent, preflightFailure, unknownOutcome, writeFailure } from '../shared/errors.mjs';
import { checkIdentity, sendBlocked, sessionView, withLatest, workspaceKey } from '../shared/state.mjs';

const target = '101-codex';
const modelCacheMs = 5 * 60_000;
const modelRequestMs = 5_000;
const runSsh = promisify(execFile);

function responseArray(result, field) {
  if (Array.isArray(result?.[field])) return result[field];
  throw new BridgeError('INVALID_NATIVE_RESPONSE', '101 Codex Daemon 分页回执格式有误。');
}

export class RemoteCodex {
  constructor(config, { spawnProcess, openDaemon, execModels = runSsh, clock = Date.now } = {}) {
    this.config = config.remote;
    this.checkApprovals = createApprovalCheck(target, config);
    this.spawnProcess = spawnProcess;
    this.execModels = execModels;
    this.clock = clock;
    if (this.config.transport === 'daemon') {
      this.openDaemon = openDaemon ?? (() => connectDaemon(this.config, this.spawnProcess));
      this.workspaces = new Map(Object.entries(config.workspaces[target] ?? {}));
    } else {
      this.desktop = new DesktopCodex({
        target, workspaces: config.workspaces, connect: () => connectRemoteDesktop(this.config, this.spawnProcess)
      });
      this.desktop.models = () => this.models();
    }
  }

  async withDaemon(action) {
    if (this.config.transport !== 'daemon') {
      throw new BridgeError('NATIVE_TOOL_UNAVAILABLE', '仅在显式配置 daemon 时才允许连接 Codex Daemon。');
    }
    const client = await this.openDaemon();
    try { return await action(client); } finally { client.close(); }
  }

  async identity(client, sessionId, expectedWorkspace) {
    const result = await client.request('thread/read', { threadId: sessionId, includeTurns: false });
    const thread = result?.thread;
    checkIdentity(target, thread, sessionId, this.workspaces.get(sessionId), expectedWorkspace);
    this.workspaces.set(sessionId, thread.cwd);
    return thread;
  }

  async turns(client, sessionId, limit = 20, historyTurnId) {
    try {
      const turns = [];
      const seen = new Set();
      let cursor;
      for (let scan = 0; scan < 6; scan++) {
        const page = await client.request('thread/turns/list', {
          threadId: sessionId, limit, sortDirection: 'desc', itemsView: 'notLoaded', ...(cursor && { cursor })
        });
        const batch = responseArray(page, 'data');
        turns.push(...batch);
        cursor = page.nextCursor;
        if (!historyTurnId || batch.some(turn => turn.id === historyTurnId) || !cursor || seen.has(cursor)) break;
        seen.add(cursor);
      }
      return turns;
    } catch (error) {
      if (error.code === 'NATIVE_REJECTED' && /list_turns is not supported yet|is not materialized yet/i.test(error.nativeMessage)) return [];
      throw error;
    }
  }

  async inspect(client, sessionId, expectedWorkspace, historyTurnId) {
    const thread = await this.identity(client, sessionId, expectedWorkspace);
    const turns = await this.turns(client, sessionId, 20, historyTurnId);
    const [latest] = turns;
    const session = sessionView(target, thread, latest, client.approvalPending(sessionId));
    const status = withLatest(session, latest);
    const older = historyTurnId && turns.slice(1).find(turn => turn.id === historyTurnId);
    if (older) status.historicalTurn = { id: older.id, status: older.status };
    return { thread, status };
  }

  async list(limit) {
    if (this.desktop) return this.desktop.list(limit);
    return this.withDaemon(async client => {
      const result = await client.request('thread/list', {
        limit, sortDirection: 'desc', sortKey: 'updated_at', useStateDbOnly: true
      });
      const rows = responseArray(result, 'data').filter(thread => typeof thread?.id === 'string').slice(0, limit);
      const sessions = [];
      for (const thread of rows) {
        if (thread.cwd && !this.workspaces.has(thread.id)) this.workspaces.set(thread.id, thread.cwd);
        let view = sessionView(target, thread, null, client.approvalPending(thread.id));
        if (['active', 'waiting_approval', 'paused'].includes(view.state) && !view.activeTurnId) {
          try {
            const [latest] = await this.turns(client, thread.id);
            view = sessionView(target, thread, latest, client.approvalPending(thread.id));
          } catch {
            // The directory response is still usable if a chat closed during sampling.
          }
        }
        sessions.push(view);
      }
      return sessions;
    });
  }

  async status(sessionId, options) {
    if (this.desktop) return this.desktop.status(sessionId, options);
    return this.withDaemon(async client => (await this.inspect(client, sessionId, undefined, options?.historyTurnId)).status);
  }

  async usageLimits() {
    if (this.desktop) return this.desktop.withPipe(client => client.call('get_usage_limits', {}));
    return this.withDaemon(client => client.request('account/rateLimits/read', {}));
  }

  async heartbeat({ sessionIds, includeQuota, overlappingReturns = [] }) {
    if (this.desktop) return this.desktop.heartbeat({ sessionIds, includeQuota, overlappingReturns });
    return this.withDaemon(async client => {
      const wanted = new Set(sessionIds);
      const cursors = new Set();
      let cursor;
      for (let scan = 0; scan < 10; scan++) {
        const page = await client.request('thread/loaded/list', { limit: 100, ...(cursor && { cursor }) });
        for (const id of responseArray(page, 'data')) if (typeof id === 'string') wanted.add(id);
        cursor = page.nextCursor;
        if (!cursor || cursors.has(cursor)) break;
        cursors.add(cursor);
      }
      const sessions = [];
      const overlapping = new Set(overlappingReturns);
      for (const id of wanted) {
        try {
          const thread = await this.identity(client, id);
          const turns = await this.turns(client, id, overlapping.has(id) ? 12 : 1);
          const [latest] = turns;
          const status = withLatest(sessionView(target, thread, latest), latest);
          if (overlapping.has(id)) status.recentTurns = turns.map(({ id, status }) => ({ id, status }));
          sessions.push(status);
        } catch { /* other loaded chats may still be available */ }
      }
      const quota = includeQuota ? await client.request('account/rateLimits/read', {}).catch(() => null) : null;
      return { sessions, catalog: sessions, quota };
    });
  }

  async itemPage(client, sessionId, { native, kind }, limit) {
    const params = { threadId: sessionId, sortDirection: 'desc', ...(native && { cursor: native }) };
    if (kind && !['remote-items', 'remote-summary'].includes(kind)) throw new BridgeError('INVALID_CURSOR', '游标不属于 101 Codex。');
    if (kind !== 'remote-summary') {
      try {
        const page = await client.request('thread/items/list', { ...params, limit });
        return { kind: 'remote-items', entries: responseArray(page, 'data'), nextCursor: page.nextCursor };
      } catch (error) {
        if (kind || error.code !== 'NATIVE_REJECTED' || !/thread\/items\/list is not supported yet/i.test(error.nativeMessage)) throw error;
      }
    }
    const page = await client.request('thread/turns/list', { ...params, limit: 1, itemsView: 'summary' });
    const [turn] = responseArray(page, 'data');
    return {
      kind: 'remote-summary', anchor: turn?.id, nextCursor: page.nextCursor, truncated: turn?.truncated === true,
      entries: (turn?.items ?? []).slice().reverse().map(item => ({ turnId: turn.id, item }))
    };
  }

  matchesDispatch(dispatch) {
    return this.desktop?.matchesDispatch(dispatch) ?? false;
  }

  async findDispatches(dispatch) {
    return await this.desktop?.findDispatches(dispatch) ?? {};
  }

  async read(sessionId, options) {
    if (this.desktop) return this.desktop.read(sessionId, options);
    return this.withDaemon(async client => {
      const thread = await this.identity(client, sessionId);
      return readPublicPage({ target, sessionId, workspacePath: thread.cwd }, options,
        (position, limit) => this.itemPage(client, sessionId, position, limit));
    });
  }

  async send({ sessionId, expectedWorkspace, prompt, operationId, mode, thinking, model, expectedTurnId: pinnedTurnId }) {
    if (this.desktop) return this.desktop.send({ sessionId, expectedWorkspace, prompt, operationId, mode, thinking, model });
    if (!await codexChoiceAllowed(this, model, thinking)) return notSent('model_unsupported');
    try {
      return await this.withDaemon(async client => {
        const workspace = expectedWorkspace ?? null;
        let observed = await this.inspect(client, sessionId, workspace);
        if (mode === 'steer' && (!pinnedTurnId || observed.status.state !== 'active' || observed.status.activeTurnId !== pinnedTurnId)) {
          return notSent('target_execution_changed');
        }
        let blocked = sendBlocked(observed.status, mode);
        if (blocked) return blocked;
        if (observed.status.state === 'idle' && (observed.thread.status?.type === 'notLoaded' || observed.status.latestTurn)) {
          const resumed = await client.request('thread/resume', { threadId: sessionId, excludeTurns: true });
          checkIdentity(target, resumed?.thread, sessionId, observed.thread.cwd);
          observed = await this.inspect(client, sessionId, workspace);
          blocked = sendBlocked(observed.status, mode);
          if (blocked) return blocked;
          if (observed.thread.status?.type === 'notLoaded') return notSent('original_task_resume_failed');
        }

        const steer = observed.status.state === 'active';
        const expectedTurnId = observed.status.activeTurnId;
        if (steer && (model || thinking)) return notSent('model_unsupported');
        if (steer && !expectedTurnId) return notSent('target_execution_changed');
        try {
          const ack = await client.request(steer ? 'turn/steer' : 'turn/start', {
            threadId: sessionId, clientUserMessageId: operationId,
            input: [{ type: 'text', text: '[AGY_BRIDGE_OP:' + operationId + ']\n' + prompt }],
            ...(steer ? { expectedTurnId } : { ...(model && { model }), ...(thinking && { effort: thinking }) })
          });
          const turnId = steer ? ack?.turnId ?? ack?.turn?.id : ack?.turn?.id;
          if (typeof turnId !== 'string' || !turnId || (steer && turnId !== expectedTurnId)) return unknownOutcome(operationId);
          return { result: 'accepted', operationId, sessionId, turnId, effectiveDelivery: steer ? 'steer' : 'startNow' };
        } catch (error) {
          return writeFailure(error, operationId);
        }
      });
    } catch (error) {
      return preflightFailure(error, operationId);
    }
  }

  async interrupt({ sessionId, expectedWorkspace, expectedTurnId }) {
    if (this.desktop) return this.desktop.interrupt({ sessionId, expectedWorkspace, expectedTurnId });
    try {
      return await this.withDaemon(async client => {
        const { status } = await this.inspect(client, sessionId, expectedWorkspace ?? null);
        if (status.state !== 'active' || status.activeTurnId !== expectedTurnId) return notSent('target_execution_changed');
        try {
          const ack = await client.request('turn/interrupt', { threadId: sessionId, turnId: expectedTurnId });
          if (!ack || typeof ack !== 'object' || Array.isArray(ack)) return unknownOutcome();
          return { result: 'accepted', sessionId, turnId: expectedTurnId };
        } catch (error) {
          return writeFailure(error);
        }
      });
    } catch (error) {
      return preflightFailure(error);
    }
  }

  async projects(onCapabilities) {
    return this.desktop ? this.desktop.projects(onCapabilities) : [];
  }

  async models() {
    if (this.modelCache?.expiresAt > this.clock()) return this.modelCache.catalog;
    this.modelRequest ??= Promise.resolve().then(async () => {
      const args = sshRelayArgs({ ...this.config, requestTimeoutMs: modelRequestMs }, codexModelsRelay, []);
      const { stdout } = await this.execModels('ssh', args, {
        encoding: 'utf8', timeout: modelRequestMs, maxBuffer: 256 * 1024, windowsHide: true
      });
      const result = JSON.parse(stdout);
      const catalog = combineCodexCatalog(result, result?.models);
      if (catalog.defaultModel || catalog.defaultThinking || catalog.models.length) {
        this.modelCache = { catalog, expiresAt: this.clock() + modelCacheMs };
      }
      return catalog;
    }).catch(() => combineCodexCatalog(null, [])).finally(() => { this.modelRequest = undefined; });
    return this.modelRequest;
  }

  async create({ workspacePath, title, prompt, thinking, model }) {
    if (this.desktop) return this.desktop.create({ workspacePath, title, prompt, thinking, model });
    if (!await codexChoiceAllowed(this, model, thinking)) return notSent('model_unsupported');
    if (thinking && prompt === undefined) return notSent('initial_prompt_required');
    if (!workspaceKey(target, workspacePath)) return notSent('workspace_not_found');
    try {
      return await this.withDaemon(async client => {
        let thread;
        try {
          ({ thread } = await client.request('thread/start', { cwd: workspacePath, ephemeral: false, ...(model && { model }) }));
          if (typeof thread?.id !== 'string' || !thread.id) return creationFailure();
          checkIdentity(target, thread, thread.id, workspacePath);
        } catch (error) {
          return creationFailure(error);
        }
        const created = createdSession(target, thread.id, thread.cwd, title);
        try { await client.request('thread/name/set', { threadId: thread.id, name: title }); }
        catch { created.titleConfirmed = false; }
        if (prompt !== undefined) {
          const operationId = randomUUID();
          try {
            const ack = await client.request('turn/start', {
              threadId: thread.id, clientUserMessageId: operationId, ...(thinking && { effort: thinking }),
              input: [{ type: 'text', text: '[AGY_BRIDGE_OP:' + operationId + ']\n' + prompt }]
            });
            created.promptDelivery = typeof ack?.turn?.id === 'string' && ack.turn.id
              ? { result: 'accepted', operationId, turnId: ack.turn.id } : unknownOutcome(operationId);
          } catch (error) {
            created.promptDelivery = writeFailure(error, operationId);
          }
        }
        return created;
      });
    } catch (error) {
      return preflightFailure(error);
    }
  }

  async reconcile(sessionId, operationId) {
    if (this.desktop) {
      throw new BridgeError('NATIVE_TOOL_UNAVAILABLE', '101 桌面管道请用 bridge_read 在原会话历史核对 operationId。');
    }
    return this.withDaemon(async client => {
      await this.identity(client, sessionId);
      let position = { native: null, kind: null };
      const seen = new Set();
      for (let scan = 0; scan < 20; scan++) {
        const page = await this.itemPage(client, sessionId, position, 50);
        for (const { turnId, item } of page.entries) {
          if (item?.type === 'userMessage' && item.clientId === operationId && typeof turnId === 'string' && turnId) {
            return { result: 'accepted', operationId, sessionId, turnId, userMessageId: item.id ?? null };
          }
        }
        if (!page.nextCursor || seen.has(page.nextCursor)) break;
        seen.add(page.nextCursor);
        position = { native: page.nextCursor, kind: page.kind };
      }
      return unknownOutcome(operationId);
    });
  }
}
