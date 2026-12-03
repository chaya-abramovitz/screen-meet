'use strict';
// Shared helpers for qa-*.js. Starts server.js on port 3302 with TRUST_PROXY=1 so each client can
// present a distinct X-Forwarded-For address (avoids the per-IP caps unless a test wants them).
const { spawn } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = Number(process.env.QA_PORT || 3302);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const id = () => crypto.randomBytes(16).toString('base64url');
let ipCounter = 1;
const newIp = () => `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

let passes = 0, failures = 0;
const ok = (cond, name, extra) => { if (cond) { passes++; console.log('  ok   ' + name); } else { failures++; console.log('  FAIL ' + name + (extra !== undefined ? '  -> ' + JSON.stringify(extra) : '')); } };
const note = (s) => console.log('  note ' + s);
const done = () => { console.log(`\n${passes} ok, ${failures} FAIL`); };

async function startServer(env = {}) {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TRUST_PROXY: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.out = '';
  srv.stdout.on('data', (d) => { srv.out += d; }); srv.stderr.on('data', (d) => { srv.out += d; });
  srv.exited = false; srv.on('exit', () => { srv.exited = true; });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) return srv; } catch { /* starting */ } await sleep(100); }
  throw new Error('server did not start: ' + srv.out);
}

async function api(method, p, body, ip) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip || newIp() }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function newRoom(opts = {}) { const r = await api('POST', '/api/rooms', opts); if (r.status !== 201) throw new Error('create failed ' + r.status); return r.body; }

class Client {
  constructor(label, clientId) { this.label = label; this.msgs = []; this.waiters = []; this.closed = null; this.clientId = clientId || id(); this.ip = newIp(); }
  open(headers = {}) {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { 'X-Forwarded-For': this.ip, ...headers } });
      this.ws.on('open', res); this.ws.on('error', rej);
      this.ws.on('message', (d) => { const m = JSON.parse(d.toString()); this.msgs.push(m); this.waiters = this.waiters.filter((w) => !w(m)); });
      this.ws.on('close', (code) => { this.closed = code; this.waiters = this.waiters.filter((w) => !w(null)); });
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  raw(s) { this.ws.send(s); }
  hello(room, extra = {}) { this.send({ type: 'hello', room: room.roomId || room, clientId: this.clientId, name: this.label, ...extra }); }
  wait(pred, ms = 1500) {
    const hit = this.msgs.find(pred); if (hit) return Promise.resolve(hit);
    return new Promise((res) => {
      const t = setTimeout(() => res(null), ms);
      this.waiters.push((m) => { if (m && pred(m)) { clearTimeout(t); res(m); return true; } return false; });
    });
  }
  // wait for a message arriving AFTER now
  next(pred, ms = 1500) { this.msgs.length = 0; return this.wait(pred, ms); }
  last(type) { return [...this.msgs].reverse().find((m) => m.type === type); }
  has(pred) { return this.msgs.some(pred); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
  async waitClosed(ms = 1500) { const t0 = Date.now(); while (this.closed === null && Date.now() - t0 < ms) await sleep(20); return this.closed; }
}
async function join(room, label, extra, clientId) { const c = new Client(label, clientId); await c.open(); c.hello(room, extra); return c; }
async function joinAdmin(room, label = 'Host', clientId) { const c = await join(room, label, { adminToken: room.adminToken }, clientId); await c.wait((m) => m.type === 'welcome'); return c; }
// join as guest and, if approval needed, have `admin` admit
async function joinAdmitted(room, admin, label, extra) {
  const c = await join(room, label, extra);
  const w = await c.wait((m) => m.type === 'welcome' || m.type === 'waiting' || m.type === 'error');
  if (w && w.type === 'waiting') {
    const st = await admin.wait((m) => m.type === 'state' && m.waiting && m.waiting.some((x) => x.name === label));
    const wid = [...admin.msgs].reverse().find((m) => m.type === 'state' && m.waiting && m.waiting.some((x) => x.name === label)).waiting.find((x) => x.name === label).id;
    admin.send({ type: 'admit', id: wid });
    await c.wait((m) => m.type === 'welcome');
  }
  return c;
}
const lastState = (c) => c.last('state');
const parts = (c) => (lastState(c) ? lastState(c).participants : []);
const byName = (c, n) => parts(c).find((p) => p.name === n);

module.exports = { PORT, BASE, sleep, id, newIp, ok, note, done, startServer, api, newRoom, Client, join, joinAdmin, joinAdmitted, lastState, parts, byName, WebSocket, get failures() { return failures; } };
