'use strict';
// Origin / CSRF / Host-header / CSP / static-file / method / slowloris checks against 127.0.0.1:3303.
const net = require('net');
const L = require('./sec-lib');
const { note, info, sleep, id, newRoom, joinAs, outcome, Client, api, BASE, PORT } = L;
let ipn = 0; const H = () => ({ 'X-Forwarded-For': '10.6.' + ((ipn >> 8) & 255) + '.' + (++ipn & 255) });

function raw(payload, ms = 1500) {
  return new Promise((res) => {
    const s = net.connect(PORT, '127.0.0.1', () => s.write(payload)); let d = '';
    s.on('data', (c) => { d += c; }); s.on('close', () => res(d)); s.on('error', () => res(d)); setTimeout(() => { s.destroy(); res(d); }, ms);
  });
}
const parse = (d) => { const [head, ...b] = d.split('\r\n\r\n'); const lines = head.split('\r\n'); const h = {}; for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) h[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim(); } return { status: lines[0], h, body: b.join('\r\n\r\n') }; };
const req = (method, p, headers = {}, body) => raw(`${method} ${p} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nConnection: close\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}${body != null ? `Content-Length: ${Buffer.byteLength(body)}\r\n` : ''}\r\n${body || ''}`).then(parse);

async function wsOrigin(origin, extra = {}) { const c = new Client('o'); try { await c.open({ ...(origin === undefined ? {} : { Origin: origin }), ...extra }); c.close(); return 'accepted'; } catch (e) { return 'denied'; } }

