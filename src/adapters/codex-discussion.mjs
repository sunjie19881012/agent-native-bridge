import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { matchesWorkspace } from '../shared/creation.mjs';
import { codexChoiceAllowed } from '../shared/codex-models.mjs';

async function codexExecutable() {
  // The dashboard may have started outside Codex. Never resolve an executable from the project directory.
  const app = (process.env.PATH ?? '').split(';').filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, 'codex.exe')).find(file => existsSync(file));
  if (app) return app;
  const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command',
    '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'], { windowsHide: true, timeout: 8000 });
  const file = path.join(stdout.trim(), 'app/resources/codex.exe');
  if (!path.isAbsolute(file) || !existsSync(file)) throw Error('找不到 Codex 后台程序');
  return file;
}

async function launch() {
  return spawn(await codexExecutable(), ['app-server', '--listen', 'stdio://'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
}

// One isolated stdio connection per dedicated member. Only completed public replies leave this process.
export class CodexDiscussion {
  constructor(desktop, start = launch) {
    this.desktop = desktop;
    this.start = start;
    this.sessions = new Map();
  }

  has(id) {
    const session = this.sessions.get(id);
    return Boolean(session && !session.closed);
  }

  async begin(member, prompt) {
    const { model, thinking, workspacePath, sessionId } = member;
    if (!await codexChoiceAllowed(this.desktop, model, thinking)) throw Error('所选模型不支持该思考强度');
    let session = this.sessions.get(sessionId);
    if (!session || session.closed) {
      const projects = await this.desktop.projects();
      if (projects.filter(p => matchesWorkspace('win-codex', p.path, workspacePath)).length !== 1) {
        throw Error('无法核对 Codex 项目目录');
      }
      const child = await this.start();
      session = new BackgroundThread(child, workspacePath);
      this.sessions.set(sessionId, session);
      try {
        await session.open(model);
      } catch (error) {
        this.release(sessionId);
        throw error;
      }
    }
    if (!matchesWorkspace('win-codex', session.workspace, workspacePath)) throw Error('工作区已变化');
    return session.send(prompt, model, thinking);
  }

  pendingQuestion(id, { turnId, workspacePath }) {
    const thread = this.sessions.get(id);
    if (!thread || !matchesWorkspace('win-codex', thread.workspace, workspacePath) || thread.turn?.id !== turnId) return;
    return thread.pending.values().next().value?.view;
  }

  answerQuestion(id, key, option) {
    const thread = this.sessions.get(id);
    const row = thread?.pending.get(key);
    if (!row || !row.view.options.some(item => item.id === option)) return false;
    thread.pending.delete(key);
    return thread.write({ id: row.requestId, result: { decision: option } });
  }

  observe(id, turnId) {
    const thread = this.sessions.get(id);
    if (!thread?.turn || thread.turn.id !== turnId) return { error: '后台会话已断开，请核对后召回' };
    return thread.turn;
  }

  release(id) {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    session?.close();
  }

  close() {
    for (const key of this.sessions.keys()) this.release(key);
  }
}

class BackgroundThread {
  constructor(child, workspace) {
    this.child = child;
    this.workspace = workspace;
    this.calls = new Map();
    this.pending = new Map();
    this.sequence = 0;
    child.once('error', () => this.close());
    child.once('close', () => this.close());
    child.stdin.on('error', () => this.close());
    createInterface({ input: child.stdout }).on('line', line => {
      try { this.receive(JSON.parse(line)); } catch { this.close(); }
    });
  }

  write(packet) {
    if (this.closed || !this.child.stdin.writable) return false;
    this.child.stdin.write(JSON.stringify(packet) + '\n');
    return true;
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => this.close(), 30000);
      this.calls.set(id, msg => {
        clearTimeout(timer);
        this.calls.delete(id);
        if (msg?.result) resolve(msg.result);
        else reject(Error('Codex 后台未确认 ' + method));
      });
      if (!this.write({ id, method, params })) this.calls.get(id)();
    });
  }

  async open(model) {
    await this.request('initialize', { clientInfo: { name: 'command_center', title: 'Command Center', version: '0.1.1' },
      capabilities: { experimentalApi: true } });
    this.write({ method: 'initialized' });
    const info = await this.request('thread/start', { cwd: this.workspace, ephemeral: true,
      ...(model && { model }), approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' });
    const { thread } = info;
    if (!thread?.id || thread.ephemeral !== true || !matchesWorkspace('win-codex', thread.cwd, this.workspace)
        || info.approvalPolicy !== 'on-request' || !['workspaceWrite', 'readOnly'].includes(info.sandbox?.type)) {
      throw Error('Codex 未确认后台会话、工作区或审批策略');
    }
    this.threadId = thread.id;
    this.runtime = { model: info.model, thinking: info.reasoningEffort,
      readOnly: info.sandbox.type === 'readOnly',
      approvalMode: info.approvalsReviewer === 'auto_review' ? 'codex-auto' : 'codex-user' };
  }

  async send(text, model, effort) {
    if (this.closed || this.turn && !this.turn.done) throw Error('Codex 后台不可用或仍在运行');
    this.starting = [];
    const { turn } = await this.request('turn/start', { threadId: this.threadId,
      input: [{ type: 'text', text, text_elements: [] }], ...(model && { model }), ...(effort && { effort }) });
    if (!turn?.id || this.closed) throw Error('Codex 未返回可追踪的轮次，请核对后召回');
    this.runtime = { ...this.runtime, ...(model && { model }), ...(effort && { thinking: effort }) };
    this.turn = { id: turn.id, text: '', runtime: this.runtime, baseline: this.totalTokens ?? 0, activity: 0 };
    const queued = this.starting;
    this.starting = null;
    for (const msg of queued) this.receive(msg);
    return turn.id;
  }

  receive({ id, method, params: p, result, error }) {
    if (!method) return this.calls.get(id)?.({ result, error });
    if (this.starting && p?.threadId === this.threadId && (id != null || ['item/completed', 'turn/completed', 'thread/tokenUsage/updated', 'thread/settings/updated', 'serverRequest/resolved'].includes(method))) {
      this.starting.push({ id, method, params: p });
      return;
    }
    const current = this.turn;
    const live = current && !current.done && p?.threadId === this.threadId;
    if (id != null) {
      if (live && p.turnId === current.id && ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
        const key = randomUUID();
        const summary = [p.command || p.grantRoot || '文件变更', p.reason, p.cwd].filter(Boolean).join('\n');
        const options = [{ id: 'accept', label: '允许一次' }, { id: 'decline', label: '拒绝' }]
          .filter(o => !p.availableDecisions || p.availableDecisions.includes(o.id));
        if (options.length) {
          this.pending.set(key, { requestId: id, view: { id: key, kind: 'approval', summary, options } });
          return;
        }
      }
      return this.write({ id, error: { code: -32601, message: 'Unsupported background request' } });
    }
    if (!live) return;
    if (p.turnId === current.id) {
      if (method === 'thread/tokenUsage/updated') {
        const total = p.tokenUsage?.total?.totalTokens;
        if (Number.isSafeInteger(total) && total >= current.baseline) {
          this.totalTokens = total;
          current.tokens = total - current.baseline;
        }
      }
      if (method.startsWith('item/')) current.activity++;
    }
    if (method === 'thread/settings/updated' && p.threadSettings) {
      const settings = p.threadSettings;
      if (settings.model) current.runtime.model = settings.model;
      if (settings.effort) current.runtime.thinking = settings.effort;
    }
    if (method === 'serverRequest/resolved') {
      for (const [key, row] of this.pending) if (row.requestId === p.requestId) this.pending.delete(key);
    }
    if (method === 'item/completed' && p.turnId === current.id && p.item?.type === 'agentMessage' && p.item.phase !== 'commentary') {
      current.text = (current.text + '\n\n' + p.item.text).trim().slice(0, 24000);
    }
    if (method === 'turn/completed' && p.turn?.id === current.id) {
      current.done = true;
      this.pending.clear();
      if (p.turn.status !== 'completed' || !current.text) current.error = '后台轮次结束，未取得公开答复';
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pending.clear();
    if (this.turn && !this.turn.done) this.turn.error = 'Codex 后台连接已断开，请核对后召回';
    for (const finish of this.calls.values()) finish();
    this.child.stdin.end();
    if (this.child.exitCode == null) this.child.kill();
  }
}
