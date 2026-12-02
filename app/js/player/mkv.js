// Matroska demuxer for a subtitle track read as it arrives: byte chunks in, blocks out.
// Segment and Cluster are entered by their headers alone, so clusters of unknown size need no
// nesting stack. Lavf writes TimestampScale 1000000, so times are ms.

const SEGMENT = 0x18538067;
const CLUSTER = 0x1F43B675;
const TIMESTAMP = 0xE7;
const SIMPLE_BLOCK = 0xA3;
const BLOCK_GROUP = 0xA0;
const BLOCK = 0xA1;
// Far above any subtitle block. A corrupt size this big would otherwise hold the rest of the stream.
const MAX_ELEMENT = 1 << 20;

// The EBML variable-length integer at p, or null if it runs past end. An id keeps its length
// marker; a size drops it, and all ones means unknown.
function vint(buf, p, end, isId) {
  if (p >= end) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(buf[p] & mask)) { length++; mask >>= 1; }
  if (length > 8) throw new Error('mkv: bad element header');
  if (p + length > end) return null;
  let value = isId ? buf[p] : buf[p] & (mask - 1);
  let unknown = value === mask - 1;
  for (let i = 1; i < length; i++) {
    value = value * 256 + buf[p + i];
    unknown = unknown && buf[p + i] === 0xff;
  }
  return { value, length, unknown: !isId && unknown };
}

export class Demuxer {
  constructor() {
    this.rest = null;  // the unread tail of the previous chunk, at most one element
    this.skip = 0;     // bytes still to pass of an element nobody reads
    this.cluster = 0;  // the current cluster's timestamp
  }

  // The blocks this chunk completes, as [{ time, data }], data copied out of the chunk.
  push(chunk) {
    const blocks = [];
    let buf = chunk;
    if (this.rest) {
      buf = new Uint8Array(this.rest.length + chunk.length);
      buf.set(this.rest);
      buf.set(chunk, this.rest.length);
      this.rest = null;
    }
    const end = buf.length;
    let p = 0;
    while (p < end) {
      if (this.skip) {
        const n = Math.min(this.skip, end - p);
        this.skip -= n;
        p += n;
        continue;
      }
      const id = vint(buf, p, end, true);
      const size = id && vint(buf, p + id.length, end, false);
      if (!size) break;
      const body = p + id.length + size.length;
      if (id.value === SEGMENT || id.value === CLUSTER || size.unknown) {
        p = body;
      } else if ((id.value !== TIMESTAMP && id.value !== SIMPLE_BLOCK && id.value !== BLOCK_GROUP) || size.value > MAX_ELEMENT) {
        this.skip = size.value;
        p = body;
      } else if (end - body >= size.value) {
        this.element(id.value, buf, body, body + size.value, blocks);
        p = body + size.value;
      } else {
        break;
      }
    }
    if (p < end) this.rest = buf.slice(p);
    return blocks;
  }

  element(id, buf, p, end, blocks) {
    if (id === TIMESTAMP) {
      let t = 0;
      for (; p < end; p++) t = t * 256 + buf[p];
      this.cluster = t;
    } else if (id === SIMPLE_BLOCK) {
      blocks.push(this.block(buf, p, end));
    } else {
      while (p < end) {
        const child = vint(buf, p, end, true);
        const size = child && vint(buf, p + child.length, end, false);
        if (!size) break;
        const body = p + child.length + size.length;
        if (child.value === BLOCK) blocks.push(this.block(buf, body, Math.min(end, body + size.value)));
        p = body + size.value;
      }
    }
  }

  // Track number, int16 time relative to the cluster, flags, then the frame (never laced here).
  block(buf, p, end) {
    p += vint(buf, p, end, false).length;
    const rel = (buf[p] << 8 | buf[p + 1]) << 16 >> 16;
    return { time: this.cluster + rel, data: buf.slice(p + 3, end) };
  }
}
