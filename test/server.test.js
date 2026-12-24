import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { start } from '../server/app.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kisschat-'));
const opts = { dataDir: path.join(dir, 'data'), uploadsDir: path.join(dir, 'uploads') };
fs.mkdirSync(opts.dataDir);
let app, base;
const boot = async () => { app = await start(opts); base = `http://127.0.0.1:${app.port}`; };
before(boot);
after(async () => { await app.close(); fs.rmSync(dir, { recursive: true }); });

const api = (cookie, method, url, body, headers = {}) => fetch(base + url, {
  method, headers: { cookie, ...headers }, redirect: 'manual',
  body: body === undefined || Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body),
});
const cookieOf = (res) => res.headers.get('set-cookie').split(';')[0];

async function join(name) {
  const res = await api('', 'POST', '/api/join', { name });
  assert.equal(res.status, 200);
  return { cookie: cookieOf(res), id: (await res.json()).id };
}

/** A connected client whose next(type) resolves with the next event of that type. */
async function client(cookie) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { cookie } });
  const queue = [], waiting = [];
  ws.on('message', (d) => {
    const msg = JSON.parse(d);
    const i = waiting.findIndex((w) => w.t === msg.t);
    if (i >= 0) waiting.splice(i, 1)[0].resolve(msg); else queue.push(msg);
  });
  ws.on('error', () => {});
  const c = {
    queue,
    send: (m) => ws.send(JSON.stringify(m)),
    close: () => ws.close(),
    next(t) {
      const i = queue.findIndex((m) => m.t === t);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        waiting.push({ t, resolve });
        setTimeout(() => reject(new Error(`timed out waiting for ${t}`)), 3000).unref();
      });
    },
    /** Resolves once the server has handled everything sent so far. */
    async sync() { c.send({ t: 'ping' }); await c.next('pong'); },
  };
  c.init = await c.next('init');
  return c;
}

test('names must be unique, ignoring case, spacing and look-alike forms', async () => {
  await join('Alice');
  for (const name of ['alice', ' ALICE ', 'Ａlice', 'Ali\u200bce']) {
    assert.equal((await api('', 'POST', '/api/join', { name })).status, 409, name);
  }
  for (const name of ['', '   ', '\u200b', 'x'.repeat(33)]) {
    assert.equal((await api('', 'POST', '/api/join', { name })).status, 400, JSON.stringify(name));
  }
});

test('renaming updates everyone and frees the old name', async () => {
  const a = await join('Rena'), b = await join('Watcher');
  const wb = await client(b.cookie);
  await wb.next('user'); // our own arrival
  assert.equal((await api(a.cookie, 'PATCH', '/api/me', { name: 'watcher' })).status, 409);
  assert.equal((await api(a.cookie, 'PATCH', '/api/me', { name: 'RENA' })).status, 200, 'own name, new case');
  assert.equal((await api(a.cookie, 'PATCH', '/api/me', { name: 'Renamed' })).status, 200);
  assert.equal((await wb.next('user')).user.name, 'RENA');
  assert.equal((await wb.next('user')).user.name, 'Renamed');
  await join('Rena');
  wb.close();
});

test('lobby chat: typing, messages, replies, reactions, edit, delete', async () => {
  const a = await join('Ann'), b = await join('Ben');
  const wa = await client(a.cookie), wb = await client(b.cookie);
  wa.send({ t: 'typing', conv: 'lobby', on: true });
  assert.deepEqual(await wb.next('typing'), { t: 'typing', conv: 'lobby', userId: a.id, on: true });

  wa.send({ t: 'send', conv: 'lobby', text: ' hi ' });
  const { message } = await wb.next('message');
  assert.equal(message.text, 'hi');
  wb.send({ t: 'send', conv: 'lobby', text: 'hey', replyTo: message.id });
  assert.equal((await wb.next('message')).message.replyTo.text, 'hi');

  wb.send({ t: 'react', id: message.id, emoji: '❤️' });
  assert.deepEqual((await wa.next('update')).message.reactions, { '❤️': [b.id] });
  wb.send({ t: 'react', id: message.id, emoji: '❤️' });
  assert.deepEqual((await wa.next('update')).message.reactions, {});
  wb.send({ t: 'react', id: message.id, emoji: 'nope' });

  wb.send({ t: 'edit', id: message.id, text: 'hacked' });
  wb.send({ t: 'delete', id: message.id });
  wa.send({ t: 'edit', id: message.id, text: 'hello' });
  assert.equal((await wa.next('update')).message.text, 'hello');
  wa.send({ t: 'delete', id: message.id });
  assert.equal((await wb.next('delete')).id, message.id);
  wa.close(); wb.close();
});

