import assert from 'node:assert/strict';
import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createToolInvoker } from '../src/mcp/server.mjs';
import { createDiscussions, mentionedMembers } from '../src/sidecar/discussions.mjs';
import { startSidecar } from '../src/sidecar/server.mjs';

const local = 'C:\\discussion-fixture';
const shared = '/home/fixture/work';
const members = [
  { name: '克小姐', target: 'cage-claude', role: 'host', workspacePath: shared },
  { name: '约翰', target: 'win-codex', role: 'lead', workspacePath: local, model: 'gpt-fixture', thinking: 'high' },
  { name: '马克', target: '101-codex', role: 'participant', workspacePath: shared }
];
const owner = { target: 'cage-claude', sessionId: 'origin' };
const initial = { action: 'create', requestId: 'create-fixture', title: '讨论测试', topic: '首轮议题', members };
const blob = { name: 'example.png', type: 'image/png', base64: 'aGVsbG8=' };

function fixture() {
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
  const adapters = Object.fromEntries(members.map(({ target }) => [target, {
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
  return { adapters, finish, calls, sessions };
}

test('mention parsing excludes senders, recognizes Chinese punctuation and avoids email addresses', () => {
  const names = members.map((member, index) => ({ ...member, id: String(index) }));
  assert.deepEqual(mentionedMembers('请@约翰，foo@克小姐 @马克。', names, '2'), ['1']);
  assert.deepEqual(mentionedMembers('＠All', names, '1'), ['0', '2']);
});

test('discussion isolates round one, resumes durable member turns and closes with minutes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'e8-discussion-'));
  const native = fixture();
  let saved;
  const options = { directory, config: { attachmentDirectory: directory, attachmentPaths: {
    'cage-claude': '/shared/cage', '101-codex': '/shared/101'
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
  assert.ok(native.calls.every(call => call.prompt.includes('首轮议题') && !call.prompt.includes('其他方答案')));
  assert.match(native.calls.find(call => call.target === '101-codex').prompt, /\/shared\/101/);
  assert.equal(native.calls.find(call => call.target === 'win-codex').thinking, 'high');
  native.finish('cage-claude', '其他方答案');
  await engine.tick();
  const participant = { target: '101-codex', sessionId: '101-codex-room' };
  assert.deepEqual((await view(participant)).messages, []);
  await assert.rejects(view({ target: 'cage-claude', sessionId: 'unrelated' }), /没有权限/);
  await engine.action({ action: 'pause', roomId });
  native.finish('win-codex', '约翰的独立答复');
  native.finish('101-codex', '马克的独立答复');
  await engine.tick();
  assert.equal((await view()).messages.length, 1);
  await engine.close();
  engine = createDiscussions({ ...options, previous: saved });
  await engine.action({ action: 'resume', roomId });
  await engine.tick();
  assert.equal(native.calls.length, 3);
  await engine.tick();
  assert.deepEqual(native.calls.slice(3).map(call => call.target), ['cage-claude', 'win-codex']);
  native.finish('cage-claude', '请@马克 补充反例');
  native.finish('win-codex', '[无需补充]');
  await engine.tick();
  await engine.tick();
  assert.equal(native.calls.at(-1).target, '101-codex');
  assert.match(native.calls.at(-1).prompt, /第 3 轮/);
  native.finish('101-codex', '没有反例');
  await engine.tick();
  await engine.tick();
  await engine.tick();
  assert.match(native.calls.at(-1).prompt, /讨论已收尾/);
  native.finish('cage-claude', '## 共识\n可以实行。');
  await engine.tick();
  await engine.tick();
  const final = await view();
  assert.equal(final.state, 'finished');
  assert.match(await readFile(final.summaryPath, 'utf8'), /首轮议题[\s\S]*可以实行/);
  assert.equal((await engine.action({ action: 'read', roomId, full: true }, participant)).room.messages.length, 5);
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
  assert.equal(saved.rooms[0].members[0].status, 'failed');
  await resumed.close();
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
  assert.match(html, /创建并开始/);
  assert.doesNotMatch(html, /额度预算/);
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/)[1];
  await import('data:text/javascript,' + encodeURIComponent('if(false){' + script + '}'));
  assert.match(await fetch(url + '/').then(res => res.text()), /拉讨论组/);
  assert.equal((await request('/api/discussions', initial)).status, 401);
  const headers = { 'X-Sidecar-Token': token };
  const create = await request('/api/discussions', initial, headers);
  assert.equal(create.status, 200);
  const roomId = (await create.json()).room.id;
  assert.equal((await request('/api/discussions', { action: 'pause', roomId }, headers)).status, 200);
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
  assert.equal(selfCreate.room.backgroundStatus, 'pending');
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
  assert.equal(room.backgroundStatus, 'pending');
  await tick();
  await until(async () => (await read()).members[0].status === 'queued');
  const state = await fetch(url + '/api/state', { headers }).then(res => res.json());
  assert.equal(state.dispatchQueue[0].status, 'queued');
  assert.equal(state.dispatchQueue[0].sessionId, original);
  assert.deepEqual(native.calls, []);

  native.finish('win-codex', '旧工作轮的答复，不能用作摘要');
  await post('/api/refresh', {});
  await until(() => native.calls.length === 1);
  assert.match(native.calls[0].prompt, /问题现状、已查到的结论和目前卡点/);
  await tick();
  await until(async () => (await read()).members[0].status === 'thinking');
  native.finish('win-codex', '现状：已查到缓存滞后；卡点：等待复现。');
  await tick();
  await until(async () => (await read()).messages.some(message => message.kind === 'background'));
  await tick();
  await until(() => native.calls.some(call => call.kind === 'create'));
  const participant = native.calls.find(call => call.kind === 'create');
  assert.equal(participant.target, '101-codex');
  assert.match(participant.prompt, /首轮议题[\s\S]*已查到缓存滞后/);
  assert.doesNotMatch(participant.prompt, /旧工作轮的答复/);
  assert.equal((await read()).members[0].sessionId, original);

  native.finish('101-codex', '已给出验证办法。');
  await tick();
  await until(async () => (await read()).messages.length === 2);
  await tick();
  await until(() => native.calls.filter(call => call.kind === 'send').length === 2);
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
