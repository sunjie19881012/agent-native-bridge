import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { registerSessions } from './sessions.js';

export const inject = ['tools', 'agents', 'connection', 'sessionController', 'workspaceRegistry', 'llm'];

// On 101 the desktop panel runs in a Windows browser, but tools execute on Linux.
// Use the same private reverse socket as the 101 Codex plugin.
async function localRequest(path, { socketPath, token, body }) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: 17788, socketPath, path, agent: false,
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(45000),
      headers: token ? { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' } : {}
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks))); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

export function registerNotification(ctx, { platform = process.platform, send = localRequest,
  directory = join(homedir(), '.local/share/agent-command-center') } = {}) {
  const target = platform === 'win32' ? 'win-dsh' : '101-dsh';
  ctx.tools.register({
    name: 'bridge_notify_main',
    description: '主动向当前绑定的主会话提问或报告进展。忙时排队，不派单、不自动回推。重试须沿用原 operationId。',
    parameters: { type: 'object', properties: { message: { type: 'string' }, operationId: { type: 'string' } },
      required: ['message'], additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ message, operationId = randomUUID() }, { agent }) {
      const header = agent?.session?.header;
      if (!header || ctx.agents.get(agent.id) !== agent || header.parentSession || header.isSeeded || header.origin === 'subagent') {
        throw new Error('请从当前 DSH 原会话联系主会话');
      }
      let socketPath;
      if (target === '101-dsh') {
        const name = (await readFile(join(directory, 'current'), 'utf8')).trim();
        if (!/^panel-[0-9a-f]{16}\.sock$/.test(name)) throw new Error('101 指挥中心连接尚未就绪');
        socketPath = join(directory, name);
      }
      const session = await send('/api/dashboard-session?dashboard=1&desktop=1', { socketPath });
      if (!/^[a-f0-9]{64}$/.test(session.token) || !session.desktopBinding || (socketPath && !session.remoteBinding)) {
        throw new Error('请检查指挥中心连接');
      }
      try {
        const result = await send('/api/notify-main', { socketPath, token: session.token,
          body: { desktopSource: { target, sessionId: agent.id }, message, operationId } });
        if (result.result) return JSON.stringify(result);
      } catch { /* The request may have reached the queue. */ }
      return JSON.stringify({ result: 'unknown', operationId, message: '未确认送达，重试请沿用原操作编号' });
    }
  });
}

export async function apply(ctx) {
  registerNotification(ctx);
  const target = process.platform === 'win32' ? 'win-dsh' : '101-dsh';
  const file = join(homedir(), '.dsh', 'agent-command-center', target + '.json');
  let pairing;
  try { pairing = JSON.parse(await readFile(file, 'utf8')); }
  catch {
    ctx.logger.warn('Agent 指挥中心未能读取 ' + target + ' 配对文件，未启用会话控制。');
    return;
  }
  registerSessions(ctx, pairing, target);
}
