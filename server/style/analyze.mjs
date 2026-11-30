// Reference video analyzer. ONE ffmpeg decode feeds three pipes at once:
//   fd 1 — dense, tiny frames (longest side 128, up to 12 fps): shots, transitions, colour, camera motion
//   fd 3 — sparse, larger frames (longest side 720, ≤ 2 fps, ≤ 90 frames): text lines, typography, composition
//   fd 4 — 16 kHz mono PCM: levels, music bed, silences, effects, tempo (ebur128 also prints the loudness)
// Frames are processed as they arrive and only tiny thumbnails are kept, so RAM stays flat for long videos.
// Results are cached per file fingerprint + analyzer version (data/styles/refs/<id>/analysis.json).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { FFMPEG, trackChild } from '../proc.mjs';
import { writeFileAtomic } from '../settings.mjs';
import * as R from './refs.mjs';
import * as X from './features.mjs';

export const ANALYZER_VERSION = 2; // 2: palette samples over the whole timeline, bounded audio
const THREADS = (() => { const v = Number(process.env.RS_ANALYZE_THREADS); return Number.isInteger(v) && v >= 1 && v <= 16 ? v : 2; })();
const even = (x) => Math.max(2, Math.round(x / 2) * 2);
const LAB_BUDGET = 40000; // palette samples kept per reference
const MAX_PCM_SEC = 1800; // audio features from the first 30 min (≈ 58 MB of 16 kHz mono)
/** No output from ffmpeg for this long → it is stuck: killed, and the analysis fails. RS_ANALYZE_STALL_MS. */
const STALL_MS = (() => { const v = Number(process.env.RS_ANALYZE_STALL_MS); return Number.isFinite(v) && v >= 1000 ? v : 60000; })();
export function frameSize(w, h, longest) { const k = longest / Math.max(w, h); return [even(w * k), even(h * k)]; }
/** Adaptive sampling: dense pass ≤ 12 fps and ≤ ~4000 frames; sparse pass ≤ 2 fps and ≤ 90 frames. */
export function samplingFor(duration) {
  const f1 = Math.max(1, Math.min(12, 4000 / duration));
  const f2 = Math.max(Math.min(2, 90 / duration), 0.02);
  return { fps1: +f1.toFixed(4), fps2: +f2.toFixed(4) };
}

/**
 * Runs the decode and calls the three handlers with whole frames / PCM chunks. Resolves with ffmpeg's stderr tail
 * (the ebur128 summary is in it). An ffmpeg error after most of the file was read is tolerated (truncated files).
 */
