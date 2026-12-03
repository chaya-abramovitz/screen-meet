'use strict';
/*
 * Entry point of the single-file ScreenMeet.exe (it also works as `node launcher.js`).
 * Double-click: picks a free port, opens a temporary public https address (Cloudflare quick tunnel, no
 * account), starts the meeting server and opens the host's browser. Prints the address to share.
 *
 *   ScreenMeet.exe --local        only this PC can join (no tunnel)
 *   ScreenMeet.exe --no-browser   do not open the browser
 *   ScreenMeet.exe --port=8080    preferred port (default 3000, the next free one is used if taken)
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const http = require('http');

let sea = null;
try { const s = require('node:sea'); if (s.isSea()) sea = s; } catch { /* running from source */ }

const flags = process.argv.filter((a) => a.startsWith('--'));
const LOCAL = flags.includes('--local');
const NO_BROWSER = flags.includes('--no-browser');
const preferred = Number((flags.find((a) => a.startsWith('--port=')) || '').slice(7)) || 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (s = '') => console.log(s);

let tunnel = null;
function stopAll() { if (tunnel) { try { tunnel.kill(); } catch { /* gone */ } tunnel = null; } }
process.on('exit', stopAll);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => { stopAll(); process.exit(0); });

function pause(msg) {
  say(); say(msg || 'Press Enter to close this window.');
  process.stdin.resume(); process.stdin.once('data', () => process.exit(1));
  setInterval(() => {}, 1 << 30); // keep the window open even if stdin is not a console
}

function portFree(p) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(p, '127.0.0.1');
  });
}
async function pickPort() {
  for (let p = preferred; p < preferred + 60; p++) if (await portFree(p)) return p;
  throw new Error('No free port found near ' + preferred + '. Try: ScreenMeet.exe --port=8080');
}

// Get cloudflared.exe: from inside this exe (written once to a temp folder) or from ./tools when run from source.
function cloudflaredPath() {
  if (sea) {
    const data = Buffer.from(sea.getAsset('tools/cloudflared.exe'));
    const id = crypto.createHash('sha256').update(data).digest('hex').slice(0, 12);
    const dir = path.join(os.tmpdir(), 'screenmeet-' + id);
    const file = path.join(dir, 'cloudflared.exe');
    if (!fs.existsSync(file) || fs.statSync(file).size !== data.length) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, data); }
    return file;
  }
  for (const c of [path.join(__dirname, 'tools', 'cloudflared.exe'), path.join(__dirname, '..', 'tools', 'cloudflared.exe')]) if (fs.existsSync(c)) return c;
  throw new Error('tools\\cloudflared.exe is missing');
}

function startTunnel(port) {
  return new Promise((resolve, reject) => {
    const exe = cloudflaredPath();
    const t = spawn(exe, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    tunnel = t;
    let buf = '', done = false;
    const finish = (err, url) => { if (done) return; done = true; clearTimeout(timer); err ? reject(err) : resolve(url); };
    const timer = setTimeout(() => finish(new Error('The tunnel did not start within 60 seconds.')), 60e3);
    t.stderr.on('data', (d) => {
      buf = (buf + d).slice(-8000);
      const m = buf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) finish(null, m[0]);
      if (/429 Too Many Requests|provisioning failed/i.test(buf) && !m) finish(new Error('Cloudflare refused the tunnel (too many requests from this network). Wait a few minutes and try again.'));
    });
    t.on('error', (e) => finish(e));
    t.on('exit', (code) => { if (!done) finish(new Error('The tunnel stopped (code ' + code + ').')); else if (tunnel === t) say('\n[The public tunnel stopped. People outside this PC can no longer join. Restart ScreenMeet to get a new address.]'); });
  });
}

function waitHealthy(port) {
  return new Promise((resolve) => {
    let tries = 0;
    const tick = () => {
      http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 1000 }, (r) => { r.resume(); resolve(r.statusCode === 200); })
        .on('error', () => (++tries > 40 ? resolve(false) : setTimeout(tick, 150)));
    };
    tick();
  });
}

function openBrowser(url) {
  try { spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* the address is printed anyway */ }
}

(async () => {
  say('ScreenMeet');
  say('----------');
  const port = await pickPort();
  if (port !== preferred) say(`Port ${preferred} is not available, using ${port}.`);

  let publicUrl = '';
  if (!LOCAL) {
    say('Opening a temporary public address (this takes a few seconds)...');
    try { publicUrl = await startTunnel(port); }
    catch (e) { stopAll(); say(); say('Could not open a public address: ' + e.message); say('Continuing in local mode: only this PC can join.'); }
  }

  process.env.PORT = String(port);
  process.env.HOST = '127.0.0.1';                 // only this PC and the tunnel can reach the server directly
  if (publicUrl) { process.env.PUBLIC_URL = publicUrl; process.env.TRUST_PROXY = 'cloudflare'; }
  require('./server.js');
  if (!(await waitHealthy(port))) throw new Error('The meeting server did not start.');

  const local = `http://localhost:${port}`;
  say();
  if (publicUrl) {
    say('READY. Your meeting address for guests:');
    say('  ' + publicUrl);
    say();
    say('Your own browser is opening on ' + local + ' (use that one, it keeps you as the host).');
    say('In the meeting, click "Copy invite link" and send the link only to the people you want.');
  } else {
    say('READY (local only): ' + local);
  }
  say();
  say('Keep this window open during the meeting. Close it (or press Ctrl+C) to end everything.');
  if (!NO_BROWSER) openBrowser(local);
})().catch((e) => { stopAll(); say(); say('ScreenMeet could not start: ' + (e && e.message || e)); pause(); });
