// PGS (Blu-ray image subtitles). A Matroska block holds one display set: segments of
// type(1) size(2) data, which is .sup framing without its 13-byte header.

const PDS = 0x14;
const ODS = 0x15;
const PCS = 0x16;

const u16 = (d, p) => d[p] << 8 | d[p + 1];

// One display set is one entry.
export function entries(block) {
  return [{ time: block.time, data: block.data }];
}

function segments(data) {
  const out = [];
  for (let p = 0; p + 3 <= data.length;) {
    const size = u16(data, p + 1);
    out.push({ type: data[p], d: data.subarray(p + 3, p + 3 + size) });
    p += 3 + size;
  }
  return out;
}

// The presentation segment, which a display set opens with.
function composition(data) {
  if (data[0] !== PCS) return null;
  const d = data.subarray(3, 3 + u16(data, 1));
  const c = { width: u16(d, 0), height: u16(d, 2), state: d[7], palette: d[9], objects: [] };
  for (let p = 11, n = d[10]; n > 0 && p + 8 <= d.length; n--) {
    const o = { id: u16(d, p), x: u16(d, p + 4), y: u16(d, p + 6), crop: null };
    if (d[p + 3] & 0x80) {
      o.crop = { x: u16(d, p + 8), y: u16(d, p + 10), width: u16(d, p + 12), height: u16(d, p + 14) };
      p += 16;
    } else {
      p += 8;
    }
    c.objects.push(o);
  }
  return c;
}

const clamp = v => v < 0 ? 0 : v > 255 ? 255 : Math.round(v);

// Studio-range YCbCr to RGBA as a little-endian Uint32: BT.709, or BT.601 up to 576 lines (as ffmpeg).
function rgba(y, cr, cb, a, hd) {
  y = (y - 16) * 255 / 219;
  cr = (cr - 128) * 255 / 224;
  cb = (cb - 128) * 255 / 224;
  const r = y + (hd ? 1.5748 : 1.402) * cr;
  const g = y - (hd ? 0.1873 * cb + 0.4681 * cr : 0.3441 * cb + 0.7141 * cr);
  const b = y + (hd ? 1.8556 : 1.772) * cb;
  return (a << 24 | clamp(b) << 16 | clamp(g) << 8 | clamp(r)) >>> 0;
}

// Codes: a non-zero byte is one pixel of that colour; 0 then flags gives a run (6 or 14 bits)
// of colour 0 or of the colour that follows; 0 0 ends the line.
function decode(rle, width, height, palette) {
  const px = new Uint32Array(width * height);
  let p = 0;
  let pos = 0;
  let line = 0;
  while (p < rle.length && line < height) {
    let color = rle[p++];
    let run = 1;
    if (color === 0) {
      const flags = rle[p++];
      run = flags & 0x3f;
      if (flags & 0x40) run = run << 8 | rle[p++];
      color = flags & 0x80 ? rle[p++] : 0;
      if (!run) { pos = ++line * width; continue; }
    }
    px.fill(palette[color], pos, pos + run);
    pos += run;
  }
  return px;
}

function join(parts) {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, d) => n + d.length, 0));
  let p = 0;
  for (const d of parts) { out.set(d, p); p += d.length; }
  return out;
}

// What track[i] puts on screen: { width, height, objects: [{ x, y, width, height, crop, pixels }] },
// or null for nothing. Palette entries and objects carry over from earlier sets of the epoch, so
// this replays the sets from the nearest epoch start or acquisition point; the latest definition wins.
export function picture(track, i) {
  const pcs = composition(track[i].data);
  if (!pcs || !pcs.objects.length) return null;
  let s = i;
  while (s > 0 && !(composition(track[s].data) || {}).state) s--;
  const palette = new Uint32Array(256);
  const defs = new Map();
  for (let j = s; j <= i; j++) {
    for (const { type, d } of segments(track[j].data)) {
      if (type === PDS && d[0] === pcs.palette) {
        for (let p = 2; p + 5 <= d.length; p += 5) palette[d[p]] = rgba(d[p + 1], d[p + 2], d[p + 3], d[p + 4], pcs.height > 576);
      } else if (type === ODS && d.length >= 4) {
        const id = u16(d, 0);
        if (d[3] & 0x80) defs.set(id, { width: u16(d, 7), height: u16(d, 9), parts: [d.subarray(11)] });
        else if (defs.has(id)) defs.get(id).parts.push(d.subarray(4));
      }
    }
  }
  const objects = [];
  for (const o of pcs.objects) {
    const def = defs.get(o.id);
    if (!def || !def.width || !def.height) continue;
    const pixels = decode(join(def.parts), def.width, def.height, palette);
    objects.push({ x: o.x, y: o.y, width: def.width, height: def.height, crop: o.crop, pixels });
  }
  return objects.length ? { width: pcs.width, height: pcs.height, objects } : null;
}
