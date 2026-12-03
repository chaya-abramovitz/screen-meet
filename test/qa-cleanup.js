'use strict';
// Resource cleanup: ticket cap exhaustion, MAX_ROOMS, idle room sweep (takes ~2 min).
const L = require('./qa-lib');
const { ok, note, sleep } = L;

(async () => {
  let srv = await L.startServer({ MAX_PARTICIPANTS: '30', MAX_ROOMS: '3' });
  const all = []; const reg = (c) => { all.push(c); return c; };
  try {
    console.log('C1. tickets: every admit mints a new ticket, none are revoked; cap 500 per room');
    const room = await L.newRoom({ requireApproval: true });
    const host = reg(await L.joinAdmin(room));
    const g = reg(await L.joinAdmitted(room, host, 'G'));
    let tk = g.last('welcome').ticket; const gid = g.clientId; g.close();
    let nulls = 0, i;
    for (i = 0; i < 520; i++) {
      const c = reg(new L.Client('G', gid)); await c.open(); c.hello(room, { ticket: tk });
      const w = await c.wait((m) => m.type === 'welcome' || m.type === 'error', 1500);
      if (!w || w.type !== 'welcome') { note('reconnect ' + i + ' failed: ' + JSON.stringify(w)); break; }
      if (w.ticket) tk = w.ticket; else nulls++;
      c.close(); await sleep(5);
    }
    note('reconnects done=' + i + ' welcomes without ticket=' + nulls);
    const h2 = reg(await L.joinAdmitted(room, host, 'Fresh'));
    ok(!!h2.last('welcome').ticket, 'BUG-L: a brand-new guest still receives a ticket after 500 tickets were minted by one flapping client', h2.last('welcome').ticket);

    console.log('C2. MAX_ROOMS=3 (unjoined rooms linger until idle sweep)');
    let r4;
    for (let k = 0; k < 3; k++) r4 = await L.api('POST', '/api/rooms', {});
    note('rooms created so far: 1 + 3 => last status ' + r4.status + ' (cap 3 reached; attackers using many IPs/ rate 10 per IP per hour can park rooms for ROOM_IDLE_HOURS)');
  } catch (e) { console.error('EXC', e); ok(false, 'exception ' + e.message); }
  finally { all.forEach((c) => c.close()); srv.kill(); }
  await sleep(500);

  srv = await L.startServer({ ROOM_IDLE_HOURS: '0.0003' }); // ~1.08 s
  const all2 = [];
  try {
    console.log('C3. idle sweep (interval 60 s): wait up to ~125 s');
    const a = await L.newRoom({}); // never joined
    const b = await L.newRoom({ requireApproval: false });
    const hb = await L.joinAdmin(b); all2.push(hb);
    const c = await L.newRoom({ requireApproval: false });
    const hc = await L.joinAdmin(c); hc.close();
    const d = await L.newRoom({ requireApproval: true });
    const hd = await L.joinAdmin(d); const wd = await L.join(d, 'Waiter'); all2.push(wd); await wd.wait((m) => m.type === 'waiting'); hd.close();
    const t0 = Date.now();
    let gone = {};
    while (Date.now() - t0 < 125000) {
      await sleep(5000);
      for (const [k, r] of Object.entries({ a, b, c, d })) if (!gone[k] && (await L.api('GET', '/api/rooms/' + r.roomId)).status === 404) gone[k] = Math.round((Date.now() - t0) / 1000);
      if (gone.a && gone.c) break;
    }
    console.log('     removed (seconds): ' + JSON.stringify(gone));
    ok(gone.a && gone.c, 'unjoined and abandoned rooms are swept');
    ok(!gone.b, 'room with a member is kept');
    ok(!gone.d, 'room with only a waiting guest (no host) is never swept while that socket lives');
  } catch (e) { console.error('EXC', e); ok(false, 'exception ' + e.message); }
  finally { all2.forEach((c) => c.close()); srv.kill(); }
  L.done(); process.exit(L.failures ? 1 : 0);
})();
