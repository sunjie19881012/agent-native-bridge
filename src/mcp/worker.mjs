import { pathToFileURL } from 'node:url';
import { createAdapters } from '../adapters/targets.mjs';
import { startRemoteWatcher } from '../adapters/remote-watcher.mjs';
import { readConfig } from '../shared/config.mjs';
import { errorDetails } from '../shared/errors.mjs';
import { createToolInvoker } from './server.mjs';

function send(packet) {
  if (process.connected) process.send(packet, error => {
    if (error && process.connected) process.disconnect();
  });
}

// 只有已通过宿主 MCP 参数校验的调用进入这里，协议握手、工具列表和连接由父进程持有。
export function runWorker(adapters, options) {
  const invoke = createToolInvoker(adapters, options);
  process.once('disconnect', async () => {
    await Promise.allSettled(Object.values(adapters).map(adapter => adapter.close?.()));
  });
  process.on('message', async ({ id, name, args }) => {
    try {
      const value = await invoke(name, args, phase => send({ id, phase }));
      send({ id, value });
    } catch (error) {
      send({ id, error: errorDetails(error) });
    }
  });
  send({ ready: true });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const config = await readConfig();
  runWorker(createAdapters(config), {
    excludedTargets: new Set(process.argv.slice(2)),
    launchWatcher: input => startRemoteWatcher(config.remote, input)
  });
}
