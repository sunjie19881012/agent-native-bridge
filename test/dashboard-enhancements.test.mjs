import assert from 'node:assert/strict';
import test from 'node:test';
import { AntigravityAcp } from '../src/adapters/antigravity-acp.mjs';
import { sessionView } from '../src/shared/state.mjs';
import { antigravityQuota, readAntigravityQuota } from '../src/sidecar/antigravity-quota.mjs';
import { gitDispatchSummary } from '../src/sidecar/git-summary.mjs';
import { reviewDispatch } from '../src/sidecar/review-dispatch.mjs';
import { quotaReport } from '../src/sidecar/quota-report.mjs';

test('按窗口标记实际缓存时间，重置后忽略旧额度，单独返回指挥中心实时派单计数', async () => {
  const now = Date.parse('2026-12-24T13:00:00Z');
  const observedAt = new Date(now - 60000).toISOString();
  const snapshot = { targets: {
    'win-codex': { sessions: [{ title: '不应返回' }], rateLimits: { sampledAt: new Date(now - 1000).toISOString(), windows: {
      '5h': { remainingPercent: 99, resetsAt: now / 1000 },
      '7d': { remainingPercent: 42, observedAt, resetsAt: now + 600000 }
    } } },
    'cage-claude': { rateLimits: null }
  } };
  const cage = { dispatchUsage: async () => ({ remaining: 49, cached: false }) };
  const report = await quotaReport(snapshot, 'all', now, cage);
  assert.deepEqual(report.targets['win-codex'], { windows: { '7d': {
    remainingPercent: 42, cached: true, cachedAt: observedAt, ageSeconds: 60, stale: false,
    resetsAt: new Date(now + 600000).toISOString()
  } } });
  assert.deepEqual(report.cageDispatch, { remaining: 49, cached: false });
  const single = await quotaReport(snapshot, 'win-codex', now, cage);
  assert.deepEqual(Object.keys(single.targets), ['win-codex']);
  assert.equal(single.cageDispatch, undefined);
});

test('ACP loads desktop session, keeps approval bound to it and exposes completed reply', async () => {
  const requests = [];
  const responses = [];
  let events;
  let finish;
  const cwd = 'E:\\Projects\\fixture';
  const catalog = () => ({ catalog: { sessions: [{ target: 'win-antigravity', sessionId: 'desktop', workspacePath: cwd, state: 'idle' }] } });
  const adapter = new AntigravityAcp({ program: 'fixture', catalog, open: async (_, callback) => {
    events = callback;
    return { load: true, respond: (...args) => responses.push(args), request(method, args) {
      requests.push([method, args]);
      if (method === 'session/prompt') return new Promise(resolve => { finish = resolve; });
      return Promise.resolve(method === 'session/new' ? { sessionId: 'new-acp' } : {});
    } };
  } });
  assert.equal((await adapter.interrupt({ sessionId: 'desktop', expectedWorkspace: cwd,
    expectedTurnId: 'old-turn' })).reason, 'target_execution_changed');
  const output = await adapter.send({ sessionId: 'desktop', expectedWorkspace: cwd, operationId: 'one', prompt: 'hello' });
  assert.equal(output.result, 'accepted');
  assert.equal(output.receipt, 'pending_start');
  assert.equal((await adapter.status('desktop')).state, 'pending_start');
  assert.deepEqual(requests.map(([method]) => method), ['session/load', 'session/prompt']);
  events({ id: 9, method: 'session/request_permission', params: { sessionId: 'desktop', toolCall: { title: 'Read' },
    options: [{ optionId: 'deny', name: '拒绝' }] } });
  assert.equal((await adapter.status('desktop')).state, 'waiting_approval');
  assert.equal(await adapter.answerQuestion('desktop', '9', 'unoffered'), false);
  assert.equal(await adapter.answerQuestion('desktop', '9', 'deny'), true);
  assert.deepEqual(responses, [[9, { outcome: { outcome: 'selected', optionId: 'deny' } }]]);
  events({ method: 'session/update', params: { sessionId: 'desktop', update: { sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'answer' } } } });
  finish({ stopReason: 'end_turn' });
  await Promise.resolve();
  assert.equal((await adapter.status('desktop')).latestTurn.status, 'completed');
  assert.deepEqual((await adapter.read('desktop')).messages.map(row => row.role), ['user', 'assistant']);
  assert.equal((await adapter.create({ workspacePath: cwd, title: 'new' })).sessionId, 'new-acp');
});

