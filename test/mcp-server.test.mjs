import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createToolInvoker } from '../src/mcp/server.mjs';

test('bridge_create 临时任务要求首条消息，超时不走第二条创建路径', async () => {
  const calls = [];
  const invoke = createToolInvoker({ 'win-codex': { create: async () => assert.fail('重复创建') } }, {
    post: async (...args) => { calls.push(args); return false; }, autoWake: false, cageOrigin: 'proof'
  });
  const input = { target: 'win-codex', workspacePath: 'C:/demo', title: '测试', temporary: true };
  assert.equal((await invoke('bridge_create', input)).reason, 'initial_prompt_required');
  assert.equal((await invoke('bridge_create', { ...input, prompt: '试运行' })).result, 'unknown');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/temporary-create');
  assert.equal(calls[0][1].proof, 'proof');
  assert.equal(calls[0][2].json, true);
});

const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const initialize = version => request(1, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'mock', version: '1' } });
const ready = request(undefined, 'notifications/initialized');
const tool = (id, name, args) => request(id, 'tools/call', { name, arguments: args });
const session = { target: '101-codex', sessionId: 'test-session' };
const writeSession = { ...session, expectedWorkspace: '/test/fixture' };

const fixture = [
  "import { serve } from './src/mcp/server.mjs';",
  "import { BridgeError } from './src/shared/errors.mjs';",
  'const remote = {',
  "  list: async limit => [{ target: '101-codex', sessionId: 'test-session', limit }],",
  "  status: async sessionId => ({ sessionId, state: 'idle' }),",
  '  read: async (sessionId, options) => ({ sessionId, maxChars: options.maxChars }),',
  "  send: async args => { if (args.prompt === 'notification') process.stderr.write('unexpected send'); return { result: 'accepted', args }; },",
  "  interrupt: async args => ({ result: 'not_sent', reason: 'target_execution_changed', args }),",
  "  create: async args => ({ result: 'created', target: '101-codex', sessionId: 'new-session', ...args })",
  '};',
  "const windows = { list: async () => { throw new BridgeError('PIPE_UNAVAILABLE', 'fixture offline'); } };",
  "await serve({ '101-codex': remote, 'win-codex': windows }, { env: {} });"
].join('\n');

function stdio(messages, args = ['--input-type=module', '-e', fixture], env = {}) {
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ANTIGRAVITY_/i.test(key)));
  const child = spawnSync(process.execPath, args, {
    encoding: 'utf8', timeout: 10_000,
    input: messages.map(message => typeof message === 'string' ? message : JSON.stringify(message)).join('\n') + '\n',
    env: {
      ...childEnv, AGENT_BRIDGE_EXCLUDE_TARGETS: '', AGENT_NATIVE_BRIDGE_HOME: path.resolve('test', 'missing-home'),
      CODEX_HOME: path.resolve('test', 'missing-home'), ...env
    }
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  return child.stdout.trim().split('\n').map(line => JSON.parse(line));
}

test('通过 stdio 兼容三种协议版本，MCP 只公布六个工具', () => {
  const names = ['bridge_list', 'bridge_status', 'bridge_read', 'bridge_send', 'bridge_interrupt', 'bridge_create'];
  for (const version of ['2024-11-05', '2025-03-26', '2025-11-25']) {
    const replies = stdio([
      initialize(version), request(2, 'tools/list'), ready, request(3, 'tools/list'),
      tool(4, 'bridge_create', { ...session, sessionId: undefined, workspacePath: '/mock', title: 'Mock' })
    ]);
    const byId = new Map(replies.map(reply => [reply.id, reply]));
    assert.equal(byId.get(1).result.protocolVersion, version);
    assert.equal(byId.get(1).result.serverInfo.name, 'native-bridge');
    assert.equal(byId.get(2).error.code, -32002);
    const tools = byId.get(3).result.tools;
    assert.deepEqual(tools.map(tool => tool.name), names);
    assert.ok(tools.every(tool => tool.inputSchema.additionalProperties === false));
    assert.deepEqual(tools.filter(tool => tool.inputSchema.required.includes('expectedWorkspace')).map(tool => tool.name),
      ['bridge_send', 'bridge_interrupt']);
    assert.equal(JSON.parse(byId.get(4).result.content[0].text).result, 'created');
    assert.equal(Boolean(byId.get(4).result.structuredContent), version === '2025-11-25');
  }
});

test('MCP 2025-03-26 接收入站 JSON-RPC 批次且不回复通知', () => {
  const replies = stdio([
    initialize('2025-03-26'), ready, [
      request(2, 'ping'), request(undefined, 'notifications/cancelled', { requestId: 2 }), request(3, 'tools/list')
    ]
  ]);
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[1].map(reply => reply.id), [2, 3]);
  assert.deepEqual(replies[1][0].result, {});
});

