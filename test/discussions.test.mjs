import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createToolInvoker } from '../src/mcp/server.mjs';
import { preflightFailure, BridgeError } from '../src/shared/errors.mjs';
import { createDiscussions, discussionSessionIndex, mentionedMembers } from '../src/sidecar/discussions.mjs';
import { startSidecar } from '../src/sidecar/server.mjs';
import { AntigravityAcp } from '../src/adapters/antigravity-acp.mjs';
import { nativeRpc } from '../src/shared/rpc.mjs';

const local = 'C:\\discussion-fixture';
const shared = '/home/fixture/work';
const members = [
  { name: '克小姐', target: 'cage-claude', role: 'host', workspacePath: shared },
  { name: '约翰', target: 'win-codex', role: 'lead', workspacePath: local, model: 'gpt-fixture', thinking: 'high' },
  { name: '小深', target: 'win-dsh', role: 'participant', workspacePath: local }
];
const owner = { target: 'cage-claude', sessionId: 'origin' };
const readyAnswer = 'READY {"model":"fixture-model","thinking":"high"}';
const initial = { action: 'create', requestId: 'create-fixture', title: '讨论测试', topic: '首轮议题', members };
const blob = { name: 'example.png', type: 'image/png', base64: 'aGVsbG8=' };

function fixture(roster = members) {
  const sessions = new Map();
  const calls = [];
  const current = target => [...sessions.values()].filter(row => row.target === target);
  function issue(target, session, operationId, prompt) {
    const id = 'turn-' + operationId;
    const row = sessions.get(session);
    row.state = 'active';
    row.latestTurn = { id, status: 'inProgress' };
    row.message = { role: 'user', turnId: id, operationId, text: prompt };
    return { result: 'accepted', turnId: id, operationId };
  }
  const adapters = Object.fromEntries(roster.map(({ target }) => [target, {
    verifyOrigin: async () => ({ sessionId: owner.sessionId, expectedWorkspace: shared }),
    async create({ workspacePath, operationId, prompt, model, thinking }) {
      const sessionId = target + '-room';
      sessions.set(sessionId, { target, sessionId, state: 'idle', workspacePath });
      calls.push({ kind: 'create', target, prompt, operationId, model, thinking });
      return { result: 'created', sessionId, workspacePath,
        promptDelivery: issue(target, sessionId, operationId, prompt) };
    },
    async send({ sessionId, operationId, prompt }) {
      calls.push({ kind: 'send', target, prompt, operationId });
      return issue(target, sessionId, operationId, prompt);
    },
    async status(id) { return sessions.get(id); },
    async read(id) {
      const row = sessions.get(id);
      return { messages: [row.message, ...(row.answer ? [row.answer] : [])] };
    },
    async heartbeat() { return { sessions: current(target), catalog: current(target) }; }
  }]));
  function finish(target, text) {
    const row = sessions.get(target + '-room');
    row.state = 'idle';
    row.latestTurn.status = 'completed';
    row.answer = { role: 'assistant', phase: 'final_answer', turnId: row.latestTurn.id, text };
  }
  adapters['101-codex'] = adapters['win-dsh'];
  return { adapters, finish, calls, sessions };
}

test('吉米尼连续审批跨过一小时和讨论室期限，仍能在原轮次审批并收录一次回复', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const target = 'win-antigravity';
  const { room, options } = discussionAtRound(1, [members[0], { target, name: '吉米尼', role: 'participant', workspacePath: local }]);
  const member = room.members[1];
  const { sessionId } = member;
  const turnId = 'e8-wait';
  const hour = 3600_000;
  member.status = 'thinking';
  member.job = { kind: 'initial', round: 1, stage: 'observe', operationId: turnId, turnId, through: 9, deadline: 24 * hour };
  let rpc, promptId;
  const approved = [];
  const adapter = options.adapters[target] = new AntigravityAcp({ catalog: () => null, open: async (_, event) => {
    rpc = nativeRpc(message => {
      if (message.method === 'session/new') rpc.receive({ id: message.id, result: { sessionId } });
      if (message.method === 'session/prompt') promptId = message.id;
    }, 12000, event);
    return { ...rpc, respond: id => approved.push(id) };
  } });
  const engine = createDiscussions({ ...options, previous: { rooms: [room] }, clock: () => Date.now() });
  await adapter.create({ workspacePath: local, operationId: turnId, prompt: '检查' });
  const question = id => rpc.receive({ method: 'session/request_permission', id, params: {
    sessionId, toolCall: { title: 'File fixture.md' }, options: [{ optionId: 'yes', name: 'Allow' }]
  } });
  question(17);
  question(18);
  const tick = async hours => {
    t.mock.timers.tick(hours * hour);
    await new Promise(resolve => setImmediate(resolve));
    await engine.tick();
    return (await engine.action({ action: 'read', roomId: room.id })).room.members[1];
  };
  assert.equal((await tick(0)).status, 'waiting_approval');
  assert.equal((await tick(3)).question.id, '17');
  assert.deepEqual(approved, []);
  assert.equal(await adapter.answerQuestion(sessionId, '17', 'yes'), true);
  assert.equal((await tick(25)).question.id, '18');
  assert.equal(await adapter.answerQuestion(sessionId, '18', 'yes'), true);
  assert.deepEqual(approved, [17, 18]);
  rpc.receive({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private-thought' }
  } } });
  const progress = (await tick(0)).progress;
  assert.equal(progress.tokens, undefined);
  assert.equal(progress.activity, 1);
  assert.ok(!JSON.stringify(progress).includes('private-thought'));
  rpc.receive({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '继续完成审稿' }
  } } });
  assert.equal((await tick(0)).progress.replyLength, 6);
  rpc.receive({ id: promptId, result: { stopReason: 'end_turn' } });
  assert.equal((await tick(0)).status, 'replied');
  assert.deepEqual(room.messages.map(row => row.content), ['继续完成审稿']);
  assert.equal(member.lostJob, null);
});

test('吉米尼原轮已中断，点名补充后以新编号在原会话恢复 Auto，旧步骤不算新进展', async () => {
  const target = 'win-antigravity';
  const { room, options } = discussionAtRound(1, [members[0], { target, name: '吉米尼', role: 'participant', workspacePath: local }]);
  const member = room.members[1];
  const { sessionId } = member;
  member.ready = { approvalMode: 'auto' };
  member.lostJob = { kind: 'initial', through: 9, round: 1, operationId: 'old', turnId: 'old', prompt: '原任务', recallAttempt: 2, reported: true };
  member.status = 'unanswered';
  const calls = [];
  const summary = () => ({ target, sessionId, state: 'unknown', workspacePath: local, cli: { runEvidence: 'unverified' } });
  const cli = { summary, inspect: (_, { operationId } = {}) => ({
    matched: !operationId || operationId === 'old', progressed: true, count: 14, row: summary(),
    latestTurn: { id: 'old', status: 'interrupted' }
  }) };
  const mode = currentValue => ({ configOptions: [{ id: 'mode', type: 'select', currentValue, options: [{ value: 'auto' }] }] });
  const adapter = options.adapters[target] = new AntigravityAcp({ catalog: () => null, cli, open: async () => ({
    load: true, async request(method, input) {
      calls.push([method, input]);
      if (method === 'session/load') return mode('default');
      if (method === 'session/set_config_option') return mode(input.value);
      return new Promise(() => {});
    }
  }) });
  const engine = createDiscussions({ ...options, previous: { rooms: [room] },
    dispatch: (m, job) => adapter.send({ sessionId: m.sessionId, expectedWorkspace: local, ...job, recall: true }) });
  await engine.action({ action: 'post', roomId: room.id, message: '@吉米尼 继续审稿，重点核对第四章' });
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.map(([method]) => method), ['session/load', 'session/set_config_option', 'session/prompt']);
  assert.equal(calls[1][1].value, 'auto');
  assert.equal(calls[2][1].sessionId, sessionId);
  assert.match(calls[2][1].prompt[0].text, /原任务[\s\S]*重点核对第四章/);
  assert.deepEqual(member.job.mentions, [10]);
  assert.notEqual(member.job.turnId, 'old');
  assert.equal((await adapter.status(sessionId)).state, 'pending_start');
});

test('讨论室只给看板显示本轮 ACP 审批，拒绝过期选项，处理后原轮次收录回复', async t => {
  const target = 'win-antigravity';
  const turnId = 'e8-approval-fixture';
  const sessionId = target + '-room';
  const { room, adapters } = discussionAtRound(10, [members[0], { target, name: '吉米尼', role: 'participant', workspacePath: local }, ...members.slice(1)]);
  const member = room.members[1];
  member.status = 'thinking';
  member.job = { kind: 'followup', stage: 'observe', round: 10, through: 9, operationId: turnId, turnId };
  const replies = [];
  let request, finish;
  const adapter = adapters[target] = new AntigravityAcp({ catalog: () => null, open: async (_, event) => {
    request = id => event({ method: 'session/request_permission', id, params: {
      sessionId, toolCall: { title: 'File fixture.md' },
      options: [{ optionId: 'yes', name: 'Allow' }, { optionId: 'session', name: '本会话允许' }, { optionId: 'no', name: 'Deny' }]
    } });
    return {
      close() {}, respond: (id, value) => replies.push([id, value.outcome.optionId]),
      async request(method) {
        if (method === 'session/new') return { sessionId };
        if (method === 'session/prompt') return new Promise(resolve => { finish = () => {
          event({ method: 'session/update', params: { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '本轮回复' }
          } } });
          resolve({ stopReason: 'end_turn' });
        }; });
      }
    };
  } });
  await adapter.create({ workspacePath: local, title: '测试', prompt: '检查', operationId: turnId });
  const directory = await mkdtemp(path.join(tmpdir(), 'discussion-approval-'));
  const saved = path.join(directory, 'discussions.json');
  await writeFile(saved, JSON.stringify({ rooms: [room] }));
  let tick;
  const app = await startSidecar({ mode: 'standalone', port: 0, directory, config: {}, adapters,
    timers: { setTimeout, clearTimeout, setInterval: callback => { tick = callback; }, clearInterval() {} },
    readAntigravity: () => null, readAgyQuota: async () => null, lookupRunning: () => [] });
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + app.port;
  const { token } = await fetch(url + '/api/dashboard-session').then(res => res.json());
  const post = (route, body) => fetch(url + route, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': token } });
  const read = async () => (await (await post('/api/discussions', { action: 'read', roomId: room.id })).json()).room;
  const input = { roomId: room.id, memberId: member.id, target, sessionId, turnId, questionId: '11', optionId: 'session' };
  const answer = fields => post('/api/answer', { ...input, ...fields }).then(response => response.status);
  assert.equal((await read()).members[1].status, 'thinking');
  request(11);
  await tick();
  const waiting = (await read()).members[1];
  assert.equal(waiting.status, 'waiting_approval');
  assert.equal(waiting.question.summary, 'File fixture.md');
  assert.deepEqual(waiting.question.options.map(option => option.id), ['yes', 'session', 'no']);
  assert.equal(waiting.question.nativeId, undefined);
  assert.equal(adapter.pendingQuestion(sessionId, { turnId, workspacePath: 'C:/different' }), undefined);
  assert.equal(adapter.pendingQuestion(sessionId, { turnId: 'other', workspacePath: local }), undefined);
  const engine = createDiscussions({ previous: { rooms: [room] }, adapters, save: async () => {} });
  const origin = { target: room.members[0].target, sessionId: room.members[0].sessionId };
  const view = await engine.action({ action: 'read', roomId: room.id, full: true }, origin);
  assert.equal(view.room.members[1].question, undefined);
  for (const mismatch of [{ roomId: 'other' }, { memberId: 'm0' }, { sessionId: 'old' }, { turnId: 'old' }, { optionId: 'fake' }]) {
    assert.equal(await answer(mismatch), 409);
  }
  assert.deepEqual(replies, []);
  assert.equal(await answer({}), 200);
  assert.equal(await answer({}), 409);
  assert.equal((await read()).members[1].status, 'thinking');
  request(12);
  assert.equal(await answer({}), 409);
  assert.equal(await answer({ questionId: '12', optionId: 'no' }), 200);
  assert.deepEqual(replies, [[11, 'session'], [12, 'no']]);
  finish();
  await delay(0);
  await tick();
  const result = await read();
  assert.equal(result.members[1].status, 'replied');
  assert.equal(result.members[1].question, undefined);
  assert.deepEqual(result.messages.map(entry => [entry.round, entry.content]), [[10, '本轮回复']]);
  assert.doesNotMatch(await readFile(saved, 'utf8'), /File fixture|waiting_approval/);
});