function decode(file, { w1, h1, w2, h2, fps1, fps2, hasAudio, signal, onDense, onSparse, onPcm, onChild = () => {} }) {
  return new Promise((resolve, reject) => {
    const vf = `[0:v]split=2[a][b];[a]fps=${fps1},scale=${w1}:${h1}:flags=area,format=rgb24[o1];[b]fps=${fps2},scale=${w2}:${h2}:flags=area,format=rgb24[o2]`;
    const af = hasAudio ? ';[0:a]ebur128=framelog=quiet,aresample=16000,aformat=sample_fmts=s16:channel_layouts=mono[o3]' : '';
    const args = ['-hide_banner', '-nostats', '-threads', String(THREADS), '-i', file, '-filter_complex', vf + af,
      '-map', '[o1]', '-f', 'rawvideo', 'pipe:1', '-map', '[o2]', '-f', 'rawvideo', 'pipe:3', ...(hasAudio ? ['-map', '[o3]', '-f', 's16le', 'pipe:4'] : [])];
    const p = trackChild(spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe', hasAudio ? 'pipe' : 'ignore'] }));
    onChild(p.pid); // the parent thread can kill it if this worker is stuck
    let err = '', lastOut = Date.now(), stalled = false;
    // stall watchdog: ffmpeg that produces nothing (frames, audio or log) for STALL_MS is stuck → killed, analysis fails
    const watch = setInterval(() => { if (Date.now() - lastOut > STALL_MS) { stalled = true; p.kill('SIGKILL'); } }, Math.min(5000, STALL_MS / 2));
    watch.unref?.();
    // fixed-size frames assembled in one preallocated buffer (no growing concatenations)
    const sink = (stream, size, cb, { partial = false } = {}) => {
      const frame = Buffer.allocUnsafe(size);
      let fill = 0, dead = false;
      stream.on('data', (d) => {
        lastOut = Date.now();
        let off = 0;
        while (off < d.length && !dead) {
          const n = Math.min(size - fill, d.length - off);
          d.copy(frame, fill, off, off + n); fill += n; off += n;
          if (fill === size) { fill = 0; try { cb(frame); } catch (e) { dead = true; p.kill('SIGKILL'); reject(e); } }
        }
      });
      if (partial) stream.on('end', () => { if (fill >= 2 && !dead) cb(frame.subarray(0, fill - (fill % 2))); });
    };
    sink(p.stdio[1], w1 * h1 * 3, onDense);
    sink(p.stdio[3], w2 * h2 * 3, onSparse);
    if (hasAudio) sink(p.stdio[4], 32000, onPcm, { partial: true }); // 1 s of audio per callback; the tail is kept
    p.stderr.on('data', (d) => { lastOut = Date.now(); err += d; if (err.length > 20000) err = err.slice(-8000); });
    const onAbort = () => p.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });
    p.on('error', (e) => { clearInterval(watch); signal?.removeEventListener('abort', onAbort); reject(new Error(`ffmpeg: ${e.message}`)); });
    p.on('close', (code) => {
      clearInterval(watch);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new Error('cancelled'));
      if (stalled) return reject(Object.assign(new Error(`ffmpeg stopped making progress for ${Math.round(STALL_MS / 1000)} s — analysis stopped`), { status: 422 }));
      resolve({ code, err });
    });
  });
}

