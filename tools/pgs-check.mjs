// Checks the Matroska demuxer and the PGS decoder in plain node, no npm.
//
//   node tools/pgs-check.mjs                         synthetic display sets and streams
//   node tools/pgs-check.mjs sub.mkv [frame.ppm]     also a capture of PMS's sidecar stream:
//                                                    blocks against ffprobe when installed, and
//                                                    the first picture written as a PPM
//
// Captures are film content: keep them out of the repo.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Demuxer } from '../app/js/player/mkv.js';
import * as pgs from '../app/js/player/pgs.js';

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures++;
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- Synthetic PGS ------------------------------------------------------

const be = (n, bytes) => Array.from({ length: bytes }, (_, i) => n >> 8 * (bytes - 1 - i) & 255);
const seg = (type, body) => [type, ...be(body.length, 2), ...body];
const END = seg(0x80, []);

function pcs({ state = 0x80, paletteUpdate = false, palette = 0, objects = [], height = 1080 } = {}) {
  const b = [...be(1920, 2), ...be(height, 2), 0x10, 0, 1, state, paletteUpdate ? 0x80 : 0, palette, objects.length];
  for (const o of objects) {
    b.push(...be(o.id, 2), 0, o.crop ? 0x80 : 0, ...be(o.x, 2), ...be(o.y, 2));
    if (o.crop) b.push(...be(o.crop.x, 2), ...be(o.crop.y, 2), ...be(o.crop.width, 2), ...be(o.crop.height, 2));
  }
  return seg(0x16, b);
}

const wds = (x, y, w, h) => seg(0x17, [1, 0, ...be(x, 2), ...be(y, 2), ...be(w, 2), ...be(h, 2)]);

// entries: [index, Y, Cr, Cb, alpha]
const pds = (id, entries) => seg(0x14, [id, 0, ...entries.flat()]);

function rle(rows) {
  const out = [];
  for (const row of rows) {
    for (let x = 0; x < row.length;) {
      const c = row[x];
      let run = 1;
      while (x + run < row.length && row[x + run] === c && run < 16383) run++;
      x += run;
      if (c && run === 1) { out.push(c); continue; }
      const len = run > 63 ? [0x40 | run >> 8, run & 255] : [run];
      len[0] |= c ? 0x80 : 0;
      out.push(0, ...len, ...(c ? [c] : []));
    }
    out.push(0, 0);
  }
  return out;
}

// The object's RLE spread over `fragments` ODS segments, cut at arbitrary bytes.
function ods(id, rows, fragments = 1) {
  const data = [...be(rle(rows).length + 4, 3), ...be(rows[0].length, 2), ...be(rows.length, 2), ...rle(rows)];
  const out = [];
  for (let i = 0; i < fragments; i++) {
    const part = data.slice(Math.floor(i * data.length / fragments), Math.floor((i + 1) * data.length / fragments));
    const seq = (i === 0 ? 0x80 : 0) | (i === fragments - 1 ? 0x40 : 0);
    out.push(...seg(0x15, [...be(id, 2), 0, seq, ...part]));
  }
  return out;
}

const set = (time, ...segs) => ({ time, data: Uint8Array.from(segs.flat()) });

const WHITE = 0xffffffff;
const BLACK = 0xff000000;
const HALF = 0x80ffffff;
const P_WHITE = [1, 235, 128, 128, 255];
const P_BLACK = [2, 16, 128, 128, 255];
const P_HALF = [3, 235, 128, 128, 128];
const COLORS = { 0: 0, 1: WHITE, 2: BLACK, 3: HALF };

// A w x h pattern of palette indices: runs past 63 pixels (both run codes), short runs and single pixels.
function pattern(w, h, seed) {
  return Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) =>
    y % 10 === 0 ? 0 : y % 10 === 5 && x >= 20 ? 1 :
      x < 2 ? 0 : (x * 7 + y * 3 + seed) % 97 < 40 ? 0 : (x + y + seed) % 3 + 1));
}
const pixelsOf = rows => Uint32Array.from(rows.flat().map(c => COLORS[c]));
const eqPixels = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

