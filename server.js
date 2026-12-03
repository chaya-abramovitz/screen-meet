'use strict';
/*
 * ScreenMeet server: static files + small JSON API + WebSocket signaling.
 * Video/audio never pass through here (browser-to-browser WebRTC); this only relays
 * connection setup and enforces who may do what. All state is in memory.
 *
 * Roles
 *   admin     created the room (proved by a secret admin token kept in their browser)
 *   presenter up to 2 people the admin allows to share a screen / use the mic
 *   viewer    everyone else (can watch, can ask to share)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// ---------------------------------------------------------------- config
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

function parseIce(s) {
  const fallback = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (!s) return fallback;
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) && v.length ? v : fallback;
  } catch { console.warn('ICE_SERVERS is not valid JSON; using default STUN'); return fallback; }
}
function parsePublicUrl(s) {
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
    return u.origin;
  } catch { console.warn('PUBLIC_URL is not a valid http(s) URL; ignoring'); return ''; }
}
// TRUST_PROXY: '' (default) = use the socket address. 'cloudflare' = trust only CF-Connecting-IP.
// 'xff' (or '1') = trust the last X-Forwarded-For entry. Only set this when the server can be reached
// ONLY through that proxy; otherwise anyone can fake their address and dodge every per-address limit.
function parseTrust(v) {
  const s = String(v || '').toLowerCase();
  if (!s || s === '0' || s === 'false') return '';
  if (s === 'cloudflare') return 'cloudflare';
  if (s === '1' || s === 'true' || s === 'xff') return 'xff';
  console.warn('TRUST_PROXY must be "cloudflare" or "xff"; ignoring'); return '';
}

const CONFIG = {
  port: num(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  trustProxy: parseTrust(process.env.TRUST_PROXY),
  publicUrl: parsePublicUrl(process.env.PUBLIC_URL),      // used for invite links
  maxParticipants: num(process.env.MAX_PARTICIPANTS, 12),
  maxWaiting: 20,
  maxPerIpPerRoom: 6,                                      // people from one address in one room
  maxWaitingPerIp: 3,
  maxRooms: num(process.env.MAX_ROOMS, 200),
  maxRoomsPerIp: 5,
  maxConnections: num(process.env.MAX_CONNECTIONS, 500),
  roomIdleMs: num(process.env.ROOM_IDLE_HOURS, 6) * 3600e3,
  neverJoinedMs: 15 * 60e3,                                // a room nobody ever opened is dropped after this
  maxPresenters: 2,
  presenterGraceMs: 60e3,                                  // place kept this long after a disconnect (page refresh)
  ticketTtlMs: 30 * 60e3,
  minPassword: 6,
  iceServers: parseIce(process.env.ICE_SERVERS),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
};
if (CONFIG.trustProxy && CONFIG.host !== '127.0.0.1' && CONFIG.host !== '::1' && CONFIG.host !== 'localhost') {
  console.warn('WARNING: TRUST_PROXY is on and the server listens on ' + CONFIG.host +
    '. This is only safe if it can be reached ONLY through your proxy.');
}

const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SID_RE = /^[A-Za-z0-9_-]{6,32}$/;

// ---------------------------------------------------------------- small helpers
const buckets = new Map();
function rateAdd(key, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.reset) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.n++;
  return b.n;
}
function rateRefund(key) { const b = buckets.get(key); if (b && b.n > 0) b.n--; }
function ratePeek(key) { const b = buckets.get(key); return b && Date.now() <= b.reset ? b.n : 0; }
function rateHit(key, limit, windowMs) { return rateAdd(key, windowMs) <= limit; }
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 60e3).unref();

// IPv4 as is; IPv6 reduced to its /64 so one network cannot rotate through billions of addresses.
function normIp(raw) {
  const ip = String(raw || 'unknown').trim().toLowerCase();
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip.slice(0, 64);
  const [a, b] = ip.split('::');
  const head = a ? a.split(':') : [];
  const tail = b ? b.split(':') : [];
  const groups = b === undefined ? head : [...head, ...Array(Math.max(8 - head.length - tail.length, 0)).fill('0'), ...tail];
  return groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':') + '::/64';
}
function clientIp(req) {
  if (CONFIG.trustProxy === 'cloudflare') {
    const cf = req.headers['cf-connecting-ip'];
    if (cf) return normIp(String(cf).slice(0, 64));
  } else if (CONFIG.trustProxy === 'xff') {
    const xf = req.headers['x-forwarded-for'];
    if (xf) { const parts = String(xf).split(',').map((s) => s.trim()).filter(Boolean); if (parts.length) return normIp(parts[parts.length - 1]); }
  }
  return normIp(req.socket.remoteAddress);
}

const b64url = (n) => crypto.randomBytes(n).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

// scrypt is deliberately slow, so only a couple run at once and the queue is short (no CPU-exhaustion).
let scryptActive = 0; const scryptQueue = [];
function scryptAsync(pw, salt) {
  return new Promise((resolve, reject) => {
    const run = () => {
      scryptActive++;
      crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => {
        scryptActive--;
        const next = scryptQueue.shift(); if (next) next();
        if (e) reject(e); else resolve(k);
      });
    };
    if (scryptActive < 2) run();
    else if (scryptQueue.length < 40) scryptQueue.push(run);
    else reject(new Error('busy'));
  });
}
async function hashPassword(pw) { const salt = crypto.randomBytes(16); return { salt, hash: await scryptAsync(pw.normalize('NFKC'), salt) }; }
async function verifyPassword(rec, pw) { return safeEqual(await scryptAsync(pw.normalize('NFKC'), rec.salt), rec.hash); }

// Remove control, invisible and bidi characters and angle brackets; cut by whole characters (no split emoji).
function cleanText(s, max, fallback) {
  const t = String(s == null ? '' : s).normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}⠀<>]/gu, '')
    .replace(/\s+/g, ' ').trim();
  return Array.from(t).slice(0, max).join('') || fallback;
}
const nameKey = (n) => n.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const validPassword = (p) => typeof p === 'string' && p.length >= CONFIG.minPassword && p.length <= 128;

// ---------------------------------------------------------------- rooms
const rooms = new Map();

function createRoom({ title, pw, requireApproval, creatorIp }) {
  const adminToken = b64url(32);
  const room = {
    id: b64url(16),
    title,
    adminHash: sha256(adminToken),
    adminClientId: null,
    pw,                         // {salt, hash} | null
    requireApproval,
    locked: false,
    members: new Map(),         // id -> member (admitted)
    waiting: new Map(),         // id -> member (not yet admitted)
    requestClients: new Set(),  // clientIds that asked to share
    presenters: new Set(),      // clientIds allowed to present (max CONFIG.maxPresenters)
    noAuto: new Set(),          // clientIds whose place was taken away: no automatic place again
    graceTimers: new Map(),     // clientId -> timer (place freed if they do not come back)
    blockedClients: new Set(),
    blockedIps: new Set(),
    tickets: new Map(),         // sha256(ticket) hex -> {clientId, exp}
    settingsQ: Promise.resolve(),
    creatorIp,
    everJoined: false,
    createdAt: Date.now(),
    lastActive: Date.now(),
  };
  rooms.set(room.id, room);
  return { room, adminToken };
}

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const empty = room.members.size === 0 && room.waiting.size === 0;
    if (empty && (now - room.lastActive > CONFIG.roomIdleMs || (!room.everJoined && now - room.createdAt > CONFIG.neverJoinedMs))) destroyRoom(room);
  }
}, 60e3).unref();

function destroyRoom(room) {
  for (const t of room.graceTimers.values()) clearTimeout(t);
  rooms.delete(room.id);
}

const verifyAdmin = (room, token) => safeEqual(sha256(token), room.adminHash);

function revokeTickets(room, clientId) {
  for (const [k, v] of room.tickets) if (v.clientId === clientId) room.tickets.delete(k);
}
function issueTicket(room, clientId) {
  const now = Date.now();
  for (const [k, v] of room.tickets) if (v.exp < now) room.tickets.delete(k);
  revokeTickets(room, clientId);   // one live ticket per browser
  if (room.tickets.size > 500) return null;
  const t = b64url(24);
  room.tickets.set(sha256(t).toString('hex'), { clientId, exp: now + CONFIG.ticketTtlMs });
  return t;
}
function verifyTicket(room, ticket, clientId) {
  const v = room.tickets.get(sha256(ticket).toString('hex'));
  return !!v && v.exp > Date.now() && v.clientId === clientId;
}

const isPresenter = (room, m) => room.presenters.has(m.clientId);
function tx(ws, obj) {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > 1 << 20) { ws.terminate(); return; } // a client that stopped reading
  ws.send(JSON.stringify(obj));
}

function uniqueName(room, name) {
  const taken = new Set([...room.members.values(), ...room.waiting.values()].map((m) => nameKey(m.name)));
  let n = name, i = 2;
  while (taken.has(nameKey(n))) n = `${Array.from(name).slice(0, 26).join('')} (${i++})`;
  return n;
}

function requestsOf(room) {
  return [...room.members.values()].filter((m) => room.requestClients.has(m.clientId)).map((m) => ({ id: m.id, name: m.name }));
}

function broadcastState(room) {
  const participants = [...room.members.values()].map((m) => ({
    id: m.id, name: m.name, isAdmin: m.isAdmin, presenter: isPresenter(room, m), sharing: m.sharing, mic: m.mic,
  }));
  const base = {
    type: 'state',
    participants,
    room: {
      title: room.title, locked: room.locked, requireApproval: room.requireApproval, passwordSet: !!room.pw,
      slotsUsed: room.presenters.size, slotsMax: CONFIG.maxPresenters,
    },
    adminOnline: participants.some((p) => p.isAdmin),
  };
  const adminExtra = {
    waiting: [...room.waiting.values()].map((m) => ({ id: m.id, name: m.name })),
    requests: requestsOf(room),
  };
  for (const m of room.members.values()) tx(m.ws, m.isAdmin ? { ...base, ...adminExtra } : base);
  for (const m of room.waiting.values()) tx(m.ws, { type: 'waiting', adminOnline: base.adminOnline });
}

function clearGrace(room, clientId) {
  const g = room.graceTimers.get(clientId);
  if (g) { clearTimeout(g); room.graceTimers.delete(clientId); }
}
// Places held by people who disconnected a moment ago are invisible to the host; free them when needed.
function freeGhostPlaces(room) {
  let freed = false;
  for (const cid of [...room.graceTimers.keys()]) { clearGrace(room, cid); room.presenters.delete(cid); freed = true; }
  return freed;
}

function admit(room, m) {
  room.waiting.delete(m.id);
  room.members.set(m.id, m);
  m.admitted = true;
  room.everJoined = true;
  clearGrace(room, m.clientId);

  const hasRoom = () => room.presenters.size < CONFIG.maxPresenters;
  if (m.isAdmin) {
    // the host's place follows the host to a new device
    const old = room.adminClientId;
    if (old && old !== m.clientId && room.presenters.has(old)) { clearGrace(room, old); room.presenters.delete(old); room.presenters.add(m.clientId); }
    room.adminClientId = m.clientId;
    if (!room.presenters.has(m.clientId) && hasRoom() && !room.noAuto.has(m.clientId)) room.presenters.add(m.clientId);
  } else if ((room.requireApproval || room.pw) && !room.presenters.has(m.clientId) && hasRoom()
    && room.requestClients.size === 0 && !room.noAuto.has(m.clientId)) {
    room.presenters.add(m.clientId); // someone the host or the password vouched for gets a free place
  }
  room.lastActive = Date.now();
  tx(m.ws, { type: 'welcome', you: { id: m.id, name: m.name, isAdmin: m.isAdmin }, ticket: issueTicket(room, m.clientId), roomId: room.id });
  broadcastState(room);
}

// kind: 'left' (chose to leave), 'dropped' (connection lost), 'kicked', 'denied', 'replaced'
function removeMember(room, m, kind) {
  if (m.dead) return;
  m.dead = true;
  room.members.delete(m.id);
  room.waiting.delete(m.id);
  room.lastActive = Date.now();
  if (kind !== 'dropped' && kind !== 'replaced') room.requestClients.delete(m.clientId);
  if (room.presenters.has(m.clientId)) {
    if (kind === 'dropped' || kind === 'replaced') {
      clearGrace(room, m.clientId);
      const t = setTimeout(() => {
        room.graceTimers.delete(m.clientId);
        if (![...room.members.values()].some((x) => x.clientId === m.clientId)) {
          room.presenters.delete(m.clientId);
          if (rooms.get(room.id) === room) broadcastState(room);
        }
      }, CONFIG.presenterGraceMs);
      t.unref();
      room.graceTimers.set(m.clientId, t);
    } else {
      room.presenters.delete(m.clientId);
    }
  }
  if (kind === 'kicked' || kind === 'denied') revokeTickets(room, m.clientId);
  if (rooms.get(room.id) === room) broadcastState(room);
}

// ---------------------------------------------------------------- HTTP
// The web page files are read from ./public, or from inside the single-file ScreenMeet.exe (Node "SEA" build).
let sea = null;
try { const s = require('node:sea'); if (s.isSea()) sea = s; } catch { /* not a single-file build */ }
const readPublic = (file) => (sea ? Buffer.from(sea.getAsset('public/' + file)) : fs.readFileSync(path.join(__dirname, 'public', file)));
const ASSET_FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] };
const ASSETS = {};
for (const [url, [file, type]] of Object.entries(ASSET_FILES)) ASSETS[url] = { type, body: readPublic(file) };

