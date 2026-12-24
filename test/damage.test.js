import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { start } from '../server/app.js';
import { openDb } from '../server/db.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kisschat-damage-'));
after(() => fs.rmSync(root, { recursive: true }));
console.error = () => {};
const today = `kisschat-${new Date().toISOString().slice(0, 10)}.db`;
let n = 0;

const join = async (app, name) => (await fetch(`http://127.0.0.1:${app.port}/api/join`, {
  method: 'POST', body: JSON.stringify({ name }) })).headers.get('set-cookie').split(';')[0];
const whoami = async (app, cookie) => (await fetch(`http://127.0.0.1:${app.port}/api/me`, { headers: { cookie } })).status;
const count = (file) => {
  const db = new DatabaseSync(file);
  const row = db.prepare('SELECT COUNT(*) AS n FROM messages').get();
  db.close();
  return row.n;
};
function scribble(file, offset, length) {
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, Buffer.alloc(length, 0xa5), 0, length, offset);
  fs.closeSync(fd);
}

/** A stopped chat with one person, 400 messages and a backup of them. */
async function filled() {
  const dir = path.join(root, String(++n));
  fs.mkdirSync(dir);
  const b = {
    dir,
    db: path.join(dir, 'kisschat.db'),
    backups: path.join(dir, 'backups'),
    start: () => start({ dataDir: dir, uploadsDir: path.join(dir, 'uploads') }),
    kept: () => fs.readdirSync(dir).filter((f) => /\.damaged-.*Z$/.test(f)),
  };
  const app = await b.start();
  b.cookie = await join(app, 'Ann');
  await app.close();
  const db = new DatabaseSync(b.db);
  const add = db.prepare("INSERT INTO messages (conv, user_id, text, created) VALUES ('lobby', 1, ?, 1)");
  for (let i = 0; i < 400; i++) add.run(`message ${i} ${'x'.repeat(100)}`);
  db.close();
  fs.rmSync(path.join(b.backups, today));
  await (await b.start()).close();
  return b;
}

const damage = {
  'garbled header': (f) => scribble(f, 0, 100),
  'cut in half': (f) => fs.truncateSync(f, Math.floor(fs.statSync(f).size / 8192) * 4096),
  'cut mid-page': (f) => fs.truncateSync(f, 5000),
  'garbled middle': (f) => scribble(f, 4096 * 6, 4096 * 4),
};
for (const [name, harm] of Object.entries(damage)) {
  test(`${name}: starts with an empty chat and keeps the old file as it was`, async () => {
    const b = await filled();
    harm(b.db);
    const before = fs.readFileSync(b.db);
    const app = await b.start();
    assert.equal(await whoami(app, b.cookie), 401);
    assert.equal(await whoami(app, await join(app, 'Ann')), 200);
    await app.close();
    assert.equal(count(b.db), 0);
    assert.equal(b.kept().length, 1);
    assert.deepEqual(fs.readFileSync(path.join(b.dir, b.kept()[0])), before);
  });
}

test('copying a backup over the database brings the chat back', async () => {
  const b = await filled();
  scribble(b.db, 0, 100);
  await (await b.start()).close();
  fs.copyFileSync(path.join(b.backups, today), b.db);
  const app = await b.start();
  assert.equal(await whoami(app, b.cookie), 200);
  await app.close();
  assert.equal(count(b.db), 400);
});

test('damage while running: no crash, people pick a name again and carry on', async () => {
  const b = await filled();
  const app = await b.start();
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws`, { headers: { cookie: b.cookie } });
  ws.on('error', () => {});
  await new Promise((r) => ws.on('open', r));
  const closed = new Promise((r) => ws.on('close', r));
  fs.truncateSync(b.db, 4096);
  for (let i = 0; i < 9; i++) ws.send(JSON.stringify({ t: 'history', conv: 'lobby', before: 400 - i * 45 }));
  await closed;
  assert.equal(await whoami(app, b.cookie), 401);
  assert.equal(await whoami(app, await join(app, 'Ann')), 200);
  await app.close();
  assert.equal(b.kept().length, 1);
});

test('a locked database is an error, not damage', async () => {
  const b = await filled();
  const app = await b.start();
  await assert.rejects(b.start(), /locked/);
  await app.close();
  assert.equal(b.kept().length, 0);
  assert.equal(count(b.db), 400);
});

test('random flipped bits never stop it from starting', async () => {
  const b = await filled();
  const good = fs.readFileSync(b.db);
  let seed = 7;
  const random = (max) => (seed = (seed * 48271) % 2147483647) % max;
  for (let i = 0; i < 250; i++) {
    const bad = Buffer.from(good);
    bad[random(bad.length)] ^= 1 << random(8);
    fs.writeFileSync(b.db, bad);
    openDb(b.dir).close();
  }
  assert.ok(b.kept().length > 5, 'some flips were noticed');
});

test('seven daily backups are kept, and today’s is not remade', async () => {
  const b = await filled();
  for (let d = 10; d < 20; d++) fs.copyFileSync(path.join(b.backups, today), path.join(b.backups, `kisschat-2020-01-${d}.db`));
  fs.writeFileSync(path.join(b.backups, 'my-notes.txt'), 'keep');
  const { mtimeMs } = fs.statSync(path.join(b.backups, today));
  await (await b.start()).close();
  assert.equal(fs.statSync(path.join(b.backups, today)).mtimeMs, mtimeMs);
  fs.rmSync(path.join(b.backups, today));
  await (await b.start()).close();
  assert.deepEqual(fs.readdirSync(b.backups).sort(), ['kisschat-2020-01-14.db', 'kisschat-2020-01-15.db',
    'kisschat-2020-01-16.db', 'kisschat-2020-01-17.db', 'kisschat-2020-01-18.db', 'kisschat-2020-01-19.db', today, 'my-notes.txt'].sort());
});
