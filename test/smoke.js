'use strict';
// Starts the server on a spare port and checks the room, admin, presenter and password rules.
// Usage: node test/smoke.js
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');

const PORT = 3100 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const id = () => require('crypto').randomBytes(16).toString('base64url');
let failures = 0, passes = 0;
const ok = (cond, name) => { if (cond) { passes++; console.log('  ok   ' + name); } else { failures++; console.log('  FAIL ' + name); } };

class Client {
  constructor(label, ip) {
    this.label = label; this.msgs = []; this.waiters = []; this.closed = null; this.clientId = id();
    this.ip = ip || `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
  }
  open(headers = {}) {
    return new Promise((res, rej) => {
      // the test server trusts X-Forwarded-For, so every client can have its own address
      this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { 'X-Forwarded-For': this.ip, ...headers } });
      this.ws.on('open', res); this.ws.on('error', rej);
      this.ws.on('message', (d) => { const m = JSON.parse(d.toString()); this.msgs.push(m); this.waiters = this.waiters.filter((w) => !w(m)); });
      this.ws.on('close', (code) => { this.closed = code; this.waiters = this.waiters.filter((w) => !w(null)); });
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  hello(room, extra = {}) { this.send({ type: 'hello', room, clientId: this.clientId, name: this.label, ...extra }); }
  wait(pred, ms = 2000) {
    const hit = this.msgs.find(pred); if (hit) return Promise.resolve(hit);
    return new Promise((res) => {
      const t = setTimeout(() => res(null), ms);
      this.waiters.push((m) => { if (m && pred(m)) { clearTimeout(t); res(m); return true; } return false; });
    });
  }
  last(type) { return [...this.msgs].reverse().find((m) => m.type === type); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, p, body) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.' + Math.floor(Math.random()*250) + '.' + Math.floor(Math.random()*250) + '.' + (1+Math.floor(Math.random()*250)) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
}
async function newRoom(opts = {}) { const r = await api('POST', '/api/rooms', opts); return r.body; }
async function join(room, label, extra = {}) {
  const { ip, ...rest } = extra;
  const c = new Client(label, ip); await c.open(); c.hello(room.roomId, rest); return c;
}

async function main() {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TRUST_PROXY: 'xff' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch { /* starting */ } await sleep(100); }
  const clients = [];
  try {
    console.log('API');
    const created = await api('POST', '/api/rooms', { title: 'T', requireApproval: true });
    ok(created.status === 201 && created.body.roomId && created.body.adminToken, 'room can be created');
    ok(!JSON.stringify((await api('GET', '/api/rooms/' + created.body.roomId)).body).includes(created.body.adminToken), 'lookup never leaks the admin token');
    ok((await api('GET', '/api/rooms/' + id())).status === 404, 'unknown room is 404');
    ok((await api('POST', '/api/rooms', { password: 'abc' })).status === 400, 'short password is refused');
    const badType = await fetch(BASE + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
    ok(badType.status === 415, 'room creation needs JSON content type');
    const cross = await fetch(BASE + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' });
    ok(cross.status === 403, 'cross-site room creation is refused');
    const home = await fetch(BASE + '/');
    ok(/script-src 'self'/.test(home.headers.get('content-security-policy') || ''), 'CSP header is set');
    ok((await fetch(BASE + '/server.js')).status === 404 && (await fetch(BASE + '/../server.js')).status !== 200, 'server source is not served');

    console.log('Admin, waiting room, presenters');
    const room = await newRoom({ title: 'Main', requireApproval: true });
    const admin = await join(room, 'Host', { adminToken: room.adminToken }); clients.push(admin);
    const w1 = await admin.wait((m) => m.type === 'welcome');
    ok(w1 && w1.you.isAdmin, 'creator joins as admin');
    const g1 = await join(room, 'Guest1'); clients.push(g1);
    ok(!!(await g1.wait((m) => m.type === 'waiting')), 'guest waits for approval');
    const st = await admin.wait((m) => m.type === 'state' && m.waiting && m.waiting.length === 1);
    ok(!!st, 'admin sees the waiting guest');
    g1.send({ type: 'admit', id: st.waiting[0].id });
    ok(!(await g1.wait((m) => m.type === 'welcome', 400)), 'a guest cannot admit themselves');
    admin.send({ type: 'admit', id: st.waiting[0].id });
    const g1w = await g1.wait((m) => m.type === 'welcome');
    ok(!!g1w && !g1w.you.isAdmin, 'admin admits the guest');
    const g2 = await join(room, 'Guest2'); clients.push(g2);
    const st2 = await admin.wait((m) => m.type === 'state' && m.waiting && m.waiting.some((w) => w.name === 'Guest2'));
    admin.send({ type: 'admit', id: st2.waiting.find((w) => w.name === 'Guest2').id });
    const g2Ticket = (await g2.wait((m) => m.type === 'welcome')).ticket;
    const state =await admin.wait((m) => m.type === 'state' && m.participants.length === 3 && m.participants.every((p) => p.name));
    const byName = Object.fromEntries(state.participants.map((p) => [p.name, p]));
    ok(byName.Host.presenter && byName.Guest1.presenter && !byName.Guest2.presenter, 'first two people get a sharing place, the third does not');
    ok(state.room.slotsUsed === 2 && state.room.slotsMax === 2, 'two sharing places in use');

    g2.send({ type: 'status', sharing: true, mic: false });
    await sleep(150); admin.msgs.length = 0;
    await sleep(100);
    ok(!(await admin.wait((m) => m.type === 'state' && m.participants.some((p) => p.name === 'Guest2' && p.sharing), 500)), 'a viewer cannot announce sharing (ignored quietly)');
    g2.send({ type: 'kick', id: byName.Guest1.id });
    ok(!!(await g2.wait((m) => m.type === 'error' && m.code === 'forbidden', 800)) && !g1.closed, 'a viewer cannot remove anyone');
    g2.send({ type: 'set-presenter', id: byName.Guest2.id, value: true });
    ok(!!(await g2.wait((m) => m.type === 'error' && m.code === 'forbidden', 800)), 'a viewer cannot make themselves a presenter');
    admin.send({ type: 'set-presenter', id: byName.Guest2.id, value: true });
    ok(!!(await admin.wait((m) => m.type === 'error' && m.code === 'presenter-limit')), 'a third presenter is refused');
    g2.send({ type: 'request-share' });
    ok(!!(await admin.wait((m) => m.type === 'state' && m.requests && m.requests.some((r) => r.name === 'Guest2'))), 'viewer can ask to share and the admin sees it');
    admin.send({ type: 'set-presenter', id: byName.Guest1.id, value: false });
    ok(!!(await g1.wait((m) => m.type === 'presenter-revoked')), 'admin can take sharing away');
    admin.send({ type: 'set-presenter', id: byName.Guest2.id, value: true });
    ok(!!(await admin.wait((m) => m.type === 'state' && m.participants.find((p) => p.name === 'Guest2' && p.presenter))), 'then the freed place can go to someone else');

    console.log('Signalling rules');
    const sdp = { type: 'offer', sdp: 'v=0\r\n' };
    g1.msgs.length = 0; g2.msgs.length = 0;
    g1.send({ type: 'signal', to: byName.Guest2.id, dir: 'send', kind: 'offer', sid: 'abcdef12', data: sdp });
    ok(!(await g2.wait((m) => m.type === 'signal', 500)), 'a viewer cannot send media offers');
    g2.send({ type: 'signal', to: byName.Host.id, dir: 'send', kind: 'offer', sid: 'abcdef12', data: sdp });
    ok(!(await admin.wait((m) => m.type === 'signal' && m.from === byName.Guest2.id, 500)), 'a presenter who is not sharing cannot open connections either');
    g2.send({ type: 'status', sharing: true, mic: false });
    await admin.wait((m) => m.type === 'state' && m.participants.find((p) => p.name === 'Guest2' && p.sharing));
    g2.send({ type: 'signal', to: byName.Host.id, dir: 'send', kind: 'offer', sid: 'abcdef12', data: sdp });
    const relayed = await admin.wait((m) => m.type === 'signal' && m.from === byName.Guest2.id);
    ok(!!relayed && relayed.data.sdp === 'v=0\r\n', 'a presenter can send an offer to the host');
    g2.send({ type: 'signal', to: byName.Host.id, dir: 'send', kind: 'offer', sid: 'abcdef12', data: { type: 'offer', sdp: 'x'.repeat(30000), evil: 1 } });
    ok(!(await admin.wait((m) => m.type === 'signal' && m.data && m.data.sdp && m.data.sdp.length > 20000, 500)), 'oversized offers are dropped');
    g2.send({ type: 'signal', to: byName.Host.id, dir: 'send', kind: 'offer', sid: 'abcdef12', data: { type: 'offer', sdp: 'ok', extra: 'x', __proto__: { a: 1 } } });
    const clean = await admin.wait((m) => m.type === 'signal' && m.data && m.data.sdp === 'ok');
    ok(!!clean && !('extra' in clean.data), 'only known fields are forwarded');

    console.log('Refresh keeps roles');
    admin.close(); await sleep(150);
    const admin2 = new Client('Host'); admin2.clientId = admin.clientId; // a real refresh keeps the stored browser id
    await admin2.open(); admin2.hello(room.roomId, { adminToken: room.adminToken }); clients.push(admin2);
    const aw = await admin2.wait((m) => m.type === 'welcome');
    const as = await admin2.wait((m) => m.type === 'state');
    ok(aw && aw.you.isAdmin, 'admin refreshes and is still admin');
    ok(as.participants.find((p) => p.name === 'Host').presenter, 'admin keeps their sharing place');
    const ticket = g2Ticket;
    g2.close(); await sleep(150);
    const g2b = new Client('Guest2'); g2b.clientId = g2.clientId; await g2b.open(); g2b.hello(room.roomId, { ticket }); clients.push(g2b);
    ok(!!(await g2b.wait((m) => m.type === 'welcome')), 'a guest refreshing with their ticket skips the waiting room');
    ok(!!(await admin2.wait((m) => m.type === 'state' && m.participants.find((p) => p.name === 'Guest2' && p.presenter))), 'and keeps their sharing place');
    const intruder = await join(room, 'Intruder', { ticket }); clients.push(intruder);
    ok(!!(await intruder.wait((m) => m.type === 'waiting')), 'a stolen ticket does not work for a different browser');
    const fakeAdmin = await join(room, 'Fake', { adminToken: 'A'.repeat(43) }); clients.push(fakeAdmin);
    ok(!!(await fakeAdmin.wait((m) => m.type === 'waiting')), 'a wrong admin token is just a guest');

    console.log('Remove and block');
    const s3 = await admin2.wait((m) => m.type === 'state' && m.waiting && m.waiting.some((w) => w.name === 'Intruder'));
    admin2.send({ type: 'kick', id: s3.waiting.find((w) => w.name === 'Intruder').id, block: true });
    ok(!!(await intruder.wait((m) => m.type === 'kicked')), 'admin can remove someone');
    const again = new Client('Intruder'); again.clientId = intruder.clientId; await again.open(); again.hello(room.roomId); clients.push(again);
    ok(!!(await again.wait((m) => m.type === 'error' && m.code === 'blocked')), 'a blocked person cannot come back');

    console.log('Lock, passwords, limits');
    // fresh room: blocking above also blocks this test machine's address in the first room
    const r2 = await newRoom({ requireApproval: true });
    const adm = await join(r2, 'Host2', { adminToken: r2.adminToken }); clients.push(adm);
    await adm.wait((m) => m.type === 'welcome');
    adm.send({ type: 'settings', locked: true });
    await adm.wait((m) => m.type === 'state' && m.room.locked);
    const late = await join(r2, 'Late'); clients.push(late);
    ok(!!(await late.wait((m) => m.type === 'error' && m.code === 'locked')), 'locked meeting refuses new people');
    adm.send({ type: 'settings', locked: false, password: 'secret1' });
    await adm.wait((m) => m.type === 'state' && m.room.passwordSet && !m.room.locked);
    ok((await api('GET', '/api/rooms/' + r2.roomId)).body.passwordRequired === true, 'lookup says a password is needed');
    const wrong = await join(r2, 'Wrong', { password: 'nope' }); clients.push(wrong);
    ok(!!(await wrong.wait((m) => m.type === 'error' && m.code === 'bad-password')), 'wrong password is refused');
    const right = await join(r2, 'Right', { password: 'secret1' }); clients.push(right);
    ok(!!(await right.wait((m) => m.type === 'waiting')), 'right password goes on to the waiting room');
    let locked = false;
    for (let i = 0; i < 8 && !locked; i++) { const c = await join(r2, 'Brute' + i, { password: 'guess' + i, ip: '203.0.113.99' }); clients.push(c); const e = await c.wait((m) => m.type === 'error'); locked = e && e.code === 'too-many-attempts'; }
    ok(locked, 'repeated wrong passwords are locked out');

    console.log('Room with no approval; capacity; end');
    const open = await newRoom({ requireApproval: false });
    const a = await join(open, 'A', { adminToken: open.adminToken }); clients.push(a);
    const b = await join(open, 'B'); clients.push(b);
    ok(!!(await b.wait((m) => m.type === 'welcome')), 'no waiting room when it is switched off');
    a.send({ type: 'end' });
    ok(!!(await b.wait((m) => m.type === 'ended')), 'admin can end the meeting for everyone');
    ok((await api('GET', '/api/rooms/' + open.roomId)).status === 404, 'ended meeting no longer exists');

    console.log('Reviewer-found bugs stay fixed');
    // host on a second device while the first is still connected: the sharing place moves with the host
    const r3 = await newRoom({ requireApproval: true });
    const h1 = await join(r3, 'Host', { adminToken: r3.adminToken }); clients.push(h1);
    await h1.wait((m) => m.type === 'welcome');
    const gA = await join(r3, 'Ann'); clients.push(gA);
    let s = await h1.wait((m) => m.type === 'state' && m.waiting && m.waiting.some((w) => w.name === 'Ann'));
    h1.send({ type: 'admit', id: s.waiting.find((w) => w.name === 'Ann').id });
    await gA.wait((m) => m.type === 'welcome');
    const h2 = await join(r3, 'Host', { adminToken: r3.adminToken }); clients.push(h2); // new device, new browser id
    await h2.wait((m) => m.type === 'welcome');
    s = await h2.wait((m) => m.type === 'state' && m.participants.some((p) => p.isAdmin && p.presenter));
    ok(!!s && s.participants.find((p) => p.isAdmin).presenter, 'host on a new device keeps a sharing place');
    ok(s.room.slotsUsed <= 2, 'and no invisible extra place is used up');
    ok(h1.closed !== null || !!(await h1.wait((m) => m.type === 'replaced', 800)), 'the host\'s old device is replaced');

    // taking a place away is not undone by a refresh; requests are kept and can be declined
    const gB = await join(r3, 'Bob'); clients.push(gB);
    s = await h2.wait((m) => m.type === 'state' && m.waiting && m.waiting.some((w) => w.name === 'Bob'));
    h2.send({ type: 'admit', id: s.waiting.find((w) => w.name === 'Bob').id });
    await gB.wait((m) => m.type === 'welcome');
    s = await h2.wait((m) => m.type === 'state' && m.participants.length === 3 && m.participants.some((p) => p.name === 'Bob'));
    const annId = s.participants.find((p) => p.name === 'Ann').id;
    h2.send({ type: 'set-presenter', id: annId, value: false });
    await gA.wait((m) => m.type === 'presenter-revoked');
    const annTicket = gA.last('welcome').ticket;
    gA.close(); await sleep(150);
    const gA2 = new Client('Ann', gA.ip); gA2.clientId = gA.clientId; await gA2.open(); gA2.hello(r3.roomId, { ticket: annTicket }); clients.push(gA2);
    await gA2.wait((m) => m.type === 'welcome');
    s = await h2.wait((m) => m.type === 'state' && m.participants.length === 3 && m.participants.some((p) => p.name === 'Ann' && !p.presenter));
    ok(!!s, 'a place that was taken away does not come back by refreshing');
    gB.send({ type: 'request-share' });
    s = await h2.wait((m) => m.type === 'state' && m.requests && m.requests.some((r) => r.name === 'Bob'));
    h2.send({ type: 'dismiss-request', id: s.requests.find((r) => r.name === 'Bob').id });
    ok(!!(await gB.wait((m) => m.type === 'request-declined')), 'host can decline a request and the person is told');

    // switching the waiting room off lets waiting people in
    const r4 = await newRoom({ requireApproval: true });
    const h4 = await join(r4, 'Host', { adminToken: r4.adminToken }); clients.push(h4);
    await h4.wait((m) => m.type === 'welcome');
    const w4 = await join(r4, 'Waiter'); clients.push(w4);
    await w4.wait((m) => m.type === 'waiting');
    h4.send({ type: 'settings', requireApproval: false });
    ok(!!(await w4.wait((m) => m.type === 'welcome')), 'turning off the waiting room admits people already waiting');

    // settings are applied in order; a bad password changes nothing
    h4.send({ type: 'settings', locked: true, title: 'X', password: 'ab' });
    ok(!!(await h4.wait((m) => m.type === 'error' && m.soft && m.code === 'bad-password')), 'a too-short password is refused');
    ok((await api('GET', '/api/rooms/' + r4.roomId)).body.locked === false, 'and the rest of that request is not half-applied');
    h4.send({ type: 'settings', password: 'sixchars' }); h4.send({ type: 'settings', password: null });
    await sleep(600);
    ok((await api('GET', '/api/rooms/' + r4.roomId)).body.passwordRequired === false, 'set-then-remove password ends with no password');

    // people from one address cannot take every place; invisible characters are removed from names
    const r5 = await newRoom({ requireApproval: false });
    const h5 = await join(r5, 'Host', { adminToken: r5.adminToken }); clients.push(h5);
    let admitted = 0, refused = 0;
    for (let i = 0; i < 9; i++) { const c = await join(r5, 'Same' + i, { ip: '198.51.100.7' }); clients.push(c); const r = await c.wait((m) => m.type === 'welcome' || m.type === 'error'); if (r && r.type === 'welcome') admitted++; else refused++; }
    ok(admitted === 6 && refused === 3, 'one address can hold at most 6 places in a room');
    const inv = await join(r5, 'Al­​ice‮ ㅤ', { ip: '198.51.100.8' }); clients.push(inv);
    const iw = await inv.wait((m) => m.type === 'welcome');
    ok(iw && iw.you.name === 'Alice', 'invisible and direction-changing characters are stripped from names');
    const twin = await join(r5, 'ALICÉ'.replace('́', ''), { ip: '198.51.100.9' }); clients.push(twin);
    ok((await twin.wait((m) => m.type === 'welcome')).you.name === 'ALICE (2)', 'look-alike names are numbered');
    ok((await api('POST', '/api/rooms', { password: 'abc12' })).status === 400, 'a 5-character password is refused (minimum is 6)');
    const nul = await fetch(BASE + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.9' }, body: 'null' });
    ok(nul.status === 400, 'a "null" body is a 400, not a crash');
    ok((await fetch(BASE + '//')).status < 500, 'odd paths do not cause a 500');
    ok((await fetch(BASE + '/r/short')).status === 200, 'an incomplete invite link still opens the app (it explains itself)');

    console.log('Protocol hygiene');
    const raw = new Client('Raw'); await raw.open(); raw.ws.send('not json'); raw.ws.send(JSON.stringify({ type: 'signal' }));
    ok(!(await raw.wait((m) => !!m, 400)) && raw.closed === null, 'garbage messages are ignored without a crash');
    const noHello = new Client('NoHello'); await noHello.open(); noHello.send({ type: 'kick', id: 'x' });
    ok(!(await noHello.wait((m) => !!m, 400)), 'messages before joining are ignored');
    const evilOrigin = new Client('Evil'); let blocked = false;
    try { await evilOrigin.open({ Origin: 'https://evil.example' }); } catch { blocked = true; }
    ok(blocked, 'WebSocket from another website is refused');
    const big = new Client('Big'); await big.open(); big.ws.send('x'.repeat(40000));
    await sleep(300); ok(big.closed !== null, 'oversized frames close the connection');
    for (const c of [raw, noHello, big]) c.close();
  } finally {
    clients.forEach((c) => c.close());
    srv.kill();
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
