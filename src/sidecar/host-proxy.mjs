import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { readLocalJson } from '../shared/bridge-cache.mjs';
import { validHostId } from '../shared/pairing.mjs';
import { bodyJson, isLoopbackHost, listenLoopback, sendJson, tokenMatches } from './http.mjs';
import { findSidecar, runtimeName, runtimeUrl } from './runtime.mjs';

// The Antigravity process only relays authenticated host callbacks. It must
// never serve the dashboard or acquire ownership of the standalone service.
export async function startHostProxy({ port, directory, callbacks }) {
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
          && typeof args[1] === 'string' && args[1].length <= 4000
          && (args[2]?.projectId === undefined || validHostId(args[2].projectId))) {
        await callbacks.send(args[0], args[1], { projectId: args[2]?.projectId });
        return answer(200, { value: null });
      }
      return answer(400, { error: 'invalid_callback' });
    }
    return answer(404, { error: 'not_found' });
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
