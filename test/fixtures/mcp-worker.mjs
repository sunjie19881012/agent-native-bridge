import { Writable } from 'node:stream';
import { CageClaude } from '../../src/adapters/cage-claude.mjs';
import { runWorker } from '../../src/mcp/worker.mjs';

// 只在测试子进程模拟 Windows 的退出码，不连接 WSL、指挥中心或任何真实会话。
const mode = process.argv[2];
const exit = () => process.exit(0xc0000409 | 0);
const workspace = '/fixture';
const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const turnId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const nextTurn = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const mark = (action, callback) => process.send({ fixture: action }, callback);
if (mode === 'startup') exit();

const cage = new CageClaude({ workspacePath: workspace, credentialPath: '/fixture/unused', cageBin: 'mock' }, {
  exec(file, args, options, callback) {
    const stop = args.includes('POST');
    const next = mode === 'recovered';
    return { stdin: new Writable({
      write(chunk, encoding, done) { done(); },
      final(done) {
        done();
        if (stop && mode === 'during-stop') return mark('stop', exit);
        mark(stop ? 'stop' : 'detail');
        callback(null, JSON.stringify({ protocol: 1, status: 'completed', data: {
          http_status: 200, body: { id: sessionId, workspace, active: !stop,
            turns: [{ id: next ? nextTurn : turnId, status: stop ? 'stopped' : 'running' }] }
        } }));
      }
    }) };
  }
});

function simulateWrite(action) {
  mark(action, exit);
  return new Promise(() => {});
}

runWorker({ 'cage-claude': cage, 'win-codex': {
  async status(id) {
    mark('status');
    if (mode === 'disconnect') {
      process.disconnect();
      await new Promise(resolve => setTimeout(resolve, 1100));
      return { sessionId: id, state: 'active' };
    }
    if (mode === 'query') {
      process.stderr.write('Assertion failed: fixture-private-token\n');
      return simulateWrite('query-exit');
    }
    if (mode === 'mixed') return new Promise(() => {});
    return { sessionId: id, state: 'idle' };
  },
  create: () => simulateWrite('create')
} }, {
  env: {}, loadState: () => null,
  post: async (route, body) => {
    if (body.action === 'interrupt') {
      mark('notice');
      if (mode === 'after-stop') setTimeout(exit, 30);
    }
    return true;
  },
  queueDispatch: () => simulateWrite('send')
});