test('mention parsing excludes senders, recognizes Chinese punctuation and avoids email addresses', () => {
  const names = members.map((member, index) => ({ ...member, id: String(index) }));
  assert.deepEqual(mentionedMembers('请@约翰，foo@克小姐 @小深。', names, '2'), ['1']);
  assert.deepEqual(mentionedMembers('＠All', names, '1'), ['0', '2']);
  assert.deepEqual(mentionedMembers('- **@约翰**：补充一下\n- *＠小深*：核实', names, '0'), ['1', '2']);
  assert.deepEqual(mentionedMembers('**@All**，请确认', names, '1'), ['0', '2']);
  assert.deepEqual(mentionedMembers('请 @大肥鱼 看一下', [{ id: 'legacy', name: 'Windows-DSH', target: 'win-dsh' }]), ['legacy']);
});

test('就绪阶段可以召回尚未建会话的 DSH，并从 Codex 原生派单认领 READY', async () => {
  const native = fixture();
  const dsh = native.adapters['win-dsh'];
  const codex = native.adapters['win-codex'];
  const createDsh = dsh.create;
  const createCodex = codex.create;
  const dshAttempts = [];
  dsh.create = args => {
    dshAttempts.push(args.operationId);
    if (dshAttempts.length === 1) return preflightFailure(new BridgeError('NATIVE_TRANSPORT_LOST', 'offline'));
    return createDsh(args);
  };
  codex.create = async args => {
    const { promptDelivery, ...created } = await createCodex(args);
    return created;
  };
  codex.read = async id => ({ messages: [native.sessions.get(id).answer].filter(Boolean) });
  codex.findDispatches = async ({ sessionId, expectedWorkspace, operationIds }) => {
    const row = native.sessions.get(sessionId);
    assert.equal(expectedWorkspace, local);
    assert.deepEqual(operationIds, [row.message.operationId]);
    return { [row.message.operationId]: row.latestTurn.id };
  };
  const engine = createDiscussions({ directory: tmpdir(), adapters: native.adapters, save: async () => {},
    dispatch: (member, job) => native.adapters[member.target].send({ sessionId: member.sessionId, ...job }) });
  const { room } = await engine.action(initial);
  const read = () => engine.action({ action: 'read', roomId: room.id }).then(result => result.room);
  await engine.tick();
  const disconnected = (await read()).members[2];
  assert.equal(disconnected.sessionId, undefined);
  assert.equal(disconnected.recallAvailable, true);
  native.finish('cage-claude', readyAnswer);
  native.finish('win-codex', readyAnswer);
  await engine.tick();
  assert.equal((await read()).members[1].ready.model, 'fixture-model');
  await engine.action({ action: 'recall', roomId: room.id, memberId: disconnected.id });
  await assert.rejects(engine.action({ action: 'recall', roomId: room.id, memberId: disconnected.id }), /没有可召回/);
  await engine.tick();
  assert.equal(dshAttempts.length, 2);
  assert.equal(dshAttempts[0], dshAttempts[1]);
  native.finish('win-dsh', readyAnswer);
  await engine.tick();
  assert.equal((await read()).members[2].ready.model, 'fixture-model');
  await engine.close();
});

test('就绪卡使用本轮 Cage 实测模型和强度，后续轮次与旧版回执不会覆盖', async () => {
  const native = fixture();
  const cage = native.adapters['cage-claude'];
  const read = cage.read;
  cage.read = async (id, options) => {
    const page = await read(id);
    if (options.includeTurnRuntime) page.messages.at(-1).runtime = { model: 'claude-sonnet-5-6', thinking: 'xhigh' };
    return page;
  };
  const engine = createDiscussions({ directory: tmpdir(), adapters: native.adapters, save: async () => {} });
  const { room } = await engine.action(initial);
  await engine.tick();
  native.finish('cage-claude', 'READY {"model":"claude-opus-5-5","thinking":"未报告"}');
  const session = native.sessions.get('cage-claude-room');
  session.latestTurn = { id: 'later', status: 'completed' };
  session.runtime = { thinking: 'low' };
  await engine.tick();
  const view = await engine.action({ action: 'read', roomId: room.id });
  assert.deepEqual(view.room.members[0].ready, { model: 'claude-sonnet-5-6', thinking: 'xhigh' });
  await engine.close();
});

test('主持人单独执行前置任务，受阻重试，重启后按设置自动或手动分享报告', async () => {
  for (const reviewPreparation of [true, false]) {
    const native = fixture();
    let saved;
    const options = { directory: tmpdir(), adapters: native.adapters, save: async data => { saved = structuredClone(data); },
      dispatch: (member, job) => native.adapters[member.target].send({ sessionId: member.sessionId, ...job }) };
    let engine = createDiscussions(options);
    await assert.rejects(engine.action({ ...initial, reviewPreparation: true }), /前置任务/);
    const task = '先读取指定的 AGY 会话 abc，核实现有改动';
    const { room } = await engine.action({ ...initial, preparationTask: task, ...(!reviewPreparation && { reviewPreparation }) });
    const act = (action, viewer) => engine.action({ roomId: room.id, action }, viewer);
    await engine.tick();
    for (const member of members) native.finish(member.target, readyAnswer);
    await engine.tick();
    await engine.tick();
    native.finish('cage-claude', 'READY');
    await engine.tick();
    await act('confirm-ready');
    await engine.tick();
    assert.equal(native.calls.length, 5);
    assert.equal(native.calls.at(-1).target, 'cage-claude');
    assert.ok(native.calls.at(-1).prompt.includes(task));
    native.finish('cage-claude', '[前置受阻] 会话不可读');
    if (!reviewPreparation) {
      const reply = native.sessions.get('cage-claude-room').answer;
      reply.text = '前置报告未读取完整';
      reply.truncated = true;
    }
    await engine.tick();
    await engine.tick();
    assert.equal(native.calls.length, 5);
    assert.match((await act('read')).room.members.find(m => m.role === 'host').error, reviewPreparation ? /会话不可读/ : /截断/);
    assert.equal((await act('read', { target: 'win-dsh', sessionId: 'win-dsh-room' })).room.members.find(m => m.role === 'host').error, '主持人前置任务受阻');
    await assert.rejects(act('confirm-preparation'));
    await act('retry-preparation');
    await engine.tick();
    assert.equal(native.calls.length, 6);
    native.finish('cage-claude', '原始报告：已有实现及核对依据');
    await engine.tick();
    await engine.close();
    engine = createDiscussions({ ...options, previous: saved });
    if (reviewPreparation) {
      await engine.tick();
      assert.equal(native.calls.length, 6);
      const participant = { target: 'win-dsh', sessionId: 'win-dsh-room' };
      const view = (await act('read', participant)).room;
      assert.equal(view.preparation, undefined);
      assert.equal(view.preparationReport, undefined);
      await assert.rejects(act('confirm-preparation', participant));
      await act('confirm-preparation');
    }
    await engine.tick();
    await assert.rejects(act('confirm-preparation'));
    assert.equal(native.calls.length, 9);
    assert.ok(native.calls.slice(6).every(c => c.prompt.includes('原始报告') && c.prompt.includes('第 1 轮') && !c.prompt.includes(task)));
    assert.equal(saved.rooms[0].round, 1);
    assert.equal(saved.rooms[0].messages.length, 1);
    assert.equal(saved.rooms[0].preparation.shared, true);
    await engine.close();
  }
});

test('discussion isolates round one, resumes durable member turns and closes with minutes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'e8-discussion-'));
  const native = fixture();
  let saved;
  const options = { directory, config: { attachmentDirectory: directory, attachmentPaths: {
    'cage-claude': '/shared/cage'
  } }, adapters: native.adapters, save: async state => { saved = state; },
  dispatch: (member, job) => native.adapters[member.target].send({ sessionId: member.sessionId, ...job }) };
  let engine = createDiscussions(options);
  const create = await engine.action({ ...initial, attachments: [blob], maxRounds: 3 });
  const roomId = create.room.id;
  const view = async viewer => (await engine.action({ action: 'read', roomId }, viewer)).room;
  const retry = await engine.action(initial);
  assert.equal(retry.room.id, roomId);
  await engine.tick();
  assert.equal(native.calls.length, 3);
  assert.ok(native.calls.every(call => /只确认实际使用/.test(call.prompt) && !call.prompt.includes('首轮议题')));
  assert.equal(native.calls.find(call => call.target === 'win-codex').thinking, 'high');
  for (const member of members) native.finish(member.target, readyAnswer);
  await engine.tick();
  await engine.tick();
  native.finish('cage-claude', 'READY');
  await engine.tick();
  assert.equal((await view()).phase, 'approve');
  assert.match((await view()).messages[0].content, /fixture-model/);
  await engine.tick();
  assert.equal(native.calls.length, 4);
  await engine.action({ action: 'confirm-ready', roomId });
  await engine.tick();
  assert.ok(native.calls.slice(4).every(call => call.prompt.includes('首轮议题') && !call.prompt.includes('其他方答案')));
  assert.match(native.calls.find(call => call.target === 'cage-claude' && call.prompt.includes('首轮议题')).prompt, /经 ssh wsl 读取：\/shared\/cage/);
  native.finish('cage-claude', '其他方答案');
  await engine.tick();
  const participant = { target: 'win-dsh', sessionId: 'win-dsh-room' };
  assert.ok((await view(participant)).messages.every(message => !message.content.includes('其他方答案')));
  await assert.rejects(view({ target: 'cage-claude', sessionId: 'unrelated' }), /没有权限/);
  await engine.action({ action: 'pause', roomId });
  native.finish('win-codex', '约翰的独立答复');
  native.finish('win-dsh', '小深的独立答复');
  await engine.tick();
  assert.equal((await view()).messages.filter(message => message.round === 1).length, 1);
  await engine.close();
  engine = createDiscussions({ ...options, previous: saved });
  await engine.action({ action: 'resume', roomId });
  await engine.tick();
  assert.equal(native.calls.length, 7);
  await engine.tick();
  assert.deepEqual(native.calls.slice(7).map(call => call.target), ['cage-claude', 'win-codex']);
  native.finish('cage-claude', '请@小深 补充反例');
  native.finish('win-codex', '[无需补充]');
  await engine.tick();
  await engine.tick();
  assert.equal(native.calls.at(-1).target, 'win-dsh');
  assert.match(native.calls.at(-1).prompt, /第 3 轮/);
  native.finish('win-dsh', '没有反例');
  await engine.tick();
  await engine.tick();
  await engine.tick();
  assert.match(native.calls.at(-1).prompt, /讨论已收尾/);
  assert.match(native.calls.at(-1).prompt, /负责人 \| 任务内容 \| 交付物 \| 验收标准/);
  native.finish('cage-claude', '## 共识\n可以实行。\n## 已确认任务\n- 约翰：补测试\n## 待老板拍板\n- 小深：上线');
  await engine.tick();
  await engine.tick();
  const final = await view();
  assert.equal(final.state, 'finished');
  assert.deepEqual(final.tasks, [{ memberId: final.members[1].id, owner: '约翰', prompt: '补测试' }]);
  assert.equal((await view(participant)).tasks, undefined);
  assert.match(await readFile(final.summaryPath, 'utf8'), /首轮议题[\s\S]*可以实行/);
  assert.equal((await engine.action({ action: 'read', roomId, full: true }, participant)).room.messages.length, 6);
  await engine.close();
});

test('发起人、跨房间复用和手动拉入的会话优先保留，重邀前的专用会话仍可归类', () => {
  const make = sessionId => ({ ...members[1], sessionId });
  const rooms = [
    { id: 'first', state: 'running', members: ['origin', 'manual', 'shared', 'error'].map(make),
      replacedSessions: [make('replaced')] },
    { id: 'second', owner: make('origin'), members: [{ ...make('manual'), existing: true }, make('shared')] }
  ];
  rooms[0].members[3].lostJob = { kind: 'ready' };
  const index = discussionSessionIndex(rooms);
  assert.deepEqual([...index.keys()], ['win-codex:error', 'win-codex:replaced']);
  assert.equal(index.get('win-codex:error').attention, true);
});

