// Image subtitles drawn on a canvas over the video, which plays as if subtitles were off. The
// server remuxes the selected track alone; it is read to the end once and held, so a seek inside
// it or a long pause needs nothing more from the server.
import { session } from '../session.js';
import { request } from '../plex/client.js';
import { clock, uuid } from '../util/format.js';
import { log, warn } from '../util/log.js';
import { Demuxer } from './mkv.js';
import * as pgs from './pgs.js';

const DECODERS = { pgs };
const DRAW_MS = 120;
// PMS reaps an unpinged session after about 3 minutes; a film's track takes 3 to 9 to read.
const PING_MS = 30000;
const RETRY_MS = 3000;
const TRIES = 3;

// The decision lists the stream at this location when the server will send it.
function offered(mc, stream) {
  const m = (mc.Metadata || [])[0];
  const p = m && m.Media && m.Media[0] && m.Media[0].Part && m.Media[0].Part[0];
  return (p && p.Stream || []).some(s => s.location === 'sidecar-subs' && String(s.id) === String(stream.id));
}

// time(): the playback position in ms, or null while it isn't known.
// onFail(): the server refused the stream or kept breaking it; what is held stays drawn.
export function createImageSubs(canvas, { time, onFail }) {
  const ctx = canvas.getContext('2d');
  let stream = null;
  let decoder = null;
  let track = [];        // entries in time order, from the download's start to the last read
  let from = 0;
  let complete = false;
  let failed = false;    // refused, or gave up after repeated breaks
  let bytes = 0;
  let seq = 0;
  let sessionId = null;  // the server session while the download runs
  let ctrl = null;
  let pingTimer = 0;
  let drawTimer = 0;
  let shown = null;
  let dirty = [];
  let draws = [];        // ms to decode and draw each picture

  // A seek lands on the keyframe before its target, and PMS starts the stream there too.
  function held(at) {
    const start = track.length ? Math.min(from, track[0].time) : from;
    const readTo = track.length ? Math.max(from, track[track.length - 1].time) : from;
    return at >= start && (complete || at <= readTo);
  }

  // Draw `sub` from `at` on. A no-op when that position of that stream is held, unless the
  // download failed: the player's own reopen after a network drop retries it.
  function show(item, sub, at) {
    if (stream && String(stream.id) === String(sub.id) && held(at) && !failed) return;
    stop();
    stream = sub;
    decoder = DECODERS[sub.codec];
    from = at;
    download(item);
    drawTimer = setInterval(draw, DRAW_MS);
  }

  async function download(item) {
    const server = session.server;
    const mine = seq;
    const live = () => mine === seq;
    const t0 = Date.now();
    let fails = 0;
    log('image subtitles: reading', stream.displayTitle || stream.id, 'from', clock(from));
    while (live()) {
      // A resumed read restarts before the last set held, so what it repeats is skipped.
      const last = track.length ? track[track.length - 1].time : -Infinity;
      const id = uuid();
      const url = server.subtitleUrl(item, { session: id, offsetMs: track.length ? last : from });
      const abort = new AbortController();
      sessionId = id;
      ctrl = abort;
      // A stop sent while this attempt's request was in flight can reach PMS before the session exists.
      const gone = () => {
        if (live()) return false;
        server.stopTranscode(id);
        return true;
      };
      try {
        const mc = (await request(url.replace('/subtitles/:/transcode/universal/start', '/video/:/transcode/universal/decision'))).MediaContainer || {};
        if (gone()) return;
        if (!offered(mc, stream)) {
          warn('image subtitles: server refused the stream:', mc.generalDecisionText || '');
          endSession();
          failed = true;
          onFail();
          return;
        }
        const res = await fetch(url, { signal: abort.signal });
        if (gone()) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        // A suspended app's session is reaped while the read hangs; the abort makes it resume.
        let missed = 0;
        pingTimer = setInterval(() => server.pingTranscode(id).then(() => { missed = 0; }, e => {
          if (e.status === 404 || ++missed >= 2) abort.abort();
        }), PING_MS);
        const reader = res.body.getReader();
        const demuxer = new Demuxer();
        for (;;) {
          const { done, value } = await reader.read();
          if (!live()) return;
          if (done) {
            // PMS can end a broken session's body cleanly, mid-element.
            if (demuxer.rest || demuxer.skip) throw new Error('stream cut short');
            break;
          }
          for (const block of demuxer.push(value)) {
            for (const e of decoder.entries(block)) {
              if (e.time <= last) continue;
              track.push(e);
              bytes += e.data.length;
              fails = 0;
            }
          }
        }
        complete = true;
        endSession();
        log('image subtitles: complete,', track.length + ' sets, ' + (bytes / 1048576).toFixed(1) + ' MB in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
        return;
      } catch (e) {
        if (gone()) return;
        endSession();
        if (++fails >= TRIES) {
          warn('image subtitles: giving up after', fails, 'failures:', e.message);
          failed = true;
          onFail();
          return;
        }
        warn('image subtitles: read failed (' + e.message + '), resuming');
        await new Promise(r => setTimeout(r, RETRY_MS));
      }
    }
  }

  // PMS keeps a session listed after its last byte, and closing the connection doesn't end it.
  function endSession() {
    clearInterval(pingTimer);
    pingTimer = 0;
    if (ctrl) ctrl.abort();
    ctrl = null;
    if (sessionId) session.server.stopTranscode(sessionId);
    sessionId = null;
  }

  function indexAt(t) {
    let lo = 0;
    let hi = track.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (track[mid].time <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found;
  }

  function draw() {
    const t = time();
    const i = t != null && held(t) ? indexAt(t) : -1;
    const entry = i < 0 ? null : track[i];
    if (entry === shown) return;
    shown = entry;
    const t0 = performance.now();
    const pic = entry && decoder.picture(track, i);
    for (const r of dirty) ctx.clearRect(r.x, r.y, r.width, r.height);
    dirty = [];
    if (!pic) return;
    if (canvas.width !== pic.width || canvas.height !== pic.height) {
      canvas.width = pic.width;
      canvas.height = pic.height;
    }
    for (const o of pic.objects) {
      const c = o.crop || { x: 0, y: 0, width: o.width, height: o.height };
      const img = new ImageData(new Uint8ClampedArray(o.pixels.buffer, o.pixels.byteOffset, o.pixels.byteLength), o.width, o.height);
      ctx.putImageData(img, o.x - c.x, o.y - c.y, c.x, c.y, c.width, c.height);
      dirty.push({ x: o.x, y: o.y, width: c.width, height: c.height });
    }
    draws.push(performance.now() - t0);
  }

  function stop() {
    if (!stream) return;
    seq++;
    endSession();
    clearInterval(drawTimer);
    drawTimer = 0;
    draws.sort((a, b) => a - b);
    log('image subtitles: released', track.length + ' sets, ' + (bytes / 1048576).toFixed(1) + ' MB' + (complete ? '' : ' (partial)') +
      (draws.length ? '; ' + draws.length + ' pictures, p95 ' + draws[Math.floor(draws.length * 0.95)].toFixed(1) + ' ms, max ' + draws[draws.length - 1].toFixed(1) + ' ms' : ''));
    stream = null;
    decoder = null;
    track = [];
    complete = false;
    failed = false;
    bytes = 0;
    shown = null;
    dirty = [];
    draws = [];
    // Also frees the canvas's backing store until the next picture.
    canvas.width = 0;
  }

  return { show, stop };
}
