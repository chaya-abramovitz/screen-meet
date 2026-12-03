'use strict';
// Settings, names, state correctness.
const L = require('./qa-lib');
const { ok, note, sleep } = L;

(async () => {
  const srv = await L.startServer({ MAX_PARTICIPANTS: '30' });
  const all = []; const reg = (c) => { all.push(c); return c; };
  try {
    console.log('S1. requireApproval toggled off while people wait');
    const room = await L.newRoom({ requireApproval: true });
    const h = reg(await L.joinAdmin(room));
    const w1 = reg(await L.join(room, 'W1')); await w1.wait((m) => m.type === 'waiting');
    h.send({ type: 'settings', requireApproval: false }); await sleep(300);
    ok(L.lastState(h).room.requireApproval === false, 'approval switched off');
    const stuck = L.lastState(h).waiting.length === 1 && !w1.has((m) => m.type === 'welcome');
    ok(!stuck, 'BUG-H: existing waiting people are admitted when approval is switched off (they stay stranded)');
    const w2 = reg(await L.join(room, 'W2')); ok(!!(await w2.wait((m) => m.type === 'welcome')), 'new joiner is admitted now');

    console.log('S2. password set/cleared mid-meeting; tickets; lock + tickets');
    h.send({ type: 'settings', requireApproval: true, password: 'abcd' }); await sleep(400);
    ok(L.lastState(h).room.passwordSet, 'password set');
    const noPw = reg(await L.join(room, 'NoPw')); ok(!!(await noPw.wait((m) => m.type === 'error' && m.code === 'bad-password')), 'new joiner needs password');
    // ticket holder W2 reconnect without password
    const tk = w2.last('welcome').ticket; const w2id = w2.clientId; w2.close(); await sleep(150);
    const w2b = reg(new L.Client('W2', w2id)); await w2b.open(); w2b.hello(room, { ticket: tk });
    ok(!!(await w2b.wait((m) => m.type === 'welcome')), 'ticket holder bypasses new password');
    h.send({ type: 'settings', locked: true }); await sleep(150);
    const tk2 = w2b.last('welcome').ticket; w2b.close(); await sleep(150);
    const w2c = reg(new L.Client('W2', w2id)); await w2c.open(); w2c.hello(room, { ticket: tk2 });
    ok(!!(await w2c.wait((m) => m.type === 'welcome')), 'ticket holder bypasses lock');
    // old ticket still valid after refresh (tickets accumulate)
    const w2d = reg(new L.Client('W2', w2id)); await w2d.open(); w2d.hello(room, { ticket: tk });
    ok(!!(await w2d.wait((m) => m.type === 'welcome')), 'old tickets stay valid (every reconnect mints a new one, none revoked)');
    h.send({ type: 'settings', password: null, locked: false }); await sleep(150);
    ok(L.lastState(h).room.passwordSet === false, 'password cleared with null');
    h.send({ type: 'settings', password: '' }); await sleep(100);

    console.log('S3. invalid settings values');
    const before = JSON.stringify(L.lastState(h).room);
    h.msgs.length = 0;
    h.send({ type: 'settings', locked: 'yes', requireApproval: 1, title: 5, password: 12345 }); await sleep(150);
    note('settings with wrong types -> room ' + JSON.stringify(L.lastState(h).room));
    h.msgs.length = 0;
    h.send({ type: 'settings', locked: true, title: 'NEWTITLE', password: 'ab' }); await sleep(200);
    const err = h.has((m) => m.type === 'error' && m.code === 'bad-password');
    const gotState = h.has((m) => m.type === 'state');
    ok(err && gotState, 'BUG-I: partially applied settings (locked/title) with bad password: error but NO state broadcast', { err, gotState });
    const lk = (await L.api('GET', '/api/rooms/' + room.roomId)).body;
    note('lookup after invalid settings: ' + JSON.stringify(lk));
    h.send({ type: 'settings', locked: false, title: '' }); await sleep(100);
    ok(L.lastState(h).room.title === 'Meeting', 'empty title -> "Meeting"');
    h.send({ type: 'settings', title: '<b>x</b>'.repeat(30) }); await sleep(100);
    note('title with html -> ' + L.lastState(h).room.title.slice(0, 30) + ' len=' + L.lastState(h).room.title.length);
    h.send({ type: 'settings', password: 'x'.repeat(129) }); const e129 = await h.wait((m) => m.type === 'error' && m.code === 'bad-password');
    ok(!!e129, '129-char password refused');
    h.send({ type: 'settings', password: 'x'.repeat(128) }); await sleep(400);
    ok(L.lastState(h).room.passwordSet, '128-char password accepted');
    h.send({ type: 'settings', password: null }); await sleep(100);
    // concurrent password sets: last-sent should win
    h.send({ type: 'settings', password: 'first1' }); h.send({ type: 'settings', password: null }); await sleep(500);
    note('after set(first1) then clear: passwordSet=' + L.lastState(h).room.passwordSet + ' (true => out-of-order async hash resurrected the password)');

    console.log('S4. names');
    const room2 = await L.newRoom({ requireApproval: false });
    const h2 = reg(await L.joinAdmin(room2, 'Host'));
    const names = ['Host', 'host', ' HOST ', '\u202EevilRTL', '\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd', 'a'.repeat(100), '1' + '\u{1F600}'.repeat(20), '', '\u200b\u200b', '<script>x</script>', 'Alice', 'Alice', 'Alice'];
    const cs = [];
    for (const n of names) { const c = reg(new L.Client(n)); await c.open(); c.hello(room2, { name: n }); cs.push(c); }
    await sleep(500);
    const ps = L.lastState(h2).participants.map((p) => p.name);
    console.log('     names => ' + JSON.stringify(ps));
    ok(new Set(ps.map((x) => x.toLowerCase())).size === ps.length, 'all names unique (case-insens)');
    ok(!ps.some((x) => /[â€ª-â€®â¦-â©<>]/.test(x)), 'no bidi override / angle brackets');
    const lone = ps.find((x) => /^1\ud83d/.test(x));
    note('emoji name -> length ' + lone.length + ', ends with lone surrogate: ' + /[\ud800-\udbff]$/.test(lone));
    // rename edge cases
    const al = cs[names.indexOf('Alice')];
    al.send({ type: 'rename', name: 'Alice' }); await sleep(100);
    const aliceNames = L.lastState(h2).participants.map((p) => p.name).filter((n) => /^Alice/.test(n));
    note('rename to same name keeps ' + JSON.stringify(aliceNames));
    for (let i = 0; i < 7; i++) al.send({ type: 'rename', name: 'N' + i });
    await sleep(200);
    note('7 rapid renames -> rate limited silently; final name ' + L.lastState(h2).participants.find((p) => p.id === al.last('welcome').you.id).name);
    // request name staleness
    const bob = reg(await L.join(room2, 'Bob')); await bob.wait((m) => m.type === 'welcome');
    bob.send({ type: 'request-share' }); await sleep(100);
    bob.send({ type: 'rename', name: 'Robert' }); await sleep(100);
    ok(L.lastState(h2).requests.some((r) => r.name === 'Robert'), 'request name follows rename');

    console.log('S5. state consistency admin vs non-admin');
    const sNon = L.lastState(bob), sAdm = L.lastState(h2);
    ok(!('waiting' in sNon) && !('requests' in sNon), 'non-admin state has no waiting/requests');
    ok(JSON.stringify(sNon.participants) === JSON.stringify(sAdm.participants), 'participants identical for both');
    ok(!JSON.stringify(sNon).includes(bob.clientId), 'clientId not leaked in state');
    // request then granted -> request removed; request then member leaves -> removed
    const pid = L.lastState(h2).participants.find((p) => p.name === 'Robert').id;
    h2.send({ type: 'set-presenter', id: pid, value: true }); await sleep(100);
    ok(!L.lastState(h2).requests.some((r) => r.id === pid), 'granted -> request cleared');
    // no way to dismiss a request
    const car = reg(await L.join(room2, 'Carol')); await car.wait((m) => m.type === 'welcome');
    car.send({ type: 'request-share' }); await sleep(100);
    note('requests pending forever unless granted or requester leaves (no dismiss action on server): ' + L.lastState(h2).requests.length);
    // a presenter via autoPresenter at join + request-share ignored
    car.send({ type: 'leave' });
  } catch (e) { console.error('EXC', e); ok(false, 'exception ' + e.message); }
  finally { all.forEach((c) => c.close()); srv.kill(); }
  L.done(); process.exit(L.failures ? 1 : 0);
})();

