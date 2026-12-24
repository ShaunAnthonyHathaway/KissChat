import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'kisschat.db'));
  // Exclusive locking keeps the WAL index in memory instead of an mmap'd file,
  // which matters because Unraid's /mnt/user is a FUSE filesystem.
  db.exec(`
    PRAGMA locking_mode = EXCLUSIVE;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS users (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      token     TEXT UNIQUE,           -- cookie value; NULL once the profile is deleted
      name      TEXT NOT NULL,
      name_key  TEXT UNIQUE,           -- normalised name; NULL once deleted, freeing the name
      avatar    TEXT,
      prefs     TEXT NOT NULL DEFAULT '{}',
      last_seen INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS files (
      id   TEXT PRIMARY KEY,           -- also the name on disk
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      size INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      conv     TEXT NOT NULL,          -- 'lobby' or 'dm:<low id>:<high id>'
      user_id  INTEGER NOT NULL,
      text     TEXT NOT NULL,
      file_id  TEXT,
      reply_to INTEGER,
      created  INTEGER NOT NULL,
      edited   INTEGER
    );
    CREATE INDEX IF NOT EXISTS messages_conv ON messages (conv, id);
    CREATE TABLE IF NOT EXISTS reactions (
      message_id INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      emoji      TEXT NOT NULL,
      PRIMARY KEY (message_id, user_id, emoji)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS reads (
      user_id INTEGER NOT NULL,
      conv    TEXT NOT NULL,
      last_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, conv)
    ) WITHOUT ROWID;
  `);

  // Version 1: the sender's own id for a message, so a resend after a dropped
  // connection is recognised instead of being stored twice.
  if (db.prepare('PRAGMA user_version').get().user_version < 1) {
    db.exec(`
      BEGIN;
      ALTER TABLE messages ADD COLUMN cid TEXT;
      CREATE UNIQUE INDEX messages_cid ON messages (user_id, cid);
      PRAGMA user_version = 1;
      COMMIT;
    `);
  }

  const cache = new Map();
  const stmt = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);
  return {
    get: (sql, ...args) => stmt(sql).get(...args),
    all: (sql, ...args) => stmt(sql).all(...args),
    run: (sql, ...args) => stmt(sql).run(...args),
    /** Run `fn` so that either all of its writes are kept or none are. */
    transaction(fn) {
      db.exec('BEGIN');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled back, e.g. on a full disk */ }
        throw err;
      }
    },
    close: () => db.close(),
  };
}
