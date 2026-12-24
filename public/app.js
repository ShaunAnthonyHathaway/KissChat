const $ = (id) => document.getElementById(id);

/** el('div', { className, onclick, ... }, ...children) */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

const EMOJI = [...new Intl.Segmenter().segment(
  '😀😂🤣😊😍🥰😘😗😋😜🤪😎🤩🥳😏😉🙂🙃😌😴🤔🤨😐🙄😬😳🥺😢😭😤😡🤬🤯😱😨😅😇🤗🤭🤫🤐🥴🤢🤮🤧🥶🥵🤠😈👻💀🤖👽💩' +
  '💋👄❤️🧡💛💚💙💜🖤💔💕💯💥✨⭐🔥🎉🎂🎁🏆👍👎👌✌️🤞🤘👋👏🙌🙏💪👀🧠👑🌹🌈☀️🌙⚡❄️🍕🍔🌮🍿🍩🍺🍷☕🎮🎵🎸⚽🚗✈️🚀💻📱💡💰📌✅❌❓❗💤',
)].map((s) => s.segment);
const QUICK = ['👍', '❤️', '😂', '💋'];

const touch = matchMedia('(pointer: coarse)').matches;

// ---------- state ----------

const state = {
  me: null,
  prefs: {},
  users: new Map(),     // id -> user
  convs: new Map(),     // conv -> { unread, lastId, readId, peerRead }
  history: new Map(),   // conv -> { messages, more } for conversations loaded this connection
  typing: new Map(),    // conv -> Map(userId -> expiry timer)
  drafts: new Map(),    // conv -> unsent text
  pending: new Map(),   // cid -> message the server hasn't confirmed yet
  conv: 'lobby',
  replyTo: null,
  editing: null,
  beforeEdit: '',       // what was in the composer when editing started
  files: [],            // attached but not sent yet: { conv, file, preview, sending }
};
const DEFAULT_PREFS = { theme: 'system', sound: true, blink: true, desktop: false };
const pref = (k) => state.prefs[k] ?? DEFAULT_PREFS[k];

const user = (id) => state.users.get(id) ?? { id, name: 'Unknown', deleted: true };
const dmWith = (id) => `dm:${Math.min(id, state.me)}:${Math.max(id, state.me)}`;
const peerOf = (conv) => conv === 'lobby' ? null : conv.split(':').slice(1).map(Number).find((x) => x !== state.me);
const convInfo = (conv) => {
  if (!state.convs.has(conv)) state.convs.set(conv, { unread: 0, lastId: 0, readId: 0, peerRead: 0 });
  return state.convs.get(conv);
};
const watching = () => document.visibilityState === 'visible' && document.hasFocus();

// ---------- server ----------