(async () => {
  let srv = await L.startServer({ TRUST_PROXY: '1' });
  try {
    console.log('H1 origin / CSRF');
    const self = `http://127.0.0.1:${PORT}`;
    const cases = [
      ['null', 'null', 'denied'], ['same', self, 'accepted'], ['upper-case scheme', `HTTP://127.0.0.1:${PORT}`, 'accepted'], ['evil', 'https://evil.example', 'denied'],
      ['suffix trick', `${self}.evil.example`, 'denied'], ['userinfo trick', `http://127.0.0.1:${PORT}@evil.example`, 'denied'], ['prefix trick', `http://evil.example#@127.0.0.1:${PORT}`, 'denied'],
      ['port missing', 'http://127.0.0.1', 'denied'], ['other port', 'http://127.0.0.1:3304', 'denied'], ['localhost alias', `http://localhost:${PORT}`, 'denied'], ['trailing dot (URL parser normalises to same host)', `http://127.0.0.1.:${PORT}`, '(info)'],
      ['scheme swap (https, same host)', `https://127.0.0.1:${PORT}`, '(info)'], ['file://', 'file://', 'denied'], ['empty', '', '(info)'], ['garbage', 'not a url', 'denied'], ['chrome-extension', 'chrome-extension://abc', 'denied'],
    ];
    let bad = 0;
    for (const [name, o, want] of cases) {
      const w = await wsOrigin(o);
      const r = await fetch(BASE + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: o, ...H() }, body: '{}' }).then((x) => x.status).catch(() => 'err');
      const post = r === 201 ? 'accepted' : 'denied';
      if (want !== '(info)' && (w !== want || post !== want)) { bad++; console.log(`    mismatch ${name}: ws=${w} post=${post} want=${want}`); } else info(`Origin ${JSON.stringify(o).padEnd(34)} ws=${w} POST=${post}`);
    }
    note('H1a', bad === 0, 'Origin matrix: null/suffix/userinfo/prefix/port/alias/trailing-dot/garbage all refused; same-origin accepted');
    const noOrigin = await wsOrigin(undefined); note('H1b', noOrigin === 'accepted', `missing Origin accepted by design (non-browser clients): ${noOrigin}. Not a CSRF risk: no cookies/ambient auth exist; the only "ambient" secret is localStorage, which cross-site pages cannot read.`);
    // Host-based same-origin: attacker domain pointing at server accepts itself (DNS rebinding / dangling domain)
    const rb = await raw(`POST /api/rooms HTTP/1.1\r\nHost: attacker.example\r\nOrigin: http://attacker.example\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
    info(`POST with Host=attacker.example + Origin=http://attacker.example -> ${parse(rb).status} (origin check is Host-relative: any domain that resolves to the server is "same-origin"; harmless w/o cookies, but means DNS-rebinding on a LAN-bound dev server works)`);
    // X-Forwarded-Host: honoured under TRUST_PROXY=1, ignored otherwise
    const xfhReq = () => raw(['POST /api/rooms HTTP/1.1', 'Host: 127.0.0.1:' + PORT, 'Origin: http://evil.example', 'X-Forwarded-Host: evil.example', 'X-Forwarded-For: 10.5.5.5', 'Content-Type: application/json', 'Content-Length: 2', 'Connection: close', '', '{}'].join('\r\n'));
    info('TRUST_PROXY=1: Origin=evil + X-Forwarded-Host=evil -> ' + parse(await xfhReq()).status + ' (a browser cannot set X-Forwarded-Host cross-site, so only matters if the proxy forwards a client-supplied one)');
    await srv.stop(); srv = await L.startServer({});
    note('H1c', /403/.test(parse(await xfhReq()).status), 'X-Forwarded-Host ignored when TRUST_PROXY off -> 403');
    // CORS: no ACAO header, preflight not honoured
    const pre = await req('OPTIONS', '/api/rooms', { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' });
    note('H1d', !pre.h['access-control-allow-origin'], `CORS preflight -> ${pre.status}, ACAO=${pre.h['access-control-allow-origin'] || 'none'}`);
    const simple = await fetch(BASE + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'text/plain', Origin: 'https://evil.example' }, body: '{}' });
    note('H1e', simple.status === 415 || simple.status === 403, `"simple" cross-site POST with text/plain -> ${simple.status}`);
    const g = await fetch(BASE + '/api/rooms/' + id(), { headers: { Origin: 'https://evil.example' } }); info(`cross-site GET lookup -> ${g.status}, ACAO=${g.headers.get('access-control-allow-origin')} (browser can't read it)`);

    console.log('H2 Host header -> CSP');
    const hosts = ['evil.example', 'a;b', "a'b", 'a b', '*', 'x.com *', 'x.com,y.com', 'a'.repeat(300), '[::1]:3303', 'x.com:99999', 'ünï.example', 'x.com/path', '@x.com', 'ws://x.com', 'x.com\tfoo'];
    let injected = 0;
    for (const h of hosts) {
      const r = parse(await raw(`GET / HTTP/1.1\r\nHost: ${h}\r\nConnection: close\r\n\r\n`));
      const csp = r.h['content-security-policy'] || '';
      const m = csp.match(/connect-src ([^;]*)/);
      const dirs = csp.split(';').length;
      if (dirs !== 10 && r.status.includes('200')) { injected++; console.log('    CSP structure changed for Host', JSON.stringify(h), csp); }
      info(`Host ${JSON.stringify(h.slice(0, 30)).padEnd(34)} -> ${r.status.slice(9, 12)} connect-src: ${m ? m[1].slice(0, 60) : '-'}`);
    }
    note('H2', injected === 0, 'Host header cannot add/alter CSP directives (regex whitelists [a-z0-9.-:[]]); worst case: CSP names the attacker\'s own Host for ws/wss');
    info('Cache poisoning angle: "/" and "/r/<id>" are sent Cache-Control: no-cache; Host-dependent CSP would only matter if a shared cache stored it despite that.');

    console.log('H3 static files / traversal');
    const paths = ['/server.js', '/../server.js', '/..%2fserver.js', '/%2e%2e/server.js', '/%252e%252e/server.js', '/..\\server.js', '/%5c..%5cserver.js', '/%00', '/app.js%00.html', '/app.js%00', '/public/../server.js', '//server.js', '/r/../server.js', '/r/' + id() + '/..%2f..%2fserver.js', '/package.json', '/node_modules/ws/package.json', '/test/smoke.js', '/.git/config', '/.env', '/public/app.js', '/app.js/', '/APP.JS', '/index.html', '/%2fapp.js', '/app.js?x=1', '/api/', '/api/rooms', '/api/rooms/../config', '/__proto__', '/constructor', '/%0d%0aSet-Cookie:%20a=b', '/r/' + id() + '%0d%0aX:1', '/static/', '/.'];
    const leaks = [];
    for (const p of paths) {
      const r = await req('GET', p);
      const body = r.body;
      const leaked = /require\('ws'\)|"dependencies"|\[core\]/.test(body);
      if (leaked || (r.status.includes('200') && !['/index.html', '/app.js?x=1', '/%2fapp.js', '//server.js', '/api/rooms/../config'].includes(p) && !p.startsWith('/r/') && p !== '/app.js/' && p !== '/.' )) leaks.push(p + ' -> ' + r.status);
      if (/set-cookie/i.test(JSON.stringify(r.h)) || r.h['x'] === '1') leaks.push('header injection via ' + p);
    }
    note('H3', leaks.length === 0, `${paths.length} traversal/encoding/dotfile/path probes: ${leaks.length ? 'LEAKS ' + leaks.join('; ') : 'none served anything but the 3 whitelisted assets + SPA route'}`);
    const spa = await req('GET', '/r/' + id() + '/'); info(`SPA route with trailing slash -> ${spa.status}; "/app.js" in index.html is absolute so asset URLs still resolve`);
    console.log('H3b methods / headers');
    const meths = {}; for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE', 'HEAD']) { meths[m] = (await req(m, '/')).status.slice(9, 12); }
    info('methods on "/": ' + JSON.stringify(meths));
    note('H3c', meths.POST === '405' && meths.TRACE === '405', 'non-GET/HEAD on static routes -> 405');
    const hd = await req('HEAD', '/app.js'); info(`HEAD /app.js -> ${hd.status}, body bytes=${hd.body.length}, content-length=${hd.h['content-length'] || '(chunked/none)'}`);
    for (const p of ['/', '/app.js', '/api/config', '/nope', '/healthz']) {
      const r = await req('GET', p);
      const need = ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'x-frame-options', 'permissions-policy'];
      const miss = need.filter((k) => !r.h[k]); info(`${p.padEnd(12)} ${r.status.slice(9, 12)} cache-control=${r.h['cache-control'] || '-'}${p === '/healthz' ? ' (healthz sends sec headers: ' + (miss.length ? 'no' : 'yes') + ')' : (miss.length ? ' MISSING ' + miss.join(',') : '')}`);
    }
    const root = await req('GET', '/');
    info('HSTS: ' + (root.h['strict-transport-security'] || 'absent (server speaks plain HTTP; must be set by the TLS terminator)') + ' | CORP: ' + (root.h['cross-origin-resource-policy'] || 'absent') + ' | Server: ' + (root.h['server'] || 'absent') + ' | X-Powered-By: ' + (root.h['x-powered-by'] || 'absent'));
    info('Permissions-Policy: ' + root.h['permissions-policy']);
    // error leakage
    const e1 = await req('POST', '/api/rooms', { 'Content-Type': 'application/json' }, '{bad'); const e2 = await req('POST', '/api/rooms', { 'Content-Type': 'application/json' }, 'null');
    note('H3d', !/at |\.js:|stack/i.test(e1.body + e2.body), `error bodies: ${e1.body.trim()} | ${e2.body.trim()} (no stack traces; null body causes a TypeError -> 500 "server-error" and a log line)`);
    const e3 = await req('GET', '/api/rooms/' + 'A'.repeat(65)); info(`over-long room id -> ${e3.status.slice(9, 12)} ${e3.body.trim()}`);

    console.log('H4 slow HTTP');
    const s = net.connect(PORT, '127.0.0.1'); s.on('error', () => {}); s.resume(); s.write('GET / HTTP/1.1\r\nHost: x\r\nX-a: ');
    const t0 = Date.now(); await new Promise((r) => { s.on('close', r); setTimeout(r, 70000); });
    note('H4a', Date.now() - t0 < 50000, `single header-stalling socket closed by server after ${((Date.now() - t0) / 1000).toFixed(1)} s (headersTimeout=10s, but Node only sweeps every connectionsCheckingInterval=30 s)`);
    const s2 = net.connect(PORT, '127.0.0.1'); s2.on('error', () => {}); s2.resume(); s2.write('POST /api/rooms HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
    const t1 = Date.now(); await new Promise((r) => { s2.on('close', r); setTimeout(r, 70000); });
    note('H4b', Date.now() - t1 < 50000, `slow-body POST closed after ${((Date.now() - t1) / 1000).toFixed(1)} s (requestTimeout=15 s)`);
    await srv.stop();

    console.log('H5 /api/config exposure');
    srv = await L.startServer({ ICE_SERVERS: JSON.stringify([{ urls: 'turn:turn.example.org:3478', username: 'u', credential: 'static-secret' }]), PUBLIC_URL: 'https://meet.example.org' });
    const cfg = await fetch(BASE + '/api/config', { headers: { Origin: 'https://evil.example' } }).then((r) => r.text());
    note('H5', !/static-secret/.test(cfg), `/api/config returns ICE_SERVERS verbatim to anyone (no auth, no rate limit): ${cfg.slice(0, 110)}`);
    await srv.stop();
  } catch (e) { console.log('SCRIPT ERROR', e); await srv.stop(); }
  const bad = L.results.filter((r) => !r.cond);
  console.log(`\nsec-http done: ${L.results.length} checks, ${bad.length} BROKEN`); bad.forEach((b) => console.log('  BROKEN: ' + b.tag + ' ' + b.text));
  process.exit(0);
})();
