// OpenType GSUB / GPOS / GDEF binary table builders (all CoverageFormat1 and Subst/Pos tables auto-sorted by glyph ID
// so CoreText and HarfBuzz binary searches never miss).
import { cat, fontDataUri, fromBytes, pack, pad4 } from './v27-binary.mjs';
import { buildBaseTables, packSfnt, packWoff } from './v28-sfnt.mjs';
import { validateFont } from './v42-validate.mjs';
import { toWoff2 } from './v30-woff2.mjs';

export const cov1 = (gids) => {
  const s = [...gids].sort((a, b) => a - b);
  return cat([pack('HH', 1, s.length), ...s.map((g) => pack('H', g))]);
};

export const covRange = (start, end) => pack('HHHHH', 2, 1, start, end, 0);

export const cd1 = (start, vals) => cat([pack('HHH', 1, start, vals.length), ...vals.map((x) => pack('H', x))]);

export const singleSubst = (pairs) => {
  const s = [...pairs].sort((a, b) => a[0] - b[0]);
  return cat([pack('HHH', 2, 6 + s.length * 2, s.length), ...s.map((p) => pack('H', p[1])), cov1(s.map((p) => p[0]))]);
};

export const altSubst = (entries) => {
  const s = [...entries].sort((a, b) => a[0] - b[0]);
  const cov = cov1(s.map(([g]) => g));
  const sets = s.map(([, alts]) => cat([pack('H', alts.length), ...alts.map((a) => pack('H', a))]));
  const hdr = 6 + s.length * 2;
  let cur = hdr + cov.length;
  const offs = sets.map((b) => {
    const o = cur;
    cur += b.length;
    return o;
  });
  if (cur > 65535) throw new RangeError(`punchcut: altSubst subtable (${cur} B) exceeds 16-bit offset cap`);
  return cat([pack('HHH', 1, hdr, s.length), ...offs.map((o) => pack('H', o)), cov, ...sets]);
};

export const multSubst = (pairs) => {
  const s = [...pairs].sort((a, b) => a[0] - b[0]);
  const seqs = s.map((p) => cat([pack('H', p[1].length), ...p[1].map((g) => pack('H', g))]));
  const cov = cov1(s.map((p) => p[0]));
  let o = 6 + seqs.length * 2;
  const covOff = o;
  o += cov.length;
  const offs = seqs.map((sq) => {
    const cur = o;
    o += sq.length;
    return cur;
  });
  return cat([pack('HHH', 1, covOff, seqs.length), ...offs.map((x) => pack('H', x)), cov, ...seqs]);
};

export function ligSubst2(groups) {
  const sorted = [...groups].sort((a, b) => a[0] - b[0]);
  const cov = cov1(sorted.map((g) => g[0]));
  const sets = sorted.map(([, ligs]) => {
    let lo = 2 + ligs.length * 2;
    const ligBufs = ligs.map(([g2, out]) => pack('HHH', out, 2, g2));
    const lOffs = ligBufs.map((b) => {
      const cur = lo;
      lo += b.length;
      return cur;
    });
    return cat([pack('H', ligs.length), ...lOffs.map((o) => pack('H', o)), ...ligBufs]);
  });
  let off = 6 + sets.length * 2;
  const covOff = off;
  off += cov.length;
  const sOffs = sets.map((s) => {
    const cur = off;
    off += s.length;
    return cur;
  });
  return cat([pack('HHH', 1, covOff, sets.length), ...sOffs.map((o) => pack('H', o)), cov, ...sets]);
}

export const chain3Sub = (r, maxGid) => {
  const back = [...(r.back || [])].reverse();
  const inp = r.inp || [];
  const ahead = r.ahead || [];
  const subst = r.subst || [];
  const all = [...back, ...inp, ...ahead];
  let wildIdx = -1;
  const covs = [];
  const map = [];
  for (const s of all) {
    if (s === '*') {
      if (wildIdx < 0) {
        wildIdx = covs.length;
        covs.push(covRange(1, maxGid));
      }
      map.push(wildIdx);
    } else {
      map.push(covs.length);
      covs.push(cov1(s));
    }
  }
  let off = 4 + back.length * 2 + 2 + inp.length * 2 + 2 + ahead.length * 2 + 2 + subst.length * 4;
  const offs = covs.map((x) => {
    const cur = off;
    off += x.length;
    return cur;
  });
  let si = 0;
  const parts = [pack('HH', 3, back.length)];
  for (let i = 0; i < back.length; i++) parts.push(pack('H', offs[map[si++]]));
  parts.push(pack('H', inp.length));
  for (let i = 0; i < inp.length; i++) parts.push(pack('H', offs[map[si++]]));
  parts.push(pack('H', ahead.length));
  for (let i = 0; i < ahead.length; i++) parts.push(pack('H', offs[map[si++]]));
  parts.push(pack('H', subst.length));
  for (const [qi, li] of subst) parts.push(pack('HH', qi, li));
  return cat([...parts, ...covs]);
};

export const chainSubst2 = ({ covGids, backCD, inpCD, aheadCD, classSets }) => {
  const mkSet = (rules) => {
    if (!rules || !rules.length) return null;
    const enc = rules.map((r) => {
      const bk = [...(r.back || [])].reverse();
      const it = r.inpTail || [];
      const ah = r.ahead || [];
      const sb = r.subst || [];
      return cat([
        pack('H', bk.length), ...bk.map((x) => pack('H', x)),
        pack('H', 1 + it.length), ...it.map((x) => pack('H', x)),
        pack('H', ah.length), ...ah.map((x) => pack('H', x)),
        pack('H', sb.length), ...sb.flatMap(([si, li]) => [pack('H', si), pack('H', li)]),
      ]);
    });
    let o = 2 + enc.length * 2;
    const offs = enc.map((er) => {
      const cur = o;
      o += er.length;
      return cur;
    });
    return cat([pack('H', enc.length), ...offs.map((x) => pack('H', x)), ...enc]);
  };
  const cov = cov1(covGids);
  const encSets = classSets.map(mkSet);
  let off = 12 + encSets.length * 2;
  const covOff = off; off += cov.length;
  const bOff = off; off += backCD.length;
  const iOff = off; off += inpCD.length;
  const aOff = off; off += aheadCD.length;
  const setOffs = encSets.map((s) => {
    if (!s) return 0;
    const cur = off;
    off += s.length;
    return cur;
  });
  return cat([pack('HHHHHH', 2, covOff, bOff, iOff, aOff, encSets.length), ...setOffs.map((x) => pack('H', x)), cov, backCD, inpCD, aheadCD, ...encSets.filter(Boolean)]);
};

export const wrapLookup = (type, subs, flag = 0) => {
  let off = 6 + subs.length * 2;
  const offs = subs.map((s) => {
    const o = off;
    off += s.length;
    return o;
  });
  return cat([pack('HHH', type, flag, subs.length), ...offs.map((o) => pack('H', o)), ...subs]);
};

export const wrapExt7 = (extType, subs, flag = 0) => {
  const n = subs.length;
  let off = 6 + n * 2;
  let bodyOff = off + n * 8;
  const recOffs = [];
  const recs = [];
  for (const sub of subs) {
    recOffs.push(off);
    recs.push(pack('HHI', 1, extType, bodyOff - off));
    off += 8;
    bodyOff += sub.length;
  }
  return cat([pack('HHH', 7, flag, n), ...recOffs.map((o) => pack('H', o)), ...recs, ...subs]);
};

export function wrapMarkFilter(type, subs, setIdx) {
  let off = 8 + subs.length * 2;
  const offs = subs.map((s) => {
    const cur = off;
    off += s.length;
    return cur;
  });
  return cat([pack('HHH', type, 0x0010, subs.length), ...offs.map((o) => pack('H', o)), pack('H', setIdx), ...subs]);
}