async function api(method, path, body) {
  const raw = body instanceof Blob;
  const res = await fetch(path, {
    method,
    headers: body && !raw ? { 'Content-Type': 'application/json' } : {},
    body: raw || !body ? body : JSON.stringify(body),
    signal: method === 'GET' ? AbortSignal.timeout(8000) : undefined,
  }).catch(() => { throw new Error('Can’t reach the server. Try again in a moment.'); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
  return data;
}

let ws, retry = 0, retryTimer, lastHeard = 0;

function send(msg) {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

function connect() {
  clearTimeout(retryTimer);
  detach();
  const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  sock.onopen = () => { retry = 0; lastHeard = Date.now(); };
  sock.onmessage = (e) => {
    lastHeard = Date.now();
    const msg = JSON.parse(e.data);
    handlers[msg.t]?.(msg);
  };
  sock.onclose = connectionLost;
  setTimeout(() => { if (sock === ws && sock.readyState === WebSocket.CONNECTING) connectionLost(); }, 10_000);
}

function detach() {
  if (!ws) return;
  ws.onclose = ws.onmessage = null;
  ws.close();
  ws = null;
}

function connectionLost() {
  detach();
  $('offline-bar').hidden = false;
  // Only visible if we never got in: usually a reverse proxy without WebSocket support.
  $('join-error').textContent = 'Can’t open a live connection to the server. Still trying…';
  clearTimeout(retryTimer);
  retryTimer = setTimeout(reconnect, Math.min(500 * 2 ** retry++, 10_000));
}

/** Check the profile still exists before reconnecting; if not, go back to the welcome screen. */
async function reconnect() {
  clearTimeout(retryTimer);
  try {
    await api('GET', '/api/me');
  } catch (err) {
    if (err.status === 401) return showWelcome();
  }
  connect();
}

// Notice silently dead connections (sleeping laptops, Wi-Fi changes).
const REPLY_MS = 6000;
function probe() {
  const sock = ws, asked = Date.now();
  if (send({ t: 'ping' })) setTimeout(() => { if (sock === ws && lastHeard < asked) connectionLost(); }, REPLY_MS);
}
setInterval(probe, 20_000);
/** Coming back to the page or the network: don't wait for the next scheduled check. */
function checkConnection() {
  if (!state.me) return;
  if (!ws) reconnect();
  else if (Date.now() - lastHeard > 3000) probe();
}
window.addEventListener('online', checkConnection);

const handlers = {
  init(msg) {
    state.me = msg.me;
    state.users = new Map(msg.users.map((u) => [u.id, u]));
    state.convs = new Map(msg.convs.map(({ conv, ...info }) => [conv, info]));
    state.history.clear();
    state.typing.clear();
    $('offline-bar').hidden = true;
    $('join-error').textContent = '';
    $('welcome').hidden = true;
    $('app').hidden = false;
    handlers.prefs(msg);
    openConv(state.conv);
    updateAttention();
    // Anything we never got an answer for. The server ignores the ones it already has.
    for (const p of state.pending.values()) if (!p.failed) sendPending(p);
    prepareSound();
  },

  sent({ cid }) {
    state.pending.delete(cid);
    renderPending();
  },

  error({ of, cid, error }) {
    const p = state.pending.get(cid);
    if (p) {
      p.failed = error;
      renderPending();
    } else if (['edit', 'delete', 'react'].includes(of)) alert(error);
  },

  prefs({ prefs }) {
    state.prefs = prefs;
    applyTheme();
    fillSettings();
    updateAttention();
    renderSoundHint();
  },

  user({ user: u }) {
    const old = state.users.get(u.id);
    state.users.set(u.id, u);
    renderNav();
    renderHeader();
    if (!u.online) setTyping(state.conv, u.id, false);
    if (u.id === state.me) fillSettings();
    if (old && (old.name !== u.name || old.avatar !== u.avatar)) {
      renderMessages(true);
      renderTyping();
      renderContext();
    }
  },

  history({ conv, before, messages, more }) {
    const h = state.history.get(conv);
    if (before && h) {
      h.messages.unshift(...messages);
      h.more = more;
      h.loading = false;
    } else state.history.set(conv, { messages, more });
    if (conv !== state.conv) return;
    renderMessages(!!before);
    if (!before) {
      const unread = convInfo(conv).unread;
      if (unread) flash(messages.filter((m) => m.userId !== state.me).slice(-unread).map((m) => m.id));
      markRead();
    }
  },

  message({ message: m }) {
    const info = convInfo(m.conv);
    info.lastId = m.id;
    setTyping(m.conv, m.userId, false);
    const mine = m.userId === state.me;
    const h = state.history.get(m.conv);
    h?.messages.push(m);

    if (m.conv === state.conv && h) {
      const stick = mine || atBottom();
      const i = h.messages.length - 1;
      if (i === 0) $('messages').replaceChildren();
      $('messages').append(...messageNodes(m, h.messages[i - 1]));
      renderSeen();
      if (stick) scrollToEnd();
      else $('jump').hidden = false;
    }
    if (mine) return void renderNav();
    if (m.conv === state.conv && watching()) {
      flash([m.id]);
      markRead();
    } else info.unread++;
    renderNav();
    notify(m);
  },

  update({ message: m }) {
    const h = state.history.get(m.conv);
    const i = h?.messages.findIndex((x) => x.id === m.id) ?? -1;
    if (i < 0) return;
    h.messages[i] = m;
    if (m.conv === state.conv) redrawAt(h, i);
  },

  delete({ conv, id, userId }) {
    const info = convInfo(conv);
    if (userId !== state.me && id > info.readId && info.unread) {
      info.unread--;
      renderNav();
      updateAttention();
    }
    const h = state.history.get(conv);
    const i = h?.messages.findIndex((x) => x.id === id) ?? -1;
    if (i >= 0) {
      h.messages.splice(i, 1);
      for (const m of h.messages) if (m.replyTo?.id === id) m.replyTo = { id, gone: true };
    }
    if (state.editing?.id === id || state.replyTo?.id === id) clearContext();
    if (conv === state.conv) renderMessages(true);
  },

  typing({ conv, userId, on }) { setTyping(conv, userId, on); },

  read({ conv, userId, id, unread }) {
    const info = convInfo(conv);
    if (userId === state.me) {
      if (id < info.readId) return; // this tab has already read further
      info.readId = id;
      info.unread = unread;
      renderNav();
      updateAttention();
    } else {
      info.peerRead = Math.max(info.peerRead, id);
      renderSeen();
    }
  },
};

// ---------- people & conversations ----------

function avatar(u, { dot = false } = {}) {
  const node = el('span', { className: `avatar${dot && u.online ? ' dot' : ''}` });
  node.setAttribute('aria-hidden', 'true');
  const initial = () => {
    node.style.background = `hsl(${(u.id * 137) % 360} 55% 42%)`;
    node.textContent = [...u.name][0].toUpperCase();
  };
  // After a restored backup a picture may no longer exist.
  if (u.avatar) node.append(el('img', { src: u.avatar, alt: '', onerror: initial }));
  else initial();
  return node;
}

function lobbyIcon() {
  return el('img', { src: '/icon.svg', alt: '', width: 34, height: 34 });
}

const dots = () => el('span', { className: 'dots' }, el('i'), el('i'), el('i'));

function navRow(conv, icon, name, offline) {
  const { unread } = convInfo(conv);
  const row = el('button', {
    className: `nav-row${conv === state.conv ? ' current' : ''}${unread ? ' unread' : ''}${offline ? ' offline' : ''}`,
    onclick: () => { openConv(conv); document.body.classList.remove('menu-open'); if (!touch) $('input').focus(); },
  }, icon, el('span', { className: 'name', textContent: name }));
  if (state.typing.get(conv)?.size) row.append(dots());
  if (unread) {
    row.append(el('span', { className: 'badge', textContent: unread > 99 ? '99+' : unread }));
    if (pref('blink')) row.classList.add('blinking');
  }
  return row;
}

let offlineOpen = false;

function renderNav() {
  const nav = $('nav');
  const scroll = nav.scrollTop;
  const others = [...state.users.values()].filter((u) => u.id !== state.me && !u.deleted)
    .sort((a, b) => a.name.localeCompare(b.name));
  const dms = [...state.convs].filter(([c, i]) => c !== 'lobby' && (i.lastId || c === state.conv))
    .sort((a, b) => b[1].lastId - a[1].lastId);
  const personRow = (u) => navRow(dmWith(u.id), avatar(u, { dot: true }), u.name, !u.online);

  const parts = [navRow('lobby', lobbyIcon(), 'Lobby')];
  if (dms.length) parts.push(el('h3', { textContent: 'Direct messages' }), ...dms.map(([c]) => personRow(user(peerOf(c)))));
  const online = others.filter((u) => u.online);
  const offline = others.filter((u) => !u.online);
  parts.push(el('h3', { textContent: online.length ? `Online now (${online.length})` : 'Nobody else is online' }), ...online.map(personRow));
  if (offline.length) {
    const details = el('details', { open: offlineOpen },
      el('summary', { textContent: `Offline (${offline.length})` }), ...offline.map(personRow));
    details.ontoggle = () => { offlineOpen = details.open; };
    parts.push(details);
  }
  nav.replaceChildren(...parts);
  nav.scrollTop = scroll;

  const me = user(state.me);
  $('my-avatar').replaceChildren(avatar(me));
  $('my-name').textContent = me.name;
}

function ago(ts) {
  const min = Math.round((Date.now() - ts) / 60_000);
  if (min < 1) return 'just now';
  const f = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  return min < 60 ? f.format(-min, 'minute') : min < 1440 ? f.format(-Math.round(min / 60), 'hour') : f.format(-Math.round(min / 1440), 'day');
}

function renderHeader() {
  const peer = peerOf(state.conv);
  if (peer) {
    const u = user(peer);
    $('chat-avatar').replaceChildren(avatar(u));
    $('chat-title').textContent = u.name;
    $('chat-sub').textContent = u.deleted ? 'Left KissChat' : u.online ? 'Online' : `Last seen ${ago(u.lastSeen)}`;
    $('input').placeholder = `Message ${u.name}`;
  } else {
    const n = [...state.users.values()].filter((u) => u.online).length;
    $('chat-avatar').replaceChildren(lobbyIcon());
    $('chat-title').textContent = 'Lobby';
    $('chat-sub').textContent = n === 1 ? 'Just you so far' : `${n} people online`;
    $('input').placeholder = 'Message everyone';
  }
}

function openConv(conv) {
  if (conv !== state.conv) {
    stopTyping();
    if (state.editing) clearContext();
    state.drafts.set(state.conv, $('input').value);
    clearContext();
    state.conv = conv;
    setInput(state.drafts.get(conv) ?? '');
    renderFiles();
  }
  const info = convInfo(conv);
  $('jump').hidden = true;
  const h = state.history.get(conv);
  if (h) {
    renderMessages();
    if (info.unread) flash(h.messages.filter((m) => m.userId !== state.me).slice(-info.unread).map((m) => m.id));
    markRead();
  } else {
    $('messages').replaceChildren();
    send({ t: 'history', conv });
  }
  renderHeader();
  renderNav();
  renderTyping();
  renderPending();
}

/** Tell the server (and our other tabs) that the open conversation has been seen. */
function markRead() {
  const info = convInfo(state.conv);
  if (!watching() || !state.history.has(state.conv) || !info.lastId) return;
  const had = info.unread;
  info.unread = 0;
  info.readId = info.lastId;
  send({ t: 'read', conv: state.conv, id: info.lastId });
  if (had) renderNav();
  updateAttention();
}

// ---------- messages ----------

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

function dayLabel(ts) {
  const day = new Date(ts).toDateString();
  if (day === new Date().toDateString()) return 'Today';
  const y = new Date();
  y.setDate(y.getDate() - 1);
  return day === y.toDateString() ? 'Yesterday' : dayFmt.format(ts);
}

function linkify(text) {
  const out = [];
  let last = 0;
  for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"]+/gi)) {
    // Drop punctuation that belongs to the sentence, but keep brackets the link itself opened.
    let url = match[0];
    const count = (c) => url.split(c).length;
    while (/[.,;:!?'"]$/.test(url) || (url.endsWith(')') && count(')') > count('('))
      || (url.endsWith(']') && count(']') > count('['))) url = url.slice(0, -1);
    out.push(text.slice(last, match.index), el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: url }));
    last = match.index + url.length;
  }
  out.push(text.slice(last));
  return out;
}

