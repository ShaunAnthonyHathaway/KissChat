import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const KEEP_BACKUPS = 7;

const SCHEMA = `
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
`;

class DamagedError extends Error {}

/**
 * True only when SQLite says the contents are bad (CORRUPT, NOTADB). A full
 * disk, a permission problem or a locked file must not cost anyone their chat.
 */
export const isDamage = (err) => err instanceof DamagedError || [11, 26].includes(err.errcode & 0xff);

function connect(file) {
  const db = new DatabaseSync(file);
  try {
    // Exclusive locking keeps the WAL index in memory instead of an mmap'd file,
    // which matters because Unraid's /mnt/user is a FUSE filesystem.
    db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    const { integrity_check: result } = db.prepare('PRAGMA integrity_check(1)').get();
    if (result !== 'ok') throw new DamagedError(result);
    db.exec(SCHEMA);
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
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * Opens the database. A damaged one is set aside and replaced by an empty one,
 * at startup or while running; `onReplaced` is called in the second case.
 */
export function openDb(dataDir, { onReplaced } = {}) {
  const file = path.join(dataDir, 'kisschat.db');
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const cache = new Map(); // SQL -> prepared statement
  let db, replacing = false, closed = false;

  function open() {
    try {
      db = connect(file);
    } catch (err) {
      if (!isDamage(err)) throw err;
      const kept = `kisschat.db.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      for (const suffix of ['', '-wal', '-journal', '-shm']) {
        if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, path.join(dataDir, kept + suffix));
      }
      console.error(`The database is damaged (${err.message}), so KissChat is starting with an empty chat.`);
      console.error(`The old one was kept as ${kept}. To go back to a daily backup instead, stop KissChat`);
      console.error('and copy the newest file from the backups folder over kisschat.db.');
      db = connect(file);
    }
  }

  /** Run a query; if it hits damage, replace the database once the current work has unwound. */
  function guarded(fn) {
    try {
      return fn();
    } catch (err) {
      if (isDamage(err) && !replacing && !closed) {
        replacing = true;
        setImmediate(() => {
          replacing = false;
          if (closed) return;
          try { db.close(); } catch { /* it's being replaced anyway */ }
          cache.clear();
          open();
          onReplaced?.();
        });
      }
      throw err;
    }
  }

  const stmt = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);

  open();
  return {
    get: (sql, ...args) => guarded(() => stmt(sql).get(...args)),
    all: (sql, ...args) => guarded(() => stmt(sql).all(...args)),
    run: (sql, ...args) => guarded(() => stmt(sql).run(...args)),

    /** Write today's backup unless it exists. Never throws: the chat matters more than the backup. */
    backUp() {
      const target = path.join(backupDir, `kisschat-${new Date().toISOString().slice(0, 10)}.db`);
      const partial = path.join(backupDir, 'unfinished');
      try {
        if (fs.existsSync(target)) return;
        fs.rmSync(partial, { force: true });
        guarded(() => db.prepare('VACUUM INTO ?').run(partial));
        fs.renameSync(partial, target);
        const backups = fs.readdirSync(backupDir).filter((f) => /^kisschat-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
        for (const old of backups.slice(0, -KEEP_BACKUPS)) fs.rmSync(path.join(backupDir, old));
      } catch (err) {
        console.error(`Could not make today's backup: ${err.message}`);
      }
    },

    close() {
      closed = true;
      db.close();
    },
  };
}
