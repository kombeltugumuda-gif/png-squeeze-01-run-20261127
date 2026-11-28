// png-squeeze-01 entry: lossless PNG re-encoder for @blank56.
// Strategy: colour-type reduction (palette / grey / tRNS key) + per-row filter
// screening (fixed, min-sum, fewest-pairs) weighed by zlib level 6, then the
// winning filtered stream re-encoded with a custom optimal-parse DEFLATE
// (lazy hash-chain LZ77 + package-merge length-limited Huffman, dynamic or
// fixed blocks per chunk), keeping whichever of it and zlib level 9 is
// smaller. All work budgets are fixed counts, never the clock, so two runs
// write identical bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

// ---------- CRC32 / Adler32 / PNG chunks ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decode (to RGBA) ----------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.colourType];
  const { width, height } = header;
  const stride = width * ch;
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const samples = new Uint8Array(height * stride);
  const bpp = ch;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const cur = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const out = samples.subarray(y * stride, (y + 1) * stride);
    if (f === 0) out.set(cur);
    else if (f === 1) for (let i = 0; i < stride; i++) out[i] = cur[i] + (i >= bpp ? out[i - bpp] : 0);
    else if (f === 2) for (let i = 0; i < stride; i++) out[i] = cur[i] + (prev === null ? 0 : prev[i]);
    else if (f === 3) for (let i = 0; i < stride; i++) out[i] = cur[i] + (((i >= bpp ? out[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] + paeth(a, b, c);
    }
  }
  const ct = header.colourType;
  if (ct === 6) return { rgba: samples, width, height };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0; i < width * height; i++, s += ch) {
    const d = i * 4;
    if (ct === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = trns ? (samples[s] === ((trns[0] << 8) | trns[1]) ? 0 : 255) : 255;
    } else if (ct === 2) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = trns ? (samples[s] === ((trns[0] << 8) | trns[1]) && samples[s + 1] === ((trns[2] << 8) | trns[3]) && samples[s + 2] === ((trns[4] << 8) | trns[5]) ? 0 : 255) : 255;
    } else if (ct === 3) {
      const idx = samples[s];
      rgba[d] = palette[idx * 3]; rgba[d + 1] = palette[idx * 3 + 1]; rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  }
  return { rgba, width, height };
}

// ---------- Image analysis / forms ----------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'pairs', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------- Filters ----------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    if (choice === 'brute') {
      // Per-row brute force: each filter weighed by zlib at level 4 after
      // the 32 KiB already written (the reference's winning filter search).
      const before = raw.subarray(Math.max(0, at - 32768), at);
      const rowBuf = new Uint8Array(stride + 1);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        rowBuf[0] = t;
        rowBuf.set(trial[t], 1);
        const cost = deflateSync(rowBuf, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) { best = cost; type = t; }
      }
      raw[at] = type;
      raw.set(trial[type], at + 1);
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------- Custom DEFLATE: lazy hash-chain LZ77 + package-merge Huffman ----------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

// Length-limited Huffman code lengths by package-merge (Larmore & Przytycka):
// lengths are the occurrence counts of each symbol in the final packaged list.
function huffmanLengths(freq, maxBits) {
  const lengths = new Uint8Array(freq.length);
  const items = [];
  for (let s = 0; s < freq.length; s++) if (freq[s] > 0) items.push({ sym: s, w: freq[s] });
  const n = items.length;
  if (n === 0) return lengths;
  if (n === 1) { lengths[items[0].sym] = 1; return lengths; }
  items.sort((a, b) => a.w - b.w || a.sym - b.sym);
  const cap = 2 * n - 2;
  const leaves = items.map((it) => ({ w: it.w, syms: [it.sym] }));
  let list = leaves.slice();
  // list starts as list_1 (the weights); each round yields the next list, so
  // L-1 rounds reach list_L, whose occurrence counts are the code lengths.
  for (let level = 1; level < maxBits; level++) {
    const packaged = [];
    for (let j = 0; j + 1 < list.length; j += 2) {
      packaged.push({ w: list[j].w + list[j + 1].w, syms: list[j].syms.concat(list[j + 1].syms) });
    }
    if (list.length % 2 === 1) packaged.push(list[list.length - 1]);
    const merged = [];
    let a = 0, b = 0;
    while (merged.length < cap && (a < packaged.length || b < leaves.length)) {
      if (b >= leaves.length || (a < packaged.length && packaged[a].w <= leaves[b].w)) merged.push(packaged[a++]);
      else merged.push(leaves[b++]);
    }
    list = merged;
  }
  for (const node of list) for (const s of node.syms) lengths[s]++;
  return lengths;
}

