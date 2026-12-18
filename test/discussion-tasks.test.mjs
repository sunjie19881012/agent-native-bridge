import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { discussionTasks } from '../src/sidecar/discussion-tasks.mjs';

const people = [
  { id: 'a', name: '约翰', target: 'win-codex' },
  { id: 'b', name: '小深', nickname: '大肥鱼', target: 'win-dsh' }
];
const page = await readFile(new URL('../src/sidecar/discussion.html', import.meta.url), 'utf8');

test('成员浮层选定 xhigh 后，邀请卡确认携带修改；恢复原值不覆盖，切换会话不误投', async () => {
  const controls = await readFile(new URL('../src/sidecar/interface.js', import.meta.url), 'utf8');
  const source = page.slice(page.indexOf('function settingsNotice'), page.indexOf('function memberActions'));
  const member = { id: 'm3', sessionId: 'gemini', joining: true, ready: { model: 'gemini-4-neon', thinking: 'high' } };
  const room = { id: 'active', members: [member] };
  const calls = [], notices = [];
  const ui = new Function('room', 'roomAction', 'status', controls + '\n' + source
    + '\nreturn { updateJoinDraft, confirmJoin, joinLabel, joinSummary };')(room, (...args) => calls.push(args), text => notices.push(text));
  const model = { value: member.ready.model, original: member.ready.model, approval: { value: 'auto', original: 'default' } };
  const effort = { value: 'xhigh', original: 'high' };
  ui.updateJoinDraft(member, model, effort);
  assert.match(ui.joinSummary(member), /xhigh.*Auto/);
  assert.equal(ui.joinLabel(member), '核对并加入');
  ui.confirmJoin(structuredClone(member), room);
  assert.deepEqual(calls[0], ['confirm-join', { memberId: 'm3', expectedSessionId: 'gemini', thinking: 'xhigh', approvalMode: 'auto' }]);
  model.approval.value = 'default';
  effort.value = 'high';
  ui.updateJoinDraft(member, model, effort);
  ui.confirmJoin(member, room);
  assert.deepEqual(calls[1], ['confirm-join', { memberId: 'm3', expectedSessionId: 'gemini' }]);
  ui.confirmJoin({ ...member, sessionId: 'old' }, room);
  assert.equal(calls.length, 2);
  assert.equal(notices.length, 1);
});

test('派单候选仅排除指定会话，讨论室可搜索并选中置顶的当前会话，长路径和状态分开显示', async () => {
  const controls = await readFile(new URL('../src/sidecar/interface.js', import.meta.url), 'utf8');
  const source = page.slice(page.indexOf('const choiceStates'), page.indexOf('let drafts ='));
  const current = { target: 'win-codex', sessionId: 'main', title: '制作汇报', state: 'unknown', workspacePath: 'E:/' + 'work/'.repeat(50) };
  const rows = [{ ...current, sessionId: 'other', title: '复核' }, current];
  const button = (text, click, pressed) => ({ click, pressed, append(...parts) { this.parts = parts; } });
  const render = new Function('sessions', 'button', 'dispatchSource', controls
    + '\nconst targetNames = {}, node = (tag, text, cls) => ({ text, cls });\n' + source + '\nreturn renderChoices;')(() => rows, button, current);
  let chosen, options;
  const args = { filters: { replaceChildren() {} }, search: { value: '' }, allowed: ['win-codex'],
    list: { replaceChildren(...values) { options = values; } }, chooseSession: row => { chosen = row; } };
  render({ ...args, exclude: current });
  assert.equal(options.length, 1);
  assert.equal(options[0].parts[0].text, '复核');
  render(args);
  assert.deepEqual(options[0].parts.map(part => part.text), ['当前会话 · 制作汇报', '待确认', 'win-codex · ' + current.workspacePath]);
  assert.ok(options[0].title.includes(current.workspacePath));
  args.search.value = '制作';
  render(args);
  assert.equal(options.length, 1);
  options[0].click();
  assert.equal(chosen, current);
});

test('批量派单途中切换到下一单的目标会话，跳过该单并允许改派', async () => {
  const controls = await readFile(new URL('../src/sidecar/interface.js', import.meta.url), 'utf8');
  const submitCode = page.slice(page.indexOf('async function submitDrafts'), page.indexOf("$('dispatch-dialog').oncancel"));
  const dispatchSource = { target: 'cage-claude', sessionId: 'start' };
  const drafts = ['one', 'two'].map(sessionId => ({ editor: {}, count: () => 1,
    request: () => ({ target: 'cage-claude', sessionId }) }));
  const calls = [];
  const send = async body => {
    calls.push(body.sessionId);
    dispatchSource.sessionId = 'two';
    return { result: 'accepted' };
  };
  const submit = new Function('drafts', 'discuss', 'dispatchSource', controls
    + '\nlet sending = false, currentDraft = drafts[0]; const $ = () => ({querySelector:()=>({}), close() {}}), status = ()=>{},'
    + 'refreshDrafts = ()=>{}, chooseDraft = ()=>{}, readableError = s=>s;\n' + submitCode + '\nreturn submitDrafts;')(drafts, send, dispatchSource);
  await submit(true);
  assert.deepEqual(calls, ['one']);
  assert.equal(drafts[1].locked, false);
  assert.match(drafts[1].notice, /当前会话/);
  // 只允许讨论室内明确选中的当前会话，独立派单和仅有讨论室 ID 的草稿仍拦截。
  drafts[1].selectedCurrent = true;
  await submit(true);
  assert.deepEqual(calls, ['one']);
  drafts[1].request = () => ({ target: 'cage-claude', sessionId: 'two', roomId: 'room' });
  drafts[1].selectedCurrent = false;
  await submit(true);
  assert.deepEqual(calls, ['one']);
  drafts[1].selectedCurrent = true;
  await submit(true);
  assert.deepEqual(calls, ['one', 'two']);
});

