import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { publicMessage } from '../shared/conversation.mjs';
import { cleanPairText } from '../shared/pairing.mjs';
import { uuidPattern } from '../shared/state.mjs';
import { cliLiveness } from './antigravity-cli-liveness.mjs';

const target = 'win-antigravity';
const userStep = 14;
const replyStep = 15;
const stepNames = new Map([[14, '用户输入'], [15, '模型回复'], [17, '会话事件'], [101, '会话准备'], [132, '工具执行']]);
const marker = /^\[AGY_BRIDGE_OP:([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\](?:\r?\n|$)/;
const decoder = new TextDecoder('utf-8', { fatal: true });

// Desktop and CLI use separate databases with the same public trajectory fields.
// Other protobuf fields include internal context, reasoning and tool output.
function field(bytes, wanted) {
  let offset = 0;
  function varint() {
    let n = 0;
    for (let shift = 0; shift <= 49 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      n += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return n;
    }
    throw new Error('invalid protobuf field');
  }
  while (offset < bytes.length) {
    const tag = varint();
    const wire = tag % 8;
    if (wire === 0) varint();
    else if (wire === 1 || wire === 5) offset += wire === 1 ? 8 : 4;
    else if (wire === 2) {
      const length = varint();
      const next = offset + length;
      if (next > bytes.length) return undefined;
      if ((tag - wire) / 8 === wanted) return bytes.subarray(offset, next);
      offset = next;
    } else return undefined;
  }
}

function stepText(row, outer, inner) {
  if (row?.step_format !== 0 || !row.step_payload?.length || row.step_payload.length > 512 * 1024) return '';
  try {
    const content = field(row.step_payload, outer);
    const text = content && field(content, inner);
    return text ? decoder.decode(text).replace(/\0/g, '').slice(0, 24_000) : '';
  } catch { return ''; }
}

function workspace(value) {
  try { return fileURLToPath(JSON.parse(value)[0]); } catch { return null; }
}

function readDb(file, read) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 400 });
  try { return read(db); } finally { db.close(); }
}

