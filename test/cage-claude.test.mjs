import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { CageClaude } from '../src/adapters/cage-claude.mjs';
import { cageDispatchLedger } from '../src/adapters/cage-dispatch.mjs';
import { createAdapters } from '../src/adapters/targets.mjs';
import { createToolInvoker } from '../src/mcp/server.mjs';
import { stateDirectory, validateConfig } from '../src/shared/config.mjs';
import { windowsTarget } from '../src/shared/targets.mjs';
import { createAutoRead } from '../src/sidecar/auto-read.mjs';
import { checkMainNotification, deliverMainNotification, mainNotificationJob } from '../src/sidecar/main-notification.mjs';
import { createDispatchQueue } from '../src/sidecar/dispatch-queue.mjs';
import { createDiscussions } from '../src/sidecar/discussions.mjs';
import { heartbeatMs } from '../src/sidecar/heartbeat.mjs';
import { applySamples, initialSnapshot, recordDispatch, watchIds } from '../src/sidecar/snapshot.mjs';

const target = 'cage-claude';
const workspace = '/home/jay/cage/projects/myWork';
const credentialPath = '/home/jay/private/bridge credential.json';
const session = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const turn = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const api = '/api/mobile/cli/sessions';
const now = Date.parse('2026-12-09T01:00:00Z');
const row = (id = session, fields = {}) => ({
  id, workspace, provider: 'claude', title: 'Cage 会话', active: false, running: false, updated_at: new Date(now).toISOString(), ...fields
});
const detail = (id = session, fields = {}) => row(id, { turns: [], bridge_ready: true, can_send: true, terminal_available: true, ...fields });
const envelope = body => ({ protocol: 1, version: '0.1.35', status: 'completed', data: { http_status: 200, body } });
const refusal = (code, http_status, message = 'token: hidden-secret') => ({ packet: { protocol: 1, status: 'error', error: { code, http_status, message } },
  error: { code: 1 } });

async function fixture(t, reply, settings = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'cage-claude-test-'));
  const config = validateConfig({ cage: { [target]: { credentialPath, workspacePath: workspace, ...settings } } }).cage[target];
  const calls = [];
  const warnings = [];
  const ledgers = [];
  let clock = now;
  function exec(file, args, options, callback) {
    const chunks = [];
    return { stdin: new Writable({
      write(chunk, _encoding, done) { chunks.push(chunk); done(); },
      final(done) {
        const index = args.indexOf('agent');
        const [method, route] = index >= 0 ? args.slice(index + 2, index + 4) : [];
        const call = { file, args, options, method, route,
          ...(chunks.length && { body: JSON.parse(Buffer.concat(chunks).toString()) }) };
        calls.push(call);
        Promise.resolve().then(() => reply(call)).then(result => {
          callback(result?.error ?? null, result?.packet ? JSON.stringify(result.packet)
            : result?.error ? '' : JSON.stringify(envelope(result)));
        }, error => callback(error, '')).finally(done);
      }
    }) };
  }
  function make(overrides = {}) {
    const ledger = cageDispatchLedger(directory);
    ledgers.push(ledger);
    return new CageClaude({ ...config, ...overrides }, { directory, exec, sleep: async () => {}, clock: () => clock, ledger,
      log: (...args) => warnings.push(args) });
  }
  t.after(async () => {
    await Promise.all(ledgers.map(ledger => ledger.close()));
    await rm(directory, { recursive: true, force: true });
  });
  return { make, calls, warnings, directory, clock: value => { clock = value; } };
}

const returnArgs = (operationId, sessionId = session) => ({ sessionId, expectedWorkspace: workspace, operationId, prompt: '回执' });

test('Cage 按就绪轮次读取实际强度，跳过其他轮次和非法值，普通读取不带运行数据', async t => {
  const ready = { id: turn, text: 'READY {"thinking":"未报告"}', status: 'completed', effort: 'xhigh' };
  const f = await fixture(t, () => detail(session, { turns: [ready, { ...ready, id: other, effort: 'low' }] }));
  const cage = f.make();
  const read = async includeTurnRuntime => (await cage.read(session, { turnId: turn, includeTurnRuntime })).messages[0];
  assert.equal((await read(false)).runtime, undefined);
  assert.deepEqual((await read(true)).runtime, { thinking: 'xhigh' });
  ready.model = 'claude-sonnet-5-6';
  assert.deepEqual((await read(true)).runtime, { model: ready.model, thinking: 'xhigh' });
  assert.deepEqual((await cage.status(session)).runtime, { model: ready.model, thinking: 'low' });
  ready.model = '<synthetic>';
  ready.effort = 'unknown';
  assert.equal((await read(true)).runtime, undefined);
});

async function cageRecallFixture(t) {
  const turns = [];
  const { make, directory } = await fixture(t, ({ method, body }) => {
    if (method === 'POST') turns.push({ id: body.request_id, prompt: body.text, status: 'running' });
    return detail(session, { turns, active: turns.at(-1)?.status === 'running' });
  });
  const adapter = make();
  const prompt = '回应 #18，评审新版';
  const original = { operationId: 'e8-original', prompt, sessionId: session, expectedWorkspace: workspace };
  const queue = createDispatchQueue({ save: async () => {}, accepted: async () => {},
    deliver: job => adapter.sendDiscussion({ ...job.input, resumeAfter: job.notice.resumeAfter }) });
  const roomId = 'cage-recall';
  const first = await queue.enqueue({ target, input: original, notice: { roomId } });
  const fail = () => Object.assign(turns.at(-1), { status: 'failed', text: 'API Error: DNS (EAI_AGAIN)' });
  fail();
  const participant = { id: 'part', role: 'participant', name: '克小姐', target, sessionId: session, workspacePath: workspace, status: 'thinking',
    job: { kind: 'followup', role: 'participant', stage: 'observe', round: 6, through: 18, mentions: [18],
      operationId: original.operationId, opMarker: original.operationId, turnId: first.turnId, prompt } };
  let saved = { rooms: [{ id: roomId, title: '评审', state: 'running', phase: 'discussion', round: 6, maxRounds: 10,
    sequence: 18, eventSequence: 18, messages: [], maxMessages: 100, members: [
      { id: 'host', role: 'host', name: '约翰', target: 'win-codex', sessionId: 'host-session' }, participant
    ] }] };
  const start = () => createDiscussions({ directory, adapters: { [target]: adapter }, previous: structuredClone(saved),
    save: async data => { saved = data; },
    dispatch: (member, job) => queue.enqueue({ target, input: { ...original, operationId: job.operationId,
      prompt: job.prompt, sessionId: member.sessionId }, notice: { roomId, resumeAfter: job.resumeAfter }, recallAttempt: job.recallAttempt }) });
  return { start, turns, first, original, roomId, fail, member: () => saved.rooms[0].members[1],
    answers: () => saved.rooms[0].messages.filter(row => row.author === 'part').map(row => [row.round, row.content]) };
}

test('Cage 只展示当前派单上报的用量和工具数量，审批、完成时停止展示', async t => {
  const { start, turns, roomId } = await cageRecallFixture(t);
  const engine = start();
  const read = async () => (await engine.action({ action: 'read', roomId })).room.members[1];
  Object.assign(turns[0], { status: 'running', text: '', tokens: 378, tools: [{ status: 'called', detail: 'private' }] });
  await engine.tick();
  const first = await read();
  assert.equal(first.progress.tokens, 378);
  assert.equal(first.progress.tools, 1);
  assert.ok(!JSON.stringify(first).includes('private'));
  turns[0].pending_request = 2;
  await engine.tick();
  assert.equal((await read()).progress.pendingRequest, 2);
  delete turns[0].pending_request;
  turns[0].tools[0].status = 'completed';
  turns[0].text = '仅统计长度';
  await engine.tick();
  const progress = (await read()).progress;
  assert.equal(progress.tokens, 378);
  assert.equal(progress.finishedTools, 1);
  assert.equal(progress.pendingRequest, undefined);
  assert.equal(progress.replyLength, 5);
  assert.ok(!JSON.stringify(progress).includes(turns[0].text));
  turns[0].approval = { tool: 'Shell' };
  await engine.tick();
  assert.equal((await read()).progress, undefined);
  delete turns[0].approval;
  turns[0].tokens = 1987;
  await engine.tick();
  assert.equal((await read()).progress.tokens, 1987);
  Object.assign(turns[0], { status: 'completed', text: '完成' });
  await engine.tick();
  assert.equal((await read()).progress, undefined);
  await engine.close();
});

test('Cage 讨论召回已失败的派发，用新编号发送原问题，重启和重复点击不重复投递', async t => {
  const { start, turns, first, original, roomId, fail, member, answers } = await cageRecallFixture(t);
  let engine = start();
  await engine.tick();
  await engine.tick(); // 自动召回先核对旧轮次
  const retry = member().job.operationId;
  assert.notEqual(retry, original.operationId);
  assert.equal(member().job.resumeAfter, first.turnId);
  assert.equal(member().job.turnId, undefined);
  assert.equal(member().error, null);
  await engine.close();
  engine = start();
  await engine.tick();
  assert.equal(turns.length, 2);
  assert.notEqual(turns[1].id, first.turnId);
  assert.equal(turns[1].prompt, turns[0].prompt);
  fail();
  await engine.tick();
  await engine.tick();
  assert.equal(member().status, 'unanswered');
  assert.match(member().error, /DNS/);
  assert.equal((await engine.action({ action: 'read', roomId })).room.members[1].progress, undefined);
  assert.equal(turns.length, 2);
  const manual = { action: 'recall', roomId, memberId: 'part' };
  await engine.action(manual);
  await assert.rejects(engine.action(manual), /没有可召回/);
  await engine.tick();
  await engine.tick();
  assert.equal(new Set(turns.map(row => row.id)).size, 3);
  assert.equal(turns[2].prompt, turns[0].prompt);
  Object.assign(turns[2], { status: 'completed', text: '新版意见' });
  await engine.tick();
  await engine.tick();
  assert.equal(turns.length, 3);
  assert.equal(member().lostJob, null);
  assert.deepEqual(answers(), [[6, '新版意见']]);
  await engine.close();
});

