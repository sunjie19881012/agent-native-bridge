import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { uuidPattern, workspaceKey } from '../shared/state.mjs';
import { sshRelayArgs } from './ssh-relay.mjs';

// 同一段只读代码在两端本地执行。101 仅返回会话标识、工作区、轮次和枚举值。
async function readContexts(ids, root) {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { homedir } = await import('node:os');
  const base = await fs.realpath(root ?? path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'sessions'));
  const directories = new Map();
  // 分卷会换到新日期目录，原卷还可能已压缩。只用 Codex 索引定位，不从索引推断审批。
  async function indexedFiles() {
    const files = new Map();
    if (path.basename(base) !== 'sessions') return files;
    const home = path.dirname(base);
    const index = (await fs.readdir(home, { withFileTypes: true }))
      .filter(entry => entry.isFile() && /^state_\d+\.sqlite$/.test(entry.name))
      .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }))[0];
    if (!index) return files;
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(home, index.name), { readOnly: true });
    try {
      const lookup = db.prepare('SELECT rollout_path FROM threads WHERE id = ?');
      for (const id of ids) {
        const row = lookup.get(id);
        if (row) files.set(id, row.rollout_path);
      }
    } finally { db.close(); }
    return files;
  }
  async function checkedFile(file, id) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) return;
    // Windows 索引可能使用扩展长度路径。先限制为当前 sessions 下的日期目录，再检查真实路径。
    const relative = path.relative(path.toNamespacedPath(base), path.toNamespacedPath(file));
    const parts = relative.split(path.sep);
    if (parts.length !== 4 || !/^\d{4}\/\d{2}\/\d{2}$/.test(parts.slice(0, 3).join('/'))) return;
    const name = parts[3];
    if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) return;
    const stem = name.slice(0, -6).replace(/_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i, '');
    if (!stem.endsWith('-' + id)) return;
    const candidate = path.join(base, relative);
    if (!(await fs.lstat(candidate)).isFile() || await fs.realpath(candidate) !== candidate) return;
    return candidate;
  }
  function classify(t) {
    const sandbox = t.sandbox_policy?.type;
    if (sandbox === 'danger-full-access' || t.permission_profile?.type === 'disabled') return 'codex-full';
    if (!t.approval_policy || !sandbox) return 'codex-unknown';
    if (t.approval_policy === 'never') return 'codex-never';
    if (t.approval_policy === 'on-request' && sandbox === 'workspace-write') {
      if (t.approvals_reviewer === 'auto_review') return 'codex-auto';
      if (t.approvals_reviewer === 'user') return 'codex-user';
      if (!t.approvals_reviewer) return 'codex-unknown';
    }
    return 'codex-custom';
  }
  async function inspect(file, id) {
    const handle = await fs.open(file, 'r');
    try {
      const { size } = await handle.stat();
      const block = 256 * 1024;
      async function read(start, end) {
        const buf = Buffer.alloc(end - start);
        const { bytesRead } = await handle.read(buf, 0, buf.length, start);
        return buf.subarray(0, bytesRead);
      }
      const head = await read(0, Math.min(size, block));
      const meta = JSON.parse(head.toString('utf8').split('\n', 1)[0]);
      if (meta.type !== 'session_meta' || meta.payload?.id !== id) return;
      // 长轮次的工具输出可能超过 8 MiB。限制回读范围，仅解码可能包含轮次记录的块。
      let suffix = Buffer.alloc(0);
      for (let end = size; end > 0 && size - end < 64 * 1024 * 1024; end -= block) {
        const start = Math.max(0, end - block);
        const data = Buffer.concat([size <= block ? head : await read(start, end), suffix]);
        const lines = data.includes('"turn_context"') ? data.toString('utf8').split('\n') : [];
        for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
          if (!/^\{[^{}]*"type"\s*:\s*"turn_context"/.test(lines[i])) continue;
          const event = JSON.parse(lines[i]);
          if (event.type !== 'turn_context') continue;
          const t = event.payload;
          if (!t?.turn_id || t.cwd !== meta.payload.cwd) return;
          return { id, cwd: t.cwd, turnId: t.turn_id, mode: classify(t) };
        }
        const first = data.indexOf(10);
        suffix = data.subarray(0, first < 0 ? block : Math.min(first + 1, block));
      }
    } finally { await handle.close(); }
  }
  async function originalFile(id) {
    // 会话编号为 UUIDv7。兼容 UTC 和本地日期边界，不遍历历史目录。
    const epoch = parseInt(id.replaceAll('-', '').slice(0, 12), 16);
    for (const offset of [0, -1, 1]) {
      const day = new Date(epoch + offset * 86400000).toISOString().slice(0, 10);
      const dir = path.join(base, ...day.split('-'));
      if (!directories.has(dir)) directories.set(dir, await fs.readdir(dir, { withFileTypes: true }).catch(() => []));
      const entry = directories.get(dir).find(e => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('-' + id + '.jsonl'));
      if (entry) return path.join(dir, entry.name);
    }
  }
  const results = [];
  const indexed = await indexedFiles().catch(() => new Map());
  for (const id of ids) {
    // 索引已指定当前卷时，不能退到旧卷借用之前的审批。
    const candidate = indexed.has(id) ? indexed.get(id) : await originalFile(id);
    const file = await checkedFile(candidate, id).catch(() => null);
    const result = file && await inspect(file, id).catch(() => null);
    if (result) results.push(result);
  }
  return results;
}

const relay = '(' + readContexts.toString() + ')(process.argv.slice(1)).then(rows => process.stdout.write(JSON.stringify(rows)))';
const modes = new Set(['codex-full', 'codex-never', 'codex-auto', 'codex-user', 'codex-custom', 'codex-unknown']);

export function createApprovalCheck(target, config, execute = promisify(execFile)) {
  const cache = new Map();
  async function fetchRows(ids) {
    if (target === 'win-codex') return readContexts(ids, config.win.sessionsRoot);
    const args = sshRelayArgs({ ...config.remote, requestTimeoutMs: 4000 }, relay, ids);
    const { stdout } = await execute('ssh', args, { encoding: 'utf8', timeout: 4000, maxBuffer: 128 * 1024, windowsHide: true });
    const rows = JSON.parse(stdout);
    return Array.isArray(rows) ? rows : [];
  }
  return async sessions => {
    const pending = [];
    for (const row of sessions) {
      const id = row.latestTurn?.id ?? row.activeTurnId;
      const cwd = workspaceKey(target, row.workspacePath);
      const previous = cache.get(row.sessionId);
      const cached = previous && previous.turnId === id && previous.cwd === cwd;
      row.runtime = { ...row.runtime, approvalMode: cached ? previous.mode : 'codex-unknown' };
      if (!cached && cwd && uuidPattern.test(row.sessionId) && uuidPattern.test(id)) pending.push(row);
    }
    if (!pending.length) return;
    const results = await fetchRows(pending.map(row => row.sessionId)).catch(() => []);
    for (const row of pending) {
      const turnId = row.latestTurn?.id ?? row.activeTurnId;
      const cwd = workspaceKey(target, row.workspacePath);
      const found = results.find(x => x?.id === row.sessionId && x.turnId === turnId
        && workspaceKey(target, x.cwd) === cwd && modes.has(x.mode));
      if (!found || found.mode === 'codex-unknown') continue;
      row.runtime.approvalMode = found.mode;
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(row.sessionId, { turnId, cwd, mode: found.mode });
    }
  };
}