/** Full analysis of one video file → structured measurements (see docs/STYLE-LEARNING.md for every field). */
export async function analyzeFile(file, info, { signal, onProgress = () => {}, onChild } = {}) {
  const t0 = Date.now();
  const { width, height, duration, hasAudio } = info;
  const { fps1, fps2 } = samplingFor(duration);
  const [w1, h1] = frameSize(width, height, 128), [w2, h2] = frameSize(width, height, 720), [tw, th] = frameSize(width, height, 64);
  const n1 = w1 * h1;
  const times = [], lum = [], lstd = [], sat = [], tiny = [], labs = [];
  let H = new Float32Array(64 * 512);
  const rand = X.rng(42);
  const pos = Array.from({ length: 28 }, () => Math.floor(rand() * n1));
  const sparse = [];
  const pcmChunks = [];
  let pcmSec = 0, labSeen = 0;
  let lastP = 0;
  const expected = Math.max(1, Math.floor(duration * fps1));
  const { code, err } = await decode(file, {
    w1, h1, w2, h2, fps1, fps2, hasAudio, signal, onChild,
    onDense: (fr) => {
      const k = times.length;
      times.push(k / fps1);
      const Y = X.luma(fr, n1);
      let s = 0, s2 = 0, st = 0;
      for (let i = 0; i < n1; i++) { s += Y[i]; s2 += Y[i] * Y[i]; const j = i * 3, mx = Math.max(fr[j], fr[j + 1], fr[j + 2]); st += mx ? (mx - Math.min(fr[j], fr[j + 1], fr[j + 2])) / mx : 0; }
      const m = s / n1; lum.push(m); lstd.push(Math.sqrt(Math.max(0, s2 / n1 - m * m))); sat.push(st / n1);
      if ((k + 1) * 64 > H.length) { const H2 = new Float32Array(H.length * 2); H2.set(H); H = H2; }
      H.set(X.hist64(fr, n1), k * 64);
      tiny.push(X.shrink(Y, w1, h1, tw, th));
      // reservoir sampling: the palette budget (40 000 samples) is spread over the whole timeline, not its start
      for (const p of pos) {
        const c = () => X.rgbToLab([fr[p * 3], fr[p * 3 + 1], fr[p * 3 + 2]]);
        if (labs.length < LAB_BUDGET) labs.push(c());
        else { const j = Math.floor(rand() * ++labSeen); if (j < LAB_BUDGET) labs[j] = c(); }
        if (labs.length < LAB_BUDGET) labSeen = labs.length;
      }
      const pr = Math.min(0.9, (0.9 * (k + 1)) / expected);
      if (pr - lastP >= 0.02) { lastP = pr; onProgress(pr); }
    },
    onSparse: (fr) => {
      const lines = X.textLines(fr, w2, h2);
      const comp = X.composition(fr, w2, h2, lines);
      sparse.push({ t: sparse.length / fps2, lines, comp });
    },
    // 1 s of 16 kHz mono per chunk; only the first MAX_PCM_SEC are kept (memory stays bounded on very long videos)
    onPcm: (chunk) => { if (pcmSec < MAX_PCM_SEC) { pcmChunks.push(Buffer.from(chunk)); pcmSec++; } },
  });
  if (code !== 0 && times.length < expected * 0.5) throw Object.assign(new Error(`ffmpeg couldn't decode the video (${err.trim().split('\n').slice(-2).join(' ').slice(0, 300)})`), { status: 422 });
  if (times.length < 3) throw Object.assign(new Error('الفيديو قصير جداً أو مفيهوش فريمات تتقري'), { status: 422 });
  onProgress(0.92);

  // ---- editing rhythm & transitions ----
  const { boundaries, thresholds } = X.detectBoundaries({ times, H, tiny, tw, th, lum });
  const shots = X.shotDurations(boundaries, duration);
  const stats = X.durationStats(shots);
  const trans = { none: 0, fade: 0, slide: 0, rise: 0, zoom: 0, wipe: 0 };
  for (const b of boundaries) trans[b.type] = (trans[b.type] || 0) + 1;
  const gradual = boundaries.filter((b) => b.kind === 'gradual');

  // ---- text: caption band, title, typography (before the camera: the caption band is ignored there) ----
  const text = textStyle(sparse, { tiny, tw, th, times, boundaries, fps1, duration });
  const capBand = text.caption ? [Math.floor((text.caption.cy - text.caption.size * text.caption.lines * 1.2) * th) - 1, Math.ceil((text.caption.cy + text.caption.size * text.caption.lines * 1.2) * th) + 1] : null;

  // ---- camera movement per shot (≤ 200 shots, evenly sampled) ----
  const edges = [0, ...boundaries.map((b) => b.t), duration];
  const shotIdx = [];
  for (let s = 0; s + 1 < edges.length; s++) {
    const a = edges[s], b = edges[s + 1], len = b - a;
    if (len < 0.8) continue;
    const i0 = Math.min(times.length - 1, Math.ceil((a + len * 0.12) * fps1)), i1 = Math.min(times.length - 1, Math.floor((b - len * 0.12) * fps1));
    if (i1 - i0 >= 2) shotIdx.push([i0, i1]);
  }
  const step = Math.max(1, Math.ceil(shotIdx.length / 200));
  const motions = [];
  for (let k = 0; k < shotIdx.length; k += step) {
    if (signal?.aborted) throw new Error('cancelled');
    const [i0, i1] = shotIdx[k];
    motions.push(X.shotMotion(tiny[i0], tiny[i1], tw, th, times[i1] - times[i0], capBand));
  }
  const share = (f) => (motions.length ? X.round(motions.filter(f).length / motions.length) : null);
  const pans = motions.filter((m) => m.kind === 'pan');
  const zooms = motions.filter((m) => m.kind === 'zoom');
  const dirOf = () => {
    if (!pans.length) return 'none';
    const x = X.median(pans.map((m) => m.panX)), y = X.median(pans.map((m) => m.panY));
    const agree = pans.filter((m) => Math.sign(Math.abs(x) >= Math.abs(y) ? m.panX : m.panY) === Math.sign(Math.abs(x) >= Math.abs(y) ? x : y)).length / pans.length;
    if (agree < 0.65) return 'mixed';
    return Math.abs(x) >= Math.abs(y) ? (x > 0 ? 'right' : 'left') : (y > 0 ? 'down' : 'up');
  };
  // motion intensity: median frame-to-frame change inside shots (not at boundaries), 0.06 ≈ very busy
  const bset = new Set(boundaries.flatMap((b) => { const r = []; for (let i = b.from; i <= b.to + 1; i++) r.push(i); return r; }));
  const inShot = []; for (let i = 1; i < tiny.length; i++) if (!bset.has(i)) inShot.push(X.pixDist(tiny[i - 1], tiny[i]) * fps1 / 12);
  const camera = {
    analyzedShots: motions.length, staticShare: share((m) => m.kind === 'static'), zoomShare: share((m) => m.kind === 'zoom'), panShare: share((m) => m.kind === 'pan'),
    otherShare: share((m) => m.kind === 'other'), kenBurnsShare: share((m) => m.kenburns),
    zoomDirection: zooms.length ? (X.median(zooms.map((m) => m.zoomRate)) > 0 ? 'in' : 'out') : 'none', panDirection: dirOf(),
    zoomRate: zooms.length ? X.round(X.median(zooms.map((m) => Math.abs(m.zoomRate))), 4) : 0,
    panRate: pans.length ? X.round(X.median(pans.map((m) => Math.hypot(m.panX, m.panY))), 4) : 0,
    intensity: X.round(X.clamp((X.median(inShot) ?? 0) / 0.05)),
  };

  // ---- colour ----
  const pal = X.palette(labs, { k: 8 });
  const allBorder = sparse.flatMap((s) => s.comp.border.samples).filter((_, k) => k % 2 === 0);
  const borderSamples = (allBorder.length <= 20000 ? allBorder : Array.from({ length: 20000 }, (_, i) => allBorder[Math.floor((i * allBorder.length) / 20000)])).map(X.rgbToLab); // evenly over the timeline
  const bgPal = X.palette(borderSamples, { k: 3, mergeDE: 10 });
  const bg = bgPal[0] || pal[0];
  const layoutCount = { full: 0, card: 0, flat: 0 };
  for (const s of sparse) layoutCount[s.comp.layout]++;
  const sn = Math.max(1, sparse.length);
  const borderPlain = X.median(sparse.map((s) => s.comp.border.plain)) ?? 0, borderEdge = X.median(sparse.map((s) => s.comp.border.edge)) ?? 0;
  const subj = sparse.map((s) => s.comp.subject).filter(Boolean);
  const placement = (x, y) => (y < 0.33 ? 'top' : y > 0.67 ? 'bottom' : x < 0.38 ? 'left' : x > 0.62 ? 'right' : 'center');
  const sx = X.median(subj.map((s) => s.x)), sy = X.median(subj.map((s) => s.y));
  const density = X.median(sparse.map((s) => s.comp.density)) ?? 0;
  const textArea = X.mean(sparse.map((s) => s.comp.textArea)) ?? 0, imageArea = X.mean(sparse.map((s) => s.comp.imageArea)) ?? 0;
  const visual = {
    palette: pal, background: { hex: bg?.hex || '#000000', lab: bg?.lab || [0, 0, 0], type: borderPlain < 0.6 || borderEdge > 0.05 ? 'footage' : borderPlain >= 0.85 ? 'solid' : 'gradient' },
    theme: (bg?.lab?.[0] ?? 0) >= 55 ? 'light' : 'dark',
    brightness: X.round(X.mean(lum)), contrast: X.round(X.mean(lstd)), saturation: X.round(X.mean(sat)),
    layout: { full: X.round(layoutCount.full / sn), card: X.round(layoutCount.card / sn), flat: X.round(layoutCount.flat / sn) },
    subject: subj.length ? { x: X.round(sx), y: X.round(sy), placement: placement(sx, sy) } : null,
    density: { score: X.round(density), level: density < 0.3 ? 'low' : density < 0.6 ? 'medium' : 'high', elements: X.median(sparse.map((s) => s.comp.elements)) ?? 0 },
    textArea: X.round(textArea), imageTextBalance: X.round(imageArea + textArea > 0 ? imageArea / (imageArea + textArea) : 1),
  };

  // ---- audio ----
  let audio = null;
  if (hasAudio && pcmChunks.length) {
    const buf = Buffer.concat(pcmChunks);
    const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
    audio = X.audioFeatures(pcm, { cuts: boundaries.map((b) => b.t).filter((t) => t < MAX_PCM_SEC) });
    if (audio) audio.analyzedSec = pcmSec; // < duration when the video is longer than MAX_PCM_SEC
    const I = /I:\s+(-?[\d.]+) LUFS/.exec(err), LRA = /LRA:\s+([\d.]+) LU/.exec(err);
    if (audio) { audio.integratedLufs = I ? Number(I[1]) : null; audio.loudnessRange = LRA ? Number(LRA[1]) : null; }
  }

  onProgress(1);
  return {
    version: ANALYZER_VERSION,
    source: { width, height, duration, fps: info.fps, aspect: aspectName(width, height), hasAudio },
    sampling: { fps1, fps2, dense: times.length, sparse: sparse.length, ms: Date.now() - t0, decodeExit: code },
    editing: {
      boundaries: boundaries.map(({ t, kind, type, dur }) => ({ t, kind, type, dur })), thresholds, shots, stats,
      cutsPerMinute: X.round((boundaries.length / duration) * 60, 2), pace: X.paceOf(stats?.median),
      transitions: trans, gradualShare: X.round(boundaries.length ? gradual.length / boundaries.length : 0),
      transitionSec: gradual.length ? X.round(X.median(gradual.map((b) => b.dur))) : 0,
    },
    camera, visual, text, audio,
  };
}

