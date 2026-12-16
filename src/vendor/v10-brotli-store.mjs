export function storeBrotli(bytes) {
  if (!bytes.length) return Uint8Array.of(6);
  const blocks = Math.ceil(bytes.length / 65536);
  const out = new Uint8Array(bytes.length + 3 * blocks + 1);
  let write = 0;
  for (let start = 0; start < bytes.length; start += 65536) {
    const length = Math.min(65536, bytes.length - start);
    const shift = start === 0 ? 4 : 3;
    const header = ((length - 1) | 0x10000) << shift;
    out.set([header & 255, (header >>> 8) & 255, header >>> 16], write);
    out.set(bytes.subarray(start, start + length), write + 3);
    write += 3 + length;
  }
  out[write] = 3; // ISLAST and ISLASTEMPTY
  return out;
}

export function readStoredBrotli(bytes) {
  if (bytes.length === 1 && bytes[0] === 6) return new Uint8Array();
  const result = new Uint8Array(bytes.length);
  let read = 0, write = 0;
  while (read + 3 < bytes.length) {
    const shift = read === 0 ? 4 : 3;
    const header = bytes[read] | bytes[read + 1] << 8 | bytes[read + 2] << 16;
    const storedFlag = 1 << (16 + shift);
    if ((header & ((1 << shift) - 1)) || (header >>> (16 + shift)) !== 1) break;
    const length = ((header - storedFlag) >>> shift) + 1;
    read += 3;
    if (read + length > bytes.length - 1) break;
    result.set(bytes.subarray(read, read + length), write);
    read += length;
    write += length;
    if (read === bytes.length - 1 && bytes[read] === 3) return result.subarray(0, write);
  }
  throw new Error('punchcut: compressed WOFF2 stream needs a Brotli decoder');
}
