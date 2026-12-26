import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const name = 'agent-command-center';
// SSH publishes a new socket name on each connection. Resolve it on every
// request so a reconnect never requires restarting the Codex MCP process.
export function socketRequest(directory) {
  return async (url, options) => {
    const socket = readFileSync(join(directory, 'current'), 'utf8').trim();
    if (!/^panel-[0-9a-f]{16}\.sock$/.test(socket)) throw new Error('101 指挥中心连接尚未就绪');
    return new Promise((resolve, reject) => {
      const req = httpRequest(url, { socketPath: join(directory, socket), method: options.method,
        signal: options.signal, headers: options.headers, agent: false }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })));
      });
      req.on('error', reject);
      req.end(options.body);
    });
  };
}
const panelName = 'Agent 指挥中心';
const panelMime = 'text/html;profile=mcp-app';
// Restored tabs may still request an older build or the original unversioned URL.
// These aliases always read the same local file. Never resolve paths from client input.
const panelUri = /^ui:\/\/command-center\/panel(?:-[a-f0-9]{16})?\.html$/;
// Keep the URI shipped with b796311 on both desktops. Changing it on a catalog
// refresh invalidates open Codex tabs. panelBuild and /panel/update handle freshness.
const panelResource = Object.freeze({
  name: panelName, uri: 'ui://command-center/panel-95c1048e8337881a.html', mimeType: panelMime
});
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const readRoutes = ['/api/state', '/api/summary', '/api/projects'];
const writeRoutes = ['/api/refresh', '/api/prefs', '/api/create', '/api/dispatch-queue', '/api/dispatch-queue/edit', '/api/notify-main',
  '/api/review-triage', '/api/answer', '/api/agy-cli', '/api/discussions', '/api/cage-quota/reset', '/api/turn-control'];
const destinations = ['win-codex', '101-codex', 'win-dsh', '101-dsh', 'cage-claude', 'win-antigravity'];
const textField = maxLength => ({ type: 'string', minLength: 1, maxLength });
const countField = (maximum, defaultValue) => ({ type: 'integer', minimum: 1, maximum, default: defaultValue });
const session = { target: { type: 'string', enum: destinations }, sessionId: textField(200) };
const bridgeTool = (name, description, properties, required = ['target', 'sessionId']) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: !['bridge_send', 'bridge_cancel', 'bridge_interrupt'].includes(name),
    destructiveHint: ['bridge_cancel', 'bridge_interrupt'].includes(name) }
});
const bridgeTools = [
  bridgeTool('bridge_list', '查询各端会话。默认使用缓存，fresh=true 实时查询。', {
    target: { type: 'string', enum: ['all', ...destinations], default: 'all' },
    fresh: { type: 'boolean' }, limit: countField(100, 30)
  }, []),
  bridgeTool('bridge_status', '实时核对会话、工作区、当前轮次和审批状态。派单前先核对。', session),
  bridgeTool('bridge_quota', '读取指挥中心的额度和重置时间。按窗口报告缓存时间和距今多久。Cage 主动派单次数单独实时查询。', {
    target: { type: 'string', enum: ['all', ...destinations], default: 'all' }
  }, []),
  bridgeTool('bridge_queue', '仅查看当前对话发出的排队和发送中任务，可按目标端、会话或派单编号筛选。无需操作看板。', {
    ...session, operationId: textField(128)
  }, []),
  bridgeTool('bridge_cancel', '在用户授权下按原编号撤销当前对话发出且仍排队的一单。先用 bridge_queue 核对目标。不会中断已发送的任务。', {
    ...session, operationId: textField(128)
  }, ['target', 'sessionId', 'operationId']),
  bridgeTool('bridge_read', 'DSH 每页默认 50000 字符，传 nextCursor 到 cursor 续读同一条长消息，按消息 id 和 offset 拼接。分页读取会话公开记录。用 operationId 核对派单，下一页传 nextCursor。', {
    ...session, cursor: textField(16384), limit: countField(20, 3), maxChars: countField(50000, 50000)
  }),
  bridgeTool('bridge_interrupt', '仅在用户明确授权后请求中断当前轮次。先查 bridge_status，turnControls 含 interrupt 时使用 activeTurnId。不撤销排队任务。', {
    ...session, expectedWorkspace: textField(4096), expectedTurnId: textField(200),
    operationId: { ...textField(128), pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' }
  }, ['target', 'sessionId', 'expectedWorkspace', 'expectedTurnId', 'operationId']),
  bridgeTool('bridge_send', '按用户授权派单，默认忙时排队并回推。插队修改本轮目标时先查 bridge_status，turnControls 含 steer 时传 mode=steer 和 expectedTurnId=activeTurnId，不改变回推。每次用唯一 operationId，回执不明时先查记录，禁止换号重发。', {
    ...session, expectedWorkspace: { ...textField(4096), description: 'bridge_status 返回的目标工作区绝对路径' },
    mode: { type: 'string', enum: ['queue', 'steer'] }, expectedTurnId: textField(200),
    prompt: textField(128000), operationId: { ...textField(128), pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' },
    gitSummary: { type: 'boolean' }, autoReadOnFinish: { type: 'boolean', default: true }
  }, ['target', 'sessionId', 'expectedWorkspace', 'prompt', 'operationId'])
];

function validArguments({ properties, required }, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !required.every(k => Object.hasOwn(args, k))) return false;
  return Object.entries(args).every(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return false;
    const field = properties[key];
    if (field.enum) return field.enum.includes(value);
    if (field.type === 'integer') return Number.isSafeInteger(value) && value >= field.minimum && value <= field.maximum;
    if (field.type === 'boolean') return typeof value === 'boolean';
    return typeof value === 'string' && value.trim() && value.length <= field.maxLength
      && (!field.pattern || new RegExp(field.pattern).test(value));
  });
}

