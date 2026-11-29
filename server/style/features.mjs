// Pure measurement functions for the reference analyzer (no I/O): colour, shot boundaries, transitions, camera
// motion, text lines, composition and audio. Everything works on small raw frames that ffmpeg already scaled down,
// so memory stays flat and the maths is cheap. Each function documents what it measures and how.

// ---------- small maths ----------
export const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
export function quantile(arr, q) {
  if (!arr.length) return null;
  const s = Float64Array.from(arr).sort();
  const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
export const median = (a) => quantile(a, 0.5);
export const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
export function std(a) { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); }
export const round = (x, d = 3) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(d));
/** Median absolute deviation (robust spread). */
export function mad(a) { const m = median(a); return median(a.map((x) => Math.abs(x - m))); }
/** Deterministic pseudo-random generator (mulberry32) — analysis results never depend on Math.random. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------- colour ----------
export const hex = ([r, g, b]) => '#' + [r, g, b].map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('').toUpperCase();
export const fromHex = (h) => { const n = parseInt(String(h).slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const ung = (c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
/** sRGB (0–255) → CIE L*a*b* (D65). */
export function rgbToLab([r, g, b]) {
  const R = lin(r), G = lin(g), B = lin(b);
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const x = f((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047), y = f(0.2126 * R + 0.7152 * G + 0.0722 * B), z = f((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
export function labToRgb([L, a, bb]) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - bb / 200;
  const inv = (t) => (t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27));
  const X = inv(fx) * 0.95047, Y = inv(fy), Z = inv(fz) * 1.08883;
  return [ung(3.2406 * X - 1.5372 * Y - 0.4986 * Z), ung(-0.9689 * X + 1.8758 * Y + 0.0415 * Z), ung(0.0557 * X - 0.2040 * Y + 1.0570 * Z)].map((v) => clamp(v, 0, 255));
}
/** CIE76 colour difference (ΔE*ab): ~2 just noticeable, ~10 clearly different, >40 unrelated colours. */
export const deltaE = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
export const chroma = (lab) => Math.hypot(lab[1], lab[2]);
export const hueDeg = (lab) => ((Math.atan2(lab[2], lab[1]) * 180) / Math.PI + 360) % 360;
export function mixRgb(a, b, k) { return [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * k); }
export const lumaOfRgb = ([r, g, b]) => (0.299 * r + 0.587 * g + 0.114 * b) / 255;

/**
 * k-means in Lab (k-means++ seeding, deterministic). Returns clusters [{lab, rgb, hex, share}] sorted by share,
 * with near-duplicates (ΔE < mergeDE) merged — the palette of the sampled pixels.
 */
export function palette(labs, { k = 8, iters = 12, mergeDE = 12, seed = 7 } = {}) {
  const n = labs.length;
  if (!n) return [];
  const rand = rng(seed);
  const cents = [labs[Math.floor(rand() * n)]];
  const d2 = new Float64Array(n).fill(Infinity);
  while (cents.length < Math.min(k, n)) {
    let sum = 0;
    const c = cents[cents.length - 1];
    for (let i = 0; i < n; i++) { const d = deltaE(labs[i], c) ** 2; if (d < d2[i]) d2[i] = d; sum += d2[i]; }
    if (!(sum > 0)) break;
    let r = rand() * sum, j = 0;
    for (; j < n - 1; j++) { r -= d2[j]; if (r <= 0) break; }
    cents.push(labs[j]);
  }
  const asg = new Int32Array(n);
  for (let it = 0; it < iters; it++) {
    const acc = cents.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < n; i++) {
      let best = 0, bd = Infinity;
      for (let c = 0; c < cents.length; c++) { const d = deltaE(labs[i], cents[c]); if (d < bd) { bd = d; best = c; } }
      asg[i] = best; const a = acc[best]; a[0] += labs[i][0]; a[1] += labs[i][1]; a[2] += labs[i][2]; a[3]++;
    }
    for (let c = 0; c < cents.length; c++) if (acc[c][3]) cents[c] = [acc[c][0] / acc[c][3], acc[c][1] / acc[c][3], acc[c][2] / acc[c][3]];
  }
  const count = new Array(cents.length).fill(0);
  for (let i = 0; i < n; i++) count[asg[i]]++;
  let cl = cents.map((lab, c) => ({ lab, share: count[c] / n })).filter((c) => c.share > 0).sort((a, b) => b.share - a.share);
  // merge near-duplicates into the bigger cluster (share-weighted mean)
  const out = [];
  for (const c of cl) {
    const m = out.find((o) => deltaE(o.lab, c.lab) < mergeDE);
    if (m) { const s = m.share + c.share; m.lab = m.lab.map((v, i) => (v * m.share + c.lab[i] * c.share) / s); m.share = s; } else out.push({ ...c });
  }
  return out.sort((a, b) => b.share - a.share).map((c) => ({ lab: c.lab.map((v) => round(v, 2)), rgb: labToRgb(c.lab).map(Math.round), hex: hex(labToRgb(c.lab)), share: round(c.share, 4) }));
}

// ---------- frames ----------
/** RGB24 → luma (0–1), Rec.601. */
export function luma(rgb, n) {
  const y = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 3) y[i] = (0.299 * rgb[j] + 0.587 * rgb[j + 1] + 0.114 * rgb[j + 2]) / 255;
  return y;
}
/** Box-filter downscale of a luma plane to tw×th (Uint8 0–255). */
export function shrink(y, w, h, tw, th) {
  const out = new Uint8Array(tw * th);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor((ty * h) / th), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * h) / th));
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor((tx * w) / tw), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * w) / tw));
      let s = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) s += y[yy * w + xx];
      out[ty * tw + tx] = Math.round((255 * s) / ((y1 - y0) * (x1 - x0)));
    }
  }
  return out;
}
/** 4×4×4 joint RGB histogram, normalised to sum 1. */
export function hist64(rgb, n) {
  const h = new Float32Array(64);
  for (let j = 0; j < n * 3; j += 3) h[((rgb[j] >> 6) << 4) | ((rgb[j + 1] >> 6) << 2) | (rgb[j + 2] >> 6)]++;
  for (let i = 0; i < 64; i++) h[i] /= n;
  return h;
}
/** Histogram distance in [0,1] (half the L1 distance). */
export function histDist(H, a, b) { let s = 0; const oa = a * 64, ob = b * 64; for (let i = 0; i < 64; i++) s += Math.abs(H[oa + i] - H[ob + i]); return s / 2; }
/** Mean absolute pixel difference of two tiny luma frames, 0–1. */
export function pixDist(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / (255 * a.length); }

