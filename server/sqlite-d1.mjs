import { DatabaseSync } from 'node:sqlite';
import { realpathSync, existsSync, lstatSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// Prototype: memory or an explicitly created synthetic-test temp directory.
// Not a production database opener; no arbitrary paths or credentials.
// D1 subset used by the existing Worker: prepare/bind/first/all/run/batch.
export function openPrototypeDB(temporaryDirectory) {
  let filename = ':memory:';
  if (temporaryDirectory !== undefined) {
    const dir = realpathSync(temporaryDirectory);
    if (dirname(dir) !== realpathSync(tmpdir()) || !basename(dir).startsWith('trendvideo-test-')) {
      throw new Error('Synthetic test directory required');
    }
    filename = join(dir, 'prototype.sqlite');
    if (existsSync(filename)) {
      if (!lstatSync(filename).isFile() || lstatSync(filename).nlink !== 1) throw new Error('Invalid test database');
    } else {
      closeSync(openSync(filename, 'wx', 0o600));
    }
  }
  return adaptSQLite(new DatabaseSync(filename));
}

// The caller owns initialization, path validation and durability policy.
export function adaptSQLite(sqlite) {
  sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const owned = new WeakMap();
  let closed = false;
  function ensureOpen() { if (closed) throw new Error('Database closed'); }
  function execute(sql, params) {
    ensureOpen();
    const statement = sqlite.prepare(sql);
    const before = sqlite.prepare('SELECT total_changes() AS n').get().n;
    const results = statement.all(...params).map(row => ({ ...row }));
    const after = sqlite.prepare('SELECT total_changes() AS n, changes() AS changes, last_insert_rowid() AS last_row_id').get();
    // SQLite changes() is stale after SELECT; do not report those as writes.
    return { success: true, results, meta: { changes: after.n === before ? 0 : after.changes, last_row_id: after.last_row_id } };
  }
  function prepare(sql, params = []) {
    ensureOpen();
    if (typeof sql !== 'string') throw new TypeError('SQL string required');
    const item = Object.freeze({
      bind: (...values) => prepare(sql, values),
      async first(column) {
        const row = execute(sql, params).results[0];
        if (!row) return null;
        if (column === undefined) return row;
        if (!Object.hasOwn(row, column)) throw new Error('Unknown column');
        return row[column];
      },
      async all() { return execute(sql, params); },
      async run() { return execute(sql, params); }
    });
    owned.set(item, { sql, params });
    return item;
  }
  function atomic(fn) {
    ensureOpen();
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      sqlite.exec('COMMIT');
      return value;
    } catch (error) {
      if (sqlite.isTransaction) sqlite.exec('ROLLBACK');
      throw error;
    }
  }
  return Object.freeze({
    prepare,
    async batch(statements) {
      if (!Array.isArray(statements)) throw new TypeError('Array required');
      const items = statements.map(item => {
        if (!owned.has(item)) throw new TypeError('Statement belongs to another database');
        return owned.get(item);
      });
      // No await inside the transaction. Every write/RETURNING row belongs to
      // the same transaction, including triggers and foreign-key constraints.
      return atomic(() => items.map(({ sql, params }) => execute(sql, params)));
    },
    // Only trusted, repository-owned schema files. Not an HTTP/API endpoint.
    async applySchema(sql) { atomic(() => sqlite.exec(sql)); },
    async exec(sql) { atomic(() => sqlite.exec(sql)); },
    close() { if (!closed) { sqlite.close(); closed = true; } }
  });
}
