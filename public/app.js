'use strict';
/*
 * ScreenMeet client.
 *
 * Media topology: every presenter (max 2) opens one "send" connection to every other person in the
 * room. The presenter always makes the offer and the viewer answers, so there is no offer collision
 * to untangle. Each connection has a random session id (sid) so a recreated connection is never
 * confused with the old one. The server decides who may present; the UI only reflects that.
 */
(() => {
  // ------------------------------------------------------------ helpers
  const $ = (s) => document.querySelector(s);
  const VIEWS = ['v-home', 'v-join', 'v-wait', 'v-msg', 'v-room'];
  function show(id) {
    for (const v of VIEWS) $('#' + v).hidden = v !== id;
    const h1 = $('#' + id + ' h1');
    if (h1) { h1.tabIndex = -1; h1.focus(); } // screen-reader users hear the new screen
  }

  function h(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c != null) n.append(c);
    return n;
  }
  const rnd = (n) => {
    const a = crypto.getRandomValues(new Uint8Array(n));
    return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const mkStore = (area) => ({
    get(k) { try { return area.getItem(k); } catch { return null; } },
    set(k, v) { try { area.setItem(k, v); } catch { /* storage blocked */ } },
    del(k) { try { area.removeItem(k); } catch { /* ignore */ } },
  });
  const ls = mkStore(window.localStorage);
  const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 30);

  function toast(text, ms = 4500) {
    const t = h('div', { class: 'toast', text });
    $('#toasts').append(t);
    setTimeout(() => t.remove(), ms);
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { window.prompt('Copy this link:', text); return false; }
  }

  // ------------------------------------------------------------ state
  let clientId = ls.get('sm_client');
  if (!clientId || !/^[A-Za-z0-9_-]{16,64}$/.test(clientId)) { clientId = rnd(16); ls.set('sm_client', clientId); }

  const S = {
    cfg: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], publicUrl: '', minPassword: 6 },
    roomId: null, lookup: null, ws: null, phase: 'idle', // idle | connecting | waiting | in | over
    joined: false,                                        // true once the server has answered us (welcome / waiting)
    name: '', password: '', adminToken: null,
    me: null, participants: [], waiting: [], requests: [], info: {}, adminOnline: true,
    retries: 0, retryTimer: null, requested: false, requestTimer: null, peopleOpen: false,
    wasPresenter: null, busyShare: false, busyMic: false,
    seenWaiting: new Set(), seenRequests: new Set(),
  };
  let screenStream = null, screenTrack = null, micTrack = null, micOn = false;
  const sendPcs = new Map(); // peerId -> {peerId, sid, pc, vt, at}
  const recvPcs = new Map(); // peerId -> {from, sid, pc, stream, q}
  const tiles = new Map();   // participant id -> {el, video, note, cap, fs, um}

  const meP = () => S.participants.find((p) => p.id === (S.me && S.me.id));
  const amPresenter = () => !!(meP() && meP().presenter);
  const amAdmin = () => !!(S.me && S.me.isAdmin);
  const baseUrl = () => S.cfg.publicUrl || location.origin;
  const inviteUrl = () => `${baseUrl()}/r/${S.roomId}`;
  const minPw = () => S.cfg.minPassword || 6;
  const ticketKey = () => 'sm_ticket_' + S.roomId;
  const adminKey = () => 'sm_admin_' + S.roomId;

  // ------------------------------------------------------------ boot
  async function boot() {
    try { const r = await fetch('/api/config'); if (r.ok) S.cfg = { ...S.cfg, ...(await r.json()) }; } catch { /* use defaults */ }
    $('#c-pw').placeholder = `${minPw()} or more characters`;
    $('#s-pw').placeholder = `New password (${minPw()}+ characters)`;

    const m = location.pathname.match(/^\/r\/([A-Za-z0-9_-]{16,64})\/?$/);
    if (!m) {
      if (location.pathname.startsWith('/r/')) return over('This link looks incomplete', 'The invite link was cut off or mistyped. Ask the host to send it again.');
      $('#c-name').value = ls.get('sm_name') || '';
      show('v-home');
      $('#c-name').focus();
      return;
    }
    S.roomId = m[1];

    // A host recovery link (#admin=...) is only accepted if this browser has no host key for the room yet,
    // so a pasted link can never overwrite or lock out the real host.
    const hm = location.hash.match(/admin=([A-Za-z0-9_-]{20,128})/);
    if (hm) { if (!ls.get(adminKey())) ls.set(adminKey(), hm[1]); history.replaceState(null, '', location.pathname); }
    S.adminToken = ls.get(adminKey());
    S.name = cleanName(ls.get('sm_name'));

    try {
      const r = await fetch('/api/rooms/' + S.roomId);
      if (r.status === 404) {
        ls.del(adminKey()); ls.del(ticketKey());
        return over('Meeting not found', 'This meeting does not exist or has already ended. Ask the host for a new link.');
      }
      if (!r.ok) throw new Error('lookup');
      S.lookup = await r.json();
    } catch { return over('Cannot reach the server', 'Check your internet connection and try again.', 'Try again', () => location.reload()); }

    document.title = (S.lookup.title || 'Meeting') + ' - ScreenMeet';
    const hasPass = !!(S.adminToken || ls.get(ticketKey()));
    if (S.lookup.locked && !hasPass) return over('Meeting locked', 'The host has locked this meeting, so nobody new can join right now. Ask the host to unlock it.');
    if (hasPass && S.name) return connect();
    showJoin();
  }

  function showJoin(error) {
    $('#j-title').textContent = S.lookup && S.lookup.title ? S.lookup.title : 'Join meeting';
    $('#j-sub').textContent = S.adminToken ? 'You are the host of this meeting.' : 'Enter your name to join.';
    $('#j-name').value = S.name || cleanName(ls.get('sm_name'));
    const needPw = !!(S.lookup && S.lookup.passwordRequired) && !S.adminToken;
    $('#j-pwrow').hidden = !needPw;
    $('#j-pw').required = needPw;
    $('#j-pw').value = '';
    const err = $('#j-err'); err.hidden = !error; err.textContent = error || '';
    $('#j-go').disabled = false;
    show('v-join');
    (error && needPw ? $('#j-pw') : (needPw && $('#j-name').value ? $('#j-pw') : $('#j-name'))).focus();
  }

  // ------------------------------------------------------------ start a meeting
  $('#f-create').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#c-err'), btn = $('#c-go');
    const fail = (t) => { err.textContent = t; err.hidden = false; btn.disabled = false; $('#c-name').focus(); };
    err.hidden = true; btn.disabled = true;
    const name = cleanName($('#c-name').value);
    const pw = $('#c-pw').value;
    if (!name) return fail('Please enter your name.');
    if (pw && pw.length < minPw()) return fail(`The password must be at least ${minPw()} characters.`);
    try {
      const r = await fetch('/api/rooms', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: $('#c-title').value.trim(), password: pw || undefined, requireApproval: $('#c-approve').checked }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        return fail(r.status === 429 ? 'Too many meetings started from your network. Please try again later.'
          : r.status === 503 ? 'The server is busy. Please try again in a few minutes.'
          : body.message || 'Could not start the meeting.');
      }
      ls.set('sm_name', name);
      ls.set('sm_admin_' + body.roomId, body.adminToken);
      location.assign('/r/' + body.roomId);
    } catch { fail('Could not reach the server.'); }
  });

  // ------------------------------------------------------------ join
  $('#f-join').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = cleanName($('#j-name').value);
    if (!name) { const err = $('#j-err'); err.textContent = 'Please enter your name.'; err.hidden = false; $('#j-name').focus(); return; }
    S.name = name;
    S.password = $('#j-pw').value;
    ls.set('sm_name', S.name);
    $('#j-go').disabled = true;
    connect();
  });
  $('#w-cancel').addEventListener('click', () => {
    S.phase = 'over';
    if (S.ws) { try { S.ws.send(JSON.stringify({ type: 'leave' })); } catch { /* closed */ } S.ws.close(); }
    over('You left the waiting room', 'You can use the invite link again whenever you like.', 'Join again', () => location.reload());
  });

  function setWait(title, text) { $('#w-title').textContent = title; $('#w-text').textContent = text; show('v-wait'); }

  function over(title, text, btnText, btnFn) {
    S.phase = 'over';
    clearTimeout(S.retryTimer);
    cleanupMedia();
    if (S.ws) { const w = S.ws; S.ws = null; try { w.close(); } catch { /* closed */ } }
    document.title = 'ScreenMeet';
    $('#m-title').textContent = title; $('#m-text').textContent = text;
    const b = $('#m-btn');
    b.hidden = !btnText; b.textContent = btnText || ''; b.onclick = btnFn || null;
    show('v-msg');
  }

  // ------------------------------------------------------------ connection
  function connect() {
    clearTimeout(S.retryTimer);
    if (!S.joined) { S.phase = 'connecting'; setWait('Connecting…', 'Just a moment.'); }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    S.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({
      type: 'hello', room: S.roomId, clientId, name: S.name,
      password: S.password || undefined, adminToken: S.adminToken || undefined,
      ticket: ls.get(ticketKey()) || undefined,
    }));
    ws.onmessage = (ev) => {
      if (S.ws !== ws) return;
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      onMessage(msg);
    };
    ws.onclose = () => { if (S.ws === ws) onClose(); };
  }

  function onClose() {
    if (S.phase === 'over') return;
    if (S.joined) {                       // we had been in (or waiting): keep trying quietly
      S.retries++;
      if (S.retries > 12) return over('Connection lost', 'We could not reconnect. Check your network and try again.', 'Reload', () => location.reload());
      if (S.phase === 'in') setConn('Reconnecting…', false);
      S.retryTimer = setTimeout(connect, Math.min(1000 * 2 ** (S.retries - 1), 8000));
    } else {
      over('Cannot connect', 'We could not reach the meeting. Check your connection and try again.', 'Try again', () => location.reload());
    }
  }

  function send(obj) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj)); }

  function onMessage(msg) {
    switch (msg.type) {
      case 'welcome': {
        if (!S.me || S.me.id !== msg.you.id) { closeAllPeers(); S.participants = []; S.wasPresenter = null; } // new seat = all old connections are dead
        S.me = msg.you; S.phase = 'in'; S.joined = true; S.retries = 0; S.password = '';
        if (msg.ticket) ls.set(ticketKey(), msg.ticket);
        enterRoom(); break;
      }
      case 'ticket': if (msg.ticket) ls.set(ticketKey(), msg.ticket); break;
      case 'waiting':
        if (S.phase === 'in') { cleanupMedia(); S.me = null; S.participants = []; S.wasPresenter = null; document.title = 'ScreenMeet'; }
        S.phase = 'waiting'; S.joined = true; S.retries = 0;
        setWait('Waiting for the host', msg.adminOnline ? 'The host will let you in shortly.' : 'The host is not in the meeting right now. Please wait here or try again later.');
        break;
      case 'state': onState(msg); break;
      case 'signal': onSignal(msg); break;
      case 'presenter-revoked':
        stopShare(); stopMic(); S.wasPresenter = false; toast('The host turned off your permission to share.'); break;
      case 'request-declined':
        S.requested = false; clearTimeout(S.requestTimer); renderControls(); toast('The host did not allow sharing right now.'); break;
      case 'kicked':
        ls.del(ticketKey());
        over('You were removed', 'The host removed you from this meeting.' + (msg.blocked ? ' You cannot rejoin.' : ''), msg.blocked ? null : 'Ask to join again', () => location.reload()); break;
      case 'denied':
        ls.del(ticketKey());
        over('Not admitted', 'The host did not let you in.', 'Ask to join again', () => location.reload()); break;
      case 'ended':
        ls.del(ticketKey()); ls.del(adminKey());
        over('Meeting ended', 'The host ended this meeting.'); break;
      case 'replaced':
        over('Opened somewhere else', 'This meeting was opened in another tab or window. Only one can be active at a time.', 'Use this tab', () => location.reload()); break;
      case 'error': onError(msg); break;
    }
  }

  function onError(msg) {
    if (msg.soft) {
      if (msg.code === 'presenter-limit') {
        const who = Array.isArray(msg.holders) && msg.holders.length ? ` (${msg.holders.join(' and ')})` : '';
        settingsNote(`Two people can already share${who}. Stop allowing one of them first.`, true);
      } else if (msg.code === 'full') settingsNote('The meeting is full.', true);
      else if (msg.code === 'bad-password') settingsNote(`The password must be ${minPw()} to 128 characters.`, true);
      else settingsNote('That action is not allowed.', true);
      return;
    }
    S.phase = 'idle';
    if (S.ws) { const w = S.ws; S.ws = null; try { w.close(); } catch { /* closed */ } }
    switch (msg.code) {
      case 'no-room': ls.del(adminKey()); ls.del(ticketKey()); over('Meeting not found', 'This meeting does not exist or has already ended.'); break;
      case 'bad-password': ls.del(ticketKey()); S.joined = false; showJoin('That password is not right.'); break;
      case 'too-many-attempts': over('Too many attempts', 'Too many wrong passwords. Please wait a few minutes and try again.', 'Try again', () => location.reload()); break;
      case 'locked': over('Meeting locked', 'The host has locked this meeting, so nobody new can join right now.'); break;
      case 'blocked': over('Cannot join', 'You cannot join this meeting.'); break;
      case 'full': over('Meeting full', 'This meeting has reached its limit of people.', 'Try again', () => location.reload()); break;
      default: over('Cannot join', 'Something went wrong. Please try again.', 'Try again', () => location.reload());
    }
  }

  // ------------------------------------------------------------ room state + rendering
  function enterRoom() {
    show('v-room');
    $('#b-settings').hidden = !amAdmin();
    $('#main').focus();
    setConn('Connected', true);
  }

  function setConn(text, ok) { const c = $('#r-conn'); c.textContent = text; c.classList.toggle('ok', !!ok); }

  function onState(msg) {
    if (S.phase !== 'in') return;
    S.participants = msg.participants || [];
    S.waiting = msg.waiting || []; S.requests = msg.requests || [];
    S.info = msg.room || {}; S.adminOnline = !!msg.adminOnline;
    setConn('Connected', true);

    const mine = meP();
    if (mine) {
      if (mine.presenter) {
        S.requested = false; clearTimeout(S.requestTimer);
        if (S.wasPresenter === false && !amAdmin()) toast('The host allowed you to share. Click “Share screen” when you are ready.');
      }
      S.wasPresenter = !!mine.presenter;
      if (!mine.presenter) { if (screenTrack) stopShare(); if (micOn) stopMic(); }
      else if (mine.sharing !== !!screenTrack || mine.mic !== micOn) announceStatus(); // heal after reconnect
    }

    if (amAdmin()) {
      let attention = false;
      for (const w of S.waiting) if (!S.seenWaiting.has(w.id)) { S.seenWaiting.add(w.id); toast(`${w.name} is waiting to join.`); attention = true; }
      for (const r of S.requests) if (!S.seenRequests.has(r.id)) { S.seenRequests.add(r.id); toast(`${r.name} is asking to share.`); attention = true; }
      if (attention) setPeopleOpen(true);
    }
    syncPeers();
    renderAll();
  }

  function renderAll() { renderHeader(); renderPeople(); renderControls(); renderTiles(); renderSettings(); }

  function renderHeader() {
    const title = S.info.title || 'Meeting';
    $('#r-title').textContent = title;
    $('#r-lock').hidden = !S.info.locked;
    $('#r-share').hidden = !amPresenter();
    $('#r-away').hidden = S.adminOnline || amAdmin();
    $('#n-people').textContent = String(S.participants.length);
    const att = amAdmin() ? S.waiting.length + S.requests.length : 0;
    $('#n-people').classList.toggle('alert', att > 0);
    $('#b-people').setAttribute('aria-label', `People, ${S.participants.length} in the meeting` + (att ? `, ${att} need attention` : ''));
    document.title = (att ? `(${att}) ` : '') + title + ' - ScreenMeet';
  }

  function setPeopleOpen(open) {
    S.peopleOpen = open;
    $('#people').hidden = !open;
    $('#b-people').setAttribute('aria-expanded', String(open));
  }
  function closePeople() { const had = $('#people').contains(document.activeElement); setPeopleOpen(false); if (had) $('#b-people').focus(); }
  $('#b-people').addEventListener('click', () => (S.peopleOpen ? closePeople() : setPeopleOpen(true)));
  $('#b-people-close').addEventListener('click', closePeople);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.peopleOpen && !$('#dlg').open) closePeople(); });

  function renderPeople() {
    const aside = $('#people');
    const active = document.activeElement;
    const focusKey = aside.contains(active) && active.dataset ? active.dataset.key : null;
    const hadFocus = aside.contains(active) && active !== aside;
    const admin = amAdmin();
    $('#sec-waiting').hidden = !(admin && S.waiting.length);
    $('#sec-requests').hidden = !(admin && S.requests.length);

    const btn = (key, cls, text, label, fn) => h('button', { class: 'small ' + cls, text, 'aria-label': label, 'data-key': key, onclick: fn });

    const lw = $('#list-waiting'); lw.replaceChildren();
    for (const w of S.waiting) {
      lw.append(h('li', {},
        h('span', { class: 'nm', text: w.name }),
        btn('admit-' + w.id, 'primary', 'Let in', `Let ${w.name} in`, () => send({ type: 'admit', id: w.id })),
        btn('deny-' + w.id, '', 'Decline', `Decline ${w.name}`, () => send({ type: 'deny', id: w.id }))));
    }
    const lr = $('#list-requests'); lr.replaceChildren();
    for (const r of S.requests) {
      lr.append(h('li', {},
        h('span', { class: 'nm', text: r.name }),
        btn('allow-' + r.id, 'primary', 'Allow to share', `Allow ${r.name} to share`, () => send({ type: 'set-presenter', id: r.id, value: true })),
        btn('dismiss-' + r.id, '', 'Not now', `Decline ${r.name}'s request`, () => send({ type: 'dismiss-request', id: r.id }))));
    }

    const rank = (p) => (p.id === S.me.id ? 0 : p.isAdmin ? 1 : p.presenter ? 2 : 3);
    const sorted = [...S.participants].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const lm = $('#list-members'); lm.replaceChildren();
    for (const p of sorted) {
      const self = p.id === S.me.id;
      const li = h('li', {}, h('span', { class: 'nm', text: p.name + (self ? ' (you)' : '') }));
      if (p.isAdmin) li.append(h('span', { class: 'tag host', text: 'Host' }));
      if (p.presenter) li.append(h('span', { class: 'tag', text: 'Can share' }));
      if (p.sharing) li.append(h('span', { class: 'tag live', text: 'Sharing' }));
      if (p.mic) li.append(h('span', { class: 'tag live', text: 'Mic on' }));
      if (admin) {
        li.append(btn('pres-' + p.id, '', p.presenter ? 'Stop allowing to share' : 'Allow to share',
          `${p.presenter ? 'Stop allowing' : 'Allow'} ${p.name} to share`,
          () => send({ type: 'set-presenter', id: p.id, value: !p.presenter })));
        if (!self) {
          li.append(btn('kick-' + p.id, 'danger', 'Remove', `Remove ${p.name}`,
            () => { if (confirm(`Remove ${p.name} from the meeting? They can ask to join again.`)) send({ type: 'kick', id: p.id }); }));
          li.append(btn('block-' + p.id, 'danger', 'Remove & block', `Remove and block ${p.name}`,
            () => { if (confirm(`Remove ${p.name} and stop them coming back to this meeting?\n\nThis works by internet connection and browser, so it can also stop other people on the same network from joining.`)) send({ type: 'kick', id: p.id, block: true }); }));
        }
      }
      lm.append(li);
    }
    $('#slots').textContent = `${S.info.slotsUsed || 0} of ${S.info.slotsMax || 2} sharing places in use.` + (admin ? '' : ' Only the host can change who may share.');

    if (hadFocus) { // the list was rebuilt: put keyboard focus back where it was
      const again = focusKey && aside.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
      (again || aside).focus();
    }
  }

  function renderControls() {
    const pres = amPresenter();
    const b = $('#b-share');
    const waitingForHost = !pres && !amAdmin() && S.requested;
    b.textContent = pres ? (screenTrack ? 'Stop sharing' : 'Share screen') : amAdmin() ? 'Allow me to share' : (S.requested ? 'Request sent' : 'Ask to share');
    b.setAttribute('aria-disabled', String(waitingForHost || S.busyShare));
    b.classList.toggle('danger', pres && !!screenTrack);
    b.classList.toggle('primary', !(pres && screenTrack));
    const m = $('#b-mic');
    m.hidden = !pres;
    m.textContent = micOn ? 'Microphone on' : 'Microphone off';
    m.setAttribute('aria-disabled', String(S.busyMic));
    m.classList.toggle('on', micOn);
  }

  function tryPlay(t, self) {
    const p = t.video.play();
    if (p && p.catch) p.catch(() => {
      if (self) return;                       // autoplay with sound was blocked: start muted, let the person unmute
      t.video.muted = true; t.um.hidden = false;
      t.video.play().catch(() => {});
    });
  }

  function renderTiles() {
    const want = S.participants.filter((p) => {
      if (!p.presenter) return false;
      return p.id === S.me.id ? !!(screenTrack || micOn) : (p.sharing || p.mic);
    });
    const ids = new Set(want.map((p) => p.id));
    for (const [id, t] of tiles) if (!ids.has(id)) { t.video.srcObject = null; t.el.remove(); tiles.delete(id); }

    for (const p of want) {
      const self = p.id === S.me.id;
      let t = tiles.get(p.id);
      if (!t) {
        const video = h('video', { autoplay: true, playsinline: true });
        if (self) video.muted = true;
        const note = h('div', { class: 'note' });
        const cap = h('div', { class: 'cap' });
        const fs = h('button', { class: 'fs small', text: 'Full screen', onclick: () => { const el = t.el; if (el.requestFullscreen) el.requestFullscreen().catch(() => {}); } });
        const um = h('button', { class: 'um primary', text: 'Click to hear audio', hidden: true, onclick: () => { t.video.muted = false; um.hidden = true; t.video.play().catch(() => {}); } });
        const el = h('div', { class: 'tile' }, video, note, cap, fs, um);
        t = { el, video, note, cap, fs, um }; tiles.set(p.id, t); $('#stage').append(el);
      }
      const stream = self ? screenStream : (recvPcs.get(p.id) || {}).stream;
      const showVideo = self ? !!screenTrack : p.sharing;
      if (t.video.srcObject !== (stream || null)) { t.video.srcObject = stream || null; if (stream) tryPlay(t, self); }
      t.el.classList.toggle('novideo', !showVideo);
      t.el.classList.toggle('pip', self && want.length > 1);
      const r = recvPcs.get(p.id);
      const state = r && r.pc.connectionState;
      t.note.textContent = !showVideo ? 'Audio only'
        : self ? ''
        : state === 'failed' ? 'Could not connect to this screen. A strict network or firewall may be blocking it. Try another network or ask the host about a relay server.'
        : (!r || state !== 'connected' ? 'Connecting…' : '');
      t.cap.textContent = `${p.name}${self ? ' (you)' : ''}${showVideo ? '' : ' (audio only)'}${p.mic ? ' · mic on' : ''}`;
      t.fs.setAttribute('aria-label', `Full screen: ${p.name}${self ? ' (you)' : ''}`);
    }

    const none = want.length === 0;
    $('#empty').hidden = !none;
    $('#stage').hidden = none;
    if (none) {
      $('#empty-p').textContent = amPresenter() ? 'Click “Share screen” to show yours.'
        : amAdmin() ? 'Click “Allow me to share” to give yourself a sharing place, or allow someone else from the People list.'
        : 'Only people the host allows can share. Use “Ask to share” if you need to.';
    }
    $('#stage').dataset.count = String(want.length);
  }

  // ------------------------------------------------------------ media: presenting
  function announceStatus() { if (amPresenter()) send({ type: 'status', sharing: !!screenTrack, mic: micOn }); }

  async function startShare() {
    if (!amPresenter() || screenTrack || S.busyShare) return;
    S.busyShare = true; renderControls();
    try {
      try {
        screenStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: false });
      } catch (e) {
        toast(e && e.name === 'NotAllowedError' ? 'Screen sharing was cancelled or blocked by the browser.' : 'Could not start screen sharing.');
        return;
      }
      if (!amPresenter() || S.phase !== 'in') { screenStream.getTracks().forEach((t) => t.stop()); screenStream = null; return; }
      screenTrack = screenStream.getVideoTracks()[0];
      screenTrack.contentHint = 'detail';
      screenTrack.onended = stopShare;
      announceStatus(); syncPeers(); applyTracksAll();
    } finally { S.busyShare = false; renderAll(); }
  }

  function stopShare() {
    if (!screenTrack && !screenStream) return;
    if (screenStream) screenStream.getTracks().forEach((t) => t.stop());
    screenStream = null; screenTrack = null;
    announceStatus(); syncPeers(); applyTracksAll(); renderAll();
  }

  async function startMic() {
    if (!amPresenter() || micOn || S.busyMic) return;
    S.busyMic = true; renderControls();
    try {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        micTrack = s.getAudioTracks()[0];
      } catch { toast('Could not use the microphone. Check the browser permission.'); return; }
      if (!amPresenter() || S.phase !== 'in') { micTrack.stop(); micTrack = null; return; }
      micOn = true;
      announceStatus(); syncPeers(); applyTracksAll();
    } finally { S.busyMic = false; renderAll(); }
  }

  function stopMic() {
    if (!micOn && !micTrack) return;
    if (micTrack) micTrack.stop();
    micTrack = null; micOn = false;
    announceStatus(); syncPeers(); applyTracksAll(); renderAll();
  }

  $('#b-share').addEventListener('click', () => {
    if (amPresenter()) { screenTrack ? stopShare() : startShare(); return; }
    if (amAdmin()) { send({ type: 'set-presenter', id: S.me.id, value: true }); return; }  // the host can always give themself a place if one is free
    if (S.requested) return;
    send({ type: 'request-share' });
    S.requested = true; renderControls();
    toast('Request sent. The host can allow you to share.');
    clearTimeout(S.requestTimer);
    S.requestTimer = setTimeout(() => { S.requested = false; renderControls(); }, 30e3);
  });
  $('#b-mic').addEventListener('click', () => (micOn ? stopMic() : startMic()));

  // ------------------------------------------------------------ media: connections
  function applyTracks(e) {
    e.vt.sender.replaceTrack(screenTrack || null).catch(() => {});
    e.at.sender.replaceTrack(micOn && micTrack ? micTrack : null).catch(() => {});
  }
  function applyTracksAll() { for (const e of sendPcs.values()) applyTracks(e); }

  function sendSignal(to, dir, kind, sid, data) { send({ type: 'signal', to, dir, kind, sid, data }); }

  function ensureSend(peerId) {
    if (sendPcs.has(peerId)) return;
    const sid = rnd(9);
    const pc = new RTCPeerConnection({ iceServers: S.cfg.iceServers });
    const e = { peerId, sid, pc, vt: pc.addTransceiver('video', { direction: 'sendonly' }), at: pc.addTransceiver('audio', { direction: 'sendonly' }) };
    applyTracks(e);
    pc.onicecandidate = (ev) => sendSignal(peerId, 'send', 'ice', sid, ev.candidate ? ev.candidate.toJSON() : null);
    pc.onnegotiationneeded = async () => {
      try { await pc.setLocalDescription(); sendSignal(peerId, 'send', 'offer', sid, { type: 'offer', sdp: pc.localDescription.sdp }); }
      catch (err) { console.warn('offer failed', err); }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && sendPcs.get(peerId) === e) {
        closeSend(peerId);
        setTimeout(syncPeers, 1500); // recreate if still wanted
      }
    };
    sendPcs.set(peerId, e);
  }
  function closeSend(id) { const e = sendPcs.get(id); if (e) { e.pc.onconnectionstatechange = null; e.pc.close(); sendPcs.delete(id); } }
  function closeRecv(id) { const e = recvPcs.get(id); if (e) { e.pc.onconnectionstatechange = null; e.pc.close(); recvPcs.delete(id); } }
  function closeAllPeers() {
    for (const id of [...sendPcs.keys()]) closeSend(id);
    for (const id of [...recvPcs.keys()]) closeRecv(id);
    for (const t of tiles.values()) { t.video.srcObject = null; t.el.remove(); }
    tiles.clear();
  }

  function syncPeers() {
    if (!S.me) return;
    const byId = new Map(S.participants.map((p) => [p.id, p]));
    for (const id of [...recvPcs.keys()]) { const p = byId.get(id); if (!p || !p.presenter) closeRecv(id); }

    const active = amPresenter() && !!(screenTrack || micOn);
    const want = new Set(active ? S.participants.filter((p) => p.id !== S.me.id).map((p) => p.id) : []);
    for (const id of [...sendPcs.keys()]) if (!want.has(id)) closeSend(id);
    for (const id of want) ensureSend(id);
  }

  function createRecv(from, sid) {
    const pc = new RTCPeerConnection({ iceServers: S.cfg.iceServers });
    const e = { from, sid, pc, stream: new MediaStream(), q: Promise.resolve() };
    pc.ontrack = (ev) => { e.stream.addTrack(ev.track); renderTiles(); };
    pc.onicecandidate = (ev) => sendSignal(from, 'recv', 'ice', sid, ev.candidate ? ev.candidate.toJSON() : null);
    pc.onconnectionstatechange = renderTiles;
    recvPcs.set(from, e);
    return e;
  }

  function onSignal(msg) {
    const sender = S.participants.find((p) => p.id === msg.from);
    if (!sender) return;
    if (msg.dir === 'send') {                       // a presenter is sending to me
      if (!sender.presenter) return;                // ignore media from anyone who may not present
      let e = recvPcs.get(msg.from);
      if (msg.kind === 'offer') {
        if (e && e.sid !== msg.sid) { closeRecv(msg.from); e = null; }
        if (!e) e = createRecv(msg.from, msg.sid);
        const r = e;
        r.q = r.q.then(async () => {
          await r.pc.setRemoteDescription(msg.data);
          await r.pc.setLocalDescription();
          sendSignal(msg.from, 'recv', 'answer', r.sid, { type: 'answer', sdp: r.pc.localDescription.sdp });
        }).catch((err) => console.warn('answer failed', err));
      } else if (msg.kind === 'ice' && e && e.sid === msg.sid) {
        e.q = e.q.then(() => e.pc.addIceCandidate(msg.data || undefined)).catch(() => {});
      }
    } else if (msg.dir === 'recv') {                // a viewer is answering my offer
      const e = sendPcs.get(msg.from);
      if (!e || e.sid !== msg.sid) return;
      if (msg.kind === 'answer') e.pc.setRemoteDescription(msg.data).catch((err) => console.warn('bad answer', err));
      else if (msg.kind === 'ice') e.pc.addIceCandidate(msg.data || undefined).catch(() => {});
    }
  }

  function cleanupMedia() {
    if (screenStream) screenStream.getTracks().forEach((t) => t.stop());
    if (micTrack) micTrack.stop();
    screenStream = screenTrack = micTrack = null; micOn = false;
    closeAllPeers();
  }

  // ------------------------------------------------------------ header buttons
  $('#b-invite').addEventListener('click', async () => {
    const ok = await copy(inviteUrl());
    if (ok) toast(S.info.passwordSet ? 'Invite link copied. Share the password separately.' : 'Invite link copied.');
  });
  $('#b-leave').addEventListener('click', () => {
    send({ type: 'leave' });
    over('You left the meeting', 'You can rejoin any time with the invite link.', 'Rejoin', () => location.reload());
  });

  // ------------------------------------------------------------ host settings
  const dlg = $('#dlg');
  function settingsNote(text, isError) {
    if (dlg.open) { const s = $('#s-status'); s.textContent = text; s.style.color = isError ? '#ff8a80' : ''; }
    else toast(text);
  }
  $('#b-settings').addEventListener('click', () => { $('#s-status').textContent = ''; renderSettings(true); dlg.showModal(); });
  function renderSettings(force) {
    if (!amAdmin() || (!dlg.open && !force)) return;
    if (document.activeElement !== $('#s-title')) $('#s-title').value = S.info.title || '';
    $('#s-approve').checked = !!S.info.requireApproval;
    $('#s-lock').checked = !!S.info.locked;
    $('#s-pw-state').textContent = S.info.passwordSet ? 'A password is set. People must enter it to join.' : 'No password. Anyone with the link can ask to join.';
    $('#s-pw-clear').disabled = !S.info.passwordSet;
  }
  $('#s-title-save').addEventListener('click', () => { send({ type: 'settings', title: $('#s-title').value.trim() }); settingsNote('Meeting name saved.'); });
  $('#s-pw-save').addEventListener('click', () => {
    const v = $('#s-pw').value;
    if (v.length < minPw()) return settingsNote(`The password must be at least ${minPw()} characters.`, true);
    send({ type: 'settings', password: v }); $('#s-pw').value = ''; settingsNote('Password set. New people will need it. People already in are not asked again.');
  });
  $('#s-pw-clear').addEventListener('click', () => { send({ type: 'settings', password: null }); settingsNote('Password removed. Anyone with the link can ask to join.'); });
  $('#s-approve').addEventListener('change', (e) => {
    send({ type: 'settings', requireApproval: e.target.checked });
    settingsNote(e.target.checked ? 'Waiting room on. New people wait until you let them in.' : 'Waiting room off. New people join straight away, and anyone waiting is let in.');
  });
  $('#s-lock').addEventListener('change', (e) => {
    send({ type: 'settings', locked: e.target.checked });
    settingsNote(e.target.checked ? 'Meeting locked. Nobody new can join.' : 'Meeting unlocked.');
  });
  $('#s-admin-link').addEventListener('click', async () => {
    if (!S.adminToken) return settingsNote('The recovery link is only available in the browser that started the meeting.', true);
    if (await copy(`${inviteUrl()}#admin=${S.adminToken}`)) settingsNote('Host recovery link copied. Keep it private: anyone who has it can take over as host.');
  });
  $('#s-end').addEventListener('click', () => {
    if (confirm('End this meeting for everyone? The invite link will stop working.')) { dlg.close(); send({ type: 'end' }); }
  });

  boot();
})();