/**
 * Error of the model f1(p) ≈ f0(c + (p − c)/s + d) on tiny frames (bilinear sampling), 0–1, or Infinity when the
 * model maps less than 55 % of f1 inside f0. s > 1 = the content got bigger (zoom in); d in tiny pixels.
 */
export function warpErr(f0, f1, w, h, s, dx, dy, step = 1, skip = null) {
  const cx = (w - 1) / 2, cy = (h - 1) / 2;
  let e = 0, n = 0, tot = 0;
  for (let y = 0; y < h; y += step) {
    if (skip && y >= skip[0] && y <= skip[1]) continue; // rows to ignore (the caption band changes on its own)
    const sy = cy + (y - cy) / s + dy;
    for (let x = 0; x < w; x += step) {
      tot++;
      const sx = cx + (x - cx) / s + dx;
      if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) continue;
      const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), fx = sx - x0, fy = sy - y0;
      const v = (f0[y0 * w + x0] * (1 - fx) + f0[y0 * w + x1] * fx) * (1 - fy) + (f0[y1 * w + x0] * (1 - fx) + f0[y1 * w + x1] * fx) * fy;
      e += Math.abs(v - f1[y * w + x]); n++;
    }
  }
  return n < tot * 0.55 ? Infinity : e / (255 * n);
}
/** Best global (scale, shift) between two tiny frames: coarse grid, then a local refinement. */
export function estimateTransform(f0, f1, w, h, { maxShift = 8, scales = [0.86, 1.18], skip = null } = {}) {
  let best = { s: 1, dx: 0, dy: 0, err: warpErr(f0, f1, w, h, 1, 0, 0, 1, skip) };
  const ident = best.err;
  for (let s = scales[0]; s <= scales[1] + 1e-9; s += 0.015) {
    for (let dy = -maxShift; dy <= maxShift; dy += 2) for (let dx = -maxShift; dx <= maxShift; dx += 2) {
      const e = warpErr(f0, f1, w, h, s, dx, dy, 2, skip);
      if (e < best.err) best = { s, dx, dy, err: e };
    }
  }
  let b2 = { ...best, err: warpErr(f0, f1, w, h, best.s, best.dx, best.dy, 1, skip) };
  for (let s = best.s - 0.015; s <= best.s + 0.0151; s += 0.005) {
    for (let dy = best.dy - 1.5; dy <= best.dy + 1.51; dy += 0.5) for (let dx = best.dx - 1.5; dx <= best.dx + 1.51; dx += 0.5) {
      const e = warpErr(f0, f1, w, h, s, dx, dy, 1, skip);
      if (e < b2.err) b2 = { s, dx, dy, err: e };
    }
  }
  return { ...b2, ident };
}
/** Best pure shift between two tiny frames (for fast transitions: slides and pushes move many pixels per frame). */
export function estimateShift(f0, f1, w, h, max = 12) {
  let best = { dx: 0, dy: 0, err: warpErr(f0, f1, w, h, 1, 0, 0) };
  const ident = best.err;
  for (let dy = -max; dy <= max; dy++) for (let dx = -max; dx <= max; dx++) {
    if (!dx && !dy) continue;
    const e = warpErr(f0, f1, w, h, 1, dx, dy, 2);
    if (e < best.err) best = { dx, dy, err: e };
  }
  return { ...best, ident };
}

// ---------- shots & transitions ----------
/**
 * Twin-comparison shot-boundary detection on the sampled frames. d[i] = change between frame i−1 and i
 * (histogram + pixel distance). A single big step = a cut; a run of moderate steps whose ends differ like two
 * different shots = a gradual transition. Camera motion changes pixels but not the colour histogram, so a run is
 * only a boundary when the HISTOGRAM of its two ends differs.
 */
