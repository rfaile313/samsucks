import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'acorn';
import { playbackMode } from '../app/js/player/capabilities.js';

test('release and development widgets parse as classic ES2017 scripts', () => {
  for (const dev of [true, false]) {
    execFileSync(process.execPath, ['scripts/build.mjs', ...(dev ? ['--dev'] : [])], {
      env: { ...process.env, DEV_HOST: '127.0.0.1:8790' },
    });
    const html = readFileSync('build/app/index.html', 'utf8');
    const manifest = readFileSync('build/app/config.xml', 'utf8');
    const bundle = readFileSync('build/app/samsucks.js', 'utf8');
    const bootstrap = readFileSync('build/app/startup.js', 'utf8');
    for (const script of [bundle, bootstrap]) parse(script, { ecmaVersion: 2017, sourceType: 'script' });
    assert.match(manifest, /id="SamSucks01.samsucks" package="SamSucks01" required_version="5.0"/);
    assert.match(html, /<script defer id="app-bundle" src="samsucks.js"><\/script>/);
    assert.doesNotMatch(html, /modulepreload|type="module"/);
    assert.equal(bundle.includes('__bench'), dev);
    assert.equal(bundle.includes('127.0.0.1:8790'), dev);
    assert.equal(existsSync('build/app/js'), false);
  }
});

test('startup diagnostics handle a bundle load error or a timeout', () => {
  for (const timedOut of [false, true]) {
    const events = {};
    const splash = {};
    const status = {};
    let timeout;
    const context = {
      navigator: { userAgent: 'Tizen 5.0 Chrome/63.0.3239.0' },
      window: { addEventListener: (type, listener) => { events[type] = listener; } },
      document: {
        getElementById: id => id === 'splash' ? splash : status,
        addEventListener() {},
      },
      setTimeout: callback => { timeout = callback; },
      clearTimeout() {},
      console: { error() {} },
    };
    runInNewContext(readFileSync('app/js/startup.js', 'utf8'), context);
    events.error({ target: { id: 'samsung-api' } });
    assert.equal(status.textContent, undefined);
    if (timedOut) timeout();
    else events.error({ target: { id: 'app-bundle' } });
    assert.equal(splash.className, 'startup-failed');
    assert.match(status.textContent, /Chrome\/63.*Press OK to retry/);
  }
});

test('device-specific playback preserves direct play and escalates as needed', () => {
  const old = { userAgent: 'Tizen 5.0 Chrome/63.0.3239.0', isTV: true, uhd: true };
  const newer = { ...old, userAgent: 'Tizen 6.5 Chrome/85.0.4183.93' };
  const media = { container: 'mkv', videoCodec: 'hevc', audioCodec: 'aac', videoResolution: '4k' };
  assert.equal(playbackMode(media, null, true, old), 'direct');
  assert.equal(playbackMode(media, { codec: 'dca' }, true, old), 'stream');
  assert.equal(playbackMode(media, null, false, old), 'transcode');
  assert.equal(playbackMode(media, null, true, { ...old, uhd: false }), 'transcode');
  assert.equal(playbackMode({ ...media, videoCodec: 'av1' }, null, true, old), 'transcode');
  assert.equal(playbackMode({ ...media, videoCodec: 'av1' }, null, true, newer), 'direct');
});

test('Plex request timeouts work without AbortController, and preserve HTTP status', async () => {
  const previousWindow = globalThis.window;
  const previousXHR = globalThis.XMLHttpRequest;
  globalThis.__SS_VERSION__ = "0.1.1";
  globalThis.__SS_DEV__ = false;
  globalThis.__SS_DEV_HOST__ = "";
  globalThis.__SS_DEV_PLEX_URL__ = "";
  globalThis.window = {};
  let xhr;
  globalThis.XMLHttpRequest = class {
    constructor() { xhr = this; }
    open() {}
    setRequestHeader() {}
    send() {}
  };
  try {
    const { request } = await import('../app/js/plex/client.js');
    const { linkPinUrl } = await import('../app/js/plex/auth.js');
    assert.equal(linkPinUrl('ABCD'), 'https://plex.tv/link/?pin=ABCD');
    let pending = request('http://192.0.2.1/identity', { timeout: 4000 });
    assert.equal(xhr.timeout, 4000);
    xhr.ontimeout();
    await assert.rejects(pending, /timed out/);

    pending = request('https://example.test/identity?X-Plex-Token=do-not-log');
    xhr.status = 401;
    xhr.onload();
    await assert.rejects(pending, error => error.status === 401 && !error.message.includes('do-not-log'));
  } finally {
    globalThis.window = previousWindow;
    globalThis.XMLHttpRequest = previousXHR;
    for (const name of ["__SS_VERSION__", "__SS_DEV__", "__SS_DEV_HOST__", "__SS_DEV_PLEX_URL__"]) delete globalThis[name];
  }
});