export function buildScriptList(scripts = ['DFLT', 'latn'], featIndices = [0]) {
  const tags = [...new Set(scripts)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const langSys = cat([pack('HHH', 0, 0xffff, featIndices.length), ...featIndices.map((i) => pack('H', i))]);
  const script = cat([pack('HH', 4, 0), langSys]);
  const baseOff = 2 + tags.length * 6;
  return cat([pack('H', tags.length), ...tags.map((t, i) => pack('tH', t, baseOff + i * script.length)), ...tags.map(() => script)]);
}

export function buildGsub({ bodies, llBodyIdx, featIdx, tag = 'rlig', scripts = ['DFLT', 'latn'] }) {
  const idx = llBodyIdx || bodies.map((_, i) => i);
  const fIdx = featIdx || idx.map((_, i) => i);
  let off = 2 + idx.length * 2;
  const bodyOffs = bodies.map((b) => {
    const cur = off;
    off += b.length;
    return cur;
  });
  const llOffs = idx.map((bi) => bodyOffs[bi]);
  const lookupList = cat([pack('H', llOffs.length), ...llOffs.map((o) => pack('H', o)), ...bodies]);
  const featTable = cat([pack('HH', 0, fIdx.length), ...fIdx.map((i) => pack('H', i))]);
  const featureList = cat([pack('H', 1), pack('tH', tag, 8), featTable]);
  const scriptList = buildScriptList(scripts, [0]);
  const sOff = 10;
  const fOff = sOff + scriptList.length;
  const lOff = fOff + featureList.length;
  return cat([pack('HHHHH', 1, 0, sOff, fOff, lOff), scriptList, featureList, lookupList]);
}

export function buildGsubMulti({ bodies, features, scripts = ['DFLT', 'latn'] }) {
  let off = 2 + bodies.length * 2;
  const llOffs = bodies.map((b) => {
    const cur = off;
    off += b.length;
    return cur;
  });
  const lookupList = cat([pack('H', llOffs.length), ...llOffs.map((o) => pack('H', o)), ...bodies]);
  const sorted = [...features].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const fTabs = sorted.map(([, ls]) => cat([pack('HH', 0, ls.length), ...ls.map((i) => pack('H', i))]));
  let fAt = 2 + sorted.length * 6;
  const fRecs = sorted.map(([tag], i) => {
    const cur = fAt;
    fAt += fTabs[i].length;
    return pack('tH', tag, cur);
  });
  const featureList = cat([pack('H', sorted.length), ...fRecs, ...fTabs]);
  const scriptList = buildScriptList(scripts, sorted.map((_, i) => i));
  const sOff = 10;
  const fOff = sOff + scriptList.length;
  const lOff = fOff + featureList.length;
  return cat([pack('HHHHH', 1, 0, sOff, fOff, lOff), scriptList, featureList, lookupList]);
}

// Multi-feature GSUB builder with LookupList offset sharing (`llBodyIdx[lookupIdx] = bodyIdx`).
export function buildGsubMultiShared({ bodies, llBodyIdx, features, scripts = ['DFLT', 'latn'] }) {
  const idx = llBodyIdx || bodies.map((_, i) => i);
  let off = 2 + idx.length * 2;
  const bodyOffs = bodies.map((b) => {
    const cur = off;
    off += b.length;
    return cur;
  });
  if (bodyOffs.length && bodyOffs[bodyOffs.length - 1] > 65535) {
    throw new RangeError(`punchcut: buildGsubMultiShared LookupList offset overflow (${bodyOffs[bodyOffs.length - 1]})`);
  }
  const llOffs = idx.map((bi) => bodyOffs[bi]);
  const lookupList = cat([pack('H', llOffs.length), ...llOffs.map((o) => pack('H', o)), ...bodies]);
  const sorted = [...features].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const fTabs = sorted.map(([, ls]) => cat([pack('HH', 0, ls.length), ...ls.map((i) => pack('H', i))]));
  let fAt = 2 + sorted.length * 6;
  const fRecs = sorted.map(([tag], i) => {
    const cur = fAt;
    fAt += fTabs[i].length;
    return pack('tH', tag, cur);
  });
  const featureList = cat([pack('H', sorted.length), ...fRecs, ...fTabs]);
  const scriptList = buildScriptList(scripts, sorted.map((_, i) => i));
  const sOff = 10;
  const fOff = sOff + scriptList.length;
  const lOff = fOff + featureList.length;
  return cat([pack('HHHHH', 1, 0, sOff, fOff, lOff), scriptList, featureList, lookupList]);
}

export function buildGsubExt({ entries, featIdx, tag = 'rlig' }) {
  const fIdx = featIdx || entries.map((_, i) => i);
  const isRaw = (e) => e instanceof Uint8Array;
  const hdrLens = entries.map((e) => (isRaw(e) ? e.length : 6 + e.subs.length * 2 + (e.markSet != null ? 2 : 0) + e.subs.length * 8));
  let hOff = 2 + entries.length * 2;
  const llOffs = hdrLens.map((l) => {
    const o = hOff;
    hOff += l;
    return o;
  });
  let tailOff = hOff;
  const hdrs = [];
  const tails = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (isRaw(e)) {
      hdrs.push(e);
      continue;
    }
    const n = e.subs.length;
    const hasMs = e.markSet != null;
    const flag = (e.flag ?? 0) | (hasMs ? 0x0010 : 0);
    const recStart = 6 + n * 2 + (hasMs ? 2 : 0);
    const subOffs = [];
    const extRecs = [];
    for (let j = 0; j < n; j++) {
      const recOff = recStart + j * 8;
      subOffs.push(recOff);
      const extAbs = llOffs[i] + recOff;
      extRecs.push(pack('HHI', 1, e.extType, tailOff - extAbs));
      tails.push(e.subs[j]);
      tailOff += e.subs[j].length;
    }
    hdrs.push(
      cat([
        pack('HHH', 7, flag, n),
        ...subOffs.map((o) => pack('H', o)),
        ...(hasMs ? [pack('H', e.markSet)] : []),
        ...extRecs,
      ]),
    );
  }
  const lookupList = cat([pack('H', llOffs.length), ...llOffs.map((o) => pack('H', o)), ...hdrs, ...tails]);
  const featTable = cat([pack('HH', 0, fIdx.length), ...fIdx.map((i) => pack('H', i))]);
  const featureList = cat([pack('H', 1), pack('tH', tag, 8), featTable]);
  const scriptList = buildScriptList();
  const sOff = 10;
  const fOff = sOff + scriptList.length;
  const lOff = fOff + featureList.length;
  return cat([pack('HHHHH', 1, 0, sOff, fOff, lOff), scriptList, featureList, lookupList]);
}

export function buildGsubFeatVars({ bodies, tag = 'calt', defaultLookups = [], records = [] }) {
  let loff = 2 + bodies.length * 2;
  const llOffs = bodies.map((b) => {
    const o = loff;
    loff += b.length;
    return o;
  });
  const lookupList = cat([pack('H', bodies.length), ...llOffs.map((o) => pack('H', o)), ...bodies]);
  const scriptList = buildScriptList();
  const defFeat = cat([pack('HH', 0, defaultLookups.length), ...defaultLookups.map((i) => pack('H', i))]);
  const featureList = cat([pack('H', 1), pack('tH', tag, 8), defFeat]);
  const fvRecs = [];
  const fvPayloads = [];
  let fvOff = 8 + records.length * 8;
  for (const rec of records) {
    const cHdr = 2 + 4 * rec.conditions.length;
    const condSet = cat([
      pack('H', rec.conditions.length),
      ...rec.conditions.map((_, i) => pack('I', cHdr + i * 8)),
      ...rec.conditions.map(([ax, mn, mx]) => pack('HHhh', 1, ax, mn, mx)),
    ]);
    const altFeat = cat([pack('HH', 0, rec.lookupIndices.length), ...rec.lookupIndices.map((i) => pack('H', i))]);
    const featSub = cat([pack('HHHHI', 1, 0, 1, 0, 12), altFeat]);
    const csOff = fvOff; fvOff += condSet.length;
    const fsOff = fvOff; fvOff += featSub.length;
    fvRecs.push(pack('II', csOff, fsOff));
    fvPayloads.push(condSet, featSub);
  }
  const featVars = cat([pack('HHI', 1, 0, records.length), ...fvRecs, ...fvPayloads]);
  const slOff = 14;
  const flOff = slOff + scriptList.length;
  const llOff = flOff + featureList.length;
  const fvTableOff = llOff + lookupList.length;
  return cat([pack('HHHHHI', 1, 1, slOff, flOff, llOff, fvTableOff), scriptList, featureList, lookupList, featVars]);
}