test('Cage 召回投递前原任务已完成，只收录迟到回复', async t => {
  const { start, turns, member, answers } = await cageRecallFixture(t);
  const engine = start();
  await engine.tick();
  await engine.tick();
  assert.equal(member().job.stage, 'ready');
  Object.assign(turns[0], { status: 'completed', text: '原任务的迟到回复' });
  await engine.tick();
  await engine.tick();
  assert.equal(turns.length, 1);
  assert.equal(member().lostJob, null);
  assert.deepEqual(answers(), [[6, '原任务的迟到回复']]);
  await engine.close();
});

test('Cage 召回遇到其他任务，不重发，不把旧 API 错误当作回复', async t => {
  const { start, turns, member, answers } = await cageRecallFixture(t);
  const engine = start();
  await engine.tick();
  turns.push({ id: turn, prompt: '另一条提问', status: 'completed', text: '其他答复' });
  await engine.tick();
  await engine.tick();
  assert.equal(turns.length, 2);
  assert.match(member().error, /未重发/);
  assert.deepEqual(answers(), []);
  await engine.close();
});

test('Cage 只在新建时查询模型，同一批请求复用只读结果', async t => {
  const catalog = { models: [{ id: 'opus', label: 'Opus', efforts: ['high', 'xhigh'] }] };
  const f = await fixture(t, ({ route, method }) => {
    assert.equal(route, '/api/bridge/models');
    assert.equal(method, 'GET');
    return catalog;
  });
  const adapter = f.make();
  assert.deepEqual(await adapter.models(session), { models: [] });
  assert.deepEqual(await Promise.all([adapter.models(), adapter.models()]), [catalog, catalog]);
  assert.equal((await adapter.send({ ...returnArgs('no-change'), model: 'opus' })).reason, 'model_unsupported');
  assert.equal(f.calls.length, 1);
});

test('Cage 长讨论只投递一条消息，按 UTF-8 和客机 JSON 双重计量并保存完整原文', async t => {
  const sent = [];
  const f = await fixture(t, ({ method, body }) => {
    if (method === 'GET') return detail();
    sent.push(body);
    return detail(session, { acknowledged_request_id: body.request_id });
  });
  const cage = f.make();
  const prompt = '原始议题\n' + '讨论📒'.repeat(14000) + '\n## 已确认任务\n不要自行派单。';
  const args = { ...returnArgs('e8-summary'), prompt };
  assert.equal((await cage.send(args)).reason, 'prompt_too_large');
  assert.equal((await cage.sendDiscussion(args)).result, 'accepted');
  // Without an acknowledgement in the next detail snapshot, never post twice.
  assert.equal((await cage.sendDiscussion(args)).result, 'unknown');
  assert.equal(sent.length, 1);
  const folder = path.join(f.directory, 'discussion-context');
  const files = await readdir(folder);
  assert.equal(files.length, 1);
  assert.equal(await readFile(path.join(folder, files[0]), 'utf8'), '[来自 Agent指挥中心]\n' + prompt);
  assert.ok(sent[0].text.includes(files[0]));
  assert.match(sent[0].text, /原始议题[\s\S]*ssh wsl[\s\S]*不要自行派单。$/);
  assert.equal((await cage.sendDiscussion({ ...returnArgs('e8-emoji'), prompt: '📒'.repeat(8000) })).result, 'accepted');
  assert.equal((await cage.sendDiscussion({ ...returnArgs('e8-short'), prompt: '原样保留' })).result, 'accepted');
  assert.equal(sent[2].text, '[来自 Agent指挥中心]\n原样保留');
  for (const { text } of sent) {
    assert.ok(Buffer.byteLength(text) <= 32768);
    assert.ok(JSON.stringify(text).replace(/[^\x20-\x7e]/g, 'xxxxxx').length < 72 * 1024);
    assert.equal(text.includes('�'), false);
  }
});

test('Cage 无法保存长讨论原文时不会仅发送片段或登记已送达', async t => {
  const f = await fixture(t, () => detail());
  const cage = f.make();
  await writeFile(path.join(f.directory, 'discussion-context'), 'occupied');
  const result = await cage.sendDiscussion({ ...returnArgs('e8-failed'), prompt: '长消息'.repeat(10000) });
  assert.equal(result.reason, 'discussion_context_unavailable');
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('Cage 归组后只在最后一轮仍属本次讨论时收起，会话已接管、置顶和审批中均保留', async t => {
  let state;
  const f = await fixture(t, ({ method, route, body }) => {
    if (route === api) return detail(body.id, { discussion: true, discussion_title: body.discussion_title });
    const id = route.split('/').at(method === 'GET' ? -1 : -2);
    if (method === 'GET') return detail(id, { discussion: true, discussion_title: '评审',
      turns: [{ id: turn, status: 'completed' }], ...state });
    assert.ok(route.endsWith('/archive-discussion'));
    assert.equal(body.turn_id, turn);
    return row(id, { discussion: true });
  });
  const cage = f.make();
  const created = await cage.createDiscussion({ workspacePath: workspace, discussionTitle: '评审', operationId: 'grouped' });
  assert.equal(created.sidebar, 'cage-grouped');
  const archive = () => cage.archiveDiscussion({ ...created, turnId: turn }, () => true);
  for (state of [{ active: true }, { pinned: true }, { discussion_visible: true }, { custom_title: '接手' },
    { tasks: { count: 1 } }, { running_tasks: 1 }, { discussion: false },
    { turns: [{ id: other, status: 'completed' }] }, { turns: [{ id: turn, status: 'completed', approval: {} }] }]) {
    assert.equal(await archive(), false);
  }
  state = {};
  assert.equal(await archive(), true);
  state = { discussion_title: '' };
  assert.equal(await archive(), true);
  assert.equal(f.calls.filter(call => call.route.endsWith('/archive-discussion')).length, 2);
});

const formatRefusal = () => refusal('request_rejected', 400,
  'Super Cage rejected the operation. Check the input and run doctor. 请求格式无效');
const groupedArgs = { workspacePath: workspace, discussionTitle: '全书大纲审稿', operationId: 'e8-host-ready' };

test('Cage 旧后端拒绝分组字段时沿用编号和启动设置，隐藏会话只收到一次就绪请求', async t => {
  let upgraded = false;
  const f = await fixture(t, ({ method, route, body }) => {
    if (route === api) {
      if (!upgraded && body.discussion_title) return formatRefusal();
      return detail(body.id, { discussion: body.discussion, discussion_title: body.discussion_title,
        launch_model: body.model, launch_effort: body.effort });
    }
    if (method === 'GET') return detail(route.split('/').at(-1));
    return detail(route.split('/').at(-2), { acknowledged_request_id: body.request_id });
  });
  const cage = f.make();
  const result = await cage.createDiscussion({ ...groupedArgs, model: 'opus', thinking: 'high', prompt: '请确认就绪' });
  assert.equal(result.sidebar, 'cage-hidden');
  assert.equal(result.promptDelivery.result, 'accepted');
  const base = { id: result.sessionId, workspace, provider: 'claude', discussion: true, model: 'opus', effort: 'high' };
  assert.deepEqual(f.calls.filter(c => c.route === api).map(c => c.body),
    [{ ...base, discussion_title: groupedArgs.discussionTitle }, base]);
  assert.equal(f.calls.filter(c => c.route.endsWith('/messages')).length, 1);
  upgraded = true;
  const next = await cage.createDiscussion({ ...groupedArgs, operationId: 'e8-next-room' });
  assert.equal(next.sidebar, 'cage-grouped');
  assert.equal(f.calls.filter(c => c.route === api).length, 3);
});

test('Cage 不支持讨论标记时提示更新，禁止继续降级为普通会话', async t => {
  const f = await fixture(t, formatRefusal);
  const result = await f.make().createDiscussion(groupedArgs);
  assert.equal(result.result, 'not_sent');
  assert.equal(result.reason, 'cage_discussion_unsupported');
  assert.deepEqual(f.calls.map(c => c.body.discussion), [true, true]);
  assert.equal(f.calls[0].body.id, f.calls[1].body.id);
});

test('Cage 旧格式回执缺少讨论标记时保留会话编号，不发送就绪请求', async t => {
  const f = await fixture(t, ({ body }) => body.discussion_title ? formatRefusal() : detail(body.id));
  const result = await f.make().createDiscussion({ ...groupedArgs, prompt: '请确认就绪' });
  assert.equal(result.sessionId, f.calls[0].body.id);
  assert.equal(result.promptDelivery.reason, 'cage_discussion_unverified');
  assert.equal(f.calls.length, 2);
});

test('Cage 创建遇到参数错误、超时、服务异常、未知回执或权限不足均不降级重发', async t => {
  for (const [reply, expected, reason] of [
    [refusal('state_conflict', 409, '最多保留 12 个终端，请先关闭不用的会话'), 'unknown', 'cage_terminal_limit'],
    [refusal('state_conflict', 409, 'Cage 终端已达上限（24/24）'), 'unknown', 'cage_terminal_limit'],
    [refusal('state_conflict', 409, '其他冲突'), 'unknown', 'creation_receipt_unavailable'],
    [refusal('request_rejected', 400, 'Claude 模型或思考强度无效'), 'not_sent', 'cage_creation_rejected'],
    [{ error: { killed: true } }, 'unknown', 'cage_creation_timeout'],
    [refusal('service_busy', 503), 'unknown', 'cage_creation_unavailable'],
    [refusal('outcome_unknown', 400, '请求格式无效'), 'unknown', 'creation_receipt_unavailable'],
    [refusal('request_rejected', 500, '请求格式无效'), 'unknown', 'creation_receipt_unavailable'],
    [refusal('bridge_forbidden', 403), 'CAGE_FORBIDDEN'],
    [refusal('account_locked', 423), 'CAGE_LOCKED'],
    [refusal('bridge_credential_invalid', 401), 'CAGE_AUTH_FAILED']
  ]) {
    const f = await fixture(t, () => reply);
    const request = f.make().createDiscussion(groupedArgs);
    if (!reason) await assert.rejects(request, { code: expected });
    else {
      const result = await request;
      assert.equal(result.result, expected);
      assert.equal(result.reason, reason);
    }
    assert.equal(f.calls.length, 1);
  }
});

test('Cage 仅给讨论专用会话传标记，恢复显示原会话时不发消息', async t => {
  const f = await fixture(t, ({ route, body }) => {
    if (route === api) return detail(body.id, { discussion: body.discussion });
    assert.ok(route.endsWith('/show-discussion'));
    return row(route.split('/').at(-2), { discussion: true, discussion_visible: true });
  });
  const cage = f.make();
  const created = await cage.createDiscussion({ workspacePath: workspace, operationId: 'hidden' });
  assert.equal(created.sidebar, 'cage-hidden');
  assert.equal(await cage.showDiscussion(created), true);
  await cage.create({ workspacePath: workspace, operationId: 'normal' });
  assert.deepEqual(f.calls.filter(item => item.route === api).map(item => item.body.discussion), [true, undefined]);
});

test('讨论室的 Cage 建会话和超过十条消息都不占已满的主动派单限额', async t => {
  const posts = [];
  const f = await fixture(t, ({ method, route, body }) => {
    if (method === 'GET') return detail(route.split('/').at(-1));
    if (route === api) return detail(body.id);
    posts.push(body.request_id);
    return detail(route.split('/').at(-2), { acknowledged_request_id: body.request_id });
  }, { maxSendsPer5h: 10 });
  const cage = f.make();
  for (let i = 0; i < 10; i++) assert.equal((await cage.send(returnArgs('dispatch-' + i))).result, 'accepted');
  assert.equal((await cage.send(returnArgs('ordinary-before'))).reason, 'cage_rate_limit_exceeded');
  const args = { workspacePath: workspace, title: '测试讨论', prompt: '请确认就绪', operationId: 'room-create' };
  assert.equal((await cage.create(args)).reason, 'cage_rate_limit_exceeded');
  const created = await cage.createDiscussion(args);
  assert.equal(created.promptDelivery.result, 'accepted');
  for (let i = 0; i < 12; i++) {
    assert.equal((await cage.sendDiscussion(returnArgs('room-turn-' + i, created.sessionId))).result, 'accepted');
  }
  assert.equal((await cage.sendDiscussion(returnArgs('room-turn-11', created.sessionId))).result, 'unknown');
  assert.equal(new Set(posts).size, 23);
  assert.equal(posts.length, 23);
  assert.equal((await cage.send(returnArgs('ordinary-after'))).reason, 'cage_rate_limit_exceeded');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(f.directory, 'cage-dispatch.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sends WHERE is_return=0').get().count, 10);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sends WHERE is_return=2').get().count, 13);
  } finally { db.close(); }
});