function fileSize(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

function fileNode(f) {
  const kind = f.inline && f.type.split('/')[0];
  if (kind === 'image') {
    return el('img', { className: 'media', src: f.url, alt: f.name, title: f.name, onclick: (e) => {
      e.stopPropagation();
      $('lightbox').firstElementChild.src = f.url;
      $('lightbox').showModal();
    } });
  }
  if (kind === 'video') return el('video', { className: 'media', src: f.url, controls: true, preload: 'metadata' });
  if (kind === 'audio') return el('audio', { className: 'media', src: f.url, controls: true, preload: 'metadata' });
  return el('a', { className: 'file', href: f.url, download: f.name }, '📄',
    el('span', {}, f.name, el('small', { textContent: fileSize(f.size) })));
}

const isMention = (m) => m.userId !== state.me && m.text.toLowerCase().includes(`@${user(state.me).name.toLowerCase()}`);

/** The DOM for one message, preceded by a date line when the day changes. */
function messageNodes(m, prev) {
  const mine = m.userId === state.me;
  const u = user(m.userId);
  const newDay = !prev || new Date(prev.created).toDateString() !== new Date(m.created).toDateString();
  const first = newDay || prev.userId !== m.userId || m.created - prev.created > 5 * 60_000 || !!m.replyTo;

  const body = el('div', { className: 'body' });
  if (first) {
    body.append(el('div', { className: 'who' }, mine ? '' : u.name, el('time', { textContent: timeFmt.format(m.created) })));
  }
  if (m.replyTo) {
    const r = m.replyTo;
    body.append(el('button', {
      className: 'quote', textContent: r.gone ? 'Original message was deleted' : `${user(r.userId).name}: ${r.text}`,
      onclick: () => {
        const target = $(`m${r.id}`);
        target?.scrollIntoView({ block: 'center' });
        if (target) flash([r.id]);
      },
    }));
  }
  if (m.file) body.append(fileNode(m.file));
  if (m.text) {
    const jumbo = /^(\p{RGI_Emoji}\s*){1,6}$/v.test(m.text);
    body.append(el('div', { className: `bubble${jumbo ? ' jumbo' : ''}` }, ...linkify(m.text),
      m.edited && el('span', { className: 'edited', textContent: '(edited)' })));
  }
  body.append(el('div', { className: 'reactions' }, ...Object.entries(m.reactions).map(([emoji, ids]) => el('button', {
    className: ids.includes(state.me) ? 'on' : '', textContent: `${emoji} ${ids.length}`,
    title: ids.map((id) => user(id).name).join(', '), onclick: () => send({ t: 'react', id: m.id, emoji }),
  }))));

  const tool = (label, title, onclick) => {
    const b = el('button', { textContent: label, title, onclick });
    b.setAttribute('aria-label', title);
    return b;
  };
  const tools = el('div', { className: 'tools' },
    ...QUICK.map((e) => tool(e, `React with ${e}`, () => send({ t: 'react', id: m.id, emoji: e }))),
    tool('＋', 'More reactions', (e) => openPicker(e.currentTarget, (emoji) => send({ t: 'react', id: m.id, emoji }))),
    tool('Reply', 'Reply', () => { clearContext(); state.replyTo = m; renderContext(); $('input').focus(); }),
    mine && tool('Edit', 'Edit message', () => startEdit(m)),
    mine && tool('Delete', 'Delete message', () => { if (confirm('Delete this message for everyone?')) send({ t: 'delete', id: m.id }); }));

  const row = el('div', { id: `m${m.id}`, className: `msg${mine ? ' mine' : ''}${first ? ' first' : ''}${isMention(m) ? ' mention' : ''}` },
    !mine && first && avatar(u), body, tools);
  row.title = new Date(m.created).toLocaleString();
  return newDay ? [el('div', { className: 'day', textContent: dayLabel(m.created) }), row] : [row];
}

/** Reuse players and pictures already on screen, so re-rendering a message doesn't stop playback. */
function keepMedia(rows) {
  for (const row of rows) {
    const fresh = row.querySelector('.media');
    const current = fresh && $(row.id)?.querySelector('.media');
    if (current) fresh.replaceWith(current);
  }
  return rows;
}

function renderMessages(keepScroll = false) {
  const h = state.history.get(state.conv);
  if (!h) return;
  const s = $('scroller');
  const stick = !keepScroll || atBottom();
  const fromEnd = s.scrollHeight - s.scrollTop;
  $('messages').replaceChildren(...(h.messages.length
    ? keepMedia(h.messages.flatMap((m, i) => messageNodes(m, h.messages[i - 1])))
    : [el('p', { className: 'empty', textContent: 'No messages yet. Say something!' })]));
  renderSeen();
  if (stick) scrollToEnd();
  else s.scrollTop = s.scrollHeight - fromEnd;
}

function redrawAt(h, i) {
  const old = $(`m${h.messages[i].id}`);
  if (!old) return;
  const row = messageNodes(h.messages[i], h.messages[i - 1]).at(-1);
  if (old.classList.contains('active')) row.classList.add('active');
  keepMedia([row]);
  old.replaceWith(row);
  renderSeen();
}

function renderSeen() {
  document.querySelector('.seen')?.remove();
  const last = state.history.get(state.conv)?.messages.at(-1);
  if (peerOf(state.conv) && last?.userId === state.me && convInfo(state.conv).peerRead >= last.id) {
    $(`m${last.id}`)?.querySelector('.body').append(el('span', { className: 'seen', textContent: 'Seen' }));
  }
}

/** Messages that are taking a while to send, or that the server refused. Normal sends are too quick to show. */
const SLOW_MS = 700;
let pendingTimer;
function renderPending() {
  clearTimeout(pendingTimer);
  const mine = [...state.pending.values()].filter((p) => p.conv === state.conv);
  const age = (p) => Date.now() - p.since;
  const waiting = mine.filter((p) => !p.failed && age(p) < SLOW_MS);
  if (waiting.length) pendingTimer = setTimeout(renderPending, SLOW_MS - Math.max(...waiting.map(age)) + 10);

  $('pending').replaceChildren(...mine.filter((p) => !waiting.includes(p)).map((p) => {
    const body = el('div', { className: 'body' },
      el('div', { className: 'who' }, el('time', { textContent: p.failed ? 'Not sent' : 'Sending…' })),
      el('div', { className: 'bubble', textContent: p.text || '📎 Attachment' }));
    if (p.failed) {
      body.append(el('p', { className: 'error', textContent: p.failed }), el('div', { className: 'reactions' },
        el('button', { textContent: 'Retry', onclick: () => { p.failed = null; p.since = Date.now(); sendPending(p); renderPending(); } }),
        el('button', { textContent: 'Discard', onclick: () => { state.pending.delete(p.cid); renderPending(); } })));
    }
    return el('div', { className: `msg mine first${p.failed ? ' failed' : ''}` }, body);
  }));
}

function flash(ids) {
  if (!pref('blink')) return;
  for (const id of ids) {
    const node = $(`m${id}`);
    if (!node) continue;
    node.classList.remove('fresh');
    void node.offsetWidth; // restart the animation
    node.classList.add('fresh');
  }
}

let pinned = true, lastTop = 0;
const atBottom = () => pinned;
function scrollToEnd() {
  pinned = true;
  $('scroller').scrollTop = $('scroller').scrollHeight;
  lastTop = $('scroller').scrollTop;
  $('jump').hidden = true;
}
$('scroller').addEventListener('scroll', () => {
  const s = $('scroller');
  // Only scrolling up lets go of the bottom. A picture that finishes loading also
  // leaves a gap below, but that's not the person moving away.
  const end = s.scrollHeight - s.scrollTop - s.clientHeight < 60;
  if (end || s.scrollTop < lastTop) pinned = end;
  lastTop = s.scrollTop;
  if (pinned) $('jump').hidden = true;
  const h = state.history.get(state.conv);
  if (s.scrollTop < 200 && h?.more && !h.loading) h.loading = send({ t: 'history', conv: state.conv, before: h.messages[0].id });
});
// Images loading, or the composer growing, must not push the latest message out of view.
const keepPinned = new ResizeObserver(() => { if (pinned) scrollToEnd(); });
keepPinned.observe($('messages'));
keepPinned.observe($('pending'));
keepPinned.observe($('scroller'));
$('jump').onclick = scrollToEnd;

// Touch screens have no hover: tapping a message shows its tools.
$('messages').addEventListener('click', (e) => {
  if (e.target.closest('a, button, video, audio') || !getSelection().isCollapsed) return;
  const row = e.target.closest('.msg');
  const wasActive = row?.classList.contains('active');
  document.querySelector('.msg.active')?.classList.remove('active');
  if (!wasActive) row?.classList.add('active');
});
$('lightbox').onclick = () => $('lightbox').close();

// ---------- typing ----------

function setTyping(conv, userId, on) {
  if (!state.typing.has(conv)) state.typing.set(conv, new Map());
  const map = state.typing.get(conv);
  if (!on && !map.has(userId)) return;
  clearTimeout(map.get(userId));
  const changed = on !== map.has(userId);
  if (on) map.set(userId, setTimeout(() => setTyping(conv, userId, false), 5000));
  else map.delete(userId);
  if (!changed) return;
  renderNav();
  if (conv === state.conv) renderTyping();
}

function renderTyping() {
  const names = [...(state.typing.get(state.conv)?.keys() ?? [])].map((id) => user(id).name);
  const text = names.length === 1 ? `${names[0]} is typing`
    : names.length === 2 ? `${names[0]} and ${names[1]} are typing`
      : `${names.length} people are typing`;
  $('typing').replaceChildren(...(names.length ? [dots(), text] : []));
}

let typingSent = 0;
function pokeTyping() {
  if (!$('input').value.trim() || state.editing) return stopTyping();
  if (Date.now() - typingSent < 2500) return;
  typingSent = Date.now();
  send({ t: 'typing', conv: state.conv, on: true });
}
function stopTyping() {
  if (!typingSent) return;
  typingSent = 0;
  send({ t: 'typing', conv: state.conv, on: false });
}

// ---------- composer ----------

const input = $('input');

function setInput(text) {
  input.value = text;
  fitInput();
}
function fitInput() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
}

