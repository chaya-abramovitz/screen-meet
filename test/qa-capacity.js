'use strict';
// Capacity, waiting room cap, presenter assignment with many people, grace timer (waits ~62s).
const L = require('./qa-lib');
const { ok, note, sleep } = L;

(async () => {
  const srv = await L.startServer({ MAX_PARTICIPANTS: '6' });
  const all = [];
  try {
    console.log('A. fill room (no approval), max 6');
    const room = await L.newRoom({ requireApproval: false });
    const host = await L.joinAdmin(room); all.push(host);
    const g = [];
    for (let i = 1; i <= 5; i++) { const c = await L.join(room, 'G' + i); await c.wait((m) => m.type === 'welcome'); g.push(c); all.push(c); }
    await sleep(200);
    let st = L.lastState(host);
    ok(st.participants.length === 6, '6 members', st.participants.length);
    const pres = st.participants.filter((p) => p.presenter).map((p) => p.name);
    ok(pres.length === 2 && pres.includes('Host') && pres.includes('G1'), 'first two admitted are presenters (Host,G1)', pres);
    ok(st.room.slotsUsed === 2, 'slotsUsed=2');
    const g6 = await L.join(room, 'G6'); all.push(g6);
    const e = await g6.wait((m) => m.type === 'error');
    ok(e && e.code === 'full', "7th guest gets 'full' error", e);
    const admin2 = await L.join(room, 'HostDevice2', { adminToken: room.adminToken });
    all.push(admin2);
    // the same-token connection replaces the first admin, so size stays 6 - test bypass differently below
    await sleep(200);
    ok(host.has((m) => m.type === 'replaced'), 'first admin device told replaced by 2nd device');
    st = L.lastState(admin2);
    const hostDev2 = st.participants.find((p) => p.isAdmin);
    note('host device2 presenter=' + hostDev2.presenter + ' slotsUsed=' + st.room.slotsUsed + ' visible presenters=' + st.participants.filter((p) => p.presenter).length);
    ok(hostDev2.presenter === false && st.room.slotsUsed === 2 && st.participants.filter((p) => p.presenter).length === 1,
      'BUG-A: 2nd host device is not presenter and a ghost slot (old clientId) is counted in slotsUsed though only 1 visible presenter');
    admin2.send({ type: 'set-presenter', id: hostDev2.id, value: true });
    const lim = await admin2.wait((m) => m.type === 'error' && m.code === 'presenter-limit');
    ok(!!lim, "host cannot grant self a place for up to 60s ('presenter-limit' from an invisible ghost slot)");
    // host on device 2 asks to share
    admin2.send({ type: 'request-share' });
    await sleep(200);
    ok(!L.lastState(admin2).requests.length, 'admin request-share is silently ignored (button useless for host)');

    console.log('B. admin bypass of capacity (admin disconnected, room fills, admin returns)');
    const room2 = await L.newRoom({ requireApproval: false });
    const h2 = await L.joinAdmin(room2); all.push(h2);
    const hid = h2.clientId; h2.close(); await sleep(150);
    const gg = [];
    for (let i = 1; i <= 6; i++) { const c = await L.join(room2, 'X' + i); gg.push(c); all.push(c); }
    await sleep(300);
    ok(gg.filter((c) => c.has((m) => m.type === 'welcome')).length === 6, '6 guests fill room while host away');
    const h2b = await L.joinAdmin(room2, 'Host', hid); all.push(h2b);
    await sleep(200);
    st = L.lastState(h2b);
    ok(st.participants.length === 7, 'admin bypasses capacity (7 members, max 6)', st.participants.length);
    const hp = st.participants.find((p) => p.isAdmin);
    note('returning host presenter=' + hp.presenter + ' presenters=' + st.participants.filter((p) => p.presenter).map((p) => p.name));
    // now an existing guest refreshes while room is over capacity
    const x3 = gg[2]; x3.close(); await sleep(100);
    // 7 -> 6 members; X3 refresh w/o ticket is allowed (6>=6 -> full!)
    const x3b = new L.Client('X3', x3.clientId); await x3b.open(); x3b.hello(room2, { ticket: x3.last('welcome').ticket }); all.push(x3b);
    const r = await x3b.wait((m) => m.type === 'welcome' || m.type === 'error');
    note('guest refresh with ticket at 6/6 after old conn dropped: ' + JSON.stringify(r));
    // over-capacity refresh: old conn still connected when new hello arrives
    const x4 = gg[3]; const t4 = x4.last('welcome').ticket;
    const x4b = new L.Client('X4', x4.clientId); await x4b.open(); x4b.hello(room2, { ticket: t4 }); all.push(x4b);
    const r4 = await x4b.wait((m) => m.type === 'welcome' || m.type === 'error');
    note('guest refresh while old conn alive: ' + JSON.stringify(r4 && (r4.type + ':' + (r4.code || ''))));

    console.log('C. waiting room cap 20, and admit when full');
    const room3 = await L.newRoom({ requireApproval: true });
    const h3 = await L.joinAdmin(room3); all.push(h3);
    const ws = [];
    for (let i = 1; i <= 21; i++) { const c = await L.join(room3, 'W' + i); ws.push(c); all.push(c); }
    await sleep(500);
    const waitingOk = ws.filter((c) => c.has((m) => m.type === 'waiting')).length;
    const fulls = ws.filter((c) => c.has((m) => m.type === 'error' && m.code === 'full')).length;
    ok(waitingOk === 20 && fulls === 1, '20 waiting, 21st gets full', { waitingOk, fulls });
    st = L.lastState(h3);
    ok(st.waiting.length === 20, 'admin sees 20 waiting');
    // admit up to capacity 6 (host + 5)
    for (let i = 0; i < 5; i++) h3.send({ type: 'admit', id: st.waiting[i].id });
    await sleep(300);
    st = L.lastState(h3);
    ok(st.participants.length === 6 && st.waiting.length === 15, '5 admitted, 15 still waiting');
    h3.msgs.length = 0;
    h3.send({ type: 'admit', id: st.waiting[0].id });
    const w = await h3.wait((m) => m.type === 'error');
    ok(w && w.code === 'full' && w.soft, "admit when full -> soft 'full' warning to admin");
    const stuck = ws.find((c) => c.has((m) => m.type === 'waiting') && !c.has((m) => m.type === 'welcome'));
    note('waiting guest gets no message when admit fails because full (silent)');
    // a member leaves, host admits the next
    const leaver = ws.find((c) => c.has((m) => m.type === 'welcome'));
    leaver.send({ type: 'leave' }); await sleep(200);
    st = L.lastState(h3);
    ok(st.participants.length === 5, 'leaver gone');
    h3.send({ type: 'admit', id: st.waiting[0].id }); await sleep(200);
    ok(L.lastState(h3).participants.length === 6, 'admit works once there is room');

    console.log('D. presenter places with many people, who gets freed places');
    const room4 = await L.newRoom({ requireApproval: false });
    const h4 = await L.joinAdmin(room4); all.push(h4);
    const p = [];
    for (let i = 1; i <= 4; i++) { const c = await L.join(room4, 'P' + i); await c.wait((m) => m.type === 'welcome'); p.push(c); all.push(c); }
    await sleep(200);
    // P1 is presenter (with Host). P2 requests.
    p[1].send({ type: 'request-share' }); await sleep(150);
    st = L.lastState(h4);
    ok(st.requests.length === 1 && st.requests[0].name === 'P2', 'P2 request visible to admin');
    ok(!L.lastState(p[1]).requests && !L.lastState(p[1]).waiting, 'non-admin state has no waiting/requests');
    // P1 leaves explicitly: slot freed immediately
    p[0].send({ type: 'leave' }); await sleep(200);
    st = L.lastState(h4);
    ok(st.room.slotsUsed === 1, 'explicit leave frees the place immediately', st.room.slotsUsed);
    ok(st.requests.length === 1, 'P2 still requesting (place not auto-granted to requester)');
    // a NEW joiner grabs the free place automatically although P2 asked first
    const late = await L.join(room4, 'Late'); await late.wait((m) => m.type === 'welcome'); all.push(late);
    await sleep(200);
    st = L.lastState(h4);
    ok(st.participants.find((q) => q.name === 'Late').presenter, 'BUG-D: newcomer auto-gets freed place ahead of the person who asked (autoPresenter)');
    // revoke then refresh regains
    const pl = st.participants.find((q) => q.name === 'Late');
    h4.send({ type: 'set-presenter', id: pl.id, value: false }); await sleep(150);
    ok(L.lastState(h4).room.slotsUsed === 1, 'revoked');
    const ticket = late.last('welcome').ticket; late.close(); await sleep(150);
    const late2 = new L.Client('Late', late.clientId); await late2.open(); late2.hello(room4, { ticket }); all.push(late2);
    await late2.wait((m) => m.type === 'welcome'); await sleep(200);
    ok(L.lastState(h4).participants.find((q) => q.name === 'Late').presenter, 'BUG-E: revoked presenter regains the place simply by refreshing (free slot -> autoPresenter)');
    // status after revoke -> forbidden warn
    const pl2 = L.lastState(h4).participants.find((q) => q.name === 'Late');
    h4.send({ type: 'set-presenter', id: pl2.id, value: false }); await late2.wait((m) => m.type === 'presenter-revoked');
    late2.msgs.length = 0; late2.send({ type: 'status', sharing: false, mic: false });
    const fb = await late2.wait((m) => m.type === 'error' && m.code === 'forbidden');
    ok(!!fb, 'BUG-F: client sends status after revoke -> server answers soft forbidden -> client toasts "That action is not allowed."');
    // set-presenter without value revokes
    h4.send({ type: 'set-presenter', id: L.lastState(h4).participants.find((q) => q.name === 'P3').id });
    await sleep(150);
    note('set-presenter w/o value revokes P3 presenter? P3 presenter=' + L.lastState(h4).participants.find((q) => q.name === 'P3').presenter);

    console.log('E. grace timer: presenter drops (no leave) -> slot kept ~60s, then freed');
    const room5 = await L.newRoom({ requireApproval: false });
    const h5 = await L.joinAdmin(room5); all.push(h5);
    const a = await L.join(room5, 'A'); await a.wait((m) => m.type === 'welcome'); all.push(a);
    const b = await L.join(room5, 'B'); await b.wait((m) => m.type === 'welcome'); all.push(b);
    await sleep(200);
    a.close(); await sleep(300);
    st = L.lastState(h5);
    ok(st.room.slotsUsed === 2 && st.participants.filter((q) => q.presenter).length === 1, 'dropped presenter holds an invisible slot (slotsUsed=2, visible=1)');
    h5.send({ type: 'set-presenter', id: st.participants.find((q) => q.name === 'B').id, value: true });
    const lim5 = await h5.wait((m) => m.type === 'error' && m.code === 'presenter-limit');
    ok(!!lim5, 'host cannot grant B during grace (ghost slot)');
    console.log('   ... waiting 62s for grace expiry');
    await sleep(62000);
    st = L.lastState(h5);
    ok(st.room.slotsUsed === 1, 'after 60s slot freed and state broadcast', st.room.slotsUsed);
    h5.send({ type: 'set-presenter', id: st.participants.find((q) => q.name === 'B').id, value: true }); await sleep(150);
    ok(L.lastState(h5).participants.find((q) => q.name === 'B').presenter, 're-grant works after expiry');
    // grace + return within 60s
    const c = await L.join(room5, 'C'); await c.wait((m) => m.type === 'welcome'); all.push(c);
    h5.send({ type: 'set-presenter', id: L.lastState(h5).participants.find((q) => q.name === 'C').id, value: false });
    const t = c.last('welcome').ticket; c.close(); await sleep(200);
    ok(srv.exited === false, 'server alive');
  } catch (e) { console.error('EXC', e); L.ok(false, 'exception ' + e.message); }
  finally { all.forEach((c) => c.close()); srv.kill(); }
  L.done(); process.exit(L.failures ? 1 : 0);
})();
