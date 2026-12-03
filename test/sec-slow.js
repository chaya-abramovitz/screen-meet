'use strict';
// Slowloris: are header-stalling / body-stalling HTTP sockets reaped, and is there any per-IP HTTP connection cap?
const net = require('net'); const L = require('./sec-lib');
(async () => {
  const srv = await L.startServer({});
  const t0 = Date.now(); const T = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
  const socks = [];
  for (let i = 0; i < 400; i++) { const s = net.connect(L.PORT, '127.0.0.1'); s.on('error', () => {}); s.resume(); s.on('close', () => { s.gone = Date.now(); }); s.write(i % 2 ? 'GET / HTTP/1.1\r\nHost: x\r\nX-a: ' : 'POST /api/rooms HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{'); socks.push(s); }
  await L.sleep(1000);
  let ok = false; try { ok = (await fetch(L.BASE + '/healthz', { signal: AbortSignal.timeout(3000) })).ok; } catch { /* */ }
  console.log(T(), '400 stalled sockets open (no per-IP HTTP cap); /healthz still answers:', ok);
  await L.sleep(33000);
  console.log(T(), 'still open:', socks.filter((s) => !s.gone).length, '/400');
  await L.sleep(30000);
  console.log(T(), 'still open:', socks.filter((s) => !s.gone).length, '/400');
  await srv.stop(); process.exit(0);
})();
