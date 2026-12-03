'use strict';
// Shared helpers for the sec-*.js attack scripts. Only ever talks to 127.0.0.1:3303.
const { spawn } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = 3303;
const BASE = `http://127.0.0.1:${PORT}`;
const id = () => crypto.randomBytes(16).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const note = (tag, cond, text) => { results.push({ tag, cond, text }); console.log(`  [${cond ? 'HELD  ' : 'BROKEN'}] ${tag}: ${text}`); };
const info = (text) => console.log('  [info  ] ' + text);

async function startServer(env = {}) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.logs = '';
  child.stdout.on('data', (d) => { child.logs += d; });
  child.stderr.on('data', (d) => { child.logs += d; });
  child.exited = false; child.on('exit', () => { child.exited = true; });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch { /* starting */ } await sleep(100); }
  child.stop = async () => { child.kill(); await sleep(200); };
  return child;
}

async function api(method, p, body, headers = {}) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
}
async function newRoom(opts = {}, headers = {}) { const r = await api('POST', '/api/rooms', opts, headers); if (r.status !== 201) throw new Error('create failed ' + r.status); return r.body; }

class Client {
  constructor(label, clientId) { this.label = label; this.msgs = []; this.waiters = []; this.closed = null; this.clientId = clientId || id(); }
  open(headers = {}) {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers });
      this.ws.on('open', res); this.ws.on('error', rej);
      this.ws.on('unexpected-response', (q, r) => { this.closed = 'HTTP' + r.statusCode; rej(new Error('HTTP ' + r.statusCode)); });
      this.ws.on('message', (d) => { let m; try { m = JSON.parse(d.toString()); } catch { return; } this.msgs.push(m); this.waiters = this.waiters.filter((w) => !w(m)); });
      this.ws.on('close', (code) => { this.closed = code; this.waiters = this.waiters.filter((w) => !w(null)); });
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  raw(s) { this.ws.send(s); }
  hello(room, extra = {}) { this.send({ type: 'hello', room, clientId: this.clientId, name: this.label, ...extra }); }
  wait(pred, ms = 2000) {
    const hit = this.msgs.find(pred); if (hit) return Promise.resolve(hit);
    return new Promise((res) => {
      const t = setTimeout(() => res(null), ms);
      this.waiters.push((m) => { if (m && pred(m)) { clearTimeout(t); res(m); return true; } return false; });
    });
  }
  type(t, ms) { return this.wait((m) => m.type === t, ms); }
  last(type) { return [...this.msgs].reverse().find((m) => m.type === type); }
  err() { const e = this.msgs.find((m) => m.type === 'error'); return e && e.code; }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
// connect + hello, resolve with first decisive message
async function joinAs(room, label, extra = {}, headers = {}, clientId) {
  const c = new Client(label, clientId); await c.open(headers); c.hello(room.roomId || room, extra); return c;
}
async function outcome(c, ms = 2500) {
  const m = await c.wait((x) => ['welcome', 'waiting', 'error', 'denied', 'kicked'].includes(x.type), ms);
  if (!m) return c.closed ? 'closed:' + c.closed : 'none';
  return m.type === 'error' ? m.code : m.type;
}
module.exports = { PORT, BASE, id, sleep, note, info, results, startServer, api, newRoom, Client, joinAs, outcome, WebSocket, crypto };
