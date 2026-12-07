// Zero-dependency isomorphic byte helpers, IEEE 802.3 CRC32, Adler32, RFC-1950 zlib, base64, and data: URI encoding.
// Uses node:zlib in Node when available (best deflate compression) and falls back to pure-JS stored-block zlib in browsers.
const _isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
const _zlib = _isNode ? (await import('node:zlib')).default : null;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function adler32(bytes) {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i++) {
    s1 = (s1 + bytes[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

export function u16be(v) {
  return new Uint8Array([(v >>> 8) & 0xff, v & 0xff]);
}

export function u32be(v) {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

export function u16le(v) {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
}

export function u32le(v) {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
}

export function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function asciiBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

export function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function fromBase64(b64) {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Pure-JS RFC-1950/1951 uncompressed stored-block zlib stream (zero dependencies, 100% browser-safe).
export function zlibStore(raw) {
  const blocks = [new Uint8Array([0x78, 0x01])];
  const maxChunk = 65535;
  for (let off = 0; off < raw.length || off === 0; off += maxChunk) {
    const end = Math.min(raw.length, off + maxChunk);
    const len = end - off;
    const isFinal = end >= raw.length ? 1 : 0;
    const nlen = (~len) & 0xffff;
    blocks.push(new Uint8Array([isFinal, len & 0xff, (len >>> 8) & 0xff, nlen & 0xff, (nlen >>> 8) & 0xff]));
    blocks.push(raw.subarray(off, end));
    if (isFinal) break;
  }
  blocks.push(u32be(adler32(raw)));
  return concatBytes(blocks);
}

export function deflateBest(raw, { compress = true } = {}) {
  if (compress && _zlib) {
    const d = _zlib.deflateSync(raw, { level: 9 });
    return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  }
  return zlibStore(raw);
}

export function dataUri(mime, bytes, { base64 = true } = {}) {
  if (typeof bytes === 'string') {
    if (base64) {
      const encoded = toBase64(new TextEncoder().encode(bytes));
      return `data:${mime};base64,${encoded}`;
    }
    return `data:${mime};charset=utf-8,${encodeURIComponent(bytes)}`;
  }
  return `data:${mime};base64,${toBase64(bytes)}`;
}

export function cssUrl(uri) {
  return `url("${String(uri).replace(/"/g, '%22')}")`;
}