function clearContext() {
  if (state.editing) setInput(state.beforeEdit);
  state.editing = state.replyTo = null;
  renderContext();
}
function renderContext() {
  const { editing, replyTo } = state;
  $('context').hidden = !editing && !replyTo;
  $('context-text').textContent = editing ? 'Editing your message'
    : replyTo ? `Replying to ${user(replyTo.userId).name}: ${replyTo.text || replyTo.file?.name}` : '';
}
function startEdit(m) {
  if (!state.editing) state.beforeEdit = input.value;
  state.replyTo = null;
  state.editing = m;
  setInput(m.text);
  renderContext();
  input.focus();
}
$('context-cancel').onclick = () => { clearContext(); input.focus(); };

input.addEventListener('input', () => { fitInput(); pokeTyping(); });
input.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  // On touch keyboards Enter makes a new line; there's a send button right there.
  if (e.key === 'Enter' && !e.shiftKey && !touch) {
    e.preventDefault();
    submit();
  } else if (e.key === 'Escape') clearContext();
  else if (e.key === 'ArrowUp' && !input.value && !state.editing) {
    const last = state.history.get(state.conv)?.messages.findLast((m) => m.userId === state.me);
    if (last) { e.preventDefault(); startEdit(last); }
  }
});
$('composer').onsubmit = (e) => { e.preventDefault(); submit(); };

