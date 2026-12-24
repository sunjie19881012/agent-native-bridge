import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { quotaPeriodMs } from '../shared/bridge-cache.mjs';

export const agyPollMs = process.platform === 'win32' ? 60_000 : quotaPeriodMs;

export function antigravityQuota(value, now) {
  const groups = value?.command?.name === 'usage' ? value.command.data?.groups : value?.groups;
  const rows = Array.isArray(value?.buckets) ? value.buckets : Array.isArray(groups)
    ? groups.flatMap(group => (Array.isArray(group?.buckets) ? group.buckets : []).map(bucket => ({
      group: typeof bucket?.id !== 'string' ? null
        : bucket.id.startsWith('gemini-') ? 'gemini' : bucket.id.startsWith('3p-') ? 'claude-gpt' : null,
      window: bucket?.window === 'weekly' ? '7d' : bucket?.window,
      remainingPercent: Number.isFinite(bucket?.remaining_fraction) ? bucket.remaining_fraction * 100 : null,
      resetsAt: Date.parse(bucket?.reset_time), disabled: bucket?.disabled
    }))) : [];
  const windows = {};
  for (const row of rows) {
    if (row?.disabled || !['gemini', 'claude-gpt'].includes(row?.group) || !['5h', '7d'].includes(row.window)) continue;
    const remainingPercent = row.remainingPercent ?? (Number.isFinite(row.usedPercent) ? 100 - row.usedPercent : null);
    if (!Number.isFinite(remainingPercent) || remainingPercent < 0 || remainingPercent > 100) continue;
    windows[row.group + ' ' + row.window] = { remainingPercent, resetsAt: Number.isFinite(row.resetsAt) && row.resetsAt > 0 ? row.resetsAt : null,
      ...(row.observedAt && { observedAt: row.observedAt }) };
  }
  return Object.keys(windows).length ? { sampledAt: new Date(now).toISOString(), windows } : null;
}

async function readCapsuleQuota(env, now, read) {
  const file = path.join(env.USERPROFILE || homedir(), '.gemini', 'config', 'agy-capsule', 'quota-export.json');
  let data;
  try {
    data = JSON.parse(await read(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { error: '未找到 AGY 额度快照，请在 agy-capsule 开启「导出配额 JSON 供外部工具」' };
    return { error: '无法读取 agy-capsule 额度快照' };
  }
  if (!Array.isArray(data?.providers)) return { error: 'agy-capsule 额度快照格式异常' };
  const buckets = [];
  let sampledAt = now;
  let expired = false;
  for (const provider of data.providers) {
    const name = provider?.name ?? '';
    const group = /gemini/i.test(name) ? 'gemini' : /claude|gpt/i.test(name) ? 'claude-gpt' : null;
    if (!group || !Array.isArray(provider.windows) || !Number.isSafeInteger(provider.updated_at)) continue;
    const observed = provider.updated_at * 1000;
    if (observed <= 0 || observed > now) continue;
    if (now - observed >= quotaPeriodMs * 2) { expired = true; continue; }
    for (const row of provider.windows) {
      const window = row?.label === 'Week' ? '7d' : row?.label;
      const resetsAt = Number.isFinite(row?.resets_at) ? row.resets_at * 1000 : null;
      if (resetsAt !== null && resetsAt <= now) { expired = true; continue; }
      buckets.push({ group, window, usedPercent: row?.used_percentage, resetsAt, observedAt: new Date(observed).toISOString() });
      sampledAt = Math.min(sampledAt, observed);
    }
  }
  return antigravityQuota({ buckets }, sampledAt) ?? { error: expired ? 'AGY 额度快照已过期' : 'agy-capsule 未提供可用额度' };
}

export async function readAntigravityQuota({ env = process.env, now, platform = process.platform, read = readFile, exec = promisify(execFile) }) {
  // On Windows even a hidden /usage process can launch a visible updater. Never fall back to it.
  if (platform === 'win32') return readCapsuleQuota(env, now, read);
  const program = 'agy';
  const options = { env, timeout: 35_000, windowsHide: true, maxBuffer: 256 << 10 };
  let output;
  try {
    try { output = await exec(program, ['usage', '--json'], options); }
    catch (error) {
      if (!/(unexpected argument|unknown (?:command|subcommand))\s+["']?usage\b/i.test(error.stderr ?? '')) throw error;
      output = await exec(program, ['-p', '/usage', '--output-format', 'json'], options);
    }
  } catch (error) {
    if (error.killed || error.code === 'ETIMEDOUT') return { error: 'agy 读取超时' };
    if (error.code === 'ENOENT') return { error: '未找到 agy 命令' };
    return { error: 'agy 额度查询失败' };
  }
  try { return antigravityQuota(JSON.parse(output.stdout), now) ?? { error: 'agy 未提供额度' }; }
  catch { return { error: 'agy 额度返回格式无法读取' }; }
}