function synthetic() {
  const a = pattern(300, 40, 1);
  const b = pattern(200, 30, 2);
  const c = pattern(150, 20, 3);

  const two = [set(1000, pcs({ objects: [{ id: 0, x: 100, y: 800 }, { id: 1, x: 120, y: 900 }] }),
    wds(100, 800, 400, 200), pds(0, [P_WHITE, P_BLACK, P_HALF]), ods(0, a), ods(1, b), END)];
  const p = pgs.picture(two, 0);
  check('two objects', !!p && p.objects.length === 2 &&
    p.objects[0].x === 100 && p.objects[0].y === 800 && p.objects[0].width === 300 && p.objects[0].height === 40 &&
    p.objects[1].x === 120 && p.objects[1].y === 900 &&
    eqPixels(p.objects[0].pixels, pixelsOf(a)) && eqPixels(p.objects[1].pixels, pixelsOf(b)));

  const split = [set(0, pcs({ objects: [{ id: 5, x: 0, y: 0 }] }), pds(0, [P_WHITE, P_BLACK, P_HALF]), ods(5, a, 3), END)];
  const ps = pgs.picture(split, 0);
  check('ODS split in three', !!ps && eqPixels(ps.objects[0].pixels, pixelsOf(a)));

  const crop = { x: 10, y: 5, width: 100, height: 20 };
  const cropped = [set(0, pcs({ objects: [{ id: 0, x: 400, y: 700, crop }] }), pds(0, [P_WHITE]), ods(0, a), END)];
  const pc = pgs.picture(cropped, 0);
  check('cropped object', !!pc && same(pc.objects[0].crop, crop) && pc.objects[0].x === 400 && pc.objects[0].width === 300);

  // A fade: the second set only changes palette entry 1, the object and entry 2 carry over.
  const fade = [
    set(0, pcs({ objects: [{ id: 0, x: 0, y: 0 }] }), pds(0, [P_WHITE, P_BLACK]), ods(0, c), END),
    set(500, pcs({ state: 0, paletteUpdate: true, objects: [{ id: 0, x: 0, y: 0 }] }), pds(0, [[1, 235, 128, 128, 0]]), END),
  ];
  const before = pgs.picture(fade, 0);
  const after = pgs.picture(fade, 1);
  const faded = c.flat().map(v => v === 1 ? 0x00ffffff : v === 2 ? BLACK : 0);
  check('palette-only update', !!before && !!after &&
    eqPixels(before.objects[0].pixels, pixelsOf(c.map(r => r.map(v => v === 3 ? 0 : v)))) &&
    eqPixels(after.objects[0].pixels, Uint32Array.from(faded)));

  // An acquisition point redefines everything, so the walk back stops there: entry 3 from the
  // set before it must not carry over.
  const acq = [
    set(0, pcs({ objects: [{ id: 0, x: 0, y: 0 }] }), pds(0, [P_WHITE, P_BLACK, P_HALF]), ods(0, a), END),
    set(2000, pcs({ state: 0x40, objects: [{ id: 0, x: 50, y: 60 }] }), pds(0, [P_WHITE, P_BLACK]), ods(0, b), END),
    set(2500, pcs({ state: 0, objects: [{ id: 0, x: 70, y: 80 }] }), END),
  ];
  const pa = pgs.picture(acq, 2);
  check('acquisition point', !!pa && pa.objects[0].x === 70 && pa.objects[0].width === 200 &&
    eqPixels(pa.objects[0].pixels, pixelsOf(b.map(r => r.map(v => v === 3 ? 0 : v)))));

  // A held track that starts mid-epoch has nothing to walk back to.
  check('object not held', pgs.picture([acq[2]], 0) === null);

  const clear = [set(0, pcs({ state: 0, objects: [] }), wds(0, 0, 1, 1), END)];
  check('clear', pgs.picture(clear, 0) === null);

  const sd = [set(0, pcs({ height: 576, objects: [{ id: 0, x: 0, y: 0 }] }), pds(0, [[1, 81, 240, 90, 255]]), ods(0, [[1]]), END)];
  const hd = [set(0, pcs({ objects: [{ id: 0, x: 0, y: 0 }] }), pds(0, [[1, 63, 240, 102, 255]]), ods(0, [[1]]), END)];
  // Each standard's own pure red comes out red only through that standard's matrix.
  const sdRed = pgs.picture(sd, 0).objects[0].pixels[0];
  const hdRed = pgs.picture(hd, 0).objects[0].pixels[0];
  const isRed = v => (v & 255) >= 253 && (v >> 8 & 255) <= 2 && (v >> 16 & 255) <= 2;
  check('BT.601 up to 576 lines, BT.709 above', isRed(sdRed) && isRed(hdRed), 'sd ' + sdRed.toString(16) + ' hd ' + hdRed.toString(16));

  return { two, split, fade, acq };
}