function upload(item) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload?name=${encodeURIComponent(item.file.name)}`);
    xhr.setRequestHeader('Content-Type', item.file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => { item.label.textContent = `${Math.round((e.loaded / e.total) * 100)}%`; };
    xhr.onload = () => {
      let res = {};
      try { res = JSON.parse(xhr.responseText); } catch { /* an error page from a reverse proxy */ }
      if (xhr.status === 200 && res.id) resolve(res.id);
      else reject(new Error(res.error || (xhr.status === 413
        ? 'The server in front of KissChat doesn’t accept files this large.' : 'Upload failed.')));
    };
    xhr.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
    xhr.send(item.file);
  });
}

/** Send a message and hold on to it until the server confirms it. */
function post(msg) {
  const p = { ...msg, since: Date.now(), failed: null, cid: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` };
  state.pending.set(p.cid, p);
  sendPending(p);
  renderPending();
}
function sendPending(p) {
  const sock = ws;
  if (!send({ t: 'send', cid: p.cid, conv: p.conv, text: p.text, replyTo: p.replyTo, file: p.file })) return;
  setTimeout(() => {
    if (sock === ws && state.pending.has(p.cid) && !p.failed) connectionLost();
  }, REPLY_MS);
}

async function submit() {
  const text = input.value.trim();
  const { conv, editing, replyTo } = state;
  if (ws?.readyState !== WebSocket.OPEN) return;
  if (editing) {
    if (!text && !editing.file) return;
    send({ t: 'edit', id: editing.id, text });
    return clearContext();
  }
  const files = filesOf(conv);
  if (files.some((f) => f.sending)) return;
  if (files.length) return sendFiles(files, conv, text, replyTo);
  if (!text) return;
  post({ conv, text, replyTo: replyTo?.id });
  typingSent = 0; // the message itself clears "is typing" for everyone
  setInput('');
  clearContext();
}

