'use strict';
// Denial-of-service / resource exhaustion / crash-fuzz attacks against 127.0.0.1:3303.
const net = require('net');
const { execSync } = require('child_process');
const L = require('./sec-lib');
const { note, info, sleep, id, newRoom, joinAs, outcome, Client, api, BASE, PORT } = L;
let ipn = 0; const H = () => ({ 'X-Forwarded-For': '10.8.' + ((ipn >> 8) & 255) + '.' + (++ipn & 255) });
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const rss = (pid) => { try { return Math.round(parseInt(execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`).toString().split('","')[4].replace(/[^0-9]/g, ''), 10) / 1024); } catch { return -1; } };
const alive = async () => { try { return (await fetch(BASE + '/healthz', { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; } };
const rawHttp = (payload, ms = 1500) => new Promise((res) => { const s = net.connect(PORT, '127.0.0.1', () => s.write(payload)); let d = ''; s.on('data', (c) => { d += c; }); s.on('close', () => res(d)); s.on('error', () => res(d)); setTimeout(() => { s.destroy(); res(d); }, ms); });

(async () => {
  let srv = await L.startServer({ TRUST_PROXY: '1' });
  try {
    // ---- D1 scrypt flood from several admin rooms
    console.log('D1 scrypt flood (admin settings{password})');
    const vRoom = await newRoom({ title: 'V', password: 'correct-horse', requireApproval: false }, H());
    const lat = async () => { const t0 = Date.now(); const c = await joinAs(vRoom, 'x', { password: 'correct-horse' }, H(), id()); const o = await outcome(c, 30000); c.close(); return [o, Date.now() - t0]; };
    const base = mean([(await lat())[1], (await lat())[1], (await lat())[1]]);
    const floods = [];
    for (let i = 0; i < 5; i++) { const r = await newRoom({ title: 'F' + i, requireApproval: false }, H()); const c = await joinAs(r, 'A', { adminToken: r.adminToken }, H()); await c.type('welcome'); floods.push(c); }
    let sent = 0; const iv = setInterval(() => { for (const c of floods) for (let k = 0; k < 6 && c.ws.readyState === 1; k++) { c.send({ type: 'settings', password: 'flood-pass-' + (sent++) }); } }, 100);
    await sleep(2500);
    const t = []; for (let i = 0; i < 3; i++) t.push(await lat());
    const mem1 = rss(srv.pid);
    clearInterval(iv);
    const t3 = Date.now(); const post = await lat();
    note('D1', mean(t.map((x) => x[1])) < 5 * base + 150, `5 admin sockets (each created its own room; one IP can create 10/h) flood scrypt at ~${Math.round(sent / 2.5)}/s: legit password join ${Math.round(mean(t.map((x) => x[1])))} ms (baseline ${Math.round(base)} ms; outcomes ${t.map((x) => x[0]).join(',')}); server RSS ${mem1} MB; post-flood backlog drain ${post[1]} ms`);
    floods.forEach((c) => c.close()); await sleep(1500);

    // ---- D2 waiting-room / participant slot exhaustion from ONE ip
    console.log('D2 slot exhaustion');
    const wr = await newRoom({ title: 'W', requireApproval: true }, H());
    const adm = await joinAs(wr, 'Host', { adminToken: wr.adminToken }, H()); await adm.type('welcome');
    const atkIp = H(); const atk = [];
    for (let i = 0; i < 25; i++) { const c = await joinAs(wr, 'spam' + i, {}, atkIp); atk.push(c); }
    await sleep(500);
    const waitingN = adm.last('state').waiting.length;
    const legit = await joinAs(wr, 'Legit', {}, H()); const lo = await outcome(legit);
    note('D2a', lo !== 'full', `one IP filled the waiting room with ${waitingN} sockets (cap 20); a legitimate guest then gets "${lo}"`);
    atk.forEach((c) => c.close());
    const or = await newRoom({ title: 'O', requireApproval: false }, H());
    const ao = await joinAs(or, 'Host', { adminToken: or.adminToken }, H()); await ao.type('welcome');
    const ip2 = H(); const fill = []; for (let i = 0; i < 14; i++) fill.push(await joinAs(or, 'f' + i, {}, ip2));
    await sleep(400);
    const lg2 = await joinAs(or, 'Legit', {}, H()); const lo2 = await outcome(lg2);
    note('D2b', lo2 !== 'full', `one IP took ${ao.last('state').participants.length - 1} of 12 participant slots in a no-approval room; legit guest gets "${lo2}"`);
    fill.forEach((c) => c.close());

    // ---- D4 frame / message abuse
    console.log('D4 frames / floods');
    const r5 = await newRoom({ title: 'F', requireApproval: false }, H());
    let c = await joinAs(r5, 'big', {}, H()); await c.type('welcome'); c.raw('{"type":"x","pad":"' + 'a'.repeat(33 * 1024) + '"}'); await sleep(500);
    note('D4a', c.closed === 1009, `33 KB frame -> close code ${c.closed} (1009 = message too big)`);
    c = await joinAs(r5, 'bin', {}, H()); await c.type('welcome'); c.ws.send(Buffer.from([1, 2, 3])); await sleep(300);
    note('D4b', c.closed === 1003, `binary frame -> close ${c.closed}`);
    c = await joinAs(r5, 'flood', {}, H()); await c.type('welcome'); for (let i = 0; i < 300; i++) c.raw('{"type":"nop"}'); await sleep(500);
    note('D4c', c.closed === 4008, `300-message burst -> close ${c.closed} (4008 = rate-limited)`);
    c = new Client('idle'); await c.open(H()); const t0 = Date.now(); await new Promise((r) => { const iv2 = setInterval(() => { if (c.closed !== null || Date.now() - t0 > 13000) { clearInterval(iv2); r(); } }, 200); });
    note('D4d', c.closed === 4000, `socket that never says hello is closed after ${Math.round((Date.now() - t0) / 1000)} s (code ${c.closed})`);
    // 30-concurrent cap w/o spoofing: use a fixed IP header here (proxy mode) so cap is per fake-ip
    const capIp = H(); const caps = []; let denied = 0;
    for (let i = 0; i < 40; i++) { try { const cc = new Client('c'); await cc.open(capIp); caps.push(cc); } catch { denied++; } }
    note('D4e', caps.length <= 30, `same-IP concurrent sockets accepted=${caps.length}, denied=${denied} (cap 30)`);
    caps.forEach((x) => x.close());

    // ---- D5 HTTP: slowloris / oversize header / weird requests
    console.log('D5 HTTP abuse');
    const big = await rawHttp('GET / HTTP/1.1\r\nHost: x\r\nX-a: ' + 'b'.repeat(40000) + '\r\n\r\n');
    note('D5b', /431|400/.test(big.split('\r\n')[0]), `40 KB header -> ${big.split('\r\n')[0]}`);

    // ---- D6 crash fuzz
    console.log('D6 crash fuzz');
    const r6 = await newRoom({ title: 'Z', requireApproval: false }, H());
    const adz = await joinAs(r6, 'Host', { adminToken: r6.adminToken }, H()); await adz.type('welcome');
    const gz = await joinAs(r6, 'Guest', {}, H()); await gz.type('welcome');
    const evil = [{ toString: 1 }, { valueOf: 1, toString: 2 }, [[[[[]]]]], null, 1e999, '__proto__', { __proto__: { isAdmin: true } }, 'a'.repeat(5000), true, [], { length: -1 }, Object.create(null)];
    const frames = [];
    for (const e of evil) {
      frames.push({ type: 'hello', room: e, clientId: e, name: e, password: e, adminToken: e, ticket: e });
      for (const t of ['status', 'signal', 'request-share', 'rename', 'admit', 'deny', 'kick', 'set-presenter', 'settings', 'leave2']) frames.push({ type: t, to: e, id: e, dir: e, kind: e, sid: e, data: e, name: e, value: e, sharing: e, mic: e, password: e, title: e, locked: e, requireApproval: e, block: e });
      frames.push({ type: e });
    }
    const ws = [adz, gz]; let sentN = 0;
    for (const f of frames) { const w = ws[sentN++ % 2]; if (w.ws.readyState === 1) { try { w.raw(JSON.stringify(f, (k, v) => (v === Infinity ? 1e999 : v))); } catch { /* */ } } if (sentN % 50 === 0) await sleep(900); }
    // raw JSON that JSON.stringify can't produce
    gz.raw('{"type":"rename","name":1e999}'); gz.raw('{"__proto__":{"type":"kick"},"type":"x"}'); gz.raw('[' .repeat(20000)); gz.raw('{"type":"hello","room":"' + '\\u0000'.repeat(100) + '"}');
    await sleep(1000);
    const logs = srv.logs;
    note('D6a', await alive() && !srv.exited, `${frames.length} malformed/hostile WS frames: server alive=${await alive()}, exited=${srv.exited}`);
    info('server log lines produced by that fuzz (unauthenticated log amplification): ' + (logs.split('\n').filter(Boolean).length) + ' e.g. ' + JSON.stringify(logs.split('\n').filter(Boolean).slice(-2)));
    // HTTP fuzz
    const bodies = ['null', '[]', '"str"', '1', '{"title":{"toString":1}}', '{"password":{"x":1}}', '{"__proto__":{"admin":1}}', '{"title":"' + 'x'.repeat(3000) + '"}', '{bad'];
    const statuses = [];
    for (const b of bodies) { try { const r = await fetch(BASE + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json', ...H() }, body: b }); statuses.push(r.status); } catch { statuses.push('reset'); } }
    note('D6b', await alive(), `POST /api/rooms with hostile JSON bodies -> statuses ${statuses.join(',')}; server alive=${await alive()}`);
    // upgrade abuse: bad origin + RST, truncated upgrade
    for (let i = 0; i < 100; i++) { const s = net.connect(PORT, '127.0.0.1'); s.on('error', () => {}); s.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: http://evil\r\nX-Forwarded-For: 77.' + (i >> 8) + '.' + (i & 255) + '.1\r\n\r\n'); s.resetAndDestroy ? s.resetAndDestroy() : s.destroy(); }
    await sleep(500);
    note('D6c', await alive() && !srv.exited, `100 upgrade requests with bad Origin + immediate TCP RST: alive=${await alive()}`);

    // ---- D7 signalling flood against one victim (presenter -> viewer)
    console.log('D7 signalling flood');
    const r7 = await newRoom({ title: 'S', requireApproval: false }, H());
    const a7 = await joinAs(r7, 'Host', { adminToken: r7.adminToken }, H()); const aw = await a7.type('welcome');
    const p1 = await joinAs(r7, 'P1', {}, H()); const pw1 = await p1.type('welcome');
    const vic = await joinAs(r7, 'Victim', {}, H()); const vw = await vic.type('welcome');
    await sleep(300);
    const isP = a7.last('state').participants.find((p) => p.id === pw1.you.id).presenter;
    let rcv = 0, bytes = 0; vic.ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'signal') { rcv++; bytes += d.length; } });
    const sdp = 'v=0\r\n' + 'a=x\r\n'.repeat(4500); // ~22 KB
    const T0 = Date.now(); let tot = 0;
    const iv3 = setInterval(() => { for (let k = 0; k < 6 && p1.ws.readyState === 1; k++) { p1.send({ type: 'signal', to: vw.you.id, dir: 'send', kind: 'offer', sid: 'sid' + (tot++ % 1000) + 'abc', data: { type: 'offer', sdp } }); } }, 100);
    await sleep(4000); clearInterval(iv3);
    const secs = (Date.now() - T0) / 1000;
    note('D7', rcv / secs < 5, `autoPresenter=${isP}: one presenter socket pushes ${Math.round(rcv / secs)} offers/s (${(bytes / secs / 1048576).toFixed(2)} MB/s) at a single viewer; each makes the viewer browser run setRemoteDescription + createAnswer. No per-target relay limit.`);
    // slow reader memory
    vic.ws.pause && vic.ws.pause(); const m0 = rss(srv.pid);
    const iv4 = setInterval(() => { for (let k = 0; k < 6 && p1.ws.readyState === 1; k++) p1.send({ type: 'signal', to: vw.you.id, dir: 'send', kind: 'offer', sid: 'zzzzzz' + (tot++ % 100), data: { type: 'offer', sdp } }); }, 100);
    try { vic.ws._socket.pause(); } catch { /* */ }
    await sleep(6000); clearInterval(iv4);
    info(`slow-reader: victim stops reading while presenter relays ~60 x 22 KB/s for 6 s: server RSS ${m0} -> ${rss(srv.pid)} MB (ws buffers with no bufferedAmount cap; presenter socket token-bucket is the only brake)`);
    for (const x of [a7, p1, vic]) x.close();
    await srv.stop();

    // ---- D3 room creation spam (default config: all from one IP => shared limit)
    console.log('D3 room creation / MAX_ROOMS');
    srv = await L.startServer({});
    const codes = []; for (let i = 0; i < 12; i++) codes.push((await api('POST', '/api/rooms', {})).status);
    note('D3a', codes.filter((s) => s === 201).length === 10 && codes[11] === 429, `room-creation limiter: ${codes.join(',')} (limit is per IP; behind a proxy without TRUST_PROXY ONE person starves EVERYONE for an hour)`);
    await srv.stop();
    srv = await L.startServer({ TRUST_PROXY: '1', MAX_ROOMS: '200' });
    let made = 0, busy = 0;
    for (let i = 0; i < 210; i++) { const r = await api('POST', '/api/rooms', {}, { 'CF-Connecting-IP': '40.0.' + (i >> 8) + '.' + (i & 255) }); if (r.status === 201) made++; else if (r.status === 503) busy++; }
    const legit3 = await api('POST', '/api/rooms', {}, { 'CF-Connecting-IP': '41.1.1.1' });
    note('D3b', legit3.status !== 503, `MAX_ROOMS=200 filled with empty, never-joined rooms (created ${made}); next legitimate create -> ${legit3.status} (rooms are only reaped after 6 h idle; IPv6 rotation or a few IPv4 addresses suffice)`);
    await srv.stop();
  } catch (e) { console.log('SCRIPT ERROR', e); await srv.stop(); }
  const bad = L.results.filter((r) => !r.cond);
  console.log(`\nsec-dos done: ${L.results.length} checks, ${bad.length} BROKEN`); bad.forEach((b) => console.log('  BROKEN: ' + b.tag + ' ' + b.text));
  process.exit(0);
})();
