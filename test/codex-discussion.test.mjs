import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CodexDiscussion } from '../src/adapters/codex-discussion.mjs';
import { createDiscussions } from '../src/sidecar/discussions.mjs';

const project = 'C:\\test';
const member = { target: 'win-codex', role: 'host', name: '约翰', workspacePath: project, model: 'model-a', thinking: 'high' };
const other = { target: 'cage-claude', role: 'participant', name: '克小姐', workspacePath: '/tmp/test' };
function fixture() {
  const calls = [];
  let n = 0;
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: new PassThrough(), kill() { this.killed = true; }
  });
  const reply = message => child.stdout.write(JSON.stringify(message) + '\n');
  const notify = (method, params, id) => reply({ id, method, params: { threadId: 'background', turnId: 't' + n, ...params } });
  child.stdin.on('data', data => {
    const msg = JSON.parse(data);
    calls.push(msg);
    if (msg.method === 'initialize') reply({ id: msg.id, result: {} });
    if (msg.method === 'thread/start') reply({ id: msg.id, result: { thread: { id: 'background', cwd: project, ephemeral: true },
      approvalsReviewer: 'auto_review', approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' } } });
    if (msg.method === 'turn/start') {
      reply({ id: msg.id, result: { turn: { id: 't' + ++n } } });
      notify('item/completed', { item: { type: 'agentMessage', phase: 'commentary', text: '跳过' } });
    }
  });
  function finish(text) {
    notify('item/completed', { item: { type: 'agentMessage', phase: 'final_answer', text } });
    notify('turn/completed', { turn: { id: 't' + n, status: 'completed' } });
  }
  const desktop = {
    projects: async () => [{ path: project }],
    create: async args => { calls.push({ method: 'create_thread', args }); return { result: 'created', sessionId: 'visible' }; }
  };
  const backend = desktop.backgroundDiscussion = new CodexDiscussion(desktop, async () => child);
  return { backend, child, calls, notify, finish, desktop };
}

test('独立 Codex 连续两轮复用后台进程，按会话和轮次审批，只收录公开结果', async () => {
  const { backend, child, calls, notify, finish } = fixture();
  const row = { ...member, sessionId: 'member' };
  await assert.rejects(backend.begin({ ...row, workspacePath: 'D:\\other' }, '无效'), /项目/);
  const first = await backend.begin(row, '第一轮');
  notify('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 450 } } });
  assert.equal(backend.observe('member', first).tokens, 450);
  assert.equal(calls.find(c => c.method === 'thread/start').params.ephemeral, true);
  notify('item/commandExecution/requestApproval', { command: 'echo hello' }, 123);
  assert.equal(backend.pendingQuestion('member', { turnId: 'wrong', workspacePath: project }), undefined);
  const q = backend.pendingQuestion('member', { turnId: first, workspacePath: project });
  assert.equal(q.summary, 'echo hello');
  assert.equal(backend.answerQuestion('member', q.id, 'invalid'), false);
  assert.equal(backend.answerQuestion('member', q.id, 'accept'), true);
  assert.deepEqual(calls.at(-1), { id: 123, result: { decision: 'accept' } });
  assert.equal(backend.answerQuestion('member', q.id, 'accept'), false);
  finish('第一轮回复');
  assert.equal(backend.observe('member', first).text, '第一轮回复');
  const second = await backend.begin({ ...row, thinking: 'xhigh' }, '第二轮');
  notify('thread/tokenUsage/updated', { turnId: first, tokenUsage: { total: { totalTokens: 555 } } });
  assert.equal(backend.observe('member', second).tokens, undefined);
  notify('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 600 } } });
  assert.equal(backend.observe('member', second).tokens, 150);
  assert.equal(calls.at(-1).params.effort, 'xhigh');
  notify('thread/settings/updated', { threadSettings: { effort: 'high', model: 'model-a' } });
  assert.equal(backend.observe('member', second).runtime.thinking, 'high');
  assert.equal(calls.filter(c => c.method === 'thread/start').length, 1);
  notify('turn/completed', { turn: { id: first, status: 'completed' } });
  assert.ok(!backend.observe('member', second).done);
  child.emit('close');
  assert.match(backend.observe('member', second).error, /断开/);
  backend.close();
  assert.equal(backend.has('member'), false);
});

test('后台主持不用桌面派单，讨论室能审批，接续需本人确认且不能重复创建', async () => {
  const { backend, desktop, calls, notify, finish } = fixture();
  const adapters = { 'win-codex': desktop, 'cage-claude': {
    create: async () => ({ result: 'created', sessionId: 'cage', sidebar: 'cage-hidden' }),
    showDiscussion: async row => row.sessionId === 'cage'
  } };
  let saved;
  const engine = createDiscussions({ adapters, directory: project, save: async data => { saved = data; } });
  const { room } = await engine.action({ action: 'create', requestId: 'hidden-test', sessionMode: 'hidden', title: '后台验证', topic: '测试', members: [member, other] });
  await engine.tick();
  const read = async () => (await engine.action({ action: 'read', roomId: room.id })).room;
  const [john, cage] = (await read()).members;
  assert.equal(john.sidebar, 'codex-hidden');
  assert.equal(cage.sidebar, 'cage-hidden');
  const act = row => ({ action: 'show-session', roomId: room.id, memberId: row.id, expectedSessionId: row.sessionId });
  await assert.rejects(engine.action({ ...act(cage), expectedSessionId: 'other' }));
  await engine.action(act(cage));
  assert.equal((await read()).members[1].sidebar, 'cage-visible');
  notify('item/fileChange/requestApproval', { reason: '确认' }, 7);
  const approval = (await read()).members[0].question;
  assert.equal(approval.kind, 'approval');
  const key = { ...act(john), target: 'win-codex', sessionId: john.sessionId, turnId: approval.turnId };
  assert.equal(engine.pendingApproval(key).id, approval.id);
  assert.equal(engine.pendingApproval({ ...key, memberId: cage.id }), undefined);
  backend.answerQuestion(john.sessionId, approval.id, 'decline');
  finish('READY {}');
  await engine.tick();
  assert.equal((await read()).members[0].ready.approvalMode, 'codex-auto');
  assert.equal(calls.filter(x => x.method === 'create_thread').length, 0);
  await assert.rejects(engine.action(act(john)));
  const create = { ...act(john), confirmCreate: true };
  await assert.rejects(engine.action(create, { target: cage.target, sessionId: cage.sessionId }));
  await engine.action(create);
  await assert.rejects(engine.action(create));
  assert.equal(calls.filter(x => x.method === 'create_thread').length, 1);
  assert.equal(saved.rooms[0].members[0].continuation, 'visible');
  assert.equal(saved.rooms[0].members[0].sessionId, john.sessionId);
  await engine.close();
});

test('沿用桌面主持或升级前已建的会话仍走原派发队列，不新建后台会话', async () => {
  for (const existing of [false, true]) {
    const { desktop, calls } = fixture();
    const sends = [];
    const room = { id: 'old', title: '已有房间', state: 'running', phase: 'check', messages: [],
      members: [{ ...member, id: 'm1', existing, sessionId: 'original',
        job: { kind: 'ready', stage: 'ready', operationId: 'old-request', prompt: '确认' } }] };
    const engine = createDiscussions({ adapters: { 'win-codex': desktop }, previous: { rooms: [room] }, save: async () => {},
      dispatch: async row => { sends.push(row.sessionId); return { result: 'accepted', turnId: 'desktop-turn' }; } });
    await engine.tick();
    assert.deepEqual(sends, ['original']);
    assert.deepEqual(calls, []);
    await engine.close();
  }
});

test('后台断开时不重复派发或转到桌面，明确召回后用原问题重新开始', async () => {
  const { desktop, calls } = fixture();
  const john = { ...member, id: 'm1', sessionId: 'hidden', sidebar: 'codex-hidden', background: true,
    job: { kind: 'ready', stage: 'observe', turnId: 'previous', prompt: '确认就绪', operationId: 'pending' } };
  const room = { id: 'old', title: '断线测试', state: 'running', phase: 'check', messages: [], members: [john] };
  const engine = createDiscussions({ adapters: { 'win-codex': desktop }, previous: { rooms: [room] }, save: async () => {} });
  await engine.tick();
  await engine.tick();
  assert.match(john.error, /断开/);
  assert.deepEqual(calls, []);
  await engine.action({ action: 'recall', roomId: room.id, memberId: john.id });
  await engine.tick();
  assert.equal(calls.at(-1).method, 'turn/start');
  assert.equal(calls.at(-1).params.input[0].text, '确认就绪');
  assert.equal(calls.filter(row => row.method === 'turn/start').length, 1);
  await engine.close();
});