// --- Synthetic Matroska -------------------------------------------------

const ebmlSize = n => n < 127 ? [0x80 | n] : n < 16383 ? [0x40 | n >> 8, n & 255] : [0x20 | n >> 16, n >> 8 & 255, n & 255];
const el = (id, body) => [...be(id, id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1), ...ebmlSize(body.length), ...body];
const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const block = (rel, data) => [0x81, ...be(rel & 0xffff, 2), 0x80, ...data];

function matroska(blocks) {
  const [b1, b2, b3, b4, b5] = blocks.map(b => Array.from(b));
  return Uint8Array.from([
    ...el(0x1A45DFA3, el(0x4282, [...'matroska'].map(c => c.charCodeAt(0)))),
    ...be(0x18538067, 4), ...UNKNOWN,
    ...el(0x114D9B74, new Array(40).fill(0)),
    ...el(0xEC, new Array(200).fill(0)),
    ...el(0x1549A966, el(0x2AD7B1, be(1000000, 3))),
    ...el(0x1654AE6B, el(0xAE, [...el(0xD7, [1]), ...el(0x86, [...'S_HDMV/PGS'].map(c => c.charCodeAt(0)))])),
    // Known size, two SimpleBlocks, one with a negative relative time.
    ...el(0x1F43B675, [...el(0xE7, be(1000, 2)), ...el(0xA3, block(0, b1)), ...el(0xA3, block(-200, b2))]),
    // Unknown size, a BlockGroup with a duration and a reference.
    ...be(0x1F43B675, 4), 0xff, ...el(0xE7, be(70000, 3)),
    ...el(0xA0, [...el(0xA1, block(0, b3)), ...el(0x9B, be(2833, 2)), ...el(0xFB, [0])]),
    ...el(0xA0, [...el(0xA1, block(3000, b4))]),
    // Known size again, with a timestamp past 16 bits and a large block.
    ...el(0x1F43B675, [...el(0xE7, be(7200000, 3)), ...el(0xA3, block(5, b5))]),
    ...el(0x1254C367, new Array(30).fill(7)),
  ]);
}

function demux(bytes, slicer) {
  const d = new Demuxer();
  const out = [];
  for (let p = 0; p < bytes.length;) {
    const n = Math.max(1, Math.min(bytes.length - p, slicer()));
    for (const b of d.push(bytes.slice(p, p + n))) out.push({ time: b.time, data: Array.from(b.data) });
    p += n;
  }
  return out;
}

function random(seed) {
  return () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
}

function demuxer(sets) {
  const big = Uint8Array.from({ length: 70000 }, (_, i) => i * 31 & 255);
  const payloads = [sets.two[0].data, sets.split[0].data, sets.fade[0].data, sets.fade[1].data, big];
  const bytes = matroska(payloads);
  const want = [1000, 800, 70000, 73000, 7200005].map((time, i) => ({ time, data: Array.from(payloads[i]) }));
  const whole = demux(bytes, () => bytes.length);
  check('demux whole stream', same(whole, want), whole.map(b => b.time + ':' + b.data.length).join(' '));
  check('demux one byte at a time', same(demux(bytes, () => 1), want));
  for (const seed of [1, 2, 3]) {
    const r = random(seed);
    check('demux random slices, seed ' + seed, same(demux(bytes, () => 1 + Math.floor(r() * 5000)), want));
  }
}