test('新讨论默认分组，Cage 收到分组标题，隐藏模式不加入分组', async () => {
  for (const mode of ['grouped', 'hidden']) {
    const { adapters } = fixture();
    const cage = adapters['cage-claude'];
    let launch, saved;
    cage.createDiscussion = async input => {
      launch = input;
      return { ...await cage.create(input), sidebar: input.discussionTitle ? 'cage-grouped' : 'cage-hidden' };
    };
    const engine = createDiscussions({ adapters, directory: tmpdir(), save: async data => { saved = data; } });
    await assert.rejects(engine.action({ ...initial, sessionMode: 'typo' }), /显示方式/);
    const { room } = await engine.action({ ...initial, ...(mode === 'hidden' && { sessionMode: mode }) });
    assert.equal(room.sessionMode, mode);
    await engine.tick();
    assert.equal(launch.discussionTitle, mode === 'grouped' ? room.title : undefined);
    if (mode === 'hidden') {
      assert.equal(saved.rooms[0].members[1].sessionId, undefined);
      assert.match(saved.rooms[0].members[1].error, /未创建桌面会话/);
    }
    const index = discussionSessionIndex(saved.rooms);
    assert.equal(index.size, mode === 'grouped' ? 3 : 2);
    for (const entry of index.values()) assert.equal(Boolean(entry.grouped), mode === 'grouped');
    await engine.close();
  }
});

test('Cage 讨论收尾只收起本房间专用会话，接管后留在日常列表', async () => {
  for (const [mode, takeOver] of [['grouped', true], ['grouped', false], ['hidden', false]]) {
    const { room, adapters, options } = discussionAtRound(3);
    room.sessionMode = mode;
    room.conclusionDirectory = await mkdtemp(path.join(tmpdir(), 'e8-cage-'));
    const host = room.members[0];
    host.sidebar = 'cage-' + mode;
    host.discussionTurnId = 'summary-turn';
    const archived = [];
    adapters['cage-claude'].showDiscussion = async () => true;
    adapters['cage-claude'].archiveDiscussion = async (args, verify) => {
      archived.push([args.turnId, verify()]);
      return true;
    };
    const engine = createDiscussions({ ...options, previous: { rooms: [room] } });
    const show = () => engine.action({ action: 'show-session', roomId: room.id,
      memberId: host.id, expectedSessionId: host.sessionId });
    if (takeOver) await show();
    room.state = 'closing';
    room.summary = '结论';
    await engine.tick();
    assert.deepEqual(archived, takeOver ? [] : [['summary-turn', true]]);
    if (!takeOver) await show();
    assert.equal(host.sidebar, 'cage-visible');
    assert.equal(discussionSessionIndex([room]).has('cage-claude:' + host.sessionId), false);
    await engine.close();
  }
});

test('Cage 名额已满后补建复用首次创建编号，不收起同一会话', async () => {
  const native = fixture();
  const cage = native.adapters['cage-claude'];
  const attempts = [];
  const archived = [];
  cage.createDiscussion = async input => {
    attempts.push(input.operationId);
    if (attempts.length === 1) return { result: 'unknown', reason: 'cage_terminal_limit' };
    return { ...await cage.create(input), sidebar: 'cage-grouped' };
  };
  cage.archiveDiscussion = async args => { archived.push(args); return true; };
  let saved;
  const engine = createDiscussions({ adapters: native.adapters, directory: tmpdir(), save: async data => { saved = data; } });
  const { room } = await engine.action(initial);
  await engine.tick();
  const host = saved.rooms[0].members[0];
  assert.equal(host.error, 'cage_terminal_limit');
  await engine.action({ action: 'recall', roomId: room.id, memberId: host.id });
  await engine.tick();
  native.finish('cage-claude', readyAnswer);
  await engine.tick();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(saved.rooms[0].members[0].status, 'ready');
  assert.equal(saved.rooms[0].replacedSessions, undefined);
  assert.deepEqual(archived, []);
  await engine.close();
});

test('Cage 换新会话等回复后才收起旧专用终端，保留接管和无轮次证据的会话', async () => {
  for (const takenOver of [true, false]) {
    const { room, adapters, engine, finish } = discussionAtRound(3);
    room.sessionMode = 'hidden';
    const host = room.members[0];
    Object.assign(host, { sessionId: 'old-cage', status: 'unanswered', sidebar: 'cage-hidden', takenOver,
      lostJob: { kind: 'followup', role: 'host', round: 3, through: 9, stage: 'observe',
        turnId: 'old-turn', operationId: 'old-operation', prompt: '原问题' } });
    room.replacedSessions = [{ memberId: host.id, sessionId: 'legacy', target: host.target, workspacePath: shared }];
    const archived = [];
    const cage = adapters['cage-claude'];
    cage.createDiscussion = async input => ({ ...await cage.create(input), sidebar: 'cage-hidden' });
    cage.archiveDiscussion = async (args, verify) => {
      archived.push([args.sessionId, args.turnId, verify()]);
      return true;
    };
    await engine.action({ action: 'reinvite', roomId: room.id, memberId: host.id });
    await engine.tick();
    assert.deepEqual(archived, []);
    finish('cage-claude', '已接手');
    await engine.tick();
    assert.equal(host.sessionId, 'cage-claude-room');
    assert.ok(host.discussionTurnId);
    assert.deepEqual(archived, takenOver ? [] : [['old-cage', 'old-turn', true]]);
    await engine.close();
  }
});

test('用户在讨论轮次之间发过消息，最后一轮由讨论室发送也不能自动归档', async () => {
  const { room, options, adapters, finish } = discussionAtRound(3);
  room.sessionMode = 'grouped';
  room.conclusionDirectory = await mkdtemp(path.join(tmpdir(), 'e8-group-'));
  const member = room.members[1];
  member.sectionId = 'section';
  member.discussionTurnId = 'prior';
  member.job = { kind: 'followup', stage: 'ready', round: 3, operationId: 'next', prompt: '补充', through: 9 };
  const dispatch = options.dispatch;
  let attempts = 0;
  adapters['win-codex'].archiveDiscussion = async () => { attempts++; return true; };
  const engine = createDiscussions({ ...options, previous: { rooms: [room] },
    dispatch: async (...args) => ({ ...await dispatch(...args), beforeTurnId: 'manual-turn' }) });
  await engine.tick();
  finish('win-codex', '已确认');
  await engine.tick();
  assert.equal(member.discussionTurnId, 'turn-next');
  room.state = 'closing';
  room.summary = '确认';
  await engine.tick();
  assert.equal(room.state, 'finished');
  assert.equal(attempts, 0);
  assert.equal(discussionSessionIndex([room]).get('win-codex:' + member.sessionId).attention, true);
  await engine.close();
});

test('讨论室专用会话创建时分组，重启后先保存纪要，仅归档未被接手的会话', async () => {
  for (const keep of [false, true]) {
    const { room, options, finish, adapters } = discussionAtRound(3);
    room.conclusionDirectory = await mkdtemp(path.join(tmpdir(), 'e8-group-'));
    const member = room.members[1];
    member.sessionId = undefined;
    member.job = { kind: 'initial', stage: 'ready', round: 3, operationId: 'op', prompt: '问题', through: 9 };
    let saved;
    options.save = async state => { saved = structuredClone(state); };
    const grouped = [], archived = [];
    room.sessionMode = 'grouped';
    adapters['win-codex'].backgroundDiscussion = { begin() { throw Error('不应创建后台会话'); }, close() {} };
    adapters['win-codex'].groupDiscussion = async input => { grouped.push(input); return 'section'; };
    adapters['win-codex'].archiveDiscussion = async (input, check) => {
      archived.push({ ...input, eligible: check(), state: saved.rooms[0].state });
      return true;
    };
    const engine = createDiscussions({ ...options, previous: { rooms: [room] } });
    await engine.tick();
    assert.deepEqual(grouped, [{ sessionId: 'win-codex-room', workspacePath: local }]);
    finish('win-codex', '已确认');
    await engine.tick();
    await engine.close();
    const restored = saved.rooms[0];
    restored.state = 'closing';
    restored.summary = '已完成讨论';
    const resumed = createDiscussions({ ...options, previous: saved, keepNative: () => keep });
    await resumed.tick();
    assert.equal(restored.state, 'finished');
    assert.deepEqual(archived, keep ? [] : [{ sessionId: 'win-codex-room', workspacePath: local,
      sectionId: 'section', turnId: 'turn-op', eligible: true, state: 'finished' }]);
    await resumed.close();
  }
});

test('独立主持人回传给发起方，接收方可以单独修改或解除，移交和隐藏不改回传目标', async () => {
  const { adapters, sessions } = fixture();
  const engine = createDiscussions({ adapters, directory: tmpdir(), save: async () => {} });
  const viewer = { ...owner, expectedWorkspace: shared };
  const main = { target: 'win-codex', sessionId: 'recipient', workspacePath: local, title: '主对话' };
  sessions.set(main.sessionId, { ...main, state: 'active' });
  const create = async (requestId, fields, source) => (await engine.action({ ...initial, requestId, ...fields }, source)).room;
  const first = await create('one', {}, viewer);
  const second = await create('two', {}, viewer);
  assert.notEqual(first.id, second.id);
  assert.equal(first.members[0].existing, undefined);
  await assert.rejects(create('forbidden', { recipient: main }, viewer), { status: 400 });
  await assert.rejects(create('wrong', { recipient: { ...main, workspacePath: 'C:/wrong' } }), { status: 400 });
  const read = async roomId => (await engine.action({ action: 'read', roomId })).room;
  assert.equal((await read(first.id)).recipient.sessionId, owner.sessionId);
  const roomId = second.id;
  await engine.action({ action: 'configure', roomId, settingsVersion: 0, recipient: main });
  const [host, next] = second.members;
  await engine.action({ action: 'configure', roomId, settingsVersion: 1, roles: { [host.id]: 'lead', [next.id]: 'host' } });
  await engine.action({ action: 'visibility', roomId, hidden: true });
  assert.equal((await read(roomId)).hidden, true);
  assert.deepEqual((await read(roomId)).recipient, main);
  assert.equal((await read(first.id)).recipient.sessionId, owner.sessionId);
  assert.equal((await engine.action({ action: 'read', roomId }, viewer)).room.recipient, undefined);
  await engine.action({ action: 'visibility', roomId, hidden: false });
  await engine.action({ action: 'configure', roomId, settingsVersion: 2, recipient: null });
  assert.equal((await read(roomId)).recipient, null);
  assert.equal((await read(roomId)).hidden, false);
  await engine.close();
});

test('结论回传失败可手动重试一次，回执不明不再重发，续会不改原房间', async () => {
  const { room, options } = discussionAtRound(3);
  room.conclusionDirectory = await mkdtemp(path.join(tmpdir(), 'e8-delivery-'));
  room.recipient = { target: 'win-codex', sessionId: 'main', workspacePath: local };
  room.state = 'closing';
  room.summary = '最终结论';
  const sent = [];
  const engine = createDiscussions({ ...options, previous: { rooms: [room] }, sendSummary: async value => {
    sent.push(value.delivery.operationId);
    return { result: sent.length === 1 ? 'not_sent' : 'unknown' };
  } });
  await engine.tick();
  assert.equal(room.delivery.status, 'failed');
  const retry = { action: 'retry-summary', roomId: room.id, operationId: sent[0] };
  await engine.action(retry);
  await assert.rejects(engine.action(retry), { status: 409 });
  await engine.tick();
  assert.equal(room.delivery.status, 'unknown');
  await assert.rejects(engine.action({ ...retry, operationId: sent[1] }), { status: 409 });
  await engine.tick();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0], sent[1]);
  const next = await engine.action({ ...initial, continuedFrom: room.id });
  assert.notEqual(next.room.id, room.id);
  assert.equal(next.room.continuedFrom, room.id);
  assert.equal(room.summary, '最终结论');
  assert.equal(room.state, 'finished');
  await engine.close();
});

test('已隐藏讨论中的本轮原生审批仍会提醒，恢复运行后提示消失', async () => {
  const { room, engine, sessions } = discussionAtRound(2);
  const member = room.members[1];
  member.job = { kind: 'initial', stage: 'observe', turnId: 'turn2', operationId: 'test', round: 2, through: 9 };
  member.status = 'thinking';
  room.hidden = true;
  const row = sessions.get(member.sessionId);
  row.state = 'waiting_approval';
  row.latestTurn = { id: 'turn2', status: 'inProgress' };
  await engine.tick();
  const list = async () => (await engine.action({ action: 'list' })).rooms[0];
  assert.equal((await list()).hidden, true);
  assert.equal((await list()).approval, true);
  row.state = 'active';
  await engine.tick();
  assert.equal((await list()).approval, false);
  await engine.close();
});