/** One message per file; the text and reply go with the first. The person may switch conversation meanwhile. */
async function sendFiles(files, conv, text, replyTo) {
  for (const f of files) f.sending = true;
  renderFiles();
  const { me } = state;
  let caption = text, reply = replyTo?.id;
  try {
    for (const item of files) {
      item.id ??= await upload(item);
      if (state.me !== me) return; // profile deleted while uploading
      post({ conv, text: caption, replyTo: reply, file: item.id });
      if (caption) forgetText(conv, text);
      if (state.conv === conv && replyTo && state.replyTo === replyTo) clearContext();
      caption = '';
      reply = undefined;
      removeFile(item);
    }
    if (state.conv === conv) stopTyping();
  } catch (err) {
    alert(err.message);
  } finally {
    for (const f of files) f.sending = false;
    renderFiles();
  }
}

/** Clear sent text from wherever it is now, unless it has been changed since. */
function forgetText(conv, text) {
  if (state.conv !== conv) {
    if (state.drafts.get(conv)?.trim() === text) state.drafts.delete(conv);
  } else if (state.editing) {
    if (state.beforeEdit.trim() === text) state.beforeEdit = '';
  } else if (input.value.trim() === text) setInput('');
}

const filesOf = (conv) => state.files.filter((f) => f.conv === conv);
function addFiles(files) {
  for (const file of files) {
    if (file.size > 100 * 1024 * 1024) { alert(`“${file.name}” is over the 100 MB limit.`); continue; }
    state.files.push({ conv: state.conv, file, preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null });
  }
  renderFiles();
  input.focus();
}
function removeFile(item) {
  state.files = state.files.filter((f) => f !== item);
  if (item.preview) URL.revokeObjectURL(item.preview);
  renderFiles();
}
function renderFiles() {
  const files = filesOf(state.conv);
  $('send').disabled = files.some((f) => f.sending);
  $('attachments').hidden = !files.length;
  $('attachments').replaceChildren(...files.map((item) => {
    item.label = el('span', { textContent: item.file.name });
    const x = el('button', { type: 'button', className: 'icon-btn', textContent: '✕', onclick: () => { if (!item.sending) removeFile(item); } });
    x.setAttribute('aria-label', `Remove ${item.file.name}`);
    return el('div', { className: 'chip' }, item.preview ? el('img', { src: item.preview, alt: '' }) : '📄', item.label, x);
  }));
}
$('attach').onclick = () => $('file-input').click();
$('file-input').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
input.addEventListener('paste', (e) => {
  const { files, types } = e.clipboardData;
  // Spreadsheets put a picture of the cells next to their text; the text is what's wanted.
  if (!files.length || (types.includes('text/plain') && types.includes('text/html'))) return;
  e.preventDefault();
  addFiles(files);
});
let dragDepth = 0;
const dragsFiles = (e) => e.dataTransfer?.types.includes('Files') && !$('app').hidden;
addEventListener('dragenter', (e) => { if (dragsFiles(e)) { dragDepth++; $('drop-hint').hidden = false; } });
addEventListener('dragleave', (e) => { if (dragsFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('drop-hint').hidden = true; } });
addEventListener('dragover', (e) => { if (dragsFiles(e)) e.preventDefault(); });
addEventListener('drop', (e) => {
  if (!dragsFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop-hint').hidden = true;
  addFiles(e.dataTransfer.files);
});

// ---------- emoji picker ----------

let pickerDone = null;
function openPicker(anchor, done) {
  const picker = $('picker');
  if (!picker.childElementCount) {
    picker.append(...EMOJI.map((e) => el('button', { type: 'button', textContent: e, onclick: () => { pickerDone(e); picker.hidden = true; } })));
  }
  pickerDone = done;
  picker.hidden = false;
  const a = anchor.getBoundingClientRect(), p = picker.getBoundingClientRect();
  picker.style.left = `${Math.max(8, Math.min(a.right - p.width, innerWidth - p.width - 8))}px`;
  picker.style.top = `${Math.max(8, a.top - p.height - 8 > 0 ? a.top - p.height - 8 : Math.min(a.bottom + 8, innerHeight - p.height - 8))}px`;
}
$('emoji').onclick = (e) => {
  if (!$('picker').hidden) { $('picker').hidden = true; return; }
  openPicker(e.currentTarget, (emoji) => {
    input.setRangeText(emoji, input.selectionStart, input.selectionEnd, 'end');
    input.focus();
    fitInput();
    pokeTyping();
  });
};
addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#picker, #emoji')) $('picker').hidden = true;
});
addEventListener('keydown', (e) => { if (e.key === 'Escape') $('picker').hidden = true; });