export function detectBoundaries({ times, H, tiny, tw, th, lum }) {
  const N = times.length;
  if (N < 3) return { boundaries: [], thresholds: null, steps: [] };
  const hd = [0], pd = [0], d = [0];
  for (let i = 1; i < N; i++) { hd.push(histDist(H, i - 1, i)); pd.push(pixDist(tiny[i - 1], tiny[i])); d.push(0.5 * hd[i] + 0.5 * Math.min(1, pd[i] * 2.5)); }
  const md = median(d.slice(1)), sp = mad(d.slice(1)) || 0.005;
  // floors for still footage (median ≈ 0): an isolated colour step of 0.15 between frozen frames is a cut
  const Th = Math.max(0.15, md + 8 * sp), Tl = Math.min(Th * 0.55, Math.max(0.05, md + 3 * sp));
  const out = [];
  let i = 1;
  while (i < N) {
    if (d[i] < Tl) { i++; continue; }
    // a run of steps above the low threshold (one quiet frame inside is tolerated)
    let e = i;
    while (e + 1 < N && (d[e + 1] >= Tl * 0.8 || (e + 2 < N && d[e + 2] >= Tl && d[e + 1] >= Tl * 0.4))) e++;
    const A = i - 1, B = e;
    const total = histDist(H, A, B), totalPix = pixDist(tiny[A], tiny[B]);
    const steps = d.slice(i, e + 1), maxStep = Math.max(...steps), sum = steps.reduce((x, y) => x + y, 0);
    const big = steps.indexOf(maxStep) + i;
    if (maxStep >= Th && (e === i || maxStep >= 0.72 * sum) && hd[big] >= 0.1) {
      out.push({ t: round((times[big - 1] + times[big]) / 2), kind: 'cut', type: 'none', from: big - 1, to: big, dur: 0 });
    } else if (e > i && (total >= Math.max(0.2, Th * 0.75) || (totalPix >= 0.12 && total >= 0.12))) {
      out.push({ t: round((times[A] + times[B]) / 2), kind: 'gradual', type: null, from: A, to: B, dur: round(times[B] - times[A]) });
    } else if (maxStep >= Th && hd[big] >= 0.2) {
      out.push({ t: round((times[big - 1] + times[big]) / 2), kind: 'cut', type: 'none', from: big - 1, to: big, dur: 0 });
    }
    i = e + 1;
  }
  for (const b of out) if (b.kind === 'gradual') b.type = classifyTransition(b, { tiny, tw, th, lum });
  return { boundaries: out, thresholds: { low: round(Tl), high: round(Th) }, steps: d };
}

/**
 * Names a gradual transition with the renderer's vocabulary: fade (dissolve or dip to black/white), slide
 * (horizontal move), rise (vertical move), zoom (scale change), wipe (a moving edge reveals the next shot).
 */
export function classifyTransition(b, { tiny, tw, th, lum }) {
  const { from: A, to: B } = b;
  const mid = [];
  for (let k = A + 1; k < B; k++) mid.push(k);
  if (!mid.length) return 'fade';
  // dip to black / white
  const lo = Math.min(...mid.map((k) => lum[k])), hi = Math.max(...mid.map((k) => lum[k]));
  if (lo < 0.08 && lo < Math.min(lum[A], lum[B]) - 0.08) return 'fade';
  if (hi > 0.92 && hi > Math.max(lum[A], lum[B]) + 0.08) return 'fade';
  // global motion during the transition
  const sh = [], sc = [];
  for (let k = A + 1; k <= B; k++) {
    const s = estimateShift(tiny[k - 1], tiny[k], tw, th, Math.max(6, Math.round(tw / 5)));
    if (s.err < s.ident * 0.7) sh.push(s);
    let bs = 1, be = warpErr(tiny[k - 1], tiny[k], tw, th, 1, 0, 0, 2);
    for (const z of [0.9, 0.94, 0.97, 1.03, 1.06, 1.1, 1.15]) { const e = warpErr(tiny[k - 1], tiny[k], tw, th, z, 0, 0, 2); if (e < be * 0.8) { be = e; bs = z; } }
    sc.push(bs);
  }
  const steps = B - A;
  if (sh.length >= Math.max(1, steps * 0.5)) {
    const mx = median(sh.map((s) => s.dx)), my = median(sh.map((s) => s.dy));
    if (Math.abs(mx) >= Math.max(2, tw * 0.04) && Math.abs(mx) >= Math.abs(my)) return 'slide';
    if (Math.abs(my) >= Math.max(2, th * 0.04)) return 'rise';
  }
  const zs = sc.filter((z) => z !== 1);
  if (zs.length >= Math.max(1, steps * 0.5) && zs.every((z) => z > 1) !== zs.every((z) => z < 1)) return 'zoom';
  // zoom blended with a dissolve (a "zoom in" cross-fade): the early mid frames match a SCALED copy of A
  const early = mid.slice(0, Math.max(1, Math.ceil(mid.length / 2)));
  const zfit = early.map((k) => {
    const id = warpErr(tiny[A], tiny[k], tw, th, 1, 0, 0, 2);
    let bs = 1, be = id;
    for (const z of [1.06, 1.12, 1.2, 1.3, 1.45, 0.94, 0.88, 0.8]) { const e = warpErr(tiny[A], tiny[k], tw, th, z, 0, 0, 2); if (e < be) { be = e; bs = z; } }
    return { bs, gain: id > 0 ? 1 - be / id : 0 };
  });
  if (zfit.length && zfit.every((z) => z.bs !== 1 && z.gain >= 0.2) && (zfit.every((z) => z.bs > 1) || zfit.every((z) => z.bs < 1))) return 'zoom';
  // wipe: half-way through, each strip already looks like A or like B (a dissolve is "between" everywhere)
  const m = mid[Math.floor(mid.length / 2)];
  for (const vertical of [true, false]) {
    const n = 12, r = [];
    for (let s = 0; s < n; s++) {
      let da = 0, db = 0;
      const [x0, x1, y0, y1] = vertical ? [Math.floor((s * tw) / n), Math.floor(((s + 1) * tw) / n), 0, th] : [0, tw, Math.floor((s * th) / n), Math.floor(((s + 1) * th) / n)];
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = y * tw + x; da += Math.abs(tiny[m][i] - tiny[A][i]); db += Math.abs(tiny[m][i] - tiny[B][i]); }
      if (da + db > 0) r.push(da / (da + db));
    }
    const amb = mean(r.map((v) => Math.min(v, 1 - v)));
    if (r.length >= 8 && amb < 0.2 && r.some((v) => v < 0.3) && r.some((v) => v > 0.7)) return 'wipe';
  }
  return 'fade';
}

