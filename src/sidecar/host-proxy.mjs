import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { liveInterface } from './interface.mjs';
import { readLocalJson } from '../shared/bridge-cache.mjs';
import { validHostId } from '../shared/pairing.mjs';
import { bodyJson, isLoopbackHost, listenLoopback, sendJson, tokenMatches } from './http.mjs';
import { findSidecar, runtimeName, runtimeUrl } from './runtime.mjs';

// Leave room for Windows argument quoting, executable path and conversation ID.
export const desktopMessageLimit = 12_000;
const reads = new Set(['/api/state', '/api/summary', '/api/projects']);
const writes = new Set(['/api/refresh', '/api/prefs', '/api/create', '/api/agy-cli', '/api/answer',
  '/api/dispatch-queue', '/api/dispatch-queue/edit', '/api/turn-control', '/api/review-triage', '/api/discussions', '/api/cage-quota/reset']);
const hostHeaders = ['content-type', 'x-agy-conversation-id', 'x-agy-project-id', 'x-agy-background-poll', 'x-agy-draft-batch'];

// Serve the shared UI only. The standalone process owns all state and workers.
export async function startHostProxy({ port, directory, callbacks, uiToken }) {
  const currentPages = uiToken && await liveInterface();
  const callbackToken = randomBytes(32).toString('hex');
  let selectedPort;
  let closing = false;
  let closePromise;
  let attached;

  const server = http.createServer((request, response) => {
    void forward(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) {
        sendJson(response, 503, { error: 'sidecar_unavailable', message: 'Agent指挥中心正在恢复连接。' });
      }
    });
  });

  async function forward(request, response) {
    const answer = (status, value) => sendJson(response, status, value);
    if (!isLoopbackHost(request.headers.host)) return answer(403, { error: 'invalid_host' });
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'POST' && url.pathname === '/api/host-callback') {
      if (!tokenMatches(request.headers['x-bridge-callback-token'], callbackToken)) return answer(401, { error: 'invalid_token' });
      const body = await bodyJson(request);
      const args = body?.args;
      if (!Array.isArray(args)) return answer(400, { error: 'invalid_callback' });
      if (body.action === 'running' && args.length === 0) return answer(200, { value: await callbacks.running() ?? null });
      if (body.action === 'conversation' && args.length === 1 && validHostId(args[0])) {
        return answer(200, { value: await callbacks.conversation(args[0]) ?? null });
      }
      if (body.action === 'send' && args.length === 3 && validHostId(args[0])
          && typeof args[1] === 'string' && args[1].length <= desktopMessageLimit
          && (args[2]?.projectId === undefined || validHostId(args[2].projectId))) {
        await callbacks.send(args[0], args[1], { projectId: args[2]?.projectId });
        return answer(200, { value: null });
      }
      return answer(400, { error: 'invalid_callback' });
    }
    if (!currentPages) return answer(404, { error: 'not_found' });
    if (request.method === 'GET' && ['/', '/ui.html', '/discussion.html'].includes(url.pathname)) {
      const pages = await currentPages(true);
      // The host may inject its token after the shell loads. Never embed a service token.
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
      return response.end(url.pathname === '/discussion.html' ? pages.discussion : pages.dashboard);
    }
    if (!(request.method === 'GET' && reads.has(url.pathname))
        && !(request.method === 'POST' && writes.has(url.pathname))) return answer(404, { error: 'not_found' });
    if (!tokenMatches(request.headers['x-sidecar-token'], uiToken)) return answer(401, { error: 'invalid_token' });
    const current = await findSidecar(directory);
    const runtime = current?.mode === 'standalone' && await readLocalJson(runtimeName, { directory });
    if (!runtime || runtime.port !== current.port || runtime.pid !== current.pid || runtime.port === selectedPort
        || !/^[a-f0-9]{64}$/.test(runtime.nudgeToken ?? '')) return answer(503, { error: 'sidecar_unavailable' });
    if (response.destroyed) return;
    const headers = Object.fromEntries(hostHeaders.filter(key => typeof request.headers[key] === 'string')
      .map(key => [key, request.headers[key]]));
    headers['x-bridge-relay-token'] = runtime.nudgeToken;
    url.searchParams.delete('dashboard');
    url.searchParams.delete('token');
    const panelVersion = (await currentPages()).version;
    const upstream = http.request({ hostname: '127.0.0.1', port: runtime.port, method: request.method,
      path: url.pathname + url.search, headers }, reply => {
      response.writeHead(reply.statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Panel-Version': panelVersion });
      reply.on('error', () => response.destroy());
      reply.pipe(response);
    });
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!response.headersSent && !response.destroyed) answer(503, { error: 'sidecar_unavailable' });
      else response.destroy();
    });
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  }

  async function attach(current, detach = false) {
    if (current?.mode !== 'standalone') return;
    const runtime = await readLocalJson(runtimeName, { directory });
    if (runtime?.port !== current.port || runtime.pid !== current.pid || !/^[a-f0-9]{64}$/.test(runtime.nudgeToken ?? '')) return;
    if (!detach && attached?.key === runtime.nudgeToken && attached.at + 4000 > Date.now()) return;
    try {
      const response = await fetch(runtimeUrl(runtime.port) + '/api/host-attach', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(800),
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Relay-Token': runtime.nudgeToken },
        body: JSON.stringify({ port: selectedPort, token: callbackToken, detach, desktopMessageLimit })
      });
      if (response.ok) attached = detach ? undefined : { key: runtime.nudgeToken, at: Date.now() };
    } catch { /* the owner may close between discovery and attach */ }
  }

  selectedPort = await listenLoopback(server, port);
  let checking = false;
  async function checkOwner() {
    if (closing || checking) return;
    checking = true;
    try {
      const current = await findSidecar(directory);
      if (closing) return;
      if (current) await attach(current);
    } finally {
      checking = false;
    }
  }
  await checkOwner();
  const monitor = setInterval(() => { void checkOwner(); }, 1000);
  monitor.unref();
  return {
    port: selectedPort, server, mode: 'proxy',
    close() {
      return closePromise ??= (async () => {
        closing = true;
        clearInterval(monitor);
        await new Promise(resolve => server.close(resolve));
        if (attached) await attach(await findSidecar(directory), true);
      })();
    }
  };
}
