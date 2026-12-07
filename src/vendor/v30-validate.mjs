// Static OpenType / SFNT / WOFF1 / WOFF2 binary validator catching common OTS/CoreText/HarfBuzz/Skia bugs before browser load.
import { checksum, fromBytes, readTag } from './v10-binary.mjs';
import { unpackFont } from './v11-sfnt.mjs';

const REQUIRED_TABLES = ['head', 'hhea', 'maxp', 'hmtx', 'cmap', 'name', 'OS/2', 'post'];

function u24(bytes, off) {
  return (bytes[off] << 16) | (bytes[off + 1] << 8) | bytes[off + 2];
}

function validateColrV1Graph(colr, errors) {
  const cdv = new DataView(colr.buffer, colr.byteOffset, colr.byteLength);
  const bgListOff = cdv.getUint32(14, false);
  const layerListOff = cdv.getUint32(18, false);
  if (!bgListOff || bgListOff + 4 > colr.length) return;
  const numBg = cdv.getUint32(bgListOff, false);
  if (bgListOff + 4 + numBg * 6 > colr.length) {
    errors.push(`COLR v1 BaseGlyphList (${numBg} records) exceeds table length`);
    return;
  }
  const bgPaintAbs = new Map();
  let prevGid = -1;
  for (let i = 0; i < numBg; i++) {
    const o = bgListOff + 4 + i * 6;
    const gid = cdv.getUint16(o, false);
    const rel = cdv.getUint32(o + 2, false);
    if (gid <= prevGid) errors.push(`COLR v1 BaseGlyphList not strictly sorted at gid ${gid}`);
    prevGid = gid;
    const abs = bgListOff + rel;
    if (abs >= colr.length) errors.push(`COLR v1 paint offset for gid ${gid} (${abs}) exceeds table length (${colr.length})`);
    else bgPaintAbs.set(gid, abs);
  }
  const layerAbs = [];
  if (layerListOff) {
    if (layerListOff + 4 > colr.length) {
      errors.push('COLR v1 LayerList header exceeds table length');
    } else {
      const nLayers = cdv.getUint32(layerListOff, false);
      if (layerListOff + 4 + nLayers * 4 > colr.length) {
        errors.push(`COLR v1 LayerList (${nLayers} offsets) exceeds table length`);
      } else {
        for (let i = 0; i < nLayers; i++) {
          const abs = layerListOff + cdv.getUint32(layerListOff + 4 + i * 4, false);
          if (abs >= colr.length) errors.push(`COLR v1 layer ${i} offset (${abs}) exceeds table length`);
          layerAbs.push(abs);
        }
      }
    }
  }

  // Count PaintColrGlyph DAG visits per base glyph (Chrome Skia aborts > 2,048 visits; also detects cycles).
  const MAX_SKIA_VISITS = 2048;
  const memo = new Map();
  const visit = (abs, active) => {
    if (abs >= colr.length) return 1;
    const fmt = colr[abs];
    if (fmt === 1) {
      if (abs + 6 > colr.length) return 1;
      const num = colr[abs + 1];
      const first = cdv.getUint32(abs + 2, false);
      let total = 1;
      for (let i = 0; i < num; i++) {
        if (first + i < layerAbs.length) total += visit(layerAbs[first + i], active);
        if (total > MAX_SKIA_VISITS + 1) return total;
      }
      return total;
    }
    if (fmt === 11) {
      if (abs + 3 > colr.length) return 1;
      const gid = cdv.getUint16(abs + 1, false);
      if (active.has(gid)) { errors.push(`COLR v1 cycle detected at PaintColrGlyph gid ${gid}`); return MAX_SKIA_VISITS + 2; }
      if (memo.has(gid)) return 1 + memo.get(gid);
      const target = bgPaintAbs.get(gid);
      if (target === undefined) return 1;
      active.add(gid);
      const sub = visit(target, active);
      active.delete(gid);
      memo.set(gid, sub);
      return 1 + sub;
    }
    if (fmt === 32) {
      if (abs + 8 > colr.length) return 1;
      const src = abs + u24(colr, abs + 1);
      const dst = abs + u24(colr, abs + 5);
      return 1 + visit(src, active) + visit(dst, active);
    }
    if ((fmt >= 10 && fmt <= 31) && fmt !== 11) {
      if (abs + 4 > colr.length) return 1;
      return 1 + visit(abs + u24(colr, abs + 1), active);
    }
    return 1;
  };
  for (const [gid, abs] of bgPaintAbs.entries()) {
    const v = visit(abs, new Set([gid]));
    if (v > MAX_SKIA_VISITS) {
      errors.push(`COLR v1 glyph ${gid} exceeds Chrome Skia 2048-visit DAG cap (${v} visits)`);
    }
  }
}

