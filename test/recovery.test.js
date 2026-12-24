import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { start } from '../server/app.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kisschat-recovery-'));
after(() => fs.rmSync(root, { recursive: true }));
for (const level of ['warn', 'error']) console[level] = () => {};

const today = `kisschat-${new Date().toISOString().slice(0, 10)}.db`;
const PAGE = 4096;
let n = 0;

function box() {
  const dir = path.join(root, String(++n));
  const box = {
    dir,
    db: path.join(dir, 'kisschat.db'),
    backups: path.join(dir, 'backups'),
    start: () => start({ dataDir: dir, uploadsDir: path.join(dir, 'uploads') }),
    damaged: () => fs.readdirSync(dir).filter((f) => /\.damaged-.*Z$/.test(f)),
  };
  fs.mkdirSync(dir);
  return box;
}

const texts = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db.prepare('SELECT text FROM messages ORDER BY id').all().map((r) => r.text);
  db.close();
  return rows;
};

function scribble(file, offset, length) {
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, Buffer.alloc(length, 0xa5), 0, length, offset);
  fs.closeSync(fd);
}

const rootPage = (file, name) => {
  const db = new DatabaseSync(file, { readOnly: true });
  const { rootpage } = db.prepare('SELECT rootpage FROM sqlite_master WHERE name = ?').get(name);
  db.close();
  return rootpage;
};

const joinAs = async (app, name) => (await fetch(`http://127.0.0.1:${app.port}/api/join`, {
  method: 'POST', body: JSON.stringify({ name }) })).headers.get('set-cookie').split(';')[0];
const whoami = async (app, cookie) => (await fetch(`http://127.0.0.1:${app.port}/api/me`, { headers: { cookie } })).status;

async function open(app, cookie) {
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws`, { headers: { cookie } });
  ws.events = [];
  ws.on('message', (d) => ws.events.push(JSON.parse(d)));
  ws.on('error', () => {});
  await new Promise((resolve) => { ws.on('open', resolve); ws.on('close', resolve); });
  return ws;
}
async function until(check, what) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A stopped chat with 400 'old' messages in today's backup and one 'new' message after it. */
async function filled() {
  const b = box();
  let app = await b.start();
  b.cookie = await joinAs(app, 'Ann');
  await app.close();
  const db = new DatabaseSync(b.db);
  const add = db.prepare("INSERT INTO messages (conv, user_id, text, created) VALUES ('lobby', 1, ?, 1)");
  for (let i = 0; i < 400; i++) add.run(`old ${i} ${'x'.repeat(100)}`);
  db.close();
  fs.rmSync(path.join(b.backups, today));
  app = await b.start(); // makes today's backup
  await app.close();
  const again = new DatabaseSync(b.db);
  again.exec("INSERT INTO messages (conv, user_id, text, created) VALUES ('lobby', 1, 'new', 2)");
  again.close();
  assert.equal(texts(path.join(b.backups, today)).length, 400);
  return b;
}

const damage = {
  'garbled header': (f) => scribble(f, 0, 100),
  'cut in half': (f) => fs.truncateSync(f, Math.floor(fs.statSync(f).size / 2 / PAGE) * PAGE),
  'cut mid-page': (f) => fs.truncateSync(f, 5000),
  'garbled messages': (f) => scribble(f, (rootPage(f, 'messages') - 1) * PAGE, PAGE),
  'emptied': (f) => fs.truncateSync(f, 0),
  'deleted': (f) => fs.rmSync(f),
};
for (const [name, harm] of Object.entries(damage)) {
  test(`${name}: the backup is restored and people keep their profile`, async () => {
    const b = await filled();
    harm(b.db);
    const app = await b.start();
    assert.equal(await whoami(app, b.cookie), 200);
    await app.close();
    assert.equal(texts(b.db).length, 400);
    assert.equal(b.damaged().length, name === 'deleted' ? 0 : 1, 'the damaged file is kept');
  });
}

test('a damaged index loses nothing', async () => {
  const b = await filled();
  scribble(b.db, (rootPage(b.db, 'messages_conv') - 1) * PAGE, PAGE);
  await (await b.start()).close();
  assert.equal(texts(b.db).at(-1), 'new');
  assert.equal(b.damaged().length, 1);
  const db = new DatabaseSync(b.db);
  assert.equal(db.prepare("SELECT GROUP_CONCAT(seq) AS s FROM sqlite_sequence WHERE name = 'messages'").get().s, '401');
  db.close();
});

test('a damaged newest backup is skipped for an older one', async () => {
  const b = await filled();
  fs.copyFileSync(path.join(b.backups, today), path.join(b.backups, 'kisschat-2020-01-01.db'));
  scribble(path.join(b.backups, today), 0, 100);
  scribble(b.db, 0, 100);
  await (await b.start()).close();
  assert.equal(texts(b.db).length, 400);
});

test('without any backup it starts empty and keeps the damaged file', async () => {
  const b = await filled();
  fs.rmSync(b.backups, { recursive: true });
  scribble(b.db, 0, 100);
  const app = await b.start();
  assert.equal(await whoami(app, b.cookie), 401);
  await app.close();
  assert.equal(b.damaged().length, 1);
});

test('damage while running: no crash, everyone reconnects, chat carries on', async () => {
  const b = await filled();
  const app = await b.start();
  const ws = await open(app, b.cookie);
  await until(() => ws.events.some((e) => e.t === 'init'), 'init');
  // Leave only the first pages intact, then ask for history that isn't cached.
  fs.truncateSync(b.db, PAGE);
  const closed = new Promise((r) => ws.on('close', r));
  for (let i = 0; i < 9; i++) ws.send(JSON.stringify({ t: 'history', conv: 'lobby', before: 400 - i * 45 }));
  ws.send(JSON.stringify({ t: 'send', cid: 'c', conv: 'lobby', text: 'hi' }));
  await closed;
  assert.equal(await whoami(app, b.cookie), 200);
  const back = await open(app, b.cookie);
  back.send(JSON.stringify({ t: 'send', cid: 'c', conv: 'lobby', text: 'hi' }));
  await until(() => back.events.some((e) => e.t === 'sent'), 'sent');
  assert.ok(!ws.events.some((e) => e.t === 'error'));
  back.close();
  await app.close();
  assert.equal(texts(b.db).filter((t) => t === 'hi').length, 1);
});

test('a locked database is an error, not damage', async () => {
  const b = await filled();
  const first = await b.start();
  await assert.rejects(b.start(), /locked/);
  assert.equal(b.damaged().length, 0);
  await first.close();
  assert.equal(texts(b.db).at(-1), 'new');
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
  assert.deepEqual(fs.readdirSync(b.backups).sort(), [
    'kisschat-2020-01-14.db', 'kisschat-2020-01-15.db', 'kisschat-2020-01-16.db', 'kisschat-2020-01-17.db',
    'kisschat-2020-01-18.db', 'kisschat-2020-01-19.db', today, 'my-notes.txt'].sort());
});

test('only the three newest damaged files are kept', async () => {
  const b = await filled();
  for (let i = 0; i < 5; i++) {
    scribble(b.db, 0, 100);
    await (await b.start()).close();
  }
  assert.equal(b.damaged().length, 3);
  assert.equal(texts(b.db).length, 400);
});
