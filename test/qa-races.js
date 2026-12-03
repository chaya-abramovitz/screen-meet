'use strict';
// Host persistence and concurrency/race checks.
const L = require('./qa-lib');
const { ok, note, sleep } = L;

(async () => {
  const srv = await L.startServer({});
  const all = [];
  const reg = (c) => { all.push(c); return c; };
  try {
    console.log('H1. host refresh with guests present (approval on)');
    const room = await L.newRoom({ requireApproval: true });
    let host = reg(await L.joinAdmin(room));
    const g1 = reg(await L.joinAdmitted(room, host, 'G1'));
    const g2 = reg(await L.joinAdmitted(room, host, 'G2'));
    await sleep(100);
    const hostId = host.clientId;
    host.close(); await sleep(200);
    ok(g1.last('state').adminOnline === false, 'guests see adminOnline=false when host drops');
    const w = reg(await L.join(room, 'W1')); const wm = await w.wait((m) => m.type === 'waiting');
    ok(wm && wm.adminOnline === false, 'waiting guest told host is not here');
    host = reg(new L.Client('Host', hostId)); await host.open(); host.hello(room, { adminToken: room.adminToken });
    await host.wait((m) => m.type === 'welcome');
    await sleep(200);
    const st = L.lastState(host);
    ok(st.participants.find((p) => p.isAdmin) && st.participants.find((p) => p.isAdmin).presenter, 'host refreshed keeps admin + presenter place');
    ok(st.waiting.length === 1 && st.waiting[0].name === 'W1', 'waiting guest visible to returning host');
    ok(w.last('waiting').adminOnline === true, 'waiting guest told host is back');
    ok(G(g1).adminOnline === true, 'guests see adminOnline=true');
    function G(c) { return c.last('state'); }

    console.log('H2. host on second device (new clientId, same token) while first connected');
    const dev1 = host;
    const dev2 = reg(await L.join(room, 'Host', { adminToken: room.adminToken }));
    await dev2.wait((m) => m.type === 'welcome');
    ok(!!(await dev1.wait((m) => m.type === 'replaced'))); ok((await dev1.waitClosed()) === 4002, 'device 1 gets replaced + close 4002');
    await sleep(200);
    const s2 = L.lastState(dev2);
    ok(s2.waiting.length === 1, 'waiting guest survives host device change');
    ok(s2.participants.filter((p) => p.isAdmin).length === 1, 'exactly one admin');
    note('dev2 admin presenter=' + s2.participants.find((p) => p.isAdmin).presenter + ' slotsUsed=' + s2.room.slotsUsed);
    ok(w.last('waiting').adminOnline === true, 'waiting guest ends with adminOnline=true');
    ok(w.msgs.filter((m) => m.type === 'waiting').some((m) => m.adminOnline === false) , 'transient adminOnline=false flicker was broadcast to waiting guests during device switch');
    // ping-pong: dev1 reload kicks dev2
    const dev1b = reg(new L.Client('Host', dev1.clientId)); await dev1b.open(); dev1b.hello(room, { adminToken: room.adminToken });
    await dev1b.wait((m) => m.type === 'welcome');
    ok(!!(await dev2.wait((m) => m.type === 'replaced')), 'host devices kick each other (last wins)');

    console.log('R1. second tab of an admitted guest (same clientId, no ticket) kicks the first BEFORE approval');
    const hostC = dev1b;
    const tab1 = g1; // admitted, presenter? check
    const tab1Pres = L.lastState(hostC).participants.find((p) => p.name === 'G1');
    note('G1 presenter=' + tab1Pres.presenter);
    const tab2 = reg(new L.Client('G1', g1.clientId)); await tab2.open(); tab2.hello(room, {});
    const t2 = await tab2.wait((m) => m.type === 'waiting');
    const rep = await tab1.wait((m) => m.type === 'replaced');
    ok(!!t2 && !!rep, 'BUG-B: new tab (no ticket) went to waiting AND the already-admitted tab was replaced/closed');
    await sleep(200);
    const s3 = L.lastState(hostC);
    ok(!s3.participants.find((p) => p.name === 'G1'), 'G1 no longer in the meeting; must be approved again');
    // deny -> user stranded
    const wid = s3.waiting.find((x) => x.name === 'G1').id;
    hostC.send({ type: 'deny', id: wid }); await tab2.wait((m) => m.type === 'denied');

    console.log('R2. two admits, admit+kick, kick/deny races');
    const room2 = await L.newRoom({ requireApproval: true });
    const h = reg(await L.joinAdmin(room2));
    const a = reg(await L.join(room2, 'A')); await a.wait((m) => m.type === 'waiting');
    const sA = await h.wait((m) => m.type === 'state' && m.waiting && m.waiting.length === 1);
    const aid = sA.waiting[0].id;
    h.send({ type: 'admit', id: aid }); h.send({ type: 'admit', id: aid }); h.send({ type: 'kick', id: aid }); h.send({ type: 'admit', id: aid });
    await sleep(300);
    ok(a.msgs.filter((m) => m.type === 'welcome').length === 1, 'double admit gives one welcome');
    ok(a.has((m) => m.type === 'kicked'), 'kick after admit works');
    ok(L.lastState(h).participants.length === 1 && L.lastState(h).waiting.length === 0, 'state consistent after races');
    a.msgs.length = 0; a.send({ type: 'status', sharing: true }); a.send({ type: 'request-share' }); a.send({ type: 'signal', to: 'x' });
    await sleep(150); ok(a.msgs.length === 0, 'messages after kick produce nothing');
    ok((L.lastState(h).requests || []).length === 0, 'no stale request from kicked member');

    console.log('R3. leave then immediate rejoin with same clientId (ticket) / kicked ticket revoked');
    const b = reg(await L.joinAdmitted(room2, h, 'B'));
    const tk = b.last('welcome').ticket;
    b.send({ type: 'leave' }); b.close();
    const b2 = reg(new L.Client('B', b.clientId)); await b2.open(); b2.hello(room2, { ticket: tk });
    ok(!!(await b2.wait((m) => m.type === 'welcome')), 'leave+rejoin with ticket works');
    await sleep(100);
    ok(L.lastState(h).participants.filter((p) => p.name === 'B').length === 1, 'exactly one B');
    const bid = L.lastState(h).participants.find((p) => p.name === 'B').id;
    h.send({ type: 'kick', id: bid }); await sleep(100);
    const b3 = reg(new L.Client('B', b.clientId)); await b3.open(); b3.hello(room2, { ticket: tk });
    ok(!!(await b3.wait((m) => m.type === 'waiting')), 'kicked member ticket was revoked (goes to waiting)');

    console.log('R4. duplicate hello / hello twice / same clientId in two connections');
    const d = reg(await L.join(room2, 'D')); d.hello(room2, {}); d.hello(room2, {});
    await sleep(200);
    ok(L.lastState(h).waiting.filter((x) => x.name.startsWith('D')).length === 1, 'duplicate hello on one socket ignored');
    const d2 = reg(new L.Client('D', d.clientId)); await d2.open(); d2.hello(room2, {});
    await sleep(200);
    ok(d.has((m) => m.type === 'replaced'), 'same clientId second connection replaces waiting one');
    ok(L.lastState(h).waiting.filter((x) => x.name.startsWith('D')).length === 1, 'still one D waiting');

    console.log('R5. end races');
    const room3 = await L.newRoom({ requireApproval: false, password: 'secret1' });
    const h3 = reg(await L.joinAdmin(room3));
    const x = reg(await L.join(room3, 'X', { password: 'secret1' })); // scrypt in flight
    h3.send({ type: 'end' });
    const xe = await x.wait((m) => m.type === 'error' || m.type === 'ended' || m.type === 'welcome', 2500);
    note('hello in password verification when meeting ended -> ' + JSON.stringify(xe));
    ok(xe && (xe.type === 'error' && xe.code === 'no-room' || xe.type === 'welcome'), 'handled');
    await sleep(300);
    ok((await L.api('GET', '/api/rooms/' + room3.roomId)).status === 404, 'room gone');
    // admin action racing end
    const room4 = await L.newRoom({ requireApproval: true });
    const h4 = reg(await L.joinAdmin(room4));
    const y = reg(await L.join(room4, 'Y')); const sy = await h4.wait((m) => m.type === 'state' && m.waiting && m.waiting.length === 1);
    h4.send({ type: 'end' }); h4.send({ type: 'admit', id: sy.waiting[0].id }); h4.send({ type: 'settings', title: 'zzz' }); h4.send({ type: 'end' });
    await sleep(300);
    ok(y.has((m) => m.type === 'ended') && !y.has((m) => m.type === 'welcome'), 'admit after end does nothing');
    // settings(password) in flight then end
    const room5 = await L.newRoom({ requireApproval: false });
    const h5 = reg(await L.joinAdmin(room5));
    h5.send({ type: 'settings', password: 'hello123' }); h5.send({ type: 'end' });
    await sleep(500);
    ok(!srv.exited, 'server alive after settings+end race');

    console.log('R6. kick/lock/block during password verification of a joiner');
    const room6 = await L.newRoom({ requireApproval: false, password: 'secret1' });
    const h6 = reg(await L.joinAdmin(room6));
    const z = reg(new L.Client('Z')); await z.open();
    z.hello(room6, { password: 'secret1' });
    h6.send({ type: 'settings', locked: true }); // arrives while scrypt pending (same tick order)
    const zr = await z.wait((m) => m.type === 'welcome' || m.type === 'error', 2500);
    note('joiner verifying password while host locks the room -> ' + JSON.stringify(zr && (zr.type + ':' + (zr.code || ''))));
    ok(zr && zr.type === 'welcome', 'BUG-G(low): locked/blocked state is not re-checked after the async password verification (joiner got in)');

    console.log('R7. set-presenter racing presenter disconnect');
    const room7 = await L.newRoom({ requireApproval: false });
    const h7 = reg(await L.joinAdmin(room7));
    const p1 = reg(await L.join(room7, 'P1')); await p1.wait((m) => m.type === 'welcome');
    const p2 = reg(await L.join(room7, 'P2')); await p2.wait((m) => m.type === 'welcome');
    await sleep(100);
    const p2id = L.lastState(h7).participants.find((p) => p.name === 'P2').id;
    p1.close(); h7.send({ type: 'set-presenter', id: p2id, value: true });
    await sleep(300);
    note('after P1 drop + grant P2: ' + JSON.stringify(L.lastState(h7).participants.map((p) => [p.name, p.presenter])) + ' slotsUsed=' + L.lastState(h7).room.slotsUsed);
    // signal to someone who just left
    p2.send({ type: 'signal', to: 'doesnotexist', dir: 'send', kind: 'offer', sid: 'abcdef12', data: { type: 'offer', sdp: 'x' } });
    await sleep(100); ok(!srv.exited, 'signal to unknown member harmless');

    console.log('R8. kick of a presenter vs ghost / room persistence');
    const room8 = await L.newRoom({ requireApproval: false });
    const h8 = reg(await L.joinAdmin(room8)); h8.close(); await sleep(200);
    ok((await L.api('GET', '/api/rooms/' + room8.roomId)).status === 200, 'room persists with nobody in it');
    ok(!srv.exited, 'server alive');
  } catch (e) { console.error('EXC', e); ok(false, 'exception ' + e.message); }
  finally { all.forEach((c) => c.close()); srv.kill(); }
  L.done(); process.exit(L.failures ? 1 : 0);
})();