test('派单额度已满仍可主动联系 Cage 主会话，原派单限额保持不变', async t => {
  const received = [];
  const f = await fixture(t, ({ method, body }) => {
    if (method === 'GET') return detail();
    received.push(body.text);
    return detail(session, { acknowledged_request_id: body.request_id });
  }, { maxSendsPer5h: 1 });
  const cage = f.make();
  assert.equal((await cage.send(returnArgs('order'))).result, 'accepted');
  const mainSession = { target, sessionId: session, expectedWorkspace: workspace, dispatchId: 'origin' };
  const context = { preference: () => ({ mainSession }), clock: () => now, adapters: { [target]: cage } };
  const job = mainNotificationJob({ target: 'win-codex', sessionId: other }, mainSession,
    { message: '请确认范围', operationId: 'question' }, now);
  const queue = createDispatchQueue({ save() {}, accepted() {},
    checkNotification: row => checkMainNotification(row, context),
    deliver: row => deliverMainNotification(row, context) });
  assert.equal((await queue.enqueue(job)).result, 'accepted');
  assert.match(received[1], /请确认范围/);
  assert.equal((await cage.send(returnArgs('ordinary'))).reason, 'cage_rate_limit_exceeded');
});

test('Cage 收信进程拒绝未就绪会话时保留原请求编号，允许就绪后重试', async t => {
  const requests = [];
  const f = await fixture(t, ({ method, body }) => {
    if (method === 'GET') return detail();
    requests.push(body.request_id);
    if (requests.length === 1) {
      const error = refusal('state_conflict', 409);
      error.packet.error.message = '桥接会话尚未确认审批模式或通道未就绪';
      return error;
    }
    return detail(session, { acknowledged_request_id: body.request_id });
  });
  const cage = f.make();
  const args = returnArgs('discussion-ready');
  assert.equal((await cage.send(args)).reason, 'bridge_not_ready');
  assert.equal((await cage.send(args)).result, 'accepted');
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  assert.equal(f.warnings.length, 0);
});

test('Cage 回推超时后核对未送达，复用原请求编号重试并记录错误', async t => {
  const posts = [];
  const f = await fixture(t, ({ method, body }) => {
    if (method === 'GET') return detail();
    posts.push(body.request_id);
    return posts.length === 1 ? { error: { killed: true, signal: 'SIGTERM' } }
      : detail(session, { acknowledged_request_id: body.request_id });
  });
  const result = await f.make().sendReturn(returnArgs('test-timeout'));
  assert.equal(result.result, 'accepted');
  assert.deepEqual(f.calls.map(call => call.method), ['GET', 'POST', 'GET', 'POST']);
  assert.deepEqual(posts, [result.requestId, result.requestId]);
  assert.equal(f.warnings[0][1].code, 'CLI_TIMEOUT');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(f.directory, 'cage-dispatch.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT code FROM receipt_events WHERE request = ?').get(result.requestId).code, 'CLI_TIMEOUT');
  } finally { db.close(); }
});

test('Cage 回推丢回执时先查请求编号，历史不足时保留未知', async t => {
  for (const found of [true, false]) {
    let sent;
    const f = await fixture(t, ({ method, body }) => {
      if (method === 'POST') { sent = body.request_id; return { error: { killed: true } }; }
      return detail(session, !sent ? {} : found
        ? { turns: [{ id: sent, status: 'queued' }] }
        : { turns: [], history_truncated: true, updated_at: new Date(now + 1).toISOString() });
    });
    assert.equal((await f.make().sendReturn(returnArgs('test-uncertain'))).result, found ? 'accepted' : 'unknown');
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  }
});

test('不同 Cage 会话的并发回推串行投递，且不占主动派单限额', async t => {
  let firstStarted, releaseFirst;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const posted = [];
  const f = await fixture(t, async ({ method, route, body }) => {
    const id = route.slice(api.length + 1).split('/')[0];
    if (method === 'GET') return detail(id);
    if (body.text.endsWith('回执')) {
      posted.push(id);
      if (id === session) { firstStarted(); await gate; }
    }
    return detail(id, { acknowledged_request_id: body.request_id });
  }, { maxSendsPer5h: 1 });
  const adapter = f.make();
  const first = adapter.sendReturn(returnArgs('return-one'));
  const second = adapter.sendReturn(returnArgs('return-two', other));
  await started;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(posted, [session]);
  releaseFirst();
  assert.deepEqual((await Promise.all([first, second])).map(reply => reply.result), ['accepted', 'accepted']);
  assert.deepEqual(posted, [session, other]);
  assert.equal((await adapter.send({ ...returnArgs('dispatch-one'), prompt: '派单一' })).result, 'accepted');
  assert.equal((await adapter.send({ ...returnArgs('dispatch-two'), prompt: '派单二' })).reason, 'cage_rate_limit_exceeded');
  assert.equal((await adapter.sendReturn(returnArgs('return-three', other))).result, 'accepted');
});

test('既有 Cage 账本迁移保留回执去重且只统计主动派单', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const f = await fixture(t, () => detail());
  const db = new DatabaseSync(path.join(f.directory, 'cage-dispatch.sqlite'));
  db.exec('CREATE TABLE sends (session TEXT, request TEXT, operation TEXT, at_ms INTEGER, PRIMARY KEY (session, request))');
  const insert = db.prepare('INSERT INTO sends VALUES (?, ?, ?, ?)');
  insert.run(session, 'old-dispatch', 'dispatch', now);
  insert.run(session, 'old-return', 'autoread:win-codex:' + 'a'.repeat(64), now);
  db.close();
  const { ledger } = f.make();
  assert.equal(await ledger.available(now, 2), true);
  assert.equal(await ledger.available(now, 1), false);
  assert.equal((await ledger.attempt(session, 'old-return')).is_return, 1);
  assert.equal((await ledger.operations(session)).size, 2);
});