test('讨论中的主持人发言只从明确的已确认任务段落生成草稿', () => {
  const note = '约翰：一个想法\n## 下一步\n- 约翰：待评估\n';
  assert.deepEqual(discussionTasks(note, people, { confirmedOnly: true }), []);
  const confirmed = note + '### 已确认任务\n- 约翰：更新索引\n### 待你拍板\n- 约翰：发布';
  assert.deepEqual(discussionTasks(confirmed, people, { confirmedOnly: true }),
    [{ memberId: 'a', owner: '约翰', prompt: '更新索引' }]);
});

test('只提取已确认任务，以房间成员编号归属，保留验收条件并去重', () => {
  const tasks = discussionTasks([
    '## 分工', '- 约翰：旧提案', '## 已确认任务',
    '|任务内容|负责人|验收标准|交付物|', '|---|---|---|---|',
    '|索引|**@约翰**|支持 A\\|B|模块|', '|索引|win-codex|支持 A\\|B|模块|',
    '|测试|约翰|||', '|审查|大肥鱼|确认是否可用|报告|',
    '|上线|小深|待老板确认||', '## 待老板拍板', '- 约翰：开启同步'
  ].join('\n'), people);
  assert.deepEqual(tasks, [
    { memberId: 'a', owner: '约翰', prompt: '索引\n交付物：模块\n验收标准：支持 A|B' },
    { memberId: 'a', owner: '约翰', prompt: '测试' },
    { memberId: 'b', owner: '小深', prompt: '审查\n交付物：报告\n验收标准：确认是否可用' }
  ]);
});

test('兼容旧纪要的编号、加粗分工和清单，忽略示例、未定项及已完成任务', () => {
  const tasks = discussionTasks([
    '### 三、任务分工', '1. **@约翰**：实现索引', '- [ ] 小深负责审查', '- [x] 小深：已做',
    '> 约翰：引文', '~~~', '- 约翰：示例', '~~~', '**待老板拍板**', '1. 约翰：上线'
  ].join('\n'), people);
  assert.deepEqual(tasks.map(t => [t.memberId, t.prompt]), [['a', '实现索引'], ['b', '审查']]);
  assert.equal(discussionTasks('## 共识\n选 B\n## 已确认任务\n无', people).length, 0);
  assert.equal(discussionTasks('## 分歧\n约翰：采用 A\n## 待拍板\n约翰：上线', people).length, 0);
});

test('有共识但没有分工的旧纪要给出未勾选草稿，重名负责人不猜目标会话', () => {
  assert.deepEqual(discussionTasks('## 结论\n支持离线检索\n## 待确认\n是否同步', people),
    [{ owner: '待分配', prompt: '支持离线检索', suggested: true }]);
  const tasks = discussionTasks('## 分工\n- @大肥鱼：审查', [...people, { id: 'c', name: '大肥鱼' }]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].memberId, undefined);
});

test('发送提示与键盘行为一致，保留换行、输入法确认和防重复发送', () => {
  assert.match(page, /Ctrl \+ Enter 发送，Enter 换行/);
  const post = { hidden: false, count: 0, requestSubmit() { this.count++; } };
  const submit = { disabled: false };
  const script = page.slice(page.indexOf("message.addEventListener('keydown'"), page.indexOf("message.addEventListener('input'"));
  let keydown;
  new Function('message', '$', script)({ addEventListener: (_, handle) => { keydown = handle; } }, id => id === 'post' ? post : submit);
  const enter = extra => keydown({ key: 'Enter', ctrlKey: true, preventDefault() {}, ...extra });
  for (const extra of [{ ctrlKey: false }, { shiftKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }, { repeat: true }]) enter(extra);
  submit.disabled = true;
  enter();
  submit.disabled = false;
  assert.equal(post.count, 0);
  enter();
  assert.equal(post.count, 1);
});

test('批量派单先检查所有目标，只重试明确未送达的草稿，已建会话与未知回执不重复派发', async () => {
  const calls = [];
  const drafts = ['甲', '乙', '丙', '丁', '戊'].map(name => ({
    name, editor: {}, count: () => 1, operationId: name,
    request() { return { name, operationId: this.operationId }; }
  }));
  let invalid = true;
  drafts[3].request = () => {
    if (invalid) throw Error('缺少工作区');
    return { name: '丁' };
  };
  const send = async body => {
    calls.push(body);
    if (body.name === '甲') return { result: 'created', promptDelivery: { result: 'accepted' } };
    if (body.name === '乙' && body.operationId === '乙') return { result: 'not_sent' };
    if (body.name === '丙') return { result: 'created', promptDelivery: { result: 'not_sent' } };
    if (body.name === '丁') throw Error('连接已断开');
    return { result: 'queued' };
  };
  const source = page.slice(page.indexOf('async function submitDrafts'), page.indexOf("$('dispatch-dialog').oncancel"));
  const submit = new Function('drafts', 'discuss', 'let sending = false, currentDraft = drafts[0]; const $ = () => ({querySelector:()=>({})}),'
    + 'refreshDrafts = ()=>{}, chooseDraft = ()=>{}, readableError = s=>s;\n' + source + '\nreturn submitDrafts;')(drafts, send);
  await submit(true);
  assert.equal(calls.length, 0);
  invalid = false;
  await Promise.all([submit(true), submit(true)]);
  assert.deepEqual(drafts.map(d => d.receipt), ['已受理', '未完成', '待核对', '待核对', '已排队']);
  await submit(true);
  assert.deepEqual(calls.map(c => c.name), ['甲', '乙', '丙', '丁', '戊', '乙']);
  assert.notEqual(calls.at(-1).operationId, '乙');
});
