import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const page = await readFile(new URL('../src/sidecar/discussion.html', import.meta.url), 'utf8');
const source = page.slice(page.indexOf('function fileSize('), page.indexOf('function fileControls('));
const selectFiles = new Function(source + 'return selectFiles')();
const MiB = 1024 * 1024;

test('混选超限文件时保留草稿，继续添加后面的合规文件并指出具体原因', () => {
  const draft = [{ name: '之前的附件.md', size: 1024 }];
  const image = { name: '图片.png', size: 4 * MiB };
  const result = selectFiles(draft, [{ name: '原稿.zip', size: 5 * MiB }, image]);
  assert.deepEqual(result.files, [draft[0], image]);
  assert.equal(draft.length, 1);
  assert.match(result.errors[0], /原稿.zip.*5 MiB.*未添加.*单个.*4 MiB/);
});

test('合计上限为 16 MiB，跳过超额附件后仍能加入恰好放得下的附件', () => {
  const draft = Array.from({ length: 4 }, (_, i) => ({ name: String(i), size: 4 * MiB - 1 }));
  const last = { name: '尾注.txt', size: 4 };
  const result = selectFiles(draft, [{ name: '插图.jpg', size: 5 }, last]);
  assert.deepEqual(result.files, [...draft, last]);
  assert.match(result.errors[0], /插图.jpg.*合计.*16 MiB.*超出 1 B/);
  const over = selectFiles([], [{ name: '文件.zip', size: 4 * MiB + 1 }]);
  assert.match(over.errors[0], /单个.*4 MiB.*超出 1 B/);
});

test('只拒绝超过 8 个的部分，移除后可重新添加', () => {
  const files = Array.from({ length: 9 }, (_, i) => ({ name: '文件' + (i + 1), size: 1 }));
  const result = selectFiles(files.slice(0, 7), files.slice(7));
  assert.deepEqual(result.files, files.slice(0, 8));
  assert.match(result.errors[0], /文件9.*最多.*8/);
  assert.deepEqual(selectFiles(result.files.slice(1), [files[8]]), { files: files.slice(1), errors: [] });
});
