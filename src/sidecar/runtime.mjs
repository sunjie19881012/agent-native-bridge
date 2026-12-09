import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readLocalJson } from '../shared/bridge-cache.mjs';

export const runtimeName = 'sidecar-runtime.json';
export const runtimeUrl = port => 'http://127.0.0.1:' + port;
export const dashboardUrlFor = port => runtimeUrl(port) + '/?dashboard=1';
export const defaultDashboardPort = 17788;
export const validPort = port => Number.isInteger(port) && port > 0 && port <= 65_535;

export async function findSidecar(directory) {
  const runtime = await readLocalJson(runtimeName, { directory });
  if (!validPort(runtime?.port)
      || !Number.isSafeInteger(runtime.pid) || runtime.pid < 1
      || typeof runtime.nudgeToken !== 'string' || !/^[a-f0-9]{64}$/.test(runtime.nudgeToken)) return null;
  const url = runtimeUrl(runtime.port);
  try {
    const response = await fetch(url + '/api/health', {
      headers: { 'X-Bridge-Token': runtime.nudgeToken }, signal: AbortSignal.timeout(800), redirect: 'error'
    });
    if (response.ok) {
      const data = await response.json();
      if (data?.ok === true && data.pid === runtime.pid && data.port === runtime.port
          && ['standalone', 'antigravity'].includes(data.mode)) {
        const dashboardPort = validPort(data.dashboardPort) ? data.dashboardPort : null;
        const dashboardUrl = dashboardUrlFor(dashboardPort ?? data.port);
        return { ok: true, mode: data.mode, port: data.port, pid: data.pid, dashboardPort, dashboardUrl, url: dashboardUrl };
      }
    }
    if (!runtime.mode && [401, 404].includes(response.status)) {
      // Older sidecars share this file but predate the authenticated health check.
      process.kill(runtime.pid, 0);
      const legacy = await fetch(url + '/', { signal: AbortSignal.timeout(800), redirect: 'error' });
      if (legacy.ok && (await legacy.text()).includes('<title>Agent指挥中心</title>')) {
        return { ok: true, mode: 'antigravity', port: runtime.port, pid: runtime.pid,
          dashboardPort: null, dashboardUrl: url + '/', url: url + '/' };
      }
    }
  } catch { /* stale or stopped runtime */ }
  return null;
}

export async function startOwnedSidecar(directory, start) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import('node:sqlite');
  for (let attempt = 0; attempt < 30; attempt++) {
    const current = await findSidecar(directory);
    if (current) return { ...current, reused: true };
    const db = new DatabaseSync(path.join(directory, 'sidecar-owner.sqlite'));
    try {
      // SQLite releases this advisory writer lock when the owning process exits.
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      db.close();
      if (error.errcode !== 5 && error.errcode !== 6) throw error;
      await delay(100);
      continue;
    }
    try {
      const incumbent = await findSidecar(directory);
      if (incumbent) {
        db.close();
        return { ...incumbent, reused: true };
      }
      const app = await start();
      app.server.once('close', () => { void app.close().then(() => db.close(), () => db.close()); });
      return { ...app, url: app.dashboardUrl, reused: false };
    } catch (error) {
      db.close();
      throw error;
    }
  }
  throw new Error('Agent指挥中心正在启动或关闭，请稍后查询状态。');
}

export async function stopDashboard(directory) {
  const current = await findSidecar(directory);
  if (!current) return { ok: true, stopped: false };
  if (current.mode !== 'standalone') return { ...current, stopped: false };
  const runtime = await readLocalJson(runtimeName, { directory });
  if (runtime?.pid !== current.pid || runtime?.port !== current.port) throw new Error('运行实例已切换，请重新查询。');
  const response = await fetch(runtimeUrl(current.port) + '/api/shutdown', {
    method: 'POST', headers: { 'X-Bridge-Token': runtime.nudgeToken },
    signal: AbortSignal.timeout(1200), redirect: 'error'
  });
  if (response.status !== 202) throw new Error('独立看板未接受关闭请求。');
  for (let attempt = 0; attempt < 450; attempt++) {
    const record = await readLocalJson(runtimeName, { directory });
    if (record?.nudgeToken !== runtime.nudgeToken) return { ...current, stopped: true };
    await delay(100);
  }
  throw new Error('独立看板仍在等待已开始的操作结束。');
}