test('生产 MCP 入口支持 CLI 排除和环境变量兜底，六个工具都拒绝自调', () => {
  const entry = path.resolve('src', 'mcp', 'server.mjs');
  const targets = ['win-codex', '101-codex', 'win-dsh', '101-dsh', 'win-antigravity'];
  const cage = { target: 'cage-claude', sessionId: 'local' };
  const writes = { ...cage, expectedWorkspace: '/mock' };
  const messages = [
    initialize('2025-11-25'), ready, request(2, 'tools/list'),
    tool(3, 'bridge_list', { target: cage.target }), tool(4, 'bridge_status', cage), tool(5, 'bridge_read', cage),
    tool(6, 'bridge_send', { ...writes, prompt: 'fixture' }),
    tool(7, 'bridge_interrupt', { ...writes, expectedTurnId: 'fixture' }),
    tool(8, 'bridge_create', { target: cage.target, workspacePath: '/mock', title: 'fixture' })
  ];
  for (const [flags, env] of [
    [['--exclude-targets', 'cage-claude', '--no-auto-wake'], { AGENT_BRIDGE_EXCLUDE_TARGETS: 'win-codex' }],
    [['--no-auto-wake'], { AGENT_BRIDGE_EXCLUDE_TARGETS: ' cage-claude ' }]
  ]) {
    const replies = new Map(stdio(messages, [entry, ...flags], env).map(reply => [reply.id, reply.result]));
    const tools = replies.get(2).tools;
    assert.equal(tools.length, 6);
    for (const { name, inputSchema: { properties } } of tools) {
      assert.deepEqual(properties.target.enum, name === 'bridge_list' ? ['all', ...targets] : targets);
      assert.equal(Object.hasOwn(properties, 'autoReadOnFinish'), false);
      assert.equal(Object.hasOwn(properties, 'notifyOnFinish'), false);
    }
    for (let id = 3; id <= 8; id++) {
      assert.equal(replies.get(id).isError, true);
      assert.equal(replies.get(id).structuredContent.error.code, 'TARGET_EXCLUDED');
    }
  }
});

test('排除目标不访问适配器或缓存，关闭自动唤醒后只发跟踪通知', async () => {
  const calls = [];
  const now = Date.parse('2026-12-09T00:00:00Z');
  const remote = { list: async () => [], create: async () => ({ result: 'created', sessionId: 'new' }),
    send: async () => ({ result: 'accepted' }) };
  const invoke = createToolInvoker({
    '101-codex': remote, 'win-codex': remote, 'win-dsh': remote, '101-dsh': remote,
    'cage-claude': { list: async () => { calls.push('cage'); return []; } }
  }, {
    clock: () => now,
    loadState: () => ({ sampledAt: new Date(now).toISOString(),
      targets: { 'cage-claude': { reachable: true, sessions: [{ sessionId: 'excluded' }] } } }),
    post: async (route, notice) => calls.push([route, notice]),
    launchWatcher: async () => calls.push('watcher'),
    excludedTargets: new Set(['cage-claude']), autoWake: false, env: { ANTIGRAVITY_CONVERSATION_ID: 'old_chat' }
  });
  for (const fresh of [false, true]) {
    const listing = await invoke('bridge_list', { target: 'all', fresh });
    assert.deepEqual(Object.keys(listing.targets), ['win-codex', '101-codex', 'win-dsh', '101-dsh']);
  }
  await assert.rejects(invoke('bridge_list', { target: 'cage-claude' }), { code: 'TARGET_EXCLUDED' });
  assert.equal((await invoke('bridge_create', { target: session.target, workspacePath: '/mock' })).result, 'created');
  assert.equal((await invoke('bridge_send', { ...writeSession, prompt: 'test', notifyOnFinish: true })).result, 'accepted');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/nudge');
  assert.equal(calls[0][1].trackingOnly, true);
  assert.equal(calls[0][1].action, 'send');
  assert.equal(Object.hasOwn(calls[0][1], 'conversationId'), false);
  assert.equal(Object.hasOwn(calls[0][1], 'autoReadOnFinish'), false);
});

