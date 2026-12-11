import assert from 'node:assert/strict';
import test from 'node:test';
import { AntigravityAcp } from '../src/adapters/antigravity-acp.mjs';
import { sessionView } from '../src/shared/state.mjs';
import { antigravityQuota } from '../src/sidecar/antigravity-quota.mjs';
import { gitDispatchSummary } from '../src/sidecar/git-summary.mjs';
import { reviewDispatch } from '../src/sidecar/review-dispatch.mjs';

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
  const output = await adapter.send({ sessionId: 'desktop', expectedWorkspace: cwd, operationId: 'one', prompt: 'hello' });
  assert.equal(output.result, 'accepted');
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