test('ACP 只读查询已有会话并合并并发请求，不把当前模型的强度分配给其他模型', async () => {
  const record = { state: 'idle', sessionId: 'fixture', workspacePath: 'E:\\test', cli: { stepCount: 0 } };
  const requests = [];
  const cli = { list: () => [record], summary: id => id === 'fixture' ? record : undefined };
  const adapter = new AntigravityAcp({ cli, open: async () => ({
    load: true, close() {}, async request(method, params, options) {
      requests.push(method);
      assert.equal(params.sessionId, 'fixture');
      assert.ok(options.timeoutMs > 14000);
      return { configOptions: [
        { id: 'model', type: 'select', currentValue: 'neon', options: [{ options: [
          { value: 'neon', name: 'Neon' }, { value: 'other', name: 'Other' }
        ] }] },
        { id: 'thought_level', type: 'select', currentValue: 'high', options: [
          { value: 'low' }, { value: 'high' }
        ] },
        { id: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }] }
      ] };
    }
  }) });
  const [catalog, direct] = await Promise.all([adapter.models(), adapter.models('fixture')]);
  assert.deepEqual(catalog, { approvalModes: ['default', 'auto'], defaultApprovalMode: 'auto', defaultModel: 'neon', defaultThinking: 'high', models: [
    { id: 'neon', label: 'Neon', efforts: ['low', 'high'] }, { id: 'other', label: 'Other', efforts: [] }
  ] });
  assert.deepEqual(direct, { ...catalog, defaultApprovalMode: 'default' });
  assert.deepEqual(await adapter.models(), catalog);
  assert.equal((await adapter.models('unknown')).models.length, 0);
  assert.deepEqual(requests, ['session/load']);
  record.updatedAt = 10;
  await adapter.models('fixture');
  assert.deepEqual(requests, ['session/load', 'session/load']);
});

test('ACP 切模型后使用新回报的强度，拒绝旧档位，保留原模型的选项', async () => {
  const config = (model, level) => [
    { type: 'select', id: 'model', currentValue: model, options: [{ value: 'first' }, { value: 'second' }] },
    { type: 'select', id: 'thought_level', currentValue: level,
      options: model === 'first' ? [{ value: 'high' }] : [{ value: 'low' }, { value: 'medium' }] }
  ];
  const calls = [];
  const adapter = new AntigravityAcp({ catalog: () => null, open: async () => ({
    async request(method, args, options) {
      if (method === 'session/new') {
        assert.ok(options.timeoutMs > 14_000);
        return { sessionId: 'switch', configOptions: config('first', 'high') };
      }
      assert.equal(method, 'session/set_config_option');
      calls.push(args.value);
      return { configOptions: config('second', args.configId === 'model' ? 'low' : args.value) };
    }
  }) });
  await adapter.create({ workspacePath: 'E:\\fixture', title: '选项', model: 'second' });
  const changed = await adapter.models('switch');
  assert.equal(changed.defaultModel, 'second');
  assert.equal(changed.defaultThinking, 'low');
  assert.deepEqual(changed.models.map(row => row.efforts), [['high'], ['low', 'medium']]);
  assert.equal((await adapter.models()).defaultModel, 'first');
  const delivery = await adapter.send({ sessionId: 'switch', expectedWorkspace: 'E:\\fixture', mode: 'queue',
    model: 'second', thinking: 'high', prompt: '不能发送', operationId: 'bad-level' });
  assert.equal(delivery.reason, 'model_unsupported');
  assert.deepEqual(calls, ['second']);
});

test('AGY 断网只返回审批模式时不降级，恢复后重新加载原会话并只投一次', async () => {
  const workspacePath = 'E:\\fixture', sessionId = 'after-outage';
  let loads = 0, sends = 0;
  const approval = { type: 'select', id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] };
  const model = { type: 'select', id: 'model', currentValue: 'fixture-high', options: [{ value: 'fixture-high' }] };
  const adapter = new AntigravityAcp({ catalog: () => ({ catalog: { sessions: [{ sessionId, workspacePath, state: 'idle' }] } }),
    open: async () => ({ load: true, async request(method, args) {
      assert.equal(args.sessionId, sessionId);
      if (method === 'session/load') return { configOptions: ++loads === 1 ? [approval] : [approval, model] };
      assert.equal(method, 'session/prompt');
      sends++;
      return new Promise(() => {});
    } }) });
  const task = { sessionId, expectedWorkspace: workspacePath, prompt: 'test', model: 'fixture', thinking: 'high',
    approvalMode: 'auto', operationId: 'test-outage' };
  assert.equal((await adapter.send(task)).reason, 'antigravity_models_unavailable');
  assert.equal(sends, 0);
  assert.equal((await adapter.send(task)).result, 'accepted');
  assert.deepEqual([loads, sends], [2, 1]);
});