test('MCP 工具校验、公开结果与派发参数边界', () => {
  const send = { ...writeSession, prompt: 'fixture request' };
  const messages = [
    '{bad json', initialize('2025-11-25'), ready, request(2, 'ping'),
    tool(3, 'bridge_list', {}), tool(4, 'bridge_status', session), tool(5, 'bridge_read', { ...session, maxChars: 20 }),
    tool(6, 'bridge_send', { ...send, notifyOnFinish: true, autoReadOnFinish: true }), tool(7, 'bridge_interrupt', { ...writeSession, expectedTurnId: 'old' }),
    tool(8, 'bridge_send', { ...send, model: 'x'.repeat(129) }), tool(9, 'bridge_send', { ...send, reasoningEffort: 'invalid' }),
    tool(10, 'bridge_send', { ...send, sandbox: 'invalid' }), tool(11, 'bridge_read', { ...session, limit: 21 }),
    tool(12, 'bridge_read', { ...session, maxChars: 50_001 }), tool(13, 'bridge_status', { ...session, target: 'invalid' }),
    tool(14, 'bridge_interrupt', writeSession), tool(15, 'reconcile', session),
    tool(16, 'bridge_send', { ...send, autoReadOnFinish: 'true' }),
    tool(undefined, 'bridge_send', { ...send, prompt: 'notification' })
  ];
  const replies = stdio(messages);
  assert.equal(replies.length, 17);
  const byId = new Map(replies.map(reply => [reply.id, reply]));
  assert.equal(byId.get(null).error.code, -32700);
  assert.deepEqual(byId.get(2).result, {});
  const get = id => byId.get(id).result.structuredContent;
  assert.equal(get(3).targets['101-codex'].sessions[0].limit, 30);
  assert.equal(get(3).targets['win-codex'].reachable, false);
  assert.equal(get(4).state, 'idle');
  assert.equal(get(5).maxChars, 20);
  assert.deepEqual(Object.keys(get(6).args).sort(), ['expectedWorkspace', 'mode', 'operationId', 'prompt', 'sessionId']);
  assert.equal(get(6).args.expectedWorkspace, writeSession.expectedWorkspace);
  assert.equal(get(6).args.mode, 'queue');
  assert.match(get(6).args.operationId, /^[a-f0-9-]{36}$/);
  assert.equal(get(7).reason, 'target_execution_changed');
  assert.equal(get(7).args.expectedWorkspace, writeSession.expectedWorkspace);
  for (let id = 8; id <= 14; id++) {
    assert.equal(byId.get(id).result.isError, true);
    assert.equal(get(id).error.code, 'INVALID_ARGUMENTS');
  }
  assert.equal(byId.get(15).error.code, -32602);
  assert.equal(get(16).error.code, 'INVALID_ARGUMENTS');
});

test('MCP 拒绝派发和中断缺少 expectedWorkspace', () => {
  const replies = stdio([
    initialize('2025-11-25'), ready,
    tool(2, 'bridge_send', { ...session, prompt: 'fixture request' }),
    tool(3, 'bridge_interrupt', { ...session, expectedTurnId: 'turn-id' }),
    tool(4, 'bridge_send', { ...session, expectedWorkspace: ' ', prompt: 'fixture request' }),
    tool(5, 'bridge_interrupt', { ...session, expectedWorkspace: null, expectedTurnId: 'turn-id' })
  ]);
  assert.equal(replies.length, 5);
  for (const { result } of replies.filter(reply => reply.id !== 1)) {
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENTS');
  }
});

