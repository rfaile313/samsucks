// Sign in with a plex.tv/link code (or by scanning the QR code with a phone),
// then pick a server.
import qrcode from '../vendor/qrcode.js';
import { h, setText } from '../util/dom.js';
import { createPin, checkPin, linkPinUrl, getUser, getServers, connect } from '../plex/auth.js';
import { signIn, useServer, session } from '../session.js';
import * as router from '../router.js';
import { error, log } from '../util/log.js';
import { useAmbience } from '../ui/backdrop.js';

export function LoginScreen({ onDone }) {
  const el = h('div', 'screen login');
  const ambience = useAmbience({ topLeft: '3a1518', topRight: '161922', bottomLeft: '1b1f2b', bottomRight: '2a1012' });
  const left = h('div', 'login-art', el);
  const art = h('img', '', left);
  art.src = 'img/mascot-512.png';
  const panel = h('div', 'login-panel', el);
  h('h1', 'login-title', panel).textContent = 'Sign in to Plex';
  const steps = h('ol', 'login-steps', panel);
  h('li', '', steps).innerHTML = 'On your phone or computer, go to <b>plex.tv/link</b>';
  h('li', '', steps).textContent = 'Enter this code:';
  const code = h('div', 'login-code', panel);
  const qrWrap = h('div', 'login-qr', panel);
  const qrBox = h('div', 'login-qr-box', qrWrap);
  h('div', 'login-qr-label', qrWrap).textContent = 'or scan to sign in';
  const status = h('div', 'login-status', panel);

  let timer = 0;
  let alive = true;
  let attempt = 0;

  async function start() {
    clearTimeout(timer);
    const current = ++attempt;
    const active = () => alive && current === attempt;
    try {
      setText(status, 'Requesting a Plex link code…');
      setText(code, '');
      qrBox.innerHTML = '';
      const pin = await createPin();
      if (!active()) return;
      setText(code, pin.code);
      setText(status, 'Waiting for Plex sign-in…');
      try {
        const qr = qrcode(0, 'M');
        qr.addData(linkPinUrl(pin.code));
        qr.make();
        qrBox.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
      } catch (e) { error('QR rendering unavailable'); }
      const expires = Date.now() + (pin.expiresIn || 900) * 1000 - 5000;
      const poll = async () => {
        if (!active()) return;
        if (Date.now() > expires) { start(); return; }
        try {
          const token = await checkPin(pin.id);
          if (!active()) return;
          if (token) {
            try { await finish(token, active); }
            catch (e) {
              if (active()) setText(status, 'Plex sign-in or server connection failed. Press OK to retry.');
            }
            return;
          }
        } catch (e) {
          if (!active()) return;
          error('pin poll failed', e);
          setText(status, 'Could not check Plex sign-in. Retrying…');
        }
        timer = setTimeout(poll, 2000);
      };
      timer = setTimeout(poll, 2000);
    } catch (e) {
      if (!active()) return;
      error('createPin failed', e);
      setText(status, 'Can\'t reach plex.tv. Retrying…');
      timer = setTimeout(start, 4000);
    }
  }

  async function finish(token, active) {
    setText(status, 'Signed in. Finding your servers…');
    const user = await getUser(token);
    if (!active()) return;
    signIn(token, user);
    log('signed in as', session.user.title);
    const servers = await getServers(token);
    if (!active()) return;
    if (!servers.length) {
      setText(status, 'No Plex Media Servers on this account.');
      return;
    }
    if (servers.length === 1) {
      setText(status, 'Connecting to ' + servers[0].name + '…');
      const uri = await connect(servers[0]);
      if (!active()) return;
      useServer(servers[0], uri);
      onDone();
      return;
    }
    router.replace(ServerPicker({ servers, onDone }));
  }

  start();

  return {
    el,
    name: 'login',
    onShow() { ambience.restore(); },
    onKey(action) {
      if (action === 'enter') { start(); return true; }
      return false;
    },
    destroy() {
      alive = false;
      clearTimeout(timer);
    },
  };
}

export function ServerPicker({ servers, onDone }) {
  const el = h('div', 'screen picker');
  const ambience = useAmbience();
  h('h1', 'picker-title', el).textContent = 'Choose a server';
  const list = h('div', 'picker-list', el);
  const status = h('div', 'login-status', el);
  const buttons = servers.map(s => {
    const b = h('div', 'btn btn-wide', list);
    h('span', '', b).textContent = s.name;
    h('small', '', b).textContent = s.owned ? 'Your server' : 'Shared by ' + (s.sourceTitle || 'a friend');
    return b;
  });
  let index = 0;
  let connecting = false;
  let active = true;
  const render = () => buttons.forEach((b, i) => b.classList.toggle('focus', i === index));
  render();

  return {
    el,
    name: 'picker',
    destroy() { active = false; },
    onShow() { ambience.restore(); },
    onKey(action) {
      if (action === 'up' || action === 'down') {
        index = Math.max(0, Math.min(servers.length - 1, index + (action === 'down' ? 1 : -1)));
        render();
        return true;
      }
      if (action === 'enter') {
        if (connecting) return true;
        connecting = true;
        const s = servers[index];
        setText(status, 'Connecting to ' + s.name + '…');
        connect(s).then(uri => {
          if (!active) return;
          useServer(s, uri);
          onDone();
        }, e => {
          connecting = false;
          if (active) setText(status, e.message + '. Press OK to retry.');
        });
        return true;
      }
      return false;
    },
  };
}
