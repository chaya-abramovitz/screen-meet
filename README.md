# ScreenMeet

Private rooms where people share their screens in the browser. No accounts, no install for guests, not tied to any company or domain.

- A room has one **host** (whoever starts it) and any number of other people.
- **At most 2 people can share at the same time.** The host chooses who. Everyone else watches, and can ask to share.
- Optional **password**, optional **waiting room** (host lets people in one by one), **lock**, **remove / block**.
- Share your screen, and optionally your microphone. Both people can share at once.

## Run it: the single file

**`ScreenMeet.exe` is the whole app in one file** (Node, the server, the web page and the tunnel are inside). Nothing to install.

1. Double-click `ScreenMeet.exe`. A window opens, and your browser opens on the meeting page.
2. The window prints a public `https://....trycloudflare.com` address. Start the meeting in your browser, click **Copy invite link**, and send that link to your guests.
3. Keep the window open during the meeting. Closing it ends the meeting and the public address.

Options (run from a terminal, or in a shortcut's Target): `ScreenMeet.exe --local` (only this PC, no public address), `--no-browser`, `--port=8080`.

If Cloudflare says "too many requests" it falls back to local mode and tells you. Wait a few minutes and start it again.

**Windows warnings.** The exe is not code-signed, so Windows SmartScreen may say "Windows protected your PC" the first time (choose **More info → Run anyway**), and some company antivirus tools are wary of unsigned programs that open tunnels. If your IT policy blocks it, use the `.bat` route below instead.

**Building it yourself** (it is about 150 MB, so it is not stored in git; attach it to a GitHub Release instead):

```powershell
npm install
npm run build:exe        # creates dist\ScreenMeet.exe
```

It needs `tools\cloudflared.exe` (download `cloudflared-windows-amd64.exe` from https://github.com/cloudflare/cloudflared/releases and save it under that name).

## Run it without the exe

You need Node.js 18 or newer (https://nodejs.org). Then:

| What you want | Do this |
|---|---|
| Try it on your own PC | double-click `start.bat` (opens http://localhost:3000, or the next free port) |
| Let people elsewhere join | double-click `start-public.bat` |
| Run by hand | `npm install` then `npm start` |
| Stop everything that is still running in the background | double-click `stop.bat` |

To end a meeting, press Enter in the window (or Ctrl+C), not the X. If a window was closed with the X, its public address can keep running in the background. `start.bat`, `start-public.bat` and `stop.bat` all clean that up, and only ScreenMeet's own processes are touched.

`start-public.bat` opens a temporary public `https://....trycloudflare.com` address through a Cloudflare quick tunnel (no account needed). Click **Copy invite link** inside the meeting and send that link to your guests. The address changes every time you start it, and it stops working when you close the window. The PC that runs it is the "server", so it has to stay on for the length of the meeting.

`start-public.bat` needs `tools\cloudflared.exe`. The first time, download it from https://github.com/cloudflare/cloudflared/releases (the Windows amd64 file) and put it in the `tools` folder.

### The host's key

When you start a meeting, your browser stores a secret host key for that room. That is what keeps you the host after a refresh, a closed tab, or a restart of your browser. It is only stored in that browser.

- **Settings → Copy host recovery link** gives you a link that makes another device the host. Keep it private (anyone holding it can take over). It is not shown anywhere else.
- If you lose both the browser data and the link, nobody can become host of that room again. Start a new meeting.

## Who can share (the 2-person rule)

- The host starts with a sharing place. A guest gets one automatically only when the host or the password has already vouched for them (waiting room or password on), and nobody is waiting for a place.
- Everyone else sees **Ask to share**. The host sees the request in the People panel and chooses **Allow to share** or **Not now**.
- If both places are taken, the host must click **Stop allowing to share** on one person first. The host sees who holds the places.
- If a presenter's page refreshes or their connection drops, their place is kept for 60 seconds.
- Taking someone's place away is not undone when they refresh.

## Hosting options (so it is not tied to anything)

It is an ordinary Node.js server, a few files and one dependency (`ws`). It runs anywhere Node runs.

| Option | Good for | Notes |
|---|---|---|
| **Your PC + Cloudflare quick tunnel** (`start-public.bat`) | Ad-hoc meetings | Free, no account, temporary address, PC must stay on |
| **Your PC + a named Cloudflare tunnel / Tailscale Funnel / ngrok** | Same address every time | Needs a free account. Point it at `http://127.0.0.1:3000` |
| **A small VPS or any host that runs Node** (Fly.io, Render, Railway, a cloud VM, a Raspberry Pi) | Always on | Put it behind HTTPS (Caddy or nginx are easiest) |
| **Inside an office network only** | Internal use | Leave it on the local network with `HOST=0.0.0.0`. Screen sharing needs HTTPS or `localhost`, so use a proxy with a certificate |

Browsers only allow screen sharing on `https://` pages (and `http://localhost`), so a public address must be HTTPS.

### Free permanent address on Render

1. Put this folder on GitHub as its own repository (this folder is the repo root).
2. On https://render.com choose **Sign in with GitHub**, then **New + → Blueprint**, pick the repo and click **Apply**. (`render.yaml` fills in every setting, on the Free plan.)
3. After a couple of minutes you get a permanent `https://screenmeet-xxxx.onrender.com` address. Everyone uses that.

**Make it start right away.** Render's free plan sleeps after 15 minutes without traffic, and waking it takes up to a minute. To avoid that, create a free monitor on https://uptimerobot.com (type HTTP, every 5 minutes) pointing at `https://YOUR-ADDRESS/healthz`. One always-on free service uses about 744 of the 750 free hours in a month, so it fits. Render can still restart a free service at any time, which ends any meeting in progress.

**Per-person limits.** `TRUST_PROXY` is left off on Render, so everyone appears to come from one address: about 5 rooms at once and 6 people per room. That is fine for a small team. To lift it, first confirm which header Render sets for the real visitor address (send a test request and log `X-Forwarded-For` and `CF-Connecting-IP`), then set `TRUST_PROXY` to match. A wrong value lets people fake their address.

### Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `HOST` | `0.0.0.0` | Address to listen on. Use `127.0.0.1` when a tunnel or proxy on the same machine is the only way in |
| `PUBLIC_URL` | (the page address) | Address used in invite links, e.g. `https://meet.example.com` |
| `TRUST_PROXY` | off | `cloudflare` (trust Cloudflare's header) or `xff` (trust the last `X-Forwarded-For` entry). See the warning below |
| `MAX_PARTICIPANTS` | `12` | People per room |
| `MAX_ROOMS` | `200` | Rooms at once |
| `MAX_CONNECTIONS` | `500` | Open connections in total |
| `ROOM_IDLE_HOURS` | `6` | An empty room is deleted after this long |
| `ICE_SERVERS` | Google STUN | JSON list of STUN/TURN servers (see "When people cannot connect") |
| `ALLOWED_ORIGINS` | (same host only) | Extra allowed `Origin` values, comma separated |

**`TRUST_PROXY` warning.** The per-person limits (password guesses, rooms, places per room) use the visitor's address. Behind a proxy you must tell the server to read the real address, but only turn this on when the server can be reached *only* through that proxy (use `HOST=127.0.0.1`). If the server is also reachable directly, anyone can fake their address and skip every limit.

### Checklist for a public deployment

1. HTTPS in front (the tunnel or proxy does this). Add an HSTS header at the proxy if it is your own domain.
2. `HOST=127.0.0.1` plus `TRUST_PROXY=cloudflare` or `xff`, matching your proxy.
3. Set `PUBLIC_URL`, and consider lowering `MAX_ROOMS`.
4. Set up `ICE_SERVERS` with a relay (below).
5. Never post the `#admin=` recovery link anywhere.

## When people cannot connect ("Connecting…" forever)

Video goes directly between the two browsers (WebRTC). That works for most people, but some networks block direct connections (company firewalls, some mobile networks, two PCs behind the same strict router). The app only ships with a free STUN server, which helps in most cases but cannot get through a strict network.

What to try, in order:

1. Test with one person on a phone hotspot. If that works, the problem is the other network.
2. In Chrome, open `chrome://flags/#enable-webrtc-hide-local-ips-with-mdns`, set it to **Disabled**, restart Chrome. This helps when two PCs are on the same network.
3. Add a **TURN relay**, which forwards the video when a direct path is impossible. A free Cloudflare account offers TURN, and so do Metered, Twilio, and a self-hosted `coturn`. Then start the server with:

   ```powershell
   $env:ICE_SERVERS = '[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turn:YOUR_TURN_HOST:3478","username":"USER","credential":"SECRET"}]'
   npm start
   ```

   The TURN password is sent to every visitor's browser (it has to be), so use a credential that is limited or rotates, not your main account key.

## Security notes

What is built in:

- Host identity is a 256-bit secret. Only its hash is stored on the server. Guests cannot become the host, and a recovery link cannot overwrite an existing key.
- Passwords are stored as scrypt hashes, 6 to 128 characters, with limits on guessing per person and per room.
- Waiting room, lock, remove and block. Blocks cover the browser *and* the network address, so a block can also catch other people on the same network.
- Only the host can change who shares. Only people allowed to share can start a media connection, and only while they are actually sharing.
- Strict content security policy (no inline scripts), same-origin checks on the WebSocket and the API, limits on message size and rate, names cleaned of invisible and direction-changing characters.
- Invite links contain a random 128-bit room id. Rooms are deleted when empty, idle, or ended.

Known limits (by design, or too costly to fix here):

- **Video is peer to peer.** Participants can learn each other's network addresses (a normal WebRTC trait). There is no relay-only mode, so only invite people you are happy to have see that.
- **Blocking is not absolute.** Someone with a new browser profile and a different network can come back. Lock the meeting, or use a password, if that matters.
- **Look-alike names** using other alphabets (for example a Cyrillic "і" instead of "i") are not detected. The host is always labelled **Host**.
- **People behind one shared address** (an office, or a proxy without `TRUST_PROXY`) share the same guess and room limits.
- It does not record anything and keeps nothing on disk. Closing the server ends all meetings.
- Anyone who has the link (and password, if set) can ask to join. Treat the link like a key.

## Tests

```powershell
npm test      # 63 checks of the room rules and the security behaviour; starts its own server on a spare port
```

`test/qa-*.js` and `test/sec-*.js` are the exploratory probes the reviewers wrote. They print findings instead of passing or failing, and several describe behaviour that has since been fixed or changed on purpose (for example "automatic place for the first guest"). Use `npm test` as the source of truth.

## Files

```
server.js            the whole server (HTTP, WebSocket, rooms, rules)
public/              the web app (index.html, app.js, style.css; no build step)
start.ps1 / .bat     helpers for Windows
test/smoke.js        automated checks
tools/               put cloudflared.exe here for start-public.bat
```
