'use strict';
// Password brute-force / rate-limit / scrypt DoS / enumeration-timing attacks.
// Phase 1: default config (TRUST_PROXY off). Phase 2: TRUST_PROXY=1.
const L = require('./sec-lib');
const { note, info, sleep, id, newRoom, joinAs, outcome, Client, api } = L;

async function guess(room, pw, headers = {}, clientId) {
  const c = await joinAs(room, 'G', { password: pw }, headers, clientId); const o = await outcome(c, 4000); c.close(); return o;
}
let ipn=0; const H = () => ({ 'X-Forwarded-For': '10.7.' + ((ipn>>8)&255) + '.' + (++ipn&255) });
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

(async () => {
  let srv = await L.startServer({});
  try {
    console.log('PHASE 1: TRUST_PROXY off');
    const room = await newRoom({ title: 'PW', password: 'correct-horse', requireApproval: false });
    // P1 sequential
    const seq = []; for (let i = 0; i < 8; i++) seq.push(await guess(room, 'wrong' + i, {}, id()));
    note('P1', seq.slice(0, 5).every((o) => o === 'bad-password') && seq.slice(5).every((o) => o === 'too-many-attempts'), `sequential guesses with rotating clientId: ${seq.join(',')}`);
    // P6 shared-IP lockout: the correct password now also fails for everybody on this IP
    const legit = await guess(room, 'correct-horse', {}, id());
    note('P6', legit === 'welcome', `legit user with CORRECT password after attacker burned 5 guesses from the same IP => ${legit} (all clients behind one IP, e.g. a proxy without TRUST_PROXY, share the lockout)`);
    await srv.stop();

    // P2 parallel burst (fresh server => fresh limiter)
    srv = await L.startServer({});
    const room2 = await newRoom({ title: 'PW2', password: 'correct-horse', requireApproval: false });
    const cs = await Promise.all(Array.from({ length: 30 }, async (_, i) => { const c = new Client('B' + i); await c.open(); return c; }));
    cs.forEach((c, i) => c.hello(room2.roomId, { password: 'guess' + i }));
    const outs = await Promise.all(cs.map((c) => outcome(c, 6000)));
    const verified = outs.filter((o) => o === 'bad-password').length;
    note('P2', verified <= 5, `30 parallel sockets, one burst: ${verified} password verifications ran before the failure counter locked (intended cap: 5 per 10 min). outcomes: ${[...new Set(outs)].join('/')}`);
    // P2b: second burst a minute later still limited by pwfail (window 10 min)
    const again = await guess(room2, 'x', {}, id());
    info(`after the burst, next attempt: ${again}`);
    cs.forEach((c) => c.close());
    // P2c: 20/min pwverify limiter: how many guesses/10min can one IP actually try?
    await srv.stop();

    // P5 timing / enumeration
    srv = await L.startServer({ TRUST_PROXY: '1' });
    const rPw = await newRoom({ title: 'T1', password: 'correct-horse', requireApproval: false }, H());
    const rOpen = await newRoom({ title: 'T2', requireApproval: false }, H());
    const rLock = await newRoom({ title: 'T3', requireApproval: false }, H());
    const al = await joinAs(rLock, 'H', { adminToken: rLock.adminToken }, H()); await al.type('welcome'); al.send({ type: 'settings', locked: true });
    const rBlk = await newRoom({ title: 'T4', requireApproval: false }, H());
    const ab = await joinAs(rBlk, 'H', { adminToken: rBlk.adminToken }, H()); await ab.type('welcome');
    const vIp = H(); const victimIp = await joinAs(rBlk, 'V', {}, vIp); const vw = await victimIp.type('welcome'); ab.send({ type: 'kick', id: vw.you.id, block: true }); await sleep(300);
    const timeIt = async (room, extra, cid, fixedIp) => { const t0 = process.hrtime.bigint(); const c = await joinAs(room, 'T', extra, fixedIp || H(), cid); const o = await outcome(c); c.close(); return [o, Number(process.hrtime.bigint() - t0) / 1e6]; };
    const rows = {};
    const scen = {
      'no-room': () => timeIt({ roomId: id() }, {}), 'locked': () => timeIt(rLock, {}), 'blocked(clientId+ip)': () => timeIt(rBlk, {}, victimIp.clientId, vIp),
      'open room (welcome)': () => timeIt(rOpen, {}),
    };
    for (const [k, f] of Object.entries(scen)) { const t = []; let o; for (let i = 0; i < 15; i++) { [o] = await f(); } for (let i = 0; i < 15; i++) { const r = await f(); t.push(r[1]); } rows[k] = [o, mean(t)]; }
    // bad-password timing: only 5 allowed per window, so use 4 on the same IP
    const bp = []; for (let i = 0; i < 4; i++) bp.push((await timeIt(rPw, { password: 'nope' + i }))[1]);
    rows['bad-password'] = ['bad-password', mean(bp)];
    for (const [k, [o, t]] of Object.entries(rows)) info(`${k.padEnd(22)} -> ${o.padEnd(10)} mean ${t.toFixed(1)} ms`);
    info('enumeration: no-room / locked / blocked / bad-password are distinguishable by the error code by design (room existence is also public via GET /api/rooms/:id for anyone holding the id)');
    // note ordering: blocked check precedes password => block status leaks without password
    const blkNoPw = await guess(rBlk, undefined, vIp, victimIp.clientId);
    info(`blocked client without password gets "${blkNoPw}" (block/lock state revealed before password check)`);
    await srv.stop();

    // P7 scrypt CPU DoS via admin settings{password} flood
    srv = await L.startServer({ TRUST_PROXY: '1' });
    const victimRoom = await newRoom({ title: 'V', password: 'correct-horse', requireApproval: false }, H());
    const baseT = []; for (let i = 0; i < 3; i++) { const t0 = Date.now(); const c = await joinAs(victimRoom, 'x', { password: 'correct-horse' }, H(), id()); await outcome(c); baseT.push(Date.now() - t0); c.close(); }
    info(`baseline legit password join: ${Math.round(mean(baseT))} ms`);
    const floodRoom = await newRoom({ title: 'F', requireApproval: false }, H());
    const socks = [];
    for (let i = 0; i < 8; i++) { const c = new Client('A'); await c.open(H()); c.hello(floodRoom.roomId, { adminToken: floodRoom.adminToken }); socks.push(c); await sleep(30); }
    // only the last admin survives (each hello replaces the previous admin); use 1 admin socket for the flood
    const flooder = socks[socks.length - 1]; await flooder.type('welcome');
    let sent = 0; const t0 = Date.now(); let stop = false;
    const iv = setInterval(() => { for (let k = 0; k < 6 && flooder.ws.readyState === 1; k++) { flooder.send({ type: 'settings', password: 'flood-pass-' + sent++ }); } }, 100); // 60 msg/s = token-bucket refill rate
    await sleep(1500);
    const dosT = []; for (let i = 0; i < 3; i++) { const t1 = Date.now(); const c = await joinAs(victimRoom, 'x', { password: 'correct-horse' }, H(), id()); const o = await outcome(c, 15000); dosT.push(Date.now() - t1); c.close(); }
    clearInterval(iv);
    const dur = (Date.now() - t0) / 1000;
    note('P7', mean(dosT) < 3 * mean(baseT) + 100, `ONE admin socket flooding settings{password} (${(sent / dur).toFixed(0)} scrypt/s requested, rate limit 60 msg/s): legit password join takes ${Math.round(mean(dosT))} ms vs ${Math.round(mean(baseT))} ms baseline; flooder closed=${flooder.closed}`);
    // Also check queue draining time after flood stops
    const t2 = Date.now(); const cq = await joinAs(victimRoom, 'x', { password: 'correct-horse' }, H(), id()); await outcome(cq, 30000); info(`post-flood join latency ${Date.now() - t2} ms (backlog drain)`);
    await srv.stop();

    console.log('PHASE 2: TRUST_PROXY=1');
    srv = await L.startServer({ TRUST_PROXY: '1' });
    const r3 = await newRoom({ title: 'S', password: 'correct-horse', requireApproval: false });
    const rot = []; for (let i = 0; i < 30; i++) rot.push(await guess(r3, 'w' + i, { 'X-Forwarded-For': `1.2.3.${i}` }));
    note('P4a', rot.filter((o) => o === 'bad-password').length <= 5, `TRUST_PROXY=1, rotating X-Forwarded-For: ${rot.filter((o) => o === 'bad-password').length}/30 guesses processed (client-controlled header => unlimited guesses if proxy does not overwrite it)`);
    const rot2 = []; for (let i = 0; i < 30; i++) rot2.push(await guess(r3, 'v' + i, { 'CF-Connecting-IP': `5.6.7.${i}`, 'X-Forwarded-For': '9.9.9.9' }));
    note('P4b', rot2.filter((o) => o === 'bad-password').length <= 5, `TRUST_PROXY=1, rotating CF-Connecting-IP (takes precedence over XFF): ${rot2.filter((o) => o === 'bad-password').length}/30 processed`);
    // XFF with attacker-prepended entries and proxy-appended real ip: last entry is used
    const xs = []; for (let i = 0; i < 8; i++) xs.push(await guess(r3, 'u' + i, { 'X-Forwarded-For': `6.6.6.${i}, 7.7.7.7` }));
    note('P4c', xs.filter((o) => o === 'bad-password').length <= 5, `XFF "spoof, realIP" (proxy-appended last hop): ${xs.filter((o) => o === 'bad-password').length}/8 processed => limiter keys on the last entry (correct for an appending proxy)`);
    // rate-limit key confusion: IP strings containing ':' / long values
    const ck = []; for (let i = 0; i < 8; i++) ck.push(await guess(r3, 'k' + i, { 'CF-Connecting-IP': `a:${r3.roomId.slice(0, 8)}:${i}` }));
    info(`odd IP strings are accepted verbatim as keys (no IP syntax validation): ${[...new Set(ck)].join('/')}`);
    // IPv6 /64 rotation
    const v6 = []; for (let i = 0; i < 12; i++) v6.push(await guess(r3, 'z' + i, { 'CF-Connecting-IP': `2001:db8:1:1:${i.toString(16)}::1` }));
    note('P4d', v6.filter((o) => o === 'bad-password').length <= 5, `rotating addresses inside ONE IPv6 /64: ${v6.filter((o) => o === 'bad-password').length}/12 processed (limiter keys on full /128)`);
    // block by IP behind a proxy: block the proxy-visible IP
    const r4 = await newRoom({ title: 'B', requireApproval: false }, { 'CF-Connecting-IP': '8.8.8.8' });
    const ad = await joinAs(r4, 'H', { adminToken: r4.adminToken }, { 'CF-Connecting-IP': '8.8.4.4' }); await ad.type('welcome');
    const bad = await joinAs(r4, 'Bad', {}, { 'CF-Connecting-IP': '20.0.0.1' }); const bw = await bad.type('welcome');
    ad.send({ type: 'kick', id: bw.you.id, block: true }); await sleep(300);
    const o1 = await outcome(await joinAs(r4, 'Bad', {}, { 'CF-Connecting-IP': '20.0.0.1' })); const o2 = await outcome(await joinAs(r4, 'Good', {}, { 'CF-Connecting-IP': '20.0.0.2' }));
    note('P4e', o1 === 'blocked' && o2 === 'welcome', `TRUST_PROXY=1 block is per real client IP: same IP=${o1}, other IP=${o2}`);
    // connection spoof to exceed per-IP WS caps
    let accepted = 0; const socks2 = [];
    for (let i = 0; i < 100; i++) { try { const c = new Client('S'); await c.open({ 'CF-Connecting-IP': `30.0.${i >> 8}.${i & 255}` }); socks2.push(c); accepted++; } catch { /* denied */ } }
    note('P4f', accepted <= 60, `with spoofable IP header one machine opened ${accepted}/100 WS connections (per-IP caps 60/min, 30 concurrent are bypassed)`);
    socks2.forEach((c) => c.close());
    await srv.stop();
  } catch (e) { console.log('SCRIPT ERROR', e); await srv.stop(); }
  const bad = L.results.filter((r) => !r.cond);
  console.log(`\nsec-pw done: ${L.results.length} checks, ${bad.length} BROKEN`); bad.forEach((b) => console.log('  BROKEN: ' + b.tag + ' ' + b.text));
  process.exit(0);
})();
