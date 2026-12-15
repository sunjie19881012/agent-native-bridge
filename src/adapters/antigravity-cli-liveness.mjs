import { readdirSync, readFileSync, statSync } from 'node:fs';
import { uptime } from 'node:os';
import path from 'node:path';

// The CLI can leave RUNNING in SQLite after it exits. Never start agy to
// check it. A PID is usable only for the specific input the ACP log records.
function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'ESRCH' ? false : undefined;
  }
}

function inputOwners(root) {
  const directory = path.join(root, 'log');
  const owners = new Map();
  let files;
  try { files = readdirSync(directory); } catch { return owners; }
  let budget = 2 * 1024 * 1024;
  for (const name of files.filter(file => /^acp-server-\d{8}_\d{6}-\d+\.log$/.test(file)).sort().slice(-32).reverse()) {
    const pid = Number(name.slice(name.lastIndexOf('-') + 1, -4));
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) continue;
    const file = path.join(directory, name);
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > budget) continue;
      budget -= stat.size;
      const entries = readFileSync(file, 'utf8').matchAll(
        /^I(\d{2})(\d{2}) (\d\d:\d\d:\d\d\.\d{3})\d* +\d+ server\.go:\d+\] Sending user message to conversation ([a-f0-9-]{36}) /gm);
      for (const [, month, day, time, id] of entries) {
        const at = Date.parse(name.slice(11, 15) + '-' + month + '-' + day + 'T' + time);
        if (!owners.has(id)) owners.set(id, []);
        owners.get(id).push({ at, pid });
      }
    } catch { /* Missing or unreadable logs cannot establish ownership. */ }
  }
  return owners;
}

export function cliLiveness(root, { boot = Date.now() - uptime() * 1000, exists = processExists } = {}) {
  let owners;
  return (id, inputTime, updated) => {
    if (!Number.isFinite(updated)) return 'unverified';
    if (updated < boot - 60_000) {
      // A newer trajectory may already be running while the index lags.
      const file = path.join(root, 'conversations', id + '.db');
      try {
        // Opening a WAL database read-only can create an empty WAL today.
        const wal = statSync(file + '-wal', { throwIfNoEntry: false });
        const modified = Math.max(statSync(file).mtimeMs, wal?.size ? wal.mtimeMs : 0);
        if (modified < boot - 60_000) return 'reboot';
      } catch { /* Without file timestamps the index alone is insufficient. */ }
      return 'unverified';
    }
    const input = Date.parse(inputTime);
    if (!Number.isFinite(input) || input < boot || input > updated) return 'unverified';
    owners ??= inputOwners(root);
    const matches = owners.get(id)?.filter(entry => Math.abs(entry.at - input) < 1000);
    if (matches?.length !== 1) return 'unverified';
    // A reused PID or a shared server does not prove this turn is executing.
    return exists(matches[0].pid) === false ? 'exited' : 'unverified';
  };
}