// ---------- attention: blinking, sound, notifications ----------

let blinkTimer, blinkOn = false, blinkText = '';

function totalUnread() {
  let n = 0;
  for (const c of state.convs.values()) n += c.unread;
  return n;
}

/** Keep the tab title, favicon and menu badge in step with the unread count. */
function updateAttention() {
  const n = totalUnread();
  $('menu-badge').hidden = !n;
  $('menu-badge').textContent = n > 99 ? '99+' : n;
  $('menu-badge').classList.toggle('blinking', pref('blink'));

  const paint = () => {
    const alertPhase = n && (blinkOn || !pref('blink'));
    document.title = blinkOn && blinkText ? blinkText : n ? `(${n}) KissChat` : 'KissChat';
    $('favicon').href = alertPhase ? '/favicon-alert.png' : '/favicon.png';
  };
  clearInterval(blinkTimer);
  blinkOn = false;
  if (!n) blinkText = '';
  // Blink only while the person is looking elsewhere; the sidebar row blinks when they're here.
  if (n && pref('blink') && !watching()) {
    blinkOn = true;
    blinkTimer = setInterval(() => { blinkOn = !blinkOn; paint(); }, 1000);
  }
  paint();
}

// Browsers keep a page silent until the person clicks or types in it, and that
// starts over after a reload. Unlock on any interaction, and say so if we need one.
let audio;
function prepareSound() {
  if (!audio) {
    audio = new AudioContext();
    audio.onstatechange = renderSoundHint;
  }
  if (audio.state !== 'running') audio.resume().catch(() => {});
  setTimeout(renderSoundHint, 600);
}
function renderSoundHint() {
  $('sound-hint').hidden = !state.me || !pref('sound') || !audio || audio.state === 'running';
}
for (const type of ['click', 'keydown', 'touchend']) {
  addEventListener(type, () => { if (audio?.state !== 'running') prepareSound(); }, { capture: true });
}

async function chime() {
  if (!audio) return;
  const asked = Date.now();
  if (audio.state !== 'running') await audio.resume();
  if (Date.now() - asked > 1000) return; // unlocked much later; the moment has passed
  [[660, 0], [990, 0.09]].forEach(([freq, delay]) => {
    const t = audio.currentTime + delay;
    const osc = audio.createOscillator(), gain = audio.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.14, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.3);
  });
}

function notify(m) {
  const seen = m.conv === state.conv && watching();
  const from = user(m.userId).name;
  if (!seen) {
    blinkText = `💬 ${from} says…`;
    updateAttention();
    if (pref('sound')) chime();
  }
  if (!watching() && pref('desktop') && window.isSecureContext && window.Notification?.permission === 'granted') {
    try {
      const n = new Notification(m.conv === 'lobby' ? `${from} in Lobby` : from, { body: m.text || m.file?.name, icon: '/icon-192.png', tag: m.conv });
      n.onclick = () => { window.focus(); openConv(m.conv); n.close(); };
    } catch { /* Android Chrome only allows these from a service worker */ }
  }
}

function onReturn() {
  if ($('app').hidden) return;
  if (watching()) {
    checkConnection();
    const { unread } = convInfo(state.conv);
    const msgs = state.history.get(state.conv)?.messages;
    if (unread && msgs) flash(msgs.filter((m) => m.userId !== state.me).slice(-unread).map((m) => m.id));
    markRead();
  }
  updateAttention();
}
addEventListener('focus', onReturn);
addEventListener('blur', onReturn);
document.addEventListener('visibilitychange', onReturn);

// ---------- settings ----------

function applyTheme() {
  document.documentElement.dataset.theme = pref('theme');
  try { localStorage.setItem('theme', pref('theme')); } catch { /* private mode */ }
}

