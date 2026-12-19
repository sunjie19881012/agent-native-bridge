import assert from 'node:assert/strict';
import test from 'node:test';
import { createDiscussions } from '../src/sidecar/discussions.mjs';
import { discussionDecisions } from '../src/sidecar/discussion-decisions.mjs';
import { discussionSummaryJob } from '../src/sidecar/main-notification.mjs';

const table = count => ['| # | 事项 | 本室意见 | 主持人建议 |', '|---|---|---|---|',
  ...Array.from({ length: count }, (_, i) => '| ' + (i + 1) + ' | 选择方案 ' + (i + 1) + ' | 有分歧 | 暂缓 |')].join('\n');
const host = (sequence, content) => ({ role: 'host', sequence, author: 'h', content, round: 4, to: [] });
const example = () => ({
  id: 'r', state: 'closing', title: '审稿', round: 5, phase: 'discussion', members: [
    { id: 'h', role: 'host', target: 'cage-claude', name: '主持人', sessionId: 'host-session' },
    { id: 'p', role: 'participant', target: 'win-codex', name: '约翰', sessionId: 'participant' }],
  messages: [host(13, '**六、待老板决定的事项**\n\n' + table(9) + '\n\n请结束讨论。'),
    host(14, '没有待答的问题。待老板决定的 9 项也在 #13 末尾。')],
  recipient: { target: 'win-codex', sessionId: 's', workspacePath: 'C:/demo' },
  delivery: { operationId: 'operation', deadline: 1000 }
});

test('收尾只提到编号时仍能读到全部事项，列表只返回数量，会话成员没有额外可见范围', async () => {
  const room = example();
  const engine = createDiscussions({ previous: { rooms: [room] }, adapters: {}, save: async () => {} });
  const read = viewer => engine.action({ action: 'read', roomId: room.id }, viewer);
  const { decisions } = (await read()).room;
  assert.equal(decisions.sequence, 13);
  assert.equal(decisions.items.length, 9);
  assert.deepEqual(decisions.items[0].details, [{ name: '本室意见', text: '有分歧' }, { name: '主持人建议', text: '暂缓' }]);
  const [list] = (await engine.action({ action: 'list' })).rooms;
  assert.equal(list.decisionCount, 9);
  assert.equal(list.decisions, undefined);
  assert.equal((await read(room.members[1])).room.decisions, undefined);
  assert.equal(room.decisions, undefined);
  assert.equal(room.messages.length, 2);
  await engine.close();
});

test('纪要正文的十项替代旧九项和摘要，不重复计数，明确无待决事项时清除', () => {
  const room = example();
  assert.equal(discussionDecisions(room).items.length, 9);
  room.summary = '## 结论摘要\n**待老板拍板（共 9 项）**\n1. 旧版摘要\n## 待老板决定的事项\n' + table(10)
    + '\n## 已确认任务\n无';
  const decisions = discussionDecisions(room);
  assert.equal(decisions.items.length, 10);
  assert.equal(decisions.previousCount, 9);
  assert.equal(decisions.fromMinutes, true);
  const { input } = discussionSummaryJob(room);
  assert.match(input.prompt, /10\. 选择方案 10/);
  assert.doesNotMatch(input.prompt, /旧版摘要/);
  assert.doesNotMatch(input.prompt, /已确认任务/);
  room.summary = '## 待决策\n无。';
  assert.equal(discussionDecisions(room), undefined);
  assert.doesNotMatch(discussionSummaryJob(room).input.prompt, /选择方案/);
});

test('主持人清单支持编号、列表和表格，跳过引用、代码、参与方发言和已确认任务', () => {
  const room = example();
  room.messages.push(host(15, '### 待你拍板\n1. 方案 A\n- 方案 B\n## 已确认任务\n- 其他任务'),
    host(16, '> ## 待决策\n> 1. 引文\n~~~\n## 待决策\n- 示例\n~~~'),
    { ...host(17, '## 待决策\n- 其他人的建议'), role: 'participant', author: 'p' });
  assert.deepEqual(discussionDecisions(room).items.map(r => r.title), ['方案 A', '方案 B']);
  room.messages.push(host(18, '## 待老板决定的事项\n无'));
  assert.equal(discussionDecisions(room), undefined);
});

