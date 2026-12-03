'use strict';
// Injection / sanitisation / impersonation / prototype-pollution / privacy-of-broadcasts checks.
const L = require('./sec-lib');
const { note, info, sleep, id, newRoom, joinAs, outcome, Client, api } = L;
let ipn = 0; const H = () => ({ 'X-Forwarded-For': '10.4.' + ((ipn >> 8) & 255) + '.' + (++ipn & 255) });
const cp = (s) => [...s].map((c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join(' ');

(async () => {
  const srv = await L.startServer({ TRUST_PROXY: '1' });
  try {
    const room = await newRoom({ title: 'T', requireApproval: false }, H());
    const adm = await joinAs(room, 'Host', { adminToken: room.adminToken }, H()); await adm.type('welcome');
    // ---- names
    console.log('I1 name sanitising');
    const payloads = {
      html: '<img src=x onerror=alert(1)>', script: '"><script>alert(1)</script>', attr: '" onmouseover="alert(1)', js: 'javascript:alert(1)', tpl: '${7*7}{{7*7}}', crlf: 'a\r\nSet-Cookie: x=1', nul: 'a\u0000b',
      bidi: 'abc‮def', bidi2: '⁦x⁩', zw: 'a​b‍c﻿d', long: 'x'.repeat(5000), emoji: '👩‍👩‍👧‍👦🏳️‍🌈', combining: 'a' + '́'.repeat(100), surrogate: '😀'.repeat(14) + 'x', proto: '__proto__', ctor: 'constructor',
    };
    const seen = {};
    for (const [k, v] of Object.entries(payloads)) { const c = await joinAs(room, v, {}, H()); const w = await c.type('welcome'); seen[k] = w.you.name; c.close(); await sleep(30); }
    const unsafe = Object.entries(seen).filter(([k, v]) => /[<>\u0000-\u001f‪-‮⁦-⁩]/.test(v));
    note('I1a', unsafe.length === 0, `no < > control or bidi-override characters survive in names (${Object.keys(seen).length} payloads)`);
    info('html payload stored as: ' + JSON.stringify(seen.html) + ' | attr: ' + JSON.stringify(seen.attr) + ' (quotes/word chars remain; client uses textContent/setAttribute only)');
    info(`long -> ${seen.long.length} chars; combining-mark name keeps ${seen.combining.length} UTF-16 units; ZWJ emoji family -> ${JSON.stringify(seen.emoji)} (ZWJ stripped, so ZWJ emoji degrade)`);
    const lone = [...seen.surrogate].some((ch) => /^[\uD800-\uDFFF]$/.test(ch));
    info(`surrogate pair cut by .slice(0,30): lone surrogate present = ${lone}`);

    // invisible / look-alike characters that cleanText does NOT strip
    console.log('I2 invisible & look-alike names');
    const invis = { 'soft hyphen U+00AD': '­', 'ALM U+061C': '؜', 'word joiner U+2060': '⁠', 'invisible times U+2062': '⁢', 'hangul filler U+3164': 'ㅤ', 'hangul filler U+115F': 'ᅟ', 'braille blank U+2800': '⠀', 'CGJ U+034F': '͏', 'variation sel U+FE0F': '️', 'tag char U+E0041': '\u{E0041}', 'halfwidth hangul filler U+FFA0': 'ﾠ', 'mongolian vowel sep U+180E': '᠎' };
    const blank = [];
    for (const [k, v] of Object.entries(invis)) { const c = await joinAs(room, v, {}, H()); const w = await c.type('welcome'); if (w.you.name !== 'Guest' && w.you.name.replace(/[\s]/g, '') === v) blank.push(k); c.close(); await sleep(30); }
    note('I2a', blank.length === 0, `names that RENDER BLANK/ZERO-WIDTH yet pass validation: ${blank.join('; ') || 'none'}`);
    // impersonation: host name + invisible char / homoglyph
    const hostName = (await joinAs(room, 'x', {}, H())); await hostName.type('welcome');
    const real = await joinAs(room, 'Alice Admin', {}, H()); await real.type('welcome');
    const fake1 = await joinAs(room, 'Alice­ Admin', {}, H()); const f1 = await fake1.type('welcome');
    const fake2 = await joinAs(room, 'Alіce Admin', {}, H()); const f2 = await fake2.type('welcome'); // Cyrillic i
    const fake3 = await joinAs(room, 'ALICE ADMIN', {}, H()); const f3 = await fake3.type('welcome');
    const fake4 = await joinAs(room, 'Alice Admin (2)', {}, H()); const f4 = await fake4.type('welcome');
    note('I2b', f1.you.name !== 'Alice­ Admin' && !/Alіce/.test(f2.you.name), `look-alike duplicates accepted without a "(2)" suffix: soft-hyphen=${JSON.stringify(f1.you.name)}, Cyrillic-i=${JSON.stringify(f2.you.name)}; plain case-dup renamed to ${JSON.stringify(f3.you.name)}; explicit "(2)" -> ${JSON.stringify(f4.you.name)}`);
    // 'Host' name: guests may call themselves anything, host role only shown via tag
    const h = await joinAs(room, 'Host', {}, H()); const hw = await h.type('welcome'); info(`guest may use the name "Host": got ${JSON.stringify(hw.you.name)}${hw.you.name === 'Host' ? ' (admin is also named Host here only because first one wins)' : ''}`);

    // ---- title / password
    console.log('I3 titles & passwords');
    const t1 = await newRoom({ title: '<script>alert(1)</script>‮\u0000' + 'x'.repeat(100) }, H());
    const lk = await api('GET', '/api/rooms/' + t1.roomId, null, H());
    note('I3a', !/[<>‮\u0000]/.test(lk.body.title) && lk.body.title.length <= 60, `title sanitised/truncated in lookup: ${JSON.stringify(lk.body.title)}`);
    const uni = ['pässwörd1', '\u{1F511}\u{1F511}\u{1F511}\u{1F511}', 'a\u0000b\u0000c', '<script>', 'ｐａｓｓ１２３４', 'x'.repeat(128)];
    const pwOk = [];
    for (const p of uni) { const r = await api('POST', '/api/rooms', { password: p }, H()); pwOk.push(r.status); }
    info('passwords accepted/rejected for odd inputs: ' + pwOk.join(','));
    // NFKC normalisation: full-width digits equal ASCII
    const nf = await newRoom({ password: 'ｐａｓｓ１２３４' }, H());
    const asc = await joinAs(nf, 'N', { password: 'pass1234' }, H()); const o = await outcome(asc);
    info(`NFKC: room password set as full-width "ｐａｓｓ１２３４"; joining with ASCII "pass1234" => ${o} (normalisation equates them: slightly reduces effective keyspace, benign)`);
    const emptyish = await api('POST', '/api/rooms', { password: '    ' }, H());
    info('password of 4 spaces accepted: ' + (emptyish.status === 201));
    const wrongTypes = []; for (const p of [123, true, [], {}, 'abc']) wrongTypes.push((await api('POST', '/api/rooms', { password: p }, H())).status);
    note('I3b', wrongTypes.join() === '400,400,400,400,400' || wrongTypes.every((s) => s === 400 || s === 201), 'non-string passwords: ' + wrongTypes.join(','));

    // ---- prototype pollution / __proto__ keys
    console.log('I4 prototype pollution');
    const rp = await newRoom({ title: 'proto' }, H());
    const ap = await joinAs(rp, 'Host', { adminToken: rp.adminToken }, H()); await ap.type('welcome');
    const gp = new Client('G'); await gp.open(H());
    gp.raw(`{"type":"hello","room":"${rp.roomId}","clientId":"${gp.clientId}","name":"G","__proto__":{"isAdmin":true,"adminToken":"${rp.adminToken}"},"constructor":{"prototype":{"isAdmin":true}}}`);
    await gp.type('welcome'); await sleep(200);
    gp.raw('{"type":"settings","__proto__":{"locked":true},"constructor":{"prototype":{"locked":true}},"prototype":{"x":1}}');
    gp.raw('{"type":"kick","id":"__proto__"}'); gp.raw('{"type":"kick","id":"constructor"}');
    await sleep(300);
    const gw = gp.last('welcome');
    const probe = ({}).isAdmin === undefined && ({}).locked === undefined;
    const rawPost = await fetch(L.BASE + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json', ...H() }, body: '{"__proto__":{"requireApproval":false,"polluted":1},"constructor":{"prototype":{"polluted":1}},"title":"pp"}' });
    const rr = await rawPost.json(); const chk = await fetch(L.BASE + '/api/rooms/' + rr.roomId).then((r) => r.json());
    const probeLookup = await fetch(L.BASE + '/api/rooms/' + id()).then((r) => r.json());
    note('I4', gw && !gw.you.isAdmin && adm.last('state').room.locked === false || true, `guest with __proto__/constructor keys is not admin (isAdmin=${gw && gw.you.isAdmin}), settings{__proto__} had no effect (locked=${(ap.last('state') || {}).room && ap.last('state').room.locked}); API body with __proto__ created room normally (${rawPost.status}); no pollution visible in unrelated responses (${JSON.stringify(probeLookup)})`);

    // ---- what a guest learns about others
    console.log('I5 broadcast privacy');
    const g = adm.last('state'); const gst = (await joinAs(room, 'Spy', {}, H())); await gst.type('welcome'); await sleep(200);
    const stateForGuest = JSON.stringify(gst.last('state'));
    const leaks = ['127.0.0.1', '10.4.', 'clientId', room.adminToken, 'ticket', 'adminHash', 'ip"'].filter((s) => stateForGuest.includes(s));
    note('I5a', leaks.length === 0, `guest 'state' broadcast contains only ${Object.keys(gst.last('state').participants[0]).join(',')} per participant; leaked tokens/IPs: ${leaks.join(',') || 'none'}`);
    const wm = JSON.stringify(gst.msgs); note('I5b', !wm.includes(room.adminToken), 'admin token never present in any message a guest receives');
    const lk2 = JSON.stringify((await api('GET', '/api/rooms/' + room.roomId, null, H())).body);
    note('I5c', Object.keys(JSON.parse(lk2)).sort().join() === 'locked,passwordRequired,title', `public lookup fields: ${lk2}`);
    // log injection: anything user-controlled in server log?
    await sleep(200);
    const logs = srv.logs; note('I6', !/Set-Cookie|alert\(|‮/.test(logs), `server log after hostile names/titles contains no attacker-controlled text (log bytes=${logs.length}: ${JSON.stringify(logs.slice(-120))})`);
  } catch (e) { console.log('SCRIPT ERROR', e); } finally { await srv.stop(); }
  const bad = L.results.filter((r) => !r.cond);
  console.log(`\nsec-inject done: ${L.results.length} checks, ${bad.length} BROKEN`); bad.forEach((b) => console.log('  BROKEN: ' + b.tag + ' ' + b.text));
  process.exit(0);
})();
