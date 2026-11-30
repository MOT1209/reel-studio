// Channel Style Profiles: built from the analyses of one or more references, stored in data/styles/profiles/<id>.json,
// validated against schemas/style-profile.schema.json (Ajv, like the scene schema). Every value can be corrected by
// hand; corrected paths are listed in `manual` and survive a rebuild from the references.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Ajv from 'ajv';
import { ROOT, DATA_DIR, THEMES, writeFileAtomic } from '../settings.mjs';
import * as R from './refs.mjs';
import { getAnalysis, ANALYZER_VERSION } from './analyze.mjs';
import * as X from './features.mjs';

export const PROFILES_DIR = path.join(DATA_DIR, 'styles', 'profiles');
export const SCHEMA = JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas', 'style-profile.schema.json'), 'utf8'));
const check = new Ajv({ allErrors: true, strict: false }).compile(SCHEMA);
const ID = /^[a-f0-9]{12}$/;
const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
export const EXPORT_KIND = 'reel-studio-style-profile';
const TRANSITIONS = ['none', 'fade', 'slide', 'rise', 'zoom', 'wipe', 'push'];

/** → { ok, errors: ['visual/roles/bg: must match pattern …'] } */
export function validateProfile(p) {
  if (check(p)) return { ok: true, errors: [] };
  return { ok: false, errors: check.errors.map((e) => `${e.instancePath.slice(1) || '(root)'}: ${e.message}${e.params?.allowedValues ? ` (${e.params.allowedValues.join(', ')})` : ''}`) };
}
function assertValid(p) {
  const r = validateProfile(p);
  if (!r.ok) throw err(400, `style profile is invalid: ${r.errors.slice(0, 4).join('; ')}${r.errors.length > 4 ? ` (+${r.errors.length - 4} more)` : ''}`, { errors: r.errors });
  return p;
}

// ---------- aggregation ----------
const wmean = (pairs) => { let s = 0, w = 0; for (const [v, k] of pairs) if (v != null && Number.isFinite(v) && k > 0) { s += v * k; w += k; } return w ? s / w : null; };
const mode = (vals) => { const c = new Map(); for (const v of vals) if (v != null) c.set(v, (c.get(v) || 0) + 1); return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null; };
const r3 = (x) => X.round(x, 3), r2 = (x) => X.round(x, 2);
const evenSample = (a, n) => (a.length <= n ? a : Array.from({ length: n }, (_, i) => a[Math.floor((i * a.length) / n)]));
const lab = (h) => X.rgbToLab(X.fromHex(h));
const hexOfLab = (l) => X.hex(X.labToRgb(l));

/** Palette roles the renderer uses (THEMES keys), derived from the measured colours. */
export function deriveRoles({ palette, bg, theme, textColor, highlightColor }) {
  const base = THEMES[theme === 'light' ? 'paper' : 'dark'];
  const B = lab(bg || base.bg);
  const light = B[0] >= 55;
  const contrastOk = (h) => h && Math.abs(lab(h)[0] - B[0]) >= 40;
  const text = contrastOk(textColor) ? textColor : (palette.filter((p) => contrastOk(p.hex) && X.chroma(lab(p.hex)) < 20).sort((a, b) => b.share - a.share)[0]?.hex || base.text);
  const vivid = palette.filter((p) => X.chroma(lab(p.hex)) >= 30 && X.deltaE(lab(p.hex), B) >= 25).sort((a, b) => b.share - a.share);
  const accent = highlightColor && X.chroma(lab(highlightColor)) >= 25 ? highlightColor : vivid[0]?.hex || base.accent;
  const A = lab(accent);
  const hueGap = (h) => { const d = Math.abs(X.hueDeg(lab(h)) - X.hueDeg(A)); return Math.min(d, 360 - d); };
  const blue = vivid.find((p) => p.hex !== accent && hueGap(p.hex) >= 40)?.hex || base.blue;
  const inHue = (lo, hi) => vivid.find((p) => { const h = X.hueDeg(lab(p.hex)); return h >= lo && h <= hi && p.hex !== accent; })?.hex;
  const shift = (dl) => hexOfLab([X.clamp(B[0] + dl, 0, 100), B[1], B[2]]);
  return {
    bg: X.hex(X.fromHex(bg || base.bg)), card: shift(light ? -4 : 7), elev: shift(light ? -9 : 13), text, sec: X.hex(X.mixRgb(X.fromHex(text), X.fromHex(bg || base.bg), 0.45)),
    accent, blue, success: inHue(125, 175) || base.success, warning: inHue(45, 85) || base.warning,
  };
}

