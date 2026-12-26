import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const page = await readFile(new URL('../src/sidecar/discussion.html', import.meta.url), 'utf8');
test('思考中显示实测用量，采样异常和暂未上报分别提示，结束后收起', () => {
  const update = new Function(page.slice(page.indexOf('function updateProgress('), page.indexOf('function renderMembers('))
    + '\nreturn updateProgress;')();
  const line = { toggleAttribute(key, value) { this[key] = value; } };
  const member = { target: 'cage-claude', progress: { quietSeconds: 4, elapsedSeconds: 4 } };
  update(line, member);
  assert.equal(line.textContent, '已用 4秒\n等待首次上报');
  member.progress.activity = 12;
  update(line, member);
  assert.equal(line.textContent, '已用 4秒\n活动 12 次');
  delete member.progress.activity;
  for (const [tokens, label] of [[999, '999'], [1000, '1.0k'], [1150, '1.2k'], [12386, '12.4k']]) {
    member.progress.tokens = tokens;
    update(line, member);
    assert.equal(line.textContent, '已用 4秒 · ' + label);
    assert.ok(line.title.startsWith('本轮累计 ' + label + '（含缓存读写）'));
  }
  Object.assign(member.progress, { tokens: 1234, tools: 3, finishedTools: 2, replyLength: 453, elapsedSeconds: 71 });
  update(line, member);
  assert.equal(line.textContent, '已用 1分11秒 · 1.2k\n工具 2/3 · 回复 453 字');
  member.progress.quietSeconds = 33;
  member.progress.pendingRequest = 2;
  update(line, member);
  assert.match(line.textContent, /33秒无新活动/);
  assert.match(line.textContent, /第 2 次请求，待回执/);
  member.progress.stale = true;
  update(line, member);
  assert.doesNotMatch(line.textContent, /待回执/);
  assert.match(line.textContent, /状态待核实/);
  update(line, {});
  assert.equal(line.hidden, true);
});

test('房间按状态归类，旧讨论自动归档，待审批和回传异常优先于隐藏', () => {
  const group = new Function(page.slice(page.indexOf('function roomGroup('), page.indexOf('function inRoomScope('))
    + 'return roomGroup')();
  assert.equal(group({ state: 'running' }), 'active');
  assert.equal(group({ state: 'paused' }), 'paused');
  assert.equal(group({ state: 'running', hidden: true }), 'hidden');
  assert.equal(group({ state: 'running', hidden: true, approval: true }), 'attention');
  assert.equal(group({ state: 'finished' }), 'archive');
  assert.equal(group({ state: 'finished', delivery: 'sent' }), 'archive');
  assert.equal(group({ state: 'finished', delivery: 'queued' }), 'closing');
  for (const delivery of ['failed', 'unknown']) {
    assert.equal(group({ state: 'finished', hidden: true, delivery }), 'attention');
  }
});

const source = page.slice(page.indexOf('function participation('), page.indexOf('function filterSpeaker('));
const { participation, readingDefaults, roundOpen } = new Function(source + 'return { participation, readingDefaults, roundOpen }')();

test('按发言人统计，忽略就绪、背景和召回通知，迟到的回复归入原轮次', () => {
  const room = {
    members: [{ id: 'a' }, { id: 'b' }, { id: 'c', joining: true }],
    phase: 'discussion', round: 20,
    messages: [
      { author: 'a', round: 0, kind: 'readiness' },
      { author: 'a', round: 1, kind: 'background' },
      { author: 'b', round: 1 }, { author: 'b', round: 1 },
      { author: 'owner', round: 2 }, { author: 'system', round: 2, kind: 'recall' },
      { author: 'a', round: 19 }, { author: 'a', round: 2 }
    ]
  };
  const before = structuredClone(room);
  const { rounds, stats } = participation(room);
  assert.deepEqual(rounds.map(row => row.number), [0, 1, 2, 19, 20]);
  assert.deepEqual(rounds.map(row => [...row.speakers]), [[], ['b'], ['a'], ['a'], []]);
  assert.deepEqual(rounds[2].entries.map(row => row.author), ['owner', 'system', 'a']);
  assert.equal(rounds[1].knownRoster, false);
  assert.deepEqual(rounds[1].roster.map(member => member.id), ['b']);
  assert.equal(rounds[2].knownRoster, true);
  assert.deepEqual(rounds.at(-1).roster.map(member => member.id), ['a', 'b']);
  assert.deepEqual([...stats.values()], [{ count: 2, last: 19 }, { count: 2, last: 1 }, { count: 0, last: 0 }]);
  assert.deepEqual(room, before);
});

test('定向轮次只计算被点名者，后续公开讨论仍按全员统计', () => {
  const room = {
    members: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    phase: 'discussion', round: 12, directedRounds: { 12: ['a'] },
    messages: [{ author: 'owner', round: 11, to: ['a'] }]
  };
  const current = participation(room).rounds.at(-1);
  assert.equal(current.knownRoster, true);
  assert.deepEqual(current.roster.map(member => member.id), ['a']);
  assert.equal(current.speakers.size, 0);
  room.messages.push({ author: 'a', round: 12 });
  room.round = 13;
  const { rounds, stats } = participation(room);
  assert.equal(rounds[1].speakers.size, 1);
  assert.equal(rounds[1].roster.length, 1);
  assert.equal(rounds[2].roster.length, 3);
  assert.equal(stats.get('b').count, 0);
});

test('精简只自动展开当前轮，手动选择优先，完整和成员筛选可查全部历史', () => {
  const view = readingDefaults();
  for (const current of [1, 6, 20, 40]) {
    for (let i = 1; i <= current; i++) assert.equal(roundOpen(i, current, view), i === current);
  }
  view.rounds.set(2, true);
  view.rounds.set(20, false);
  assert.ok(roundOpen(2, 20, view));
  assert.ok(!roundOpen(20, 20, view));
  assert.ok(roundOpen(2, 21, view));
  assert.ok(roundOpen(21, 21, view));
  assert.ok(roundOpen(1, 40, { ...view, full: true }));
  assert.ok(roundOpen(1, 40, { ...view, speaker: 'b' }));
  assert.ok(!roundOpen(2, 20, readingDefaults()));
  assert.deepEqual(participation({ members: [], messages: [], phase: 'approve', round: 1 }).rounds, []);
});
