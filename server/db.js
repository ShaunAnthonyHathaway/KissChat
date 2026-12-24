import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const KEEP_BACKUPS = 7;
const KEEP_DAMAGED = 3;
const BACKUP_NAME = /^kisschat-\d{4}-\d{2}-\d{2}\.db$/;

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
 * disk, a permission problem or a locked file must never trigger a restore.
 */
export const isDamage = (err) => err instanceof DamagedError || [11, 26].includes(err.errcode & 0xff);

function checkIntegrity(db) {
  const { integrity_check: result } = db.prepare('PRAGMA integrity_check(1)').get();
  if (result !== 'ok') throw new DamagedError(result);
}

function syncToDisk(file) {
  const fd = fs.openSync(file, 'r+');
  fs.fsyncSync(fd);
  fs.closeSync(fd);
}

const newestFirst = (names) => names.sort().reverse();

/** Throws a damage error unless `file` is a sound KissChat database. */
function verifyCopy(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    checkIntegrity(db);
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('users', 'messages')").get();
    if (n !== 2) throw new DamagedError('it has no KissChat data');
  } finally {
    db.close();
  }
}

function connect(file) {
  const db = new DatabaseSync(file);
  try {
    // Exclusive locking keeps the WAL index in memory instead of an mmap'd file,
    // which matters because Unraid's /mnt/user is a FUSE filesystem.
    db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    checkIntegrity(db);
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
 * Opens the database, restoring the newest good backup if it is damaged or
 * missing. If damage shows up later, the same happens while running, and
 * `onReopened` is called because everything read before may be out of date.
 */
export function openDb(dataDir, { onReopened } = {}) {
  const file = path.join(dataDir, 'kisschat.db');
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  let db;
  const cache = new Map(); // SQL -> prepared statement
  let recovering = false, closed = false;

  const listBackups = () => newestFirst(fs.readdirSync(backupDir).filter((f) => BACKUP_NAME.test(f)));

  /** Move the database out of the way, so nothing is lost that could still be rescued by hand. */
  function setAside() {
    const name = `kisschat.db.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    for (const suffix of ['', '-wal', '-journal', '-shm']) {
      if (fs.existsSync(file + suffix)) fs.renameSync(file + suffix, path.join(dataDir, name + suffix));
    }
    const sets = newestFirst([...new Set(fs.readdirSync(dataDir)
      .map((f) => /^kisschat\.db\.damaged-[\dTZ-]*[\dZ]/.exec(f)?.[0]).filter(Boolean))]);
    for (const old of sets.slice(KEEP_DAMAGED)) {
      for (const suffix of ['', '-wal', '-journal', '-shm']) fs.rmSync(path.join(dataDir, old + suffix), { force: true });
    }
    return name;
  }

  /**
   * Often only an index is damaged. Copying the tables into a new database loses
   * nothing then; if a table is damaged too, SQLite refuses and so do we.
   */
  function rescue() {
    const copy = `${file}.restoring`;
    const discard = () => { for (const suffix of ['', '-wal', '-shm']) fs.rmSync(copy + suffix, { force: true }); };
    discard();
    let fresh;
    try {
      fresh = connect(copy);
      fresh.prepare('ATTACH ? AS old').run(file);
      fresh.exec('BEGIN');
      for (const table of ['users', 'files', 'messages', 'reactions', 'reads', 'sqlite_sequence']) {
        const columns = fresh.prepare(`PRAGMA old.table_info(${table})`).all().map((c) => c.name).join(', ');
        // Filling the other tables has already started new id counters; take the old ones instead.
        if (table === 'sqlite_sequence') fresh.exec('DELETE FROM main.sqlite_sequence');
        if (columns) fresh.exec(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM old.${table} NOT INDEXED`);
      }
      fresh.exec('COMMIT; DETACH old; PRAGMA journal_mode = DELETE');
      fresh.close();
      verifyCopy(copy);
      syncToDisk(copy);
      return copy;
    } catch (err) {
      try { fresh?.close(); } catch { /* already closed */ }
      discard();
      if (!isDamage(err)) throw err;
      return null;
    }
  }

  function restore() {
    for (const name of listBackups()) {
      const copy = `${file}.restoring`;
      try {
        fs.copyFileSync(path.join(backupDir, name), copy);
        verifyCopy(copy);
        syncToDisk(copy);
        fs.renameSync(copy, file);
        console.warn(`Restored the backup ${name}. Anything newer than that is gone from the chat.`);
        return;
      } catch (err) {
        fs.rmSync(copy, { force: true });
        if (!isDamage(err)) throw err;
        console.error(`The backup ${name} is damaged too (${err.message}); trying an older one.`);
      }
    }
    console.warn('There is no usable backup, so KissChat is starting with an empty chat.');
  }

  function open() {
    const missing = !fs.existsSync(file) || fs.statSync(file).size === 0;
    if (missing && listBackups().length) {
      console.error('The database is missing or empty, but there are backups.');
      setAside();
      restore();
    }
    try {
      db = connect(file);
    } catch (err) {
      if (!isDamage(err)) throw err;
      console.error(`The database is damaged: ${err.message}`);
      const rescued = rescue();
      console.error(`The damaged file was kept as ${setAside()}`);
      if (rescued) {
        fs.renameSync(rescued, file);
        console.warn('All messages and profiles could be rescued from it.');
      } else restore();
      db = connect(file);
    }
  }

  function recover() {
    recovering = false;
    if (closed) return;
    try { db.close(); } catch { /* it's being replaced anyway */ }
    cache.clear();
    open();
    onReopened?.();
  }

  /** Run a query; if it hits damage, recover as soon as the current work has unwound. */
  function guarded(fn) {
    try {
      return fn();
    } catch (err) {
      if (isDamage(err) && !recovering && !closed) {
        recovering = true;
        console.error(`Reading the database failed: ${err.message}`);
        setImmediate(recover);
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
      const name = `kisschat-${new Date().toISOString().slice(0, 10)}.db`;
      const target = path.join(backupDir, name);
      const partial = `${target}.partial`;
      try {
        if (fs.existsSync(target)) return;
        fs.rmSync(partial, { force: true });
        guarded(() => db.prepare('VACUUM INTO ?').run(partial)); // reads every table, so it also finds damage
        verifyCopy(partial);
        syncToDisk(partial);
        fs.renameSync(partial, target);
        for (const old of listBackups().slice(KEEP_BACKUPS)) fs.rmSync(path.join(backupDir, old), { force: true });
      } catch (err) {
        console.error(`Could not make today's backup: ${err.message}`);
        try { fs.rmSync(partial, { force: true }); } catch { /* tried */ }
      }
    },

    close() {
      closed = true;
      db.close();
    },
  };
}
