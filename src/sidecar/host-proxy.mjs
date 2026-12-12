import { randomBytes } from 'node:crypto';
import { interfacePages } from './interface.mjs';
import http from 'node:http';
import { readLocalJson } from '../shared/bridge-cache.mjs';
import { validHostId } from '../shared/pairing.mjs';
import { bodyJson, isLoopbackHost, listenLoopback, sendJson, tokenMatches } from './http.mjs';
import { findSidecar, runtimeName, runtimeUrl, validPort } from './runtime.mjs';

const pages = new Set(['/', '/ui.html']);
const reads = new Set(['/api/health', '/api/state', '/api/summary', '/api/projects']);
const writes = new Set(['/api/refresh', '/api/prefs', '/api/create', '/api/agy-cli']);
const hostHeaders = ['content-type', 'x-agy-conversation-id', 'x-agy-project-id', 'x-agy-background-poll', 'x-agy-draft-batch'];
const responseHeaders = ['content-type', 'cache-control', 'x-content-type-options', 'x-frame-options'];

export async function startHostProxy({ port, directory, uiToken, start, warn, callbacks }) {
  const { dashboard: shell } = await interfacePages();
  const callbackToken = randomBytes(32).toString('hex');
  let selectedPort;
  let handleOwned;
  let owner;
  let takingOver;
  let closing = false;
  let closePromise;
  let attached;

  const server = http.createServer((request, response) => {
    if (handleOwned) {
      void handleOwned(request, response);
      return;
    }
    void forward(request, response).catch(() => {
      if (!response.headersSent && !response.destroyed) {
        sendJson(response, 503, { error: 'sidecar_unavailable', message: 'Agent指挥中心正在恢复连接。' });
      }
    });
  });

  function takeOwnership() {
    if (closing || owner) return;
    takingOver ??= start({ server, setHandler(handler) { handleOwned = handler; } })
      .then(app => { if (!app.reused) owner = app; })
      .catch(error => warn('Agent指挥中心接管暂未完成（' + (error.code ?? 'sidecar_unavailable') + '）。'))
      .finally(() => { takingOver = undefined; });
  }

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
          && typeof args[1] === 'string' && args[1].length <= 4000
          && (args[2]?.projectId === undefined || validHostId(args[2].projectId))) {
        await callbacks.send(args[0], args[1], { projectId: args[2]?.projectId });
        return answer(200, { value: null });
      }
      return answer(400, { error: 'invalid_callback' });
    }
    const page = request.method === 'GET' && pages.has(url.pathname);
    const permitted = page || (request.method === 'GET' && reads.has(url.pathname))
      || (request.method === 'POST' && writes.has(url.pathname));
    if (!permitted) return answer(404, { error: 'not_found' });
    const authorized = uiToken && (tokenMatches(request.headers['x-sidecar-token'], uiToken)
      || (page && tokenMatches(url.searchParams.get('token'), uiToken)));
    if (!authorized) {
      // The embedded client can receive its token after loading this public HTML.
      if (!page) return answer(401, { error: 'invalid_token' });
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' });
      return response.end(shell);
    }
    const current = await findSidecar(directory);
    if (handleOwned) return void handleOwned(request, response);
    const runtime = current && await readLocalJson(runtimeName, { directory });
    if (!runtime || runtime.pid !== current.pid || runtime.port !== current.port || !validPort(runtime.port)
        || runtime.port === selectedPort || !/^[a-f0-9]{64}$/.test(runtime.nudgeToken ?? '')) {
      takeOwnership();
      return answer(503, { error: 'sidecar_unavailable', message: 'Agent指挥中心正在恢复连接。' });
    }
    if (request.destroyed || response.destroyed) return;

    const headers = Object.fromEntries(hostHeaders.filter(key => typeof request.headers[key] === 'string')
      .map(key => [key, request.headers[key]]));
    headers['x-bridge-relay-token'] = runtime.nudgeToken;
    url.searchParams.delete('token');
    url.searchParams.delete('dashboard');
    const upstream = http.request({
      hostname: '127.0.0.1', port: runtime.port, method: request.method, path: url.pathname + url.search, headers
    }, reply => {
      const headers = Object.fromEntries(responseHeaders.filter(key => typeof reply.headers[key] === 'string')
        .map(key => [key, reply.headers[key]]));
      response.writeHead(reply.statusCode, headers);
      reply.on('error', () => response.destroy());
      reply.pipe(response);
    });
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!response.headersSent && !response.destroyed) answer(503, { error: 'sidecar_unavailable' });
      else if (!response.destroyed) response.destroy();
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
        body: JSON.stringify({ port: selectedPort, token: callbackToken, detach })
      });
      if (response.ok) attached = detach ? undefined : { key: runtime.nudgeToken, at: Date.now() };
    } catch { /* the owner may close between discovery and attach */ }
  }

  selectedPort = await listenLoopback(server, port);
  let checking = false;
  async function checkOwner() {
    if (closing || checking || handleOwned) return;
    checking = true;
    try {
      const current = await findSidecar(directory);
      if (closing) return;
      if (!current) takeOwnership();
      else await attach(current);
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
        await takingOver;
        if (owner) await owner.close();
        else {
          await new Promise(resolve => server.close(resolve));
          if (attached) await attach(await findSidecar(directory), true);
        }
      })();
    }
  };
}