test('ACP 新会话先核对 Auto，已有会话仅按明确选择调整，未确认时不投递', async () => {
  const workspacePath = 'E:\\fixture';
  const calls = [];
  let id = 0;
  const option = currentValue => ({ id: 'mode', type: 'select', currentValue,
    options: ['default', 'auto', 'plan', 'accept-edits'].map(value => ({ value })) });
  const adapter = new AntigravityAcp({ catalog: () => null, open: async () => ({
    async request(method, args) {
      if (method === 'session/new') return { sessionId: 's' + ++id, configOptions: [option('default')] };
      if (method === 'session/set_config_option') {
        assert.equal(args.configId, 'mode');
        calls.push([args.sessionId, args.value]);
        return { configOptions: [option(args.sessionId === 's3' ? 'default' : args.value)] };
      }
      if (method === 'session/prompt') {
        calls.push([args.sessionId, 'prompt']);
        return new Promise(() => {});
      }
      assert.fail(method);
    }
  }) });
  const newSession = { title: '设置', workspacePath };
  await adapter.create({ ...newSession, prompt: 'test' });
  assert.equal((await adapter.status('s1')).runtime.approvalMode, 'auto');
  await adapter.create({ ...newSession, approvalMode: 'plan' });
  await adapter.send({ sessionId: 's2', expectedWorkspace: workspacePath, prompt: 'test', operationId: 'keep' });
  assert.equal((await adapter.status('s2')).runtime.approvalMode, 'plan');
  const rejected = await adapter.create({ ...newSession, prompt: 'test' });
  assert.equal(rejected.promptDelivery.reason, 'approval_mode_unsupported');
  await adapter.create({ ...newSession, approvalMode: 'default' });
  await adapter.send({ sessionId: 's4', expectedWorkspace: workspacePath, prompt: 'test', operationId: 'change', approvalMode: 'auto' });
  assert.deepEqual(calls, [['s1','auto'], ['s1','prompt'], ['s2','plan'], ['s2','prompt'], ['s3','auto'], ['s4','auto'], ['s4','prompt']]);
});

test('ACP uses advertised model and reasoning options and confirms the resulting values', async () => {
  const requests = [];
  const cwd = 'E:\\Projects\\fixture';
  const make = (id, category, currentValue, values) => ({ id, category, type: 'select', currentValue,
    options: values.map(value => ({ value, name: value })) });
  const options = [make('model-id', 'model', 'fixture-low', ['fixture-low', 'fixture-high'])];
  const adapter = new AntigravityAcp({ program: 'fixture', catalog: () => null, open: async () => ({
    async request(method, args) {
      requests.push([method, args]);
      if (method === 'session/new') return { sessionId: 'options-session', configOptions: options };
      if (method === 'session/set_config_option') {
        options[0].currentValue = args.value;
        return { configOptions: options };
      }
      if (method === 'session/prompt') return new Promise(() => {});
    }
  }) });
  const result = await adapter.create({ title: '配置', workspacePath: cwd, model: 'fixture-low', thinking: 'high', prompt: '确认' });
  assert.equal(result.promptDelivery.result, 'accepted');
  assert.deepEqual(requests[1], ['session/set_config_option', { sessionId: 'options-session', configId: 'model-id', value: 'fixture-high' }]);
  assert.equal((await adapter.status('options-session')).runtime.thinking, 'high');
  const rejected = await adapter.create({ title: '不可选', workspacePath: cwd, model: 'missing', prompt: '确认' });
  assert.equal(rejected.promptDelivery.reason, 'model_unsupported');
  const empty = await adapter.create({ title: '无首条消息', workspacePath: cwd, model: 'missing' });
  assert.equal(empty.promptDelivery.reason, 'model_unsupported');
});