// Deduplicating GSUB builder enforcing HarfBuzz's 16,384 subtable-visit and 64x expansion sanitizer ceilings.
export function gsubShared(lookups, feats, { ceilings = true } = {}) {
  const blobs = [];
  const blobOf = new Map();
  const uniq = [];
  const uniqOf = new Map();
  const keyOf = (b) => {
    const u = fromBytes(b);
    let s = '';
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
    return s;
  };
  const blobId = (b) => {
    const k = keyOf(b);
    if (!blobOf.has(k)) {
      blobOf.set(k, blobs.length);
      blobs.push(fromBytes(b));
    }
    return blobOf.get(k);
  };
  const entry = lookups.map((l) => {
    const ids = l.subs.map(blobId);
    const k = l.type + ':' + ids.join(',');
    if (!uniqOf.has(k)) {
      uniqOf.set(k, uniq.length);
      uniq.push({ type: l.type, ids });
    }
    return uniqOf.get(k);
  });
  const visits = entry.reduce((a, e) => a + uniq[e].ids.length, 0);
  if (ceilings && visits > 16384) throw new Error(`gsubShared: ${visits} subtable visits exceed HarfBuzz's 16,384 sanitizer ceiling`);
  const sorted = (typeof feats[0] === 'number' || !feats.length ? [['calt', feats]] : feats)
    .slice()
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const langSys = cat([pack('HHH', 0, 0xffff, sorted.length), ...sorted.map((_, i) => pack('H', i))]);
  const script = cat([pack('HH', 4, 0), langSys]);
  const scriptList = cat([pack('H', 2), pack('tH', 'DFLT', 14), pack('tH', 'latn', 14), script]);
  const uOrder = uniq.map((_, i) => i);
  if (uOrder.length > 1) {
    let big = 0;
    for (let i = 1; i < uniq.length; i++) if (uniq[i].ids.length > uniq[big].ids.length) big = i;
    uOrder.splice(big, 1);
    uOrder.push(big);
  }
  const uSize = (u) => 6 + 2 * u.ids.length + 8 * u.ids.length;
  const uAt = new Array(uniq.length);
  let at = 2 + 2 * lookups.length;
  for (const i of uOrder) {
    uAt[i] = at;
    at += uSize(uniq[i]);
  }
  const lastU = uOrder.length ? uAt[uOrder[uOrder.length - 1]] : 0;
  if (lastU > 65535) throw new Error(`${lookups.length} lookups (${uniq.length} kept): last LookupList offset ${lastU} is over 65,535`);
  const lookupListLen = at;
  const fTabs = sorted.map(([, ls]) => cat([pack('HH', 0, ls.length), ...ls.map((x) => pack('H', x))]));
  let fo = 2 + 6 * sorted.length;
  const fOff = fTabs.map((t) => {
    const o = fo;
    fo += t.length;
    return o;
  });
  if (fOff.length && fOff[fOff.length - 1] > 65535) throw new Error(`${sorted.length} features: FeatureList takes ${fo} bytes, over 65,535`);
  const featureList = cat([pack('H', sorted.length), ...sorted.map(([tag], i) => pack('tH', tag, fOff[i])), ...fTabs]);
  const sOff = 10;
  const lOff = sOff + scriptList.length;
  const fOffAt = lOff + lookupListLen;
  const bOff = fOffAt + featureList.length;
  if (fOffAt > 65535) throw new Error(`gsubShared: FeatureList starts at ${fOffAt}, past GSUB header's 16-bit offsets`);
  const bAt = [];
  let bPos = bOff;
  for (const x of blobs) {
    bAt.push(bPos);
    bPos += x.length;
  }
  const parts = [];
  for (const i of uOrder) {
    const u = uniq[i];
    const n = u.ids.length;
    const head = 6 + 2 * n;
    parts.push(pack('HHH', 7, 0, n), ...u.ids.map((_, j) => pack('H', head + 8 * j)));
    u.ids.forEach((id, j) => {
      const extAt = lOff + uAt[i] + head + 8 * j;
      parts.push(pack('HHI', 1, u.type, bAt[id] - extAt));
    });
  }
  const lookupList = cat([pack('H', lookups.length), ...entry.map((e) => pack('H', uAt[e])), ...parts]);
  const table = cat([pack('HHHHH', 1, 0, sOff, fOffAt, lOff), scriptList, lookupList, featureList, ...blobs]);
  const expanded = entry.reduce((a, e) => a + uSize(uniq[e]) + uniq[e].ids.reduce((s, id) => s + blobs[id].length, 0), 0);
  if (ceilings && expanded > 64 * table.length) throw new Error(`gsubShared: expanded size ${expanded} exceeds 64x GSUB (${table.length})`);
  return { table, lookups: lookups.length, kept: uniq.length, features: sorted.length, featureList: featureList.length };
}

export function buildGdefClasses(startGid, classes) {
  const gcd = cd1(startGid, classes);
  return cat([pack('HHHHHH', 1, 0, 12, 0, 0, 0), gcd]);
}

export function buildGdefMarkSets(startGid, classes, markSets) {
  const gcd = cd1(startGid, classes);
  const covs = markSets.map(cov1);
  let mOff = 4 + covs.length * 4;
  const mOffs = covs.map((c) => {
    const cur = mOff;
    mOff += c.length;
    return cur;
  });
  const mgs = cat([pack('HH', 1, covs.length), ...mOffs.map((o) => pack('I', o)), ...covs]);
  return cat([pack('HHHHHHH', 1, 2, 14, 0, 0, 0, 14 + gcd.length), gcd, mgs]);
}

export function buildGdef13(startGid, classes, ivs, markSets = null) {
  const gcd = cd1(startGid, classes);
  if (!markSets) return cat([pack('HHHHHHHI', 1, 3, 18, 0, 0, 0, 0, 18 + gcd.length), gcd, ivs]);
  const covs = markSets.map(cov1);
  let mOff = 4 + covs.length * 4;
  const mOffs = covs.map((c) => {
    const cur = mOff;
    mOff += c.length;
    return cur;
  });
  const mgs = cat([pack('HH', 1, covs.length), ...mOffs.map((o) => pack('I', o)), ...covs]);
  return cat([pack('HHHHHHHI', 1, 3, 18, 0, 0, 0, 18 + gcd.length, 18 + gcd.length + mgs.length), gcd, mgs, ivs]);
}

export const anchor1 = (x, y) => pack('Hhh', 1, x, y);
export const anchor3 = (x, y, xInnerIdx, yInnerIdx, outerIdx = 0) =>
  cat([
    pack('HhhHH', 3, x, y, 10, 16),
    pack('HHH', outerIdx, xInnerIdx, 0x8000),
    pack('HHH', outerIdx, yInnerIdx, 0x8000),
  ]);

export function buildGposSingle2(pairs, { tag = 'kern' } = {}) {
  const s = [...pairs].sort((a, b) => a[0] - b[0]);
  const cov = cov1(s.map((p) => p[0]));
  const vals = s.map((p) => pack('hh', p[1], p[2]));
  const sub = cat([pack('HHHH', 2, 8 + s.length * 4, 0x0006, s.length), ...vals, cov]);
  const lookup = cat([pack('HHHH', 1, 0, 1, 8), sub]);
  const lookupList = cat([pack('HH', 1, 4), lookup]);
  const featList = cat([pack('H', 1), pack('tH', tag, 8), pack('HHH', 0, 1, 0)]);
  const scriptList = buildScriptList();
  return cat([pack('HHHHH', 1, 0, 10, 10 + scriptList.length, 10 + scriptList.length + featList.length), scriptList, featList, lookupList]);
}