function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s]) codes[s] = nextCode[lengths[s]]++;
  return { codes, maxLen };
}

// DEFLATE packs Huffman codes most-significant bit first, while the bit
// writer packs values least-significant bit first: reverse a code's bits.
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(Math.max(64, cap)); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  grow(n) {
    if (this.pos + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  write(value, len) {
    this.bitbuf |= value << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.grow(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align() {
    if (this.bitcnt > 0) {
      this.grow(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0; this.bitcnt = 0;
    }
  }
  // Total bits written (bytes are not the unit: a block may end mid-byte).
  get bits() { return this.pos * 8 + this.bitcnt; }
  // Append another writer's bits exactly (no byte alignment between blocks:
  // DEFLATE blocks follow one another bit by bit).
  append(src) {
    const totalBits = src.pos * 8 + src.bitcnt;
    if (totalBits === 0) return;
    this.grow(Math.ceil(totalBits / 8) + 1);
    if (this.bitcnt === 0) {
      this.buf.set(src.buf.subarray(0, src.pos), this.pos);
      this.pos += src.pos;
      if (src.bitcnt > 0) this.write(src.bitbuf, src.bitcnt);
      return;
    }
    let bb = this.bitbuf;
    let bc = this.bitcnt;
    const buf = this.buf;
    let p = this.pos;
    for (let i = 0; i < src.pos; i++) {
      bb |= src.buf[i] << bc;
      bc += 8;
      buf[p++] = bb & 0xff;
      bb >>>= 8;
      bc -= 8;
    }
    if (src.bitcnt > 0) {
      bb |= src.bitbuf << bc;
      bc += src.bitcnt;
      while (bc >= 8) { buf[p++] = bb & 0xff; bb >>>= 8; bc -= 8; }
    }
    this.bitbuf = bb;
    this.bitcnt = bc;
    this.pos = p;
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 512;
const NICE_LEN = 64;
const BLOCK_BYTES = 1000000;

function hash3(d, i) { return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK; }

// Longest match at i, chain starting at `first` (a position < i, or -1).
function findMatch(d, i, end, first, prev, start) {
  let cand = first;
  let chain = MAX_CHAIN;
  let bestLen = 2;
  let bestDist = 0;
  const maxLen = Math.min(258, end - i);
  while (cand >= 0 && chain-- > 0) {
    const cpos = start + cand;
    // DEFLATE distances are at most 32768; the chain runs most recent
    // first, so every later candidate is even further away.
    if (i - cpos > 32768) break;
    if (d[cpos + bestLen] === d[i + bestLen] && d[cpos] === d[i]) {
      let l = 0;
      while (l < maxLen && d[cpos + l] === d[i + l]) l++;
      if (l > bestLen) {
        bestLen = l;
        bestDist = i - cpos;
        if (l >= NICE_LEN) break;
        if (l >= 32) chain = Math.min(chain, 32);
      }
    }
    cand = prev[cand];
  }
  return bestLen >= 3 ? [bestLen, bestDist] : null;
}

// Lazy LZ77 parse of d[start, end) into op/ex/dist arrays (op: literal 0-255 or
// length code 257-285; ex: length extra bits value; dist: raw distance).
function lzParse(d, start, end) {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(end - start);
  const opCap = Math.max(1024, (end - start) >> 1);
  let op = new Int32Array(opCap);
  let ex = new Int32Array(opCap);
  let dist = new Int32Array(opCap);
  let n = 0;
  const push = (o, e, dd) => {
    if (n === op.length) {
      const no = new Int32Array(op.length * 2);
      const ne = new Int32Array(ex.length * 2);
      const nd = new Int32Array(dist.length * 2);
      no.set(op); ne.set(ex); nd.set(dist);
      op = no; ex = ne; dist = nd;
    }
    op[n] = o; ex[n] = e; dist[n] = dd; n++;
  };
  const last = end - 2;
  let i = start;
  while (i < end) {
    let first = -1;
    if (i < last) {
      const h = hash3(d, i);
      first = head[h];
      prev[i - start] = first;
      head[h] = i - start;
    }
    let m = null;
    if (i < last) m = findMatch(d, i, end, first, prev, start);
    if (m !== null) {
      let m2 = null;
      if (i + 1 < last) m2 = findMatch(d, i + 1, end, head[hash3(d, i + 1)], prev, start);
      if (m2 !== null && m2[0] > m[0]) {
        push(d[i], 0, 0);
        i++;
        continue;
      }
      const lc = lenCodeOf(m[0]);
      push(257 + lc, m[0] - LEN_BASE[lc], m[1]);
      const stop = Math.min(i + m[0], last);
      for (let j = i + 1; j < stop; j++) {
        const h = hash3(d, j);
        prev[j - start] = head[h];
        head[h] = j - start;
      }
      i += m[0];
    } else {
      push(d[i], 0, 0);
      i++;
    }
  }
  return { op: op.subarray(0, n), ex: ex.subarray(0, n), dist: dist.subarray(0, n) };
}

const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let s = 0; s < 144; s++) l[s] = 8;
  for (let s = 144; s < 256; s++) l[s] = 9;
  for (let s = 256; s < 280; s++) l[s] = 7;
  for (let s = 280; s < 288; s++) l[s] = 8;
  return l;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitOps(w, ops, litCodes, litLens, distCodes, distLens) {
  const { op, ex, dist } = ops;
  for (let k = 0; k < op.length; k++) {
    const o = op[k];
    if (o < 256) {
      w.write(reverseBits(litCodes[o], litLens[o]), litLens[o]);
    } else {
      const lc = o - 257;
      w.write(reverseBits(litCodes[o], litLens[o]), litLens[o]);
      if (LEN_EXTRA[lc]) w.write(ex[k], LEN_EXTRA[lc]);
      const dc = distCodeOf(dist[k]);
      w.write(reverseBits(distCodes[dc], distLens[dc]), distLens[dc]);
      if (DIST_EXTRA[dc]) w.write(dist[k] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.write(reverseBits(litCodes[256], litLens[256]), litLens[256]);
}

// One deflate block (dynamic Huffman) into writer w; returns nothing.
function emitDynamicBlock(w, isLast, ops) {
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(30);
  for (let k = 0; k < ops.op.length; k++) {
    const o = ops.op[k];
    if (o < 256) freqLit[o]++;
    else { freqLit[o]++; freqDist[distCodeOf(ops.dist[k])]++; }
  }
  freqLit[256]++;
  let litLens = huffmanLengths(freqLit, 15);
  let distLens = huffmanLengths(freqDist, 15);
  // zlib's inflate rejects a distance code of exactly one 1-bit code
  // (incomplete, max length 1); keep at least two distance codes.
  let distUsed = 0;
  for (let s = 0; s < 30; s++) if (distLens[s]) distUsed++;
  if (distUsed < 2) {
    for (let s = 0; s < 30 && distUsed < 2; s++) {
      if (!distLens[s]) { distLens[s] = 1; distUsed++; }
    }
  }
  let hlit = 257;
  for (let s = 287; s >= 257; s--) if (litLens[s]) { hlit = s + 1; break; }
  let hdist = 1;
  for (let s = 29; s >= 0; s--) if (distLens[s]) { hdist = s + 1; break; }
  if (hdist === 0) hdist = 1;
  // RLE of the combined code lengths.
  const all = new Uint8Array(hlit + hdist);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(distLens.subarray(0, hdist), hlit);
  const clSym = [];
  const clEx = [];
  const freqCl = new Uint32Array(19);
  const emitCl = (s, e) => { clSym.push(s); clEx.push(e); freqCl[s]++; };
  let k = 0;
  while (k < all.length) {
    const v = all[k];
    let run = 1;
    while (k + run < all.length && all[k + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const n = Math.min(r, 138); emitCl(18, n - 11); r -= n; }
      while (r >= 3) { const n = Math.min(r, 10); emitCl(17, n - 3); r -= n; }
      while (r-- > 0) emitCl(0, 0);
    } else {
      emitCl(v, 0);
      let r = run - 1;
      while (r >= 3) { const n = Math.min(r, 6); emitCl(16, n - 3); r -= n; }
      while (r-- > 0) emitCl(v, 0);
    }
    k += run;
  }
  const clLens = huffmanLengths(freqCl, 7);
  let hclen = 4;
  for (let j = 18; j >= 4; j--) if (clLens[CL_ORDER[j]]) { hclen = j + 1; break; }
  const clCodes = canonicalCodes(clLens).codes;
  const litCodes = canonicalCodes(litLens).codes;
  const distCodes = canonicalCodes(distLens).codes;
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2);
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let j = 0; j < hclen; j++) w.write(clLens[CL_ORDER[j]], 3);
  for (let j = 0; j < clSym.length; j++) {
    const s = clSym[j];
    w.write(reverseBits(clCodes[s], clLens[s]), clLens[s]);
    if (s === 16) w.write(clEx[j], 2);
    else if (s === 17) w.write(clEx[j], 3);
    else if (s === 18) w.write(clEx[j], 7);
  }
  emitOps(w, ops, litCodes, litLens, distCodes, distLens);
}

function emitFixedBlock(w, isLast, ops) {
  const litCodes = canonicalCodes(FIXED_LIT_LEN).codes;
  const distCodes = canonicalCodes(FIXED_DIST_LEN).codes;
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2);
  emitOps(w, ops, litCodes, FIXED_LIT_LEN, distCodes, FIXED_DIST_LEN);
}

// Full zlib stream of raw bytes with the custom deflate.
function deflateCustom(raw) {
  const w = new BitWriter(raw.length);
  const blocks = Math.max(1, Math.ceil(raw.length / BLOCK_BYTES));
  for (let b = 0; b < blocks; b++) {
    const start = b * BLOCK_BYTES;
    const end = Math.min(raw.length, start + BLOCK_BYTES);
    const isLast = b === blocks - 1;
    const ops = lzParse(raw, start, end);
    // Dynamic and fixed candidates; keep the smaller (by bits, not bytes:
    // blocks are concatenated bit by bit, with no padding between them).
    const wd = new BitWriter((end - start) + 4096);
    emitDynamicBlock(wd, isLast, ops);
    const wf = new BitWriter((end - start) + 4096);
    emitFixedBlock(wf, isLast, ops);
    w.append(wd.bits <= wf.bits ? wd : wf);
  }
  w.align();
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(raw));
  return out;
}

// ---------- Screen forms/filters, encode winner ----------

const SCREEN = { level: 6 };

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function encodeImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  const custom = deflateCustom(best.data);
  const level9 = deflateSync(best.data, { level: 9 });
  const level9f = deflateSync(best.data, { level: 9, strategy: zlibConstants.Z_FILTERED });
  let idat = custom;
  if (level9.length < idat.length) idat = level9;
  if (level9f.length < idat.length) idat = level9f;
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Main ----------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(rgba, width, height));
}
