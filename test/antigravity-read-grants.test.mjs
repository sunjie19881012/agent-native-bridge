import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { AntigravityAcp } from '../src/adapters/antigravity-acp.mjs';
import { readRequest, regularFile } from '../src/adapters/antigravity-reads.mjs';
import { fileURLToPath } from 'node:url';

const workspace = 'E:/Fixture';
const docs = '//wsl.localhost/Ubuntu-26.04/home/demo/docs';
function request(Path) {
  return { toolCall: { name: 'read_file', kind: 'read', title: 'File ' + Path, args: { Path }, rawInput: { Path },
    locations: [{ path: Path.replaceAll('/', '\\') }] },
  options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] };
}

async function fixture(checkFile = async () => true) {
  const answers = [];
  let events, disconnect, finish, next = 0;
  const adapter = new AntigravityAcp({ catalog: () => null, checkFile, open: async (_, callback, close) => {
    events = callback;
    disconnect = close;
    return {
      notify() {},
      async request(method) {
        if (method === 'session/new') return { sessionId: 'session-' + ++next };
        if (method === 'session/prompt') return new Promise(resolve => { finish = () => resolve({ stopReason: 'end_turn' }); });
      },
      respond(id, result) { answers.push([id, result.outcome.optionId]); }
    };
  } });
  const create = async () => (await adapter.create({ workspacePath: workspace, prompt: '测试', title: '测试' })).sessionId;
  const sessionId = await create();
  const ask = (id, path, session = sessionId) => events({ id, method: 'session/request_permission',
    params: { sessionId: session, ...(typeof path === 'string' ? request(path) : path) } });
  const pending = () => adapter.pendingQuestion(sessionId);
  const answer = scope => {
    const question = pending();
    return adapter.answerQuestion(sessionId, question.id, question.options.find(o => (o.scope ?? o.id) === scope).id);
  };
  return { adapter, answers, ask, pending, answer, create, disconnect, sessionId, finish: () => finish() };
}

test('AGY directory authorization drains simultaneous reads in order and stays inside the selected directory', async () => {
  const { adapter, sessionId, ask, answers, pending, answer } = await fixture();
  ask(1, docs + '/a.md');
  ask(2, docs + '/子目录/b.md');
  ask(3, docs + '-old/c.md');
  ask(4, docs.replace('docs', 'Docs') + '/a.md');
  await tick();
  assert.deepEqual(pending().options.map(o => o.scope ?? o.id), ['allow', 'file', 'directory', 'deny']);
  const old = pending();
  assert.equal(await adapter.answerQuestion(sessionId, old.id, 'directory'), false);
  assert.equal(await answer('directory'), true);
  await tick();
  assert.deepEqual(answers, [[1, 'allow'], [2, 'allow']]);
  assert.equal(await adapter.answerQuestion(sessionId, old.id, old.options[2].id), false);
  assert.match(pending().summary, /docs-old/);
  await answer('deny');
  await tick();
  assert.match(pending().summary, /Docs/);
  await answer('allow');
  const [grant] = (await adapter.status(sessionId)).cli.readGrants;
  assert.equal(grant.path, docs.replaceAll('/', '\\'));
  const revoke = expectedWorkspace => adapter.revokeReadGrant({ sessionId, expectedWorkspace, grantId: grant.id });
  assert.equal(revoke('C:/elsewhere'), false);
  assert.equal(revoke(workspace), true);
  assert.equal(revoke(workspace), false);
  ask(5, docs + '/a.md');
  await tick();
  assert.ok(pending());
});

test('AGY file grants survive the next turn, never another file, session or connection', async () => {
  const { adapter, sessionId, ask, answers, answer, pending, finish, create, disconnect } = await fixture();
  ask(1, docs + '/a.md');
  await tick();
  await answer('allow');
  ask(2, docs + '/a.md');
  await tick();
  await answer('file');
  finish();
  await tick();
  const result = await adapter.continueCli({ sessionId, expectedWorkspace: workspace, prompt: '继续' });
  assert.equal(result.result, 'accepted');
  ask(3, docs + '/a.md');
  ask(4, docs + '/b.md');
  const other = await create();
  ask(5, docs + '/a.md', other);
  await tick();
  assert.deepEqual(answers, [[1, 'allow'], [2, 'allow'], [3, 'allow']]);
  assert.match(pending().summary, /b\.md/);
  assert.ok(adapter.pendingQuestion(other));
  disconnect();
  assert.equal(adapter.readGrants(sessionId, workspace).length, 0);
  assert.equal((await adapter.status(sessionId)).cli.readGrants, undefined);
});

test('AGY never derives a read grant from a title, an ambiguous path, a write or another tool', () => {
  for (const path of ['relative', '/tmp/a', 'C:docs/a', '//server/share/file', '//?/C:/a',
    docs + '/../private', docs + '/file:stream', docs + '/x./y', docs + '/con.txt', docs + '/x*/y']) {
    assert.equal(readRequest(request(path)), undefined, path);
  }
  assert.equal(readRequest(request('C:/a.md')).directory, undefined);
  for (const change of [
    r => { r.toolCall.kind = 'edit'; }, r => { r.toolCall.name = 'run_command'; },
    r => { r.toolCall.args.Path = 'C:/other'; }, r => { r.toolCall.rawInput.Path = 'C:/other'; },
    r => { r.toolCall.args.Command = 'test'; }, r => { r.toolCall.locations.push({ path: 'C:/other' }); },
    r => { r.options[0].kind = 'allow_always'; }, r => { r.toolCall = { title: r.toolCall.title }; }
  ]) {
    const r = request(docs + '/a.md');
    change(r);
    assert.equal(readRequest(r), undefined);
  }
});

test('AGY rechecks paths at approval and on reuse, including a revoke during validation', async () => {
  let valid = true;
  const { adapter, sessionId, ask, answers, answer, pending } = await fixture(async () => valid);
  ask(1, docs + '/a.md');
  await tick();
  valid = false;
  assert.equal(await answer('directory'), false);
  assert.equal(pending().options.length, 2);
  await answer('deny');
  valid = true;
  ask(2, docs + '/a.md');
  await tick();
  await answer('directory');
  valid = false;
  ask(3, docs + '/link.md');
  await tick();
  assert.equal(pending().options.length, 2);
  await answer('deny');
  let resolve;
  valid = new Promise(done => { resolve = done; });
  ask(4, docs + '/b.md');
  const [grant] = adapter.readGrants(sessionId, workspace);
  adapter.revokeReadGrant({ sessionId, expectedWorkspace: workspace, grantId: grant.id });
  resolve(true);
  await tick();
  assert.ok(pending());
  assert.deepEqual(answers, [[1, 'deny'], [2, 'allow'], [3, 'deny']]);
});

test('AGY cancellation during a directory check prevents a late approval', async () => {
  let resolve;
  const { adapter, ask, sessionId, answer, answers } = await fixture();
  ask(1, docs + '/a.md');
  await tick();
  adapter.checkFile = () => new Promise(done => { resolve = done; });
  const granting = answer('directory');
  const turn = (await adapter.status(sessionId)).latestTurn;
  await adapter.interrupt({ sessionId, expectedWorkspace: workspace, expectedTurnId: turn.id });
  resolve(true);
  assert.equal(await granting, false);
  assert.deepEqual(answers, []);
  assert.equal(adapter.readGrants(sessionId, workspace), undefined);
});

test('AGY verifies real Windows files and rejects missing paths', async () => {
  const path = fileURLToPath(import.meta.url);
  assert.equal(await regularFile(path), process.platform === 'win32');
  assert.equal(await regularFile(path + '.missing'), false);
});