/** Shot durations from the boundary times (a gradual transition splits at its middle). */
export function shotDurations(boundaries, duration) {
  const ts = [0, ...boundaries.map((b) => b.t).filter((t) => t > 0.05 && t < duration - 0.05), duration];
  const out = [];
  for (let i = 1; i < ts.length; i++) if (ts[i] - ts[i - 1] > 0.04) out.push(round(ts[i] - ts[i - 1]));
  return out;
}

/** Distribution summary of shot durations (seconds). */
export function durationStats(d) {
  if (!d.length) return null;
  const m = mean(d), sd = std(d);
  return {
    count: d.length, mean: round(m), median: round(median(d)), p10: round(quantile(d, 0.1)), p25: round(quantile(d, 0.25)), p75: round(quantile(d, 0.75)), p90: round(quantile(d, 0.9)),
    min: round(Math.min(...d)), max: round(Math.max(...d)), cv: round(m ? sd / m : 0),
    short: round(d.filter((x) => x < 1.5).length / d.length), medium: round(d.filter((x) => x >= 1.5 && x < 4).length / d.length), long: round(d.filter((x) => x >= 4).length / d.length),
  };
}
/** 3×3 box blur of a tiny luma frame. */
export function blur3(f, w, h) {
  const o = new Uint8Array(f.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx >= 0 && xx < w) { s += f[yy * w + xx]; n++; } } }
    o[y * w + x] = Math.round(s / n);
  }
  return o;
}
/** Editing pace from the median shot length. */
export const paceOf = (medianSec) => (medianSec == null ? null : medianSec < 1.2 ? 'very-fast' : medianSec < 2.2 ? 'fast' : medianSec < 4 ? 'medium' : 'slow');

/**
 * Camera movement of one shot: the transform between a frame early and a frame late in the shot.
 * static: nothing moved · zoom / pan: a global scale / shift explains the change · other: objects or a handheld
 * camera moved in a way no single scale+shift explains. kenburns: a slow, smooth zoom or pan (≤ 8 %/s).
 */
export function shotMotion(f0, f1, tw, th, dt, skip = null) {
  // two 3×3 box blurs first: 64-px thumbnails alias fine detail, which hides a slow zoom in the error surface
  const T = estimateTransform(blur3(blur3(f0, tw, th), tw, th), blur3(blur3(f1, tw, th), tw, th), tw, th, { skip });
  const zoomRate = Math.log(T.s) / dt, panX = (-T.dx * T.s) / tw / dt, panY = (-T.dy * T.s) / th / dt;
  const explained = T.ident > 0 ? 1 - T.err / T.ident : 0;
  let kind;
  // a global scale/shift that explains most of the change wins, even when the change is small (slow Ken Burns)
  if (T.ident >= 0.006 && explained >= 0.35 && (Math.abs(zoomRate) >= 0.012 || Math.hypot(panX, panY) >= 0.012)) kind = Math.abs(zoomRate) >= Math.hypot(panX, panY) * 0.8 ? 'zoom' : 'pan';
  else kind = T.ident < 0.04 ? 'static' : 'other';
  const slow = Math.abs(zoomRate) <= 0.08 && Math.hypot(panX, panY) <= 0.08;
  return { kind, kenburns: (kind === 'zoom' || kind === 'pan') && slow, zoomRate: round(zoomRate, 4), panX: round(panX, 4), panY: round(panY, 4), residual: round(T.err, 4), change: round(T.ident, 4), explained: round(explained) };
}

// ---------- text & composition (sparse, higher-resolution frames) ----------
/** Otsu threshold of values in 0–1 (64 bins). */
export function otsu(vals) {
  const h = new Array(64).fill(0);
  for (const v of vals) h[Math.min(63, Math.floor(v * 64))]++;
  const n = vals.length; let sum = 0; for (let i = 0; i < 64; i++) sum += i * h[i];
  let sB = 0, wB = 0, best = 0, th = 32;
  for (let i = 0; i < 64; i++) {
    wB += h[i]; if (!wB) continue; const wF = n - wB; if (!wF) break;
    sB += i * h[i]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; th = i; }
  }
  return (th + 0.5) / 64;
}
const satOf = (r, g, b) => { const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return mx ? (mx - mn) / mx : 0; };

/**
 * Text lines in one frame: rows with many strong horizontal luma transitions, grouped into lines; each line's
 * text is the minority class of an Otsu split of its box. Measures colour, outline, a box behind the text,
 * a highlighted segment and stroke thickness. Heuristic — it finds captions and titles, not their font.
 */
