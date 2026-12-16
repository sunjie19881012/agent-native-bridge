import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAntigravityCatalog } from '../src/sidecar/antigravity-catalog.mjs';

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), 'bridge-antigravity-catalog-'));
  const directory = path.join(home, '.gemini', 'antigravity');
  await mkdir(directory, { recursive: true });
  return { env: { USERPROFILE: home }, file: path.join(directory, 'conversation_summaries.db') };
}

test('Antigravity catalog is read-only, selects top-level summaries and never exposes message data', async () => {
  const { env, file } = await fixture();
  const now = Date.parse('2026-12-09T08:00:00Z');
  const folder = path.join(env.USERPROFILE, 'my project');
  const store = new DatabaseSync(file);
  store.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT, title TEXT, workspace_uris TEXT,
    last_modified_time TEXT, status TEXT, killed INTEGER, nesting_depth INTEGER, parent_conversation_id TEXT,
    preview TEXT, raw_summary TEXT, project_id TEXT)`);
  const add = store.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)');
  add.run('root-1', 'Build · token=super-secret-token', JSON.stringify([pathToFileURL(folder).href]),
    '2026-12-09T07:00:00Z', 'CASCADE_RUN_STATUS_IDLE', 0, 0, '', 'private message', 'private summary');
  add.run('root-2', 'Older', '{', '2025-01-01T07:00:00Z', 'CASCADE_RUN_STATUS_IDLE', 1, 0, null, '', '');
  add.run('child', 'Subtask', '[]', '2026-12-09T08:00:00Z', '', 0, 1, 'root-1', '', '');
  add.run('fork', 'Child with parent', '[]', '2026-12-09T08:00:00Z', '', 0, 0, 'root-1', '', '');
  add.run('bad id', 'Malformed', '[]', '2026-12-09T08:00:00Z', '', 0, 0, '', '', '');
  const before = await readFile(file);
  const catalog = createAntigravityCatalog({ env, clock: () => now });
  const snapshot = catalog();
  assert.equal(snapshot.reachable, true);
  assert.equal(snapshot.readOnly, true);
  assert.deepEqual(snapshot.sessions, []);
  assert.deepEqual(snapshot.catalog.sessions.map(row => [row.sessionId, row.state]), [['root-1', 'idle'], ['root-2', 'interrupted']]);
  assert.equal(snapshot.catalog.sessions[0].workspacePath, folder);
  assert.equal(snapshot.catalog.sessions[1].workspacePath, null);
  assert.match(snapshot.catalog.sessions[0].title, /\[已遮盖\]/);
  assert.doesNotMatch(JSON.stringify(snapshot), /super-secret-token|private message|private summary/);
  assert.deepEqual(await readFile(file), before);
  add.run('root-3', 'New', '[]', '2026-12-09T09:00:00Z', 'CASCADE_RUN_STATUS_RUNNING', 0, 0, '', '', '');
  store.close();
  assert.equal(catalog().catalog.sessions.length, 2);
  const refreshed = catalog({ fresh: true });
  assert.equal(refreshed.catalog.sessions[0].sessionId, 'root-3');
  assert.equal(refreshed.catalog.sessions[0].state, 'active');
  assert.equal(refreshed.catalog.sessions[0].desktop, true);
});

test('missing or incompatible Antigravity data degrades independently of other clients', async () => {
  const { env, file } = await fixture();
  const catalog = createAntigravityCatalog({ env });
  assert.equal(catalog(), null);
  const store = new DatabaseSync(file);
  store.exec('CREATE TABLE older_client(history TEXT)');
  store.close();
  const unavailable = catalog({ fresh: true });
  assert.equal(unavailable.reachable, false);
  assert.equal(unavailable.error.code, 'ANTIGRAVITY_INDEX_UNAVAILABLE');
});
