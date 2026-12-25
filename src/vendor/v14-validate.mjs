import { checksum, fromBytes, readTag } from './v01-binary.mjs';
import { unpackFont } from './v05-sfnt.mjs';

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

  if (tables.cmap) {
    const cm = tables.cmap;
    if (cm.length < 4) {
      errors.push(`cmap table too short (${cm.length} < 4)`);
    } else {
      const cdv = new DataView(cm.buffer, cm.byteOffset, cm.byteLength);
      const numTables = cdv.getUint16(2, false);
      if (4 + numTables * 8 > cm.length) {
        errors.push(`cmap encoding records (${numTables}) exceed table length (${cm.length})`);
      } else {
        const numGlyphs = tables.maxp && tables.maxp.length >= 6
          ? new DataView(tables.maxp.buffer, tables.maxp.byteOffset, tables.maxp.byteLength).getUint16(4, false)
          : null;
        const visitedSub = new Set();
        for (let i = 0; i < numTables; i++) {
          const subOff = cdv.getUint32(4 + i * 8 + 4, false);
          if (visitedSub.has(subOff)) continue;
          visitedSub.add(subOff);
          if (subOff + 2 > cm.length) {
            errors.push(`cmap subtable ${i} offset (${subOff}) exceeds table length (${cm.length})`);
            continue;
          }
          const subFmt = cdv.getUint16(subOff, false);
          if (subFmt === 13) {
            if (subOff + 16 > cm.length) {
              errors.push(`cmap Format 13 header at ${subOff} exceeds table length (${cm.length})`);
              continue;
            }
            const subLen = cdv.getUint32(subOff + 4, false);
            const numGroups = cdv.getUint32(subOff + 12, false);
            if (subLen < 16 || subOff + subLen > cm.length) {
              errors.push(`cmap Format 13 length (${subLen}) invalid or exceeds cmap table length (${cm.length})`);
              continue;
            }
            if (16 + numGroups * 12 > subLen) {
              errors.push(`cmap Format 13 groups (${numGroups}) exceed subtable length (${subLen})`);
              continue;
            }
            let prevEnd = -1;
            let reportedOrder = false;
            let reportedGid = false;
            for (let g = 0; g < numGroups; g++) {
              const go = subOff + 16 + g * 12;
              const startCp = cdv.getUint32(go, false);
              const endCp = cdv.getUint32(go + 4, false);
              const gid = cdv.getUint32(go + 8, false);
              if (startCp > endCp || endCp > 0x10ffff) {
                errors.push(`cmap Format 13 group ${g} invalid range [0x${startCp.toString(16)}, 0x${endCp.toString(16)}]`);
              } else if (startCp <= prevEnd && !reportedOrder) {
                errors.push(`cmap Format 13 groups not strictly ascending/disjoint (0x${prevEnd.toString(16)} -> 0x${startCp.toString(16)})`);
                reportedOrder = true;
              }
              prevEnd = endCp;
              if (numGlyphs !== null && gid >= numGlyphs && !reportedGid) {
                errors.push(`cmap Format 13 group ${g} glyphID ${gid} >= numGlyphs (${numGlyphs})`);
                reportedGid = true;
              }
            }
            continue;
          }
          if (subFmt !== 14) continue;
          if (subOff + 10 > cm.length) {
            errors.push(`cmap Format 14 header at ${subOff} exceeds table length (${cm.length})`);
            continue;
          }
          const subLen = cdv.getUint32(subOff + 2, false);
          const numRecs = cdv.getUint32(subOff + 6, false);
          if (subLen < 10 || subOff + subLen > cm.length) {
            errors.push(`cmap Format 14 length (${subLen}) invalid or exceeds cmap table length (${cm.length})`);
            continue;
          }
          if (10 + numRecs * 11 > subLen) {
            errors.push(`cmap Format 14 varSelectorRecords (${numRecs}) exceed subtable length (${subLen})`);
            continue;
          }
          let prevVarSel = -1;
          for (let r = 0; r < numRecs; r++) {
            const ro = subOff + 10 + r * 11;
            const varSel = u24(cm, ro);
            const defOff = cdv.getUint32(ro + 3, false);
            const nonDefOff = cdv.getUint32(ro + 7, false);
            if (varSel <= prevVarSel) {
              errors.push(`cmap Format 14 varSelector not strictly ascending (0x${prevVarSel.toString(16)} -> 0x${varSel.toString(16)})`);
            }
            prevVarSel = varSel;
            if (defOff !== 0) {
              if (defOff < 10 || defOff + 4 > subLen) {
                errors.push(`cmap Format 14 varSelector 0x${varSel.toString(16)} defaultUVSOffset (${defOff}) out of bounds (${subLen})`);
              } else {
                const nRanges = cdv.getUint32(subOff + defOff, false);
                if (defOff + 4 + nRanges * 4 > subLen) {
                  errors.push(`cmap Format 14 DefaultUVS (0x${varSel.toString(16)}, ${nRanges} ranges) exceeds subtable length (${subLen})`);
                }
              }
            }
            if (nonDefOff !== 0) {
              if (nonDefOff < 10 || nonDefOff + 4 > subLen) {
                errors.push(`cmap Format 14 varSelector 0x${varSel.toString(16)} nonDefaultUVSOffset (${nonDefOff}) out of bounds (${subLen})`);
              } else {
                const ndAbs = subOff + nonDefOff;
                const numMappings = cdv.getUint32(ndAbs, false);
                if (nonDefOff + 4 + numMappings * 5 > subLen) {
                  errors.push(`cmap Format 14 NonDefaultUVS (0x${varSel.toString(16)}, ${numMappings} mappings) exceeds subtable length (${subLen})`);
                } else {
                  let prevCp = -1;
                  let reportedUnsorted = false;
                  let reportedBadGid = false;
                  for (let m = 0; m < numMappings; m++) {
                    const mo = ndAbs + 4 + m * 5;
                    const cp = u24(cm, mo);
                    const gid = cdv.getUint16(mo + 3, false);
                    if (cp <= prevCp && !reportedUnsorted) {
                      errors.push(`cmap Format 14 NonDefaultUVS (0x${varSel.toString(16)}) unicodeValue not strictly ascending (0x${prevCp.toString(16)} -> 0x${cp.toString(16)})`);
                      reportedUnsorted = true;
                    }
                    prevCp = cp;
                    if (numGlyphs !== null && gid >= numGlyphs && !reportedBadGid) {
                      errors.push(`cmap Format 14 NonDefaultUVS (0x${varSel.toString(16)}, U+${cp.toString(16)}) glyphID ${gid} >= numGlyphs (${numGlyphs})`);
                      reportedBadGid = true;
                    }
                  }
                }
              }
            }
          }
        }
      }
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

  if (tables.GPOS) {
    const gp = tables.GPOS;
    if (gp.length < 10) {
      errors.push(`GPOS table too short (${gp.length} < 10)`);
    } else {
      const gdv = new DataView(gp.buffer, gp.byteOffset, gp.byteLength);
      const maj = gdv.getUint16(0, false);
      const min = gdv.getUint16(2, false);
      const slOff = gdv.getUint16(4, false);
      const flOff = gdv.getUint16(6, false);
      const llOff = gdv.getUint16(8, false);
      const hdrLen = min === 1 ? 14 : 10;
      if (maj !== 1 || (min !== 0 && min !== 1)) {
        errors.push(`GPOS version invalid (${maj}.${min}, expected 1.0 or 1.1)`);
      } else if (gp.length < hdrLen) {
        errors.push(`GPOS v${maj}.${min} table too short (${gp.length} < ${hdrLen})`);
      } else {
        for (const [name, off] of [['scriptListOffset', slOff], ['featureListOffset', flOff], ['lookupListOffset', llOff]]) {
          if (off > 0 && (off < hdrLen || off >= gp.length)) {
            errors.push(`GPOS ${name} (${off}) out of bounds (${gp.length})`);
          }
        }
        if (min === 1) {
          const fvOff = gdv.getUint32(10, false);
          if (fvOff > 0) {
            if (fvOff < 14 || fvOff + 8 > gp.length) {
              errors.push(`GPOS v1.1 featureVariationsOffset (${fvOff}) out of bounds (${gp.length})`);
            } else {
              const fvMaj = gdv.getUint16(fvOff, false);
              const fvMin = gdv.getUint16(fvOff + 2, false);
              const recCount = gdv.getUint32(fvOff + 4, false);
              if (fvMaj !== 1 || fvMin !== 0) {
                errors.push(`GPOS FeatureVariations version invalid (${fvMaj}.${fvMin}, expected 1.0)`);
              } else if (fvOff + 8 + recCount * 8 > gp.length) {
                errors.push(`GPOS FeatureVariations records (${recCount}) exceed table length (${gp.length})`);
              } else {
                for (let i = 0; i < recCount; i++) {
                  const csRel = gdv.getUint32(fvOff + 8 + i * 8, false);
                  const fsRel = gdv.getUint32(fvOff + 12 + i * 8, false);
                  if (csRel > 0) {
                    const csAbs = fvOff + csRel;
                    if (csAbs + 2 > gp.length) {
                      errors.push(`GPOS FeatureVariationRecord[${i}] conditionSetOffset out of bounds`);
                    } else {
                      const cCount = gdv.getUint16(csAbs, false);
                      if (csAbs + 2 + cCount * 4 > gp.length) {
                        errors.push(`GPOS ConditionSet[${i}] (${cCount} conditions) exceeds table length`);
                      } else {
                        for (let c = 0; c < cCount; c++) {
                          const cAbs = csAbs + gdv.getUint32(csAbs + 2 + c * 4, false);
                          if (cAbs + 8 > gp.length) {
                            errors.push(`GPOS Condition[${i}][${c}] exceeds table length`);
                          } else if (gdv.getUint16(cAbs, false) === 1) {
                            const mn = gdv.getInt16(cAbs + 4, false);
                            const mx = gdv.getInt16(cAbs + 6, false);
                            if (mn > mx) errors.push(`GPOS Condition[${i}][${c}] min (${mn}) > max (${mx})`);
                          }
                        }
                      }
                    }
                  }
                  if (fsRel > 0) {
                    const fsAbs = fvOff + fsRel;
                    if (fsAbs + 6 > gp.length) {
                      errors.push(`GPOS FeatureVariationRecord[${i}] featureTableSubstitutionOffset out of bounds`);
                    } else {
                      const fsMaj = gdv.getUint16(fsAbs, false);
                      const fsMin = gdv.getUint16(fsAbs + 2, false);
                      const sCount = gdv.getUint16(fsAbs + 4, false);
                      if (fsMaj !== 1 || fsMin !== 0) {
                        errors.push(`GPOS FeatureTableSubstitution[${i}] version invalid (${fsMaj}.${fsMin})`);
                      } else if (fsAbs + 6 + sCount * 6 > gp.length) {
                        errors.push(`GPOS FeatureTableSubstitution[${i}] (${sCount} subs) exceeds table length`);
                      } else {
                        let prevFi = -1;
                        for (let s = 0; s < sCount; s++) {
                          const fi = gdv.getUint16(fsAbs + 6 + s * 6, false);
                          const altRel = gdv.getUint32(fsAbs + 6 + s * 6 + 2, false);
                          if (fi <= prevFi) {
                            errors.push(`GPOS FeatureTableSubstitution[${i}] featureIndex not strictly sorted (${prevFi} -> ${fi})`);
                          }
                          prevFi = fi;
                          const altAbs = fsAbs + altRel;
                          if (altAbs + 4 > gp.length) {
                            errors.push(`GPOS FeatureTableSubstitution[${i}][${s}] alternateFeatureOffset out of bounds`);
                          } else {
                            const lCnt = gdv.getUint16(altAbs + 2, false);
                            if (altAbs + 4 + lCnt * 2 > gp.length) {
                              errors.push(`GPOS AlternateFeature[${i}][${s}] lookupListIndices exceed table length`);
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  if (tables.GDEF) {
    const gd = tables.GDEF;
    if (gd.length < 12) {
      errors.push(`GDEF table too short (${gd.length} < 12)`);
    } else {
      const gdv = new DataView(gd.buffer, gd.byteOffset, gd.byteLength);
      const maj = gdv.getUint16(0, false);
      const min = gdv.getUint16(2, false);
      if (maj !== 1 || (min !== 0 && min !== 2 && min !== 3)) {
        errors.push(`GDEF version invalid (${maj}.${min}, expected 1.0, 1.2, or 1.3)`);
      } else {
        const hdrMin = min === 0 ? 12 : min === 2 ? 14 : 18;
        if (gd.length < hdrMin) {
          errors.push(`GDEF v${maj}.${min} table too short (${gd.length} < ${hdrMin})`);
        } else {
          const gcdOff = gdv.getUint16(4, false);
          const attOff = gdv.getUint16(6, false);
          const ligOff = gdv.getUint16(8, false);
          const macdOff = gdv.getUint16(10, false);
          for (const [name, off] of [
            ['glyphClassDefOffset', gcdOff],
            ['attachListOffset', attOff],
            ['ligCaretListOffset', ligOff],
            ['markAttachClassDefOffset', macdOff],
          ]) {
            if (off > 0 && (off < hdrMin || off + 4 > gd.length)) {
              errors.push(`GDEF ${name} (${off}) out of bounds (${gd.length})`);
            }
          }
          if (macdOff >= hdrMin && macdOff + 4 <= gd.length) {
            const cFmt = gdv.getUint16(macdOff, false);
            if (cFmt === 1) {
              if (macdOff + 6 > gd.length || macdOff + 6 + gdv.getUint16(macdOff + 4, false) * 2 > gd.length) {
                errors.push(`GDEF MarkAttachClassDef Format 1 exceeds table length (${gd.length})`);
              }
            } else if (cFmt === 2) {
              if (macdOff + 4 + gdv.getUint16(macdOff + 2, false) * 6 > gd.length) {
                errors.push(`GDEF MarkAttachClassDef Format 2 exceeds table length (${gd.length})`);
              }
            } else {
              errors.push(`GDEF MarkAttachClassDef unknown format (${cFmt})`);
            }
          }
          if (min >= 2) {
            const mgsOff = gdv.getUint16(12, false);
            if (mgsOff > 0 && (mgsOff < hdrMin || mgsOff + 4 > gd.length)) {
              errors.push(`GDEF markGlyphSetsDefOffset (${mgsOff}) out of bounds (${gd.length})`);
            }
          }
          if (min === 3) {
            const ivsOff = gdv.getUint32(14, false);
            if (ivsOff > 0 && (ivsOff < hdrMin || ivsOff + 8 > gd.length)) {
              errors.push(`GDEF itemVarStoreOffset (${ivsOff}) out of bounds (${gd.length})`);
            }
          }
        }
      }
    }
  }

  if (tables.VORG) {
    const vg = tables.VORG;
    if (vg.length < 8) {
      errors.push(`VORG table too short (${vg.length} < 8)`);
    } else {
      const vdv = new DataView(vg.buffer, vg.byteOffset, vg.byteLength);
      const maj = vdv.getUint16(0, false);
      const min = vdv.getUint16(2, false);
      const numRecs = vdv.getUint16(6, false);
      if (maj !== 1 || min !== 0) {
        errors.push(`VORG version invalid (${maj}.${min}, expected 1.0)`);
      } else if (8 + numRecs * 4 > vg.length) {
        errors.push(`VORG VertOriginYMetrics (${numRecs} records) exceed table length (${vg.length})`);
      } else {
        let prevGid = -1;
        for (let i = 0; i < numRecs; i++) {
          const gid = vdv.getUint16(8 + i * 4, false);
          if (gid <= prevGid) {
            errors.push(`VORG VertOriginYMetrics not strictly sorted at gid ${gid}`);
          }
          prevGid = gid;
        }
      }
    }
  }

  if (tables.avar) {
    const av = tables.avar;
    if (av.length < 8) {
      errors.push(`avar table too short (${av.length} < 8)`);
    } else {
      const adv = new DataView(av.buffer, av.byteOffset, av.byteLength);
      const maj = adv.getUint16(0, false);
      const min = adv.getUint16(2, false);
      const axisCount = adv.getUint16(6, false);
      if (!((maj === 1 || maj === 2) && min === 0)) {
        errors.push(`avar version invalid (${maj}.${min}, expected 1.0 or 2.0)`);
      } else {
        if (tables.fvar && tables.fvar.length >= 10) {
          const fvarAxes = new DataView(tables.fvar.buffer, tables.fvar.byteOffset, tables.fvar.byteLength).getUint16(8, false);
          if (axisCount !== fvarAxes) {
            errors.push(`avar axisCount (${axisCount}) does not match fvar.axisCount (${fvarAxes})`);
          }
        }
        let off = 8;
        for (let a = 0; a < axisCount; a++) {
          if (off + 2 > av.length) {
            errors.push(`avar axis ${a} positionMapCount out of bounds (${off} >= ${av.length})`);
            break;
          }
          const cnt = adv.getUint16(off, false);
          off += 2;
          if (off + cnt * 4 > av.length) {
            errors.push(`avar axis ${a} (${cnt} pairs) exceeds table length (${av.length})`);
            break;
          }
          if (cnt > 0) {
            let hasNeg1 = false;
            let hasZero = false;
            let hasPos1 = false;
            let prevFrom = -Infinity;
            let prevTo = -Infinity;
            let badFrom = false;
            let badTo = false;
            for (let p = 0; p < cnt; p++) {
              const from = adv.getInt16(off + p * 4, false);
              const to = adv.getInt16(off + p * 4 + 2, false);
              if (from === -16384 && to === -16384) hasNeg1 = true;
              if (from === 0 && to === 0) hasZero = true;
              if (from === 16384 && to === 16384) hasPos1 = true;
              if (p > 0 && !badFrom && from <= prevFrom) {
                badFrom = true;
                errors.push(`avar axis ${a} fromCoordinate not strictly increasing at pair ${p} (${prevFrom} -> ${from}; Firefox OTS drops table)`);
              }
              if (p > 0 && !badTo && to < prevTo) {
                badTo = true;
                errors.push(`avar axis ${a} toCoordinate decreases at pair ${p} (${prevTo} -> ${to}; Firefox OTS drops table)`);
              }
              prevFrom = from;
              prevTo = to;
            }
            if (!(hasNeg1 && hasZero && hasPos1)) {
              errors.push(`avar axis ${a} missing required (-1,-1)/(0,0)/(+1,+1) anchor(s) (Firefox OTS drops table)`);
            }
          }
          off += cnt * 4;
        }
      }
    }
  }

  if (tables.gvar) {
    const gv = tables.gvar;
    if (gv.length < 20) {
      errors.push(`gvar table too short (${gv.length} < 20)`);
    } else {
      const gdv = new DataView(gv.buffer, gv.byteOffset, gv.byteLength);
      const maj = gdv.getUint16(0, false);
      const min = gdv.getUint16(2, false);
      const axisCount = gdv.getUint16(4, false);
      const sharedTupleCount = gdv.getUint16(6, false);
      const sharedTuplesOff = gdv.getUint32(8, false);
      const glyphCount = gdv.getUint16(12, false);
      const gFlags = gdv.getUint16(14, false);
      const dataArrayOff = gdv.getUint32(16, false);
      if (maj !== 1 || min !== 0) {
        errors.push(`gvar version invalid (${maj}.${min}, expected 1.0)`);
      } else {
        if (tables.maxp && tables.maxp.length >= 6) {
          const maxpGlyphs = new DataView(tables.maxp.buffer, tables.maxp.byteOffset, tables.maxp.byteLength).getUint16(4, false);
          if (glyphCount !== maxpGlyphs) {
            errors.push(`gvar glyphCount (${glyphCount}) does not match maxp.numGlyphs (${maxpGlyphs})`);
          }
        }
        if (tables.fvar && tables.fvar.length >= 10) {
          const fvarAxes = new DataView(tables.fvar.buffer, tables.fvar.byteOffset, tables.fvar.byteLength).getUint16(8, false);
          if (axisCount !== fvarAxes) {
            errors.push(`gvar axisCount (${axisCount}) does not match fvar.axisCount (${fvarAxes})`);
          }
        }
        const isLong = (gFlags & 1) !== 0;
        const offSize = isLong ? 4 : 2;
        const offTableEnd = 20 + (glyphCount + 1) * offSize;
        if (offTableEnd > gv.length) {
          errors.push(`gvar glyphVariationDataOffsets (${glyphCount + 1} entries) exceed table length (${gv.length})`);
        }
        if (sharedTupleCount > 0) {
          const sharedBytes = sharedTupleCount * axisCount * 2;
          if (sharedTuplesOff < 20 || sharedTuplesOff + sharedBytes > gv.length) {
            errors.push(`gvar sharedTuples (${sharedTupleCount}x${axisCount} at ${sharedTuplesOff}) exceed table length (${gv.length})`);
          }
        }
        if (dataArrayOff > gv.length) {
          errors.push(`gvar glyphVariationDataArrayOffset (${dataArrayOff}) exceeds table length (${gv.length})`);
        } else if (offTableEnd <= gv.length) {
          let prevOff = 0;
          for (let i = 0; i <= glyphCount; i++) {
            const curOff = isLong
              ? gdv.getUint32(20 + i * 4, false)
              : gdv.getUint16(20 + i * 2, false) * 2;
            if (curOff < prevOff) {
              errors.push(`gvar glyphVariationDataOffsets decreases at index ${i} (${prevOff} -> ${curOff})`);
              break;
            }
            prevOff = curOff;
          }
          if (dataArrayOff + prevOff > gv.length) {
            errors.push(`gvar glyph variation data (${dataArrayOff} + ${prevOff}) exceeds table length (${gv.length})`);
          }
        }
      }
    }
  }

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
