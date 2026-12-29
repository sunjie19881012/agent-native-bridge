import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cageDispatchLedger } from './cage-dispatch.mjs';
import { stateDirectory } from '../shared/config.mjs';
import { readPublicPage, redact } from '../shared/conversation.mjs';
import { createdSession, workspaceLabel } from '../shared/creation.mjs';
import { BridgeError, errorDetails, notSent } from '../shared/errors.mjs';

const target = 'cage-claude';
const sessions = '/api/mobile/cli/sessions';
const modelRoute = '/api/bridge/models';
const quota = '/api/bridge/quota';
const origin = '/api/bridge/origin';
const source = '[来自 Agent指挥中心]';
const promptBytes = 32 << 10;
const approvalRecheckMs = 5 * 60_000;

// The guest RPC uses Python's ASCII-escaped JSON with a 72 KiB line limit.
// Leave room for its envelope as well as the HTTP and channel text limit.
function fitsChannel(text) {
  return Buffer.byteLength(text) <= promptBytes
    && JSON.stringify(text).replace(/[^\x20-\x7e]/g, 'xxxxxx').length <= (70 << 10);
}

// Keep the original input in the queue. A recall must match the fingerprint
// of the failed job even when that job predates long-message support.
async function discussionExcerpt(directory, text) {
  const folder = path.join(directory, 'discussion-context');
  const file = path.join(folder, createHash('sha256').update(text).digest('hex') + '.md');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST' || await readFile(file, 'utf8') !== text) throw error;
  }
  const location = file.replace(/^([A-Za-z]):[\\/]/, (_, drive) => '/mnt/' + drive.toLowerCase() + '/').replaceAll('\\', '/');
  const note = '\n\n【讨论原文较长，中段已折叠】请先通过 ssh wsl 分段读取完整消息，保留老板的决定和各方最终立场。'
    + '只读此文件，无需修改或派单。\n' + location + '\n\n';
  // Keep both the identity/topic and the final instructions. Slice on code
  // points so neither Chinese text nor supplementary characters are split.
  const points = Array.from(text);
  let keep = Math.min(points.length, promptBytes);
  while (keep > 0) {
    const head = Math.floor(keep / 3);
    const excerpt = points.slice(0, head).join('') + note + points.slice(head - keep).join('');
    if (fitsChannel(excerpt)) return excerpt;
    keep = Math.floor(keep * 0.8);
  }
  throw new Error('讨论原文路径过长');
}
const uuid4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const operationPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const responses = {
  account_locked: ['CAGE_LOCKED', '请先在 Cage 工作台解锁。'],
  service_unavailable: ['CAGE_UNAVAILABLE', '当前无法连接 Cage 工作台。'],
  bridge_forbidden: ['CAGE_FORBIDDEN', '当前桥接凭据无权访问此项目或会话。'],
  bridge_credential_invalid: ['CAGE_AUTH_FAILED', '临时或正式桥接凭据已失效或无法读取。'],
  outcome_unknown: ['UNKNOWN_OUTCOME', 'Cage 回执未知，请按 operationId 查看原会话。']
};
const invalid = () => new BridgeError('CAGE_INVALID_RESPONSE', 'Cage 返回的会话或回执格式有误。');
const forbidden = () => new BridgeError(...responses.bridge_forbidden);
const blocked = () => new BridgeError('CAGE_KILL_SWITCH_ACTIVE', 'Cage 派单停用开关已开启。');
const receipt = (result, operationId, requestId) => ({ result, operationId, requestId });
const unknown = (operationId, requestId) => ({
  ...receipt('unknown', operationId, requestId), code: 'UNKNOWN_OUTCOME', reason: 'cage_receipt_unavailable',
  message: '请用 bridge_read 按 operationId 或 requestId 核对原会话，再决定后续操作。'
});
export const cageNotConfigured = () => new BridgeError('CAGE_NOT_CONFIGURED', '该 Cage Claude 目标尚未配置。');

function sessionPath(id) {
  if (typeof id !== 'string' || !uuid4.test(id)) throw forbidden();
  return sessions + '/' + id;
}

function allowedRoute(method, route) {
  if (method === 'GET' && (route === sessions || route === quota || route === modelRoute)) return true;
  if (method === 'POST' && (route === sessions || route === origin)) return true;
  if (!route.startsWith(sessions + '/')) return false;
  const [id, action, extra] = route.slice(sessions.length + 1).split('/');
  return extra === undefined && uuid4.test(id)
    && (method === 'GET' && action === undefined || method === 'POST' && ['messages', 'stop', 'open', 'show-discussion', 'archive-discussion'].includes(action));
}