const aspectName = (w, h) => { const r = w / h; return [['9:16', 9 / 16], ['4:5', 0.8], ['1:1', 1], ['16:9', 16 / 9]].sort((a, b) => Math.abs(a[1] - r) - Math.abs(b[1] - r))[0][0]; };

/**
 * Typography & captions from the text lines of the sparse frames. Lines are grouped by vertical position; the
 * caption band is the lower/middle group present in the most frames, the title the biggest upper group.
 * Timing (how often the caption text changes) is read from the dense frames inside that band.
 */
export function textStyle(sparse, { tiny, tw, th, times, boundaries, fps1, duration }) {
  const all = sparse.flatMap((s, f) => s.lines.map((L) => ({ ...L, f })));
  const frames = Math.max(1, sparse.length);
  if (!all.length) return { found: false, framesWithText: 0, caption: null, title: null };
  // 1-D clustering of line centres (tolerance 4 % of the height)
  const sorted = [...all].sort((a, b) => a.cy - b.cy), groups = [];
  for (const L of sorted) { const g = groups[groups.length - 1]; if (g && L.cy - g.cy <= 0.04) { g.lines.push(L); g.cy = X.mean(g.lines.map((x) => x.cy)); } else groups.push({ cy: L.cy, lines: [L] }); }
  for (const g of groups) g.presence = new Set(g.lines.map((L) => L.f)).size / frames;
  const region = (cy) => (cy < 0.34 ? 'top' : cy > 0.62 ? 'bottom' : 'center');
  const capCands = groups.filter((g) => g.cy >= 0.3 && g.presence >= 0.12).sort((a, b) => b.presence - a.presence);
  let cap = capCands[0] || null;
  // merge neighbouring groups that belong to the same multi-line caption (within ~2 line heights)
  if (cap) {
    const lh = X.median(cap.lines.map((L) => L.h));
    const near = groups.filter((g) => g !== cap && Math.abs(g.cy - cap.cy) <= lh * 2.6 && g.presence >= 0.05);
    cap = { ...cap, lines: [...cap.lines, ...near.flatMap((g) => g.lines)], members: [cap, ...near] };
  }
  const titleCands = groups.filter((g) => (!cap || !cap.members.includes(g)) && g.cy < 0.45 && g.presence >= 0.1).sort((a, b) => X.median(b.lines.map((L) => L.h)) - X.median(a.lines.map((L) => L.h)));
  const title = titleCands[0] || null;
  const desc = (lines) => {
    const txt = lines.map((L) => X.rgbToLab(L.textRGB)), med = [X.median(txt.map((l) => l[0])), X.median(txt.map((l) => l[1])), X.median(txt.map((l) => l[2]))];
    const hl = lines.filter((L) => L.highlight);
    const stroke = X.median(lines.map((L) => L.stroke)) ?? 0;
    return {
      size: X.round(X.median(lines.map((L) => L.h)), 4), textColor: X.hex(X.labToRgb(med)),
      outline: lines.filter((L) => L.outline).length / lines.length >= 0.4, outlineShare: X.round(lines.filter((L) => L.outline).length / lines.length),
      boxed: lines.filter((L) => L.boxed).length / lines.length >= 0.4, boxShare: X.round(lines.filter((L) => L.boxed).length / lines.length),
      boxColor: (() => { const b = lines.filter((L) => L.boxed); return b.length ? X.hex([0, 1, 2].map((i) => X.median(b.map((L) => L.bgRGB[i])))) : null; })(),
      highlightShare: X.round(hl.length / lines.length), highlight: hl.length / lines.length >= 0.15,
      highlightColor: hl.length ? X.hex([0, 1, 2].map((i) => X.median(hl.map((L) => L.highlight.rgb[i])))) : null,
      highlightKind: hl.length ? (hl.filter((L) => L.highlight.kind === 'box').length > hl.length / 2 ? 'box' : 'text') : null,
      stroke: X.round(stroke), weight: stroke >= 0.2 ? 800 : stroke >= 0.15 ? 700 : stroke >= 0.11 ? 600 : stroke >= 0.08 ? 500 : 400,
      align: (() => { const c = X.median(lines.map((L) => L.cx)), l = X.median(lines.map((L) => L.x0)), r = X.median(lines.map((L) => 1 - L.x1)); return Math.abs(c - 0.5) < 0.06 ? 'center' : r < l ? 'right' : 'left'; })(),
      width: X.round(X.median(lines.map((L) => L.x1 - L.x0))),
    };
  };
  let caption = null;
  if (cap) {
    const d = desc(cap.lines);
    // lines shown at once: lines of the caption band in the same frame
    const perFrame = new Map(); for (const L of cap.lines) perFrame.set(L.f, (perFrame.get(L.f) || 0) + 1);
    const lineCount = Math.max(1, Math.round(X.median([...perFrame.values()])));
    const y0 = Math.max(0, Math.floor((Math.min(...cap.lines.map((L) => L.cy - L.h)) ) * th)), y1 = Math.min(th - 1, Math.ceil(Math.max(...cap.lines.map((L) => L.cy + L.h)) * th));
    const timing = captionTiming({ tiny, tw, th, times, boundaries, fps1, y0, y1, presence: cap.presence, duration });
    caption = { ...d, position: region(cap.cy), cy: X.round(cap.cy), presence: X.round(Math.min(1, cap.presence)), lines: lineCount, ...timing };
    // the renderer's caption styles: boxed = a box behind the SPOKEN word, karaoke = the spoken word changes colour,
    // outline = stroked text, minimal = plain (soft shadow). A bar behind the whole caption is kept as boxColor only.
    caption.style = caption.highlight || caption.perWordHighlight ? (d.highlightKind === 'box' ? 'boxed' : 'karaoke') : d.outline ? 'outline' : 'minimal';
  }
  return {
    found: true, framesWithText: X.round(new Set(all.map((L) => L.f)).size / frames), groups: groups.length,
    caption, title: title ? { ...desc(title.lines), position: region(title.cy), cy: X.round(title.cy), presence: X.round(Math.min(1, title.presence)) } : null,
  };
}