/** Aggregates analyses ({ref, a}) into the profile's measured sections + confidence. */
export function aggregate(items) {
  const dur = (x) => x.a.source.duration || 1;
  // ---- editing ----
  const shots = items.flatMap((x) => x.a.editing.shots);
  const st = X.durationStats(shots);
  const tr = Object.fromEntries(TRANSITIONS.map((t) => [t, 0]));
  for (const x of items) for (const [t, c] of Object.entries(x.a.editing.transitions)) tr[t] = (tr[t] || 0) + c;
  const trTotal = Object.values(tr).reduce((a, b) => a + b, 0);
  const transitionPreferences = trTotal ? Object.entries(tr).filter(([, c]) => c > 0).map(([type, c]) => ({ type, share: r3(c / trTotal) })).sort((a, b) => b.share - a.share) : [];
  const cam = items.map((x) => [x.a.camera, x.a.camera.analyzedShots || 0]);
  const cs = (k) => r3(wmean(cam.map(([c, w]) => [c[k], w])));
  const editing = {
    averageShotDuration: st ? X.clamp(st.mean, 0.2, 120) : null, medianShotDuration: st ? X.clamp(st.median, 0.2, 120) : null,
    shotDurationDistribution: st ? { count: st.count, p10: st.p10, p25: st.p25, p50: st.median, p75: st.p75, p90: st.p90, cv: st.cv, short: st.short, medium: st.medium, long: st.long, samples: evenSample(shots, 600).map((v) => X.clamp(v, 0, 600)) } : { count: 0, samples: [] },
    cutsPerMinute: r2(wmean(items.map((x) => [x.a.editing.cutsPerMinute, dur(x)]))), editingPace: X.paceOf(st?.median), rhythmVariation: st?.cv ?? null,
    transitionPreferences, transitionDuration: r3(X.clamp(wmean(items.map((x) => [x.a.editing.transitionSec, (x.a.editing.boundaries || []).filter((b) => b.kind === 'gradual').length])) ?? 0, 0, 3)),
    cameraMovement: {
      staticShare: cs('staticShare'), zoomShare: cs('zoomShare'), panShare: cs('panShare'), kenBurnsShare: cs('kenBurnsShare'), otherShare: cs('otherShare'),
      zoomDirection: mode(items.map((x) => x.a.camera.zoomDirection).filter((d) => d !== 'none')) || 'none', panDirection: mode(items.map((x) => x.a.camera.panDirection).filter((d) => d !== 'none')) || 'none',
      intensity: r3(X.clamp(wmean(items.map((x) => [x.a.camera.intensity, dur(x)])) ?? 0)), zoomRate: r3(wmean(cam.map(([c, w]) => [c.zoomRate, w]))),
    },
  };
  // ---- visual ----
  const merged = [];
  const totalDur = items.reduce((s, x) => s + dur(x), 0);
  for (const x of items) for (const p of x.a.visual.palette) {
    const w = (p.share * dur(x)) / totalDur, m = merged.find((q) => X.deltaE(q.lab, p.lab) < 12);
    if (m) { const s = m.share + w; m.lab = m.lab.map((v, i) => (v * m.share + p.lab[i] * w) / s); m.share = s; } else merged.push({ lab: [...p.lab], share: w });
  }
  const colorPalette = merged.sort((a, b) => b.share - a.share).slice(0, 8).map((p) => ({ hex: hexOfLab(p.lab), share: r3(p.share) }));
  const bgs = items.map((x) => x.a.visual.background);
  const bgLab = [0, 1, 2].map((i) => wmean(items.map((x, k) => [bgs[k].lab[i], dur(x)])));
  const bgSpread = Math.max(0, ...bgs.map((b) => X.deltaE(b.lab, bgLab)));
  const bgHex = bgSpread < 15 ? hexOfLab(bgLab) : bgs[0].hex; // very different backgrounds: the first reference's
  const theme = lab(bgHex)[0] >= 55 ? 'light' : 'dark';
  const lay = (k) => r3(wmean(items.map((x) => [x.a.visual.layout[k], dur(x)])) ?? 0);
  const caps = items.map((x) => x.a.text?.caption).filter(Boolean);
  const titles = items.map((x) => x.a.text?.title).filter(Boolean);
  const visual = {
    colorPalette, theme, background: { hex: bgHex, type: mode(bgs.map((b) => b.type)) },
    composition: {
      subjectPlacement: mode(items.map((x) => x.a.visual.subject?.placement)), textPlacement: caps.length ? mode(caps.map((c) => c.position)) : titles.length ? mode(titles.map((t) => t.position)) : null,
      imageTextBalance: r3(wmean(items.map((x) => [x.a.visual.imageTextBalance, dur(x)]))), contrast: r3(wmean(items.map((x) => [x.a.visual.contrast, dur(x)]))),
      brightness: r3(wmean(items.map((x) => [x.a.visual.brightness, dur(x)]))), saturation: r3(wmean(items.map((x) => [x.a.visual.saturation, dur(x)]))),
    },
    mediaPreference: { fullscreen: lay('full'), card: lay('card'), text: lay('flat') },
    visualDensity: (() => { const s = X.clamp(wmean(items.map((x) => [x.a.visual.density.score, dur(x)])) ?? 0); return { level: s < 0.3 ? 'low' : s < 0.6 ? 'medium' : 'high', score: r3(s), elements: r2(wmean(items.map((x) => [x.a.visual.density.elements, dur(x)]))) }; })(),
  };
  // ---- typography ----
  const medHex = (hs) => { const l = hs.filter(Boolean).map(lab); return l.length ? hexOfLab([0, 1, 2].map((i) => X.median(l.map((v) => v[i])))) : null; };
  const wordsPerSec = X.median(items.map((x) => x.a.audio?.speechRate?.wordsPerSec).filter((v) => v > 0));
  const capSec = X.median(caps.map((c) => c.captionSec).filter((v) => v > 0));
  const captionStyle = caps.length ? {
    style: mode(caps.map((c) => c.style)), position: mode(caps.map((c) => c.position)), size: r3(X.median(caps.map((c) => c.size))), weight: Math.round(X.median(caps.map((c) => c.weight)) / 100) * 100,
    textColor: medHex(caps.map((c) => c.textColor)), highlightColor: medHex(caps.map((c) => c.highlightColor)), outline: caps.filter((c) => c.outline).length * 2 >= caps.length,
    boxed: caps.filter((c) => c.boxed).length * 2 >= caps.length, boxColor: medHex(caps.map((c) => c.boxColor)), highlight: caps.some((c) => c.highlight || c.perWordHighlight),
    lines: Math.max(1, Math.min(4, Math.round(X.median(caps.map((c) => c.lines))))), captionSec: r2(capSec),
    wordsPerCaption: wordsPerSec && capSec ? r2(wordsPerSec * capSec) : null, readingSpeed: wordsPerSec ? r2(wordsPerSec) : null,
    animation: caps.some((c) => c.animated) ? 'animated' : caps.some((c) => c.animated === false) ? 'static' : null, align: mode(caps.map((c) => c.align)), presence: r3(X.mean(caps.map((c) => c.presence))),
  } : null;
  const titleStyle = titles.length ? { size: r3(X.median(titles.map((t) => t.size))), weight: Math.round(X.median(titles.map((t) => t.weight)) / 100) * 100, color: medHex(titles.map((t) => t.textColor)), position: mode(titles.map((t) => t.position)), boxed: titles.filter((t) => t.boxed).length * 2 >= titles.length, boxColor: medHex(titles.map((t) => t.boxColor)), animation: null } : null;
  const typography = { fontFamily: null, titleFont: null, fontWeight: captionStyle?.weight ?? titleStyle?.weight ?? null, titleStyle, captionStyle };
  visual.roles = deriveRoles({ palette: colorPalette, bg: bgHex, theme, textColor: captionStyle?.textColor, highlightColor: captionStyle?.highlightColor });
  // ---- audio ----
  const au = items.map((x) => [x.a.audio, dur(x)]).filter(([a]) => a);
  const am = (f) => wmean(au.map(([a, w]) => [f(a), w]));
  const audio = au.length ? {
    voiceLevel: r2(am((a) => a.voiceDb)), musicLevel: r2(am((a) => a.musicDb)), musicToVoiceDb: r2(am((a) => a.musicToVoiceDb)), hasMusic: au.filter(([a]) => a.hasMusic).length * 2 >= au.length,
    soundEffectFrequency: r2(am((a) => a.sfx.perMinute)), integratedLufs: r2(am((a) => a.integratedLufs)),
    audioStyle: {
      silenceShare: r3(am((a) => a.silence.share)), silencePerMinute: r2(am((a) => a.silence.perMinute)), beatBpm: r2(am((a) => a.beat.bpm)), beatStrength: r3(am((a) => a.beat.strength)),
      wordsPerSec: r2(am((a) => a.speechRate?.wordsPerSec)), fadeIn: r2(am((a) => a.fadeIn)), fadeOut: r2(am((a) => a.fadeOut)), sfxAtCuts: r3(am((a) => a.sfx.atCuts)),
    },
  } : null;
  // ---- confidence (0–1): sample size × agreement between references × how reliable the measurement is ----
  const medians = items.map((x) => x.a.editing.stats?.median).filter((v) => v > 0);
  const agree = medians.length > 1 ? X.clamp(1 - X.std(medians) / X.mean(medians)) : 0.85;
  const bounds = items.reduce((s, x) => s + (x.a.editing.boundaries?.length || 0), 0);
  const camShots = items.reduce((s, x) => s + (x.a.camera.analyzedShots || 0), 0);
  const sparse = items.reduce((s, x) => s + (x.a.sampling?.sparse || 0), 0);
  const confidence = {
    editing: r2(X.clamp(Math.min(1, shots.length / 25) * agree)), transitions: r2(X.clamp(Math.min(1, bounds / 15) * 0.85)), camera: r2(X.clamp(Math.min(1, camShots / 15) * 0.7)),
    visual: r2(X.clamp(Math.min(1, sparse / 30) * (bgSpread < 15 ? 0.85 : 0.5))), typography: r2(caps.length || titles.length ? 0.45 : 0.15),
    captions: r2(caps.length ? 0.5 * Math.min(1, X.mean(caps.map((c) => c.presence)) * 2) : 0.1), audio: au.length ? r2(X.clamp(0.6 * Math.min(1, am((a) => a.speechShare) * 2.5))) : null,
  };
  return { editing, visual, typography, audio, confidence };
}