export function textLines(rgb, w, h) {
  const n = w * h, Y = luma(rgb, n);
  const rowCnt = new Float32Array(h);
  const edge = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    let c = 0;
    for (let x = 0; x < w - 1; x++) { const i = y * w + x; if (Math.abs(Y[i + 1] - Y[i]) > 0.2) { edge[i] = 1; c++; } }
    rowCnt[y] = c / w;
  }
  const base = median(Array.from(rowCnt));
  const thr = Math.max(0.035, base * 2.5);
  const rows = [];
  for (let y = 0; y < h; y++) rows.push(rowCnt[y] > thr);
  const lines = [];
  for (let y = 0; y < h;) {
    if (!rows[y]) { y++; continue; }
    let e = y;
    while (e + 1 < h && (rows[e + 1] || (e + 2 < h && rows[e + 2]))) e++;
    const lh = e - y + 1;
    if (lh >= Math.max(4, h * 0.008) && lh <= h * 0.14) {
      const L = lineInfo({ rgb, Y, edge, w, h, y0: y, y1: e });
      if (L) lines.push(L);
    }
    y = e + 1;
  }
  return lines;
}

function lineInfo({ rgb, Y, edge, w, h, y0, y1 }) {
  const lh = y1 - y0 + 1;
  const colHits = new Uint16Array(w);
  for (let y = y0; y <= y1; y++) for (let x = 0; x < w; x++) if (edge[y * w + x]) colHits[x]++;
  const cols = []; for (let x = 0; x < w; x++) if (colHits[x] >= lh * 0.25) cols.push(x);
  if (cols.length < w * 0.03) return null;
  const x0 = Math.round(quantile(cols, 0.03)), x1 = Math.round(quantile(cols, 0.97));
  if (x1 - x0 < w * 0.06) return null;
  let ec = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) ec += edge[y * w + x];
  if (ec / ((x1 - x0 + 1) * lh) < 0.06) return null;
  // Three luma classes (k-means): background, text fill and — when there is one — an outline around the fill.
  // background = the class filling the top/bottom rows of the box; fill = the class that rarely touches the
  // background (an outline encloses it); outline = the other class, if it lies BEYOND the background as seen from
  // the fill (an anti-aliasing class lies between them and is not an outline).
  const bw = x1 - x0 + 1, n = bw * lh;
  const vals = new Float32Array(n);
  for (let y = y0, k = 0; y <= y1; y++) for (let x = x0; x <= x1; x++) vals[k++] = Y[y * w + x];
  const arr = Array.from(vals);
  const c = [quantile(arr, 0.05), quantile(arr, 0.5), quantile(arr, 0.95)];
  const cls = new Uint8Array(n);
  for (let it = 0; it < 8; it++) {
    const s = [0, 0, 0], m = [0, 0, 0];
    for (let k = 0; k < n; k++) {
      const v = vals[k]; let b = 0, bd = Math.abs(v - c[0]);
      for (let q = 1; q < 3; q++) { const d = Math.abs(v - c[q]); if (d < bd) { bd = d; b = q; } }
      cls[k] = b; s[b] += v; m[b]++;
    }
    for (let q = 0; q < 3; q++) if (m[q]) c[q] = s[q] / m[q];
  }
  const count = [0, 0, 0]; for (let k = 0; k < n; k++) count[cls[k]]++;
  // the box rows ARE the glyph rows (capitals fill them), so the background is read just above and below the line
  const edgeCount = [0, 0, 0];
  const near = (v) => { let b = 0, bd = Math.abs(v - c[0]); for (let q = 1; q < 3; q++) { const d = Math.abs(v - c[q]); if (d < bd) { bd = d; b = q; } } return b; };
  for (const yy of [y0 - 3, y0 - 2, y1 + 2, y1 + 3]) if (yy >= 0 && yy < h) for (let x = x0; x <= x1; x++) edgeCount[near(Y[yy * w + x])]++;
  if (!edgeCount.some(Boolean)) for (let x = 0; x < bw; x++) { edgeCount[cls[x]]++; edgeCount[cls[(lh - 1) * bw + x]]++; }
  const bgC = edgeCount.indexOf(Math.max(...edgeCount));
  const others = [0, 1, 2].filter((q) => q !== bgC && count[q] >= n * 0.04 && Math.abs(c[q] - c[bgC]) >= 0.12);
  if (!others.length || count[bgC] < n * 0.25) return null;
  let fillC = others[0], outC = null;
  if (others.length === 2) {
    // touch[q][p]: pixels of class q with a 4-neighbour of class p (within 2 px, to step over anti-aliasing).
    // Only TRUE background counts as background (anti-aliased pixels also fall in that class).
    const isBg = (k) => cls[k] === bgC && Math.abs(vals[k] - c[bgC]) < 0.06;
    const touch = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let y = 0; y < lh; y++) for (let x = 0; x < bw; x++) {
      const k = y * bw + x, q = cls[k];
      if (q === bgC) continue;
      const seen = [false, false, false];
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= bw || yy >= lh) continue;
        const kk = yy * bw + xx, p = cls[kk];
        if (p === q || seen[p]) continue;
        if (p === bgC && !isBg(kk)) continue;
        seen[p] = true; touch[q][p]++;
      }
    }
    const [a, b] = others;
    // X is enclosed by Z when it touches Z far more than the background, and Z lies beyond the background
    const enclosedBy = (x, z) => touch[x][z] >= 1.6 * touch[x][bgC] && touch[z][bgC] > touch[x][bgC] && Math.abs(c[z] - c[x]) > Math.abs(c[bgC] - c[x]) + 0.1;
    if (enclosedBy(a, b)) { fillC = a; outC = b; }
    else if (enclosedBy(b, a)) { fillC = b; outC = a; }
    else fillC = Math.abs(c[a] - c[bgC]) >= Math.abs(c[b] - c[bgC]) ? a : b; // no outline: the extreme class is the text
  }
  const acc = { t: [0, 0, 0, 0], b: [0, 0, 0, 0], o: [0, 0, 0, 0] }, bgL = [];
  const segN = 6, seg = Array.from({ length: segN }, () => ({ t: [0, 0, 0, 0], b: [0, 0, 0, 0] }));
  const runs = [];
  for (let y = y0; y <= y1; y++) {
    let run = 0;
    for (let x = x0; x <= x1; x++) {
      const i = y * w + x, j = i * 3, q = cls[(y - y0) * bw + (x - x0)], tx = q === fillC;
      const sg = seg[Math.min(segN - 1, Math.floor(((x - x0) * segN) / bw))];
      const a = tx ? acc.t : q === bgC ? acc.b : q === outC ? acc.o : null;
      if (a) { a[0] += rgb[j]; a[1] += rgb[j + 1]; a[2] += rgb[j + 2]; a[3]++; }
      const s = tx ? sg.t : q === bgC ? sg.b : null;
      if (s) { s[0] += rgb[j]; s[1] += rgb[j + 1]; s[2] += rgb[j + 2]; s[3]++; }
      if (q === bgC) bgL.push(Y[i]);
      if (tx) run++; else if (run) { runs.push(run); run = 0; }
    }
    if (run) runs.push(run);
  }
  const avg = (a) => (a[3] ? [a[0] / a[3], a[1] / a[3], a[2] / a[3]] : null);
  const textRGB = avg(acc.t), bgRGB = avg(acc.b), outlineRGB = avg(acc.o);
  if (!textRGB || !bgRGB) return null;
  const textL = lumaOfRgb(textRGB), bgLum = lumaOfRgb(bgRGB), bgStd = 1.4826 * (mad(bgL.filter((_, k) => k % 3 === 0)) ?? 1); // robust: anti-aliased stroke edges don't count
  const outline = outC !== null;
  // a box behind the text: a uniform background inside the line that differs from what surrounds it
  const pad = Math.round(lh * 1.5), oy0 = Math.max(0, y0 - pad), oy1 = Math.min(h - 1, y1 + pad);
  const outer = [];
  for (let y = oy0; y <= oy1; y += 2) for (let x = 0; x < w; x += 3) if (y < y0 - 2 || y > y1 + 2 || x < x0 - 4 || x > x1 + 4) outer.push(Y[y * w + x]);
  const outerMean = mean(outer) ?? bgLum, outerStd = std(outer);
  const boxed = bgStd < 0.06 && (outerStd > 0.1 || Math.abs(outerMean - bgLum) > 0.12);
  // highlighted segment: one or two segments whose text (or box) colour stands out and is saturated
  const segT = seg.map((s) => avg(s.t)).filter(Boolean), segB = seg.map((s) => avg(s.b)).filter(Boolean);
  let highlight = null;
  for (const [list, kind] of [[segT, 'text'], [segB, 'box']]) {
    if (list.length < 4 || highlight) continue;
    const labs = list.map(rgbToLab), ref = [median(labs.map((l) => l[0])), median(labs.map((l) => l[1])), median(labs.map((l) => l[2]))];
    const odd = list.filter((c, k) => deltaE(labs[k], ref) > 28 && satOf(...c) > 0.35);
    if (odd.length && odd.length <= 2) highlight = { kind, rgb: odd[0].map(Math.round), hex: hex(odd[0]) };
  }
  return {
    cy: round((y0 + y1) / 2 / h, 4), h: round(lh / h, 4), x0: round(x0 / w, 4), x1: round(x1 / w, 4), cx: round((x0 + x1) / 2 / w, 4),
    textRGB: textRGB.map(Math.round), bgRGB: bgRGB.map(Math.round), outlineRGB: outlineRGB ? outlineRGB.map(Math.round) : null, textLum: round(textL), bgLum: round(bgLum), boxed, outline, highlight,
    stroke: round((median(runs) || 0) / lh, 3),
  };
}