test('可选 Cage 目标、严格配置和新旧状态目录优先级', async () => {
  const home = path.resolve('test', 'cage-home');
  const old = path.resolve('test', 'cage-old-state');
  const modern = path.resolve('test', 'cage-new-state');
  assert.equal(stateDirectory({ USERPROFILE: home }), path.join(home, '.gemini', 'config', 'agent-native-bridge'));
  assert.equal(stateDirectory({ USERPROFILE: home, AGY_NATIVE_BRIDGE_HOME: old }), old);
  assert.equal(stateDirectory({ USERPROFILE: home, AGY_NATIVE_BRIDGE_HOME: old, AGENT_NATIVE_BRIDGE_HOME: modern }), modern);
  const absent = createAdapters(validateConfig({}, { USERPROFILE: home }));
  assert.equal(absent[target], undefined);
  const invoke = createToolInvoker({ 'win-codex': { list: async () => [] }, '101-codex': { list: async () => [] } },
    { loadState: () => null, post: async () => false });
  assert.equal((await invoke('bridge_list', { target: 'all' })).targets[target], undefined);
  await assert.rejects(invoke('bridge_list', { target }), { code: 'CAGE_NOT_CONFIGURED' });
  await assert.rejects(invoke('bridge_status', { target, sessionId: session }), { code: 'CAGE_NOT_CONFIGURED' });
  const config = validateConfig({ cage: { [target]: { credentialPath, workspacePath: workspace } } });
  assert.ok(createAdapters(config)[target] instanceof CageClaude);
  assert.equal(windowsTarget(target), false);
  assert.equal(config.cage[target].maxSendsPer5h, 50);
  assert.equal(config.cage[target].requestTimeoutMs, 20_000);
  assert.equal(config.cage[target].approvalTimeoutMs, 900_000);
  for (const invalid of [{ credentialPath: 'C:/credential' }, { workspacePath: 'relative' },
    { wslDistro: '--exec' }, { maxSendsPer5h: 201 }, { maxSendsPer5h: 0 }, { approvalTimeoutMs: 0 }, { killSwitchPath: 'relative' },
    { localQuotaConfigPath: 'relative' }, { other: 1 }]) {
    assert.throws(() => validateConfig({ cage: { [target]: { credentialPath, workspacePath: workspace, ...invalid } } }), { code: 'INVALID_CONFIG' });
  }
  assert.throws(() => validateConfig({ cage: { '101-codex': { credentialPath, workspacePath: workspace } } }), { code: 'INVALID_CONFIG' });
});

test('Claude 额度过期后仅刷新桥接账号，再从同一桥接读取，不采信工作台账号列表', async t => {
  const localQuotaConfigPath = '/home/jay/.claude-cage-wsl/config.json';
  let observed_at = now / 1000 - 86400;
  const f = await fixture(t, call => {
    if (call.method === 'claude-accounts.change') {
      observed_at = now / 1000;
      return { packet: { status: 'completed', data: { accounts: [{ id: 'unrelated', email: 'private' }] } } };
    }
    return { accounts: [{ account_id: 'bound', quota: { observed_at,
      five_hour: { used_percentage: 24, resets_at: observed_at + 600 },
      seven_day: { used_percentage: 4, resets_at: observed_at + 3600 } } }] };
  }, { wslDistro: 'Ubuntu-26.04' });
  await f.make().rateLimits({ refresh: true });
  const cage = f.make({ localQuotaConfigPath });
  await cage.rateLimits();
  assert.deepEqual(f.calls.map(c => c.route), ['/api/bridge/quota', '/api/bridge/quota']);
  const value = await cage.rateLimits({ refresh: true });
  assert.equal(value.observedAt, new Date(now).toISOString());
  assert.equal(value.rateLimits.primary.usedPercent, 24);
  assert.equal(value.rateLimits.secondary.usedPercent, 4);
  assert.doesNotMatch(JSON.stringify(value), /private|unrelated|bound/);
  assert.deepEqual(f.calls[3].args.slice(4), ['agent', 'call', 'claude-accounts.change',
    '--config', localQuotaConfigPath, '--scope', 'local', '--input', '-']);
  assert.deepEqual(f.calls[3].body, { action: 'refresh', id: 'bound' });
  assert.deepEqual(f.calls[2].args, f.calls[4].args);
  await f.make({ localQuotaConfigPath }).rateLimits({ refresh: true });
  assert.equal(f.calls.length, 6);
});

test('Claude 单个窗口已重置时尝试更新，未取得新读数不会改写时间或反复查询', async t => {
  const old = now / 1000 - 10;
  const f = await fixture(t, call => call.method === 'claude-accounts.change'
    ? { packet: { status: 'completed', data: {} } }
    : { accounts: [{ account_id: 'current', quota: { observed_at: old,
      five_hour: { used_percentage: 100, resets_at: old + 5 },
      seven_day: { used_percentage: 35, resets_at: old + 86400 } } }] },
  { localQuotaConfigPath: '/local/config.json' });
  const cage = f.make();
  for (const offset of [0, 2000, 309999]) {
    f.clock(now + offset);
    const value = await cage.rateLimits({ refresh: true });
    assert.equal(value.observedAt, new Date(old * 1000).toISOString());
  }
  assert.equal(f.calls.filter(c => c.method === 'claude-accounts.change').length, 2);
});

test('Claude 刷新时桥接账号变化，不沿用原读数也不展示其他账号', async t => {
  let account_id = 'first';
  const f = await fixture(t, call => {
    if (call.method === 'claude-accounts.change') account_id = 'other';
    return { accounts: [{ account_id, quota: { observed_at: now / 1000 - 500, five_hour: { used_percentage: 80 } } }] };
  }, { localQuotaConfigPath: '/local/config.json' });
  await assert.rejects(f.make().rateLimits({ refresh: true }), { code: 'CAGE_FORBIDDEN' });
});

test('精确 WSL argv、仅取在途详情、审批脱敏与缓存配额', async t => {
  const f = await fixture(t, ({ route }) => {
    if (route === api) return { sessions: [row(), row(other, { active: true })] };
    if (route === api + '/' + other) return detail(other, { active: true,
      turns: [{ id: turn, status: 'running', approval: { id: 'secret', input: { secret: 'input' }, tool: 'Bash', preview: true } }] });
    return { accounts: [{ account_id: 'private', quota: { observed_at: now / 1000, five_hour: { used_percentage: 15, resets_at: now / 1000 + 1 },
      seven_day: { used_percentage: 42, resets_at: now / 1000 + 2 } } }] };
  }, { wslDistro: 'Ubuntu-26.04' });
  const adapter = f.make();
  const sample = await adapter.heartbeat({ sessionIds: [session], includeQuota: true });
  assert.deepEqual(f.calls.map(call => call.route), [api, api + '/' + other, '/api/bridge/quota']);
  assert.equal(f.calls[0].file, 'wsl');
  assert.deepEqual(f.calls[0].args, ['--distribution', 'Ubuntu-26.04', '--exec', '/home/jay/.claude-cage-wsl/bin/cage',
    'agent', 'request', 'GET', api, '--scope', 'local', '--bridge-credential', credentialPath]);
  assert.equal(f.calls[0].options.shell, undefined);
  assert.equal(sample.sessions[0].state, 'idle');
  assert.equal(sample.sessions[1].state, 'waiting_approval');
  assert.deepEqual(sample.sessions[1].approval, { tool: 'Bash', preview: true });
  assert.equal(sample.sessions[1].receipt, 'received');
  assert.equal(sample.quota.rateLimits.secondary.windowDurationMins, 10080);
  const { state } = applySamples(initialSnapshot(undefined, [target]), [[target, sample]], now);
  assert.equal(state.targets[target].rateLimits.windows['5h'].remainingPercent, 85);
  assert.equal(state.targets[target].rateLimits.windows['7d'].remainingPercent, 58);
});

test('Cage 多项目分别列出会话、认证发起方和派单，写操作始终使用目标项目凭据', async t => {
  const secondWorkspace = '/home/jay/cage/projects/Second';
  const secondCredential = '/home/jay/private/second.json';
  const f = await fixture(t, ({ route, method, args, body }) => {
    const scopedToSecond = args[args.indexOf('--bridge-credential') + 1] === secondCredential;
    const item = scopedToSecond ? detail(other, { workspace: secondWorkspace }) : detail();
    if (route === api) return { sessions: [item] };
    if (route === '/api/bridge/origin') {
      if (!scopedToSecond) return refusal('bridge_forbidden', 403);
      return { session_id: other, workspace: secondWorkspace };
    }
    if (route === api + '/' + item.id) return item;
    if (method === 'POST' && scopedToSecond && route === api + '/' + other + '/messages') {
      return { ...item, acknowledged_request_id: body.request_id };
    }
    return refusal('bridge_forbidden', 403);
  }, { workspaces: { [secondWorkspace]: secondCredential } });
  const adapter = f.make();
  assert.deepEqual(adapter.projects().map(item => item.path), [workspace, secondWorkspace]);
  assert.deepEqual((await adapter.list()).map(item => item.sessionId), [session, other]);
  assert.equal((await adapter.status(other)).workspacePath, secondWorkspace);
  assert.deepEqual(await adapter.verifyOrigin('fixture-origin'), { sessionId: other, expectedWorkspace: secondWorkspace });
  await assert.rejects(adapter.send({ sessionId: other, expectedWorkspace: workspace, prompt: 'fixture' }), { code: 'CAGE_FORBIDDEN' });
  assert.equal((await adapter.send({ sessionId: other, expectedWorkspace: secondWorkspace, prompt: 'fixture' })).result, 'accepted');
  const writes = f.calls.filter(call => call.method === 'POST' && call.route.endsWith('/messages'));
  assert.equal(writes.length, 1);
  assert.ok(writes[0].args.includes(secondCredential));
  assert.throws(() => validateConfig({ cage: { [target]: { workspacePath: workspace, credentialPath,
    workspaces: { [secondWorkspace]: credentialPath } } } }), { code: 'INVALID_CONFIG' });
});

