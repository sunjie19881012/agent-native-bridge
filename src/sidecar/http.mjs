import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';

const isLoopbackHostname = name => name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name.endsWith('.localhost');

export function isLoopbackHost(host) {
  if (typeof host !== 'string' || !host || /[\s/@\\?#]/.test(host)) return false;
  try { return isLoopbackHostname(new URL('http://' + host).hostname); } catch { return false; }
}

export function isLoopbackOrigin(origin) {
  if (typeof origin !== 'string' || !origin) return false;
  try {
    const parsed = new URL(origin);
    return ['http:', 'https:'].includes(parsed.protocol) && isLoopbackHostname(parsed.hostname);
  } catch { return false; }
}

export const tokenMatches = (given, expected) => typeof given === 'string' && given.length === expected.length
  && Buffer.byteLength(given) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(given), Buffer.from(expected));

export function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

export async function bodyJson(request, limit = 256 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

export async function listenLoopback(server, port) {
  const ready = once(server, 'listening');
  server.listen({ host: '127.0.0.1', port });
  await ready;
  return server.address().port;
}
