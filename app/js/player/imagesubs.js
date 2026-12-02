// Image subtitles drawn on a canvas over the video, which plays as if subtitles were off. The
// server remuxes the selected track alone. It is read about two minutes ahead of the playhead,
// never faster: reading a whole track at once stalled 4K direct play on the TV. All of it is kept.
import { session } from '../session.js';
import { request } from '../plex/client.js';
import { clock, uuid } from '../util/format.js';
import { log, warn } from '../util/log.js';
import { Demuxer } from './mkv.js';
import * as pgs from './pgs.js';

const DECODERS = { pgs };
const DRAW_MS = 120;
const AHEAD_MS = 120000;
const WAIT_MS = 1000;
// About 5 s of film. A plain reader takes whatever the browser has buffered, 2 MB at once on desktop.
const CHUNK = 16384;
// A restart reads from this far before the target, so a step back right after it stays held.
const BEFORE_MS = 30000;
// PMS reaps an unpinged session after about 3 minutes, and a session lasts as long as the film.
const PING_MS = 30000;
const RETRY_MS = 3000;
const TRIES = 3;
const RATE_MS = 60000;
const BURST_MS = 10000;

const kb = n => Math.round(n / 1024) + ' KB';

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
  let track = [];        // entries in time order, from where reading started to the last read
  let from = 0;          // where reading started
  let want = 0;          // the position last passed to show(): the playhead while time() is null
  let complete = false;
  let failed = false;    // refused, or gave up after repeated breaks
  let bytes = 0;
  let resumes = 0;
  let seq = 0;
  let sessionId = null;  // the server session until the end of the stream
  let ctrl = null;
  let pingTimer = 0;
  let drawTimer = 0;
  let rateTimer = 0;
  let readBytes = 0;     // bytes taken from the stream since the last rate line
  let burst = 0;         // the most read in any BURST_MS since then
  let recent = [];       // [ms, bytes] of the reads inside the last BURST_MS
  let shown = null;
  let dirty = [];
  let draws = [];        // ms to decode and draw each picture

  // A seek lands on the keyframe before its target, and PMS starts the stream there too. The
  // position a read was started for counts as held before its first entry arrives.
  function held(at) {
    const last = track.length ? track[track.length - 1].time : -Infinity;
    const start = track.length ? Math.min(from, track[0].time) : from;
    return at >= start && (complete || at <= Math.max(from + BEFORE_MS, last));
  }

  function playhead() {
    const t = time();
    return t != null ? t : want;
  }

  // Draw `sub` from `at` on. A no-op when that position of that stream is held, unless reading
  // failed: the player's own reopen after a network drop retries it.
  function show(item, sub, at) {
    want = at;
    if (stream && String(stream.id) === String(sub.id) && held(at) && !failed) return;
    stop();
    stream = sub;
    decoder = DECODERS[sub.codec];
    from = Math.max(0, at - BEFORE_MS);
    read(item);
    drawTimer = setInterval(draw, DRAW_MS);
    rateTimer = setInterval(logRate, RATE_MS);
  }

  function counted(n) {
    const now = Date.now();
    readBytes += n;
    recent.push([now, n]);
    while (recent[0][0] <= now - BURST_MS) recent.shift();
    burst = Math.max(burst, recent.reduce((sum, r) => sum + r[1], 0));
  }

  function logRate() {
    if (!sessionId && !readBytes) return;
    const ahead = track.length ? Math.round((track[track.length - 1].time - playhead()) / 1000) + ' s ahead' : 'nothing yet';
    log('image subtitles: read ' + kb(readBytes) + ' in the last minute, ' + kb(burst) + ' at most in ' + BURST_MS / 1000 + ' s; ' +
      ahead + ', ' + track.length + ' sets, ' + resumes + ' resumes');
    readBytes = 0;
    burst = 0;
  }

  async function read(item) {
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
        let byob = null;
        try { byob = res.body.getReader({ mode: 'byob' }); } catch (e) { warn('image subtitles: no BYOB reader, chunks come as buffered'); }
        const reader = byob || res.body.getReader();
        const demuxer = new Demuxer();
        for (;;) {
          // Checked before every chunk, so a pause stops reading and a read overshoots by one chunk.
          while (track.length && track[track.length - 1].time - playhead() >= AHEAD_MS) {
            await new Promise(r => setTimeout(r, WAIT_MS));
            if (!live()) return;
            if (abort.signal.aborted) throw new Error('session lost');
          }
          const { done, value } = await (byob ? reader.read(new Uint8Array(CHUNK)) : reader.read());
          if (!live()) return;
          if (done) {
            // PMS can end a broken session's body cleanly, mid-element.
            if (demuxer.rest || demuxer.skip) throw new Error('stream cut short');
            break;
          }
          counted(value.length);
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
        log('image subtitles: complete,', track.length + ' sets, ' + (bytes / 1048576).toFixed(1) + ' MB in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's, ' + resumes + ' resumes');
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
        resumes++;
        warn('image subtitles: read failed (' + e.message + '), resume ' + resumes);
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
    if (draws.length === 1) log('image subtitles: first picture in ' + draws[0].toFixed(1) + ' ms');
  }

  function stop() {
    if (!stream) return;
    seq++;
    endSession();
    clearInterval(drawTimer);
    drawTimer = 0;
    clearInterval(rateTimer);
    rateTimer = 0;
    // The first picture after a start may pay for the canvas's backing store, so it is reported apart.
    const later = draws.slice(1).sort((a, b) => a - b);
    log('image subtitles: released', track.length + ' sets, ' + (bytes / 1048576).toFixed(1) + ' MB' + (complete ? '' : ' (partial)') +
      ', ' + resumes + ' resumes' + (draws.length ? '; first picture ' + draws[0].toFixed(1) + ' ms' : '') +
      (later.length ? ', ' + later.length + ' more, p95 ' + later[Math.floor(later.length * 0.95)].toFixed(1) + ' ms, max ' + later[later.length - 1].toFixed(1) + ' ms' : ''));
    stream = null;
    decoder = null;
    track = [];
    complete = false;
    failed = false;
    bytes = 0;
    resumes = 0;
    readBytes = 0;
    burst = 0;
    recent = [];
    shown = null;
    dirty = [];
    draws = [];
    // Also frees the canvas's backing store until the next picture.
    canvas.width = 0;
  }

  return { show, stop };
}