/** Caption changes inside the caption band of the dense frames (excluding shot boundaries) → display time per caption. */
function captionTiming({ tiny, tw, th, times, boundaries, fps1, y0, y1, presence, duration }) {
  if (y1 <= y0 || tiny.length < 4) return { changesPerSec: null, captionSec: null, animated: null, perWordHighlight: null };
  const near = new Set(); for (const b of boundaries) for (let i = b.from - 1; i <= b.to + 1; i++) near.add(i);
  const band = [], rest = [];
  for (let i = 1; i < tiny.length; i++) {
    let sb = 0, nb = 0, sr = 0, nr = 0;
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) { const k = y * tw + x, d = Math.abs(tiny[i][k] - tiny[i - 1][k]); if (y >= y0 && y <= y1) { sb += d; nb++; } else { sr += d; nr++; } }
    band.push(nb ? sb / (255 * nb) : 0); rest.push(nr ? sr / (255 * nr) : 0);
  }
  const base = X.median(band) || 0.002;
  const T = Math.max(0.025, base * 4), small = Math.max(0.008, base * 2);
  let events = 0, ramped = 0, micro = 0;
  for (let i = 0; i < band.length; i++) {
    if (near.has(i + 1)) continue;
    if (band[i] >= T && rest[i] < band[i] * 0.5) { events++; if (band[i + 1] >= T * 0.5 || (i > 0 && band[i - 1] >= T * 0.5)) ramped++; i += 1; }
    else if (band[i] >= small && rest[i] < band[i] * 0.4) micro++;
  }
  // time the caption band was on screen, minus the frames skipped around shot boundaries (a change there is not counted)
  let skipped = 0; for (let i = 0; i < band.length; i++) if (near.has(i + 1)) skipped++;
  const shown = Math.max(0.5, (duration - skipped / fps1) * Math.min(1, presence));
  const cps = events / shown;
  return {
    changesPerSec: X.round(cps, 3), captionSec: cps > 0 ? X.round(1 / cps, 2) : null, animated: events ? ramped / events >= 0.5 : null,
    perWordHighlight: events ? micro / shown > cps * 1.5 : micro / shown > 0.8, estimate: true,
  };
}