function requestId(id, operationId) {
  if (!operationPattern.test(operationId)) throw new BridgeError('INVALID_ARGUMENTS', '发送编号格式无效。');
  if (uuid4.test(operationId)) return operationId;
  // Cage accepts only RFC4122 v4 UUIDs. Keep the caller ID in the local
  // receipt ledger so bridge_read can still match it to a native turn.
  const hash = createHash('sha256').update(JSON.stringify([id, operationId])).digest().subarray(0, 16);
  hash[6] = (hash[6] & 15) | 64;
  hash[8] = (hash[8] & 63) | 128;
  const hex = hash.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function execute(exec, args, timeout, input) {
  return new Promise(resolve => {
    const child = exec('wsl', args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 4 << 20 },
      (error, stdout) => resolve({ error, stdout }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

function responseError(code, method, native, processError) {
  const error = publicResponseError(code, method, native, processError);
  error.nativeCode = code ?? (processError?.killed ? 'CLI_TIMEOUT' : processError?.code ?? 'INVALID_CLI_RESPONSE');
  return error;
}

function publicResponseError(code, method, native, processError) {
  if (responses[code]) return new BridgeError(...responses[code]);
  if (processError?.code === 'ENOENT' || native?.http_status === 503) return new BridgeError(...responses.service_unavailable);
  // The two normal send races are explicit pre-admission rejections.
  if (code === 'state_conflict') {
    if (/最多保留\s*\d+\s*个终端|Cage 终端已达上限/.test(native.message ?? '')) {
      return new BridgeError('CAGE_TERMINAL_LIMIT', 'Cage 终端已达上限，请先关闭不用的会话。');
    }
    if (/尚未确认(?:手动)?审批模式或通道未就绪/.test(native.message ?? '')) {
      return new BridgeError('CAGE_NOT_READY', 'Cage 桥接通道尚未就绪。');
    }
    if (/已有消息正在处理|会话正忙/.test(native.message ?? '')) return new BridgeError('CAGE_BUSY', 'Cage 会话正在处理消息。');
    return new BridgeError('CAGE_CONFLICT', 'Cage 会话状态已变化，请重新读取状态。');
  }
  return method === 'POST' ? new BridgeError(...responses.outcome_unknown) : new BridgeError(...responses.service_unavailable);
}

const turnStatus = status => ({ queued: 'queued', running: 'inProgress', completed: 'completed',
  failed: 'failed', interrupted: 'interrupted', stopped: 'interrupted' })[status] ?? 'unknown';
const phase = turn => turn?.status === 'queued' ? 'accepted' : ['completed', 'failed', 'stopped', 'interrupted'].includes(turn?.status)
  ? 'completed' : turn?.status === 'running' ? 'received' : null;
const interruptPrompt = /^\[Request interrupted by user(?: for tool use)?\]$/;
const bridgeIssues = {
  program_changed: 'Claude 已更新，旧进程无法核验。请在 Cage 退出 Claude 后重新打开原会话',
  terminal_closed: 'Claude 终端已关闭，请在 Cage 重新打开原会话',
  channel_offline: '派单通道已断开，请在 Cage 检查 Claude 的 MCP 连接',
  permission: '派单权限未确认，请在 Cage 检查审批模式和通道权限',
  session_pending: '正在等待 Claude 会话就绪',
  identity: '无法核验派单进程身份，请在 Cage 重新打开原会话'
};

function isInterruptMarker(turn) {
  return Boolean(turn && typeof turn.prompt === 'string' && interruptPrompt.test(turn.prompt.trim())
    && !turn.text && !turn.approval);
}

// Claude Code 把本地命令和输出分别记为用户轮次。只跳过独立记录，
// 保留引用标签的提问、已排队的派单和真正调用了模型的斜杠命令。
function isLocalCommand(turn) {
  if (typeof turn?.prompt !== 'string' || turn.status === 'queued' || turn.approval || turn.text
      || turn.model || turn.pending_request || turn.tools?.length || turn.tokens) return false;
  const prompt = turn.prompt.trim();
  if (/^<local-command-(stdout|stderr|caveat)>[\s\S]*<\/local-command-\1>$/.test(prompt)) return true;
  return /<command-name>\/[^<]+<\/command-name>/.test(prompt)
    && /^(?:<command-(name|message)>[^<]*<\/command-\1>\s*)+(?:<command-args>[\s\S]*<\/command-args>)?$/.test(prompt);
}

// Claude Code logs tool-approval denial as a trailing user interrupt record with
// a new UUID instead of an assistant reply. Fold it back into the dispatched turn
// so Sidecar tracking, card outcome, and auto-read match the original turnId.
function normalizeTurns(rawTurns) {
  const result = [];
  for (const turn of rawTurns ?? []) {
    if (isLocalCommand(turn)) continue;
    if (isInterruptMarker(turn) && result.length > 0) {
      const previous = result.at(-1);
      const note = turn.prompt.trim();
      result[result.length - 1] = {
        ...previous, status: 'interrupted',
        text: previous.text ? previous.text + '\n' + note : note
      };
      continue;
    }
    result.push(turn);
  }
  return result;
}

// Claude Code writes background command notifications as user turns with their own UUID.
// Keep the raw transcript, but do not attribute a failed notification to the preceding request.
function isTaskNotification(turn) {
  const prompt = typeof turn?.prompt === 'string' ? turn.prompt.trim() : '';
  return prompt?.startsWith('<task-notification>') && prompt.endsWith('</task-notification>')
    && /<task-id>[^<]+<\/task-id>/.test(prompt) && /<status>[^<]+<\/status>/.test(prompt);
}

function reconcileFailure(turns, prior) {
  const work = turns.findLast(turn => !isTaskNotification(turn));
  const failedId = prior.outcomeTurnId ?? prior.unread?.turnId;
  const failure = failedId ? turns.find(turn => turn.id === failedId)
    : turns.findLast(turn => turn.status === 'failed' || /^\s*API Error:/i.test(turn.text));
  // Legacy snapshots can lack a turn ID. Require evidence of a subsequent reply,
  // except when the failed turn was itself just a background notification.
  if (!failure) return;
  if (!work && isTaskNotification(failure)) return { outcome: null };
  if (!work?.id || work.status !== 'completed' || !work.text?.trim() || /^\s*API Error:/i.test(work.text)) return;
  if (!isTaskNotification(failure) && turns.indexOf(failure) >= turns.indexOf(work)) return;
  return { outcome: 'completed', turnId: work.id };
}

const quotaTime = value => value < 1e12 ? value * 1000 : value;

function quotaNeedsRefresh(snapshot, now) {
  return [snapshot.five_hour, snapshot.seven_day].some(row => {
    const observed = quotaTime(row?.observed_at || snapshot.observed_at);
    return !Number.isFinite(row?.used_percentage) || observed > now || now - observed >= 300_000
      || (row.resets_at > 0 && quotaTime(row.resets_at) <= now);
  });
}

function turnRuntime(turn) {
  const model = turn?.model;
  const runtime = {
    ...(typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/.test(model) && { model }),
    ...(['low', 'medium', 'high', 'xhigh', 'max'].includes(turn?.effort) && { thinking: turn.effort })
  };
  return runtime.model || runtime.thinking ? runtime : undefined;
}

function window(row, minutes) {
  if (!Number.isFinite(row?.used_percentage)) return null;
  const observed = new Date(quotaTime(row.observed_at));
  return { usedPercent: Math.min(100, Math.max(0, row.used_percentage)), windowDurationMins: minutes,
    ...(row.observed_at > 0 && Number.isFinite(observed.getTime()) && { observedAt: observed.toISOString() }),
    resetsAt: Number.isFinite(row.resets_at) && row.resets_at > 0 ? row.resets_at : null };
}

export class CageClaude {
  constructor(config, { env = process.env, directory = stateDirectory(env), exec = execFile,
    clock = Date.now, sleep = delay, io = { lstat }, ledger = cageDispatchLedger(directory), log = console.warn } = {}) {
    if (!config) throw cageNotConfigured();
    Object.assign(this, { config, directory, exec, clock, sleep, io, ledger, log });
    this.returnQueue = Promise.resolve();
    this.workspaces = new Map(Object.entries(config.workspaces ?? { [config.workspacePath]: config.credentialPath }));
    this.defaultWorkspace = this.workspaces.keys().next().value;
  }

  wsl(args) {
    return execute(this.exec, [...(this.config.wslDistro ? ['--distribution', this.config.wslDistro] : []),
      '--exec', ...args], this.config.requestTimeoutMs);
  }

  async request(method, route, data, workspace = this.defaultWorkspace) {
    if (!allowedRoute(method, route)) throw forbidden();
    this.workspace(workspace);
    const credentialPath = this.workspaces.get(workspace);
    const { cageBin, wslDistro, requestTimeoutMs } = this.config;
    const { error, stdout } = await execute(this.exec, [
      ...(wslDistro ? ['--distribution', wslDistro] : []), '--exec',
      cageBin, 'agent', 'request', method, route, '--scope', 'local', '--bridge-credential', credentialPath,
      ...(method === 'POST' ? ['--input', '-'] : [])
    ], requestTimeoutMs, method === 'POST' ? JSON.stringify(data ?? {}) : undefined);
    let packet;
    try { packet = JSON.parse(stdout); } catch { throw responseError(null, method, null, error); }
    // Cage rejects an unknown JSON field before mobileNewSession can persist a record.
    // The CLI version alone says nothing about the running Cage backend.
    if (method === 'POST' && route === sessions && data?.discussion && !error?.killed
        && packet?.protocol === 1 && packet.status === 'error'
        && packet.error?.code === 'request_rejected' && packet.error.http_status === 400) {
      if (/(?:^|\s)请求格式无效\s*$/.test(packet.error.message ?? '')) {
        throw new BridgeError('CAGE_CREATE_FORMAT', 'Cage 不支持此会话创建格式。');
      }
      throw new BridgeError('CAGE_CREATE_INPUT', 'Cage 拒绝了会话创建参数。');
    }
    if (error || packet?.error || packet?.status === 'error') throw responseError(packet?.error?.code, method, packet?.error, error);
    const value = packet?.data;
    if (packet?.protocol !== 1 || packet.status !== 'completed' || !(value?.http_status >= 200 && value?.http_status < 300)
        || !value.body || typeof value.body !== 'object' || Array.isArray(value.body)) {
      throw method === 'POST' ? new BridgeError(...responses.outcome_unknown) : invalid();
    }
    return value.body;
  }

  async checkSwitch() {
    const file = this.config.killSwitchPath;
    if (!file) return;
    if (path.posix.isAbsolute(file) && !file.startsWith('//')) {
      const { error } = await this.wsl(['/usr/bin/test', '-e', file, '-o', '-L', file]);
      if (!error) throw blocked();
      if (error.code !== 1) throw new BridgeError('CAGE_KILL_SWITCH_UNAVAILABLE', '无法确认 Cage 派单停用开关状态。');
      return;
    }
    try { await this.io.lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      throw new BridgeError('CAGE_KILL_SWITCH_UNAVAILABLE', '无法确认 Cage 派单停用开关状态。');
    }
    throw blocked();
  }

  verify(row, id = row?.id, workspace = this.defaultWorkspace) {
    sessionPath(id);
    if (row?.id !== id || row.workspace !== workspace
        || (row.provider && row.provider !== 'claude') || row.archived || row.deleted || row.deleting
        || row.bridge_managed === false) throw forbidden();
    return row;
  }

  async inWorkspace(read) {
    let unavailable;
    for (const workspace of this.workspaces.keys()) {
      try { return await read(workspace); }
      catch (error) {
        if (error.code === 'CAGE_AUTH_FAILED') unavailable ??= error;
        else if (error.code !== 'CAGE_FORBIDDEN') throw error;
      }
    }
    throw unavailable ?? forbidden();
  }

  async detail(id, workspace) {
    const route = sessionPath(id);
    const read = async scope => this.verify(await this.request('GET', route, undefined, scope), id, scope);
    return workspace === undefined ? this.inWorkspace(read) : read(workspace);
  }

  async verifyOrigin(proof) {
    return this.inWorkspace(async workspace => {
      const value = await this.request('POST', origin, { proof }, workspace);
      sessionPath(value.session_id);
      if (value.workspace !== workspace) throw forbidden();
      return { sessionId: value.session_id, expectedWorkspace: workspace };
    });
  }

  summary(row, detailed = false) {
    const turns = normalizeTurns(row.turns);
    const last = turns?.at(-1);
    const pending = turns?.findLast(turn => turn.approval)?.approval;
    // 本地操作短暂占用终端时，不能把上一轮任务重新标为运行中并再次报完成。
    const localBusy = row.active === true && isLocalCommand(row.turns?.at(-1)) && last?.status !== 'running';
    const active = (row.active === true && !localBusy) || (detailed && ['queued', 'stopping'].includes(last?.status));
    const state = pending ? 'waiting_approval' : active ? 'active' : 'idle';
    const notification = detailed && isTaskNotification(last);
    const latest = notification && state === 'idle' ? turns.findLast(turn => !isTaskNotification(turn)) : last;
    const tools = Array.isArray(latest?.tools) ? latest.tools : [];
    const runtime = detailed && turnRuntime(latest);
    const issue = row.bridge_ready !== true && Object.hasOwn(bridgeIssues, row.bridge_issue) ? row.bridge_issue : null;
    return {
      target, sessionId: row.id, workspacePath: row.workspace,
      title: redact(String(row.custom_title || row.title || 'Claude Code')).slice(0, 200),
      state, updatedAt: row.updated_at ?? null,
      activeTurnId: state !== 'idle' ? latest?.id ?? null : null,
      activeFlags: pending ? ['waiting_approval'] : [],
      ...(issue && { canSend: false, bridgeIssue: bridgeIssues[issue], bridgeCode: 'CAGE_' + issue.toUpperCase() }),
      ...(notification && { backgroundTurn: true }),
      ...(notification && state === 'idle' && (last.status === 'failed' || /^\s*API Error:/i.test(last.text))
        && { backgroundIssue: last.text?.includes('EAI_AGAIN') ? 'dns' : 'failed' }),
      latestTurn: latest ? { id: latest.id, status: turnStatus(latest.status) } : null,
      ...(runtime && { runtime }),
      ...(detailed && state === 'active' && latest?.status === 'running' && { runtime: {
        ...runtime,
        ...(Number.isSafeInteger(latest.pending_request) && latest.pending_request > 0 && { pendingRequest: latest.pending_request }),
        ...(Number.isSafeInteger(latest.tokens) && latest.tokens > 0 && { tokens: latest.tokens }),
        toolCount: tools.length, finishedTools: tools.filter(tool => tool?.status !== 'called').length,
        replyLength: latest.text?.length ?? 0
      } }),
      ...(detailed && { canSend: !localBusy && row.bridge_ready === true && row.can_send !== false,
        ...(phase(latest) && { receipt: phase(latest) }) }),
      ...(pending && { approval: { tool: /^[a-z0-9._:-]{1,128}$/i.test(pending.tool ?? '') ? pending.tool : '工具',
        preview: pending.preview === true } })
    };
  }

  async models(sessionId) {
    if (sessionId) return { models: [] };
    if (this.modelCache?.expires > this.clock()) return this.modelCache.catalog;
    this.modelRequest ??= this.request('GET', modelRoute).then(({ models }) => {
      const catalog = { models: Array.isArray(models) ? models : [] };
      if (catalog.models.length) this.modelCache = { catalog, expires: this.clock() + 300_000 };
      return catalog;
    }).finally(() => { this.modelRequest = null; });
    return this.modelRequest;
  }

  async list(limit = 30) {
    return (await this.sample({ limit })).sessions;
  }

  async sample({ limit = 100, previousSessions = [], includeQuota = false, overlappingReturns = [], recheckApprovals = false } = {}) {
    const workspaces = [...this.workspaces.keys()];
    const catalogs = await Promise.allSettled(workspaces.map(async workspace => {
      const value = await this.request('GET', sessions, undefined, workspace);
      if (!Array.isArray(value.sessions)) throw invalid();
      return value.sessions.map(raw => this.verify(raw, raw?.id, workspace));
    }));
    if (catalogs.every(result => result.status === 'rejected')) throw catalogs[0].reason;
    const rows = catalogs.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    // Only a successful, unpaginated workspace list can establish absence.
    const complete = new Set(workspaces.filter((_, i) => catalogs[i].status === 'fulfilled'));
    const listed = new Set(rows.map(row => row.id));
    const missing = previousSessions.filter(row => complete.has(row.workspacePath) && !listed.has(row.sessionId));
    if (catalogs.length > 1) rows.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    const priorById = new Map(previousSessions.map(item => [item.sessionId, item]));
    const overlapping = new Set(overlappingReturns);
    const now = this.clock();
    const details = await Promise.all(rows.slice(0, limit).map(async row => {
      const prior = priorById.get(row.id);
      const inFlight = row.active === true;
      const revision = row.revision ?? row.updated_at;
      // Cage 在放行工具后仍会标记 active。只短暂复用已核实的超时审批，目录变化时立即读详情。
      if (inFlight && prior?.approvalTimedOut && prior.state === 'waiting_approval' && !recheckApprovals
          && prior.cageChecked === revision && prior.updatedAt === (row.updated_at ?? null)
          && now >= prior.approvalCheckedAt && now - prior.approvalCheckedAt < approvalRecheckMs) {
        return { ...this.summary(row), state: 'waiting_approval', activeFlags: ['waiting_approval'],
          latestTurn: prior.latestTurn, activeTurnId: prior.activeTurnId, approval: prior.approval,
          approvalSince: prior.approvalSince, approvalTimedOut: true, canSend: false,
          approvalCheckedAt: prior.approvalCheckedAt, cageChecked: revision };
      }
      // An admitted or previously active turn also gets one final detail read
      // when the catalog goes idle, so a completed receipt can be observed.
      const idle = !inFlight && !overlapping.has(row.id) && !prior?.pendingReturns?.length
        && (!prior || prior.approvalTimedOut || (!prior.tracking && !['active', 'waiting_approval'].includes(prior.state)));
      const verifyFailure = prior?.outcome === 'failed' || prior?.backgroundIssue;
      if (idle && (!verifyFailure || prior.approvalTimedOut || (revision != null && prior.cageChecked === revision))) {
        const summary = this.summary(row);
        if (prior?.updatedAt && prior.updatedAt === summary.updatedAt && prior.state === 'idle' && prior.runtime) {
          summary.runtime = prior.runtime;
        }
        if (!verifyFailure) return summary;
        return { ...summary, cageChecked: prior.cageChecked, backgroundIssue: prior.backgroundIssue, latestTurn: prior.latestTurn };
      }
      let detail;
      try { detail = await this.detail(row.id, row.workspace); }
      catch (error) {
        // An optional history check must not take the whole target offline.
        if (!idle) throw error;
        return { ...this.summary(row), backgroundIssue: prior.backgroundIssue };
      }
      const current = this.summary(detail, true);
      if (current.state === 'idle') {
        if (current.backgroundIssue || current.latestTurn?.status === 'failed' || verifyFailure) current.cageChecked = revision;
        if (prior?.outcome === 'failed' && !prior.tracking && !prior.approvalTimedOut) {
          current.failureCorrection = reconcileFailure(normalizeTurns(detail.turns), prior);
        }
      }
      if (overlapping.has(row.id)) current.recentTurns = normalizeTurns(detail.turns).slice(-24)
        .map(turn => ({ id: turn.id, status: turnStatus(turn.status) }));
      if (current.state === 'waiting_approval') {
        const sameApproval = prior?.state === 'waiting_approval' && prior.activeTurnId === current.activeTurnId
          && prior.approval?.tool === current.approval.tool;
        current.approvalSince = sameApproval ? prior.approvalSince ?? now : now;
        if (now - current.approvalSince >= this.config.approvalTimeoutMs) {
          current.approvalTimedOut = true;
          current.approvalCheckedAt = now;
          current.cageChecked = revision;
          current.canSend = false;
        }
      }
      return current;
    }));
    let cached;
    if (includeQuota) {
      try { cached = await this.rateLimits(); } catch { /* a cached quota must not hide owned sessions */ }
    }
    return { sessions: details, catalog: details, ...(cached && { quota: cached }),
      ...(missing.length && { missingSessionIds: missing.map(row => row.sessionId) }) };
  }

  heartbeat(options) { return this.sample(options); }

  async rateLimits({ refresh = false } = {}) {
    const catalogs = await Promise.allSettled([...this.workspaces.keys()].map(async workspace => {
      const value = await this.request('GET', quota, undefined, workspace);
      if (!Array.isArray(value.accounts)) throw invalid();
      return value.accounts.map(account => ({ ...account, workspace }));
    }));
    if (catalogs.every(result => result.status === 'rejected')) throw catalogs[0].reason;
    const accounts = catalogs.flatMap(result => result.status === 'fulfilled' ? result.value : [])
      .filter(account => account?.quota && Number.isFinite(account.quota.observed_at))
      .sort((left, right) => quotaTime(right.quota.observed_at) - quotaTime(left.quota.observed_at));
    const selected = accounts[0];
    if (!selected) return null;
    const { localQuotaConfigPath, cageBin, wslDistro, requestTimeoutMs } = this.config;
    const now = this.clock();
    let latest = selected.quota;
    // 只有独立看板明确配置本机工作台时才主动刷新。账号必须来自已授权的桥接查询。
    if (refresh && localQuotaConfigPath && typeof selected.account_id === 'string' && selected.account_id
        && quotaNeedsRefresh(latest, now) && now - (this.lastQuotaAttempt ?? -Infinity) >= 300_000) {
      this.lastQuotaAttempt = now;
      const { error } = await execute(this.exec, [
        ...(wslDistro ? ['--distribution', wslDistro] : []), '--exec', cageBin, 'agent', 'call',
        'claude-accounts.change', '--config', localQuotaConfigPath, '--scope', 'local', '--input', '-'
      ], requestTimeoutMs, JSON.stringify({ action: 'refresh', id: selected.account_id }));
      // 不使用、保存或展示工作台的账号列表。即便 CLI 超时，也只采信原项目重新授权返回的读数。
      const verified = await this.request('GET', quota, undefined, selected.workspace);
      latest = verified.accounts?.find(row => row?.account_id === selected.account_id)?.quota;
      if (!latest) throw forbidden();
      if (error && quotaNeedsRefresh(latest, this.clock())) throw responseError(null, 'GET', null, error);
    }
    const primary = window(latest.five_hour, 300);
    const secondary = window(latest.seven_day, 10080);
    const at = quotaTime(latest.observed_at);
    return (primary || secondary) && at > 0 && at <= this.clock()
      ? { observedAt: new Date(at).toISOString(), rateLimits: { primary, secondary } } : null;
  }

  async status(id) {
    try { return this.summary(await this.detail(id), true); }
    catch (error) {
      if (!['CAGE_LOCKED', 'CAGE_UNAVAILABLE', 'CAGE_AUTH_FAILED', 'UNKNOWN_OUTCOME'].includes(error.code)) throw error;
      return { target, sessionId: id, state: error.code === 'CAGE_LOCKED' ? 'locked' : 'offline',
        title: null, updatedAt: null, workspacePath: this.workspaces.size === 1 ? this.defaultWorkspace : null, latestTurn: null,
        activeTurnId: null, activeFlags: [], canSend: false, error: errorDetails(error) };
    }
  }

  async read(id, options = {}) {
    const view = await this.detail(id);
    const operations = await this.ledger.operations(id);
    // Cage returns a bounded transcript with turns ordered oldest to newest.
    // Keep IDs rather than array indexes as anchors across concurrent writes.
    const entries = [];
    const turns = normalizeTurns(view.turns).reverse();
    for (const turn of turns) {
      if (typeof turn?.id !== 'string' || turn.status === 'queued') continue;
      if (typeof turn.text === 'string' && turn.text) entries.push({ turnId: turn.id,
        item: { id: turn.id + ':assistant', type: 'agentMessage', phase: phase(turn) === 'completed' ? 'final_answer' : 'commentary',
          text: turn.text, truncated: turn.truncated === true } });
      if (typeof turn.prompt === 'string' && turn.prompt) entries.push({ turnId: turn.id,
        item: { id: turn.id + ':user', type: 'userMessage', clientId: operations.get(turn.id),
          content: [{ type: 'text', text: turn.prompt }] } });
    }
    const page = await readPublicPage({ target, sessionId: id, workspacePath: view.workspace }, { ...options, preserveBudget: true },
      async () => ({ kind: 'cage-turns', anchor: entries[0]?.item.id ?? null, entries,
        truncated: view.history_truncated === true, nextCursor: null }));
    if (options.includeTurnRuntime) {
      for (const message of page.messages) {
        if (message.role !== 'assistant' || message.phase !== 'final_answer') continue;
        const turn = turns.find(row => row.id === message.turnId);
        const runtime = turn?.status === 'completed' && turnRuntime(turn);
        if (runtime) message.runtime = runtime;
      }
    }
    return page;
  }

  projects() { return [...this.workspaces.keys()].map(workspace => ({ path: workspace, label: workspaceLabel(workspace) })); }

  workspace(workspacePath) {
    if (!this.workspaces.has(workspacePath)) throw forbidden();
  }

  resetDispatchWindow() { return this.ledger.resetWindow(); }
  dispatchUsage() { return this.ledger.usage(this.clock(), this.config.maxSendsPer5h); }

  sendReturn(args) {
    const result = this.returnQueue.then(async () => {
      for (const backoff of [0, 1500, 3000, 6000]) {
        if (backoff) await this.sleep(backoff);
        const reply = await this.send(args, { isReturn: true });
        if (reply.result !== 'unknown') return reply;
      }
      await this.sleep(1500);
      return this.confirmReturn(args);
    });
    this.returnQueue = result.catch(() => {});
    return result;
  }

  async warnUnknown(operationId, id, code) {
    const safeCode = /^[a-z0-9_-]{1,80}$/i.test(String(code)) ? String(code) : 'UNRECOGNIZED_ERROR';
    this.log('[cage-send] unknown receipt', { operationId, requestId: id, code: safeCode });
    try { await this.ledger.recordUnknown(this.clock(), operationId, id, safeCode); }
    catch { this.log('[cage-send] receipt diagnostic write failed', { operationId, requestId: id }); }
  }

  async confirmReturn({ sessionId, expectedWorkspace, operationId }) {
    const id = requestId(sessionId, operationId);
    try {
      const view = await this.detail(sessionId, expectedWorkspace);
      const matched = view.turns?.find(turn => turn.id === id);
      if (matched || view.acknowledged_request_id === id) {
        return { ...receipt('accepted', operationId, id), turnId: id, receipt: phase(matched) ?? 'accepted' };
      }
    } catch (error) { await this.warnUnknown(operationId, id, error.nativeCode ?? error.code); }
    return unknown(operationId, id);
  }

  sendDiscussion(args) { return this.send(args, { isDiscussion: true }); }

  createDiscussion(args) { return this.create(args, { isDiscussion: true }); }

  async archiveDiscussion({ sessionId, workspacePath, turnId }, stillDedicated) {
    this.workspace(workspacePath);
    if (!turnId || !stillDedicated()) return false;
    await this.checkSwitch();
    const state = await this.detail(sessionId, workspacePath);
    const last = state.turns?.at(-1);
    if (!state.discussion || state.discussion_visible || state.pinned || state.custom_title || state.tasks?.count || state.running_tasks
        || state.active || last?.id !== turnId || last.status !== 'completed' || last.approval || !stillDedicated()) return false;
    const view = this.verify(await this.request('POST', sessionPath(sessionId) + '/archive-discussion',
      { turn_id: turnId }, workspacePath), sessionId, workspacePath);
    return view.discussion === true && !view.discussion_title && !view.discussion_visible;
  }

  async showDiscussion({ sessionId, workspacePath }) {
    this.workspace(workspacePath);
    await this.checkSwitch();
    const view = this.verify(await this.request('POST', sessionPath(sessionId) + '/show-discussion', {}, workspacePath), sessionId, workspacePath);
    return view.discussion === true && view.discussion_visible === true;
  }

  async send({ sessionId, expectedWorkspace, prompt, mode = 'queue', operationId = randomUUID(), model, thinking, resumeAfter },
    { isReturn = false, isDiscussion = false } = {}) {
    this.workspace(expectedWorkspace);
    if (model !== undefined || thinking !== undefined) return notSent('model_unsupported');
    if (mode !== 'queue') return notSent('delivery_mode_unsupported');
    if (typeof prompt !== 'string' || !prompt.trim()) return notSent('invalid_prompt');
    let text = prompt.startsWith(source) ? prompt : source + '\n' + prompt;
    const oversized = !fitsChannel(text);
    if (oversized && !isDiscussion) return notSent('prompt_too_large');
    await this.checkSwitch();
    const id = requestId(sessionId, operationId);
    const attempt = await this.ledger.attempt(sessionId, id);
    let view;
    try { view = await this.detail(sessionId, expectedWorkspace); }
    catch (error) {
      if (!isReturn || !attempt) throw error;
      await this.warnUnknown(operationId, id, error.nativeCode ?? error.code);
      return unknown(operationId, id);
    }
    const previous = view.turns?.find(turn => turn.id === id);
    if (previous || view.acknowledged_request_id === id)
      return { ...receipt('accepted', operationId, id), turnId: id, receipt: phase(previous) ?? 'accepted' };
    const state = this.summary(view, true);
    if (attempt) {
      const time = Date.parse(view.updated_at);
      const coversAttempt = view.history_truncated !== true || view.turns?.some(turn => turn.id === attempt.before_turn)
        || Number.isFinite(time) && time < attempt.at_ms;
      if (!isReturn || attempt.is_return !== 1 || !Array.isArray(view.turns) || !coversAttempt
          || state.state !== 'idle' || !state.canSend || view.connection_waiting) return unknown(operationId, id);
      await this.ledger.release(sessionId, id);
    }
    if (state.state === 'waiting_approval') return notSent('waiting_approval');
    if (state.state === 'active') return notSent('queue_waiting_for_idle');
    if (isDiscussion && resumeAfter && (state.latestTurn?.id !== resumeAfter || state.latestTurn.status !== 'failed')) {
      return notSent('target_execution_changed');
    }
    if (!state.canSend) return { ...notSent('bridge_not_ready', state.bridgeCode),
      ...(state.bridgeIssue && { message: state.bridgeIssue }) };
    if (oversized) {
      try { text = await discussionExcerpt(this.directory, text); }
      catch (error) {
        this.log('讨论原文保存失败', error.code ?? 'context_unavailable');
        return notSent('discussion_context_unavailable');
      }
    }
    const reservation = await this.ledger.reserve({ session: sessionId, request: id, operation: operationId,
      limit: this.config.maxSendsPer5h, now: this.clock(), isReturn, isDiscussion, beforeTurn: state.latestTurn?.id ?? null });
    if (reservation === 'limited') return { ...notSent('cage_rate_limit_exceeded'),
      retryAtMs: await this.ledger.nextAvailableAt(this.clock(), this.config.maxSendsPer5h) };
    if (reservation === 'duplicate') return unknown(operationId, id);
    try { await this.checkSwitch(); }
    catch (error) { await this.ledger.release(sessionId, id); throw error; }
    let response;
    try {
      response = await this.request('POST', sessionPath(sessionId) + '/messages',
        { request_id: id, text }, expectedWorkspace);
      const result = this.verify(response, sessionId, expectedWorkspace);
      const matched = result.turns?.find(turn => turn.id === id);
      if (!matched && result.acknowledged_request_id !== id) {
        await this.warnUnknown(operationId, id, 'MISSING_ACKNOWLEDGEMENT');
        return unknown(operationId, id);
      }
      return { ...receipt('accepted', operationId, id), turnId: id,
        beforeTurnId: state.latestTurn?.id ?? null, receipt: phase(matched) ?? 'accepted' };
    } catch (error) {
      if (!response && ['CAGE_LOCKED', 'CAGE_FORBIDDEN', 'CAGE_AUTH_FAILED', 'CAGE_BUSY', 'CAGE_NOT_READY'].includes(error.code)) {
        await this.ledger.release(sessionId, id);
        if (error.code === 'CAGE_BUSY') return notSent('queue_waiting_for_idle', error.code);
        if (error.code === 'CAGE_NOT_READY') return notSent('bridge_not_ready', error.code);
        return notSent('cage_rejected', error.code);
      }
      await this.warnUnknown(operationId, id, response ? 'INVALID_RESPONSE_IDENTITY' : error.nativeCode ?? error.code);
      return unknown(operationId, id);
    }
  }

  async create({ workspacePath, title, prompt, model, thinking, discussionTitle, operationId = randomUUID() }, { isDiscussion = false } = {}) {
    this.workspace(workspacePath);
    if (model !== undefined && !/^[a-z0-9][a-z0-9._:@/-]{0,127}$/i.test(model)
        || thinking !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(thinking)) return notSent('model_unsupported');
    await this.checkSwitch();
    if (!isDiscussion && !await this.ledger.available(this.clock(), this.config.maxSendsPer5h)) return notSent('cage_rate_limit_exceeded');
    const id = requestId('create:' + workspacePath, operationId);
    const input = { id, workspace: workspacePath, provider: 'claude', ...(isDiscussion && { discussion: true }),
      ...(model && { model }), ...(thinking && { effort: thinking }) };
    const createSession = async () => {
      if (isDiscussion && discussionTitle) {
        try {
          return await this.request('POST', sessions, { ...input, discussion_title: discussionTitle }, workspacePath);
        } catch (error) {
          if (error.code !== 'CAGE_CREATE_FORMAT') throw error;
          // Older Cage supports hidden discussions. Keep the ID and discussion:true.
          await this.checkSwitch();
        }
      }
      return this.request('POST', sessions, input, workspacePath);
    };
    let view;
    try {
      view = this.verify(await createSession(), id, workspacePath);
    } catch (error) {
      if (['CAGE_LOCKED', 'CAGE_FORBIDDEN', 'CAGE_AUTH_FAILED', 'CAGE_KILL_SWITCH_ACTIVE', 'CAGE_KILL_SWITCH_UNAVAILABLE'].includes(error.code)) throw error;
      // 旧版 Cage 可能已保存会话，沿用同一创建编号补建终端。
      if (error.code === 'CAGE_TERMINAL_LIMIT') return { ...unknown(operationId, id), reason: 'cage_terminal_limit' };
      if (isDiscussion) {
        if (error.code === 'CAGE_CREATE_FORMAT') return notSent('cage_discussion_unsupported', error.code);
        if (error.code === 'CAGE_CREATE_INPUT') return notSent('cage_creation_rejected', error.code);
        if (error.code === 'CAGE_UNAVAILABLE') return { ...unknown(operationId, id), reason: 'cage_creation_unavailable' };
        if (error.nativeCode === 'CLI_TIMEOUT') return { ...unknown(operationId, id), reason: 'cage_creation_timeout' };
      }
      return { ...unknown(operationId, id), reason: 'creation_receipt_unavailable' };
    }
    const result = createdSession(target, id, workspacePath, view.title || title);
    if (isDiscussion) {
      result.sidebar = view.discussion && !view.discussion_visible
        ? (view.discussion_title ? 'cage-grouped' : 'cage-hidden') : 'cage-visible';
      if (discussionTitle && !view.discussion) {
        return { ...result, promptDelivery: notSent('cage_discussion_unverified') };
      }
    }
    if (model && view.launch_model !== model || thinking && view.launch_effort !== thinking) {
      return { ...result, promptDelivery: notSent('cage_launch_settings_unavailable') };
    }
    if (prompt === undefined) return result;
    try {
      if (!view.bridge_ready && view.terminal_available === false) {
        await this.checkSwitch();
        await this.request('POST', sessionPath(id) + '/open', {}, workspacePath);
      }
      const deadline = this.clock() + this.config.requestTimeoutMs;
      const maximum = Math.ceil(this.config.requestTimeoutMs / 500);
      for (let attempt = 0; !view.bridge_ready && attempt < maximum && this.clock() < deadline; attempt++) {
        await this.sleep(500);
        view = await this.detail(id, workspacePath);
      }
      const delivery = await this.send({ sessionId: id, expectedWorkspace: workspacePath, prompt, operationId }, { isDiscussion });
      return { ...result, promptDelivery: delivery };
    } catch (error) {
      if (isDiscussion && error.code === 'CAGE_TERMINAL_LIMIT') return { ...unknown(operationId, id), reason: 'cage_terminal_limit' };
      return { ...result, promptDelivery: notSent('cage_preflight_failed', errorDetails(error).code) };
    }
  }

  async interrupt({ sessionId, expectedWorkspace, expectedTurnId }, reportPhase) {
    this.workspace(expectedWorkspace);
    reportPhase?.('switch');
    await this.checkSwitch();
    reportPhase?.('detail');
    const view = await this.detail(sessionId, expectedWorkspace);
    const turn = view.turns?.at(-1);
    if (!uuid4.test(expectedTurnId ?? '') || turn?.id !== expectedTurnId || turn.status !== 'running') {
      return notSent('turn_mismatch');
    }
    try {
      reportPhase?.('stop');
      this.verify(await this.request('POST', sessionPath(sessionId) + '/stop',
        { request_id: expectedTurnId }, expectedWorkspace), sessionId, expectedWorkspace);
      return { result: 'accepted', turnId: expectedTurnId };
    } catch (error) {
      if (['CAGE_CONFLICT', 'CAGE_LOCKED', 'CAGE_FORBIDDEN', 'CAGE_AUTH_FAILED'].includes(error.code)) {
        return notSent('cage_rejected', error.code);
      }
      return unknown(expectedTurnId, expectedTurnId);
    }
  }
}