test('锁定、离线、凭据失效和禁调路由，个人会话只收到只读检查', async t => {
  let result = refusal('account_locked', 423);
  const f = await fixture(t, () => result);
  const adapter = f.make();
  assert.equal((await adapter.status(session)).state, 'locked');
  result = refusal('service_unavailable', 503);
  assert.equal((await adapter.status(session)).state, 'offline');
  result = refusal('bridge_credential_invalid', 401);
  assert.equal((await adapter.status(session)).error.code, 'CAGE_AUTH_FAILED');
  const count = f.calls.length;
  for (const route of [api + '/' + session + '/approval', '/api/account/lock', '/api/proxy/select', '/api/safety/check', api + '/' + session + '/open/']) {
    await assert.rejects(adapter.request('POST', route, {}), { code: 'CAGE_FORBIDDEN' });
  }
  assert.equal(f.calls.length, count);
  result = refusal('bridge_forbidden', 403);
  await assert.rejects(adapter.send({ sessionId: session, expectedWorkspace: workspace, prompt: 'test' }), { code: 'CAGE_FORBIDDEN' });
  assert.equal(f.calls.at(-1).method, 'GET');
  await assert.rejects(adapter.send({ sessionId: session, expectedWorkspace: workspace + '/other', prompt: 'test' }), { code: 'CAGE_FORBIDDEN' });
  assert.equal(f.calls.length, count + 1);
});

test('拒绝忙碌、审批、未就绪和本地或 WSL 停用开关', async t => {
  let current = detail(session, { active: true });
  let exists = true;
  const f = await fixture(t, ({ method }) => method ? current : exists ? { packet: {}, error: null } : { error: { code: 1 } });
  const send = adapter => adapter.send({ sessionId: session, expectedWorkspace: workspace, prompt: 'test' });
  assert.equal((await send(f.make())).reason, 'queue_waiting_for_idle');
  current = detail(session, { turns: [{ id: turn, status: 'running', approval: { tool: 'Bash' } }] });
  assert.equal((await send(f.make())).reason, 'waiting_approval');
  current = detail(session, { can_send: false });
  assert.equal((await send(f.make())).reason, 'bridge_not_ready');
  const marker = path.join(f.directory, 'stop');
  if (process.platform === 'win32') {
    await writeFile(marker, '');
    await assert.rejects(send(f.make({ killSwitchPath: marker })), { code: 'CAGE_KILL_SWITCH_ACTIVE' });
  }
  const posix = f.make({ killSwitchPath: '/home/jay/cage-off' });
  await assert.rejects(send(posix), { code: 'CAGE_KILL_SWITCH_ACTIVE' });
  assert.deepEqual(f.calls.at(-1).args, ['--exec', '/usr/bin/test', '-e', '/home/jay/cage-off', '-o', '-L', '/home/jay/cage-off']);
  exists = false;
  assert.equal((await send(posix)).reason, 'bridge_not_ready');
  assert.equal(f.calls.some(call => call.method === 'POST'), false);
});

test('三态回执与公开历史保留原始 operationId，超时绝不重发', async t => {
  let last = [];
  let loseReceipt = false;
  const f = await fixture(t, ({ method, body }) => {
    if (method === 'GET') return detail(session, { turns: last });
    if (loseReceipt) return { error: { killed: true, signal: 'SIGTERM' } };
    last = [{ id: body.request_id, status: 'queued', prompt: body.text, text: '' }];
    return detail(session, { turns: last, acknowledged_request_id: body.request_id });
  });
  const adapter = f.make();
  const opts = { sessionId: session, expectedWorkspace: workspace, operationId: 'project:task-1', prompt: '[来自 Agent指挥中心]\nsecret=hidden-token' };
  const accepted = await adapter.send(opts);
  assert.equal(accepted.receipt, 'accepted');
  assert.equal(accepted.result, 'accepted');
  assert.match(accepted.requestId, /^[a-f0-9-]{14}4[a-f0-9-]{21}$/);
  const post = f.calls.find(call => call.method === 'POST');
  assert.deepEqual(post.args.slice(-2), ['--input', '-']);
  assert.deepEqual(post.body, { request_id: accepted.requestId, text: opts.prompt });
  last[0].status = 'running';
  assert.equal((await adapter.send(opts)).receipt, 'received');
  last[0].status = 'completed';
  last[0].text = '完成';
  assert.equal((await adapter.status(session)).receipt, 'completed');
  const page = await adapter.read(session, { limit: 1, maxChars: 30 });
  assert.equal(page.messages[0].role, 'assistant');
  const older = await adapter.read(session, { limit: 1, cursor: page.nextCursor });
  assert.equal(older.messages[0].operationId, opts.operationId);
  assert.equal(older.messages[0].turnId, accepted.requestId);
  assert.doesNotMatch(older.messages[0].text, /hidden-token/);
  const short = await adapter.read(session, { limit: 20, maxChars: 1 });
  assert.ok(short.nextCursor);
  assert.equal((await adapter.read(session, { cursor: short.nextCursor })).messages[0].operationId, opts.operationId);
  loseReceipt = true;
  const second = { ...opts, operationId: 'project:task-2' };
  const lost = await adapter.send(second);
  assert.equal(lost.result, 'unknown');
  assert.equal((await f.make().send(second)).requestId, lost.requestId);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 2);
});

test('SQLite 滑窗按持久回执计次，窗口到期后可派新单', async t => {
  const f = await fixture(t, ({ method, body }) => method === 'GET' ? detail()
    : detail(session, { acknowledged_request_id: body.request_id }), { maxSendsPer5h: 1 });
  const opts = { sessionId: session, expectedWorkspace: workspace, prompt: 'first', operationId: 'first' };
  const outcomes = await Promise.all([f.make().send(opts), f.make().send({ ...opts, operationId: 'second' })]);
  assert.deepEqual(outcomes.map(x => x.result).sort(), ['accepted', 'not_sent']);
  const limited = outcomes.find(x => x.result === 'not_sent');
  assert.equal(limited.reason, 'cage_rate_limit_exceeded');
  assert.equal(limited.retryAtMs, now + 5 * 60 * 60_000);
  assert.equal((await f.make().create({ workspacePath: workspace, title: 'blocked' })).reason, 'cage_rate_limit_exceeded');
  f.clock(now + 5 * 60 * 60_000);
  assert.equal((await f.make().send({ ...opts, operationId: 'after-window' })).result, 'accepted');
});

test('Cage 默认 5 小时共享 50 次主动派单，第 51 次等待，窗口到期后自动释放', async t => {
  const f = await fixture(t, ({ method, body }) => method === 'GET' ? detail()
    : detail(session, { acknowledged_request_id: body.request_id }));
  const cage = f.make();
  for (let i = 1; i <= 50; i++) {
    assert.equal((await cage.send(returnArgs('active-' + i))).result, 'accepted');
  }
  const next = returnArgs('active-51');
  assert.deepEqual(await cage.dispatchUsage(), { windowHours: 5, limit: 50, used: 50, remaining: 0,
    nextReleaseAt: new Date(now + 5 * 3600_000).toISOString(), cached: false, observedAt: new Date(now).toISOString() });
  const blocked = await f.make().send(next);
  assert.equal(blocked.reason, 'cage_rate_limit_exceeded');
  assert.equal(blocked.retryAtMs, now + 5 * 3600_000);
  f.clock(blocked.retryAtMs);
  assert.equal((await cage.send(next)).result, 'accepted');
});

test('Cage 更新后目录、详情和未派单回执说明原因，恢复后只接受原单显式重试一次', async t => {
  let issue = 'program_changed';
  const f = await fixture(t, ({ method, route, body }) => {
    if (method === 'POST') return detail(session, { acknowledged_request_id: body.request_id });
    if (route === api) return { sessions: [row(session, { bridge_issue: issue })] };
    return detail(session, { bridge_ready: !issue, can_send: !issue, bridge_issue: issue });
  });
  const cage = f.make();
  const [listed] = await cage.list();
  assert.equal(listed.canSend, false);
  assert.match(listed.bridgeIssue, /Claude 已更新.*重新打开原会话/);
  assert.equal((await cage.status(session)).bridgeIssue, listed.bridgeIssue);
  let previous;
  const create = () => createDispatchQueue({ previous, save: value => { previous = value; },
    deliver: job => cage.send(job.input), accepted: async () => {} });
  const job = { target, input: returnArgs('retry-bridge'), source: { target: 'win-codex', sessionId: 'owner' } };
  const blocked = await create().enqueue(job);
  assert.equal(blocked.result, 'not_sent');
  assert.equal(blocked.reason, 'bridge_not_ready');
  assert.equal(blocked.code, 'CAGE_PROGRAM_CHANGED');
  assert.equal(blocked.message, listed.bridgeIssue);
  issue = 'channel_offline';
  assert.match((await cage.status(session)).bridgeIssue, /通道已断开/);
  issue = 'unrecognized private diagnostic';
  assert.equal((await cage.status(session)).bridgeIssue, undefined);
  issue = '';
  const queue = create();
  await queue.tick();
  assert.equal((await cage.status(session)).canSend, true);
  assert.equal((await cage.list())[0].bridgeIssue, undefined);
  assert.equal((await queue.enqueue({ ...job, input: { ...job.input, prompt: 'changed' } })).reason, 'operation_id_conflict');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
  assert.equal((await queue.enqueue(job)).result, 'accepted');
  assert.equal((await create().enqueue(job)).result, 'accepted');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
});