/**
 * Composition of one frame (text boxes masked out): full-screen footage, a card on a plain background, or a plain
 * frame; where the busiest region (the subject) is; how dense it is; border colour samples for the background.
 */
export function composition(rgb, w, h, lines = []) {
  const S = 2; // every 2nd pixel in x and y is plenty for layout and placement (4x less work)
  const mask = new Uint8Array(w * h);
  for (const L of lines) {
    const y0 = Math.max(0, Math.floor((L.cy - L.h) * h)), y1 = Math.min(h - 1, Math.ceil((L.cy + L.h) * h));
    const x0 = Math.max(0, Math.floor(L.x0 * w) - 4), x1 = Math.min(w - 1, Math.ceil(L.x1 * w) + 4);
    for (let y = y0; y <= y1; y++) mask.fill(1, y * w + x0, y * w + x1 + 1);
  }
  const G = 8, cell = new Float64Array(G * G), cnt = new Float64Array(G * G), satc = new Float64Array(G * G);
  const mg = Math.round(Math.min(w, h) * 0.06);
  const Yat = (i) => (0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2]) / 255;
  let bS = 0, bS2 = 0, bN = 0, bGs = 0, bR = 0, bGg = 0, bB = 0, yS = 0, yS2 = 0, yN = 0;
  const borderRGB = [], centre = [];
  for (let y = 0; y < h - S; y += S) {
    const cy = Math.min(G - 1, Math.floor((y * G) / h)) * G;
    for (let x = 0; x < w - S; x += S) {
      const i = y * w + x, v = Yat(i);
      const g = Math.abs(Yat(i + S) - v) + Math.abs(Yat(i + S * w) - v);
      yS += v; yS2 += v * v; yN++;
      const j = i * 3, r = rgb[j], gg = rgb[j + 1], b = rgb[j + 2];
      if (x < mg || y < mg || x >= w - mg || y >= h - mg) {
        bS += v; bS2 += v * v; bN++; bGs += g; bR += r; bGg += gg; bB += b;
        if ((x + y) % 7 === 0) borderRGB.push([r, gg, b]);
        continue;
      }
      if (mask[i]) continue;
      if ((x + y) % 6 === 0) centre.push([r, gg, b]);
      const c = cy + Math.min(G - 1, Math.floor((x * G) / w));
      const mx = Math.max(r, gg, b);
      cell[c] += g; cnt[c]++; satc[c] += mx ? (mx - Math.min(r, gg, b)) / mx : 0;
    }
  }
  const bMean = bN ? bS / bN : 0, bStd = bN ? Math.sqrt(Math.max(0, bS2 / bN - bMean * bMean)) : 0, bG = bN ? bGs / bN : 0;
  // the border's dominant colour (per-channel median of the samples) and how much of the border is that colour:
  // a plain background stays plain even when a lower-third bar or a logo touches the frame edge
  const bCol = borderRGB.length ? [0, 1, 2].map((k) => median(borderRGB.map((c) => c[k]))) : [bR / (bN || 1), bGg / (bN || 1), bB / (bN || 1)];
  const near = (c) => Math.abs(c[0] - bCol[0]) + Math.abs(c[1] - bCol[1]) + Math.abs(c[2] - bCol[2]) <= 45;
  const plainShare = borderRGB.length ? borderRGB.filter(near).length / borderRGB.length : 0;
  // share of the centre that is clearly NOT the background colour (a card, a photo, a diagram on a plain background)
  const differs = centre.length ? centre.filter((c) => Math.abs(c[0] - bCol[0]) + Math.abs(c[1] - bCol[1]) + Math.abs(c[2] - bCol[2]) > 60).length / centre.length : 0;
  const layout = plainShare >= 0.6 && bG < 0.05 ? (differs >= 0.2 ? 'card' : 'flat') : 'full';
  const energy = Array.from(cell, (v, c) => (cnt[c] ? v / cnt[c] : 0));
  // subject: the energy-weighted centre of the busiest quarter of the cells
  const order = energy.map((e, c) => [e * (1 + (cnt[c] ? satc[c] / cnt[c] : 0)), c]).sort((a, b) => b[0] - a[0]).slice(0, Math.ceil((G * G) / 4));
  let sx = 0, sy = 0, sw = 0;
  for (const [e, c] of order) { sx += (e * ((c % G) + 0.5)) / G; sy += (e * (Math.floor(c / G) + 0.5)) / G; sw += e; }
  // density: cells with detail; connected groups of them ≈ separate visual elements
  const active = energy.map((e) => e > 0.03);
  let comps = 0; const seen = new Uint8Array(G * G);
  for (let c = 0; c < G * G; c++) {
    if (!active[c] || seen[c]) continue;
    comps++; const st = [c]; seen[c] = 1;
    while (st.length) { const k = st.pop(), x = k % G, y = Math.floor(k / G); for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) { const q = ny * G + nx; if (nx >= 0 && ny >= 0 && nx < G && ny < G && active[q] && !seen[q]) { seen[q] = 1; st.push(q); } } }
  }
  const textArea = lines.reduce((s2, L) => s2 + L.h * (L.x1 - L.x0), 0);
  const ym = yN ? yS / yN : 0, act = active.filter(Boolean).length / (G * G);
  return {
    layout, subject: sw ? { x: round(sx / sw), y: round(sy / sw) } : null, density: round(act), elements: comps, cardShare: round(differs),
    textArea: round(Math.min(1, textArea)), imageArea: round(Math.max(act, layout === 'flat' ? 0 : differs)), contrast: round(yN ? Math.sqrt(Math.max(0, yS2 / yN - ym * ym)) : 0), brightness: round(ym),
    border: { std: round(bStd), edge: round(bG), plain: round(plainShare), color: bCol.map(Math.round), samples: borderRGB },
  };
}