function discussionAtRound(round, roster = members) {
  const native = fixture(roster);
  const room = { id: 'mentions', title: '点名追问', state: 'running', phase: 'discussion',
    round, sentRound: round, maxRounds: 20, maxMessages: 60, sequence: 9, eventSequence: 9, messages: [],
    members: roster.map((member, index) => {
      const sessionId = member.target + '-room';
      native.sessions.set(sessionId, { sessionId, workspacePath: member.workspacePath, state: 'idle' });
      return { ...member, id: 'm' + index, sessionId, seen: 9, status: 'replied' };
    }) };
  const options = { adapters: native.adapters, directory: tmpdir(), save: async () => {},
    dispatch: (member, job) => native.adapters[member.target].send({ sessionId: member.sessionId, ...job }) };
  return { ...native, room, engine: createDiscussions({ ...options, previous: { rooms: [room] } }), options };
}

test('进度只跟踪本次任务，区分未更新和采样中断，不写入房间或向其他成员转发', async () => {
  const { room, options, sessions } = discussionAtRound(4);
  let now = 100;
  const engine = createDiscussions({ ...options, previous: { rooms: [room] }, clock: () => now });
  const member = room.members[1];
  member.status = 'thinking';
  member.job = { stage: 'observe', kind: 'followup', turnId: 'active', round: 4, operationId: 'running' };
  const row = sessions.get(member.sessionId);
  Object.assign(row, { state: 'active', latestTurn: { id: 'active', status: 'inProgress' }, runtime: { tokens: 234 } });
  const read = async viewer => (await engine.action({ action: 'read', roomId: room.id }, viewer)).room.members[1].progress;
  await engine.tick();
  assert.equal((await read()).tokens, 234);
  assert.equal(await read(room.members[0]), undefined);
  assert.ok(!JSON.stringify(room).includes('quietSeconds'));
  now += 31000;
  assert.equal((await read()).stale, true);
  await engine.tick();
  assert.equal((await read()).quietSeconds, 31);
  assert.equal((await read()).elapsedSeconds, 31);
  assert.equal((await read()).stale, false);
  row.runtime.activity = 23;
  await engine.tick();
  assert.equal((await read()).quietSeconds, 0);
  assert.equal((await read()).activity, 23);
  assert.equal((await read()).tokens, 234);
  now += 5000;
  await engine.tick();
  assert.equal((await read()).quietSeconds, 5);
  assert.equal((await read()).elapsedSeconds, 36);
  row.runtime.tokens++;
  await engine.tick();
  assert.equal((await read()).quietSeconds, 0);
  member.job = { ...member.job, turnId: 'next' };
  assert.equal(await read(), undefined);
  await engine.close();
});

test('老板在末行只点名主持人，两位主力旁听，主持人中途发言和最终回复都不能再叫人', async () => {
  const { room, engine, calls, finish, options } = discussionAtRound(11, [
    { ...members[1], role: 'host' }, { target: 'win-antigravity', name: '吉米尼', role: 'lead', workspacePath: local },
    { ...members[0], role: 'lead' }
  ]);
  const [host, gemini, claude] = room.members;
  const roomId = room.id;
  room.sequence = 37;
  room.eventSequence = 35;
  const message = 'session-fixture\n\n请用新会话验证，避免记忆污染\n@约翰';
  await engine.action({ action: 'post', roomId, message });
  await engine.tick();
  assert.deepEqual(calls.map(call => call.target), [host.target]);
  assert.ok(calls[0].prompt.includes(message));
  assert.deepEqual(host.job.mentions, [38]);
  const view = (await engine.action({ action: 'read', roomId })).room;
  assert.deepEqual(view.directedRounds[12], [host.id]);
  assert.deepEqual(view.members.map(m => m.status), ['thinking', 'listening', 'listening']);
  assert.equal(gemini.seen, 9);
  assert.equal(claude.seen, 9);
  const restored = createDiscussions({ ...options, previous: structuredClone({ rooms: [room] }) });
  await restored.action({ action: 'post', roomId, message: '提及 @克小姐 的意见' }, host);
  await restored.tick();
  finish(host.target, '@All 已核实，谢谢 @吉米尼');
  await restored.tick();
  await restored.tick();
  assert.equal(calls.length, 1);
  const done = (await restored.action({ action: 'read', roomId })).room;
  assert.equal(done.waitingForInput, true);
  assert.equal(done.round, 12);
  assert.deepEqual(done.messages.map(row => row.to), [[host.id], [], []]);
  assert.match(done.messages.at(-1).content, /谢谢 @吉米尼/);
  await restored.action({ action: 'post', roomId, message: '大家继续讨论' });
  await restored.tick();
  assert.deepEqual(calls.slice(1).map(call => call.target), room.members.map(m => m.target));
  assert.ok(calls.slice(2).every(call => call.prompt.includes('大家继续讨论') && !call.prompt.includes('session-fixture')));
  await restored.close();
});

test('老板只点名部分成员，回复中的点名、无补充和消息累计均不唤醒主持人', async () => {
  const { room, engine, calls, finish } = discussionAtRound(6);
  const [host, lead, participant] = room.members;
  const post = message => engine.action({ action: 'post', roomId: room.id, message });
  await post('请先各自看一下');
  await post('@约翰 ＠小深 请核对');
  await engine.tick();
  assert.deepEqual(calls.map(call => call.target), [lead.target, participant.target]);
  finish(lead.target, '@克小姐 @All 已核对');
  finish(participant.target, '[无需补充]');
  await engine.tick();
  await engine.tick();
  assert.equal(calls.length, 2);
  assert.equal(room.messages.at(-1).content, '无补充（回应 #11）');
  assert.equal(host.job, undefined);
  await post('@All 恢复全员讨论');
  await engine.tick();
  assert.deepEqual(calls.slice(2).map(call => call.target), room.members.map(m => m.target));
  assert.match(calls[2].prompt, /恢复全员讨论/);
  assert.doesNotMatch(calls[2].prompt, /已核对/);
  await engine.close();
});

test('成员忙时收到连续点名，分别保留待答问题，回复不会再次通知其他人', async () => {
  const { room, engine, calls, finish } = discussionAtRound(6);
  const [host, lead, other] = room.members;
  const post = message => engine.action({ action: 'post', roomId: room.id, message });
  await post('请先处理第一件事\n@约翰');
  await engine.tick();
  await post('补充说明\n@约翰');
  await post('@小深 请独立复核');
  await engine.tick();
  assert.deepEqual(calls.map(c => c.target), [lead.target, other.target]);
  assert.deepEqual(room.directedRounds[7], [lead.id, other.id]);
  finish(lead.target, '完成，@克小姐 请留意');
  finish(other.target, '无补充');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.map(c => c.target), [lead.target, other.target, lead.target]);
  assert.match(calls[2].prompt, /补充说明/);
  assert.doesNotMatch(calls[2].prompt, /第一件事|独立复核/);
  assert.deepEqual(room.directedRounds[8], [lead.id]);
  assert.ok(!host.job);
  await engine.close();
});

test('确认模型前的点名不会被独立作答当作已读，首轮结束后只送达一次', async () => {
  const { adapters, calls, finish } = fixture();
  const engine = createDiscussions({ directory: tmpdir(), adapters, save: async () => {},
    dispatch: (member, job) => adapters[member.target].send({ sessionId: member.sessionId, ...job }) });
  const { room: { id: roomId } } = await engine.action(initial);
  await engine.tick();
  for (const member of members) finish(member.target, readyAnswer);
  await engine.tick();
  await engine.tick();
  finish('cage-claude', 'READY');
  await engine.tick();
  await engine.action({ action: 'post', roomId, message: '请单独复核\n@小深' });
  await engine.action({ action: 'confirm-ready', roomId });
  await engine.tick();
  assert.ok(calls.every(call => !call.prompt.includes('请单独复核')));
  for (const member of members) finish(member.target, '独立观点');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.slice(7).map(call => call.target), ['win-dsh']);
  assert.match(calls.at(-1).prompt, /请单独复核/);
  finish('win-dsh', '已复核');
  await engine.tick();
  await engine.tick();
  assert.equal(calls.length, 8);
  await engine.close();
});

test('首轮独立作答期间老板点名，等全员交卷后只派给指定成员，迟到的回复不扩大范围', async () => {
  const { room, engine, calls, finish, adapters } = discussionAtRound(1);
  const [host, lead, other] = room.members;
  for (const member of room.members) {
    const result = await adapters[member.target].send({ sessionId: member.sessionId, operationId: member.id, prompt: '独立作答' });
    member.job = { ...result, kind: 'initial', stage: 'observe', round: 1, through: 9 };
  }
  await engine.action({ action: 'post', roomId: room.id, message: '只有你复核\n@小深' });
  finish(host.target, '@约翰 之前的建议已看到');
  finish(lead.target, '独立答复');
  await engine.tick();
  await engine.tick();
  assert.equal(calls.length, 3);
  finish(other.target, '答复首轮');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.slice(3).map(c => c.target), [other.target]);
  assert.match(calls[3].prompt, /第 2 轮[\s\S]*只有你复核/);
  await engine.close();
});

test('成员卡只认本轮发言，未点名的口头收尾保持开放，明确点名后继续讨论', async () => {
  const { room, engine, calls, finish } = discussionAtRound(4, [
    members[0], { ...members[1], role: 'participant' }, members[2]
  ]);
  const [host, john, other] = room.members;
  const read = async () => (await engine.action({ action: 'read', roomId: room.id })).room;
  const list = async () => (await engine.action({ action: 'list' })).rooms[0];
  const statuses = async () => (await read()).members.map(m => m.status);
  room.messages.push(
    { author: john.id, round: 3, sequence: 8, content: '同意', to: [] },
    { author: other.id, round: 3, sequence: 9, content: '同意', to: [] }
  );
  await engine.action({ action: 'post', roomId: room.id, message: '两位回复无补充即可，讨论到此结束。' }, host);
  await engine.tick();
  assert.equal(calls.length, 0);
  assert.equal((await read()).state, 'running');
  assert.equal((await read()).waitingForInput, true);
  assert.equal((await list()).waitingForInput, true);
  assert.deepEqual(await statuses(), ['replied', 'not_spoken', 'not_spoken']);
  assert.equal(john.status, 'replied');

  await engine.action({ action: 'post', roomId: room.id, message: '@All 请确认' }, host);
  assert.equal((await list()).waitingForInput, false);
  assert.deepEqual(await statuses(), ['replied', 'pending_start', 'pending_start']);
  await engine.tick();
  assert.equal((await read()).round, 5);
  assert.deepEqual(await statuses(), ['not_spoken', 'thinking', 'thinking']);
  finish(john.target, '无补充');
  finish(other.target, '无补充');
  await engine.tick();
  assert.deepEqual(await statuses(), ['pending_start', 'replied', 'replied']);
  await engine.tick();
  assert.match(calls.at(-1).prompt, /必须.*@成员名.*@All/);
  assert.match(calls.at(-1).prompt, /结束讨论.*纪要/);
  finish(host.target, '[无需补充]');
  await engine.tick();
  assert.equal((await read()).waitingForInput, true);
  assert.deepEqual(await statuses(), ['not_spoken', 'not_spoken', 'not_spoken']);
  await engine.close();
});

test('待交接、待加入、待召回和自动收尾期间不显示等待新发言', async () => {
  const { room, engine } = discussionAtRound(4);
  const waiting = async () => (await engine.action({ action: 'read', roomId: room.id })).room.waitingForInput;
  for (const field of ['handoff', 'joining', 'lostJob']) {
    room.members[0][field] = true;
    assert.equal(await waiting(), false, field);
    delete room.members[0][field];
  }
  room.state = 'paused';
  assert.equal(await waiting(), false);
  room.state = 'running';
  room.maxRounds = 4;
  assert.equal(await waiting(), false);
  await engine.close();
});