// --- A capture ----------------------------------------------------------

function ffprobe(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 's:0', '-show_entries', 'packet=pts,size',
      '-of', 'csv=p=0', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 });
    return out.trim().split('\n').filter(Boolean).map(l => { const [pts, size] = l.split(','); return { time: +pts, size: +size }; });
  } catch (e) {
    return null;
  }
}

function writePpm(file, pic) {
  const { width, height } = pic;
  const rgb = Buffer.alloc(width * height * 3, 64); // grey, so white text and black edges both show
  for (const o of pic.objects) {
    const c = o.crop || { x: 0, y: 0, width: o.width, height: o.height };
    for (let y = 0; y < c.height; y++) {
      for (let x = 0; x < c.width; x++) {
        const v = o.pixels[(c.y + y) * o.width + c.x + x];
        const a = (v >>> 24) / 255;
        const at = ((o.y + y) * width + o.x + x) * 3;
        if (at < 0 || at >= rgb.length) continue;
        for (let k = 0; k < 3; k++) rgb[at + k] = Math.round((v >>> 8 * k & 255) * a + rgb[at + k] * (1 - a));
      }
    }
  }
  writeFileSync(file, Buffer.concat([Buffer.from('P6\n' + width + ' ' + height + '\n255\n'), rgb]));
}

function capture(file, ppm) {
  const bytes = new Uint8Array(readFileSync(file));
  const r = random(7);
  const blocks = demux(bytes, () => 1 + Math.floor(r() * 65536));
  console.log('capture: ' + bytes.length + ' bytes, ' + blocks.length + ' blocks' +
    (blocks.length ? ', first at ' + blocks[0].time + ' ms, last at ' + blocks[blocks.length - 1].time + ' ms' : ''));
  check('capture has blocks', blocks.length > 0);
  if (!blocks.length) return;
  const head = bytes.subarray(0, 65536);
  const whole = demux(head, () => head.length);
  check('capture head one byte at a time', whole.length > 0 && same(demux(head, () => 1), whole), whole.length + ' blocks');

  const probe = ffprobe(file);
  if (probe) {
    const mine = blocks.map(b => ({ time: b.time, size: b.data.length }));
    check('blocks match ffprobe -show_packets', same(mine, probe), probe.length + ' packets');
  } else {
    console.log('skip ffprobe: not installed, or it could not read the file');
  }

  const track = blocks.flatMap(b => pgs.entries({ time: b.time, data: Uint8Array.from(b.data) }));
  const times = [];
  let shown = 0;
  let first = null;
  let largest = 0;
  track.forEach((_, i) => {
    const t0 = performance.now();
    const pic = pgs.picture(track, i);
    times.push(performance.now() - t0);
    if (!pic) return;
    shown++;
    if (!first) first = pic;
    for (const o of pic.objects) largest = Math.max(largest, o.width * o.height);
  });
  times.sort((a, b) => a - b);
  console.log('pictures: ' + shown + ' of ' + track.length + ' sets, largest object ' + largest + ' px, decode p95 ' +
    times[Math.floor(times.length * 0.95)].toFixed(2) + ' ms, max ' + times[times.length - 1].toFixed(2) + ' ms');
  check('capture decodes', shown > 0);
  if (ppm && first) {
    writePpm(ppm, first);
    console.log('wrote ' + ppm + ' (' + first.width + 'x' + first.height + ', ' + first.objects.length + ' object(s))');
  }
}

const sets = synthetic();
demuxer(sets);
if (process.argv[2]) capture(process.argv[2], process.argv[3]);
console.log(failures ? failures + ' check(s) failed' : 'all checks passed');
process.exit(failures ? 1 : 0);