function secHeaders(req, res) {
  const host = req.headers.host;
  const h = /^[a-z0-9.\-:[\]]{1,260}$/i.test(host || '') ? host : 'localhost';
  res.setHeader('Content-Security-Policy',
    `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; ` +
    `connect-src 'self' ws://${h} wss://${h}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'display-capture=(self), microphone=(self), camera=(), geolocation=(), payment=()');
  if (req.socket.encrypted || (CONFIG.trustProxy && req.headers['x-forwarded-proto'] === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
}

function sendJson(res, status, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...extra });
  res.end(body);
}
function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function readJson(req, limit = 2048) {
  return new Promise((resolve, reject) => {
    let size = 0, tooBig = false; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return reject(Object.assign(new Error('too-large'), { status: 413 }));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('bad-json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser client; browsers always send Origin on WebSocket and cross-site POST
  let o;
  try { o = new URL(origin); } catch { return false; }
  if (o.host === req.headers.host) return true;
  if (CONFIG.trustProxy && o.host === req.headers['x-forwarded-host']) return true;
  if (CONFIG.publicUrl && o.origin === CONFIG.publicUrl) return true;
  return CONFIG.allowedOrigins.includes(o.origin);
}

async function handleApi(req, res, p) {
  const ip = clientIp(req);
  if (p === '/api/config' && req.method === 'GET') {
    return sendJson(res, 200, { iceServers: CONFIG.iceServers, maxPresenters: CONFIG.maxPresenters, publicUrl: CONFIG.publicUrl, minPassword: CONFIG.minPassword });
  }
  const m = p.match(/^\/api\/rooms\/([A-Za-z0-9_-]{16,64})$/);
  if (m && req.method === 'GET') {
    if (!rateHit('lookup:' + ip, 120, 60e3)) return sendJson(res, 429, { error: 'rate-limited' });
    const room = rooms.get(m[1]);
    if (!room) return sendJson(res, 404, { error: 'not-found' });
    return sendJson(res, 200, { passwordRequired: !!room.pw, title: room.title, locked: room.locked });
  }
  if (p === '/api/rooms' && req.method === 'POST') {
    if (!originOk(req)) return sendJson(res, 403, { error: 'bad-origin' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { error: 'json-required' });
    if (!rateHit('create:' + ip, 10, 3600e3)) return sendJson(res, 429, { error: 'rate-limited' });
    if (rooms.size >= CONFIG.maxRooms) return sendJson(res, 503, { error: 'server-busy' });
    if ([...rooms.values()].filter((r) => r.creatorIp === ip).length >= CONFIG.maxRoomsPerIp) return sendJson(res, 429, { error: 'too-many-rooms' });
    const body = await readJson(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'bad-request' });
    const password = body.password;
    if (password != null && password !== '' && !validPassword(password)) {
      return sendJson(res, 400, { error: 'bad-password', message: `Password must be ${CONFIG.minPassword} to 128 characters.` });
    }
    let pw = null;
    if (password) { try { pw = await hashPassword(password); } catch { return sendJson(res, 503, { error: 'server-busy' }); } }
    const { room, adminToken } = createRoom({
      title: cleanText(body.title, 60, 'Meeting'),
      pw,
      requireApproval: body.requireApproval !== false,
      creatorIp: ip,
    });
    return sendJson(res, 201, { roomId: room.id, adminToken });
  }
  return sendJson(res, 404, { error: 'not-found' });
}

const server = http.createServer(async (req, res) => {
  try {
    secHeaders(req, res);
    let p;
    try { p = new URL(req.url, 'http://x').pathname; } catch { return sendText(res, 400, 'Bad request'); }
    if (p === '/healthz') return sendText(res, 200, 'ok');
    if (p.startsWith('/api/')) return await handleApi(req, res, p);
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
    // any /r/... path gets the app; the page itself explains an incomplete link
    const asset = ASSETS[p] || (/^\/r\/[\w.~%-]{0,100}\/?$/.test(p) ? ASSETS['/'] : null);
    if (!asset) return sendText(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : asset.body);
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.status ? e.message : 'server-error' }, e.status === 413 ? { Connection: 'close' } : undefined);
    else res.end();
    if (!e.status) console.error('request error:', e.message);
  }
});
server.requestTimeout = 15e3;
server.headersTimeout = 10e3;

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
const connsPerIp = new Map();

server.on('upgrade', (req, socket, head) => {
  const deny = () => { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); };
  try {
    const ip = clientIp(req);
    if (new URL(req.url, 'http://x').pathname !== '/ws') return deny();
    if (!originOk(req)) return deny();
    if (wss.clients.size >= CONFIG.maxConnections) return deny();
    if (!rateHit('ws:' + ip, 60, 60e3) || (connsPerIp.get(ip) || 0) >= 30) return deny();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, ip));
  } catch { deny(); }
});

wss.on('connection', (ws, req, ip) => {
  ws.ip = ip; ws.isAlive = true; ws.member = null; ws.joining = false; ws.tokens = 500; ws.last = Date.now();
  connsPerIp.set(ip, (connsPerIp.get(ip) || 0) + 1);
  ws.on('pong', () => { ws.isAlive = true; });
  const helloTimer = setTimeout(() => { if (!ws.member && !ws.joining) ws.close(4000, 'hello-timeout'); }, 10e3);
  ws.on('message', (data, isBinary) => {
    if (isBinary) return ws.close(1003, 'text-only');
    const now = Date.now();
    // burst of 500 (starting a share sends many connection candidates), refilling at 100 per second
    ws.tokens = Math.min(500, ws.tokens + ((now - ws.last) / 1000) * 100); ws.last = now;
    if (ws.tokens < 1) return ws.close(4008, 'rate-limited');
    ws.tokens--;
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return;
    handleMessage(ws, msg).catch((e) => console.error('ws handler error:', e.message));
  });
  ws.on('close', () => {
    clearTimeout(helloTimer);
    const n = (connsPerIp.get(ip) || 1) - 1;
    if (n <= 0) connsPerIp.delete(ip); else connsPerIp.set(ip, n);
    const m = ws.member;
    if (m && !m.dead) removeMember(m.room, m, 'dropped');
  });
  ws.on('error', () => {});
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* closed */ }
  }
}, 25e3).unref();

function fail(ws, code) { tx(ws, { type: 'error', code }); ws.close(4003, code); }
function warn(ws, code, extra) { tx(ws, { type: 'error', code, soft: true, ...extra }); }
const str = (v) => (typeof v === 'string' ? v : '');

async function handleMessage(ws, msg) {
  if (msg.type === 'hello') return handleHello(ws, msg);
  const m = ws.member;
  if (!m || m.dead) return;
  const room = m.room;
  if (!m.admitted) { if (msg.type === 'leave') { removeMember(room, m, 'left'); ws.close(1000, 'left'); } return; }

  switch (msg.type) {
    case 'leave': removeMember(room, m, 'left'); ws.close(1000, 'left'); return;

    case 'status': {
      if (!isPresenter(room, m)) return; // quietly ignore: a place may have just been taken away
      m.sharing = msg.sharing === true; m.mic = msg.mic === true;
      return broadcastState(room);
    }

    case 'signal': return relaySignal(room, m, msg);

    case 'request-share': {
      if (isPresenter(room, m) || m.isAdmin) return;
      if (!rateHit('req:' + m.id, 1, 10e3)) return;
      room.requestClients.add(m.clientId);
      return broadcastState(room);
    }

    case 'rename': {
      if (!rateHit('ren:' + m.id, 5, 60e3)) return;
      m.name = '';
      m.name = uniqueName(room, cleanText(msg.name, 30, 'Guest'));
      return broadcastState(room);
    }
  }

  if (!['admit', 'deny', 'kick', 'set-presenter', 'dismiss-request', 'settings', 'end'].includes(msg.type)) return;
  if (!m.isAdmin) return warn(ws, 'forbidden');
  return adminAction(room, m, msg);
}

async function handleHello(ws, msg) {
  if (ws.member || ws.joining) return;
  ws.joining = true;
  try {
    if (typeof msg.room !== 'string' || typeof msg.clientId !== 'string' || !ID_RE.test(msg.room) || !ID_RE.test(msg.clientId)) return fail(ws, 'bad-request');
    const room = rooms.get(msg.room);
    if (!room) return fail(ws, 'no-room');
    const clientId = msg.clientId;
    const isAdmin = typeof msg.adminToken === 'string' && msg.adminToken.length <= 128 && verifyAdmin(room, msg.adminToken);
    const sameBrowser = !isAdmin && [...room.members.values()].some((o) => o.clientId === clientId); // already admitted from this browser
    const ticketOk = !isAdmin && typeof msg.ticket === 'string' && msg.ticket.length <= 128 && verifyTicket(room, msg.ticket, clientId);
    const trusted = isAdmin || ticketOk || sameBrowser;
    const blocked = () => room.blockedClients.has(clientId) || room.blockedIps.has(ws.ip);

    if (!isAdmin) {
      if (blocked()) return fail(ws, 'blocked');
      if (!trusted) {
        if (room.locked) return fail(ws, 'locked');
        if (room.pw) {
          const key = 'pwfail:' + ws.ip + ':' + room.id;
          if (ratePeek(key) >= 5 || !rateHit('pwverify:' + ws.ip, 20, 60e3) || !rateHit('pwroom:' + room.id, 60, 600e3)) return fail(ws, 'too-many-attempts');
          if (rateAdd(key, 600e3) > 5) return fail(ws, 'too-many-attempts'); // count the attempt BEFORE the slow check
          let ok = false;
          try { ok = typeof msg.password === 'string' && msg.password.length <= 128 && await verifyPassword(room.pw, msg.password); }
          catch { return fail(ws, 'too-many-attempts'); }
          if (!ok) return fail(ws, 'bad-password');
          rateRefund(key);
        }
      }
    }
    if (ws.readyState !== 1) return;
    if (rooms.get(room.id) !== room) return fail(ws, 'no-room');
    if (!isAdmin) { // the situation may have changed while the password was being checked
      if (blocked()) return fail(ws, 'blocked');
      if (!trusted && room.locked) return fail(ws, 'locked');
      const sameIp = [...room.members.values(), ...room.waiting.values()].filter((o) => o.ip === ws.ip && o.clientId !== clientId);
      if (sameIp.length >= CONFIG.maxPerIpPerRoom || sameIp.filter((o) => !o.admitted).length >= CONFIG.maxWaitingPerIp) return fail(ws, 'full');
    }

    // A second connection from the same browser replaces the first (second tab, refresh).
    for (const o of [...room.members.values(), ...room.waiting.values()]) {
      if (o.clientId === clientId) { tx(o.ws, { type: 'replaced' }); removeMember(room, o, 'replaced'); o.ws.close(4002, 'replaced'); }
    }
    if (isAdmin) {
      for (const o of [...room.members.values()]) if (o.isAdmin) { tx(o.ws, { type: 'replaced' }); removeMember(room, o, 'replaced'); o.ws.close(4002, 'replaced'); }
    }
    if (!isAdmin && room.members.size >= CONFIG.maxParticipants) return fail(ws, 'full');

    const member = {
      id: 'm' + b64url(6), clientId, ws, ip: ws.ip, room, isAdmin,
      name: uniqueName(room, cleanText(msg.name, 30, 'Guest')),
      sharing: false, mic: false, admitted: false, dead: false, joinedAt: Date.now(),
    };
    ws.member = member;
    if (trusted || !room.requireApproval) return admit(room, member);
    if (room.waiting.size >= CONFIG.maxWaiting) { ws.member = null; return fail(ws, 'full'); }
    room.waiting.set(member.id, member);
    broadcastState(room);
  } finally { ws.joining = false; }
}

function relaySignal(room, m, msg) {
  const to = room.members.get(str(msg.to));
  if (!to || to === m || to.dead) return;
  if (msg.dir !== 'send' && msg.dir !== 'recv') return;
  if (msg.kind !== 'offer' && msg.kind !== 'answer' && msg.kind !== 'ice') return;
  if (typeof msg.sid !== 'string' || !SID_RE.test(msg.sid)) return;
  // 'send' = the presenter's outgoing connection; 'recv' = the viewer's end of it.
  if (msg.dir === 'send') {
    // a presenter may only open connections while actually sharing or using the mic
    if (!isPresenter(room, m) || msg.kind === 'answer' || !(m.sharing || m.mic)) return;
  } else if (!isPresenter(room, to) || msg.kind === 'offer') return;
  if (!rateHit('sig:' + m.id + ':' + to.id, 300, 10e3)) return;

  let data;
  const d = msg.data;
  if (msg.kind === 'ice') {
    if (d === null) data = null;
    else if (d && typeof d === 'object' && typeof d.candidate === 'string' && d.candidate.length <= 1000) {
      data = {
        candidate: d.candidate,
        sdpMid: typeof d.sdpMid === 'string' ? d.sdpMid.slice(0, 32) : null,
        sdpMLineIndex: Number.isInteger(d.sdpMLineIndex) ? d.sdpMLineIndex : null,
        usernameFragment: typeof d.usernameFragment === 'string' ? d.usernameFragment.slice(0, 64) : null,
      };
    } else return;
  } else {
    if (!d || typeof d !== 'object' || d.type !== msg.kind || typeof d.sdp !== 'string' || d.sdp.length > 24000) return;
    data = { type: d.type, sdp: d.sdp };
  }
  tx(to.ws, { type: 'signal', from: m.id, dir: msg.dir, kind: msg.kind, sid: msg.sid, data });
}

function admitAllWaiting(room) {
  for (const w of [...room.waiting.values()]) {
    if (room.members.size >= CONFIG.maxParticipants) break;
    admit(room, w);
  }
}

function reissueTickets(room) {
  room.tickets.clear();
  for (const m of room.members.values()) tx(m.ws, { type: 'ticket', ticket: issueTicket(room, m.clientId) });
}

async function applySettings(room, admin, msg) {
  if (rooms.get(room.id) !== room) return;
  const ws = admin.ws;
  let pwChange = false, newPw = null;
  if (msg.password === null || msg.password === '') { pwChange = true; }
  else if (msg.password !== undefined) {
    if (!validPassword(msg.password)) return warn(ws, 'bad-password', { min: CONFIG.minPassword });
    if (!rateHit('pwset:' + room.id, 3, 60e3)) return warn(ws, 'rate-limited');
    try { newPw = await hashPassword(msg.password); } catch { return warn(ws, 'rate-limited'); }
    pwChange = true;
    if (rooms.get(room.id) !== room) return;
  }
  const wasApproval = room.requireApproval;
  if (typeof msg.locked === 'boolean') room.locked = msg.locked;
  if (typeof msg.requireApproval === 'boolean') room.requireApproval = msg.requireApproval;
  if (typeof msg.title === 'string') room.title = cleanText(msg.title, 60, 'Meeting');
  if (pwChange) { room.pw = newPw; reissueTickets(room); } // old tickets die with the old password
  if (wasApproval && !room.requireApproval) admitAllWaiting(room); // do not strand people who are waiting
  broadcastState(room);
}

async function adminAction(room, admin, msg) {
  const ws = admin.ws;
  const target = () => room.members.get(str(msg.id)) || room.waiting.get(str(msg.id));

  switch (msg.type) {
    case 'admit': {
      const t = room.waiting.get(str(msg.id));
      if (!t) return;
      if (room.members.size >= CONFIG.maxParticipants) return warn(ws, 'full');
      return admit(room, t);
    }
    case 'deny': {
      const t = room.waiting.get(str(msg.id));
      if (!t) return;
      tx(t.ws, { type: 'denied' }); removeMember(room, t, 'denied'); t.ws.close(4004, 'denied');
      return;
    }
    case 'kick': {
      const t = target();
      if (!t || t === admin) return;
      if (msg.block === true) { room.blockedClients.add(t.clientId); room.blockedIps.add(t.ip); }
      tx(t.ws, { type: 'kicked', blocked: msg.block === true });
      removeMember(room, t, 'kicked'); t.ws.close(4004, 'kicked');
      return;
    }
    case 'set-presenter': {
      const t = room.members.get(str(msg.id));
      if (!t || typeof msg.value !== 'boolean') return;
      if (msg.value) {
        if (!room.presenters.has(t.clientId)) {
          if (room.presenters.size >= CONFIG.maxPresenters) freeGhostPlaces(room);
          if (room.presenters.size >= CONFIG.maxPresenters) {
            const holders = [...room.members.values()].filter((x) => isPresenter(room, x)).map((x) => x.name);
            return warn(ws, 'presenter-limit', { holders });
          }
          room.presenters.add(t.clientId);
        }
        room.noAuto.delete(t.clientId);
        room.requestClients.delete(t.clientId);
      } else if (room.presenters.has(t.clientId)) {
        room.presenters.delete(t.clientId);
        room.noAuto.add(t.clientId);   // a refresh must not quietly give the place back
        t.sharing = false; t.mic = false;
        tx(t.ws, { type: 'presenter-revoked' });
      }
      return broadcastState(room);
    }
    case 'dismiss-request': {
      const t = room.members.get(str(msg.id));
      if (!t || !room.requestClients.has(t.clientId)) return;
      room.requestClients.delete(t.clientId);
      tx(t.ws, { type: 'request-declined' });
      return broadcastState(room);
    }
    case 'settings': {
      // one at a time, in order, so "set password" then "remove password" cannot cross over
      room.settingsQ = room.settingsQ.then(() => applySettings(room, admin, msg)).catch((e) => console.error('settings error:', e.message));
      return;
    }
    case 'end': {
      for (const t of [...room.members.values(), ...room.waiting.values()]) {
        tx(t.ws, { type: 'ended' }); t.dead = true; t.ws.close(4005, 'ended');
      }
      destroyRoom(room);
    }
  }
}

// ---------------------------------------------------------------- start
process.on('uncaughtException', (e) => console.error('uncaught:', e && e.message));
process.on('unhandledRejection', (e) => console.error('unhandled:', e && e.message));

server.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`ScreenMeet listening on http://${CONFIG.host === '0.0.0.0' ? 'localhost' : CONFIG.host}:${CONFIG.port}`);
  if (CONFIG.publicUrl) console.log(`Invite links will use ${CONFIG.publicUrl}`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); process.exit(0); });

module.exports = { server, CONFIG };