// ---------- storage ----------
const file = (id) => path.join(PROFILES_DIR, `${id}.json`);
export function getProfile(id) {
  if (!ID.test(String(id || ''))) return null;
  try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch { return null; }
}
// every save path (create, edit, rebuild, duplicate, import) keeps only valid manual paths — a profile imported
// before the rule existed stays editable instead of failing validation
function save(p) { p.manual = cleanManual(p.manual); assertValid(p); writeFileAtomic(file(p.id), JSON.stringify(p, null, 1)); return p; }
export function listProfiles() {
  if (!fs.existsSync(PROFILES_DIR)) return [];
  return fs.readdirSync(PROFILES_DIR).filter((f) => /^[a-f0-9]{12}\.json$/.test(f)).map((f) => getProfile(f.slice(0, 12))).filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
/** List view: enough for the style library cards. */
export const summary = (p) => ({
  id: p.id, name: p.name, description: p.description || '', status: p.status || 'ready', references: p.references.length, createdAt: p.createdAt, updatedAt: p.updatedAt,
  palette: p.visual.colorPalette.slice(0, 6).map((c) => c.hex), roles: p.visual.roles, pace: p.editing.editingPace, medianShot: p.editing.medianShotDuration,
  transition: p.editing.transitionPreferences[0]?.type || null, captionStyle: p.typography.captionStyle?.style || null, manual: p.manual.length, thumbRef: p.references.find((r) => !r.external && R.getRef(r.id)?.thumb)?.id || null,
});

function analysesFor(refIds) {
  if (!Array.isArray(refIds) || !refIds.length) throw err(400, 'اختار فيديو مرجعي واحد على الأقل');
  const ids = [...new Set(refIds.map(String))].slice(0, 50);
  const missing = [], pending = [], items = [];
  for (const id of ids) {
    const ref = R.getRef(id);
    if (!ref) { missing.push(id); continue; }
    const a = getAnalysis(id);
    if (!a) { pending.push(ref.name); continue; }
    items.push({ ref, a });
  }
  if (missing.length) throw err(404, `references not found: ${missing.join(', ')}`);
  if (pending.length) throw err(409, `لسه ما اتحللش: ${pending.join('، ')}`, { pending });
  return items;
}
const refEntry = ({ ref, a }) => ({ id: ref.id, name: ref.name, duration: X.round(ref.duration, 2), aspect: a.source.aspect });
const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

export function createProfile({ name, description = '', refIds }) {
  const items = analysesFor(refIds);
  const now = new Date().toISOString();
  const p = {
    id: crypto.randomBytes(6).toString('hex'), name: cleanText(name, 80) || `أسلوب ${new Date().toLocaleDateString('ar-EG')}`, description: cleanText(description, 600), version: 1, status: 'ready',
    references: items.map(refEntry), ...aggregate(items), manual: [], analyzer: { version: ANALYZER_VERSION, refs: items.length }, createdAt: now, updatedAt: now,
  };
  return save(p);
}

// ---------- editing by hand ----------
const EDITABLE = ['visual', 'editing', 'typography', 'audio'];
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function leafPaths(o, pre = '') { const out = []; for (const [k, v] of Object.entries(o)) { const p = pre ? `${pre}.${k}` : k; if (isObj(v) && Object.keys(v).length) out.push(...leafPaths(v, p)); else out.push(p); } return out; }
function deepMerge(base, patch) {
  if (!isObj(patch)) return patch;
  const out = isObj(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) out[k] = isObj(v) && isObj(base?.[k]) ? deepMerge(base[k], v) : v;
  return out;
}
/** Manual-override paths are measurement fields only (never references, ids, dates, analyzer…). */
const MANUAL_PATH = /^(visual|editing|typography|audio)([.][A-Za-z0-9_]+)*$/;
const cleanManual = (m) => (Array.isArray(m) ? [...new Set(m.filter((x) => typeof x === 'string' && x.length <= 80 && MANUAL_PATH.test(x)))].slice(0, 200) : []);
const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
function setPath(o, p, v) { const ks = p.split('.'); let x = o; for (const k of ks.slice(0, -1)) { if (!isObj(x[k])) x[k] = {}; x = x[k]; } x[ks[ks.length - 1]] = v; }

/** Applies a partial profile (any measured value, name, description). Corrected paths are remembered in `manual`. */
export function updateProfile(id, patch = {}) {
  const p = getProfile(id);
  if (!p) throw err(404, 'style profile not found');
  if (!isObj(patch)) throw err(400, 'patch must be an object');
  const next = structuredClone(p);
  if (patch.name !== undefined) next.name = cleanText(patch.name, 80) || p.name;
  if (patch.description !== undefined) next.description = cleanText(patch.description, 600);
  const touched = [];
  for (const k of EDITABLE) {
    if (patch[k] === undefined) continue;
    if (k === 'audio' && patch.audio === null) { next.audio = null; touched.push('audio'); continue; }
    if (!isObj(patch[k])) throw err(400, `${k} must be an object`);
    next[k] = deepMerge(p[k] || {}, patch[k]);
    touched.push(...leafPaths(patch[k], k));
  }
  // transition preferences edited by hand: shares are normalised to sum 1
  if (patch.editing?.transitionPreferences) {
    const tp = (Array.isArray(next.editing.transitionPreferences) ? next.editing.transitionPreferences : []).filter((t) => TRANSITIONS.includes(t?.type) && Number(t.share) > 0);
    const s = tp.reduce((a, t) => a + Number(t.share), 0);
    next.editing.transitionPreferences = s ? tp.map((t) => ({ type: t.type, share: r3(Number(t.share) / s) })).sort((a, b) => b.share - a.share) : [];
  }
  // colours edited by hand keep the derived roles consistent unless the roles themselves were edited
  if ((patch.typography?.captionStyle?.textColor || patch.typography?.captionStyle?.highlightColor || patch.visual?.background?.hex || patch.visual?.theme) && !patch.visual?.roles) {
    const keep = Object.fromEntries((p.manual || []).filter((m) => m.startsWith('visual.roles.')).map((m) => [m.slice(13), getPath(p, m)]));
    try { next.visual.roles = { ...deriveRoles({ palette: next.visual.colorPalette, bg: next.visual.background?.hex, theme: next.visual.theme, textColor: next.typography.captionStyle?.textColor, highlightColor: next.typography.captionStyle?.highlightColor }), ...keep }; }
    catch { /* an invalid colour is reported by the schema check below */ }
  }
  if (touched.length) next.manual = [...new Set([...(p.manual || []), ...touched.filter((t) => !t.startsWith('editing.transitionPreferences.'))])].slice(0, 200);
  next.updatedAt = new Date().toISOString();
  return save(next);
}

/** Re-measures from the references (e.g. after adding one), keeping every value corrected by hand. */
export function rebuildProfile(id, { refIds } = {}) {
  const p = getProfile(id);
  if (!p) throw err(404, 'style profile not found');
  const ids = Array.isArray(refIds) ? refIds : p.references.filter((r) => !r.external).map((r) => r.id);
  const items = analysesFor(ids);
  const fresh = { ...p, references: items.map(refEntry), ...aggregate(items), analyzer: { version: ANALYZER_VERSION, refs: items.length }, updatedAt: new Date().toISOString() };
  for (const m of cleanManual(p.manual)) { const v = getPath(p, m); if (v !== undefined) setPath(fresh, m, structuredClone(v)); } // measured fields only
  return save(fresh);
}

export function duplicateProfile(id, { name } = {}) {
  const p = getProfile(id);
  if (!p) throw err(404, 'style profile not found');
  const now = new Date().toISOString();
  return save({ ...structuredClone(p), id: crypto.randomBytes(6).toString('hex'), name: cleanText(name, 80) || `${p.name} (نسخة)`.slice(0, 80), createdAt: now, updatedAt: now });
}

export function deleteProfile(id) {
  if (!getProfile(id)) throw err(404, 'style profile not found');
  fs.rmSync(file(id), { force: true });
}

/** Portable JSON: the profile only (reference VIDEOS are never exported — just their names and lengths). */
export function exportProfile(id) {
  const p = getProfile(id);
  if (!p) throw err(404, 'style profile not found');
  return { kind: EXPORT_KIND, exportedAt: new Date().toISOString(), profile: p };
}

/** Imports an exported profile under a new id. References not on this machine are kept as names only (external). */
export function importProfile(body) {
  const src = body?.kind === EXPORT_KIND ? body.profile : body?.profile || body;
  if (!isObj(src)) throw err(400, 'not a style profile file');
  const now = new Date().toISOString();
  const p = {
    ...structuredClone(src), id: crypto.randomBytes(6).toString('hex'), createdAt: now, updatedAt: now,
    name: cleanText(src.name, 80), references: Array.isArray(src.references) ? src.references.slice(0, 50).map((r) => (isObj(r) ? { ...r, external: !R.getRef(r.id) } : r)) : [],
    manual: cleanManual(src.manual),
  };
  return save(p);
}