export function buildGposSingleVarSub(gids, innerIdx, outerIdx = 0, xAdv = 0) {
  const cov = cov1([...gids].sort((a, b) => a - b));
  const varIdx = pack('HHH', outerIdx, innerIdx, 0x8000);
  return cat([pack('HHH', 1, 10, 0x0044), pack('hH', xAdv, 10 + cov.length), cov, varIdx]);
}

// 4-channel GPOS SinglePosFormat1 (ValueFormat = 0x00FF: XPlacement, YPlacement, XAdvance, YAdvance + 4 GDEF v1.3 IVS offsets).
// Note: horizontal XPlacement/YPlacement/XAdvance work identically across Chrome, WebKit, and Firefox; vertical YAdvance
// diverges on WebKit CoreText (applies XAdvance instead — use VVAR for cross-engine vertical advances).
export function buildGposSingle4dVarSub(
  gids,
  { ixPla, iyPla, ixAdv, iyAdv, outerIdx = 0, xPla = 0, yPla = 0, xAdv = 0, yAdv = 0 },
) {
  if (!Array.isArray(gids) || !gids.length) throw new RangeError('punchcut: buildGposSingle4dVarSub requires at least one gid');
  const cov = cov1([...gids].sort((a, b) => a - b));
  const covOff = 22;
  const vxPla = covOff + cov.length;
  const vyPla = vxPla + 6;
  const vxAdv = vyPla + 6;
  const vyAdv = vxAdv + 6;
  return cat([
    pack('HHHhhhhHHHH', 1, covOff, 0x00ff, xPla, yPla, xAdv, yAdv, vxPla, vyPla, vxAdv, vyAdv),
    cov,
    pack('HHH', outerIdx, ixPla, 0x8000),
    pack('HHH', outerIdx, iyPla, 0x8000),
    pack('HHH', outerIdx, ixAdv, 0x8000),
    pack('HHH', outerIdx, iyAdv, 0x8000),
  ]);
}

// OpenType GPOS PairPosFormat1 (LookupType 2) subtable for signed pairwise XAdvance adjustments.
// `pairs`: Array<[leftGid, rightGid, xAdv1]> or Array<[leftGid, rightGid, xAdv1, xAdv2]> (when `secondAdvance: true`).
export function buildGposPairPos1(pairs, { secondAdvance = false } = {}) {
  if (!Array.isArray(pairs) || !pairs.length) throw new RangeError('punchcut: buildGposPairPos1 requires at least one pair');
  const byLeft = new Map();
  for (const p of pairs) {
    const [l, r, v1, v2 = 0] = p;
    if (!byLeft.has(l)) byLeft.set(l, []);
    byLeft.get(l).push([r, v1, v2]);
  }
  const leftGids = [...byLeft.keys()].sort((a, b) => a - b);
  const cov = cov1(leftGids);
  const vf1 = 0x0004; // XAdvance on first glyph
  const vf2 = secondAdvance ? 0x0004 : 0x0000;
  const pairSets = leftGids.map((l) => {
    const rs = byLeft.get(l).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < rs.length; i++) {
      if (rs[i][0] === rs[i - 1][0]) throw new RangeError(`punchcut: duplicate GPOS PairPos pair (${l}, ${rs[i][0]})`);
    }
    return cat([
      pack('H', rs.length),
      ...rs.map(([r, v1, v2]) => (secondAdvance ? pack('Hhh', r, v1, v2) : pack('Hh', r, v1))),
    ]);
  });
  const headerLen = 10 + leftGids.length * 2;
  const covOff = headerLen;
  let off = covOff + cov.length;
  const psOffs = pairSets.map((ps) => {
    const cur = off;
    off += ps.length;
    return cur;
  });
  return cat([
    pack('HHHHH', 1, covOff, vf1, vf2, leftGids.length),
    ...psOffs.map((o) => pack('H', o)),
    cov,
    ...pairSets,
  ]);
}

export function buildCursiveSub(entries) {
  const s = [...entries].sort((a, b) => a[0] - b[0]);
  const cov = cov1(s.map((e) => e[0]));
  let off = 6 + s.length * 4;
  const covOff = off; off += cov.length;
  const anchors = [];
  const recs = [];
  for (const [, entry, exit] of s) {
    let eOff = 0;
    let xOff = 0;
    if (entry) { eOff = off; anchors.push(pack('Hhh', 1, entry[0], entry[1])); off += 6; }
    if (exit) { xOff = off; anchors.push(pack('Hhh', 1, exit[0], exit[1])); off += 6; }
    recs.push(pack('HH', eOff, xOff));
  }
  return cat([pack('HHH', 1, covOff, s.length), ...recs, cov, ...anchors]);
}

export function buildMarkAttachSub(markGid, baseGid, markAnc, baseAnc) {
  const mCov = cov1([markGid]);
  const bCov = cov1([baseGid]);
  const mArr = cat([pack('HHH', 1, 0, 6), markAnc]);
  const bArr = cat([pack('HH', 1, 4), baseAnc]);
  const mOff = 12;
  const bOff = mOff + mCov.length;
  const maOff = bOff + bCov.length;
  const baOff = maOff + mArr.length;
  return cat([pack('HHHHHH', 1, mOff, bOff, 1, maOff, baOff), mCov, bCov, mArr, bArr]);
}

export function buildGposChain3Sub({ back = [], inp, look = [], pos = [] }) {
  const bCovs = back.map((g) => cov1([...g].sort((a, b) => a - b)));
  const iCovs = inp.map((g) => cov1([...g].sort((a, b) => a - b)));
  const lCovs = look.map((g) => cov1([...g].sort((a, b) => a - b)));
  let off = 2 + 2 + bCovs.length * 2 + 2 + iCovs.length * 2 + 2 + lCovs.length * 2 + 2 + pos.length * 4;
  const bOffs = bCovs.map((c) => { const o = off; off += c.length; return o; });
  const iOffs = iCovs.map((c) => { const o = off; off += c.length; return o; });
  const lOffs = lCovs.map((c) => { const o = off; off += c.length; return o; });
  return cat([
    pack('HH', 3, bCovs.length), ...bOffs.map((o) => pack('H', o)),
    pack('H', iCovs.length), ...iOffs.map((o) => pack('H', o)),
    pack('H', lCovs.length), ...lOffs.map((o) => pack('H', o)),
    pack('H', pos.length), ...pos.map(([s, l]) => pack('HH', s, l)),
    ...bCovs, ...iCovs, ...lCovs,
  ]);
}

export function buildGpos({ bodies, featIdx, tag = 'calt' }) {
  let loff = 2 + bodies.length * 2;
  const llOffs = bodies.map((b) => {
    const o = loff;
    loff += b.length;
    return o;
  });
  const lookupList = cat([pack('H', bodies.length), ...llOffs.map((o) => pack('H', o)), ...bodies]);
  const feat = cat([pack('HH', 0, featIdx.length), ...featIdx.map((i) => pack('H', i))]);
  const featureList = cat([pack('H', 1), pack('tH', tag, 8), feat]);
  const scriptList = buildScriptList();
  return cat([
    pack('HHHHH', 1, 0, 10, 10 + scriptList.length, 10 + scriptList.length + featureList.length),
    scriptList,
    featureList,
    lookupList,
  ]);
}

