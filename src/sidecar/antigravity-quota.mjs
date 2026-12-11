import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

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
    windows[row.group + ' ' + row.window] = { remainingPercent, resetsAt: Number.isFinite(row.resetsAt) && row.resetsAt > 0 ? row.resetsAt : null };
  }
  return Object.keys(windows).length ? { sampledAt: new Date(now).toISOString(), windows } : null;
}

export async function readAntigravityQuota({ env, now, exec = promisify(execFile) }) {
  const program = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : 'agy';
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