function fillSettings() {
  const me = user(state.me);
  $('settings-avatar').replaceChildren(avatar(me));
  $('remove-avatar').hidden = !me.avatar;
  if (document.activeElement !== $('name-input')) $('name-input').value = me.name;
  for (const r of document.querySelectorAll('[name=theme]')) r.checked = r.value === pref('theme');
  for (const c of document.querySelectorAll('[data-pref]')) c.checked = pref(c.dataset.pref);
  const box = document.querySelector('[data-pref=desktop]');
  const why = !window.isSecureContext || !window.Notification ? 'Browsers only allow this over HTTPS.'
    : Notification.permission === 'denied' ? 'Blocked in this browser’s site settings.' : '';
  box.disabled = !!why;
  if (why) box.checked = false;
  $('desktop-note').textContent = why;
  $('desktop-note').hidden = !why;
}

function savePref(key, value) {
  state.prefs[key] = value;
  applyTheme();
  renderNav();
  updateAttention();
  renderSoundHint();
  api('PATCH', '/api/me', { prefs: { [key]: value } }).catch((err) => alert(err.message));
}

$('open-settings').onclick = async () => {
  document.body.classList.remove('menu-open');
  fillSettings();
  $('name-input').value = user(state.me).name;
  $('name-status').textContent = $('avatar-error').textContent = '';
  $('settings').showModal();
  $('link-field').value = await api('GET', '/api/link').then((r) => location.origin + r.path, () => '');
};
$('close-settings').onclick = () => $('settings').close();
// Clicking outside closes it, but not clicking its own padding or finishing a text selection outside.
const onBackdrop = (e) => {
  const r = $('settings').getBoundingClientRect();
  return e.target === $('settings') && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
};
let pressedBackdrop = false;
$('settings').addEventListener('pointerdown', (e) => { pressedBackdrop = onBackdrop(e); });
$('settings').addEventListener('click', (e) => { if (pressedBackdrop && onBackdrop(e)) $('settings').close(); });

$('name-form').onsubmit = async (e) => {
  e.preventDefault();
  const status = $('name-status');
  try {
    const me = await api('PATCH', '/api/me', { name: $('name-input').value });
    $('name-input').value = me.name;
    status.className = '';
    status.textContent = 'Saved.';
  } catch (err) {
    status.className = 'error';
    status.textContent = err.message;
  }
};

for (const r of document.querySelectorAll('[name=theme]')) r.onchange = () => savePref('theme', r.value);
for (const c of document.querySelectorAll('[data-pref]')) {
  c.onchange = async () => {
    if (c.dataset.pref === 'desktop' && c.checked && await Notification.requestPermission() !== 'granted') {
      return fillSettings();
    }
    savePref(c.dataset.pref, c.checked);
    if (c.dataset.pref === 'sound' && c.checked) chime();
  };
}

/** Centre-crop and shrink to 256px so any photo works and stays small. */
async function shrinkAvatar(file) {
  const img = new Image();
  img.src = URL.createObjectURL(file);
  try {
    await img.decode();
  } catch {
    throw new Error('That file isn’t an image this browser can open.');
  } finally {
    URL.revokeObjectURL(img.src);
  }
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  const canvas = el('canvas', { width: 256, height: 256 });
  canvas.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 256, 256);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9));
}
$('pick-avatar').onclick = $('pick-avatar-2').onclick = () => $('avatar-input').click();
$('avatar-input').onchange = async (e) => {
  const [file] = e.target.files;
  e.target.value = '';
  if (!file) return;
  $('avatar-error').textContent = '';
  try {
    await api('PUT', '/api/avatar', await shrinkAvatar(file));
  } catch (err) {
    $('avatar-error').textContent = err.message;
  }
};
$('remove-avatar').onclick = () => api('DELETE', '/api/avatar').catch((err) => { $('avatar-error').textContent = err.message; });

$('copy-link').onclick = () => {
  // navigator.clipboard doesn't exist on plain-http pages, so use the old way.
  $('link-field').select();
  $('copy-link').textContent = document.execCommand('copy') ? 'Copied' : 'Press Ctrl+C';
  setTimeout(() => { $('copy-link').textContent = 'Copy'; }, 2000);
};
$('delete-profile').onclick = async () => {
  if (!confirm(`Delete your profile and give up the name “${user(state.me).name}”?`)) return;
  try {
    await api('DELETE', '/api/me');
    showWelcome();
  } catch (err) {
    alert(err.message);
  }
};

// ---------- start ----------

$('open-menu').onclick = () => document.body.classList.add('menu-open');
$('scrim').onclick = () => document.body.classList.remove('menu-open');

function showWelcome() {
  clearTimeout(retryTimer);
  detach();
  state.me = null;
  state.pending.clear();
  state.files.forEach(removeFile);
  state.beforeEdit = '';
  clearContext();
  setInput('');
  $('join-error').textContent = '';
  renderSoundHint();
  state.convs.clear();
  state.history.clear();
  state.drafts.clear();
  state.conv = 'lobby';
  updateAttention();
  if ($('settings').open) $('settings').close();
  $('app').hidden = true;
  $('welcome').hidden = false;
  $('join-name').focus();
}

$('join-form').onsubmit = async (e) => {
  e.preventDefault();
  $('join-error').textContent = '';
  try {
    await api('POST', '/api/join', { name: $('join-name').value });
    connect();
  } catch (err) {
    $('join-error').textContent = err.message;
  }
};

(async function boot() {
  try {
    await api('GET', '/api/me');
    connect();
  } catch (err) {
    if (err.status === 401) showWelcome();
    else setTimeout(boot, 2000);
  }
})();