// Legacy OpenType `kern` Format 0 binary-search kerning table (works across Chrome, WebKit, and Firefox with zero GPOS).
// Auto-splits past 10,920 pairs across multiple subtables to prevent 16-bit subtable length overflow, and rejects duplicates.
// `pairs`: Array<[leftGid, rightGid, value]>, `opts.coverage`: bit 0 = horizontal (default 1), bit 1 = minimum, bit 2 = cross-stream, bit 3 = override.
export function buildKern0(pairs, { coverage = 1 } = {}) {
  if (!Array.isArray(pairs) || !pairs.length) throw new RangeError('punchcut: buildKern0 requires at least one kerning pair');
  const sorted = [...pairs].sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i][0] === sorted[i - 1][0] && sorted[i][1] === sorted[i - 1][1]) {
      throw new RangeError(`punchcut: duplicate kern pair (${sorted[i][0]}, ${sorted[i][1]})`);
    }
  }
  const MAX_PAIRS_PER_SUBTABLE = 10920; // 14 + 10920 * 6 = 65534 <= 65535 (uint16 subLen max)
  const cov = coverage & 0x00ff; // high byte 0 = Format 0
  const subtables = [];
  for (let off = 0; off < sorted.length; off += MAX_PAIRS_PER_SUBTABLE) {
    const chunk = sorted.slice(off, off + MAX_PAIRS_PER_SUBTABLE);
    const n = chunk.length;
    const es = Math.floor(Math.log2(n));
    const sr = 6 * (1 << es);
    const rs = 6 * n - sr;
    const subLen = 14 + n * 6;
    subtables.push(cat([
      pack('HHHHHHH', 0, subLen, cov, n, sr, es, rs),
      ...chunk.map(([l, r, v]) => pack('HHh', l, r, v)),
    ]));
  }
  return cat([pack('HH', 0, subtables.length), ...subtables]);
}

// Apple AAT `morx` v2 subtable types (runs natively in WebKit/CoreText; stripped by OTS in Chrome/Firefox).
export const MORX_TYPE = Object.freeze({
  REARRANGEMENT: 0,
  CONTEXTUAL: 1,
  LIGATURE: 2,
  NON_CONTEXTUAL: 4,
  INSERTION: 5,
});

// AAT Lookup Format 6 (binary-search single-glyph table with 0xFFFF sentinel).
export function morxLookup6(pairs) {
  if (!Array.isArray(pairs) || !pairs.length) throw new RangeError('punchcut: morxLookup6 requires at least one pair');
  const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
  const n = sorted.length;
  const es = Math.floor(Math.log2(n));
  const sr = 4 * (1 << es);
  const rs = 4 * n - sr;
  return cat([
    pack('HHHHHH', 6, 4, n, sr, es, rs),
    ...sorted.map(([fromGid, toGid]) => pack('HH', fromGid, toGid)),
    pack('HH', 0xffff, 0),
  ]);
}

// Wrap any AAT `morx` subtable body with a 12-byte header and strict 4-byte padding.
export function morxSubtable(type, body, { subFeatureFlags = 1, coverageFlags = 0 } = {}) {
  const padded = pad4(body);
  const coverage = ((coverageFlags & 0xffffff00) | (type & 0xff)) >>> 0;
  return cat([pack('III', 12 + padded.length, coverage, subFeatureFlags), padded]);
}

// AAT `morx` Type 4 non-contextual glyph substitution subtable.
export function morxNonContextualSubtable(pairs, opts = {}) {
  return morxSubtable(MORX_TYPE.NON_CONTEXTUAL, morxLookup6(pairs), opts);
}

// AAT `morx` Extended State Table (STXHeader) subtable builder for types 0 (rearrangement), 1 (contextual),
// 2 (ligature), and 5 (insertion).
export function morxStateSubtable({
  type,
  nClasses,
  classTable,
  stateArray,
  entryTable,
  extraTables = [],
  subFeatureFlags = 1,
  coverageFlags = 0,
}) {
  const ct = pad4(classTable);
  const sa = pad4(stateArray);
  const et = pad4(entryTable);
  const extras = extraTables.map((t) => pad4(t));
  const hdrLen = 16 + extras.length * 4;
  let off = hdrLen;
  const ctOff = off; off += ct.length;
  const saOff = off; off += sa.length;
  const etOff = off; off += et.length;
  const extraOffs = [];
  for (const ex of extras) { extraOffs.push(off); off += ex.length; }
  const body = cat([
    pack('IIII', nClasses, ctOff, saOff, etOff),
    ...extraOffs.map((o) => pack('I', o)),
    ct, sa, et, ...extras,
  ]);
  return morxSubtable(type, body, { subFeatureFlags, coverageFlags });
}

// Build a complete Apple AAT `morx` v2 table from one chain (array of subtable buffers) or multiple chain specs
// ({ subtables, features?: Array<[type, setting, enableFlags, disableFlags]>, defaultFlags? }).
export function buildMorxChain(chainsOrSubtables, { features = [[0, 0, 1, 0xffffffff]], defaultFlags = 1 } = {}) {
  if (!Array.isArray(chainsOrSubtables) || !chainsOrSubtables.length) {
    throw new RangeError('punchcut: buildMorxChain requires at least one subtable or chain');
  }
  const chains = chainsOrSubtables[0] instanceof Uint8Array
    ? [{ subtables: chainsOrSubtables, features, defaultFlags }]
    : chainsOrSubtables;
  const chainBufs = chains.map((c) => {
    const feats = c.features ?? [[0, 0, 1, 0xffffffff]];
    const featBuf = cat(feats.map(([t, s, en, dis]) => pack('HHII', t, s, en, dis)));
    const subs = c.subtables.map((s) => pad4(s));
    const subsBuf = cat(subs);
    const chainLen = 16 + featBuf.length + subsBuf.length;
    return cat([pack('IIII', c.defaultFlags ?? 1, chainLen, feats.length, subs.length), featBuf, subsBuf]);
  });
  return cat([pack('HHI', 2, 0, chainBufs.length), ...chainBufs]);
}

// Convenience single-subtable AAT `morx` v2 non-contextual substitution builder (68 bytes for 1 pair).
export function buildMorxNonContextual(pairs, opts = {}) {
  return buildMorxChain([morxNonContextualSubtable(pairs, opts)], opts);
}

// Apple AAT `kerx` v2 Format 0 extended kerning table builder (WebKit/CoreText only; OTS drops in Blink/Gecko).
export function buildKerx0(pairs, { coverage = 0 } = {}) {
  if (!Array.isArray(pairs) || !pairs.length) throw new RangeError('punchcut: buildKerx0 requires at least one [leftGid, rightGid, value] pair');
  const sorted = [...pairs].sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i][0] === sorted[i - 1][0] && sorted[i][1] === sorted[i - 1][1]) {
      throw new RangeError(`punchcut: buildKerx0 duplicate pair (${sorted[i][0]}, ${sorted[i][1]})`);
    }
  }
  const n = sorted.length;
  const es = Math.floor(Math.log2(n));
  const sr = 6 * (1 << es);
  const rs = 6 * n - sr;
  const body = pad4(cat([
    pack('IIII', n, sr, es, rs),
    ...sorted.map(([l, r, v]) => pack('HHh', l, r, v)),
  ]));
  const sub = cat([pack('III', 12 + body.length, coverage >>> 0, 0), body]);
  return cat([pack('HHI', 2, 0, 1), sub]);
}

