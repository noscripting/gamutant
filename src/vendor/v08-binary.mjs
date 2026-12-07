// Zero-dependency isomorphic binary packing primitives for OpenType / SFNT / WOFF / WOFF2.
// Returns Node Buffer instances in Node (for seamless interop with Buffer.isBuffer callers) and Uint8Array in browsers.
const _hasBuffer = typeof Buffer !== 'undefined';

export function alloc(len) {
  return _hasBuffer ? Buffer.alloc(len) : new Uint8Array(len);
}

export function fromBytes(arr) {
  if (_hasBuffer) return Buffer.isBuffer(arr) ? arr : Buffer.from(arr);
  return arr instanceof Uint8Array ? arr : new Uint8Array(arr);
}

export function cat(parts) {
  if (_hasBuffer) return Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p.buffer, p.byteOffset, p.byteLength))));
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

export function pad4(bytes) {
  const rem = (-bytes.length) & 3;
  return rem ? cat([bytes, alloc(rem)]) : fromBytes(bytes);
}

export function pack(fmt, ...vals) {
  const sizes = { B: 1, b: 1, H: 2, h: 2, I: 4, i: 4, t: 4, q: 8 };
  let total = 0;
  for (let i = 0; i < fmt.length; i++) {
    const sz = sizes[fmt[i]];
    if (!sz) throw new Error(`punchcut: unknown pack format char "${fmt[i]}"`);
    total += sz;
  }
  const out = alloc(total);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let at = 0;
  let k = 0;
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c === 'q') {
      at += 8;
      k++;
      continue;
    }
    const v = vals[k++];
    if (c === 'B') { dv.setUint8(at, v & 0xff); at += 1; }
    else if (c === 'b') { dv.setInt8(at, v); at += 1; }
    else if (c === 'H') { dv.setUint16(at, v & 0xffff, false); at += 2; }
    else if (c === 'h') { dv.setInt16(at, v, false); at += 2; }
    else if (c === 'I') { dv.setUint32(at, v >>> 0, false); at += 4; }
    else if (c === 'i') { dv.setInt32(at, v | 0, false); at += 4; }
    else if (c === 't') {
      for (let j = 0; j < 4; j++) out[at + j] = (v.charCodeAt(j) || 0x20) & 0xff;
      at += 4;
    }
  }
  return out;
}

export function checksum(bytes) {
  const b = pad4(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let sum = 0;
  for (let i = 0; i < b.length; i += 4) sum = (sum + dv.getUint32(i, false)) >>> 0;
  return sum;
}

export function readTag(bytes, off = 0) {
  return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
}

export function toBase64(bytes) {
  if (_hasBuffer) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function fontDataUri(bytes, format = 'woff') {
  const mime = format === 'woff2' ? 'font/woff2' : format === 'ttf' ? 'font/ttf' : format === 'otf' ? 'font/otf' : 'font/woff';
  return `data:${mime};base64,${toBase64(bytes)}`;
}

export const f2dot14 = (x) => Math.max(-32768, Math.min(32767, Math.round(x * 16384)));
export const fixed16 = (x) => Math.round(x * 65536) | 0;
