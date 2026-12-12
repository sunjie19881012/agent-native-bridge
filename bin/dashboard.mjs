import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAdapters } from '../src/adapters/targets.mjs';
import { readConfig, stateDirectory } from '../src/shared/config.mjs';
import { uuidPattern } from '../src/shared/state.mjs';
import { dashboardUrlFor, defaultDashboardPort, findSidecar, startOwnedSidecar, stopDashboard, validPort } from '../src/sidecar/runtime.mjs';
import { startSidecar } from '../src/sidecar/server.mjs';

const usage = '用法：node bin/dashboard.mjs [--port 17788] [--open | --status | --stop | --codex-link]';

function openBrowser(url) {
  const [command, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : process.platform === 'darwin' ? ['open', url] : ['xdg-open', url];
  const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
  child.on('error', () => { process.stderr.write('未能启动默认浏览器，请打开 ' + url + '\n'); });
  child.unref();
}

export async function runDashboard(args, env = process.env, { output = console.log, open = openBrowser } = {}) {
  const { values } = parseArgs({ args, options: {
    port: { type: 'string' }, open: { type: 'boolean' }, stop: { type: 'boolean' }, 'codex-link': { type: 'boolean' },
    status: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
  } });
  if (values.help) { output(usage); return; }
  if ([values.open, values.stop, values.status, values['codex-link']].filter(Boolean).length > 1) throw new Error(usage);
  const directory = stateDirectory(env);
  if (values.status || values.stop) {
    const result = values.stop ? await stopDashboard(directory) : await findSidecar(directory);
    output(JSON.stringify(result ?? { ok: false }));
    return;
  }
  const envPort = env.AGENT_NATIVE_BRIDGE_PORT?.trim();
  const port = Number(values.port ?? (envPort || defaultDashboardPort));
  if (!validPort(port)) throw new Error('独立看板端口必须在 1 到 65535 之间。');
  if (values['codex-link']) {
    if (!uuidPattern.test(env.CODEX_THREAD_ID)) throw new Error('请在目标 Codex 对话中生成链接，未读取到 CODEX_THREAD_ID');
    output(dashboardUrlFor(port) + '#codex=' + env.CODEX_THREAD_ID);
    return;
  }
  const app = await startOwnedSidecar(directory, async () => {
    const config = await readConfig(env);
    return startSidecar({ mode: 'standalone', port, directory, config, env, adapters: createAdapters(config, env) });
  });
  output(JSON.stringify({ ok: true, mode: app.mode, port: app.port, dashboardPort: app.dashboardPort,
    dashboardUrl: app.dashboardUrl, url: app.url, pid: app.pid ?? process.pid, reused: app.reused }));
  if (values.open) open(app.url);
  if (app.reused) return;
  function shutdown() { void app.close(); }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  app.server.once('close', () => {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
  });
  return app;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await runDashboard(process.argv.slice(2)); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