// Declarative OpenType Finite-State Transducer / DFA compiler (`compileShaperFst`):
// Compiles any deterministic finite automaton (states, initial, alphabet, transitions[state][sym] -> nextState)
// into a single shared LigatureSubst step lookup reused `maxLen` times in GSUB LookupList (0 frames, 0 animations,
// exact parity across Chrome HarfBuzz, WebKit CoreText, and Firefox HarfBuzz).
// Input text is prefixed with `startChar` (default '^'); each step consumes `(S_q, C_sym) -> S_next` until one
// final state glyph remains whose advance width encodes the resulting state (default `(stateIdx + 1) * stepAdvance`).
export function compileShaperFst({
  family = 'ShaperFst',
  states,
  initial = null,
  alphabet,
  transitions,
  stateAdvances = null,
  stepAdvance = 100,
  startChar = '^',
  maxLen = 32,
  scripts = ['DFLT', 'latn'],
  tag = 'rlig',
  upm = 1000,
  format = 'woff2',
  compress = true,
}) {
  if (!Array.isArray(states) || !states.length) throw new RangeError('punchcut: compileShaperFst requires non-empty states');
  if (!Array.isArray(alphabet) || !alphabet.length) throw new RangeError('punchcut: compileShaperFst requires non-empty alphabet');
  if (!Number.isInteger(maxLen) || maxLen < 1 || maxLen > 512) {
    throw new RangeError(`punchcut: compileShaperFst maxLen must be 1..512 (got ${maxLen})`);
  }
  const initState = initial ?? states[0];
  const stateIdx = new Map(states.map((s, i) => [s, i]));
  if (!stateIdx.has(initState)) throw new RangeError(`punchcut: compileShaperFst initial state "${initState}" not in states`);
  const startCp = startChar.codePointAt(0);
  const symCps = alphabet.map((ch) => (typeof ch === 'number' ? ch : ch.codePointAt(0)));
  if (symCps.includes(startCp)) throw new RangeError(`punchcut: compileShaperFst startChar "${startChar}" collides with alphabet`);

  // Glyph layout:
  //   0: .notdef (adv 1000)
  //   1..S: state glyphs (gid = 1 + stateIndex); initial state mapped to startChar
  //   1+S..S+A: alphabet symbol glyphs (adv 0 so unconsumed/trailing symbols contribute 0 px if desired)
  const S = states.length;
  const A = alphabet.length;
  const stateGid = (s) => 1 + stateIdx.get(s);
  const symGidMap = new Map();
  const segments = [[startCp, startCp, stateGid(initState) - startCp]];
  for (let i = 0; i < A; i++) {
    const gid = 1 + S + i;
    symGidMap.set(alphabet[i], gid);
    segments.push([symCps[i], symCps[i], gid - symCps[i]]);
  }

  const advances = [upm];
  for (let i = 0; i < S; i++) {
    const s = states[i];
    const adv = stateAdvances
      ? (typeof stateAdvances === 'function' ? stateAdvances(s, i) : (stateAdvances[s] ?? stateAdvances[i] ?? (i + 1) * stepAdvance))
      : (i + 1) * stepAdvance;
    advances.push(adv);
  }
  for (let i = 0; i < A; i++) advances.push(0);

  // Build LigatureSubst groups: for each state q, pair every (sym -> nextState) transition as [symGid, nextStateGid].
  const groups = [];
  let transitionCount = 0;
  for (const s of states) {
    const row = transitions[s];
    if (!row) continue;
    const ligs = [];
    for (const sym of alphabet) {
      const next = row[sym];
      if (next === undefined || next === null) continue;
      if (!stateIdx.has(next)) throw new RangeError(`punchcut: compileShaperFst unknown target state "${next}" from "${s}" on "${sym}"`);
      ligs.push([symGidMap.get(sym), stateGid(next)]);
      transitionCount++;
    }
    if (ligs.length) groups.push([stateGid(s), ligs]);
  }
  if (!groups.length) throw new RangeError('punchcut: compileShaperFst requires at least one transition');

  // Guard HarfBuzz's 16,384 subtable-visit budget (maxLen * 1 subtable <= 16384).
  const stepSub = ligSubst2(groups);
  const stepBody = stepSub.length > 58000 ? wrapExt7(4, [stepSub]) : wrapLookup(4, [stepSub]);
  const GSUB = buildGsub({
    bodies: [stepBody],
    llBodyIdx: Array(maxLen).fill(0),
    tag,
    scripts,
  });

  const tables = buildBaseTables({ family, advances, segments, upm, extra: { GSUB } });
  const sfnt = packSfnt(tables);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff2' ? toWoff2(sfnt) : packWoff(tables, { compress });
  const fmtName = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff2' ? 'woff2' : 'woff';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, format === 'sfnt' ? 'ttf' : format)}) format('${fmtName}'); }`;

  const evaluate = (input) => {
    let cur = initState;
    for (const ch of String(input)) {
      const next = transitions[cur]?.[ch];
      if (next !== undefined && next !== null) cur = next;
    }
    const idx = stateIdx.get(cur);
    return { state: cur, index: idx, advance: advances[1 + idx] };
  };

  return {
    family,
    bytes,
    sfnt,
    GSUB,
    fontFaceCss,
    totalBytes: bytes.length,
    stateCount: S,
    alphabetCount: A,
    transitionCount,
    maxLen,
    startChar,
    encodeText: (input) => `${startChar}${input}`,
    evaluate,
  };
}

// =============================================================================
// 1-Pass Hardware 32-Bit Bitwise ALU Font (XOR, AND, OR, POPCNT, CLZ, ROTL)
// =============================================================================
// Reference JS oracle covering all 6 unsigned 32-bit bitwise operations.
export function evalBitwiseAlu32(op, a, bOrShift = 0) {
  const u = a >>> 0;
  const key = String(op).toLowerCase();
  if (key === 'xor') return (u ^ (bOrShift >>> 0)) >>> 0;
  if (key === 'and') return (u & (bOrShift >>> 0)) >>> 0;
  if (key === 'or') return (u | (bOrShift >>> 0)) >>> 0;
  if (key === 'popcnt') {
    let x = u;
    let c = 0;
    while (x) { x &= x - 1; c++; }
    return c;
  }
  if (key === 'clz') return Math.clz32(u);
  if (key === 'rotl') {
    const s = (bOrShift | 0) & 31;
    return s === 0 ? u : (((u << s) | (u >>> (32 - s))) >>> 0);
  }
  throw new RangeError(`punchcut: evalBitwiseAlu32 unknown op "${op}" (expected xor|and|or|popcnt|clz|rotl)`);
}