test('direct messages reach only the two people in them', async () => {
  const [a, b, c] = [await join('D1'), await join('D2'), await join('D3')];
  const [wa, wb, wc] = [await client(a.cookie), await client(b.cookie), await client(c.cookie)];
  const conv = `dm:${a.id}:${b.id}`;
  wa.send({ t: 'send', conv, text: 'psst' });
  const { message } = await wb.next('message');
  wc.send({ t: 'history', conv });
  wc.send({ t: 'send', conv, text: 'intrude' });
  wc.send({ t: 'react', id: message.id, emoji: '👍' });
  await wc.sync();
  assert.ok(!wc.queue.some((m) => ['message', 'history', 'update'].includes(m.t)));

  wb.send({ t: 'read', conv, id: message.id });
  assert.deepEqual(await wa.next('read'), { t: 'read', conv, userId: b.id, id: message.id });
  for (const w of [wa, wb, wc]) w.close();
});

test('unread counts, history paging and profiles survive a restart', async () => {
  const a = await join('Pat'), b = await join('Quinn');
  const wa = await client(a.cookie);
  for (let i = 0; i < 60; i++) wa.send({ t: 'send', conv: 'lobby', text: `n${i}` });
  await wa.sync();
  await app.close();
  await boot();
  const wb = await client(b.cookie);
  assert.equal(wb.init.convs.find((c) => c.conv === 'lobby').unread, 60);
  wb.send({ t: 'history', conv: 'lobby' });
  const p1 = await wb.next('history');
  assert.equal(p1.messages.at(-1).text, 'n59');
  assert.equal(p1.messages.length, 50);
  assert.equal(p1.more, true);
  wb.send({ t: 'history', conv: 'lobby', before: p1.messages[0].id });
  assert.equal((await wb.next('history')).messages.at(-1).text, 'n9');
  wb.close();
});

test('a resend after a lost connection is not stored twice; refusals are reported', async () => {
  const a = await join('Rae');
  const wa = await client(a.cookie);
  wa.send({ t: 'send', cid: 'x1', conv: 'lobby', text: 'once' });
  assert.equal((await wa.next('sent')).cid, 'x1');
  await wa.next('message');
  wa.send({ t: 'send', cid: 'x1', conv: 'lobby', text: 'once' });
  assert.equal((await wa.next('sent')).cid, 'x1');
  wa.send({ t: 'send', cid: 'x2', conv: 'dm:1:999999', text: 'hi' });
  assert.equal((await wa.next('error')).cid, 'x2');
  await wa.sync();
  assert.ok(!wa.queue.some((m) => m.t === 'message'));
  wa.close();
});

test('reading clears unread on other devices even if the newest message was deleted', async () => {
  const a = await join('Sam'), b = await join('Tess');
  const phone = await client(a.cookie), laptop = await client(a.cookie), wb = await client(b.cookie);
  wb.send({ t: 'send', conv: 'lobby', text: 'one' });
  wb.send({ t: 'send', conv: 'lobby', text: 'two' });
  await phone.next('message');
  const { message: two } = await phone.next('message');
  wb.send({ t: 'delete', id: two.id });
  await phone.next('delete');
  phone.send({ t: 'read', conv: 'lobby', id: two.id });
  assert.equal((await laptop.next('read')).unread, 0);
  for (const w of [phone, laptop, wb]) w.close();
});

