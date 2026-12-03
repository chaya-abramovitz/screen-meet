'use strict';
// Protocol robustness: weird payloads must never crash the server; resource limits; rate limit burst.
const L = require('./qa-lib');
const { ok, note, sleep } = L;

(async () => {
  const srv = await L.startServer({});
  const all = []; const reg = (c) => { all.push(c); return c; };
  const alive = async (label) => { await sleep(150); let h = false; try { h = (await fetch(L.BASE + '/healthz')).ok; } catch { /* down */ } ok(h && !srv.exited, 'server alive after ' + label); };
  try {
    const room = await L.newRoom({ requireApproval: false });
    const host = reg(await L.joinAdmin(room));
    const g = reg(await L.join(room, 'G')); await g.wait((m) => m.type === 'welcome');
    await sleep(100);
    const gid = L.lastState(host).participants.find((p) => p.name === 'G').id;

    console.log('P1. garbage before/after hello');
    const junk = [null, 1, 'x', [], {}, { type: 5 }, { type: null }, { type: 'hello' }, { type: 'signal' }, { type: 'signal', to: [], dir: {}, kind: [], sid: {}, data: 5 },
      { type: 'signal', to: gid, dir: 'send', kind: 'offer', sid: 'abcdef12', data: { type: 'offer', sdp: { x: 1 } } },
      { type: 'signal', to: gid, dir: 'send', kind: 'ice', sid: 'abcdef12', data: { candidate: 5 } },
      { type: 'signal', to: gid, dir: 'send', kind: 'ice', sid: 'abcdef12', data: [] },
      { type: 'status', sharing: {}, mic: [] }, { type: 'request-share' }, { type: 'rename', name: { a: 1 } }, { type: 'rename', name: [1, 2] }, { type: 'rename', name: 1e999 },
      { type: 'kick', id: { toString: 1 } }, { type: 'kick', id: [gid] }, { type: 'admit', id: 5 }, { type: 'set-presenter', id: gid, value: 'true' }, { type: 'settings', title: { a: 1 }, locked: null, password: {} },
      { type: '__proto__' }, { type: 'constructor' }, { type: 'toString' }, { type: 'leave', x: 1 }];
    for (const j of junk) { host.raw(JSON.stringify(j)); await sleep(5); }
    host.raw('{"type":"settings","__proto__":{"isAdmin":true}}');
    host.raw('[1,2,3]'); host.raw('"str"'); host.raw('nul'); host.raw('{"type":"x"'); host.raw('\u0000');
    await alive('junk messages (admin)');
    ok(host.closed === null, 'admin connection still open (junk not fatal)');
    // sent by guest
    for (const j of junk) { g.raw(JSON.stringify(j)); await sleep(5); }
    await alive('junk messages (guest)');
    note('guest connection state after junk: closed=' + g.closed + ' (guest sent a legit {type:leave} at end of junk list)');

    console.log('P2. malformed hello variants');
    const bad = [
      { type: 'hello' }, { type: 'hello', room: room.roomId }, { type: 'hello', room: [room.roomId], clientId: L.id() },
      { type: 'hello', room: room.roomId, clientId: [L.id()], name: 'ArrClient' }, { type: 'hello', room: room.roomId, clientId: { toString: () => 'x' } },
      { type: 'hello', room: room.roomId, clientId: L.id(), name: { a: 1 }, adminToken: {}, ticket: [], password: 5 },
      { type: 'hello', room: room.roomId, clientId: L.id(), name: 'x'.repeat(30000) }, { type: 'hello', room: 'a'.repeat(100), clientId: L.id() },
      { type: 'hello', room: room.roomId, clientId: L.id(), adminToken: 'x'.repeat(200) },
      { type: 'hello', room: room.roomId, clientId: L.id(), adminToken: 'A'.repeat(43), ticket: 'T'.repeat(200) },
    ];
    for (const b of bad) {
      const c = reg(new L.Client('B')); await c.open(); c.raw(JSON.stringify(b)); const r = await c.wait((m) => m.type === 'welcome' || m.type === 'error', 800);
      console.log('     hello ' + JSON.stringify(b).slice(0, 80) + ' => ' + (r ? r.type + ':' + (r.code || '') : 'no reply'));
      c.close();
    }
    await alive('malformed hello');
    // array clientId bypass of block
    const ac = reg(new L.Client('ArrC')); await ac.open();
    const arrId = [L.id()];
    ac.raw(JSON.stringify({ type: 'hello', room: room.roomId, clientId: arrId, name: 'ArrC' }));
    const ar = await ac.wait((m) => m.type === 'welcome' || m.type === 'error');
    note('hello with clientId as 1-element array => ' + (ar && ar.type + ':' + (ar.code || '')) + ' (server accepts a non-string clientId)');

    console.log('P3. HTTP robustness');
    const posts = [['null'], ['[]'], ['"s"'], ['{"title":{"a":1},"password":5}'], ['{"password":false}'], ['{"title":"x","requireApproval":"false"}'], ['{bad']];
    for (const [b] of posts) { const r = await L.api('POST', '/api/rooms', b); console.log('     POST ' + b + ' => ' + r.status); }
    const big = await fetch(L.BASE + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': L.newIp() }, body: JSON.stringify({ title: 'x'.repeat(5000) }) }).then((r) => r.status).catch((e) => 'err ' + e.message);
    console.log('     POST 5KB body => ' + big);
    for (const p of ['/%', '/r/%E0%A4%A', '//', '/api/', '/api/rooms/%00', '/r/' + 'a'.repeat(16), '/app.js/../server.js', '/..%2fserver.js']) {
      const r = await fetch(L.BASE + p, { headers: { 'X-Forwarded-For': L.newIp() } }).then((x) => x.status).catch((e) => 'err ' + e.message); console.log('     GET ' + p + ' => ' + r);
    }
    const head = await fetch(L.BASE + '/', { method: 'HEAD' }).then((r) => r.status); console.log('     HEAD / => ' + head);
    await alive('HTTP junk');

    console.log('P4. rate limit burst (legit presenter fan-out)');
    const rl = reg(await L.join(room, 'Burst')); await rl.wait((m) => m.type === 'welcome');
    rl.msgs.length = 0;
    // 11 viewers x (offer + 12 ICE + null) = 143 messages in one burst, as a presenter would send at share start
    let sent = 0; for (let i = 0; i < 143; i++) { try { rl.send({ type: 'signal', to: gid, dir: 'send', kind: 'ice', sid: 'abcdef12', data: null }); sent++; } catch { break; } }
    await sleep(500);
    ok(rl.closed === 4008, 'BUG-K: 143-message burst (11 peers x ~13 signals) closes the presenter socket with 4008 (burst cap 120)', rl.closed);
    for (const n of [60, 100, 119]) {
      const c = reg(await L.join(room, 'B' + n)); await c.wait((m) => m.type === 'welcome');
      for (let i = 0; i < n; i++) c.send({ type: 'signal', to: gid, dir: 'send', kind: 'ice', sid: 'abcdef12', data: null });
      await sleep(250); console.log('     burst of ' + n + ' -> closed=' + c.closed); c.close();
    }

    console.log('P5. per-IP caps');
    const ip = '203.0.113.9'; const cs = [];
    let denied = 0;
    for (let i = 0; i < 35; i++) { const c = new L.Client('ip' + i); c.ip = ip; try { await c.open(); cs.push(c); } catch { denied++; } }
    ok(cs.length === 30 && denied === 5, '30 concurrent ws per IP, rest denied', { open: cs.length, denied });
    cs.forEach((c) => c.close()); await sleep(200);
    const lone = new L.Client('x'); lone.ip = ip; let reopen = true; try { await lone.open(); } catch { reopen = false; }
    note('after closing all, same IP can reconnect immediately? ' + reopen + ' (ws creation rate 60/min/IP: 35+ opened just now)'); lone.close();
    await alive('IP caps');

    console.log('P6. hello timeout / idle sockets');
    const idle = reg(new L.Client('idle')); await idle.open();
    note('idle un-hello socket gets closed after 10s: checking...');
    await sleep(10500);
    ok(idle.closed === 4000, 'hello-timeout closes silent sockets', idle.closed);
  } catch (e) { console.error('EXC', e); ok(false, 'exception ' + e.message); }
  finally { all.forEach((c) => c.close()); console.log('--- server output ---\n' + srv.out); srv.kill(); }
  L.done(); process.exit(L.failures ? 1 : 0);
})();