test('讨论室展示 Codex 实际轮次的审批，续发重新核验且不写入派发参数', async () => {
  const { room, engine, adapters, finish } = discussionAtRound(4);
  const [host, lead] = room.members;
  let mode = 'codex-user';
  adapters[lead.target].checkApprovals = async ([row]) => { row.runtime = { approvalMode: mode }; };
  const read = async () => (await engine.action({ action: 'read', roomId: room.id })).room.members[1];
  for (mode of ['codex-user', 'codex-auto']) {
    await engine.action({ action: 'post', roomId: room.id, message: '@约翰 请确认' }, host);
    await engine.tick();
    assert.equal((await read()).turnApproval, 'codex-unknown');
    assert.equal(lead.job.approvalMode, undefined);
    await engine.tick();
    assert.equal((await read()).turnApproval, mode);
    finish(lead.target, '已核实');
    await engine.tick();
    assert.equal((await read()).turnApproval, mode);
    assert.equal(lead.approvalMode, undefined);
  }
});

test('DSH 能调整并重报，切换模型后不复用旧强度', async () => {
  const { room, engine } = discussionAtRound(4);
  const member = room.members[2];
  member.model = 'deepseek/old';
  member.thinking = 'high';
  await engine.action({ action: 'readiness', roomId: room.id, memberId: member.id, model: 'deepseek/current', thinking: 'off' });
  assert.equal(member.model, 'deepseek/current');
  assert.equal(member.thinking, 'off');
  assert.equal(member.job.kind, 'ready');
});

test('讨论中调整空闲成员单独重报，不回退轮次、不吞掉点名，也不沿用旧强度', async () => {
  const { room, engine, finish, calls } = discussionAtRound(4);
  const member = room.members[1];
  member.trigger = true;
  const change = { action: 'readiness', roomId: room.id, memberId: member.id, model: 'next', replaceSettings: true };
  await assert.rejects(engine.action({ ...change, memberId: 'm0' }), /无法从讨论室/);
  await assert.rejects(engine.action({ ...change, thinking: 'invalid' }), /请选择有效/);
  await engine.action(change);
  assert.equal(member.model, 'next');
  assert.equal(member.thinking, undefined);
  assert.equal(member.trigger, true);
  await assert.rejects(engine.action(change), /当前任务/);
  await engine.tick();
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /只确认/);
  await engine.action({ action: 'post', roomId: room.id, message: '@约翰 请保留此消息' });
  finish('win-codex', 'READY {"model":"next","thinking":"low"}');
  await engine.tick();
  assert.equal(room.phase, 'discussion');
  assert.equal(room.round, 4);
  assert.equal(member.seen, 9);
  assert.equal(member.status, 'replied');
  assert.deepEqual(member.ready, { model: 'next', thinking: 'low' });
  await engine.tick();
  assert.match(calls.filter(call => call.target === member.target).at(-1).prompt, /请保留此消息/);
  await engine.close();
});

test('讨论设置只允许看板修改，校验整批操作并拒绝旧窗口覆盖', async () => {
  const { room, engine, calls } = discussionAtRound(5);
  const edit = { action: 'configure', roomId: room.id, settingsVersion: 0, maxRounds: 30, maxMessages: 100 };
  const before = structuredClone(room);
  await assert.rejects(engine.action(edit, room.members[0]), /不支持/);
  for (const diff of [{ roles: { m1: 'host' } }, { roles: { m0: 'participant' } }, { roles: { m2: 'owner' } },
    { maxRounds: 4 }, { maxMessages: 301 }, { maxRounds: 41 }, { maxMessages: 0 },
    { addMembers: [members[1]] }, { addMembers: [{ ...members[1], target: '101-codex' }] },
    { addMembers: [{ ...members[1], name: '候选', role: 'host' }] }, { addMembers: Array(10).fill(members[1]) }]) {
    await assert.rejects(engine.action({ ...edit, ...diff }));
    assert.deepEqual(room, before);
  }
  await engine.action({ ...edit, roles: { m1: 'participant', m2: 'lead' } });
  assert.deepEqual(room.members.map(m => m.role), ['host', 'participant', 'lead']);
  assert.deepEqual([room.maxRounds, room.maxMessages, room.round], [30, 100, 5]);
  await assert.rejects(engine.action(edit), /设置已变化/);
  await engine.action({ action: 'post', roomId: room.id, message: '请大家继续' });
  await engine.tick();
  assert.deepEqual(calls.map(row => row.target), ['cage-claude', 'win-dsh']);
  await assert.rejects(engine.action({ ...edit, settingsVersion: 1, maxMessages: 2 }), /上限设为至少/);
  await engine.action({ action: 'finish', roomId: room.id });
  await assert.rejects(engine.action({ ...edit, settingsVersion: 1 }), /收尾/);
});

test('暂停中增员，恢复后独立报到，确认前不泄露议题，确认后补齐历史并回应主持人', async () => {
  const { room, engine, calls, finish, options } = discussionAtRound(5);
  room.members.pop();
  room.topic = '中途加入测试';
  room.hostNote = '已确认的意见';
  room.messages.push({ author: 'm0', sequence: 9, round: 5, content: '此前的进度', to: [], attachments: [] });
  const roomId = room.id;
  await engine.action({ action: 'pause', roomId });
  await engine.action({ action: 'configure', roomId, settingsVersion: 0, addMembers: [members[2]] });
  await engine.tick();
  assert.equal(calls.length, 0);
  const newcomer = room.members.at(-1);
  const confirm = { action: 'confirm-join', roomId, memberId: newcomer.id };
  await engine.action({ action: 'resume', roomId });
  await engine.tick();
  await assert.rejects(engine.action(confirm), /就绪/);
  assert.match(calls[0].prompt, /READY/);
  assert.doesNotMatch(calls[0].prompt, /中途加入测试|此前的进度/);
  finish('win-dsh', readyAnswer);
  await engine.tick();
  await assert.rejects(engine.action({ action: 'read', roomId }, newcomer), /权限/);
  const resumed = createDiscussions({ ...options, previous: structuredClone({ rooms: [room] }) });
  const joined = await resumed.action(confirm);
  assert.equal(joined.room.round, 5);
  await assert.rejects(resumed.action(confirm), /就绪/);
  await resumed.tick();
  assert.deepEqual(calls.map(row => row.target), ['win-dsh', 'win-dsh']);
  assert.match(calls[1].prompt, /中途加入测试[\s\S]*已确认的意见[\s\S]*此前的进度/);
  finish('win-dsh', '我的补充');
  await resumed.tick();
  await resumed.tick();
  assert.equal(calls[2].target, 'cage-claude');
  assert.match(calls[2].prompt, /我的补充/);
});

function pendingGemini() {
  const target = 'win-antigravity';
  const model = 'gemini-4-neon';
  const state = discussionAtRound(5, [members[0], members[1], { ...members[2], target, name: '吉米尼' }]);
  const { room, adapters, sessions, options } = state;
  const member = room.members[2];
  Object.assign(member, { joining: true, status: 'ready', ready: { model, thinking: 'high' } });
  room.topic = '仅入场后可见的议题';
  const sent = [];
  options.dispatch = (row, job) => {
    sent.push({ kind: job.kind, model: row.model, thinking: row.thinking, prompt: job.prompt });
    return adapters[row.target].send({ sessionId: row.sessionId, ...job });
  };
  const confirm = { action: 'confirm-join', roomId: room.id, memberId: member.id, expectedSessionId: member.sessionId };
  const engine = createDiscussions({ ...options, previous: { rooms: [room] } });
  const report = thinking => {
    sessions.get(member.sessionId).runtime = { model, thinking };
    state.finish(target, 'READY {"model":"gemini-4-neon","thinking":"xhigh"}');
  };
  return { ...state, member, sent, confirm, engine, report };
}

test('吉米尼确认加入时修改强度，重启后仍先按 xhigh 核对，再用 xhigh 发送议题一次', async () => {
  const { room, member, engine, confirm, report, options, sent } = pendingGemini();
  await assert.rejects(engine.action({ ...confirm, thinking: 'invalid' }), /有效/);
  await assert.rejects(engine.action({ ...confirm, expectedSessionId: 'old' }), /会话已更换/);
  await engine.action({ ...confirm, thinking: 'xhigh' });
  assert.ok(member.joining);
  assert.equal(member.ready, null);
  await assert.rejects(engine.action(confirm), /就绪/);
  await engine.tick();
  assert.equal(sent[0].thinking, 'xhigh');
  assert.match(sent[0].prompt, /READY/);
  assert.doesNotMatch(sent[0].prompt, /仅入场后可见/);
  const resumed = createDiscussions({ ...options, previous: structuredClone({ rooms: [room] }) });
  report('xhigh');
  await resumed.tick();
  await resumed.tick();
  await resumed.tick();
  assert.deepEqual(sent.map(row => [row.kind, row.thinking]), [['ready', 'xhigh'], ['join', 'xhigh']]);
  assert.match(sent[1].prompt, /仅入场后可见/);
  await assert.rejects(resumed.action(confirm), /就绪/);
});

test('原生强度与选择不符时留在待确认，不能按旧回报静默加入', async () => {
  const { member, engine, confirm, report, sent } = pendingGemini();
  await engine.action({ ...confirm, thinking: 'xhigh' });
  await engine.tick();
  report('high');
  await engine.tick();
  await engine.tick();
  assert.equal(sent.length, 1);
  assert.equal(member.ready.thinking, 'high');
  assert.equal(member.thinking, 'xhigh');
  assert.ok(member.joining);
  await assert.rejects(engine.action(confirm), /实际回报/);
  await assert.rejects(engine.action({ ...confirm, acceptReported: { ...member.ready, thinking: 'low' } }), /实际回报/);
  await engine.action({ ...confirm, acceptReported: member.ready });
  await engine.tick();
  assert.equal(sent[1].kind, 'join');
  assert.equal(sent[1].thinking, undefined);
});

test('未确认加入的成员不接收全员提及，也不会阻塞收尾', async () => {
  const { room, engine, calls } = discussionAtRound(5);
  const roomId = room.id;
  room.members.pop();
  await engine.action({ action: 'configure', roomId, settingsVersion: 0, addMembers: [members[2]] });
  await engine.tick();
  const invited = room.members.at(-1);
  assert.equal(invited.job.stage, 'observe');
  await engine.action({ action: 'post', roomId, message: '@All 请核对' });
  assert.deepEqual(room.messages.at(-1).to.sort(), ['m0', 'm1']);
  await engine.action({ action: 'finish', roomId });
  await engine.tick();
  assert.equal(invited.status, 'not_joined');
  assert.equal(invited.job, null);
  assert.deepEqual(calls.map(call => call.target), ['win-dsh', 'cage-claude']);
  assert.match(calls[1].prompt, /讨论已收尾/);
  assert.doesNotMatch(calls[1].prompt, /小深/);
});

test('主力改为参与方后撤销未发出的旁听通知，保留明确的点名', async () => {
  for (const explicit of [false, true]) {
    const { room, engine, calls } = discussionAtRound(5);
    const roomId = room.id;
    await engine.action({ action: 'post', roomId, message: explicit ? '@约翰 请核对' : '请继续' });
    await engine.action({ action: 'configure', roomId, settingsVersion: 0, roles: { m1: 'participant' } });
    await engine.tick();
    assert.equal(calls.some(call => call.target === 'win-codex'), explicit);
  }
});

test('正在回复的成员接任主持人，保留原角色与会话，移交后由新主持人接续并生成纪要', async () => {
  const { room, engine, calls, finish, adapters } = discussionAtRound(5);
  const roomId = room.id;
  room.topic = '交接议题';
  room.conclusionDirectory = await mkdtemp(path.join(tmpdir(), 'e8-handoff-'));
  const [former, next] = room.members;
  former.existing = true;
  room.messages.push({ author: former.id, sequence: 9, round: 5, content: '已讨论内容', to: [], attachments: [] });
  const receipt = await adapters[next.target].send({ sessionId: next.sessionId, operationId: 'before', prompt: '主力任务' });
  next.job = { ...receipt, stage: 'observe', kind: 'followup', round: 5, through: 9 };
  await engine.action({ action: 'configure', roomId, settingsVersion: 0, roles: { m0: 'lead', m1: 'host' } });
  assert.equal(former.sessionId, 'cage-claude-room');
  await assert.rejects(engine.action({ action: 'post', roomId, message: '原主持人' }, former), /仅主持人/);
  await engine.tick();
  assert.equal(calls.length, 1);
  finish(next.target, '移交前的回答');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(room.messages.map(row => row.role), ['host', 'lead']);
  assert.equal(room.round, 5);
  assert.match(calls[1].prompt, /接任主持人[\s\S]*交接议题[\s\S]*已讨论内容[\s\S]*移交前的回答/);
  finish(next.target, '接手成功');
  await engine.tick();
  assert.equal(room.hostNote, '接手成功');
  await engine.action({ action: 'finish', roomId });
  await engine.tick();
  assert.equal(calls[2].target, next.target);
  assert.match(calls[2].prompt, /讨论已收尾/);
  finish(next.target, '新主持人的纪要');
  await engine.tick();
  await engine.tick();
  assert.equal(room.state, 'finished');
  assert.match(await readFile(room.summaryPath, 'utf8'), /新主持人的纪要/);
});