// ---------- jobs: one analysis at a time, progress, cancel, cache ----------
/**
 * Runs analyzeFile in a worker thread (the per-frame maths would otherwise block the HTTP server). Cancel: the
 * worker aborts its ffmpeg; if it has not exited 3 s later, ffmpeg (its pid was reported) is killed and the worker
 * terminated.
 */
export function analyzeInWorker(file, info, { signal, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = { file, info: { width: info.width, height: info.height, duration: info.duration, hasAudio: info.hasAudio, fps: info.fps } };
    const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: data, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
    let pid = null, settled = false;
    const killFf = () => { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} pid = null; } };
    const finish = (fn, v) => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); fn(v); };
    const onAbort = () => { w.postMessage('cancel'); const t = setTimeout(() => { killFf(); w.terminate(); }, 3000); t.unref?.(); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    w.on('message', (m) => {
      if (m.type === 'progress') {
        // a failing progress write (disk full…) ends this job, never the server
        try { onProgress(m.p); } catch (e) { killFf(); w.terminate(); finish(reject, e); }
      }
      else if (m.type === 'pid') pid = m.pid;
      else if (m.type === 'done') { pid = null; finish(resolve, m.a); }
      else if (m.type === 'error') finish(reject, Object.assign(new Error(signal?.aborted ? 'cancelled' : m.message), { status: m.status }));
    });
    w.on('error', (e) => { killFf(); finish(reject, e); });
    w.on('exit', (code) => { killFf(); finish(reject, new Error(signal?.aborted ? 'cancelled' : `analysis worker stopped (exit ${code})`)); });
  });
}
const jobs = new Map(); // refId → { ctrl, promise }
let chain = Promise.resolve();
const listeners = new Set();
export const onAnalysisEvent = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = (ref) => { for (const fn of listeners) { try { fn(ref); } catch {} } };
const analysisPath = (id) => path.join(R.refDir(id), 'analysis.json');
const keyOf = (r) => `${R.currentFingerprint(r)}:v${ANALYZER_VERSION}`;