test('MCP 新建与派发仅在显式提供时传递有效的 thinking 和 model', () => {
  const create = { target: session.target, workspacePath: '/mock', title: 'Mock' };
  const send = { ...writeSession, prompt: 'fixture' };
  const replies = stdio([
    initialize('2025-11-25'), ready, request(2, 'tools/list'),
    tool(3, 'bridge_create', { ...create, thinking: 'low', model: 'fixture-model' }),
    tool(4, 'bridge_send', { ...send, thinking: 'ultra', model: 'fixture-model' }),
    tool(5, 'bridge_create', create), tool(6, 'bridge_create', { ...create, thinking: 'automatic' }),
    tool(7, 'bridge_send', { ...send, thinking: '' }), tool(8, 'bridge_create', { ...create, sandbox: 'invalid' }),
    tool(9, 'bridge_create', { ...create, autoReadOnFinish: false }),
    tool(10, 'bridge_create', { ...create, autoReadOnFinish: 'false' })
  ]);
  const byId = new Map(replies.map(reply => [reply.id, reply.result]));
  for (const tool of byId.get(2).tools.filter(tool => ['bridge_create', 'bridge_send'].includes(tool.name))) {
    assert.deepEqual(tool.inputSchema.properties.thinking.enum, ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    assert.equal(tool.inputSchema.properties.model.maxLength, 128);
    assert.ok(['thinking', 'model'].every(key => !tool.inputSchema.required.includes(key)));
  }
  const createSchema = byId.get(2).tools.find(tool => tool.name === 'bridge_create').inputSchema;
  assert.equal(createSchema.properties.autoReadOnFinish.type, 'boolean');
  assert.equal(createSchema.properties.autoReadOnFinish.default, true);
  assert.equal(createSchema.required.includes('autoReadOnFinish'), false);
  assert.equal(byId.get(3).structuredContent.thinking, 'low');
  assert.equal(byId.get(3).structuredContent.model, 'fixture-model');
  assert.equal(byId.get(4).structuredContent.args.thinking, 'ultra');
  assert.equal(byId.get(4).structuredContent.args.model, 'fixture-model');
  assert.equal(Object.hasOwn(byId.get(5).structuredContent, 'thinking'), false);
  assert.equal(Object.hasOwn(byId.get(5).structuredContent, 'model'), false);
  assert.equal(byId.get(9).structuredContent.result, 'created');
  assert.equal(Object.hasOwn(byId.get(9).structuredContent, 'autoReadOnFinish'), false);
  for (const id of [6, 7, 8, 10]) assert.equal(byId.get(id).structuredContent.error.code, 'INVALID_ARGUMENTS');
});

test('Antigravity MCP 配置只预加载四个高频工具', () => {
  const config = JSON.parse(readFileSync(new URL('../mcp_config.json', import.meta.url), 'utf8'));
  assert.deepEqual(config.mcpServers['native-bridge'].tools, {
    bridge_list: { eager: true }, bridge_status: { eager: true },
    bridge_read: { eager: true }, bridge_send: { eager: true }
  });
});

test('生产 stdio 入口在隔离配置目录中拒绝调用未配置的 DSH 目标', () => {
  const replies = stdio([
    initialize('2025-11-25'), ready,
    tool(2, 'bridge_list', { target: 'win-dsh' }),
    tool(3, 'bridge_status', { target: 'win-dsh', sessionId: 'mock' }),
    tool(4, 'bridge_create', { target: 'win-dsh', workspacePath: 'C:\\Mock', title: 'Test' })
  ], [path.resolve('src', 'mcp', 'server.mjs')]);
  const byId = new Map(replies.map(reply => [reply.id, reply.result]));
  assert.equal(byId.get(2).structuredContent.targets['win-dsh'].error.code, 'DSH_NOT_CONFIGURED');
  for (const id of [3, 4]) {
    assert.equal(byId.get(id).structuredContent.error.code, 'DSH_NOT_CONFIGURED');
  }
});
