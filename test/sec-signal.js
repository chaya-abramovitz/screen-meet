'use strict';
// WebRTC signalling relay abuse.
const L = require('./sec-lib');
const { note, info, sleep, newRoom, joinAs, Client } = L;
let ipn = 0; const H = () => ({ 'X-Forwarded-For': '10.3.' + ((ipn >> 8) & 255) + '.' + (++ipn & 255) });
const sigs = (c) => c.msgs.filter((m) => m.type === 'signal');

(async () => {
  const srv = await L.startServer({ TRUST_PROXY: '1' });
  try {
    const room = await newRoom({ title: 'S', requireApproval: false }, H());
    const host = await joinAs(room, 'Host', { adminToken: room.adminToken }, H()); const hw = await host.type('welcome');
    const p1 = await joinAs(room, 'P1', {}, H()); const p1w = await p1.type('welcome'); // gets slot 2 via autoPresenter
    const v1 = await joinAs(room, 'V1', {}, H()); const v1w = await v1.type('welcome');
    const v2 = await joinAs(room, 'V2', {}, H()); const v2w = await v2.type('welcome');
    const waiting = await newRoom({ title: 'W', requireApproval: true }, H());
    const wAdm = await joinAs(waiting, 'Host', { adminToken: waiting.adminToken }, H()); const wAw = await wAdm.type('welcome');
    const wg = await joinAs(waiting, 'Wait', {}, H()); await wg.type('waiting'); await sleep(200);
    const wgId = wAdm.last('state').waiting[0].id;
    const SDP = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n';
    const offer = (to, extra = {}) => ({ type: 'signal', to, dir: 'send', kind: 'offer', sid: 'abcdef12', data: { type: 'offer', sdp: SDP }, ...extra });

    // S1 valid flow works
    p1.send(offer(v1w.you.id)); await sleep(200);
    note('S1', sigs(v1).length === 1 && sigs(v1)[0].from === p1w.you.id, 'presenter -> viewer offer is relayed with server-set "from"');
    // S2 spoof from / extra fields
    p1.send(offer(v1w.you.id, { from: v2w.you.id, evil: '<x>', data: { type: 'offer', sdp: SDP, extra: { a: 1 }, __proto__: { x: 1 } } })); await sleep(200);
    const last = sigs(v1)[sigs(v1).length - 1];
    note('S2', last.from === p1w.you.id && !('evil' in last) && !('extra' in last.data), 'client-supplied "from" and extra fields are not relayed');
    // S3 viewer -> viewer
    v2.send({ type: 'signal', to: v1w.you.id, dir: 'recv', kind: 'answer', sid: 'abcdef12', data: { type: 'answer', sdp: SDP } });
    v2.send({ type: 'signal', to: v1w.you.id, dir: 'send', kind: 'ice', sid: 'abcdef12', data: { candidate: 'candidate:1 1 udp 1 1.2.3.4 9 typ host' } });
    v2.send({ type: 'signal', to: v1w.you.id, dir: 'recv', kind: 'ice', sid: 'abcdef12', data: null });
    await sleep(200);
    note('S3', sigs(v1).length === 2, 'viewer cannot signal another viewer (neither as sender nor as recv-side)');
    // S4 cross-room
    const other = await newRoom({ title: 'O', requireApproval: false }, H());
    const oadm = await joinAs(other, 'H', { adminToken: other.adminToken }, H()); const ow = await oadm.type('welcome');
    host.send(offer(ow.you.id)); p1.send(offer(ow.you.id)); await sleep(200);
    note('S4', sigs(oadm).length === 0, 'signal to a member id of ANOTHER room is dropped');
    // S5 waiting member not reachable, self
    wAdm.send({ type: 'signal', to: wgId, dir: 'send', kind: 'offer', sid: 'abcdef12', data: { type: 'offer', sdp: SDP } });
    p1.send(offer(p1w.you.id)); await sleep(200);
    note('S5', sigs(wg).length === 0 && sigs(p1).length === 0, 'cannot signal a waiting-room guest or yourself');
    // S6 validation
    const bads = [
      offer(v1w.you.id, { sid: 'ab' }), offer(v1w.you.id, { sid: 'a b c d e f' }), offer(v1w.you.id, { sid: '../../x1234' }), offer(v1w.you.id, { dir: 'both' }), offer(v1w.you.id, { kind: 'rollback' }),
      offer(v1w.you.id, { data: { type: 'answer', sdp: SDP } }), offer(v1w.you.id, { data: { type: 'offer', sdp: 'x'.repeat(24001) } }), offer(v1w.you.id, { data: { type: 'offer', sdp: 5 } }), offer(v1w.you.id, { data: null }),
      offer(v1w.you.id, { kind: 'ice', data: { candidate: 'x'.repeat(1001) } }), offer(v1w.you.id, { kind: 'ice', data: 'str' }), offer(v1w.you.id, { kind: 'ice', data: { candidate: 5 } }),
      offer(v1w.you.id, { kind: 'answer', data: { type: 'answer', sdp: SDP } }), offer({ toString: 1 }), offer(['x']),
    ];
    const before = sigs(v1).length; for (const b of bads) p1.send(b); await sleep(300);
    note('S6', sigs(v1).length === before, `${bads.length} malformed signals (bad sid/dir/kind/type mismatch/oversize SDP/oversize ICE/presenter answer) all dropped`);
    // S7 SDP content is relayed verbatim (no semantic filtering)
    const evilSdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' + 'a=candidate:1 1 udp 2113937151 169.254.169.254 80 typ host\r\n'.repeat(300);
    p1.send(offer(v1w.you.id, { data: { type: 'offer', sdp: evilSdp } })); await sleep(200);
    const rel = sigs(v1)[sigs(v1).length - 1];
    note('S7', !(rel && rel.data.sdp === evilSdp), `SDP with data-channel m-line and 300 attacker-chosen ICE candidates (incl. link-local 169.254.169.254:80) is relayed verbatim (${evilSdp.length} bytes). Browser would send STUN checks to those addresses.`);
    const manyIce = []; for (let i = 0; i < 100; i++) manyIce.push({ type: 'signal', to: v1w.you.id, dir: 'send', kind: 'ice', sid: 'abcdef12', data: { candidate: `candidate:${i} 1 udp 1 10.0.0.${i} 9 typ host`, sdpMid: '0', sdpMLineIndex: 0 } });
    const b2 = sigs(v1).length; for (const m of manyIce) p1.send(m); await sleep(400);
    info(`100 ICE candidates in a burst: ${sigs(v1).length - b2} relayed (bounded only by the 60 msg/s bucket)`);
    // S8 revoke then replay
    host.send({ type: 'set-presenter', id: p1w.you.id, value: false }); await sleep(200);
    const b3 = sigs(v1).length; p1.send(offer(v1w.you.id)); p1.send({ type: 'status', sharing: true, mic: true }); await sleep(250);
    note('S8', sigs(v1).length === b3 && !host.last('state').participants.find((p) => p.id === p1w.you.id).sharing, 'revoked presenter: offers dropped, status rejected');
    // S9 viewer answer path to a presenter that never offered (sid unknown): relayed but client ignores by sid
    v1.send({ type: 'signal', to: hw.you.id, dir: 'recv', kind: 'answer', sid: 'zzzzzzzz', data: { type: 'answer', sdp: SDP } }); await sleep(200);
    info(`viewer -> presenter "answer" with a random sid IS relayed (${sigs(host).length} signals seen by host); the client drops it because sid does not match its sendPcs entry (72-bit sid, so unguessable)`);
    // S10 unannounced offers still reach everyone: a presenter can solicit ICE (IP) from anyone without sharing
    host.send({ type: 'set-presenter', id: p1w.you.id, value: true }); await sleep(150);
    const hostBefore = sigs(host).length; p1.send(offer(hw.you.id)); p1.send(offer(v2w.you.id)); await sleep(250);
    note('S10', false, `presenter can send offers to any participant WITHOUT having announced sharing; viewers' clients answer and gather ICE, handing the presenter their IP candidates (offers seen: host=${sigs(host).length - hostBefore}, v2=${sigs(v2).length - 0}). Fix: relay offers only if m.sharing||m.mic.`);
  } catch (e) { console.log('SCRIPT ERROR', e); } finally { await srv.stop(); }
  const bad = L.results.filter((r) => !r.cond);
  console.log(`\nsec-signal done: ${L.results.length} checks, ${bad.length} BROKEN`); bad.forEach((b) => console.log('  BROKEN: ' + b.tag + ' ' + b.text));
  process.exit(0);
})();
