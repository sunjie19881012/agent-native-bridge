import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const windowMs = 5 * 60 * 60_000;

// MCP and Sidecar run in independent processes. Reserve allowance durably
// before handing a prompt to Cage, including when the eventual outcome is unknown.
export function cageDispatchLedger(directory) {
  let opening;
  function database() {
    opening ??= (async () => {
      const { DatabaseSync } = await import('node:sqlite');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(path.join(directory, 'cage-dispatch.sqlite'));
      db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS sends (session TEXT, request TEXT, operation TEXT NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY(session, request)); CREATE INDEX IF NOT EXISTS send_window ON sends(at_ms)');
      return db;
    })().catch(error => { opening = undefined; throw error; });
    return opening;
  }
  return {
    async close() { if (opening) (await opening).close(); opening = undefined; },
    async available(now, limit) {
      const db = await database();
      return db.prepare('SELECT COUNT(*) AS count FROM sends WHERE at_ms > ?').get(now - windowMs).count < limit;
    },
    async reserve({ session, request, operation, now, limit }) {
      const db = await database();
      const result = db.prepare('INSERT OR IGNORE INTO sends SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM sends WHERE at_ms > ?) < ?')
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