export function validateFont(bytes) {
  const errors = [];
  const b = fromBytes(bytes);
  if (b.length < 12) return { valid: false, format: 'unknown', tables: [], byteLength: b.length, errors: ['font buffer shorter than 12 bytes'] };

  let unpacked;
  try {
    unpacked = unpackFont(b);
  } catch (err) {
    return { valid: false, format: 'unknown', tables: [], byteLength: b.length, errors: [String(err?.message ?? err)] };
  }

  const { format, tables } = unpacked;
  const tags = Object.keys(tables);

  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (format === 'sfnt') {
    const n = dv.getUint16(4, false);
    const seen = [];
    for (let i = 0; i < n; i++) {
      const o = 12 + 16 * i;
      const tag = readTag(b, o);
      const wantSum = dv.getUint32(o + 4, false);
      const off = dv.getUint32(o + 8, false);
      const len = dv.getUint32(o + 12, false);
      seen.push(tag);
      if (off % 4 !== 0) errors.push(`SFNT table ${tag} offset ${off} is not 4-byte aligned`);
      if (off + len > b.length) errors.push(`SFNT table ${tag} exceeds buffer length`);
      if (tag !== 'head') {
        const gotSum = checksum(b.subarray(off, off + len));
        if (gotSum !== wantSum) errors.push(`SFNT table ${tag} checksum mismatch (header ${wantSum}, computed ${gotSum})`);
      }
    }
    const sorted = [...seen].sort();
    if (seen.some((t, i) => t !== sorted[i])) errors.push('SFNT directory tags are not sorted in ascending ASCII order');
  }

  for (const req of REQUIRED_TABLES) {
    if (!tables[req]) errors.push(`missing required table "${req}"`);
  }

  if (tables.head) {
    if (tables.head.length < 54) {
      errors.push(`head table too short (${tables.head.length} < 54)`);
    } else {
      const hdv = new DataView(tables.head.buffer, tables.head.byteOffset, tables.head.byteLength);
      const magic = hdv.getUint32(12, false);
      if (magic !== 0x5f0f3cf5) errors.push(`head.magicNumber invalid (0x${magic.toString(16)}, expected 0x5f0f3cf5)`);
      const upm = hdv.getUint16(18, false);
      if (upm < 16 || upm > 16384) errors.push(`head.unitsPerEm out of OpenType bounds (${upm})`);
    }
  }

  if (tables.maxp && tables.hhea && tables.hmtx) {
    const numGlyphs = new DataView(tables.maxp.buffer, tables.maxp.byteOffset, tables.maxp.byteLength).getUint16(4, false);
    const numHMetrics = new DataView(tables.hhea.buffer, tables.hhea.byteOffset, tables.hhea.byteLength).getUint16(34, false);
    const needHmtx = numHMetrics * 4 + Math.max(0, numGlyphs - numHMetrics) * 2;
    if (tables.hmtx.length < needHmtx) {
      errors.push(`hmtx too short (${tables.hmtx.length} < ${needHmtx} for ${numGlyphs} glyphs)`);
    }
  }

  if (tables.COLR && !tables.CPAL) errors.push('COLR table present without required CPAL table');
  if (tables.COLR && tables.COLR.length >= 2) {
    const cdv = new DataView(tables.COLR.buffer, tables.COLR.byteOffset, tables.COLR.byteLength);
    const colrVer = cdv.getUint16(0, false);
    if (colrVer === 1) {
      if (tables.COLR.length < 34) {
        errors.push(`COLR v1 table too short (${tables.COLR.length} < 34)`);
      } else {
        for (const [name, off] of [
          ['baseGlyphListOffset', cdv.getUint32(14, false)],
          ['layerListOffset', cdv.getUint32(18, false)],
          ['clipListOffset', cdv.getUint32(22, false)],
          ['varIndexMapOffset', cdv.getUint32(26, false)],
          ['itemVariationStoreOffset', cdv.getUint32(30, false)],
        ]) {
          if (off > tables.COLR.length) errors.push(`COLR v1 ${name} (${off}) exceeds table length (${tables.COLR.length})`);
        }
        const ivsOff = cdv.getUint32(30, false);
        if (ivsOff > 0 && tables.HVAR) {
          errors.push('Variable COLR v1 paired with HVAR is rejected by Firefox OTS (omit HVAR)');
        }
        validateColrV1Graph(tables.COLR, errors);
      }
    }
  }
  if (tables.gvar && !tables.fvar) errors.push('gvar table present without required fvar table');
  if (tables.avar && !tables.fvar) errors.push('avar table present without required fvar table');
  if (tables.HVAR && !tables.fvar) errors.push('HVAR table present without required fvar table');
  if (tables.MVAR && !tables.fvar) errors.push('MVAR table present without required fvar table');
  if (tables.VVAR && !tables.fvar) errors.push('VVAR table present without required fvar table');
  if (tables.VVAR && (!tables.vhea || !tables.vmtx)) errors.push('VVAR table present without required vhea and vmtx tables');
  if (tables.vhea && tables.vhea.length !== 36) errors.push(`vhea table must be 36 bytes (got ${tables.vhea.length})`);

  // Deep OpenType `CFF2` and `HVAR` structural validation.
  if (tables.CFF2) {
    const c2 = tables.CFF2;
    if (unpacked.flavor !== 0x4f54544f) {
      errors.push(`CFF2 table requires OTTO sfnt flavor (got 0x${unpacked.flavor.toString(16)})`);
    }
    if (c2.length < 5) {
      errors.push(`CFF2 table too short (${c2.length} < 5)`);
    } else {
      const maj = c2[0];
      const min = c2[1];
      const hdrSize = c2[2];
      const topDictLen = (c2[3] << 8) | c2[4];
      if (maj !== 2 || min !== 0) errors.push(`CFF2 version invalid (${maj}.${min}, expected 2.0)`);
      if (hdrSize < 5 || hdrSize + topDictLen > c2.length) {
        errors.push(`CFF2 headerSize (${hdrSize}) + topDictLength (${topDictLen}) exceeds table length (${c2.length})`);
      }
    }
    if (tables.maxp && tables.maxp.length >= 4) {
      const mver = new DataView(tables.maxp.buffer, tables.maxp.byteOffset, tables.maxp.byteLength).getUint32(0, false);
      if (mver !== 0x00005000) errors.push(`CFF2 font requires maxp v0.5 (0x00005000, got 0x${mver.toString(16)})`);
    }
  }
  if (tables.HVAR) {
    const hv = tables.HVAR;
    if (hv.length < 20) {
      errors.push(`HVAR table too short (${hv.length} < 20)`);
    } else {
      const hdv = new DataView(hv.buffer, hv.byteOffset, hv.byteLength);
      const maj = hdv.getUint16(0, false);
      const ivsOff = hdv.getUint32(4, false);
      if (maj !== 1) errors.push(`HVAR majorVersion invalid (${maj}, expected 1)`);
      if (ivsOff < 20 || ivsOff + 8 > hv.length) errors.push(`HVAR itemVariationStoreOffset (${ivsOff}) out of bounds (${hv.length})`);
    }
  }

  // Deep OpenType `SVG ` structural validation (sorted, non-overlapping, in-bounds document records).
  if (tables['SVG ']) {
    const sv = tables['SVG '];
    if (sv.length < 10) {
      errors.push(`SVG table too short (${sv.length} < 10)`);
    } else {
      const sdv = new DataView(sv.buffer, sv.byteOffset, sv.byteLength);
      const docOff = sdv.getUint32(2, false);
      if (docOff < 10 || docOff + 2 > sv.length) {
        errors.push(`SVG svgDocIndexOffset (${docOff}) out of bounds (${sv.length})`);
      } else {
        const nEntries = sdv.getUint16(docOff, false);
        if (docOff + 2 + nEntries * 12 > sv.length) {
          errors.push(`SVG document index (${nEntries} entries) exceeds table length (${sv.length})`);
        } else {
          let prevEnd = -1;
          for (let i = 0; i < nEntries; i++) {
            const o = docOff + 2 + i * 12;
            const sg = sdv.getUint16(o, false);
            const eg = sdv.getUint16(o + 2, false);
            const ro = sdv.getUint32(o + 4, false);
            const rl = sdv.getUint32(o + 8, false);
            if (eg < sg) errors.push(`SVG record ${i} has endGid ${eg} < startGid ${sg}`);
            if (sg <= prevEnd) errors.push(`SVG record ${i} [${sg}..${eg}] overlaps or is unsorted after ${prevEnd}`);
            if (docOff + ro + rl > sv.length) errors.push(`SVG record ${i} payload exceeds table length`);
            prevEnd = eg;
          }
        }
      }
    }
  }

  // Deep OpenType `kern` v0 structural validation (subtable lengths & Format 0 pair count bounds).
  if (tables.kern) {
    const kn = tables.kern;
    if (kn.length < 4) {
      errors.push(`kern table too short (${kn.length} < 4)`);
    } else {
      const kdv = new DataView(kn.buffer, kn.byteOffset, kn.byteLength);
      const ver = kdv.getUint16(0, false);
      if (ver === 0) {
        const nSub = kdv.getUint16(2, false);
        let at = 4;
        for (let i = 0; i < nSub; i++) {
          if (at + 6 > kn.length) { errors.push(`kern subtable ${i} header exceeds table length`); break; }
          const subLen = kdv.getUint16(at + 2, false);
          const cov = kdv.getUint16(at + 4, false);
          if (subLen < 6 || at + subLen > kn.length) {
            errors.push(`kern subtable ${i} length (${subLen}) exceeds table length (${kn.length})`);
            break;
          }
          if ((cov >> 8) === 0 && subLen >= 14) {
            const nPairs = kdv.getUint16(at + 6, false);
            if (14 + nPairs * 6 > subLen) errors.push(`kern subtable ${i} declares ${nPairs} pairs exceeding subLen ${subLen}`);
          }
          at += subLen;
        }
      }
    }
  }

  // Deep Apple AAT `morx` v2 structural validation (chain & subtable bounds and 4-byte alignment).
  if (tables.morx) {
    const mx = tables.morx;
    if (mx.length < 8) {
      errors.push(`morx table too short (${mx.length} < 8)`);
    } else {
      const mdv = new DataView(mx.buffer, mx.byteOffset, mx.byteLength);
      const nChains = mdv.getUint32(4, false);
      let at = 8;
      for (let c = 0; c < nChains; c++) {
        if (at + 16 > mx.length) { errors.push(`morx chain ${c} header exceeds table length`); break; }
        const cLen = mdv.getUint32(at + 4, false);
        const nFeats = mdv.getUint32(at + 8, false);
        const nSubs = mdv.getUint32(at + 12, false);
        if (cLen < 16 || cLen % 4 !== 0 || at + cLen > mx.length) {
          errors.push(`morx chain ${c} length (${cLen}) invalid, misaligned, or out of bounds`);
          break;
        }
        let sat = at + 16 + nFeats * 12;
        if (sat > at + cLen) { errors.push(`morx chain ${c} features exceed chainLength`); break; }
        for (let s = 0; s < nSubs; s++) {
          if (sat + 12 > at + cLen) { errors.push(`morx chain ${c} subtable ${s} exceeds chainLength`); break; }
          const sLen = mdv.getUint32(sat, false);
          if (sLen < 12 || sLen % 4 !== 0 || sat + sLen > at + cLen) {
            errors.push(`morx chain ${c} subtable ${s} length (${sLen}) invalid or misaligned`);
            break;
          }
          sat += sLen;
        }
        at += cLen;
      }
    }
  }

  // Deep OpenType `MATH` structural validation (header offsets + WebKit >= 12B MathVariants guard).
  if (tables.MATH) {
    const mt = tables.MATH;
    if (mt.length < 10) {
      errors.push(`MATH table too short (${mt.length} < 10)`);
    } else {
      const mdv = new DataView(mt.buffer, mt.byteOffset, mt.byteLength);
      const mcOff = mdv.getUint16(4, false);
      const mgiOff = mdv.getUint16(6, false);
      const mvOff = mdv.getUint16(8, false);
      if (mcOff > 0 && mcOff + 214 > mt.length) errors.push(`MATH MathConstants exceeds table length (${mt.length})`);
      if (mgiOff > 0 && mgiOff + 8 > mt.length) errors.push(`MATH MathGlyphInfo exceeds table length (${mt.length})`);
      if (mvOff > 0) {
        if (mt.length - mvOff < 12) {
          errors.push(`MATH MathVariants shorter than 12 bytes (${mt.length - mvOff}; WebKit rejects < 12)`);
        } else {
          const vCount = mdv.getUint16(mvOff + 6, false);
          const hCount = mdv.getUint16(mvOff + 8, false);
          if (mvOff + 10 + 2 * (vCount + hCount) > mt.length) {
            errors.push(`MATH MathVariants construction offsets (${vCount}+${hCount}) exceed table length`);
          }
        }
      }
    }
  }

  // Srijika (W7212049976) variable-font metadata guard: every fvar axis/named-instance and STAT axis/axis-value
  // nameID >= 256 must exist in the `name` table (catches FontBakery/ttx/CoreText dangling references).
  if (tables.name && (tables.fvar || tables.STAT)) {
    const nm = tables.name;
    const nameIds = new Set();
    if (nm.length >= 6) {
      const ndv = new DataView(nm.buffer, nm.byteOffset, nm.byteLength);
      const count = ndv.getUint16(2, false);
      for (let i = 0; i < count && 6 + (i + 1) * 12 <= nm.length; i++) {
        nameIds.add(ndv.getUint16(6 + i * 12 + 6, false));
      }
    }
    if (tables.fvar && tables.fvar.length >= 16) {
      const fdv = new DataView(tables.fvar.buffer, tables.fvar.byteOffset, tables.fvar.byteLength);
      const axesOff = fdv.getUint16(4, false);
      const axisCount = fdv.getUint16(8, false);
      const axisSize = fdv.getUint16(10, false);
      const instCount = fdv.getUint16(12, false);
      const instSize = fdv.getUint16(14, false);
      for (let i = 0; i < axisCount && axesOff + (i + 1) * axisSize <= tables.fvar.length; i++) {
        const nid = fdv.getUint16(axesOff + i * axisSize + 18, false);
        if (nid >= 256 && !nameIds.has(nid)) {
          errors.push(`fvar axis ${i} references missing nameID ${nid} (FontBakery/ttx dangling reference)`);
        }
      }
      const instBase = axesOff + axisCount * axisSize;
      const psOff = 4 + 4 * axisCount;
      for (let i = 0; i < instCount && instBase + (i + 1) * instSize <= tables.fvar.length; i++) {
        const o = instBase + i * instSize;
        const subId = fdv.getUint16(o, false);
        if (subId >= 256 && !nameIds.has(subId)) {
          errors.push(`fvar instance ${i} subfamilyNameID ${subId} missing from name table`);
        }
        if (instSize >= psOff + 2) {
          const psId = fdv.getUint16(o + psOff, false);
          if (psId >= 256 && psId !== 0xffff && !nameIds.has(psId)) {
            errors.push(`fvar instance ${i} postScriptNameID ${psId} missing from name table`);
          }
        }
      }
    }
    if (tables.STAT && tables.STAT.length >= 16) {
      const sdv = new DataView(tables.STAT.buffer, tables.STAT.byteOffset, tables.STAT.byteLength);
      const axisSize = sdv.getUint16(4, false);
      const axisCount = sdv.getUint16(6, false);
      const axesOff = sdv.getUint32(8, false);
      for (let i = 0; i < axisCount && axesOff + (i + 1) * axisSize <= tables.STAT.length; i++) {
        const nid = sdv.getUint16(axesOff + i * axisSize + 4, false);
        if (nid >= 256 && !nameIds.has(nid)) {
          errors.push(`STAT design axis ${i} references missing nameID ${nid} (FontBakery/ttx dangling reference)`);
        }
      }
      if (tables.STAT.length >= 18) {
        const avCount = sdv.getUint16(12, false);
        const avArrOff = sdv.getUint32(14, false);
        if (avCount > 0 && avArrOff > 0 && avArrOff + avCount * 2 <= tables.STAT.length) {
          for (let i = 0; i < avCount; i++) {
            const avOff = avArrOff + sdv.getUint16(avArrOff + i * 2, false);
            if (avOff + 8 > tables.STAT.length) continue;
            const fmt = sdv.getUint16(avOff, false);
            // Formats 1, 2, 3, and 4 all store `valueNameID` at byte offset +6 (fmt 4 has axisCount at +2, flags at +4, valueNameID at +6).
            if (fmt >= 1 && fmt <= 4) {
              const nid = sdv.getUint16(avOff + 6, false);
              if (nid >= 256 && !nameIds.has(nid)) {
                errors.push(`STAT axis value ${i} (format ${fmt}) valueNameID ${nid} missing from name table`);
              }
            }
          }
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    format,
    tables: tags.sort(),
    byteLength: b.length,
    errors,
  };
}