// ---------- audio ----------
/**
 * Audio style from 16 kHz mono PCM: levels in 20 ms frames, windows of 1 s. In a window with speech the loud
 * frames are the voice and the quiet frames between syllables are the music bed (or silence) — so the music
 * level is read in the pauses of the narration. All levels are dBFS (RMS); loudness (LUFS) comes from ebur128.
 */
export function audioFeatures(pcm, { rate = 16000, cuts = [] } = {}) {
  const F = Math.round(rate * 0.02), nF = Math.floor(pcm.length / F);
  if (nF < 10) return null;
  const db = new Float64Array(nF), zcr = new Float64Array(nF), hpDb = new Float64Array(nF);
  for (let f = 0; f < nF; f++) {
    let s = 0, z = 0, hs = 0, prev = pcm[f * F];
    for (let k = 0; k < F; k++) { const v = pcm[f * F + k]; s += v * v; if ((v >= 0) !== (prev >= 0)) z++; const d = v - prev; hs += d * d; prev = v; }
    db[f] = 10 * Math.log10(s / F / (32768 * 32768) + 1e-10); zcr[f] = z / F; hpDb[f] = 10 * Math.log10(hs / F / (32768 * 32768) + 1e-10);
  }
  const SIL = -50;
  // silence runs ≥ 0.3 s
  const silences = [];
  for (let f = 0; f < nF;) { if (db[f] >= SIL) { f++; continue; } let e = f; while (e + 1 < nF && db[e + 1] < SIL) e++; const d = (e - f + 1) * 0.02; if (d >= 0.3) silences.push(round(d)); f = e + 1; }
  // 1 s windows, hop 0.5 s
  const win = [];
  for (let s = 0; s + 50 <= nF; s += 25) {
    const seg = Array.from(db.subarray(s, s + 50)), zs = Array.from(zcr.subarray(s, s + 50));
    const p90 = quantile(seg, 0.9), p10 = quantile(seg, 0.1);
    let peaks = 0;
    for (let k = 2; k < 48; k++) {
      const v = (seg[k - 1] + seg[k] + seg[k + 1]) / 3;
      if (v > (seg[k - 2] + seg[k - 1]) / 2 && v >= (seg[k + 1] + seg[k + 2]) / 2 && v - Math.min(...seg.slice(Math.max(0, k - 6), k)) >= 5 && v - Math.min(...seg.slice(k + 1, Math.min(50, k + 7))) >= 5) { peaks++; k += 4; }
    }
    const speech = p90 > SIL + 10 && p90 - p10 >= 10 && peaks >= 2 && std(zs) >= 0.02;
    win.push({ t: s * 0.02, p90, p10, med: quantile(seg, 0.5), peaks, speech, silent: p90 < SIL });
  }
  const sp = win.filter((w) => w.speech), nonSp = win.filter((w) => !w.speech && !w.silent);
  const voice = sp.length ? median(sp.map((w) => w.p90)) : null;
  const floor = sp.length ? median(sp.map((w) => w.p10)) : null;
  const musicOnly = nonSp.length ? median(nonSp.map((w) => w.med)) : null;
  // music bed: a CONTINUOUS level under the narration. If the narration's pauses are truly silent, the quiet frames
  // inside the speech are the voice's own tails, not music. The bed is read in the pauses of the speech windows.
  const inner = Array.from(db.subarray(Math.min(nF - 1, 25), Math.max(26, nF - 25)));
  const floorAll = quantile(inner, 0.03);
  const continuous = floorAll != null && floorAll > SIL;
  let music = null;
  if (continuous && floor != null && floor > SIL + 4) music = floor;
  else if (continuous && !sp.length && musicOnly != null) music = musicOnly;
  else if (!continuous && nonSp.length >= Math.max(4, win.length * 0.3) && musicOnly != null) music = musicOnly; // music between talking parts
  const hasMusic = music != null;
  // onsets: sudden rises in the high band (whooshes, hits, clicks)
  const onsets = [];
  for (let f = 2; f < nF; f++) if (hpDb[f] - Math.min(hpDb[f - 1], hpDb[f - 2]) >= 15 && hpDb[f] > (quantile(Array.from(hpDb.subarray(Math.max(0, f - 100), f + 1)), 0.5) ?? -90) + 6) { onsets.push(round(f * 0.02)); f += 10; }
  const nearCut = onsets.filter((t) => cuts.some((c) => Math.abs(c - t) <= 0.25)).length;
  // tempo: autocorrelation of the onset envelope, 60–176 BPM
  const env = new Float64Array(nF); for (let f = 1; f < nF; f++) env[f] = Math.max(0, db[f] - db[f - 1]);
  const em = mean(Array.from(env)); for (let f = 0; f < nF; f++) env[f] -= em;
  let r0 = 0; for (let f = 0; f < nF; f++) r0 += env[f] * env[f];
  let bestLag = 0, bestR = 0;
  for (let lag = 17; lag <= 50; lag++) { let r = 0; for (let f = lag; f < nF; f++) r += env[f] * env[f - lag]; if (r > bestR) { bestR = r; bestLag = lag; } }
  const strength = r0 > 0 ? bestR / r0 : 0;
  // syllable rate in speech windows → words/s (Arabic ≈ 2.3 syllables per word: an estimate)
  const syl = sp.length ? median(sp.map((w) => w.peaks)) : null;
  const dur = nF * 0.02;
  const fadeIn = (() => { const target = median(Array.from(db)) - 6; let f = 0; while (f < nF && db[f] < target) f++; return round(Math.min(f * 0.02, 10)); })();
  const fadeOut = (() => { const target = median(Array.from(db)) - 6; let f = nF - 1; while (f > 0 && db[f] < target) f--; return round(Math.min((nF - 1 - f) * 0.02, 10)); })();
  return {
    duration: round(dur), speechShare: round(win.length ? sp.length / win.length : 0), voiceDb: round(voice, 1), musicDb: round(music, 1), hasMusic,
    musicToVoiceDb: voice != null && music != null ? round(music - voice, 1) : null,
    silence: { share: round(silences.reduce((s, x) => s + x, 0) / dur), count: silences.length, meanSec: round(mean(silences) ?? 0), perMinute: round((silences.length / dur) * 60, 2) },
    sfx: { perMinute: round((onsets.length / dur) * 60, 2), atCuts: onsets.length ? round(nearCut / onsets.length) : 0, count: onsets.length },
    beat: { bpm: bestLag ? round((60 * 50) / bestLag, 1) : null, strength: round(strength, 3) },
    speechRate: syl != null ? { syllablesPerSec: round(syl, 2), wordsPerSec: round(syl / 2.3, 2), estimate: true } : null,
    fadeIn, fadeOut,
  };
}
