import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { isDamage, openDb } from './db.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const COOKIE = 'kisschat_id';
const COOKIE_AGE = 400 * 24 * 3600; // the longest browsers allow; renewed on every visit
const MAX_NAME = 32;
const MAX_TEXT = 4000;
const MAX_AVATAR = 2 * 1024 * 1024;
const MAX_FILE = 100 * 1024 * 1024;
const PAGE = 50;
const OFFLINE_GRACE_MS = 3000; // so a page refresh doesn't flicker presence

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.gif': 'image/gif',
};
// Everything else is served as a download, so shared HTML/SVG can't run as part of the app.
const INLINE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/(mp4|webm|ogg|quicktime)|audio\/[\w.+-]+)$/;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Shorten a file name without losing its extension. */
function cleanFileName(raw) {
  const name = (raw || 'file').toWellFormed().replace(/[\p{Cc}/\\]/gu, '_');
  if (name.length <= 200) return name;
  const ext = path.extname(name).slice(0, 20);
  return name.slice(0, 200 - ext.length).toWellFormed() + ext;
}

function cleanName(raw) {
  const name = String(raw ?? '').toWellFormed()
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim();
  const key = name.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!key) throw new HttpError(400, 'Please enter a display name.');
  if ([...name].length > MAX_NAME) throw new HttpError(400, `Display names can be up to ${MAX_NAME} characters.`);
  return { name, key };
}

function sniffImage(b) {
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return '.gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return null;
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > limit) throw new HttpError(413, 'That is too large.');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  try {
    const body = JSON.parse((await readBody(req, 16384)).toString());
    if (body && typeof body === 'object') return body;
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }
  throw new HttpError(400, 'Invalid request.');
}

