// Pure-Node W3C WOFF 2.0 null-transform + Brotli quality-11 encoder/decoder (zero external dependencies).
import { alloc, cat, fromBytes, pack, readTag } from './v10-binary.mjs';
import { packSfnt, unpackFont } from './v11-sfnt.mjs';

const _isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
const _zlib = _isNode ? (await import('node:zlib')).default : null;

const WOFF2_TAGS = [
  'cmap','head','hhea','hmtx','maxp','name','OS/2','post','cvt ','fpgm','glyf','loca','prep','CFF ','VORG','EBDT',
  'EBLC','gasp','hdmx','kern','LTSH','PCLT','VDMX','vhea','vmtx','BASE','GDEF','GPOS','GSUB','EBSC','JSTF','MATH',
  'CBDT','CBLC','COLR','CPAL','SVG ','sbix','acnt','avar','bdat','bloc','bsln','cvar','fdsc','feat','fmtx','fvar',
  'gvar','hsty','just','lcar','mort','morx','opbd','prop','trak','Zapf','Silf','Glat','Gloc','Feat','Sill',
];

const pad4Len = (n) => (n + 3) & ~3;
const u128 = (v) => {
  const bytes = [v & 0x7f];
  v >>>= 7;
  while (v) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  return fromBytes(bytes);
};

export function toWoff2(buf) {
  const b = fromBytes(buf);
  if (readTag(b, 0) === 'wOF2') return b;
  if (!_zlib) throw new Error('punchcut: toWoff2 requires Node zlib (Brotli)');
  const { flavor, tables: map } = unpackFont(b);
  const tags = Object.keys(map).sort();
  const n = tags.length;
  const dir = [];
  let totalSfnt = 12 + 16 * n;
  for (const tag of tags) {
    const data = map[tag];
    const idx = WOFF2_TAGS.indexOf(tag);
    const xform = (tag === 'glyf' || tag === 'loca') ? 3 : 0; // null transform (3 for glyf/loca, 0 for others)
    dir.push(fromBytes([(xform << 6) | (idx >= 0 ? idx : 63)]));
    if (idx < 0) dir.push(pack('t', tag));
    dir.push(u128(data.length));
    totalSfnt += pad4Len(data.length);
  }
  const dirBuf = cat(dir);
  const stream = cat(tags.map((t) => map[t]));
  const comp = fromBytes(
    _zlib.brotliCompressSync(stream, {
      params: {
        [_zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [_zlib.constants.BROTLI_PARAM_SIZE_HINT]: stream.length,
      },
    }),
  );
  const length = pad4Len(48 + dirBuf.length + comp.length);
  const head = alloc(48);
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  head.set(pack('t', 'wOF2'), 0);
  dv.setUint32(4, flavor >>> 0, false);
  dv.setUint32(8, length, false);
  dv.setUint16(12, n, false);
  dv.setUint32(16, totalSfnt, false);
  dv.setUint32(20, comp.length, false);
  dv.setUint16(24, 1, false);
  return cat([head, dirBuf, comp, alloc(length - 48 - dirBuf.length - comp.length)]);
}

export function toTtf(buf) {
  const b = fromBytes(buf);
  const sig = readTag(b, 0);
  if (sig !== 'wOFF' && sig !== 'wOF2') return b;
  const { flavor, tables } = unpackFont(b);
  return packSfnt(tables, { flavor });
}