test('Cage 限额拒绝后原编号可显式重试，重置不自动派单，重启和并发重试只送一次', async t => {
  const f = await fixture(t, ({ method, body }) => method === 'GET' ? detail()
    : detail(session, { acknowledged_request_id: body.request_id }), { maxSendsPer5h: 1 });
  const cage = f.make();
  let previous;
  const create = () => createDispatchQueue({ previous, save: value => { previous = value; },
    deliver: job => cage.send(job.input), accepted: async () => {} });
  let queue = create();
  const job = { target, input: returnArgs('retry-original'), source: { target: 'win-codex', sessionId: 'owner' } };
  const posts = () => f.calls.filter(call => call.method === 'POST').length;
  assert.equal((await cage.send(returnArgs('first'))).result, 'accepted');
  assert.equal((await queue.enqueue(job)).reason, 'cage_rate_limit_exceeded');
  assert.equal((await queue.enqueue(job)).reason, 'cage_rate_limit_exceeded');
  assert.equal((await queue.enqueue({ ...job, input: { ...job.input, prompt: 'changed' } })).reason, 'operation_id_conflict');
  await cage.resetDispatchWindow();
  queue = create();
  assert.equal((await cage.dispatchUsage()).used, 0);
  await queue.tick();
  assert.equal(posts(), 1);
  const [retry, concurrent] = await Promise.all([queue.enqueue(job), queue.enqueue(job)]);
  assert.equal(retry.result, 'accepted');
  assert.equal(concurrent.result, 'queued');
  assert.equal((await create().enqueue(job)).result, 'accepted');
  assert.equal(previous.jobs.length, 1);
  assert.equal(posts(), 2);
});

test('重置共享限额立即释放名额，同毫秒的新派单计数且未知回执仍去重', async t => {
  const f = await fixture(t, ({ method, body }) => method === 'GET' ? detail()
    : body.text.includes('unknown-first') ? { error: new Error('lost receipt') }
      : detail(session, { acknowledged_request_id: body.request_id }));
  const first = f.make({ maxSendsPer5h: 1 });
  const second = f.make({ maxSendsPer5h: 1 });
  const opts = { sessionId: session, expectedWorkspace: workspace, prompt: 'unknown-first', operationId: 'old-request' };
  assert.equal((await first.send(opts)).result, 'unknown');
  const next = { ...opts, prompt: 'new request', operationId: 'new-request' };
  assert.equal((await second.send(next)).reason, 'cage_rate_limit_exceeded');
  await second.resetDispatchWindow();
  assert.equal((await first.send(opts)).result, 'unknown');
  assert.equal((await first.send(next)).result, 'accepted');
  assert.equal((await second.send({ ...next, operationId: 'third-request' })).reason, 'cage_rate_limit_exceeded');
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 2);
});

test('Cage 目录移除已归档的新回复，保留截断、同步失败和待回执会话', async t => {
  let listing = { sessions: [] };
  const f = await fixture(t, ({ route }) => route === api ? listing : detail());
  const cage = f.make();
  const before = initialSnapshot(undefined, [target]);
  const recent = { sessionId: session, workspacePath: workspace, target, state: 'idle',
    outcome: 'completed', outcomeAt: now, unread: { kind: 'completed', at: now } };
  before.targets[target].sessions = [recent];
  const sample = async () => {
    const value = await cage.heartbeat({ previousSessions: before.targets[target].sessions, limit: 1 });
    return applySamples(before, [[target, value]], now + 1).state.targets[target].sessions;
  };
  assert.deepEqual(await sample(), []);
  listing = { sessions: [row(other), row(session)] };
  assert.equal((await sample()).length, 2);
  listing = { sessions: [] };
  recent.pendingReturns = [{ acceptedAt: now, turnId: turn, source: { dispatchId: 'pending' } }];
  const [retained] = await sample();
  assert.equal(retained.pendingReturns.length, 1);
  assert.equal(retained.cageMissing, true);
  before.targets[target].sessions = [retained];
  listing = { sessions: [row()] };
  assert.equal((await sample())[0].cageMissing, undefined);
  listing = { error: new Error('offline') };
  await assert.rejects(sample);
  assert.equal(applySamples(before, [[target, { error: 'offline' }]], now + 2).state.targets[target].sessions.length, 1);
});

test('Cage 某个工作区读取失败时不能把该区的会话当成已归档', async t => {
  const otherWorkspace = '/home/jay/cage/projects/other';
  const f = await fixture(t, ({ args }) => args.includes(credentialPath)
    ? { error: new Error('offline') } : { sessions: [] },
    { workspaces: { [otherWorkspace]: '/home/jay/private/other.json' } });
  const sample = await f.make().heartbeat({ previousSessions: [
    { workspacePath: workspace, sessionId: session }, { workspacePath: otherWorkspace, sessionId: other }
  ] });
  assert.deepEqual(sample.missingSessionIds, [other]);
});

test('创建后工作区和开通状态复核，发送首条消息，中断只作用于指定在途轮次', async t => {
  let id, ready = false, currentTurn;
  const f = await fixture(t, ({ route, method, body }) => {
    if (route === api && method === 'POST') {
      assert.equal(body.workspace, workspace);
      id = body.id;
      return detail(id, { bridge_ready: false, terminal_available: false });
    }
    if (route.endsWith('/open')) { ready = true; return detail(id); }
    if (route.endsWith('/messages')) {
      currentTurn = body.request_id;
      return detail(id, { acknowledged_request_id: currentTurn });
    }
    if (route.endsWith('/stop')) {
      assert.equal(body.request_id, currentTurn);
      return detail(id, { turns: [{ id: currentTurn, status: 'stopped' }] });
    }
    return detail(id, { bridge_ready: ready, active: Boolean(currentTurn),
      turns: currentTurn ? [{ id: currentTurn, status: 'running' }] : [] });
  });
  const adapter = f.make();
  const result = await adapter.create({ workspacePath: workspace, title: 'new', prompt: 'hello' });
  assert.equal(result.result, 'created');
  assert.equal(result.promptDelivery.receipt, 'accepted');
  assert.equal(f.calls.filter(call => call.route.endsWith('/open')).length, 1);
  const input = { sessionId: id, expectedWorkspace: workspace, expectedTurnId: turn };
  assert.equal((await adapter.interrupt(input)).reason, 'turn_mismatch');
  assert.equal((await adapter.interrupt({ ...input, expectedTurnId: currentTurn })).result, 'accepted');
});

test('Cage 审批超时只提醒一次，停止详情高频轮询与自动读取', async t => {
  const f = await fixture(t, ({ route }) => route === api ? { sessions: [row(session, { active: true })] }
    : detail(session, { active: true, turns: [{ id: turn, status: 'running', approval: { tool: 'Bash' } }] }));
  const adapter = f.make();
  const started = await adapter.heartbeat();
  const source = { target: 'antigravity', sessionId: 'chat_a', dispatchId: 'run-one', acceptedAt: now, returnEnabled: true };
  const tracked = recordDispatch(initialSnapshot(undefined, [target]), { action: 'send', target, sessionId: session,
    workspacePath: workspace, turnId: turn, mainSession: source }, now);
  let next = applySamples(tracked, [[target, started]], now);
  assert.equal(next.state.intervalMs, heartbeatMs.active);
  f.clock(now + 900_000);
  const before = f.calls.length;
  const expired = await adapter.heartbeat({ previousSessions: next.state.targets[target].sessions });
  assert.deepEqual(f.calls.slice(before).map(call => call.route), [api, api + '/' + session]);
  next = applySamples(next.state, [[target, expired]], now + 900_000);
  assert.equal(next.state.intervalMs, heartbeatMs.idle);
  assert.equal(next.transitions[0].kind, 'approval_timeout');
  assert.equal(watchIds(next.state.targets[target], {}, { target }).length, 0);
  f.clock(now + 901_000);
  const after = f.calls.length;
  const cached = await adapter.heartbeat({ previousSessions: next.state.targets[target].sessions });
  assert.deepEqual(f.calls.slice(after).map(call => call.route), [api]);
  assert.deepEqual(applySamples(next.state, [[target, cached]], now + 901_000).transitions.map(event => event.kind), ['approval_timeout']);
  assert.equal(recordDispatch(next.state, { action: 'send', target, sessionId: session }, now + 901_000)
    .targets[target].sessions[0].approvalTimedOut, false);
  let prefs = {};
  const notices = [];
  let notified;
  const receiptReady = new Promise(resolve => { notified = resolve; });
  const follow = createAutoRead({
    getPreference: () => prefs, updatePreference: async (_key, fn) => { prefs = fn(prefs); },
    read: async () => assert.fail('timeout must not read a turn'), sendMessage: async (_id, message) => { notices.push(message); notified(); },
    max: 5, clock: () => now + 900_000, timers: globalThis, paused: () => false
  });
  t.after(() => follow.stop());
  follow.offer(next.transitions);
  await receiptReady;
  follow.offer(next.transitions);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /审批等待超时/);
  assert.equal(prefs.returnHistory.length, 1);
});

const backgroundPrompt = '<task-notification>\n<task-id>job1</task-id>\n<status>completed</status>\n'
  + '<summary>Background command completed (exit code 0)</summary>\n</task-notification>';
const dnsError = "API Error: Can't reach the API server (EAI_AGAIN)";

async function cageSamples(t, prior, turns) {
  const view = { turns, active: false, revision: 1 };
  const f = await fixture(t, ({ route }) => route === api
    ? { sessions: [row(session, { active: view.active, revision: view.revision })] }
    : view.unavailable ? refusal('service_unavailable', 503) : detail(session, view));
  const adapter = f.make();
  let state = initialSnapshot(undefined, [target]);
  state.targets[target].sessions = [row(session, { sessionId: session, target, state: 'idle', ...prior })];
  return { view, calls: f.calls, adapter, async tick() {
    const sample = await adapter.heartbeat({ previousSessions: state.targets[target].sessions });
    const result = applySamples(state, [[target, sample]], now + f.calls.length);
    state = result.state;
    return { live: state.targets[target].sessions[0], events: result.transitions };
  } };
}