export async function start({ dataDir, uploadsDir, port = 0 }) {
  const avatarDir = path.join(uploadsDir, 'avatars');
  const fileDir = path.join(uploadsDir, 'files');
  fs.mkdirSync(avatarDir, { recursive: true });
  fs.mkdirSync(fileDir, { recursive: true });
  /** userId -> Set of open sockets (one per tab/device) */
  const sockets = new Map();

  const db = openDb(dataDir, {
    // Nobody has a profile in the new database: disconnect everyone so they can pick a name.
    onReplaced() {
      sockets.clear();
      for (const ws of wss.clients) ws.terminate();
    },
  });

  // ---------- users ----------

  const userByToken = (token) => (token ? db.get('SELECT * FROM users WHERE token = ?', token) : undefined);
  const userById = (id) => db.get('SELECT * FROM users WHERE id = ?', id);

  const publicUser = (u) => ({
    id: u.id, name: u.name, avatar: u.avatar && `/avatars/${u.avatar}`,
    online: sockets.has(u.id), lastSeen: u.last_seen, deleted: !u.token,
  });

  function claimName(raw, selfId) {
    const { name, key } = cleanName(raw);
    const owner = db.get('SELECT id FROM users WHERE name_key = ?', key);
    if (owner && owner.id !== selfId) throw new HttpError(409, `“${name}” is already taken. Try another name.`);
    return { name, key };
  }

  const maxId = (conv) => db.get('SELECT MAX(id) AS id FROM messages WHERE conv = ?', conv).id ?? 0;

  function createUser(rawName) {
    const { name, key } = claimName(rawName);
    const token = randomBytes(24).toString('base64url');
    const { lastInsertRowid } = db.run(
      'INSERT INTO users (token, name, name_key, last_seen) VALUES (?, ?, ?, ?)', token, name, key, Date.now());
    markRead(Number(lastInsertRowid), 'lobby', maxId('lobby')); // old history isn't "unread"
    return userByToken(token);
  }

  function announceUser(id) {
    broadcast('lobby', { t: 'user', user: publicUser(userById(id)) });
  }

  function deleteUser(user) {
    if (user.avatar) fs.rmSync(path.join(avatarDir, user.avatar), { force: true });
    db.run(`UPDATE users SET token = NULL, name_key = NULL, avatar = NULL, prefs = '{}', name = ? WHERE id = ?`,
      `${user.name} (left)`, user.id);
    announceUser(user.id);
    for (const ws of sockets.get(user.id) ?? []) ws.close(4001, 'profile deleted');
  }

  // ---------- conversations ----------

  /** Returns the member ids of a conversation, 'all' for the lobby, or null if `userId` has no access. */
  function membersOf(conv, userId) {
    if (conv === 'lobby') return 'all';
    const m = /^dm:(\d+):(\d+)$/.exec(conv);
    if (!m) return null;
    const ids = [Number(m[1]), Number(m[2])];
    if (ids[0] >= ids[1] || !ids.includes(userId) || !ids.every(userById)) return null;
    return ids;
  }

  function broadcast(conv, event, exceptUser) {
    const data = JSON.stringify(event);
    const ids = conv === 'lobby' ? sockets.keys() : conv.split(':').slice(1).map(Number);
    for (const id of ids) {
      if (id === exceptUser) continue;
      for (const ws of sockets.get(id) ?? []) if (ws.readyState === ws.OPEN) ws.send(data);
    }
  }

  function markRead(userId, conv, id) {
    db.run(`INSERT INTO reads (user_id, conv, last_id) VALUES (?, ?, ?)
            ON CONFLICT DO UPDATE SET last_id = MAX(last_id, excluded.last_id)`, userId, conv, id);
  }

  const lastRead = (userId, conv) =>
    db.get('SELECT last_id FROM reads WHERE user_id = ? AND conv = ?', userId, conv)?.last_id ?? 0;

  const countUnread = (userId, conv) => db.get(
    'SELECT COUNT(*) AS n FROM messages WHERE conv = ? AND id > ? AND user_id != ?',
    conv, lastRead(userId, conv), userId).n;

  function conversationsOf(userId) {
    // user ids are integers from our own table, so the LIKE patterns are safe
    const convs = db.all(
      `SELECT conv, MAX(id) AS lastId FROM messages WHERE conv LIKE ? OR conv LIKE ? GROUP BY conv`,
      `dm:${userId}:%`, `dm:%:${userId}`);
    convs.push({ conv: 'lobby', lastId: maxId('lobby') });
    return convs.map(({ conv, lastId }) => {
      const peer = conv === 'lobby' ? null : conv.split(':').slice(1).map(Number).find((x) => x !== userId);
      return {
        conv, lastId, unread: countUnread(userId, conv), readId: lastRead(userId, conv),
        peerRead: peer ? lastRead(peer, conv) : 0,
      };
    });
  }

  function hydrate(m) {
    const file = m.file_id ? db.get('SELECT * FROM files WHERE id = ?', m.file_id) : null;
    const reply = m.reply_to
      ? db.get('SELECT id, user_id AS userId, text, file_id FROM messages WHERE id = ?', m.reply_to) : null;
    const reactions = {};
    for (const r of db.all('SELECT emoji, user_id FROM reactions WHERE message_id = ?', m.id)) {
      (reactions[r.emoji] ??= []).push(r.user_id);
    }
    return {
      id: m.id, conv: m.conv, userId: m.user_id, text: m.text, created: m.created, edited: m.edited,
      file: file && { url: `/files/${file.id}`, name: file.name, type: file.type, size: file.size, inline: INLINE.test(file.type) },
      replyTo: m.reply_to && (reply
        ? { id: reply.id, userId: reply.userId, text: reply.text.slice(0, 200) || (reply.file_id ? '📎 Attachment' : '') }
        : { id: m.reply_to, gone: true }),
      reactions,
    };
  }

  // ---------- websocket commands ----------

  const cleanText = (raw) => String(raw ?? '').toWellFormed().trim().slice(0, MAX_TEXT);

  function requireMessage(id, userId) {
    const m = Number.isSafeInteger(id) && db.get('SELECT * FROM messages WHERE id = ?', id);
    return m && membersOf(m.conv, userId) ? m : null;
  }

  const announceMessage = (id) => {
    const m = hydrate(db.get('SELECT * FROM messages WHERE id = ?', id));
    broadcast(m.conv, { t: 'update', message: m });
  };

  const commands = {
    ping(ws) {
      ws.send('{"t":"pong"}');
    },
    history(ws, userId, msg) {
      if (!membersOf(msg.conv, userId)) return;
      const before = Number.isSafeInteger(msg.before) ? msg.before : Number.MAX_SAFE_INTEGER;
      const rows = db.all(
        'SELECT * FROM messages WHERE conv = ? AND id < ? ORDER BY id DESC LIMIT ?', msg.conv, before, PAGE + 1);
      const more = rows.length > PAGE;
      ws.send(JSON.stringify({
        t: 'history', conv: msg.conv, before: msg.before ?? null, more,
        messages: rows.slice(0, PAGE).reverse().map(hydrate),
      }));
    },
    send(ws, userId, msg) {
      const cid = typeof msg.cid === 'string' && msg.cid.length <= 64 ? msg.cid : null;
      if (cid && db.get('SELECT 1 FROM messages WHERE user_id = ? AND cid = ?', userId, cid)) {
        return ws.send(JSON.stringify({ t: 'sent', cid })); // a resend of something we already have
      }
      if (!membersOf(msg.conv, userId)) throw new HttpError(403, 'That conversation is no longer available.');
      const text = cleanText(msg.text);
      const file = typeof msg.file === 'string' && db.get('SELECT id FROM files WHERE id = ?', msg.file);
      if (msg.file && !file) throw new HttpError(410, 'The attachment is no longer available. Please attach it again.');
      if (!text && !file) throw new HttpError(400, 'There was nothing to send.');
      const reply = requireMessage(msg.replyTo, userId);
      const { lastInsertRowid } = db.run(
        'INSERT INTO messages (conv, user_id, text, file_id, reply_to, created, cid) VALUES (?, ?, ?, ?, ?, ?, ?)',
        msg.conv, userId, text, file ? file.id : null, reply?.conv === msg.conv ? reply.id : null, Date.now(), cid);
      const id = Number(lastInsertRowid);
      ws.send(JSON.stringify({ t: 'sent', cid }));
      broadcast(msg.conv, { t: 'message', message: hydrate(db.get('SELECT * FROM messages WHERE id = ?', id)) });
    },
    edit(ws, userId, msg) {
      const m = requireMessage(msg.id, userId);
      const text = cleanText(msg.text);
      if (!m || m.user_id !== userId || (!text && !m.file_id) || text === m.text) return;
      db.run('UPDATE messages SET text = ?, edited = ? WHERE id = ?', text, Date.now(), m.id);
      announceMessage(m.id);
    },
    delete(ws, userId, msg) {
      const m = requireMessage(msg.id, userId);
      if (!m || m.user_id !== userId) return;
      db.run('DELETE FROM reactions WHERE message_id = ?', m.id);
      db.run('DELETE FROM messages WHERE id = ?', m.id);
      if (m.file_id && !db.get('SELECT 1 FROM messages WHERE file_id = ?', m.file_id)) {
        db.run('DELETE FROM files WHERE id = ?', m.file_id);
        fs.rmSync(path.join(fileDir, m.file_id), { force: true });
      }
      broadcast(m.conv, { t: 'delete', conv: m.conv, id: m.id, userId: m.user_id });
    },
    react(ws, userId, msg) {
      const m = requireMessage(msg.id, userId);
      const emoji = String(msg.emoji ?? '');
      if (!m || emoji.length > 16 || !/^\p{RGI_Emoji}$/v.test(emoji)) return;
      const { changes } = db.run(
        'DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', m.id, userId, emoji);
      if (!changes) db.run('INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)', m.id, userId, emoji);
      announceMessage(m.id);
    },
    typing(ws, userId, msg) {
      if (membersOf(msg.conv, userId)) broadcast(msg.conv, { t: 'typing', conv: msg.conv, userId, on: !!msg.on }, userId);
    },
    read(ws, userId, msg) {
      if (!membersOf(msg.conv, userId) || !Number.isSafeInteger(msg.id)) return;
      const id = Math.min(msg.id, maxId(msg.conv));
      markRead(userId, msg.conv, id);
      const event = { t: 'read', conv: msg.conv, userId, id };
      const own = JSON.stringify({ ...event, unread: countUnread(userId, msg.conv) });
      for (const s of sockets.get(userId) ?? []) s.send(own);
      if (msg.conv !== 'lobby') broadcast(msg.conv, event, userId); // drives "Seen" in direct messages
    },
  };

  function onConnect(ws, user) {
    const { id } = user;
    ws.alive = true;
    const wasOnline = sockets.has(id);
    if (!wasOnline) sockets.set(id, new Set());
    sockets.get(id).add(ws);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('message', (data) => {
      ws.alive = true;
      let msg;
      try {
        msg = JSON.parse(data);
        if (Object.hasOwn(commands, msg?.t) && userById(id)?.token) commands[msg.t](ws, id, msg);
      } catch (err) {
        if (isDamage(err)) return; // everyone is about to be disconnected
        if (!err.status) console.error(`Command ${msg?.t ?? '(unreadable)'} failed:`, err.message);
        ws.send(JSON.stringify({
          t: 'error', of: msg?.t, cid: msg?.cid,
          error: err.status ? err.message : 'The server couldn’t save that. Its storage may be full.',
        }));
      }
    });
    ws.on('close', () => setTimeout(() => {
      const set = sockets.get(id);
      set?.delete(ws);
      if (closed || !set || set.size) return;
      sockets.delete(id);
      try {
        db.run('UPDATE users SET last_seen = ? WHERE id = ?', Date.now(), id);
      } catch (err) { // e.g. disk full; not worth taking everyone else's chat down
        console.error('Could not record last seen:', err.message);
      }
      try {
        announceUser(id);
      } catch (err) {
        console.error('Could not announce a departure:', err.message);
      }
    }, OFFLINE_GRACE_MS).unref());

    if (!wasOnline) announceUser(id);

    ws.send(JSON.stringify({
      t: 'init', me: id, prefs: JSON.parse(user.prefs),
      users: db.all('SELECT * FROM users').map(publicUser), convs: conversationsOf(id),
    }));
  }

  // ---------- http ----------

  const tokenOf = (req) => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? '')?.[1];
  const setCookie = (res, token) => res.setHeader('Set-Cookie',
    `${COOKIE}=${token}; Path=/; Max-Age=${token ? COOKIE_AGE : 0}; HttpOnly; SameSite=Lax`);

  function sendJson(res, body, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function sendFile(req, res, file, headers) {
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st?.isFile()) throw new HttpError(404, 'Not found');
    const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    headers = { ETag: etag, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', ...headers };
    if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();

    // Browsers need range support to seek in (and, on Safari, to play) media.
    let start = 0, end = st.size - 1, status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else start = Math.max(0, st.size - Number(range[2]));
      if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end();
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    res.writeHead(status, { ...headers, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD' || !st.size) return res.end();
    await pipeline(fs.createReadStream(file, { start, end }), res).catch(() => {}); // client went away
  }

  async function saveUpload(req, url) {
    const id = randomBytes(16).toString('hex');
    const dest = path.join(fileDir, id);
    let size = 0;
    const limit = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        cb(size > MAX_FILE ? new HttpError(413, 'Files can be up to 100 MB.') : null, chunk);
      },
    });
    try {
      await pipeline(req, limit, fs.createWriteStream(dest));
    } catch (err) {
      fs.rmSync(dest, { force: true });
      throw err;
    }
    const name = cleanFileName(url.searchParams.get('name'));
    const type = /^[\w.+-]+\/[\w.+-]+/.exec(req.headers['content-type'] ?? '')?.[0].toLowerCase() ?? 'application/octet-stream';
    db.run('INSERT INTO files (id, name, type, size) VALUES (?, ?, ?, ?)', id, name, type, size);
    return { id };
  }

  const routes = {
    'GET /api/me': (req, res, user) => {
      setCookie(res, user.token);
      sendJson(res, { id: user.id });
    },
    'PATCH /api/me': async (req, res, user) => {
      const body = await readJson(req);
      if (body.name !== undefined) {
        const { name, key } = claimName(body.name, user.id);
        db.run('UPDATE users SET name = ?, name_key = ? WHERE id = ?', name, key, user.id);
        announceUser(user.id);
      }
      if (body.prefs && typeof body.prefs === 'object') {
        const prefs = { ...JSON.parse(user.prefs) };
        if (['system', 'light', 'dark'].includes(body.prefs.theme)) prefs.theme = body.prefs.theme;
        for (const k of ['sound', 'blink', 'desktop']) if (typeof body.prefs[k] === 'boolean') prefs[k] = body.prefs[k];
        db.run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify(prefs), user.id);
        for (const ws of sockets.get(user.id) ?? []) ws.send(JSON.stringify({ t: 'prefs', prefs }));
      }
      sendJson(res, publicUser(userById(user.id)));
    },
    'DELETE /api/me': (req, res, user) => {
      deleteUser(user);
      setCookie(res, '');
      sendJson(res, {});
    },
    'PUT /api/avatar': async (req, res, user) => {
      const data = await readBody(req, MAX_AVATAR);
      const ext = sniffImage(data);
      if (!ext) throw new HttpError(415, 'That file isn’t a supported image.');
      const file = `${user.id}-${randomBytes(6).toString('hex')}${ext}`;
      await fs.promises.writeFile(path.join(avatarDir, file), data);
      replaceAvatar(user.id, file);
      sendJson(res, {});
    },
    'DELETE /api/avatar': (req, res, user) => {
      replaceAvatar(user.id, null);
      sendJson(res, {});
    },
    'POST /api/upload': async (req, res, user, url) => sendJson(res, await saveUpload(req, url)),
    'GET /api/link': (req, res, user) => sendJson(res, { path: `/link/${user.token}` }),
  };

  function replaceAvatar(userId, file) {
    const old = userById(userId).avatar;
    db.run('UPDATE users SET avatar = ? WHERE id = ?', file, userId);
    if (old) fs.rmSync(path.join(avatarDir, old), { force: true });
    announceUser(userId);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const { pathname } = url;

    if (pathname === '/api/join' && req.method === 'POST') {
      const user = createUser((await readJson(req)).name);
      setCookie(res, user.token);
      return sendJson(res, { id: user.id });
    }
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const route = routes[`${method} ${pathname}`];
    if (route) {
      const user = userByToken(tokenOf(req));
      if (!user) throw new HttpError(401, 'Pick a display name first.');
      return route(req, res, user, url);
    }
    if (method !== 'GET') throw new HttpError(404, 'Not found');

    if (pathname === '/healthz') return sendJson(res, { ok: true });

    const link = /^\/link\/([\w-]+)$/.exec(pathname);
    if (link) {
      const user = userByToken(link[1]);
      if (user) setCookie(res, user.token);
      return res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }).end();
    }
    const avatar = /^\/avatars\/([\w-]+(\.\w+))$/.exec(pathname);
    if (avatar) {
      return sendFile(req, res, path.join(avatarDir, avatar[1]),
        { 'Content-Type': TYPES[avatar[2]] ?? 'application/octet-stream', 'Cache-Control': 'public, max-age=31536000, immutable' });
    }
    const fileId = /^\/files\/([0-9a-f]{32})$/.exec(pathname)?.[1];
    const file = fileId && db.get('SELECT * FROM files WHERE id = ?', fileId);
    if (file) {
      const inline = INLINE.test(file.type);
      const encoded = encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
      return sendFile(req, res, path.join(fileDir, file.id), {
        'Content-Type': inline ? file.type : 'application/octet-stream',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encoded}`,
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
    }
    const asset = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!/^[\w-]+\.\w+$/.test(asset)) throw new HttpError(404, 'Not found');
    return sendFile(req, res, path.join(PUBLIC_DIR, asset),
      { 'Content-Type': TYPES[path.extname(asset)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!err.status && !req.destroyed) console.error(req.method, req.url.split('?')[0], err);
      if (res.headersSent) return res.destroy();
      // Don't let the rest of a rejected upload be parsed as the next request.
      if (!req.complete) res.setHeader('Connection', 'close');
      sendJson(res, { error: err.status ? err.message : 'Something went wrong on the server.' }, err.status ?? 500);
    });
  });
  server.requestTimeout = 0; // large uploads over slow links

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    // Node stops handling this socket's errors on upgrade; without a listener a
    // connection reset would crash the process.
    socket.on('error', () => {});
    let user;
    try {
      user = userByToken(tokenOf(req));
    } catch (err) {
      console.error('Could not look up a profile:', err.message);
      return socket.destroy(); // the browser retries
    }
    if (req.url !== '/ws' || !user) {
      socket.once('finish', () => socket.destroy());
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      try {
        onConnect(ws, user);
      } catch (err) {
        console.error('Could not set up a connection:', err.message);
        ws.terminate();
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, 30_000);

  await new Promise((resolve, reject) => server.once('error', reject).listen(port, resolve));

  db.backUp();
  const backups = setInterval(db.backUp, 3600_000); // does nothing once today's exists

  let closed = false;
  return {
    port: server.address().port,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(backups);
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      try {
        for (const id of sockets.keys()) db.run('UPDATE users SET last_seen = ? WHERE id = ?', Date.now(), id);
      } catch (err) {
        console.error('Could not record last seen:', err.message);
      }
      db.close();
    },
  };
}