/** True when the stored analysis belongs to the file on disk now (same fingerprint, same analyzer version). */
export const isCurrent = (r) => !!r && r.analysis?.status === 'done' && r.analysis.key === keyOf(r);
/** The stored analysis — only while it still describes the reference's current file (a replaced file is not used). */
export function getAnalysis(id) {
  const r = R.getRef(id);
  if (!isCurrent(r)) return null;
  try { return JSON.parse(fs.readFileSync(analysisPath(id), 'utf8')); } catch { return null; }
}

function setStatus(id, patch) {
  const r = R.getRef(id);
  if (!r) return null;
  r.analysis = { ...(r.analysis || {}), ...patch };
  R.saveRef(r);
  emit(r);
  return r;
}

/** Queues an analysis. A cached result for the same file + analyzer version is reused unless force is set. */
export function startAnalysis(id, { force = false } = {}) {
  const r = R.getRef(id);
  if (!r) throw Object.assign(new Error('reference not found'), { status: 404 });
  if (!fs.existsSync(R.refFile(r))) throw Object.assign(new Error('ملف المرجع مش موجود على الجهاز (اتمسح أو اتنقل)'), { status: 410 });
  if (jobs.has(id)) return { queued: true, ref: r };
  if (!force && r.analysis?.status === 'done' && r.analysis.key === keyOf(r) && fs.existsSync(analysisPath(id))) return { cached: true, ref: r };
  // the same video uploaded again (same content hash) reuses the other reference's valid analysis. The upload hash
  // only describes a file still unchanged since its upload (same fingerprint), on both sides.
  const unchanged = (o) => !!o.sha256 && !!o.fingerprint && R.currentFingerprint(o) === o.fingerprint;
  if (!force && unchanged(r)) {
    const twin = R.listRefs().find((o) => o.id !== id && o.sha256 === r.sha256 && unchanged(o) && isCurrent(o) && fs.existsSync(analysisPath(o.id)));
    if (twin) {
      fs.copyFileSync(analysisPath(twin.id), analysisPath(id));
      setStatus(id, { status: 'done', progress: 1, error: null, key: keyOf(r), at: new Date().toISOString(), ms: 0, reusedFrom: twin.id });
      return { cached: true, reused: twin.id, ref: R.getRef(id) };
    }
  }
  const ctrl = new AbortController();
  setStatus(id, { status: 'queued', progress: 0, error: null });
  const promise = (chain = chain.then(async () => {
    // every exit path — cancelled while queued, reference deleted, failed status write — releases the job entry
    try {
      if (ctrl.signal.aborted) return;
      const ref = setStatus(id, { status: 'running', progress: 0, startedAt: new Date().toISOString() });
      if (!ref) return;
      await runJob(ref);
    } catch { /* runJob records its own failures */ } finally { jobs.delete(id); }
  }).catch(() => {}));
  async function runJob(ref) {
    let last = 0;
    try {
      const a = await analyzeInWorker(R.refFile(ref), ref, {
        signal: ctrl.signal,
        onProgress: (p) => { if (p - last >= 0.05 || p >= 1) { last = p; setStatus(id, { progress: X.round(p, 2) }); } },
      });
      if (!R.getRef(id)) return; // deleted meanwhile
      writeFileAtomic(analysisPath(id), JSON.stringify(a));
      setStatus(id, { status: 'done', progress: 1, error: null, key: keyOf(ref), at: new Date().toISOString(), ms: a.sampling.ms });
    } catch (e) {
      if (!R.getRef(id)) return;
      setStatus(id, ctrl.signal.aborted ? { status: 'cancelled', progress: 0, error: null } : { status: 'failed', progress: 0, error: String(e.message).slice(0, 400) });
    }
  }
  jobs.set(id, { ctrl, promise });
  return { queued: true, ref: R.getRef(id) };
}

export function cancelAnalysis(id) {
  const j = jobs.get(id);
  if (!j) return false;
  j.ctrl.abort();
  const r = R.getRef(id);
  if (r?.analysis?.status === 'queued') setStatus(id, { status: 'cancelled', progress: 0 });
  return true;
}
export const isAnalyzing = (id) => jobs.has(id);
/** Waits for the analysis of a reference (tests and profile building). */
export async function waitAnalysis(id) { await jobs.get(id)?.promise; return R.getRef(id); }
export async function cancelAll() { for (const [id] of jobs) cancelAnalysis(id); await chain; }