test('a rejected websocket that resets does not take the server down', async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => {
      const s = net.connect(app.port, '127.0.0.1', () => {
        s.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
          + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
        setTimeout(() => { s.resetAndDestroy(); resolve(); }, i * 3);
      });
      s.on('error', () => {});
    });
  }
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('a database from the first release is upgraded in place', async () => {
  const old = fs.mkdtempSync(path.join(dir, 'old-'));
  const db = new DatabaseSync(path.join(old, 'kisschat.db'));
  db.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, conv TEXT NOT NULL, user_id INTEGER NOT NULL,
    text TEXT NOT NULL, file_id TEXT, reply_to INTEGER, created INTEGER NOT NULL, edited INTEGER);
    INSERT INTO messages (conv, user_id, text, created) VALUES ('lobby', 1, 'from v1', 1), ('lobby', 1, 'also', 2);`);
  db.close();
  for (let i = 0; i < 2; i++) {
    const other = await start({ dataDir: old, uploadsDir: path.join(old, 'up') });
    await other.close();
  }
  const check = new DatabaseSync(path.join(old, 'kisschat.db'));
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM messages WHERE cid IS NULL').get().n, 2);
  check.close();
});

test('sending does not mark messages the sender has not seen as read', async () => {
  const a = await join('Una'), b = await join('Vic');
  const wa = await client(a.cookie), wb = await client(b.cookie);
  wb.send({ t: 'send', conv: 'lobby', text: 'unseen' });
  await wa.next('message');
  wa.send({ t: 'send', cid: 'late', conv: 'lobby', text: 'typed earlier' });
  await wa.next('sent');
  const again = await client(a.cookie);
  assert.equal(again.init.convs.find((c) => c.conv === 'lobby').unread, 1);
  for (const w of [wa, wb, again]) w.close();
});

test('uploads: images inline, HTML forced to download, ranges, removed with the message', async () => {
  const a = await join('Uma');
  const wa = await client(a.cookie);
  const put = async (type, body, name) => (await (await api(a.cookie, 'POST', `/api/upload?name=${encodeURIComponent(name)}`, body, { 'content-type': type })).json()).id;
  const id = await put('image/png', Buffer.from('0123456789'), 'pic “1”.png');
  let res = await fetch(`${base}/files/${id}`);
  assert.equal(res.headers.get('content-type'), 'image/png');
  res = await fetch(`${base}/files/${id}`, { headers: { range: 'bytes=2-4' } });
  assert.equal(res.status, 206);
  assert.equal(await res.text(), '234');

  const long = await put('application/pdf', Buffer.from('x'), `${'long '.repeat(60)}.pdf`);
  wa.send({ t: 'send', conv: 'lobby', file: long });
  assert.match((await wa.next('message')).message.file.name, /^.{196}\.pdf$/);

  const html = await put('text/html', '<script>', 'x.html');
  res = await fetch(`${base}/files/${html}`);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition'), /^attachment/);

  wa.send({ t: 'send', conv: 'lobby', file: id });
  const { message } = await wa.next('message');
  assert.equal(message.file.name, 'pic “1”.png');
  wa.send({ t: 'delete', id: message.id });
  await wa.next('delete');
  assert.equal((await fetch(`${base}/files/${id}`)).status, 404);
  assert.equal((await api('', 'POST', '/api/upload', 'x')).status, 401);
  wa.close();
});

test('avatars are checked and served; paths cannot escape', async () => {
  const a = await join('Ava');
  assert.equal((await api(a.cookie, 'PUT', '/api/avatar', 'not an image')).status, 415);
  const png = Buffer.from('89504e470d0a1a0a00', 'hex');
  assert.equal((await api(a.cookie, 'PUT', '/api/avatar', png)).status, 200);
  const wa = await client(a.cookie);
  const { avatar } = wa.init.users.find((u) => u.id === a.id);
  assert.equal((await fetch(base + avatar)).headers.get('content-type'), 'image/png');
  for (const p of ['/..%2fpackage.json', '/avatars/..%2f..%2fdata%2fkisschat.db', '/files/nope']) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
  wa.close();
});

test('device link signs in another browser; deleting the profile frees the name', async () => {
  const a = await join('Lin');
  const { path: link } = await (await api(a.cookie, 'GET', '/api/link')).json();
  const res = await api('', 'GET', link);
  assert.equal(res.status, 302);
  assert.equal(cookieOf(res), a.cookie);
  assert.equal((await api(a.cookie, 'DELETE', '/api/me')).status, 200);
  assert.equal((await api(a.cookie, 'GET', '/api/me')).status, 401);
  await join('Lin');
});
