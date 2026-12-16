import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { cleanPairText, validHostId } from '../shared/pairing.mjs';

export const antigravityCatalogTarget = 'win-antigravity';

function workspacePath(value) {
  try {
    const uris = JSON.parse(value);
    if (!Array.isArray(uris) || typeof uris[0] !== 'string') return null;
    return cleanPairText(fileURLToPath(uris[0]), 300);
  } catch { return null; }
}

export function createAntigravityCatalog({ env = process.env, clock = Date.now } = {}) {
  const file = path.join(env.USERPROFILE || env.HOME || homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
  let nextCheck = -Infinity;
  let snapshot = null;

  return ({ fresh = false } = {}) => {
    const now = clock();
    if (!fresh && now < nextCheck) return snapshot;
    nextCheck = now + 15_000;
    if (!existsSync(file)) return snapshot = null;

    const sampledAt = new Date(now).toISOString();
    const previous = snapshot?.catalog;
    try {
      const store = new DatabaseSync(file, { readOnly: true });
      try {
        // This is a presentation catalog. Do not select prompts, responses, previews or raw summaries.
        const columns = new Set(store.prepare('PRAGMA table_info(conversation_summaries)').all().map(row => row.name));
        const rows = store.prepare(`
          SELECT conversation_id, title, workspace_uris, last_modified_time, status, killed, project_id,
            ${columns.has('step_count') ? 'step_count' : 'NULL'} AS step_count
          FROM conversation_summaries
          WHERE COALESCE(nesting_depth, 0) = 0 AND COALESCE(parent_conversation_id, '') = ''
          ORDER BY last_modified_time DESC, conversation_id
        `).all();
        const sessions = rows.filter(row => validHostId(row.conversation_id)).map(row => {
          const updated = Date.parse(row.last_modified_time);
          return {
            target: antigravityCatalogTarget, sessionId: row.conversation_id,
            desktop: true, stepCount: row.step_count,
            title: cleanPairText(row.title, 160) || 'Antigravity 会话',
            ...(validHostId(row.project_id) && { projectId: row.project_id }),
            workspacePath: workspacePath(row.workspace_uris),
            updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
            state: row.killed === 1 ? 'interrupted' : row.status === 'CASCADE_RUN_STATUS_IDLE' ? 'idle'
              : row.status === 'CASCADE_RUN_STATUS_RUNNING' ? 'active' : 'unknown'
          };
        });
        return snapshot = { readOnly: true, reachable: true, sampledAt, sessions: [], catalog: { sampledAt, sessions } };
      } finally { store.close(); }
    } catch {
      // An older client schema or a temporarily busy index cannot break the other agents' dashboard.
      return snapshot = { readOnly: true, reachable: false, sampledAt, sessions: [], catalog: previous,
        error: { code: 'ANTIGRAVITY_INDEX_UNAVAILABLE', message: 'Antigravity 本地会话索引暂不可读' } };
    }
  };
}