const panelTools = resourceUri => [
  {
    name: 'command_center', title: panelName, description: '仅在用户明确要求时打开 Agent 指挥中心。后台协作使用 bridge_* 工具，不操作用户面板。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } }
  },
  {
    name: 'panel_request', title: '指挥中心面板操作', description: '仅供指挥中心面板使用。',
    inputSchema: { type: 'object', properties: {
      panel: { type: 'string' }, path: { type: 'string' }, body: { type: 'object' }
    }, required: ['panel', 'path'], additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'bridge_notify_main', title: '联系主会话',
    description: '向当前执行会话绑定的主会话主动提问或报告进展。忙时排队，不派单、不自动回推。重试同一条消息时沿用 operationId。',
    inputSchema: { type: 'object', properties: {
      message: { type: 'string', minLength: 1, maxLength: 3000 },
      operationId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' }
    }, required: ['message'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false }
  },
  ...bridgeTools
];

// Keep the dashboard token in the local stdio process. Never fetch a URL supplied by the app.
export function createPanelServer({ port = 17788, request = fetch, html, target = 'win-codex' } = {}) {
  if (!['win-codex', '101-codex'].includes(target)) throw new Error('Codex 来源无效');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本机指挥中心端口无效');
  const base = 'http://127.0.0.1:' + port;
  const panels = new Map();
  const recentSends = new Map();
  const resumes = new Map();
  let lastVersion, lastCheck = 0;
  const readPanel = () => html ?? readFileSync(new URL('panel.html', import.meta.url), 'utf8');
  let token;
  async function local(path, options = {}) {
    return request(base + path, { ...options, signal: AbortSignal.timeout(45000), redirect: 'error' });
  }
  async function connect() {
    const data = await local('/api/dashboard-session?dashboard=1&desktop=1').then(r => r.json());
    if (!/^[a-f0-9]{64}$/.test(data.token)) throw new Error('指挥中心暂未就绪');
    if (data.desktopBinding !== true || target === '101-codex' && data.remoteBinding !== true) {
      throw new Error('请先更新本机指挥中心，当前版本还不支持 Codex 对话绑定');
    }
    return data.token;
  }

  async function action(args, threadId) {
    const { panel, path, body } = args;
    const owner = panels.get(panel);
    if (!owner || (threadId !== undefined && threadId !== owner.threadId)) throw new Error('对话已变化，请重新打开指挥中心');
    const route = typeof path === 'string' && path.split('?')[0];
    // Only the locally installed app bundle, never a dashboard response or a caller-supplied URL.
    if (path === '/panel/update' && body === undefined && owner.threadId && threadId === owner.threadId) {
      return { status: 200, data: { html: readPanel() } };
    }
    if (path === '/panel/resume' && owner.threadId && threadId === owner.threadId) {
      const entry = resumes.get(threadId);
      resumes.delete(threadId);
      if (body !== undefined) {
        if (!['dashboard', 'discussion'].includes(body?.page) || JSON.stringify(body).length > 256000)
          throw new Error('草稿太长，请先保存后再更新');
        if (resumes.size >= 16) resumes.delete(resumes.keys().next().value);
        const saved = { body, expires: Date.now() + 300000 };
        resumes.set(threadId, saved);
        setTimeout(() => { if (resumes.get(threadId) === saved) resumes.delete(threadId); }, 300000).unref();
        return { status: 200, data: { saved: true } };
      }
      return { status: 200, data: entry?.expires > Date.now() ? entry.body : null };
    }
    if (!(body === undefined ? readRoutes : writeRoutes).includes(route)
        || (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body)))) {
      throw new Error('无效的面板操作');
    }
    if ((!owner.threadId || !threadId) && body !== undefined) throw new Error('未取得 Codex 线程 ID，面板只读');
    if (body && ['/api/create', '/api/dispatch-queue', '/api/turn-control', '/api/notify-main'].includes(route)) {
      if (body.desktopSource && (body.desktopSource.sessionId !== owner.threadId || body.desktopSource.target !== target)) {
        throw new Error('派单来源与当前 Codex 对话不一致');
      }
      if (route === '/api/notify-main' && body.cageSessionId !== undefined) throw new Error('请使用当前 Codex 对话');
      if (route !== '/api/create' || body.prompt?.trim()) {
        body.desktopSource = { target, sessionId: owner.threadId };
      }
    }
    const response = await dashboardRequest(path, body);
    if (response.data?.versions) {
      if (Date.now() - lastCheck > 10000) {
        lastCheck = Date.now();
        try { lastVersion = readPanel().match(/const panelBuild = '([a-f0-9]{12})'/)?.[1]; }
        catch { lastVersion = undefined; }
      }
      response.data.versions.installed = lastVersion ?? null;
    }
    return response;
  }

  async function dashboardRequest(path, body) {
    const send = key => local(path, { method: body ? 'POST' : 'GET',
      headers: { 'X-Sidecar-Token': key, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }) });
    token ??= await connect();
    let response = await send(token);
    if (response.status === 401 && (await response.clone().json()).error === 'invalid_token') {
      token = await connect();
      response = await send(token);
    }
    return { status: response.status, data: await response.json() };
  }

  async function dispatch(args, threadId) {
    const { operationId, sessionId, prompt } = args;
    if (target === args.target && threadId === sessionId) {
      return { result: 'not_sent', reason: 'same_session', operationId };
    }
    // The queue owns operationId idempotency across reconnects. Also catch a
    // second call using a different ID for the same message in this thread.
    const key = createHash('sha256').update(JSON.stringify([threadId, args.target, sessionId, prompt])).digest('hex');
    for (const [id, entry] of recentSends) if (entry.until <= Date.now()) recentSends.delete(id);
    const previous = recentSends.get(key);
    if (previous && previous.operationId !== operationId) {
      return { result: 'not_sent', reason: 'duplicate_send', operationId: previous.operationId };
    }
    const current = { operationId, threadId, until: Date.now() + 60000 };
    recentSends.set(key, current);
    let receipt;
    try {
      const { status, data } = await dashboardRequest('/api/dispatch-queue', {
        ...args, desktopSource: { target, sessionId: threadId }
      });
      if (status === 200 && data?.result) receipt = { ...data, operationId };
      else if ([400, 401, 403, 404, 409].includes(status)) {
        receipt = { result: 'not_sent', reason: data?.error, message: data?.message, operationId };
      }
    } catch { /* Never infer failure or retry a write from a transport error. */ }
    if (receipt?.result === 'not_sent' && !previous) recentSends.delete(key);
    return receipt ?? { result: 'unknown', operationId, message: '未确认送达，请用 bridge_read 核对原操作编号，不要重发。' };
  }

  let initialized = false;
  return async function handle(message) {
    const { method, params, id } = message ?? {};
    const ok = result => ({ jsonrpc: '2.0', id, result });
    const error = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
    if (message?.jsonrpc !== '2.0' || typeof method !== 'string') return error(-32600, 'Invalid request');
    if (id === undefined) return;
    if (method === 'initialize') {
      initialized = true;
      return ok({ protocolVersion: ['2025-11-25', '2025-06-18', '2025-03-26'].includes(params?.protocolVersion)
        ? params.protocolVersion : '2025-11-25', capabilities: { resources: {}, tools: {} },
        serverInfo: { name, version: '0.1.0' } });
    }
    if (method === 'ping') return ok({});
    if (!initialized) return error(-32002, 'Server not initialized');
    if (method === 'tools/list' || method === 'resources/list') {
      return method === 'tools/list' ? ok({ tools: panelTools(panelResource.uri) }) : ok({ resources: [panelResource] });
    }
    if (method === 'resources/templates/list') return ok({ resourceTemplates: [] });
    if (method === 'resources/read') {
      const uri = params?.uri;
      if (typeof uri !== 'string' || !panelUri.test(uri)) return error(-32002, 'Unknown resource');
      return ok({ contents: [{ uri, mimeType: panelMime, text: readPanel(),
        _meta: { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } } }] });
    }
    if (method !== 'tools/call') return error(-32601, 'Method not found');
    const threadId = params?._meta?.threadId;
    const tool = bridgeTools.find(row => row.name === params?.name);
    if (tool) {
      const args = params.arguments ?? {};
      if (!validArguments(tool.inputSchema, args)) return error(-32602, '请按工具定义提供参数');
      const reply = (value, isError = false) => ok({ isError, content: [{ type: 'text', text: JSON.stringify(value) }] });
      if (tool.name === 'bridge_queue' || tool.name === 'bridge_cancel') {
        if (typeof threadId !== 'string' || !uuid.test(threadId)) return error(-32602, '无法核对当前 Codex 对话');
        const cancel = tool.name === 'bridge_cancel';
        try {
          const { status, data } = await dashboardRequest('/api/desktop-queue', {
            ...args, action: cancel ? 'cancel' : 'list', desktopSource: { target, sessionId: threadId }
          });
          if (status === 404) return reply({ message: '请先更新并重启指挥中心后端' }, true);
          if (cancel && status === 200 && data.result === 'cancelled') {
            for (const [key, entry] of recentSends) {
              if (entry.threadId === threadId && entry.operationId === args.operationId) recentSends.delete(key);
            }
          }
          return reply(data, status !== 200);
        } catch {
          return reply(cancel ? { result: 'unknown', operationId: args.operationId, message: '撤单结果未确认，请核对队列和目标会话，不要重发。' }
            : { message: '无法读取派单队列，请检查指挥中心连接。' }, true);
        }
      }
      if (tool.name === 'bridge_interrupt' || tool.name === 'bridge_send' && args.mode === 'steer') {
        if (typeof threadId !== 'string' || !uuid.test(threadId)) return error(-32602, '无法核对当前 Codex 对话');
        if (!args.expectedTurnId || args.gitSummary !== undefined || args.autoReadOnFinish !== undefined) {
          return error(-32602, '请使用当前 activeTurnId，本轮操作不支持派单附加设置');
        }
        const { mode, ...input } = args;
        const action = tool.name === 'bridge_interrupt' ? 'interrupt' : 'steer';
        try {
          const { status, data } = await dashboardRequest('/api/turn-control', {
            ...input, action, desktopSource: { target, sessionId: threadId }
          });
          if (status === 200 && data?.result) return reply(data);
          if ([400, 401, 403, 404, 409].includes(status)) return reply({ result: 'not_sent', reason: data?.error, operationId: args.operationId }, true);
        } catch { /* 不能据此认定未执行。 */ }
        return reply({ result: 'unknown', operationId: args.operationId, message: '请核对目标会话，不要换号重试。' }, true);
      }
      if (tool.name === 'bridge_send') {
        if (args.expectedTurnId !== undefined) return error(-32602, '仅插队发送可指定当前轮次');
        if (typeof threadId !== 'string' || !uuid.test(threadId)) return error(-32602, '无法核对当前 Codex 对话');
        return reply(await dispatch(args, threadId));
      }
      try {
        const reader = tool.name === 'bridge_read' && typeof threadId === 'string' && uuid.test(threadId)
          ? { desktopSource: { target, sessionId: threadId } } : {};
        const { status, data } = await dashboardRequest('/api/desktop-read', { name: tool.name, arguments: args, ...reader });
        if (status === 404) return reply({ message: '请先更新并重启指挥中心后端' }, true);
        return reply(data, status !== 200);
      } catch {
        return reply({ message: '无法读取指挥中心，请检查本机服务和 101 连接。' }, true);
      }
    }
    if (params?.name === 'bridge_notify_main') {
      const args = params.arguments ?? {};
      const { message, operationId = randomUUID() } = args;
      if (typeof threadId !== 'string' || !uuid.test(threadId)) return error(-32602, '无法核对当前 Codex 对话');
      if (Object.keys(args).some(k => !['message', 'operationId'].includes(k))
          || typeof message !== 'string' || !message.trim() || message.length > 3000
          || typeof operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(operationId)) {
        return error(-32602, '请提供消息和可选的操作编号');
      }
      let receipt;
      try {
        const { status, data } = await dashboardRequest('/api/notify-main', {
          desktopSource: { target, sessionId: threadId }, message, operationId
        });
        if (status === 200 && data?.result) receipt = data;
        else if (status === 404) receipt = { result: 'not_sent', message: '请先更新指挥中心', operationId };
      } catch { /* A lost HTTP response does not prove non-delivery. */ }
      receipt ??= { result: 'unknown', message: '未确认送达，重试请沿用原操作编号', operationId };
      return ok({ content: [{ type: 'text', text: JSON.stringify(receipt) }] });
    }
    if (params?.name === 'command_center') {
      if (Object.keys(params.arguments ?? {}).length) return error(-32602, 'No arguments expected');
      const panel = randomUUID();
      const owner = { target, threadId: typeof threadId === 'string' && uuid.test(threadId) ? threadId : null };
      if (panels.size >= 256) panels.delete(panels.keys().next().value);
      panels.set(panel, owner);
      return ok({ content: [{ type: 'text', text: 'Agent 指挥中心' }], _meta: { panel, ...owner } });
    }
    if (params?.name !== 'panel_request') return error(-32602, 'Unknown tool');
    try {
      return ok({ content: [], _meta: await action(params.arguments ?? {}, threadId) });
    } catch (e) {
      const text = e.name === 'TimeoutError' ? '请求超时，请先核对派单状态'
        : target === '101-codex' && e.code ? '101 与 Windows 指挥中心的连接已断开，恢复后自动重连'
        : e instanceof TypeError ? '本机指挥中心连接失败，请检查 17788' : e.message;
      return ok({ isError: true, content: [{ type: 'text', text }] });
    }
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const directory = process.env.AGENT_COMMAND_CENTER_SOCKET_DIR;
  const handle = createPanelServer(directory
    ? { target: '101-codex', request: socketRequest(directory) }
    : { port: Number(process.env.AGENT_NATIVE_BRIDGE_PORT || 17788) });
  const write = value => { if (value) process.stdout.write(JSON.stringify(value) + '\n'); };
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    handle(message).then(write, () => write({ jsonrpc: '2.0', id: message?.id ?? null,
      error: { code: -32603, message: '指挥中心插件异常' } }));
  });
}