test('ACP 只按执行事件开始，超时和中断都清掉等待状态，迟到消息不会改写结果', async () => {
  let events, finish, timeout;
  const cancel = [];
  let number = 0;
  const cwd = 'E:\\Projects\\fixture';
  const adapter = new AntigravityAcp({ program: 'fixture', catalog: () => null,
    timers: { setTimeout(callback, ms) { assert.equal(ms, 60_000); timeout = callback; }, clearTimeout() {} },
    open: async (_, callback) => {
      events = callback;
      return { notify: (...args) => cancel.push(args), request(method) {
        return method === 'session/new' ? Promise.resolve({ sessionId: 'fixture-' + ++number })
          : new Promise(resolve => { finish = resolve; });
      } };
    } });
  const args = { workspacePath: cwd, title: 'fixture', prompt: 'test' };
  const { sessionId, promptDelivery } = await adapter.create(args);
  const turnId = promptDelivery.turnId;
  events({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', usage: { totalTokens: 1 } } } });
  assert.equal((await adapter.status(sessionId)).state, 'pending_start');
  timeout();
  assert.deepEqual((await adapter.status(sessionId)).latestTurn, { id: turnId, status: 'failed', reason: 'antigravity_start_unconfirmed' });
  assert.equal((await adapter.status(sessionId)).activeTurnId, undefined);
  assert.deepEqual(cancel, [['session/cancel', { sessionId }]]);
  events({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } } } });
  finish({ stopReason: 'end_turn' });
  assert.deepEqual((await adapter.read(sessionId)).messages.map(row => row.role), ['user']);
  assert.equal((await adapter.status(sessionId)).latestTurn.status, 'failed');

  const second = await adapter.create(args);
  const interrupted = await adapter.interrupt({ sessionId: second.sessionId, expectedWorkspace: cwd,
    expectedTurnId: second.promptDelivery.turnId });
  assert.equal(interrupted.nativeCancellation, 'requested');
  assert.equal((await adapter.status(second.sessionId)).latestTurn.status, 'queued');
  assert.equal((await adapter.status(second.sessionId)).cli.stopping, true);
  finish({ stopReason: 'cancelled' });
  await Promise.resolve();
  assert.equal((await adapter.status(second.sessionId)).latestTurn.status, 'interrupted');
});

test('quota values and runtime counters preserve their native meanings', () => {
  const quota = antigravityQuota({ buckets: [{ group: 'gemini', window: '5h', usedPercent: 93 },
    { group: 'claude-gpt', window: '7d', remainingPercent: 45, resetsAt: 1900000000 }] }, 1000);
  assert.deepEqual(quota.windows, { 'gemini 5h': { remainingPercent: 7, resetsAt: null },
    'claude-gpt 7d': { remainingPercent: 45, resetsAt: 1900000000 } });
  assert.equal(antigravityQuota({ buckets: [{ group: 'gemini', window: '5h', remainingPercent: -2 }] }, 1000), null);
  const row = sessionView('win-codex', { id: 'fixture', model: 'gpt', status: 'waiting_approval' },
    { startedAt: 1, usage: { totalTokens: 42 }, reasoningEffort: 'high' });
  assert.deepEqual(row.runtime, { model: 'gpt', thinking: 'high', tokens: 42, stage: '等确认', startedAt: 1000 });
});

test('Windows 看板只读取 agy-capsule 导出，按快照时间显示剩余比例和重置时间', async () => {
  const now = 1_800_000_000_000;
  const updated_at = now / 1000 - 45;
  let launches = 0;
  const result = await readAntigravityQuota({ env: { USERPROFILE: 'fixture' }, platform: 'win32', now,
    exec: async () => { launches++; },
    read: async file => {
      assert.equal(file.replaceAll('\\', '/'), 'fixture/.gemini/config/agy-capsule/quota-export.json');
      return JSON.stringify({ providers: [
        { name: 'Antigravity (Gemini)', updated_at, windows: [
          { label: 'Week', used_percentage: 100, resets_at: updated_at + 300 },
          { label: '5h', used_percentage: 80, resets_at: updated_at + 5 }] },
        { name: 'Antigravity (Claude & GPT)', updated_at: updated_at + 10, windows: [
          { label: '5h', used_percentage: 0 }, { label: 'Week', used_percentage: 12.5 }] }
      ] });
    } });
  assert.equal(launches, 0);
  assert.equal(result.sampledAt, new Date(updated_at * 1000).toISOString());
  assert.deepEqual(result.windows, {
    'gemini 7d': { remainingPercent: 0, resetsAt: (updated_at + 300) * 1000, observedAt: result.sampledAt },
    'claude-gpt 5h': { remainingPercent: 100, resetsAt: null, observedAt: new Date((updated_at + 10) * 1000).toISOString() },
    'claude-gpt 7d': { remainingPercent: 87.5, resetsAt: null, observedAt: new Date((updated_at + 10) * 1000).toISOString() }
  });
});

