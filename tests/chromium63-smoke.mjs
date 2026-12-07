import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const browser = process.env.CHROMIUM63;
if (!browser) throw new Error('Set CHROMIUM63 to a Chromium 63 executable and run npm run build first.');
const run = promisify(execFile);
const { stdout: version } = await run(browser, ['--version']);
assert.match(version, /Chromium 63\./);

const sample = { ratingKey: '1', type: 'movie', title: 'Sample fixture', duration: 120000, viewOffset: 10000 };
const requests = {
  '/api/v2/pins': { id: 8, code: 'DEMO', expiresIn: 120 },
  '/api/v2/pins/8': { authToken: 'fixture' },
  '/api/v2/user': { title: 'Fixture user' },
  '/api/v2/resources': [{
    name: 'Fixture server', provides: 'server', clientIdentifier: 'fixture',
    accessToken: 'fixture', connections: [{ local: true, address: '127.0.0.1', port: 32400 }],
  }],
  '/identity': {},
  '/library/sections': { MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie' }] } },
  '/hubs': { MediaContainer: {
    Hub: [{ type: 'movie', title: 'Continue Watching', hubIdentifier: 'continue', size: 1, Metadata: [sample] }],
  } },
  '/library/metadata/1': { MediaContainer: { Metadata: [{
    ...sample,
    Media: [{ container: 'mkv', videoCodec: 'h264', audioCodec: 'aac', videoResolution: '1080',
      Part: [{ id: 1, key: '/part', Stream: [{ streamType: 2, codec: 'aac', selected: true }] }] }],
  }] } },
  '/:/timeline': {},
};

// Only the browser engine is real. Serve deterministic Plex responses and
// simulate the Samsung bridge so the smoke check can run on a computer.
const fixture = `
(function () {
  navigator.__defineGetter__('userAgent', function () { return 'Tizen 5.0 Chromium/63.0.3239.0'; });
  window.tizen = { tvinputdevice: { registerKey: function () {} } };
  window.webapis = { avplay: {
    open: function () {},
    setDisplayRect: function () {}, setDisplayMethod: function () {},
    setListener: function () {}, setSilentSubtitle: function () {},
    stop: function () {}, close: function () {},
    prepareAsync: function (callback) { setTimeout(callback, 10); },
    seekTo: function (position, callback) {
      if (position === 20000) document.body.setAttribute('data-seek', 'ok');
      setTimeout(callback, 10);
    },
    getTotalTrackInfo: function () { return []; },
    play: function () { document.body.setAttribute('data-playback', 'avplay'); }
  }};
  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, async) {
    return open.call(this, method, url.replace(/^https?:\\/\\/[^/]+/, location.origin), async);
  };
  var stage = 0;
  function press(code) {
    var key = new Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(key, 'keyCode', { value: code });
    document.dispatchEvent(key);
  }
  var timer = setInterval(function () {
    if (stage === 0 && document.querySelector('.login-qr-box svg')) {
      document.body.setAttribute('data-signin', 'qr');
      stage++;
    }
    if (stage === 1 && document.querySelector('.home .tile')) {
      document.body.setAttribute('data-library', 'home');
      stage++;
      press(415);
    }
    if (stage === 2 && document.body.getAttribute('data-playback')) {
      stage++;
      press(39);
    }
    if (stage === 3 && document.body.getAttribute('data-seek')) clearInterval(timer);
  }, 150);
}());
`;
let timeline = false;
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  try {
    if (pathname === '/$WEBAPIS/webapis/webapis.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end(fixture);
    } else if (Object.hasOwn(requests, pathname)) {
      if (pathname === '/:/timeline') timeline = true;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(requests[pathname]));
    } else if (pathname === '/' || /^(?:\/[\w$.-]+)+$/.test(pathname)) {
      res.end(await readFile('build/app' + (pathname === '/' ? '/index.html' : pathname)));
    } else {
      res.writeHead(404).end();
    }
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const { stdout } = await run(browser, [
    '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--virtual-time-budget=12000', '--dump-dom', url,
  ], { timeout: 30000 });
  const state = stdout.match(/<body[^>]*>/)[0];
  assert.match(state, /data-signin="qr"/);
  assert.match(state, /data-library="home"/);
  assert.match(state, /data-playback="avplay"/);
  assert.match(state, /data-seek="ok"/);
  assert.equal(timeline, true, 'the app should send Plex watch progress');
  console.log(version.trim() + ' smoke test passed for QR sign-in, server discovery, library, remote playback, seeking and progress.');
} finally { server.close(); }
