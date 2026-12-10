import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const windowMs = 5 * 60 * 60_000;
const resetRow = '(SELECT COALESCE(MAX(through_row), 0) FROM send_window_reset)';
const inWindow = `at_ms > ? AND rowid > ${resetRow}`;

// MCP and Sidecar run in independent processes. Reserve allowance durably
// before handing a prompt to Cage, including when the eventual outcome is unknown.
export function cageDispatchLedger(directory) {
  let opening;
  function database() {
    opening ??= (async () => {
      const { DatabaseSync } = await import('node:sqlite');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(path.join(directory, 'cage-dispatch.sqlite'));
      db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS sends (session TEXT, request TEXT, operation TEXT NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY(session, request)); CREATE INDEX IF NOT EXISTS send_window ON sends(at_ms); CREATE TABLE IF NOT EXISTS send_window_reset (id INTEGER PRIMARY KEY CHECK (id = 1), through_row INTEGER NOT NULL)');
      return db;
    })().catch(error => { opening = undefined; throw error; });
    return opening;
  }
  return {
    async close() { if (opening) (await opening).close(); opening = undefined; },
    async available(now, limit) {
      const db = await database();
      return db.prepare(`SELECT COUNT(*) AS count FROM sends WHERE ${inWindow}`).get(now - windowMs).count < limit;
    },
    async nextAvailableAt(now, limit) {
      const db = await database();
      const cutoff = now - windowMs;
      // The newest `limit` rows determine when a slot becomes available.
      const row = db.prepare(`SELECT at_ms FROM sends WHERE ${inWindow} ORDER BY at_ms DESC LIMIT 1 OFFSET ?`)
        .get(cutoff, limit - 1);
      return row ? row.at_ms + windowMs : now;
    },
    async resetWindow() {
      const db = await database();
      // Advance the accounting boundary without losing receipt or dedupe rows.
      db.exec(`INSERT INTO send_window_reset (id, through_row) VALUES (1, (SELECT COALESCE(MAX(rowid), 0) FROM sends))
        ON CONFLICT(id) DO UPDATE SET through_row = MAX(through_row, excluded.through_row)`);
    },
    async reserve({ session, request, operation, now, limit }) {
      const db = await database();
      // A released reservation can delete the highest row. Keep new rows
      // above the saved boundary even when the highest row was released.
      const result = db.prepare(`INSERT OR IGNORE INTO sends (rowid, session, request, operation, at_ms)
        SELECT MAX((SELECT COALESCE(MAX(rowid), 0) FROM sends), ${resetRow}) + 1, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM sends WHERE ${inWindow}) < ?`)
        .run(session, request, operation, now, now - windowMs, limit);
      if (result.changes) return 'reserved';
      return db.prepare('SELECT 1 FROM sends WHERE session = ? AND request = ?').get(session, request) ? 'duplicate' : 'limited';
    },
    async release(session, request) {
      const db = await database();
      db.prepare('DELETE FROM sends WHERE session = ? AND request = ?').run(session, request);
    },
    async attempted(session, request) {
      const db = await database();
      return Boolean(db.prepare('SELECT 1 FROM sends WHERE session = ? AND request = ?').get(session, request));
    },
    async operations(session) {
      const db = await database();
      return new Map(db.prepare('SELECT request, operation FROM sends WHERE session = ?').all(session)
        .map(row => [row.request, row.operation]));
    }
  };
}