const localCommands = [
  '<command-name>/mcp</command-name>\n <command-message>mcp</command-message> <command-args></command-args>',
  '<local-command-stdout>Reconnected to openviking.</local-command-stdout>',
  '<command-message>model</command-message>\n<command-name>/model</command-name>\n<command-args>opus</command-args>',
  '<local-command-stdout>Set model to Opus 5.6\nand saved as default</local-command-stdout>',
  '<local-command-stderr>Cancelled</local-command-stderr>'
].map((prompt, i) => ({ id: 'local-' + i, prompt, text: '', status: 'completed' }));

test('Cage 本地命令不挤占聊天分页，保留真实对话、引用标签和有模型答复的命令', async t => {
  const question = { id: turn, prompt: '请解释 ' + localCommands[1].prompt, text: '这是重连结果', status: 'completed' };
  const skill = { id: other, prompt: '<command-name>/review</command-name>', text: '评审结果', status: 'completed' };
  const f = await cageSamples(t, {}, [question, ...localCommands.slice(0, -1), skill, localCommands.at(-1)]);
  const page = await f.adapter.read(session, { limit: 2 });
  assert.deepEqual(page.messages.map(m => m.text), [skill.prompt, skill.text]);
  const older = await f.adapter.read(session, { limit: 2, cursor: page.nextCursor });
  assert.deepEqual(older.messages.map(m => m.text), [question.prompt, question.text]);
  assert.equal(older.nextCursor, null);
  f.view.turns = localCommands;
  assert.deepEqual((await f.adapter.read(session)).messages, []);
  assert.equal((await f.adapter.status(session)).latestTurn, null);
});

test('Cage 本地操作期间及结束后不重放上一轮完成事件，不清除原有未读', async t => {
  const work = { id: turn, prompt: '任务', text: '完成', status: 'completed', model: 'claude-opus-5-6' };
  const unread = { kind: 'completed', turnId: turn, at: now - 100 };
  const f = await cageSamples(t, { outcome: 'completed', outcomeTurnId: turn, unread }, [work, ...localCommands]);
  f.view.active = true;
  f.view.turns.push({ id: 'local-live', prompt: '<command-name>/model</command-name>', status: 'running' });
  const during = await f.tick();
  assert.equal(during.live.state, 'idle');
  assert.equal(during.live.canSend, false);
  assert.equal(during.live.outcome, 'completed');
  assert.deepEqual(during.live.unread, unread);
  assert.deepEqual(during.events, []);
  f.view.active = false;
  f.view.turns.at(-1).status = 'completed';
  const after = await f.tick();
  assert.deepEqual(after.events, []);
  assert.deepEqual(after.live.unread, unread);
  const status = await f.adapter.status(session);
  assert.deepEqual(status.latestTurn, { id: turn, status: 'completed' });
  assert.equal(status.runtime.model, work.model);
});

test('Cage 派单后追加本地命令，未读与回执只关联原任务', async t => {
  const f = await cageSamples(t, { tracking: { turnId: turn, acceptedAt: now },
    pendingReturns: [{ turnId: turn, source: { operationId: 'real' }, acceptedAt: now }] }, [
    { id: turn, prompt: '真实任务', text: '执行失败', status: 'failed' }, ...localCommands
  ]);
  const { live, events } = await f.tick();
  assert.equal(live.unread.turnId, turn);
  assert.equal(live.outcome, 'failed');
  assert.deepEqual(events.map(e => [e.turnId, e.kind, e.source?.operationId]), [[turn, 'failed', undefined], [turn, 'failed', 'real']]);
});

test('讨论回复完成后，后台通知的 DNS 错误只保留提示，不产生失败或新回复', async t => {
  const work = { id: turn, status: 'completed', prompt: '评审', text: '评审结论' };
  const notification = { id: other, prompt: backgroundPrompt, status: 'failed', text: dnsError };
  const prior = { outcome: 'failed', unread: { kind: 'failed', turnId: other, at: now }, outcomeAt: now };
  const f = await cageSamples(t, prior, [work, notification]);
  for (let i = 0; i < 2; i++) {
    const { live, events } = await f.tick();
    assert.equal(live.state, 'idle');
    assert.equal(live.latestTurn.id, turn);
    assert.equal(live.outcome, 'completed');
    assert.equal(live.backgroundIssue, 'dns');
    assert.equal(live.unread, null);
    assert.deepEqual(events, []);
  }
  assert.equal(f.calls.filter(c => c.route !== api).length, 1);
  f.view.active = true;
  notification.status = 'running';
  assert.equal((await f.tick()).live.activeTurnId, other);
  f.view.active = false;
  notification.status = 'failed';
  const { live, events } = await f.tick();
  assert.equal(live.outcome, 'completed');
  assert.equal(live.backgroundIssue, 'dns');
  assert.deepEqual(events, []);
  f.view.revision++;
  f.view.turns.push({ ...work, id: 'later' });
  assert.equal((await f.tick()).live.backgroundIssue, undefined);
});

test('历史失败仅在发现后续有效回答时消除，本地命令和读取失败不能替代回复', async t => {
  const failed = { id: turn, status: 'completed', text: dnsError };
  const command = { id: 'mcp', status: 'completed', prompt: '<local-command-stdout>Reconnected</local-command-stdout>', text: '' };
  const f = await cageSamples(t, { outcome: 'failed', outcomeAt: now - 6 * 86400000 }, [failed, command]);
  f.view.unavailable = true;
  assert.equal((await f.tick()).live.outcome, 'failed');
  f.view.unavailable = false;
  assert.equal((await f.tick()).live.outcome, 'failed');
  f.view.turns.splice(1, 0, { id: other, status: 'completed', prompt: '核对', text: '已收到' });
  f.view.revision++;
  const { live, events } = await f.tick();
  assert.equal(live.outcome, 'completed');
  assert.equal(live.outcomeTurnId, other);
  assert.equal(live.outcomeAt, null);
  assert.equal(live.unread, null);
  assert.deepEqual(events, []);
});

test('派单与通知同时到达时按派单编号回执，真实失败不能被通知覆盖', async t => {
  for (const status of ['completed', 'failed']) {
    const f = await cageSamples(t, { tracking: { turnId: turn, acceptedAt: now },
      pendingReturns: [{ turnId: turn, source: { operationId: 'real' }, acceptedAt: now }] }, [
      { id: turn, prompt: '请核对 ' + backgroundPrompt, status, text: status === 'completed' ? '成功' : dnsError },
      { id: other, prompt: backgroundPrompt, status: 'failed', text: dnsError }
    ]);
    const { live, events } = await f.tick();
    assert.equal(live.outcome, status);
    assert.equal(live.tracking, null);
    assert.equal(live.unread.turnId, turn);
    assert.deepEqual(events.map(event => [event.turnId, event.kind]), [[turn, status], [turn, status]]);
    assert.equal(events[1].source.operationId, 'real');
    assert.equal((await f.tick()).live.outcome, status);
  }
});

test('后台通知仍可审批，只有通知的会话不伪造成已完成的正式任务', async t => {
  const notification = { id: other, prompt: backgroundPrompt, status: 'running', approval: { tool: 'Read' } };
  const f = await cageSamples(t, {}, [notification]);
  f.view.active = true;
  const waiting = await f.tick();
  assert.equal(waiting.live.state, 'waiting_approval');
  assert.equal(waiting.live.activeTurnId, other);
  f.view.active = false;
  delete notification.approval;
  notification.status = 'failed';
  const { live, events } = await f.tick();
  assert.equal(live.outcome, null);
  assert.equal(live.receipt, null);
  assert.equal(live.unread, null);
  assert.equal(live.backgroundIssue, 'failed');
  assert.deepEqual(events, []);
  const legacy = await cageSamples(t, { outcome: 'failed', unread: { kind: 'failed', turnId: other, at: now } }, [notification]);
  const refreshed = await legacy.tick();
  assert.equal(refreshed.live.outcome, null);
  assert.equal(refreshed.live.unread, null);
  assert.deepEqual(refreshed.events, []);
});

test('空闲的活终端只读摘要，派单后摘要滞后时仍跟踪该轮直到结束', async t => {
  let nativeTurn = 'queued';
  const f = await fixture(t, ({ route }) => route === api
    ? { sessions: [row(session, { running: true, active: false })] }
    : detail(session, { running: true, turns: [{ id: turn, status: nativeTurn }] }));
  const adapter = f.make();
  const idle = await adapter.sample();
  assert.deepEqual(f.calls.map(call => call.route), [api]);
  assert.equal(idle.sessions[0].state, 'idle');
  const initial = applySamples(initialSnapshot(undefined, [target]), [[target, idle]], now).state;
  assert.equal(initial.intervalMs, heartbeatMs.idle);

  const dispatched = recordDispatch(initial, { action: 'send', target, sessionId: session, turnId: turn }, now);
  const queued = await adapter.heartbeat({ previousSessions: dispatched.targets[target].sessions });
  assert.deepEqual(f.calls.slice(-2).map(call => call.route), [api, api + '/' + session]);
  assert.equal(queued.sessions[0].state, 'active');
  const tracking = applySamples(dispatched, [[target, queued]], now + 1).state;
  nativeTurn = 'completed';
  const completed = await adapter.heartbeat({ previousSessions: tracking.targets[target].sessions });
  const result = applySamples(tracking, [[target, completed]], now + 2);
  assert.equal(result.transitions[0].kind, 'completed');
  assert.equal(result.state.targets[target].sessions[0].tracking, null);
  const before = f.calls.length;
  await adapter.heartbeat({ previousSessions: result.state.targets[target].sessions });
  assert.deepEqual(f.calls.slice(before).map(call => call.route), [api]);
});

