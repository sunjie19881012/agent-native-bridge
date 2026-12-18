import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const html = await readFile(new URL('../src/sidecar/discussion.html', import.meta.url), 'utf8');
const common = await readFile(new URL('../src/sidecar/interface.js', import.meta.url), 'utf8');
const picker = new Function('$', 'node', 'option', 'sessions', 'dispatchSource', 'targetNames',
  common.slice(common.indexOf('function matchesPanelSource('), common.indexOf('function portrait('))
  + html.slice(html.indexOf('function recipientName('), html.indexOf('async function openSettings('))
  + 'return recipientPicker');

const current = { target: 'win-codex', sessionId: 'main', title: '原会话', workspacePath: 'E:/test' };
const other = { ...current, sessionId: 'other', title: '同端会话' };
const remote = { ...current, target: 'cage-claude', title: '其他端' };
function setup(members = []) {
  const rows = [current, other, remote, { ...other, discussion: {}, sessionId: 'dedicated', title: '专用' },
    ...Array.from({ length: 8 }, (_, i) => ({ ...other, sessionId: 'extra-' + i }))];
  function node(tag) {
    return {
      tag, value: '', children: [], setAttribute() {},
      append(el) { this.children.push(el); },
      replaceChildren(...children) { this.children = children; this.value = ''; }
    };
  }
  const root = node('div');
  const create = picker(() => root, node, (value, text) => ({ value, text }), () => rows, current, {});
  const control = create('test', current, members);
  const [label, search, select, chosen] = root.children;
  assert.deepEqual([label.tag, search.tag, select.tag], ['label', 'input', 'select']);
  assert.equal(label.htmlFor, select.id);
  const choose = value => { select.value = value; select.onchange(); };
  return { control, search, select, chosen, choose };
}

test('当前主会话主持时自动停用回传，取消或更换主持后恢复，保留手选接收方', () => {
  const { control, select, chosen, choose } = setup();
  assert.equal(control.excludedHost(), null);
  control.exclude([current]);
  assert.equal(control.read(), null);
  assert.equal(control.suppressedBy(current), true);
  assert.match(chosen.textContent, /不回传/);
  assert.ok(!select.children.some(item => item.value === '0'));
  control.exclude([other]);
  assert.deepEqual(control.read(), current);
  control.exclude([current]);
  choose('1');
  control.exclude([]);
  assert.deepEqual(control.read(), other);
  assert.deepEqual(control.excludedHost(), other);
  choose('');
  control.exclude([current]);
  control.exclude([]);
  assert.equal(control.read(), null);
});

test('设置排除参会会话和讨论专用会话，搜索保留所选，提交前按端和会话 ID 检查', () => {
  const { control, search, select } = setup([other, remote]);
  assert.deepEqual(control.read(), current);
  assert.deepEqual(select.children.map(item => item.value), ['', '0', '3', '4', '5', '6', '7', '8', '9', '10']);
  assert.ok(!select.children.some(item => item.text.includes('专用')));
  search.value = '不匹配';
  search.oninput();
  assert.deepEqual(select.children.map(item => item.value), ['', '0']);
  assert.deepEqual(control.read([{ target: remote.target, existingSessionId: current.sessionId }]), current);
  assert.throws(() => control.read([{ target: current.target, existingSessionId: current.sessionId }]), /不回传/);
});
