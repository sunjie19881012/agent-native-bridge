import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

for (const embed of ['dsh', '101-dsh']) test(embed + ' 侧栏按会话单例打开，切换时换新面板，卸载时取消监听', () => {
  const script = readFileSync(new URL('../plugins/dsh/client.js', import.meta.url), 'utf8');
  const plugin = JSON.parse(readFileSync(new URL('../plugins/dsh/package.json', import.meta.url)));
  const react = { createElement: (type, props, ...children) => ({ type, props, children }),
    useState: value => [value], useEffect() {} };
  let module, tab, listener, sessionId;
  const cleanup = [], opened = [];
  const sidebar = {
    registerTab(value) { tab = value; return () => { tab = null; }; },
    subscribeState(fn) { listener = fn; return () => { listener = null; }; },
    getSnapshot: () => ({ sessionId }),
    openTab({ type }, scope) {
      assert.equal(type, tab.id);
      opened.push(scope.sessionId);
      listener();
    }
  };
  const window = { __ModuleLoader__: { load(value) { module = value; } } };
  const location = new URL(embed === 'dsh' ? 'dsh-app://app/' : 'http://127.0.0.1:3081/');
  new Function('window', 'location', script)(window, location);
  assert.equal(module.id, plugin.name);
  const client = module.factory(name => { assert.equal(name, 'react'); return react; });
  client.apply({ get: name => name === 'betterSidebar' && sidebar, effect: fn => cleanup.push(fn()) });
  assert.ok(tab.single);
  const frame = id => tab.component({ scope: { sessionId: id }, visible: true }).children.at(-1).props;
  for (sessionId of ['one', 'one', 'two', undefined, 'one']) listener();
  assert.deepEqual(opened, ['one', 'two', 'one']);
  assert.notEqual(frame('one').key, frame('two').key);
  assert.equal(frame('one').src, 'http://127.0.0.1:17788/?dashboard=1&embed=' + embed);
  const sent = [];
  frame('two').onLoad({ currentTarget: { contentWindow: { postMessage: (...args) => sent.push(args) } } });
  assert.deepEqual(sent, [[{ kind: 'dsh-conversation', sessionId: 'two' }, 'http://127.0.0.1:17788']]);
  cleanup.reverse().forEach(dispose => dispose());
  assert.equal(listener, null);
  assert.equal(tab, null);
});