test('确认首轮之前增员并移交，新主持人复核全部成员，首轮仍独立作答', async () => {
  const { room, engine, calls, finish } = discussionAtRound(1);
  room.members.pop();
  for (const row of room.members) row.ready = { model: 'test', thinking: 'high' };
  room.phase = 'approve';
  const roomId = room.id;
  await engine.action({ action: 'configure', roomId, settingsVersion: 0, roles: { m0: 'participant', m1: 'host' },
    addMembers: [members[2]] });
  await assert.rejects(engine.action({ action: 'confirm-ready', roomId }));
  await engine.tick();
  finish('win-dsh', readyAnswer);
  await engine.tick();
  await engine.tick();
  assert.equal(calls[1].target, 'win-codex');
  assert.match(calls[1].prompt, /小深/);
  finish('win-codex', 'READY');
  await engine.tick();
  await engine.action({ action: 'confirm-ready', roomId });
  await engine.tick();
  assert.equal(calls.length, 5);
  for (const call of calls.slice(2)) assert.match(call.prompt, /独立给出/);
});

function referenceFile(prompt) {
  assert.match(prompt, /临时原文 #\d+–#\d+/);
  const file = prompt.split('\n').at(-1);
  return process.platform === 'win32' ? file.replace(/^\/mnt\/([a-z])\//, '$1:/') : file;
}

test('主持人按各自进度分段点名，多端只收到自己的摘要、问题和共用段落，原文按需读取', async () => {
  const { room, engine, calls } = discussionAtRound(12, [...members,
    { target: 'win-antigravity', name: '吉米尼', role: 'participant', workspacePath: local }]);
  const [host, lead, participant, agy] = room.members;
  participant.seen = 5;
  agy.seen = 7;
  room.messages = [
    { sequence: 5, round: 4, author: lead.id, content: '已经处理过', to: [] },
    { sequence: 6, round: 4, author: 'owner', content: '早先决定', to: [] },
    { sequence: 7, round: 6, author: 'system', kind: 'recall', content: '内部召回提示', to: [agy.id] },
    { sequence: 8, round: 9, author: 'owner', content: '后续决定', to: [],
      attachments: [{ name: '图稿.png', type: 'image/png', path: 'C:\\files\\图稿.png' }] },
    { sequence: 9, round: 11, author: agy.id, content: '其他长文'.repeat(2000), to: [] }
  ];
  await engine.action({ action: 'post', roomId: room.id, message: [
    '主持人长文'.repeat(1000),
    '**@约翰**', '摘要：渲染有变', '问题：哪些资源能复用？',
    '@小深', '摘要：音频已定', '问题：需要几段音乐？',
    '### @吉米尼', '摘要：立绘已定', '问题：构图是否一致？',
    '@All', '摘要：时间不变', '问题：有无阻碍？'
  ].join('\n') }, host);
  await engine.tick();
  assert.equal(calls.length, 3);
  const texts = ['渲染有变', '音频已定', '立绘已定'];
  for (const [i, call] of calls.entries()) {
    assert.deepEqual(texts.filter(text => call.prompt.includes(text)), [texts[i]]);
    assert.match(call.prompt, /时间不变[\s\S]*有无阻碍/);
    assert.doesNotMatch(call.prompt, /主持人长文|其他长文|早先决定|后续决定|内部召回提示/);
    assert.ok(call.prompt.length < 1000);
    const raw = await readFile(referenceFile(call.prompt), 'utf8');
    assert.equal(raw.includes('早先决定'), i === 1);
    assert.equal(raw.includes('后续决定'), i !== 0);
    assert.equal(raw.includes('图稿.png'), i !== 0);
    assert.doesNotMatch(raw, /已经处理过|内部召回提示/);
    assert.match(raw, /## #10 第 12 轮 · 克小姐[\s\S]*主持人长文/);
  }
});

test('主持人看到最近发言和实际处理位置，临时原文覆盖缺席区间，正文排除本人发言', async () => {
  const { room, engine, calls } = discussionAtRound(7);
  const [host, lead] = room.members;
  lead.seen = 4;
  host.trigger = true;
  room.sequence = 11;
  room.messages = [
    { sequence: 4, round: 3, author: 'owner', content: '过去的消息', to: [] },
    { sequence: 5, round: 3, author: 'owner', content: '等待转告的决定', to: [] },
    { sequence: 6, round: 4, author: lead.id, content: '原来的答复', to: [] },
    { sequence: 10, round: 7, author: host.id, content: '我的历史发言', to: [] },
    { sequence: 11, round: 7, author: 'owner', content: '现在请继续', to: [] }
  ];
  await engine.tick();
  const prompt = calls[0].prompt;
  assert.match(prompt, /约翰（上次发言第 4 轮 #6，已处理至 #4）/);
  assert.match(prompt, /@成员名\n摘要：.*\n问题：/);
  assert.match(prompt, /现在请继续[\s\S]*经 ssh wsl 读取/);
  assert.doesNotMatch(prompt, /我的历史发言|等待转告的决定/);
  const raw = await readFile(referenceFile(prompt), 'utf8');
  assert.match(raw, /等待转告的决定[\s\S]*现在请继续/);
  assert.doesNotMatch(raw, /过去的消息/);
});

test('没写摘要也照常派发，超长问题和忙时连续点名可逐条查原文，快照互不覆盖', async () => {
  const { room, engine, calls, finish } = discussionAtRound(5);
  const [host, , participant] = room.members;
  const post = message => engine.action({ action: 'post', roomId: room.id, message }, host);
  await post('请@小深 确认第一项');
  await engine.tick();
  const first = referenceFile(calls[0].prompt);
  const long = '很长的依据'.repeat(2000);
  await post('@小深\n' + long + '\n问题：第二项可行吗？');
  await post('@小深 再看第三项');
  finish(participant.target, '[无需补充]');
  await engine.tick();
  await engine.tick();
  const prompt = calls.filter(call => call.target === participant.target).at(-1).prompt;
  assert.match(prompt, /节选[\s\S]*第二项可行吗[\s\S]*第三项/);
  assert.doesNotMatch(prompt, /第一项/);
  assert.ok(prompt.length < 4500);
  const next = referenceFile(prompt);
  assert.notEqual(first, next);
  assert.ok((await readFile(next, 'utf8')).includes(long));
  assert.doesNotMatch(await readFile(first, 'utf8'), /第二项|第三项/);
});

test('同一条点名的两位成员先后答复，主持人中途发言、服务重启都不会丢掉最后一条回复', async () => {
  const { room, engine, calls, finish, options } = discussionAtRound(8, [
    { ...members[1], role: 'host' }, { target: 'win-antigravity', name: '吉米尼', role: 'participant', workspacePath: local },
    { ...members[0], role: 'participant' }
  ]);
  const [host, gemini, claude] = room.members;
  room.sequence = room.eventSequence = 25;
  const post = message => engine.action({ action: 'post', roomId: room.id, message }, host);
  await post('@吉米尼 @克小姐 请分别复审');
  await engine.tick();
  assert.deepEqual(claude.job.mentions, [26]);
  finish(gemini.target, '第一份复审意见');
  await engine.tick();
  await engine.tick();
  assert.equal(calls.length, 2);
  await post('等克小姐反馈后再汇总');
  delete claude.job.mentions; // 旧版在途任务
  const restored = createDiscussions({ ...options, previous: structuredClone({ rooms: [room] }) });
  finish(claude.target, '第二份复审意见');
  await restored.tick();
  assert.equal((await restored.action({ action: 'read', roomId: room.id })).room.waitingForInput, false);
  await restored.tick();
  assert.deepEqual(calls.map(call => call.target), [gemini.target, claude.target, host.target]);
  assert.match(calls[2].prompt, /第一份复审意见/);
  assert.match(calls[2].prompt, /第二份复审意见/);
  finish(host.target, '汇总完毕');
  await restored.tick();
  await restored.tick();
  assert.equal(calls.length, 3);
  await restored.close();
});

test('等同批确认时仍能响应老板，迟到的无补充只通知主持人一次', async () => {
  const { room, engine, calls, finish } = discussionAtRound(8, [members[0], { ...members[1], role: 'participant' }, members[2]]);
  const [host, one, two] = room.members;
  await engine.action({ action: 'post', roomId: room.id, message: '@All 请确认' }, host);
  await engine.tick();
  finish(one.target, '无补充');
  await engine.tick();
  await engine.tick();
  assert.equal(calls.length, 2);
  await engine.action({ action: 'post', roomId: room.id, message: '@克小姐 先报进度' });
  await engine.tick();
  assert.match(calls[2].prompt, /先报进度/);
  finish(two.target, '无补充');
  await engine.tick();
  finish(host.target, '收到');
  await engine.tick();
  await engine.tick();
  assert.equal(calls.length, 4);
  assert.match(calls[3].prompt, /小深\n无补充/);
  await engine.close();
});

test('第 5 轮主持人点名主力立即触发下一轮，答复回到主持人，未点名的参与方不被唤醒', async () => {
  const { room, engine, calls, finish, adapters } = discussionAtRound(5);
  const [host, lead] = room.members;
  const receipt = await adapters[host.target].send({ sessionId: host.sessionId, operationId: 'round-five', prompt: '请主持' });
  host.job = { ...receipt, stage: 'observe', kind: 'followup', round: 5, through: 9 };
  finish(host.target, '**@约翰**：请补充工具和工期。');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.slice(1).map(call => call.target), [lead.target]);
  assert.match(calls[1].prompt, /第 6 轮[\s\S]*\*\*@约翰\*\*：请补充工具和工期/);
  finish(lead.target, '工具和工期已核实。');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.slice(1).map(call => call.target), [lead.target, host.target]);
  assert.match(calls[2].prompt, /工具和工期已核实/);
  assert.deepEqual(room.messages.map(row => [row.author, row.round]), [[host.id, 5], [lead.id, 6]]);
});

test('吉米尼被点名后返回静默标记，计入实际回复轮次，只通知主持人且不重复派发', async () => {
  const agy = { target: 'win-antigravity', name: '吉米尼', role: 'participant', workspacePath: local };
  const { room, engine, calls, finish } = discussionAtRound(5, [...members, agy]);
  const [host, , , gemini] = room.members;
  await engine.action({ action: 'post', roomId: room.id, message: '@吉米尼 没有异议请回无补充' }, host);
  await engine.tick();
  finish(agy.target, '[无需补充]');
  await engine.tick();
  const reply = room.messages.at(-1);
  assert.deepEqual([reply.author, reply.round, reply.content], [gemini.id, 6, '无补充（回应 #10）']);
  assert.ok(!reply.kind);
  await engine.tick();
  assert.match(calls.at(-1).prompt, /吉米尼\n无补充（回应 #10）/);
  finish(host.target, '[无需补充]');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.map(call => call.target), [agy.target, host.target]);
  assert.equal(room.messages.length, 2);
});

test('全员确认后同批出现长文，主持人仍收到先到的确认', async () => {
  const { room, engine, calls, finish } = discussionAtRound(3);
  const [host, lead, participant] = room.members;
  await engine.action({ action: 'post', roomId: room.id, message: '@All 还有问题吗？' }, host);
  await engine.tick();
  finish(lead.target, '[无需补充]');
  finish(participant.target, '正文'.repeat(6000));
  await engine.tick();
  await engine.tick();
  const prompt = calls.find(call => call.target === host.target).prompt;
  assert.match(prompt, /正文[\s\S]*约翰\n无补充（回应 #10）/);
  assert.equal(prompt.match(/无补充（回应 #10）/g).length, 1);
  assert.ok(prompt.length < 9000);
});

test('主持人同时收到老板点名和旧版任务的确认，回复不覆盖主持人纪要', async () => {
  const { room, engine, calls, finish } = discussionAtRound(5);
  const [host, , participant] = room.members;
  const question = '@小深 再核对一遍';
  await engine.action({ action: 'post', roomId: room.id, message: question }, host);
  await engine.tick();
  delete participant.job.mentions;
  finish(participant.target, '[无需补充]');
  await engine.tick();
  await engine.action({ action: 'post', roomId: room.id, message: '@克小姐 结果如何？' });
  await engine.tick();
  const prompt = calls.find(call => call.target === host.target).prompt;
  assert.match(prompt, /结果如何？[\s\S]*成员确认：[\s\S]*小深\n无补充（回应 #10）/);
  finish(host.target, '无补充');
  await engine.tick();
  assert.equal(room.hostNote, question);
  assert.equal(room.messages.at(-1).content, '无补充（回应 #12）');
  assert.equal(host.trigger, false);
});

test('旁听时收到的新点名留给下一次答复，不把旁听的空回复当作确认', async () => {
  const { room, engine, calls, finish } = discussionAtRound(3);
  const [host, lead] = room.members;
  lead.trigger = true;
  await engine.tick();
  for (const message of ['@约翰 核对甲', '@约翰 核对乙']) {
    await engine.action({ action: 'post', roomId: room.id, message }, host);
  }
  finish(lead.target, '[无需补充]');
  await engine.tick();
  assert.equal(room.messages.length, 2);
  await engine.tick();
  assert.match(calls.at(-1).prompt, /核对甲[\s\S]*核对乙/);
  finish(lead.target, '无补充');
  await engine.tick();
  assert.equal(room.messages.at(-1).content, '无补充（回应 #10、#11）');
  await engine.tick();
  assert.deepEqual(calls.map(call => call.target), [lead.target, lead.target, host.target]);
});

test('主持人主动点名全员时排除自己，主力忙时的追问在恢复后只派一次', async () => {
  const { room, engine, calls, finish, options } = discussionAtRound(3);
  const [host, lead, participant] = room.members;
  const post = message => engine.action({ action: 'post', roomId: room.id, message }, host);
  await post('@All @约翰 请分别回答');
  await engine.tick();
  assert.deepEqual(calls.map(call => call.target), [lead.target, participant.target]);
  await post('@约翰 再补充一个例子');
  await engine.tick();
  assert.equal(calls.length, 2);
  const restored = createDiscussions({ ...options, previous: structuredClone({ rooms: [room] }) });
  finish(lead.target, '[无需补充]');
  finish(participant.target, '[无需补充]');
  await restored.tick();
  await restored.tick();
  await restored.tick();
  assert.deepEqual(calls.slice(2).map(call => call.target), [host.target, lead.target]);
  assert.match(calls[2].prompt, /约翰\n无补充（回应 #10）/);
  assert.match(calls[2].prompt, /小深\n无补充（回应 #10）/);
  assert.match(calls[3].prompt, /再补充一个例子/);
  assert.doesNotMatch(calls[3].prompt, /请分别回答/);
});

test('Codex 回执缺失时只核对，自动检查和再次点名均不重派，迟到的首次答复只收一次', async () => {
  const { room, engine, calls, adapters, sessions } = discussionAtRound(11);
  const lead = room.members[1];
  const codex = adapters[lead.target];
  let ready = false;
  const original = codex.send;
  codex.send = async args => {
    await original(args);
    return { result: 'accepted', beforeTurnId: 'older' };
  };
  lead.trigger = true;
  await engine.tick();
  const first = lead.job.operationId;
  const session = sessions.get(lead.sessionId);
  session.state = 'idle';
  session.latestTurn.status = 'completed';
  codex.findDispatches = async ({ operationIds, beforeTurnId }) => {
    assert.equal(beforeTurnId, 'older');
    assert.deepEqual(operationIds, [first]);
    return ready ? { [first]: session.latestTurn.id } : {};
  };
  codex.read = async (_, { turnId }) => {
    if (ready) assert.equal(turnId, session.latestTurn.id);
    return { messages: [{ role: 'assistant', turnId: ready ? session.latestTurn.id : undefined,
      phase: 'final_answer', text: ready ? '首次原答' : '其他回答' }] };
  };
  for (let i = 0; i < 8; i++) await engine.tick();
  assert.equal(lead.status, 'unanswered');
  assert.equal(room.messages.length, 1);
  assert.match(room.messages[0].content, /未自动重发/);
  await engine.action({ action: 'post', roomId: room.id, message: '@约翰 核实进度' });
  await engine.tick();
  await engine.tick();
  ready = true;
  await engine.action({ action: 'recheck', roomId: room.id, memberId: lead.id });
  await engine.tick();
  await engine.tick();
  assert.equal(calls.filter(call => call.target === lead.target).length, 1);
  assert.equal(room.messages.filter(msg => msg.content === '首次原答').length, 1);
  assert.equal(lead.status, 'replied');
});

test('Codex 只有明确未发送时才允许自动重派，未知回执停在核对', async () => {
  for (const result of ['not_sent', 'unknown']) {
    const { room, engine, adapters } = discussionAtRound(4);
    const member = room.members[1];
    member.trigger = true;
    const ops = [];
    const adapter = adapters[member.target];
    adapter.read = async () => ({ messages: [] });
    adapter.send = async ({ operationId }) => {
      ops.push(operationId);
      return { result };
    };
    for (let i = 0; i < 6; i++) await engine.tick();
    assert.equal(ops.length, result === 'not_sent' ? 2 : 1);
    assert.equal(new Set(ops).size, 1);
  }
});

test('老板点名未回应的主力仅召回原任务，不额外派给主持人', async () => {
  const { room, engine, calls, finish, adapters } = discussionAtRound(4);
  const [host, lead] = room.members;
  const receipt = await adapters[lead.target].send({ sessionId: lead.sessionId, operationId: 'late', prompt: '原问题' });
  lead.lostJob = { ...receipt, kind: 'followup', round: 4, through: 9, prompt: '原问题' };
  await engine.action({ action: 'post', roomId: room.id, message: '@约翰' });
  finish(lead.target, '迟到的回复');
  await engine.tick();
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.map(call => call.target), [lead.target]);
  assert.ok(!host.job);
  assert.equal(room.messages.at(-1).content, '迟到的回复');
});

test('首轮点名等所有成员独立交卷后送达，直接点名和自动旁听合并为一次', async () => {
  const { room, engine, calls, finish, adapters } = discussionAtRound(1);
  const [host, lead, participant] = room.members;
  for (const member of room.members) {
    const result = await adapters[member.target].send({ sessionId: member.sessionId, operationId: member.id, prompt: '独立作答' });
    member.job = { ...result, kind: 'initial', stage: 'observe', round: 1, through: 9 };
  }
  finish(host.target, '@约翰 @小深 请核对假设');
  finish(participant.target, '独立回答');
  await engine.tick();
  await engine.tick();
  assert.equal(calls.length, 3);
  finish(lead.target, '另一份独立回答');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(calls.slice(3).map(call => call.target), [host.target, lead.target, participant.target]);
  assert.match(calls[5].prompt, /第 2 轮[\s\S]*请核对假设/);
});

test('Cage 跨 20 轮收尾保留开头、老板中途决定和最后的纪要要求，重启后召回不改原单', async () => {
  const native = fixture();
  const sessionId = 'cage-claude-room';
  const roomId = 'long-room';
  native.sessions.set(sessionId, { sessionId, workspacePath: shared, state: 'idle',
    message: { role: 'user', turnId: 'old', text: '上一轮' } });
  const messages = Array.from({ length: 20 }, (_, i) => ({
    sequence: i + 1, round: i + 1, author: i === 8 ? 'owner' : 'host', to: [], attachments: [],
    content: (i === 8 ? '老板中途决定' : '发言' + (i + 1) + '。') + '长'.repeat(7000)
  }));
  let previous = { rooms: [{ id: roomId, title: '测试', topic: '原始议题', state: 'closing', phase: 'discussion',
    round: 20, sequence: 20, messages, members: [{ ...members[0], id: 'host', sessionId }] }] };
  const sent = [];
  const start = () => createDiscussions({ previous, adapters: native.adapters, directory: tmpdir(),
    save: async data => { previous = data; },
    dispatch: async (_, job) => {
      sent.push(structuredClone(job));
      return sent.length === 1 ? { result: 'not_sent', reason: 'prompt_too_large' } : { result: 'accepted', turnId: 'new' };
    } });
  const first = start();
  await first.tick();
  assert.match(sent[0].prompt, /原始议题[\s\S]*发言1。[\s\S]*老板中途决定[\s\S]*发言20。[\s\S]*## 已确认任务/);
  await first.close();
  const second = start();
  await second.action({ action: 'recall', roomId, memberId: 'host' });
  await second.tick();
  await second.tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].operationId, sent[0].operationId);
  assert.equal(sent[1].prompt, sent[0].prompt);
  assert.equal(sent[1].retryDelivery, true);
  await second.close();
});

test('recall correlates late answers, retries the same question and deduplicates the operation', async () => {
  const native = fixture();
  let saved;
  const original = 'e8-original';
  const participant = { id: 'part', name: '小深', role: 'participant', target: 'win-dsh', sessionId: 'win-dsh-room', workspacePath: local,
    job: { kind: 'followup', stage: 'observe', round: 2, through: 0, operationId: original, opMarker: original,
      turnId: 'turn-' + original, prompt: '原轮的同一问题' }, status: 'thinking', seen: 0 };
  native.sessions.set(participant.sessionId, { sessionId: participant.sessionId, workspacePath: local, target: 'win-dsh',
    state: 'offline', latestTurn: { id: 'turn-' + original, status: 'inProgress' },
    message: { role: 'user', turnId: 'turn-' + original, operationId: original } });
  const roomId = 'recall-fixture';
  const engine = createDiscussions({ adapters: native.adapters, directory: tmpdir(), save: async value => { saved = value; },
    dispatch: (member, job) => native.adapters[member.target].send({ sessionId: member.sessionId, ...job }),
    previous: { rooms: [{ id: roomId, title: '召回', state: 'running', phase: 'discussion', round: 2, maxRounds: 6, maxMessages: 20,
      sequence: 0, eventSequence: 0, messages: [], members: [{ id: 'host', name: '主持', role: 'host', target: 'win-codex',
        status: 'waiting', workspacePath: local }, participant] }] } });
  const read = () => engine.action({ action: 'read', roomId }).then(result => result.room);
  for (let i = 0; i < 3; i++) await engine.tick();
  assert.equal((await read()).members[1].status, 'unanswered');
  await engine.action({ action: 'post', roomId, message: '@小深' });
  native.finish('win-dsh', '迟到的原回答');
  await engine.tick();
  assert.equal(native.calls.length, 0);
  assert.equal((await read()).messages.filter(row => row.content === '迟到的原回答').length, 1);
  assert.deepEqual(saved.rooms[0].completedOperations, [original]);
  await assert.rejects(engine.action({ action: 'recall', roomId, memberId: 'part' }), /没有可召回/);
  const next = 'e8-next';
  participant.job = { kind: 'followup', stage: 'observe', round: 2, through: 0, operationId: next, opMarker: next,
    turnId: 'turn-' + next, prompt: '还是原来的问题' };
  native.sessions.get(participant.sessionId).latestTurn = { id: 'turn-' + next, status: 'failed' };
  await engine.tick();
  assert.equal((await read()).members[1].status, 'unanswered');
  await engine.action({ action: 'recheck', roomId, memberId: 'part' });
  await engine.tick();
  await engine.tick();
  assert.equal((await read()).members[1].status, 'unanswered');
  assert.equal(native.calls.length, 0);
  await engine.action({ action: 'recall', roomId, memberId: 'part' });
  await engine.tick();
  await engine.tick();
  assert.deepEqual(native.calls.map(({ operationId, prompt }) => [operationId, prompt]), [[next, '还是原来的问题']]);
  native.finish('win-dsh', '重试答复');
  await engine.tick();
  await engine.tick();
  assert.equal((await read()).messages.filter(row => row.content === '重试答复').length, 1);
  await engine.close();
});

test('unknown session creation is not automatically replayed after restart', async () => {
  const native = fixture();
  let saved;
  const setup = { adapters: native.adapters, directory: tmpdir(), save: async value => { saved = value; } };
  const fresh = createDiscussions(setup);
  await fresh.action(initial);
  saved.rooms[0].members[0].job.stage = 'starting';
  const resumed = createDiscussions({ ...setup, previous: saved });
  await resumed.tick();
  assert.equal(native.calls.filter(row => row.target === 'cage-claude').length, 0);
  assert.equal(saved.rooms[0].members[0].status, 'unanswered');
  const roomId = saved.rooms[0].id;
  const member = (await resumed.action({ action: 'read', roomId })).room.members[0];
  assert.equal(member.recallAvailable, true);
  assert.equal(member.needsSession, true);
  const originalOperation = saved.rooms[0].members[0].lostJob.operationId;
  await resumed.action({ action: 'recall', roomId, memberId: member.id });
  await resumed.tick();
  assert.deepEqual(native.calls.filter(row => row.target === 'cage-claude').map(row => row.operationId), [originalOperation]);
  await resumed.close();
});

test('失去新会话回执时，换新会话可以用新派发编号邀请成员', async () => {
  const native = fixture();
  let saved;
  const setup = { adapters: native.adapters, directory: tmpdir(), save: async value => { saved = value; } };
  await createDiscussions(setup).action(initial);
  const { id: roomId, members: [host] } = saved.rooms[0];
  const originalOperation = host.job.operationId;
  host.job.stage = 'starting';
  const resumed = createDiscussions({ ...setup, previous: saved });
  await resumed.action({ action: 'reinvite', roomId, memberId: host.id });
  const newOperation = saved.rooms[0].members[0].job.operationId;
  assert.notEqual(newOperation, originalOperation);
  await resumed.tick();
  assert.deepEqual(native.calls.filter(row => row.target === 'cage-claude').map(row => row.operationId), [newOperation]);
  await resumed.close();
});

test('已绑定的成员可以换新会话，同时保留原轮问题和旧会话', async () => {
  const native = fixture();
  const old = { id: 'part', name: '小深', role: 'participant', target: 'win-dsh', sessionId: 'old-dsh', workspacePath: local,
    status: 'unanswered', lostJob: { kind: 'followup', stage: 'observe', round: 2, through: 0,
      operationId: 'retired-operation', prompt: '原轮问题' } };
  native.sessions.set(old.sessionId, { sessionId: old.sessionId });
  const roomId = 'reinvite-fixture';
  const engine = createDiscussions({ adapters: native.adapters, directory: tmpdir(), save: async () => {}, previous: { rooms: [{
    id: roomId, title: '保留房间', phase: 'discussion', state: 'running', round: 2, maxRounds: 5, maxMessages: 20, sequence: 0,
    messages: [], members: [{ id: 'host', name: '主持', role: 'host', target: 'cage-claude', workspacePath: shared }, old]
  }] } });
  await engine.action({ action: 'reinvite', roomId, memberId: 'part' });
  await engine.tick();
  const { room } = await engine.action({ action: 'read', roomId });
  assert.equal(room.members[1].sessionId, 'win-dsh-room');
  assert.equal(native.sessions.has('old-dsh'), true);
  assert.match(native.calls[0].prompt, /原轮问题/);
  assert.notEqual(native.calls[0].operationId, 'retired-operation');
  await engine.close();
});

test('isolated HTTP dashboard exposes authenticated discussion actions and Cage MCP', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'e8-isolated-'));
  const native = fixture();
  const app = await startSidecar({ mode: 'standalone', port: 0, directory, config: {}, adapters: native.adapters,
    readAntigravity: () => null, lookupRunning: () => [] });
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + app.port;
  const { token } = await fetch(url + '/api/dashboard-session').then(res => res.json());
  const request = (route, body, headers = {}) => fetch(url + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.match(await fetch(url + '/?dashboard=1').then(res => res.text()), /open-discussions/);
  const html = await fetch(url + '/discussion.html?dashboard=1').then(res => res.text());
  assert.match(html, /function renderMarkdown\(text\)/);
  assert.match(html, /bubble.append\(renderMarkdown\(text\)\)/);
  assert.match(html, /where.append\(note \? renderMarkdown\(note\)/);
  assert.match(html, /创建并开始/);
  assert.doesNotMatch(html, /额度预算/);
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)[1];
  await import('data:text/javascript,' + encodeURIComponent('if(false){' + script + '}'));
  assert.match(await fetch(url + '/').then(res => res.text()), /拉讨论组/);
  assert.equal((await request('/api/discussions', initial)).status, 401);
  const headers = { 'X-Sidecar-Token': token };
  const remoteMember = { ...members[2], target: '101-codex', workspacePath: shared };
  const rejected = await request('/api/discussions', { ...initial, members: [members[0], remoteMember] }, headers);
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /101 不参与讨论/);
  const create = await request('/api/discussions', initial, headers);
  assert.equal(create.status, 200);
  const roomId = (await create.json()).room.id;
  assert.equal((await request('/api/discussions', { action: 'pause', roomId }, headers)).status, 200);
  assert.match(html, /讨论设置/);
  const edit = { action: 'configure', roomId, settingsVersion: 0, maxRounds: 20, maxMessages: 120 };
  assert.equal((await request('/api/discussions', edit)).status, 401);
  const changed = (await request('/api/discussions', edit, headers).then(res => res.json())).room;
  assert.deepEqual([changed.state, changed.maxRounds, changed.maxMessages], ['paused', 20, 120]);
  assert.equal((await request('/api/discussions', edit, headers)).status, 409);
  const existing = { action: 'dispatch', target: 'win-codex', workspacePath: local,
    sessionId: 'work-session', operationId: 'e8-existing-task', prompt: '现有会话任务' };
  native.sessions.set(existing.sessionId, { target: existing.target, sessionId: existing.sessionId, workspacePath: local, state: 'idle' });
  assert.equal((await request('/api/discussions', existing, headers).then(res => res.json())).result, 'accepted');
  assert.equal((await request('/api/discussions', existing, headers).then(res => res.json())).result, 'accepted');
  assert.equal(native.calls.filter(call => call.operationId === existing.operationId).length, 1);
  const newTask = { action: 'dispatch', target: '101-codex', workspacePath: shared, title: '新建派单',
    operationId: 'e8-new-task', prompt: '独立新建任务' };
  assert.equal((await request('/api/discussions', newTask, headers).then(res => res.json())).result, 'created');
  assert.equal((await request('/api/discussions', newTask, headers).then(res => res.json())).result, 'created');
  assert.equal(native.calls.filter(call => call.operationId === newTask.operationId).length, 1);

  const runtime = JSON.parse(await readFile(path.join(directory, 'sidecar-runtime.json'), 'utf8'));
  const post = (route, body) => request(route, body, { 'X-Bridge-Token': runtime.nudgeToken }).then(res => res.json());
  const proof = 'a'.repeat(36) + '.' + 'b'.repeat(36) + '.' + 'c'.repeat(64);
  const invoke = createToolInvoker(native.adapters, { post, cageOrigin: proof });
  const cageCreate = await invoke('bridge_discussion_create', { title: 'Cage 讨论', topic: '隔离验收',
    requestId: 'cage-smoke', membersJson: JSON.stringify(members) });
  assert.equal(cageCreate.room.title, 'Cage 讨论');
  const cageRead = await invoke('bridge_discussion_read', { roomId: cageCreate.room.id });
  assert.equal(cageRead.room.id, cageCreate.room.id);
  const cagePost = await invoke('bridge_discussion_post', { roomId: cageCreate.room.id, message: '请留意边界' });
  assert.equal(cagePost.room.messages.at(-1).content, '请留意边界');
  assert.equal((await invoke('bridge_discussion_read', { roomId })).error, '讨论不存在或当前会话没有权限');
  const forbidden = await request('/api/discussion-mcp', { action: 'list' });
  assert.equal(forbidden.status, 401);
  native.sessions.set('origin', { sessionId: 'origin', target: 'cage-claude', workspacePath: shared, state: 'idle' });
  const selfCreate = await invoke('bridge_discussion_create', { title: '从自己拉组', topic: '先整理我的上下文',
    requestId: 'cage-self', membersJson: JSON.stringify([{ name: '克小姐', role: 'host', existingSessionId: 'self' }, members[1]]) });
  assert.equal(selfCreate.room.members[0].sessionId, 'origin');
  assert.equal(selfCreate.room.members[0].workspacePath, shared);
  assert.equal(selfCreate.room.phase, 'check');
  assert.equal(selfCreate.room.backgroundStatus, undefined);
});

test('an existing moderator waits in E1, shares only the matching background and keeps its session', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'e8-existing-host-'));
  const native = fixture();
  const original = 'win-codex-room';
  native.sessions.set(original, { target: 'win-codex', sessionId: original, state: 'active', workspacePath: local,
    latestTurn: { id: 'older-work', status: 'inProgress' } });
  let tick;
  const app = await startSidecar({ mode: 'standalone', port: 0, directory, config: {}, adapters: native.adapters,
    timers: { ...globalThis, setTimeout, clearTimeout, setInterval: callback => { tick = callback; }, clearInterval() {} },
    readAntigravity: () => null, lookupRunning: () => [] });
  t.after(() => app.close());
  const url = 'http://127.0.0.1:' + app.port;
  const { token } = await fetch(url + '/api/dashboard-session').then(res => res.json());
  const headers = { 'Content-Type': 'application/json', 'X-Sidecar-Token': token };
  const post = (route, body) => fetch(url + route, { method: 'POST', headers, body: JSON.stringify(body) }).then(res => res.json());
  async function until(check) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const result = await check();
      if (result) return result;
      await delay(10);
    }
    assert.fail('Discussion did not reach the expected state');
  }
  const moderator = { name: '约翰', role: 'host', target: 'win-codex', workspacePath: local, existingSessionId: original };
  const create = { ...initial, requestId: 'host-existing', members: [moderator, members[2]], maxRounds: 1 };
  const mismatch = await post('/api/discussions', { ...create, members: [{ ...moderator, workspacePath: 'C:/another' }, members[2]] });
  assert.match(mismatch.error, /无法核对主持人会话/);
  const invalidOverride = await post('/api/discussions', { ...create, members: [{ ...moderator, model: 'change-it' }, members[2]] });
  assert.match(invalidOverride.error, /模型与思考强度沿用原会话/);
  const { room } = await post('/api/discussions', create);
  const read = () => post('/api/discussions', { action: 'read', roomId: room.id }).then(value => value.room);
  assert.equal(room.phase, 'check');
  assert.equal(room.backgroundStatus, undefined);
  await tick();
  await until(async () => (await read()).members[0].status === 'queued');
  const state = await fetch(url + '/api/state', { headers }).then(res => res.json());
  assert.equal(state.dispatchQueue[0].status, 'queued');
  assert.equal(state.dispatchQueue[0].sessionId, original);
  assert.ok(native.calls.every(call => call.kind === 'create' && /只确认实际使用/.test(call.prompt)));
  const cursor = native.calls.length;

  native.finish('win-codex', '旧工作轮的答复，不能用作摘要');
  await post('/api/refresh', {});
  await until(() => native.calls.length > cursor);
  assert.match(native.calls[cursor].prompt, /只确认实际使用/);
  await tick();
  native.finish('win-codex', readyAnswer);
  native.finish('win-dsh', readyAnswer);
  await tick();
  await tick();
  native.finish('win-codex', 'READY');
  await tick();
  assert.equal((await read()).phase, 'approve');
  const beforeConfirm = native.calls.length;
  await tick();
  assert.equal(native.calls.length, beforeConfirm);
  await post('/api/discussions', { action: 'confirm-ready', roomId: room.id });
  await tick();
  assert.match(native.calls.at(-1).prompt, /问题现状、已查到的结论和目前卡点/);
  native.finish('win-codex', '现状：已查到缓存滞后；卡点：等待复现。');
  await tick();
  await until(async () => (await read()).messages.some(message => message.kind === 'background'));
  await tick();
  await until(() => native.calls.some(call => call.target === 'win-dsh' && call.prompt.includes('首轮议题')));
  const participant = native.calls.find(call => call.target === 'win-dsh' && call.prompt.includes('首轮议题'));
  assert.equal(participant.target, 'win-dsh');
  assert.match(participant.prompt, /首轮议题[\s\S]*已查到缓存滞后/);
  assert.doesNotMatch(participant.prompt, /旧工作轮的答复/);
  assert.equal((await read()).members[0].sessionId, original);

  native.finish('win-dsh', '已给出验证办法。');
  await tick();
  await until(async () => (await read()).messages.some(message => message.content === '已给出验证办法。'));
  await tick();
  await until(() => native.calls.some(call => call.prompt.includes('请用 Markdown 给出议题原文')));
  native.finish('win-codex', '## 共识\n先复现。');
  await tick();
  await until(async () => (await read()).summary);
  await tick();
  const finished = await until(async () => {
    const value = await read();
    return value.state === 'finished' && value;
  });
  assert.equal(finished.members[0].sessionId, original);
  assert.equal(native.sessions.has(original), true);
});