// Unified 1-pass 32-bit bitwise ALU OpenType font (100 Base glyphs, LookupFlag = 0):
// Input stream via `counters(w, "M", hex4)` = 9 glyphs: D[h3..h0] M D[l3..l0].
//   - Binary 16-bit half ALU: `ss01` XOR, `ss02` AND, `ss03` OR (constant +5 lookahead across M)
//   - 32-bit POPCNT: `ss04` (exact 0..32)
//   - 32-bit CLZ: `ss05` (exact 0..32)
//   - 32-bit ROTL(A, r) for r in 0..31: `ss06..ss10` (+1/+2/+4/+8/+16 bit stages) + `ss11` hi16 / `ss12` lo16 readout
//   - Sentinel `M` has hmtx advance = 100 so 0 results read 100 px (never 0).
export function buildBitwiseAlu32Font({ family = 'BitwiseAlu32', format = 'woff2', upm = 1000 } = {}) {
  const D = Array.from({ length: 16 }, (_, v) => 1 + v);    // 1..16: hex input '0'..'9','A'..'F'
  const M = 17;                                             // 17: 'M' separator + 100px sentinel
  const M1 = 18;                                            // 18: ROTL1 MSB carry=1 temp marker
  const C0 = 19;                                            // 19: CLZ leading-zero nibble (+4 px)
  const V = Array.from({ length: 16 }, (_, v) => 20 + v);   // 20..35: weight 1 (0..15 px)
  const W1 = Array.from({ length: 16 }, (_, v) => 36 + v);  // 36..51: weight 16 (0..240 px)
  const W2 = Array.from({ length: 16 }, (_, v) => 52 + v);  // 52..67: weight 256 (0..3840 px)
  const W3 = Array.from({ length: 16 }, (_, v) => 68 + v);  // 68..83: pre-dup weight 4096
  const Q3 = Array.from({ length: 16 }, (_, v) => 84 + v);  // 84..99: half-weight 2048 (0..30720 px)
  const NG = 100;
  const MAX_GID = NG - 1;

  const POPCNT4 = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];
  const CLZ4 = [4, 3, 2, 2, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0];

  const ALL_D = D;
  const LOW_D = D.slice(0, 8);
  const HIGH_D = D.slice(8, 16);
  const ANY_DM = [...D, M];
  const ALL_V = V;

  const bodies = [];
  const llBodyIdx = [];
  const addBody = (buf) => {
    const bi = bodies.length;
    bodies.push(buf);
    return bi;
  };
  const addLookup = (bi) => {
    const li = llBodyIdx.length;
    llBodyIdx.push(bi);
    return li;
  };
  const mkHelper = (type, subs) => addLookup(addBody(wrapLookup(type, subs, 0x0000)));

  // Helper lookups (indices 0..58, never attached directly to features)
  const H_XOR = Array.from({ length: 16 }, (_, b) => mkHelper(1, [singleSubst(D.map((g, a) => [g, V[a ^ b]]))]));
  const H_AND = Array.from({ length: 16 }, (_, b) => mkHelper(1, [singleSubst(D.map((g, a) => [g, V[a & b]]))]));
  const H_OR = Array.from({ length: 16 }, (_, b) => mkHelper(1, [singleSubst(D.map((g, a) => [g, V[a | b]]))]));

  const H_V_TO_W3 = mkHelper(1, [singleSubst(V.map((g, v) => [g, W3[v]]))]);
  const H_V_TO_W2 = mkHelper(1, [singleSubst(V.map((g, v) => [g, W2[v]]))]);
  const H_V_TO_W1 = mkHelper(1, [singleSubst(V.map((g, v) => [g, W1[v]]))]);

  const H_CLZ_HEAD = mkHelper(1, [singleSubst(D.map((g, a) => [g, a === 0 ? C0 : V[CLZ4[a]]]))]);

  const H_SHL1_C0 = mkHelper(1, [singleSubst(D.map((g, a) => [g, D[(a << 1) & 15]]))]);
  const H_SHL1_C1 = mkHelper(1, [singleSubst(D.map((g, a) => [g, D[((a << 1) & 15) | 1]]))]);
  const H_TO_M1 = mkHelper(1, [singleSubst([[M, M1]])]);

  const H_D_TO_W3 = mkHelper(1, [singleSubst(D.map((g, v) => [g, W3[v]]))]);
  const H_D_TO_W2 = mkHelper(1, [singleSubst(D.map((g, v) => [g, W2[v]]))]);
  const H_D_TO_W1 = mkHelper(1, [singleSubst(D.map((g, v) => [g, W1[v]]))]);
  const H_D_TO_V = mkHelper(1, [singleSubst(D.map((g, v) => [g, V[v]]))]);

  // Action lookup bodies
  const mkBinBody = (helpers) => addBody(wrapLookup(
    6,
    Array.from({ length: 16 }, (_, b) => chain3Sub({
      inp: [ALL_D],
      ahead: [ANY_DM, ANY_DM, ANY_DM, ANY_DM, [D[b]]],
      subst: [[0, helpers[b]]],
    }, MAX_GID)),
    0x0000,
  ));

  const B_XOR = mkBinBody(H_XOR);
  const B_AND = mkBinBody(H_AND);
  const B_OR = mkBinBody(H_OR);
  const B_POPCNT = addBody(wrapLookup(1, [singleSubst(D.map((g, a) => [g, V[POPCNT4[a]]]))], 0x0000));

  const B_CLZ_SEED = addBody(wrapLookup(6, [
    chain3Sub({ inp: [ALL_D], ahead: [ALL_D, ALL_D, ALL_D, [M]], subst: [[0, H_CLZ_HEAD]] }, MAX_GID),
  ], 0x0000));
  const B_CLZ_PROP = addBody(wrapLookup(6, [
    chain3Sub({ back: [[C0]], inp: [ALL_D], subst: [[0, H_CLZ_HEAD]] }, MAX_GID),
    chain3Sub({ back: [[C0], [M]], inp: [ALL_D], subst: [[0, H_CLZ_HEAD]] }, MAX_GID),
  ], 0x0000));

  // 1-bit circular rotate left (ROTL1) over D[7..4] M D[3..0]
  const B_SAVE_MSB7 = addBody(wrapLookup(6, [
    chain3Sub({ back: [HIGH_D, ALL_D, ALL_D, ALL_D], inp: [[M]], subst: [[0, H_TO_M1]] }, MAX_GID),
  ], 0x0000));
  const B_ROTL1_BODY = addBody(wrapLookup(6, [
    chain3Sub({ inp: [ALL_D], ahead: [HIGH_D], subst: [[0, H_SHL1_C1]] }, MAX_GID),
    chain3Sub({ inp: [ALL_D], ahead: [LOW_D], subst: [[0, H_SHL1_C0]] }, MAX_GID),
    chain3Sub({ inp: [ALL_D], ahead: [[M, M1], HIGH_D], subst: [[0, H_SHL1_C1]] }, MAX_GID),
    chain3Sub({ inp: [ALL_D], ahead: [[M, M1], LOW_D], subst: [[0, H_SHL1_C0]] }, MAX_GID),
  ], 0x0000));
  const B_ROTL1_LAST = addBody(wrapLookup(6, [
    chain3Sub({ back: [[M1], ALL_D, ALL_D, ALL_D], inp: [ALL_D], subst: [[0, H_SHL1_C1]] }, MAX_GID),
    chain3Sub({ back: [[M], ALL_D, ALL_D, ALL_D], inp: [ALL_D], subst: [[0, H_SHL1_C0]] }, MAX_GID),
  ], 0x0000));
  const B_RESTORE_M = addBody(wrapLookup(1, [singleSubst([[M1, M]])], 0x0000));

  // Positional nibble weighting + W3 duplication (runs strictly after binary/ROTL stages)
  const B_POS_V = addBody(wrapLookup(6, [
    chain3Sub({ inp: [ALL_V], ahead: [ALL_V, ALL_V, ALL_V, [M]], subst: [[0, H_V_TO_W3]] }, MAX_GID),
    chain3Sub({ inp: [ALL_V], ahead: [ALL_V, ALL_V, [M]], subst: [[0, H_V_TO_W2]] }, MAX_GID),
    chain3Sub({ inp: [ALL_V], ahead: [ALL_V, [M]], subst: [[0, H_V_TO_W1]] }, MAX_GID),
  ], 0x0000));
  const B_SEL_HI = addBody(wrapLookup(6, [
    chain3Sub({ inp: [ALL_D], ahead: [ALL_D, ALL_D, ALL_D, [M]], subst: [[0, H_D_TO_W3]] }, MAX_GID),
    chain3Sub({ inp: [ALL_D], ahead: [ALL_D, ALL_D, [M]], subst: [[0, H_D_TO_W2]] }, MAX_GID),
    chain3Sub({ inp: [ALL_D], ahead: [ALL_D, [M]], subst: [[0, H_D_TO_W1]] }, MAX_GID),
    chain3Sub({ inp: [ALL_D], ahead: [[M]], subst: [[0, H_D_TO_V]] }, MAX_GID),
  ], 0x0000));
  const B_SEL_LO = addBody(wrapLookup(6, [
    chain3Sub({ back: [[M]], inp: [ALL_D], subst: [[0, H_D_TO_W3]] }, MAX_GID),
    chain3Sub({ back: [[M], '*'], inp: [ALL_D], subst: [[0, H_D_TO_W2]] }, MAX_GID),
    chain3Sub({ back: [[M], '*', '*'], inp: [ALL_D], subst: [[0, H_D_TO_W1]] }, MAX_GID),
    chain3Sub({ back: [[M], '*', '*', '*'], inp: [ALL_D], subst: [[0, H_D_TO_V]] }, MAX_GID),
  ], 0x0000));
  const B_DUP3 = addBody(wrapLookup(2, [multSubst(W3.map((g, v) => [g, [Q3[v], Q3[v]]]))], 0x0000));

  // Assemble LookupList in strict topological execution order
  const L_XOR = addLookup(B_XOR);
  const L_AND = addLookup(B_AND);
  const L_OR = addLookup(B_OR);
  const L_POPCNT = addLookup(B_POPCNT);
  const L_CLZ = [addLookup(B_CLZ_SEED), ...Array.from({ length: 7 }, () => addLookup(B_CLZ_PROP))];

  const addRotlStage = (rounds) => {
    const out = [];
    for (let r = 0; r < rounds; r++) {
      out.push(addLookup(B_SAVE_MSB7), addLookup(B_ROTL1_BODY), addLookup(B_ROTL1_LAST), addLookup(B_RESTORE_M));
    }
    return out;
  };
  const L_ROT1 = addRotlStage(1);
  const L_ROT2 = addRotlStage(2);
  const L_ROT4 = addRotlStage(4);
  const L_ROT8 = addRotlStage(8);
  const L_ROT16 = addRotlStage(16);

  const L_POS_V = addLookup(B_POS_V);
  const L_SEL_HI = addLookup(B_SEL_HI);
  const L_SEL_LO = addLookup(B_SEL_LO);
  const L_DUP3 = addLookup(B_DUP3);

  const GSUB = buildGsubMultiShared({
    bodies,
    llBodyIdx,
    features: [
      ['ss01', [L_XOR, L_POS_V, L_DUP3]],
      ['ss02', [L_AND, L_POS_V, L_DUP3]],
      ['ss03', [L_OR, L_POS_V, L_DUP3]],
      ['ss04', [L_POPCNT]],
      ['ss05', L_CLZ],
      ['ss06', L_ROT1],
      ['ss07', L_ROT2],
      ['ss08', L_ROT4],
      ['ss09', L_ROT8],
      ['ss10', L_ROT16],
      ['ss11', [L_SEL_HI, L_DUP3]],
      ['ss12', [L_SEL_LO, L_DUP3]],
    ],
    scripts: ['DFLT', 'latn'],
  });

  // GPOS SinglePosFormat2 (`kern`): weighted numeric XAdvance readout (every entry <= 30,720 <= int16 max 32,767)
  const gposPairs = [
    [C0, 0, 4],
    ...V.map((g, v) => [g, 0, v]),
    ...W1.map((g, v) => [g, 0, v * 16]),
    ...W2.map((g, v) => [g, 0, v * 256]),
    ...Q3.map((g, v) => [g, 0, v * 2048]),
  ];
  const GPOS = buildGposSingle2(gposPairs, { tag: 'kern' });

  const advances = new Array(NG).fill(0);
  advances[M] = 100;
  advances[M1] = 100;

  const segments = [
    [0x30, 0x39, D[0] - 0x30],
    [0x41, 0x46, D[10] - 0x41],
    [0x4d, 0x4d, M - 0x4d],
  ];

  const tables = buildBaseTables({
    family,
    advances,
    segments,
    upm,
    extra: { GSUB, GPOS },
  });
  const sfnt = packSfnt(tables);
  const woff2 = toWoff2(sfnt);
  const bytes = format === 'ttf' || format === 'sfnt' ? sfnt : format === 'woff' ? packWoff(tables) : woff2;
  const fmtCss = format === 'ttf' || format === 'sfnt' ? 'truetype' : format === 'woff' ? 'woff' : 'woff2';
  const uriFmt = format === 'ttf' || format === 'sfnt' ? 'ttf' : format === 'woff' ? 'woff' : 'woff2';
  const fontFaceCss = `@font-face { font-family: '${family}'; src: url(${fontDataUri(bytes, uriFmt)}) format('${fmtCss}'); font-display: block; }`;
  const val = validateFont(bytes);

  return {
    bytes,
    sfnt,
    woff2,
    fontFaceCss,
    stats: {
      glyphs: NG,
      uniqueBodies: bodies.length,
      lookups: llBodyIdx.length,
      gsubBytes: GSUB.length,
      gposBytes: GPOS.length,
      sfntBytes: sfnt.length,
      woff2Bytes: woff2.length,
    },
    valid: val.valid,
    errors: val.errors,
  };
}

