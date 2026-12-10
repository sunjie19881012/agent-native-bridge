import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

export function antigravityQuota(value, now) {
  if (!Array.isArray(value?.buckets)) return null;
  const windows = {};
  for (const row of value.buckets) {
    if (!['gemini', 'claude-gpt'].includes(row?.group) || !['5h', '7d'].includes(row.window)) continue;
    const remainingPercent = row.remainingPercent ?? (Number.isFinite(row.usedPercent) ? 100 - row.usedPercent : null);
    if (!Number.isFinite(remainingPercent) || remainingPercent < 0 || remainingPercent > 100) continue;
    windows[row.group + ' ' + row.window] = { remainingPercent, resetsAt: Number.isFinite(row.resetsAt) ? row.resetsAt : null };
  }
  return Object.keys(windows).length ? { sampledAt: new Date(now).toISOString(), windows } : null;
}

export async function readAntigravityQuota({ env, now, exec = promisify(execFile) }) {
  const program = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : 'agy';
  try {
    const { stdout } = await exec(program, ['usage', '--json'], { env, timeout: 3000, windowsHide: true, maxBuffer: 65536 });
    return antigravityQuota(JSON.parse(stdout), now);
  } catch {
    return null;
  }
}