export function createAntigravityCliStore({ env = process.env, clock = Date.now, processInfo } = {}) {
  const root = path.join(env.USERPROFILE || env.HOME || homedir(), '.gemini', 'antigravity-cli');
  const index = path.join(root, 'conversation_summaries.db');
  let next = -Infinity, catalog = new Map();
  let liveness;

  function list() {
    if (clock() < next) return [...catalog.values()];
    next = clock() + 1000;
    if (!existsSync(index)) return [];
    try {
      const rows = readDb(index, db => {
        const hasInputTime = db.prepare('PRAGMA table_info(conversation_summaries)').all().some(c => c.name === 'last_user_input_time');
        return db.prepare(`
          SELECT conversation_id, title, workspace_uris, last_modified_time, step_count,
            last_user_input_step_index, status, killed${hasInputTime ? ', last_user_input_time' : ''}
          FROM conversation_summaries
          WHERE COALESCE(nesting_depth, 0) = 0 AND COALESCE(parent_conversation_id, '') = ''
          ORDER BY last_modified_time DESC LIMIT 100
        `).all();
      });
      liveness = cliLiveness(root, processInfo);
      catalog = new Map(rows.filter(row => uuidPattern.test(row.conversation_id)).map(row => {
        const id = row.conversation_id;
        const updated = Date.parse(row.last_modified_time);
        const running = !row.killed && row.status === 'CASCADE_RUN_STATUS_RUNNING';
        const state = row.killed || row.status === 'CASCADE_RUN_STATUS_IDLE' ? 'idle' : 'unknown';
        return [id, { target, sessionId: id, workspacePath: workspace(row.workspace_uris),
          title: cleanPairText(row.title, 160) || 'Antigravity 会话',
          state, updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
          inputIndex: row.last_user_input_step_index, killed: row.killed === 1,
          inputTime: row.last_user_input_time,
          cli: { stepCount: row.step_count, ...(running && { runEvidence: 'unverified' }),
            directory: path.join(root, 'brain', id, '.system_generated', 'steps') } }];
      }));
    } catch { /* A busy or older index cannot overwrite a previously observed state. */ }
    return [...catalog.values()];
  }

  function summary(id) {
    list();
    const { inputIndex, inputTime, killed, ...row } = catalog.get(id) ?? {};
    return row.sessionId ? row : undefined;
  }

  function inspect(id, { operationId, turnId, read = false, owned = false, desktop, history = false } = {}) {
    if (!uuidPattern.test(id)) return { evidence: 'missing' };
    if (!desktop) list();
    const indexed = desktop ?? catalog.get(id);
    const directory = desktop ? path.join(path.dirname(root), 'antigravity') : root;
    const file = path.join(directory, 'conversations', id + '.db');
    try {
      if (!statSync(file).isFile()) return { evidence: 'unknown' };
      return readDb(file, db => {
        const { count, last } = db.prepare('SELECT COUNT(*) count, MAX(idx) last FROM steps').get();
        const prompts = db.prepare(`
          SELECT idx, step_format, CASE WHEN length(step_payload) <= 524288 THEN step_payload END step_payload FROM steps
          WHERE step_type = ? ORDER BY idx DESC LIMIT 24
        `).all(userStep).map(row => {
          const text = stepText(row, 19, 2);
          const match = marker.exec(text);
          const operationId = match?.[1];
          return { idx: row.idx, text: match ? text.slice(match[0].length) : text,
            id: operationId ?? (desktop ? 'desktop-step-' : 'cli-step-') + row.idx, operationId };
        });
        const prompt = turnId || operationId ? prompts.find(row => row.id === (turnId ?? operationId)) : prompts[0];
        const evidence = { count, last, evidence: 'read', row: desktop ?? (indexed && summary(id)) };
        if (desktop && history) {
          const reply = db.prepare('SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? AND status = 3 LIMIT 1');
          evidence.recentTurns = prompts.flatMap((item, i) => i && item.operationId
            && reply.get(item.idx, prompts[i - 1].idx, replyStep) ? [{ id: item.operationId, status: 'completed' }] : []);
        }
        if (!prompt) return evidence;
        const end = prompts.findLast(row => row.idx > prompt.idx)?.idx ?? (last ?? prompt.idx) + 1;
        const generated = Boolean(db.prepare('SELECT 1 FROM steps WHERE idx > ? AND idx < ? LIMIT 1').get(prompt.idx, end));
        const progressed = Boolean(db.prepare('SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type NOT IN (?,101) LIMIT 1')
          .get(prompt.idx, end, userStep));
        const current = prompt === prompts[0];
        const sameInput = indexed?.inputIndex === -1 || indexed?.inputIndex === prompt.idx;
        const settled = !desktop && indexed?.state === 'idle' && indexed.cli.stepCount === count
          && sameInput;
        let status;
        if (!current) status = 'completed';
        else if (desktop) {
          if (desktop.state === 'interrupted') status = 'interrupted';
          else if (desktop.state === 'active') status = 'inProgress';
          else if (desktop.state === 'idle' && (desktop.stepCount == null || desktop.stepCount === count)
              && db.prepare('SELECT 1 FROM steps WHERE idx > ? AND step_type = ? AND status = 3 LIMIT 1').get(prompt.idx, replyStep)) {
            status = 'completed';
          }
        }
        else if (indexed?.killed) status = 'interrupted';
        else if (settled && progressed) status = 'completed';
        else if (indexed?.cli.runEvidence) {
          evidence.row.cli = { ...indexed.cli };
          if (owned) {
            delete evidence.row.cli.runEvidence;
            status = 'inProgress';
          } else {
            const reason = sameInput ? liveness(id, indexed.inputTime, Date.parse(indexed.updatedAt)) : 'unverified';
            evidence.row.cli.runEvidence = reason;
            status = reason === 'unverified' ? 'unknown' : 'interrupted';
          }
        }
        const result = { ...evidence, matched: true, generated, progressed, latestTurn: status && { id: prompt.id, status } };
        if (!read) return result;
        const tail = db.prepare('SELECT idx, step_type, status FROM steps WHERE idx >= ? AND idx < ? ORDER BY idx DESC LIMIT 20')
          .all(prompt.idx, end).reverse();
        const replies = db.prepare(`
          SELECT idx, step_format, CASE WHEN length(step_payload) <= 524288 THEN step_payload END step_payload
          FROM steps WHERE idx > ? AND idx < ? AND step_type = ?
            AND status = 3 ORDER BY idx DESC LIMIT 16
        `).all(prompt.idx, end, replyStep).reverse();
        const messages = [];
        const message = (idx, role, text) => publicMessage({ turnId: prompt.id,
          item: { id: 'cli-step-' + idx, type: role === 'user' ? 'userMessage' : 'agentMessage',
            ...(role === 'user' ? { clientId: prompt.operationId, content: [{ type: 'text', text }] }
              : { text, phase: 'final_answer' }) } });
        const first = message(prompt.idx, 'user', prompt.text);
        if (first) messages.push(first);
        for (const row of replies) {
          const publicReply = message(row.idx, 'assistant', stepText(row, 20, 8));
          if (publicReply) messages.push(publicReply);
        }
        return { ...result, messages, steps: tail.map(row => ({
          index: row.idx, label: stepNames.get(row.step_type) ?? '执行步骤',
          status: row.status === 3 ? '完成' : row.status === 1 ? '等待' : '详见原始记录'
        })) };
      });
    } catch (error) {
      return { evidence: error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unknown', row: desktop ?? summary(id) };
    }
  }

  return { list, summary, inspect };
}