test('Windows 额度文件缺失、损坏、过期或无数据时说明原因，绝不回退启动 CLI', async () => {
  let launches = 0;
  const now = 1_800_000_000_000;
  for (const [read, reason] of [
    [async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }, /开启.*导出配额/],
    [async () => '{', /无法读取/],
    [async () => '{}', /格式异常/],
    [async () => '{"providers":[]}', /未提供/],
    [async () => JSON.stringify({ providers: [{ name: 'Gemini', updated_at: now / 1000 - 600,
      windows: [{ label: 'Week', used_percentage: 12 }] }] }), /过期/]
  ]) {
    const result = await readAntigravityQuota({ platform: 'win32', now, read, exec: async () => { launches++; } });
    assert.match(result.error, reason);
    assert.equal(result.windows, undefined);
  }
  assert.equal(launches, 0);
});

test('非 Windows 的 AGY 旧版额度走原生内置命令，识别停用窗口和真实零余额', async () => {
  const calls = [];
  const result = await readAntigravityQuota({ platform: 'linux', env: {}, now: 1000, async exec(_, args, options) {
    calls.push(args);
    assert.ok(options.timeout > 20_000);
    if (args[0] === 'usage') throw Object.assign(new Error('unsupported'), { stderr: 'Error: unexpected argument "usage".' });
    return { stdout: JSON.stringify({ command: { name: 'usage', data: { groups: [{ buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-13T02:47:27Z' },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.84, disabled: true },
      { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }
    ] }] } } }) };
  } });
  assert.deepEqual(calls, [['usage', '--json'], ['-p', '/usage', '--output-format', 'json']]);
  assert.deepEqual(result.windows, { 'gemini 7d': { remainingPercent: 0, resetsAt: Date.parse('2026-12-13T02:47:27Z') },
    'claude-gpt 5h': { remainingPercent: 100, resetsAt: null } });
  assert.deepEqual(await readAntigravityQuota({ platform: 'linux', env: {}, now: 1000, async exec() { throw Object.assign(new Error('timeout'), { killed: true }); } }),
    { error: 'agy 读取超时' });
});

test('Git context is relative to last dispatch, read only and bounded', async () => {
  const commands = [];
  const base = 'b'.repeat(40);
  const head = 'a'.repeat(40);
  const exec = async (_, args) => {
    commands.push(args);
    const method = args[3];
    return { stdout: method === 'rev-parse' ? (args.at(-1) === 'HEAD' ? head : base) : 'fixture' };
  };
  const result = await gitDispatchSummary('repo', base, exec);
  assert.equal(result.head, head);
  assert.match(result.summary, /提交\nfixture/);
  assert.ok(commands.some(args => args.includes(base + '..HEAD')));
  assert.ok(commands.some(args => args.includes('--no-ext-diff')));
});

test('cross-review is opt-in, stable per operation and never exceeds two rounds', () => {
  const opts = { operationId: 'one', reviewedWorkspace: 'E:\\repo', parent: { target: 'cage-claude', sessionId: 'origin' },
    reviewers: { target: 'win-codex', sessionId: 'reviewer', workspacePath: 'E:\\repo' } };
  const first = reviewDispatch(opts);
  assert.deepEqual(first, reviewDispatch(opts));
  assert.notEqual(first.input.operationId, reviewDispatch({ ...opts, stage: 2 }).input.operationId);
  assert.equal(reviewDispatch({ ...opts, stage: 3 }), null);
  assert.equal(reviewDispatch({ ...opts, reviewers: null }), null);
  assert.equal(first.source.sessionId, 'origin');
  assert.match(first.input.prompt, /只读交叉审查/);
});
