import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redact } from '../shared/conversation.mjs';
import { windowsTarget } from '../shared/targets.mjs';

const shellQuote = input => "'" + input.replaceAll("'", "'\\''") + "'";

export function gitRunner(target, config, exec = promisify(execFile)) {
  if (windowsTarget(target)) return exec;
  if (target === 'cage-claude' && config.cage?.[target]) {
    const { wslDistro } = config.cage[target];
    return (program, args, { cwd, ...options }) => exec('wsl.exe', [
      ...(wslDistro ? ['--distribution', wslDistro] : []), '--exec', program, '-C', cwd, ...args
    ], options);
  }
  const sshTarget = config.remote?.sshTarget;
  if ((target === '101-codex' || target === '101-dsh') && /^(?:[a-z0-9_][a-z0-9_.-]*@)?[a-z0-9][a-z0-9_.-]*$/i.test(sshTarget ?? '')) {
    return (program, args, { cwd, ...options }) => exec('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=2', '-o', 'ClearAllForwardings=yes', '--', sshTarget,
      ['git', '-C', cwd, ...args].map(shellQuote).join(' ')], options);
  }
  return null;
}

const hash = /^[0-9a-f]{40,64}$/;

export async function gitDispatchSummary(cwd, previousHead, exec = promisify(execFile)) {
  const run = async args => (await exec('git', ['--no-pager', '-c', 'core.hooksPath=', ...args], {
    cwd, timeout: 2800, windowsHide: true, maxBuffer: 96 * 1024
  })).stdout.trim();
  try {
    const head = await run(['rev-parse', '--verify', 'HEAD']);
    if (!hash.test(head)) return {};
    if (!hash.test(previousHead ?? '')) return { head };
    const baseline = await run(['rev-parse', '--verify', previousHead + '^{commit}']);
    if (baseline !== previousHead) return { head };
    const [log, stat] = await Promise.all([
      run(['log', '--oneline', '--no-decorate', '-12', baseline + '..HEAD', '--']),
      run(['diff', '--stat', '--no-ext-diff', '--no-textconv', baseline, '--'])
    ]);
    const summary = [log && '提交\n' + log, stat && '改动统计\n' + stat].filter(Boolean).join('\n\n');
    return { head, ...(summary && { summary: redact(summary).slice(0, 3000) }) };
  } catch { return {}; }
}
