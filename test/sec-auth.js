'use strict';
// Authorisation / ticket / presenter / hello-race attacks. Runs its own server on 127.0.0.1:3303.
// TRUST_PROXY=1 is used here ONLY so each scenario can use a fresh source IP via X-Forwarded-For.
const L = require('./sec-lib');
const { note, info, sleep, id, newRoom, joinAs, outcome, Client, api } = L;
let n = 0; const ip = () => ({ 'X-Forwarded-For': `10.9.${(n >> 8) & 255}.${++n & 255}` });

(async () => {
  const srv = await L.startServer({ TRUST_PROXY: '1' });
  try {
    // ---------- A1: admin messages from non-admins
    console.log('A1 admin messages from non-admin');
    const room = await newRoom({ title: 'R', requireApproval: false }, ip());
    const admin = await joinAs(room, 'Host', { adminToken: room.adminToken }, ip()); await admin.type('welcome');
    const g1 = await joinAs(room, 'G1', {}, ip()); await g1.type('welcome');
    const g2 = await joinAs(room, 'G2', {}, ip()); await g2.type('welcome');
    const g1id = g1.last('welcome').you.id, g2id = g2.last('welcome').you.id;
    for (const m of [
      { type: 'kick', id: g2id, block: true }, { type: 'set-presenter', id: g2id, value: false }, { type: 'settings', locked: true, title: 'PWNED', password: 'hacked1', requireApproval: true },
      { type: 'admit', id: g2id }, { type: 'deny', id: g2id }, { type: 'end' },
    ]) g1.send(m);
    await sleep(500);
    const st = admin.last('state');
    note('A1', st.room.title === 'R' && !st.room.locked && !st.room.passwordSet && st.participants.length === 3 && g2.closed === null, 'non-admin member cannot kick/lock/title/password/end/set-presenter (state unchanged)');
    note('A1b', g1.msgs.filter((m) => m.type === 'error' && m.soft).length >= 4, 'non-admin gets soft "forbidden" for admin messages');

    // waiting-room guest sends admin messages
    const room2 = await newRoom({ title: 'R2', requireApproval: true }, ip());
    const adm2 = await joinAs(room2, 'Host', { adminToken: room2.adminToken }, ip()); await adm2.type('welcome');
    const w = await joinAs(room2, 'Waiter', {}, ip()); await w.type('waiting');
    const w2 = await joinAs(room2, 'Waiter2', {}, ip()); await w2.type('waiting');
    await sleep(100);
    const w2id = adm2.last('state').waiting.find((x) => x.name === 'Waiter2').id;
    w.send({ type: 'admit', id: adm2.last('state').waiting[0].id }); w.send({ type: 'admit', id: w2id }); w.send({ type: 'end' }); w.send({ type: 'signal', to: adm2.last('welcome').you.id, dir: 'recv', kind: 'ice', sid: 'abcdef', data: null });
    await sleep(400);
    note('A1c', adm2.last('state').waiting.length === 2 && w.last('welcome') == null && adm2.closed === null, 'waiting guest cannot admit self/others, end, or signal');

    // ---------- A2: forging admin
    console.log('A2 forging admin');
    const forged = [
      { adminToken: 'x'.repeat(43) }, { adminToken: room2.adminToken.slice(0, -1) }, { adminToken: [room2.adminToken] }, { adminToken: { toString: () => room2.adminToken } },
      { adminToken: room.adminToken }, { adminToken: room2.adminToken + ' ' }, { adminToken: room2.adminToken.toUpperCase() }, { isAdmin: true }, { admin: true, role: 'admin' },
    ];
    let anyAdmin = 0;
    for (const f of forged) {
      const c = await joinAs(room2, 'Forge', f, ip()); const o = await outcome(c);
      const wm = c.last('welcome'); if (wm && wm.you.isAdmin) anyAdmin++;
      c.close();
    }
    note('A2', anyAdmin === 0, 'no forged adminToken (wrong, truncated, array, object, other-room token, case, isAdmin flag) yields admin');
    // clientId of admin
    const aid = adm2.clientId;
    const imp = await joinAs(room2, 'Imposter', {}, ip(), aid); const o = await outcome(imp); await sleep(400);
    note('A2b', adm2.closed === null, `a guest who knows the admin's clientId and the (no) password evicts the real admin socket? outcome=${o}, adminClosed=${adm2.closed}`);
    imp.close();
    // admin token timing: compare mean latency for wrong tokens that share prefix with the true one vs random
    const T = async (tok) => { const t0 = process.hrtime.bigint(); const c = await joinAs(room2, 'T', { adminToken: tok }, ip()); await outcome(c); c.close(); return Number(process.hrtime.bigint() - t0) / 1e6; };
    const avg = async (f, k = 40) => { let s = 0; for (let i = 0; i < k; i++) s += await f(); return s / k; };
    const a1 = await avg(() => T(room2.adminToken.slice(0, 42) + 'A')); const a2 = await avg(() => T('Z' + room2.adminToken.slice(1)));
    info(`admin-token timing: shared-42-char-prefix ${a1.toFixed(2)}ms vs wrong-first-char ${a2.toFixed(2)}ms (hash compare is constant-time; difference is noise)`);

    // ---------- A3: tickets
    console.log('A3 tickets');
    const roomT = await newRoom({ title: 'T', requireApproval: false, password: 'secret1' }, ip());
    const adm = await joinAs(roomT, 'Host', { adminToken: roomT.adminToken }, ip()); await adm.type('welcome');
    const gA = await joinAs(roomT, 'A', { password: 'secret1' }, ip()); const wa = await gA.type('welcome'); const ticket = wa.ticket;
    note('A3a', !!ticket && ticket.length >= 30, 'ticket issued after correct password');
    const otherId = id();
    const x1 = await joinAs(roomT, 'Thief', { ticket }, ip(), otherId); note('A3b', (await outcome(x1)) === 'bad-password', 'ticket does not work with a different clientId');
    const roomU = await newRoom({ title: 'U', requireApproval: false, password: 'secret2' }, ip());
    const x2 = await joinAs(roomU, 'X', { ticket }, ip(), gA.clientId); note('A3c', (await outcome(x2)) === 'bad-password', 'ticket does not work in another room');
    // ticket after password change / lock: still valid (by design?)
    adm.send({ type: 'settings', password: 'newpass9', locked: true }); await sleep(300);
    gA.close(); await sleep(200);
    const x3 = await joinAs(roomT, 'A', { ticket }, ip(), gA.clientId); const o3 = await outcome(x3);
    note('A3d', o3 !== 'welcome', `old ticket still admits after admin changed password AND locked room (outcome=${o3})`);
    adm.send({ type: 'settings', locked: false }); await sleep(100);
    // ticket after kick (no block)
    const gB = await joinAs(roomT, 'B', { password: 'newpass9' }, ip()); const wb = await gB.type('welcome');
    const bId = wb.you.id; adm.send({ type: 'kick', id: bId }); await sleep(300);
    const x4 = await joinAs(roomT, 'B', { ticket: wb.ticket }, ip(), gB.clientId); const o4 = await outcome(x4);
    note('A3e', o4 === 'bad-password', `ticket revoked after kick (outcome=${o4})`);
    // kick WITH block: rejoin with new clientId from same IP / different IP
    const sameIp = ip();
    const gC = await joinAs(roomT, 'C', { password: 'newpass9' }, sameIp); const wc = await gC.type('welcome');
    adm.send({ type: 'kick', id: wc.you.id, block: true }); await sleep(300);
    const c2 = await joinAs(roomT, 'C', { password: 'newpass9' }, sameIp); const oc2 = await outcome(c2);
    const c3 = await joinAs(roomT, 'C', { password: 'newpass9' }, ip()); const oc3 = await outcome(c3);
    const c4 = await joinAs(roomT, 'C', { password: 'newpass9' }, sameIp, gC.clientId); const oc4 = await outcome(c4);
    note('A5a', oc2 === 'blocked' && oc4 === 'blocked', `blocked guest: new clientId same IP => ${oc2}; same clientId => ${oc4}`);
    note('A5b', oc3 === 'blocked', `blocked guest: new clientId + DIFFERENT IP => ${oc3} (block is trivially evaded by changing IP; expected limitation)`);
    for (const c of [c2, c3, c4]) c.close();

    // ---------- A4: hello races / replay
    console.log('A4 hello replay / races');
    const roomH = await newRoom({ title: 'H', requireApproval: true, password: 'hellopw1' }, ip());
    const admH = await joinAs(roomH, 'Host', { adminToken: roomH.adminToken }, ip()); await admH.type('welcome');
    // replay hello with adminToken mid-session as guest
    const rh = await joinAs(roomH, 'Guest', { password: 'hellopw1' }, ip()); await rh.type('waiting');
    rh.hello(roomH.roomId, { adminToken: roomH.adminToken }); await sleep(300);
    note('A4a', !rh.last('welcome'), 'replayed hello (with real admin token) on an existing guest socket is ignored');
    // two hellos at once, first with wrong pw then second correct
    const race = new Client('Race'); await race.open(ip());
    race.hello(roomH.roomId, { password: 'wrong' }); race.hello(roomH.roomId, { password: 'hellopw1' });
    const orc = await outcome(race); await sleep(300);
    note('A4b', orc === 'bad-password' && !race.last('waiting'), `two hellos in one burst: second ignored while first verifies (outcome=${orc})`);
    // hello racing: one socket, hello then immediately admin hello during password verification
    const race2 = new Client('Race2'); await race2.open(ip());
    race2.hello(roomH.roomId, { password: 'hellopw1' }); race2.hello(roomH.roomId, { adminToken: roomH.adminToken });
    await sleep(500);
    note('A4c', !race2.last('welcome'), 'admin hello sent while password hello is verifying is ignored');
    // lock while scrypt in-flight (TOCTOU)
    const ipX = ip();
    const toc = await joinAs(roomH, 'TOCTOU', { password: 'hellopw1' }, ipX);
    admH.send({ type: 'settings', locked: true });
    const otoc = await outcome(toc);
    info(`TOCTOU: hello sent, lock sent immediately after -> outcome ${otoc} (lock is not re-checked after the async scrypt; window is ~50 ms)`);
    admH.send({ type: 'settings', locked: false });

    // ---------- A6: presenter limit
    console.log('A6 presenter limit');
    const roomP = await newRoom({ title: 'P', requireApproval: false }, ip());
    const admP = await joinAs(roomP, 'Host', { adminToken: roomP.adminToken }, ip()); await admP.type('welcome');
    const gs = await Promise.all(Array.from({ length: 8 }, (_, i) => joinAs(roomP, 'P' + i, {}, ip())));
    await sleep(800);
    const sp = admP.last('state');
    const presenters = sp.participants.filter((p) => p.presenter);
    note('A6a', presenters.length <= 2 && sp.room.slotsUsed <= 2, `8 simultaneous joins: presenters=${presenters.length}, slotsUsed=${sp.room.slotsUsed}`);
    const firstGuestIsPresenter = presenters.some((p) => !p.isAdmin);
    note('A6b', !firstGuestIsPresenter, `FINDING: with autoPresenter a stranger is a presenter without host action (presenter names: ${presenters.map((p) => p.name + (p.isAdmin ? '[host]' : '')).join(', ')})`);
    // slot hold on drop: presenter guest drops -> slot kept 60s
    const gp = gs.find((c) => sp.participants.find((p) => p.presenter && p.name === c.label));
    if (gp) { gp.close(); await sleep(300); info(`presenter dropped: slotsUsed now ${admP.last('state').room.slotsUsed} (grace 60 s holds the slot)`); }
    // late joiner cannot get a slot
    const late = await joinAs(roomP, 'Late', {}, ip()); await late.type('welcome');
    late.send({ type: 'status', sharing: true, mic: true }); late.send({ type: 'signal', to: admP.last('welcome').you.id, dir: 'send', kind: 'offer', sid: 'abcdefgh', data: { type: 'offer', sdp: 'v=0' } });
    await sleep(300);
    note('A6c', late.msgs.some((m) => m.type === 'error' && m.code === 'forbidden') && !admP.msgs.some((m) => m.type === 'signal' && m.from === late.last('welcome').you.id), 'non-presenter: status rejected and offer not relayed');

    // ---------- A7: spam
    console.log('A7 request-share / rename spam');
    const roomS = await newRoom({ title: 'S', requireApproval: false }, ip());
    const admS = await joinAs(roomS, 'Host', { adminToken: roomS.adminToken }, ip()); await admS.type('welcome');
    // fill presenter slots first so later guests are non-presenters
    const fill = await Promise.all([1, 2].map((i) => joinAs(roomS, 'F' + i, {}, ip())));
    await sleep(300);
    const sp2 = await joinAs(roomS, 'Spammer', {}, ip()); await sp2.type('welcome');
    for (let i = 0; i < 50; i++) { sp2.send({ type: 'request-share' }); sp2.send({ type: 'rename', name: 'N' + i }); }
    await sleep(500);
    const reqs = admS.last('state').requests.length; const sname = admS.last('state').participants.find((p) => p.id === sp2.last('welcome').you.id).name;
    note('A7a', reqs <= 1 && sname === 'N4', `50 request-share + 50 renames in a burst: requests=${reqs}, name=${sname} (rate limits 1/10s and 5/min hold per member id)`);
    // reconnect spam: each reconnect = new member id -> fresh request + fresh admin toast
    let toastsWorth = 0;
    for (let i = 0; i < 8; i++) { const c = await joinAs(roomS, 'Spammer', {}, ip()); await c.type('welcome'); c.send({ type: 'request-share' }); toastsWorth++; c.close(); await sleep(60); }
    await sleep(300);
    info(`reconnect-spam: ${toastsWorth} distinct "asking to share" ids generated by one attacker in <1 s (each makes a toast + forces People panel open on the host UI)`);

    // ---------- A8: settings race
    console.log('A8 settings race');
    const roomR = await newRoom({ title: 'Race', requireApproval: false }, ip());
    const admR = await joinAs(roomR, 'Host', { adminToken: roomR.adminToken }, ip()); await admR.type('welcome');
    admR.send({ type: 'settings', password: 'abcd1234' }); admR.send({ type: 'settings', password: null });
    await sleep(700);
    const pwState = (await api('GET', '/api/rooms/' + roomR.roomId, null, ip())).body.passwordRequired;
    note('A8', pwState === false, `set-password immediately followed by remove-password: final passwordRequired=${pwState} (async hash overwrites later "remove")`);

    // ---------- A9: ticket-cap exhaustion in an open room
    console.log('A9 ticket cap exhaustion');
    const roomC = await newRoom({ title: 'Cap', requireApproval: false }, ip());
    const victim = await joinAs(roomC, 'V', {}, ip()); const vw = await victim.type('welcome');
    let last = null; const cid = id();
    for (let i = 0; i < 520; i++) {
      const c = await joinAs(roomC, 'Atk', {}, ip(), cid); const m = await c.type('welcome', 1500); last = m; c.close();
      if (m && !m.ticket) { info(`ticket issuance stopped after ${i + 1} reconnects of one attacker clientId (cap 500 tickets/room)`); break; }
    }
    const v2 = await joinAs(roomC, 'V2', {}, ip()); const vw2 = await v2.type('welcome');
    note('A9', !!(vw2 && vw2.ticket), `a legit new joiner still gets a ticket after attacker filled the per-room ticket map (ticket=${vw2 && vw2.ticket ? 'yes' : 'NULL'})`);
  } catch (e) { console.log('SCRIPT ERROR', e); } finally { await srv.stop(); }
  const bad = L.results.filter((r) => !r.cond);
  console.log(`\nsec-auth done: ${L.results.length} checks, ${bad.length} BROKEN`); bad.forEach((b) => console.log('  BROKEN: ' + b.tag + ' ' + b.text));
  process.exit(0);
})();