test('主会话回传优先保留决策清单，摘要已有完整清单时不再重复', () => {
  const room = example();
  room.summary = '## 结论摘要\n请回看 #13。\n## 议题原文\n不能转发的原文';
  assert.match(discussionSummaryJob(room).input.prompt, /9\. 选择方案 9/);
  assert.doesNotMatch(discussionSummaryJob(room).input.prompt, /不能转发的原文/);
  room.summary = '## 结论摘要\n**待老板拍板（共 1 项）**\n1. 唯一事项\n## 共识\n略';
  assert.equal(discussionSummaryJob(room).input.prompt.split('唯一事项').length, 2);
});

test('纪要仅有标题或改写原意见，保留主持人逐项原话，不能按序号错配', () => {
  const room = example();
  room.messages[0].content = '## 待老板决定的事项\n' + table(2)
    .replace('有分歧 | 暂缓', '约翰主张留白；吉米尼支持补上 | 由带信人补一句');
  room.messages.push(host(15, '## 待决策\n1. 选择方案 2\n2. 选择方案 1'));
  room.summary = '## 结论摘要\n**待老板拍板**\n1. 选择方案 2\n2. 选择方案 1';
  const snapshot = discussionDecisions(room);
  assert.equal(snapshot.items[0].title, '选择方案 2');
  assert.equal(snapshot.original.sequence, 13);
  assert.equal(snapshot.original.items[0].details[1].text, '由带信人补一句');
  assert.match(discussionSummaryJob(room).input.prompt, /主持人原表 #13[^]*选择方案 1\n +本室意见：约翰主张留白；吉米尼支持补上\n +主持人建议：由带信人补一句/);
  room.summary = '## 待老板决定的事项\n' + table(2);
  assert.match(discussionSummaryJob(room).input.prompt, /主持人建议：暂缓[^]*主持人原表 #13[^]*带信人/);
  room.summary = '## 待老板决定的事项\n无';
  assert.doesNotMatch(discussionSummaryJob(room).input.prompt, /带信人/);
});

test('摘要与表格题目相同也回传完整意见，大表最后的建议不会被截断', () => {
  const room = example();
  room.summary = '## 结论摘要\n**待老板拍板**\n1. 选择方案 1\n## 待老板决定的事项\n'
    + table(1).replace('有分歧', '讨论'.repeat(2100)).replace('暂缓', '保留原方案');
  const { input } = discussionSummaryJob(room);
  assert.match(input.prompt, /本室意见：讨论[^]*主持人建议：保留原方案/);
});

test('摘要与纪要项数相同但内容不同，保留新清单和摘要上下文，忽略议题引用', () => {
  const room = example();
  room.summary = '## 结论摘要\n保留结论\n**待老板拍板**\n1. 过期事项\n\n**共识**\n保留依据\n'
    + '## 议题原文\n**待决策**\n- 原议题\n## 待老板决定的事项\n' + table(1);
  const { input } = discussionSummaryJob(room);
  assert.match(input.prompt, /选择方案 1[\s\S]*保留结论[\s\S]*保留依据/);
  assert.doesNotMatch(input.prompt, /过期事项|原议题/);
  room.summary = '## 结论摘要\n待老板决定的事项：无\n## 待老板决定的事项\n' + table(1);
  assert.doesNotMatch(discussionSummaryJob(room).input.prompt, /事项：无/);
  room.summary = '## 议题原文\n**待决策**\n- 原议题';
  assert.equal(discussionDecisions(room).items.length, 9);
});

test('摘要超长时清单优先回传，保留截取提示', () => {
  const room = example();
  room.summary = '## 结论摘要\n' + '内容'.repeat(2100) + '\n**待老板拍板**\n1. 重要事项';
  const { input } = discussionSummaryJob(room);
  assert.match(input.prompt, /重要事项[\s\S]*摘要已截取/);
});