// ============================================================================
// Wave-7 Substrate Primitives:
//   - buildGposPairPos2VarSub: OpenType GPOS LookupType 2 PairPosFormat2 (Class-Matrix)
//     with ValueFormat1 = 0x0044 (XAdvance | XAdvDevice -> GDEF v1.3 IVS VariationIndex).
//   - buildMultipleSubstTree: D chained GSUB LookupType 2 (MultipleSubst) lookups
//     expanding 1 root glyph into 2^D distinct indexed leaf glyphs (CoreText 3-engine safe <= 128).
// ============================================================================
export const CORETEXT_MULTSUBST_MAX_GLYPHS = 128;

export function buildGposPairPos2VarSub({
  startGid = 1,
  nGlyphs,
  class1 = null,
  class2 = null,
  class1Count = null,
  class2Count = null,
  getCell,
}) {
  if (!Number.isInteger(nGlyphs) || nGlyphs < 1) {
    throw new RangeError(`punchcut: buildGposPairPos2VarSub requires nGlyphs >= 1 (got ${nGlyphs})`);
  }
  if (typeof getCell !== 'function') {
    throw new TypeError('punchcut: buildGposPairPos2VarSub requires a getCell(c1, c2) callback');
  }
  const c1Arr = class1 ?? Array.from({ length: nGlyphs }, (_, i) => i + 1);
  const c2Arr = class2 ?? Array.from({ length: nGlyphs }, (_, i) => i + 1);
  const c1Count = class1Count ?? (Math.max(...c1Arr) + 1);
  const c2Count = class2Count ?? (Math.max(...c2Arr) + 1);
  const gids = Array.from({ length: nGlyphs }, (_, i) => startGid + i);
  const cov = cov1(gids);
  const c1Def = cd1(startGid, c1Arr);
  const c2Def = cd1(startGid, c2Arr);
  const hdrSize = 16;
  const matSize = c1Count * c2Count * 4;
  const covOff = hdrSize + matSize;
  const c1Off = covOff + cov.length;
  const c2Off = c1Off + c1Def.length;
  let viOff = c2Off + c2Def.length;

  const cells = [];
  const varTables = [];
  for (let c1 = 0; c1 < c1Count; c1++) {
    for (let c2 = 0; c2 < c2Count; c2++) {
      const cell = getCell(c1, c2);
      if (!cell) {
        cells.push(pack('hH', 0, 0));
      } else {
        cells.push(pack('hH', Math.round(cell.xAdv ?? 0), viOff));
        varTables.push(pack('HHH', cell.outer ?? 0, cell.inner, 0x8000));
        viOff += 6;
      }
    }
  }
  return cat([
    pack('HHHHHHHH', 2, covOff, 0x0044, 0, c1Off, c2Off, c1Count, c2Count),
    ...cells,
    cov,
    c1Def,
    c2Def,
    ...varTables,
  ]);
}

export function buildMultipleSubstTree({ depth, rootGid = 1 }) {
  if (!Number.isInteger(depth) || depth < 1 || depth > 12) {
    throw new RangeError(`punchcut: buildMultipleSubstTree depth (${depth}) must be an integer in [1, 12]`);
  }
  const lookups = [];
  for (let d = 0; d < depth; d++) {
    const start = rootGid * (1 << d);
    const count = 1 << d;
    const pairs = [];
    for (let k = 0; k < count; k++) {
      const g = start + k;
      pairs.push([g, [g * 2, g * 2 + 1]]);
    }
    lookups.push(wrapLookup(2, [multSubst(pairs)]));
  }
  const leafCount = 1 << depth;
  const leafStartGid = rootGid * leafCount;
  return {
    depth,
    rootGid,
    leafStartGid,
    leafCount,
    totalGlyphsNeeded: leafStartGid + leafCount,
    coreTextSafe: leafCount <= CORETEXT_MULTSUBST_MAX_GLYPHS,
    lookups,
  };
}