test('Cage 到达超时点先核实审批，原轮继续运行时不报超时', async t => {
  let approval = { tool: 'Bash' };
  const f = await fixture(t, ({ route }) => route === api ? { sessions: [row(session, { active: true })] }
    : detail(session, { active: true, turns: [{ id: turn, status: 'running', approval }] }));
  const adapter = f.make();
  const started = applySamples(initialSnapshot(undefined, [target]), [[target, await adapter.heartbeat()]], now).state;
  approval = null;
  f.clock(now + 900_000);
  const probe = await adapter.heartbeat({ previousSessions: started.targets[target].sessions });
  const next = applySamples(started, [[target, probe]], now + 900_000);
  assert.equal(next.state.targets[target].sessions[0].state, 'active');
  assert.equal(next.state.targets[target].sessions[0].unread, null);
  assert.deepEqual(next.transitions, []);
});

test('Cage 已超时的审批在同轮解除后，目录变化、低频复查和手动刷新都能恢复运行状态', async t => {
  let pending = true;
  let revision = 1;
  const f = await fixture(t, ({ route }) => route === api ? { sessions: [row(session, { active: true, revision })] }
    : detail(session, { active: true, turns: [{ id: turn, status: 'running', approval: pending ? { tool: 'Bash' } : null }] }));
  const adapter = f.make();
  const started = applySamples(initialSnapshot(undefined, [target]), [[target, await adapter.heartbeat()]], now).state;
  f.clock(now + 900_000);
  const expired = await adapter.heartbeat({ previousSessions: started.targets[target].sessions });
  const frozen = applySamples(started, [[target, expired]], now + 900_000).state;
  assert.equal(frozen.targets[target].sessions[0].approvalTimedOut, true);
  pending = false;
  const previousSessions = frozen.targets[target].sessions;
  async function checkRecovered(delay, options = {}) {
    f.clock(now + 900_000 + delay);
    const sample = await adapter.heartbeat({ previousSessions, ...options });
    const next = applySamples(frozen, [[target, sample]], now + 900_000 + delay);
    const [live] = next.state.targets[target].sessions;
    assert.equal(live.state, 'active');
    assert.equal(live.activeTurnId, turn);
    assert.equal(live.approval, undefined);
    assert.equal(live.approvalTimedOut, undefined);
    assert.equal(live.approvalSince, undefined);
    assert.equal(live.unread, null);
    assert.equal(next.state.intervalMs, heartbeatMs.active);
    assert.deepEqual(next.transitions, []);
  }
  await checkRecovered(1_000, { recheckApprovals: true });
  revision = 2;
  await checkRecovered(5_000);
  revision = 1;
  await checkRecovered(300_000);
});

test('Cage 超时后下一轮再次申请审批，重新计时并提醒新轮次', async t => {
  const f = await fixture(t, ({ route }) => route === api ? { sessions: [row(session, { active: true })] }
    : detail(session, { active: true, turns: [{ id: other, status: 'running', approval: { tool: 'Bash' } }] }));
  const state = initialSnapshot(undefined, [target]);
  const previousSessions = state.targets[target].sessions;
  previousSessions.push({ target, sessionId: session, state: 'waiting_approval', activeTurnId: turn,
    approval: { tool: 'Bash' }, approvalTimedOut: true, approvalSince: now - 990_000 });
  const sample = await f.make().heartbeat({ previousSessions });
  const next = applySamples(state, [[target, sample]], now);
  const [live] = next.state.targets[target].sessions;
  assert.equal(live.approvalSince, now);
  assert.equal(live.approvalTimedOut, undefined);
  assert.equal(live.unread.turnId, other);
  assert.deepEqual(next.transitions.map(event => [event.turnId, event.kind]), [[other, 'waiting_approval']]);
});

test('Cage 超时后一轮直接结束，仍核对原派单的最终回执', async t => {
  const f = await fixture(t, ({ route }) => route === api ? { sessions: [row()] }
    : detail(session, { turns: [{ id: turn, status: 'completed' }] }));
  const state = initialSnapshot(undefined, [target]);
  const source = { target: 'antigravity', sessionId: 'host', dispatchId: 'dispatch', returnEnabled: true };
  const previousSessions = state.targets[target].sessions;
  previousSessions.push({ target, sessionId: session, state: 'waiting_approval', activeTurnId: turn,
    approvalTimedOut: true, pendingReturns: [{ source, turnId: turn, workspacePath: workspace, acceptedAt: now }] });
  const sample = await f.make().heartbeat({ previousSessions });
  const next = applySamples(state, [[target, sample]], now);
  assert.deepEqual(next.transitions.map(event => [event.kind, event.turnId, event.source.dispatchId]),
    [['completed', turn, source.dispatchId]]);
});

test('Cage 审批超时提醒排队期间已解除，投递前跳过旧提醒', async t => {
  let pending = false;
  let sent = 0;
  const follow = createAutoRead({
    getPreference: () => ({}), updatePreference: async () => {},
    approvalPending: () => pending, sendCage: async () => { sent++; return { result: 'accepted' }; },
    max: 5, clock: () => now, timers: globalThis, paused: () => false
  });
  t.after(() => follow.stop());
  const event = { target, sessionId: session, workspacePath: workspace, turnId: turn, kind: 'approval_timeout',
    source: { target, sessionId: other, expectedWorkspace: workspace, dispatchId: 'dispatch' } };
  const job = { key: 'timeout', event, sessionKey: target + ':' + session, approval: true, deadline: now + 1000 };
  await follow.deliverCageReturn(job);
  assert.equal(sent, 0);
  pending = true;
  await follow.deliverCageReturn(job);
  assert.equal(sent, 1);
});

test('审批超时后处理完审批，终端保持打开时解除超时并恢复空闲', async t => {
  let active = true;
  const f = await fixture(t, ({ route }) => route === api ? { sessions: [row(session, { running: true, active })] }
    : detail(session, { running: true, active, turns: [{ id: turn, status: 'running', approval: { tool: 'Bash' } }] }));
  const adapter = f.make();
  const started = applySamples(initialSnapshot(undefined, [target]), [[target, await adapter.heartbeat()]], now).state;
  f.clock(now + 900_000);
  const expired = await adapter.heartbeat({ previousSessions: started.targets[target].sessions });
  const frozen = applySamples(started, [[target, expired]], now + 900_000).state;
  assert.equal(frozen.targets[target].sessions[0].approvalTimedOut, true);

  active = false;
  f.clock(now + 901_000);
  const before = f.calls.length;
  const recovered = await adapter.heartbeat({ previousSessions: frozen.targets[target].sessions });
  assert.deepEqual(f.calls.slice(before).map(call => call.route), [api]);
  const result = applySamples(frozen, [[target, recovered]], now + 901_000);
  const [live] = result.state.targets[target].sessions;
  assert.equal(live.state, 'idle');
  assert.equal(live.approvalTimedOut, undefined);
  assert.equal(live.approval, undefined);
  assert.equal(live.unread, null);
  assert.equal(live.receipt, null);
  assert.equal(result.state.intervalMs, heartbeatMs.idle);
  assert.deepEqual(result.transitions, []);
});

test('网页拒批产生的尾部中断记录归并回原派单轮次并触发已中断自动读取', async t => {
  let stage = 'waiting_approval';
  const dispatched = '5b646c4d-85b5-4d43-a086-79e1abcf8a3b';
  const marker = '048fda69-8f61-4b74-8894-24e539886261';
  const f = await fixture(t, ({ route }) => {
    const active = stage === 'waiting_approval';
    if (route === api) return { sessions: [row(session, { running: true, active })] };
    return detail(session, {
      running: true, active,
      turns: active
        ? [{ id: dispatched, prompt: '[来自 Agent指挥中心]\n执行受控命令', text: '', status: 'running',
          approval: { tool: 'Bash', preview: true } }]
        : [{ id: dispatched, prompt: '[来自 Agent指挥中心]\n执行受控命令', text: '', status: 'completed' },
          { id: marker, prompt: '[Request interrupted by user for tool use]', text: '', status: 'completed' }]
    });
  });
  const adapter = f.make();
  const dispatchedState = recordDispatch(initialSnapshot(undefined, [target]), {
    action: 'send', target, sessionId: session, workspacePath: workspace, mode: 'queue', turnId: dispatched
  }, now);
  const waiting = applySamples(dispatchedState, [[target, await adapter.heartbeat({ previousSessions: dispatchedState.targets[target].sessions })]], now + 1000).state;
  assert.equal(waiting.targets[target].sessions[0].state, 'waiting_approval');

  stage = 'denied';
  const after = applySamples(waiting, [[target, await adapter.heartbeat({ previousSessions: waiting.targets[target].sessions })]], now + 5000);
  const [live] = after.state.targets[target].sessions;
  assert.equal(live.state, 'idle');
  assert.deepEqual(live.latestTurn, { id: dispatched, status: 'interrupted' });
  assert.equal(live.tracking, null);
  assert.deepEqual(after.transitions.map(item => [item.kind, item.turnId]), [['interrupted', dispatched]]);

  const page = await adapter.read(session, { limit: 4 });
  assert.deepEqual(page.messages.map(item => [item.turnId, item.role, item.text]), [
    [dispatched, 'user', '[来自 Agent指挥中心]\n执行受控命令'],
    [dispatched, 'assistant', '[Request interrupted by user for tool use]']
  ]);
});
