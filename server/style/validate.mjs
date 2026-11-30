// Channel Style Learning — Phase 7: Style Consistency Validator.
// Compares a project (its storyboard, its renderer settings and — when rendered — the MP4 itself, measured by the
// same analyzer that reads reference videos) against the style the user selected: the profile at the chosen
// intensity, i.e. the plan stored on the project (p.style.plan; server/style/apply.mjs).
//
// Every score is a measurable comparison, 0–100:
//   measured  — computed from the storyboard timings the renderer uses, or from the rendered MP4
//   config    — the renderer's settings compared with the plan (exact by construction unless something overrode them)
//   estimate  — a proxy (item counts for visual density, the camera-motion setting): labelled as such
// A metric the profile has no measurement for is null ("missing") and left out of its group — never guessed.
// Nothing here regenerates anything: the report lists the inconsistencies and the actions the user can take.
import * as X from './features.mjs';
import { ITEM_RANGE } from '../storyboard.mjs';
import { effectiveEdit } from '../edit.mjs';
import { typographyFor } from '../fonts.mjs';

export const REPORT_VERSION = 1;
const lab = (h) => X.rgbToLab(X.fromHex(h));
const pct = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(X.clamp(x) * 100));
const mean = (a) => { const v = a.filter((x) => x != null && Number.isFinite(x)); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

/** Scene durations (s) exactly as rendered: a scene runs from its start word to the next scene's start word. */
export function sceneDurations(p) {
  const sc = p.storyboard.scenes, W = p.words;
  const full = Math.max(p.voice?.duration || 0, (W[W.length - 1]?.end || 0) + 0.3);
  return sc.map((s, i) => (i + 1 < sc.length ? W[sc[i + 1].at].start : full) - (i === 0 ? 0 : W[s.at].start));
}

// ---------------------------------------------------------------------------------------------------------------
// metrics: each returns { score: 0–1 | null, basis, actual, target, note?, scenes?: [k] (inconsistent scenes) }
// ---------------------------------------------------------------------------------------------------------------

/** Editing rhythm — scene length vs the plan's seconds-per-scene: median ratio (log scale) + share of scenes in range. */
function shotDuration(p, plan) {
  const d = sceneDurations(p), t = plan.storyboard.secondsPerScene;
  const m = median(d);
  const medianScore = X.clamp(1 - Math.abs(Math.log(m / t)) / Math.log(2)); // 0 when off by ×2
  const lo = Math.max(1.2, t / 1.8), hi = t * 1.8;
  const out = d.map((x, k) => (x < lo - 0.05 || x > hi + 0.05 ? k : -1)).filter((k) => k >= 0 && k < d.length - 1); // the last scene also holds the tail
  const inRange = 1 - out.length / Math.max(1, d.length - 1);
  return {
    score: 0.6 * medianScore + 0.4 * inRange, basis: 'measured',
    actual: { medianSec: +m.toFixed(2), scenes: d.length, inRangeShare: +inRange.toFixed(2) }, target: { medianSec: t, rangeSec: [+lo.toFixed(2), +hi.toFixed(2)] },
    note: plan.storyboard.cappedRhythm ? 'the channel cuts faster than 2.2 s per shot; the plan is capped there (storyboards merge shorter scenes)' : undefined,
    scenes: out,
  };
}

/** Transition distribution — 1 − total-variation distance between the storyboard's transitions and the plan's mix. */
function transitionMix(p, plan, E) {
  const sc = p.storyboard.scenes.slice(1);
  if (!sc.length) return { score: null, basis: 'measured', actual: {}, target: plan.storyboard.transitions, note: 'one scene: no transitions' };
  const used = sc.map((s) => s.transition || E.transition || 'push');
  const got = {}; for (const t of used) got[t] = (got[t] || 0) + 1 / used.length;
  const want = plan.storyboard.transitions;
  const keys = new Set([...Object.keys(got), ...Object.keys(want)]);
  const tvd = [...keys].reduce((s, k) => s + Math.abs((got[k] || 0) - (want[k] || 0)), 0) / 2;
  // a scene is inconsistent when its transition is (almost) absent from the plan's mix
  const scenes = used.map((t, i) => ((want[t] || 0) < 0.05 ? i + 1 : -1)).filter((k) => k > 0);
  return { score: 1 - tvd, basis: 'measured', actual: Object.fromEntries(Object.entries(got).map(([k, v]) => [k, +v.toFixed(3)])), target: want, scenes };
}

/** Typography — the renderer's effective type settings vs the plan. Values the user changed by hand are listed, not scored. */
function typographyMatch(p, plan, E) {
  const want = { ...plan.render.typography, captionSize: plan.render.captionSize?.[E.export.aspect] ?? null };
  const have = typographyFor(p.edit || {});
  const owned = new Set(p.edit?.style?.owned || []);
  const fields = Object.entries(want).filter(([, v]) => v != null);
  if (!fields.length) return { score: null, basis: 'config', actual: {}, target: {}, note: 'the profile has no typography measurement', missing: true };
  const user = [], diff = [];
  let ok = 0, n = 0;
  for (const [k, v] of fields) {
    const same = String(have[k]).toLowerCase() === String(v).toLowerCase();
    if (!same && !owned.has(`typography.${k}`)) { user.push({ field: k, value: have[k], style: v }); continue; } // set by the user
    n++; if (same) ok++; else diff.push({ field: k, value: have[k], style: v });
  }
  return { score: n ? ok / n : null, basis: 'config', actual: Object.fromEntries(fields.map(([k]) => [k, have[k]])), target: want, userChanged: user, differs: diff, note: n ? undefined : 'every style typography value was changed by hand' };
}

/** Caption style — in the rendered MP4 (analyzer's caption detector) vs the profile: presence, position, style. */
function captionMatch(profile, A) {
  const cs = profile?.typography?.captionStyle;
  if (!profile) return { score: null, basis: 'measured', note: 'the profile was deleted: no caption measurement to compare with', missing: true };
  if (!A) return { score: null, basis: 'measured', note: 'not rendered yet: captions are compared on the MP4' };
  const c = A.text?.caption || null;
  const wantCaps = (cs?.presence ?? 0) > 0.3, hasCaps = (c?.presence ?? 0) > 0.3;
  const parts = [wantCaps === hasCaps ? 1 : 0];
  if (wantCaps && hasCaps) {
    if (cs.position && c.position) parts.push(cs.position === c.position ? 1 : 0.5);
    if (cs.style && c.style) parts.push(cs.style === c.style ? 1 : 0.4);
    if (cs.lines && c.lines) parts.push(X.clamp(1 - Math.abs(cs.lines - c.lines) / 2));
  }
  return { score: mean(parts), basis: 'measured', actual: c ? { presence: c.presence, position: c.position, style: c.style ?? null, lines: c.lines } : { presence: 0 }, target: cs ? { presence: cs.presence, position: cs.position, style: cs.style, lines: cs.lines } : { presence: 0 } };
}

/**
 * Colour — rendered: every plan role colour (bg, card, text, accent) is looked up in the MP4's measured palette
 * (ΔE to the nearest colour; 0 at ΔE ≥ 30) and the measured background is compared with the plan's (edges are
 * vignetted, so ΔE ≤ 12 counts as exact). Not rendered: the renderer's palette vs the plan (config).
 */
function colorMatch(p, plan, A, rdTheme) {
  const roles = ['bg', 'card', 'text', 'accent'].filter((k) => plan.render.palette[k]);
  if (!A) {
    const same = roles.filter((k) => (rdTheme?.colors?.[k] || '').toUpperCase() === plan.render.palette[k].toUpperCase()).length;
    return { score: same / roles.length, basis: 'config', actual: Object.fromEntries(roles.map((k) => [k, rdTheme?.colors?.[k]])), target: Object.fromEntries(roles.map((k) => [k, plan.render.palette[k]])), note: 'not rendered yet: the renderer palette is compared, not pixels' };
  }
  const pal = (A.visual?.palette || []).map((c) => c.lab || lab(c.hex));
  const near = (h) => Math.min(...pal.map((q) => X.deltaE(lab(h), q)));
  const found = Object.fromEntries(roles.map((k) => [k, +near(plan.render.palette[k]).toFixed(1)]));
  const coverage = mean(roles.map((k) => X.clamp(1 - Math.max(0, found[k] - 6) / 24)));
  const bgDE = A.visual?.background?.lab ? X.deltaE(A.visual.background.lab, lab(plan.render.palette.bg)) : null;
  const bgScore = bgDE == null ? null : X.clamp(1 - Math.max(0, bgDE - 12) / 25);
  return { score: mean([coverage, bgScore]), basis: 'measured', actual: { background: A.visual?.background?.hex, nearestDeltaE: found }, target: Object.fromEntries(roles.map((k) => [k, plan.render.palette[k]])), backgroundDeltaE: bgDE == null ? null : +bgDE.toFixed(1) };
}

/** Visual density (estimate) — item counts per scene vs the plan's density level. */
function densityMatch(p, plan) {
  const lvl = plan.storyboard.density;
  const sc = p.storyboard.scenes.map((s, k) => ({ s, k })).filter(({ s }) => ITEM_RANGE[s.template] && ITEM_RANGE[s.template][1] > ITEM_RANGE[s.template][0]);
  if (!sc.length) return { score: null, basis: 'estimate', note: 'no scene template with a variable item count' };
  const fits = ({ s }) => { const [lo, hi] = ITEM_RANGE[s.template], n = s.items.length; return lvl === 'low' ? n <= lo + 1 : lvl === 'high' ? n >= hi - 1 : true; };
  const bad = sc.filter((x) => !fits(x)).map((x) => x.k);
  return { score: 1 - bad.length / sc.length, basis: 'estimate', actual: { itemsPerScene: +mean(sc.map(({ s }) => s.items.length)).toFixed(2) }, target: { level: lvl }, scenes: bad, note: 'proxy: number of items per scene' };
}

/** Camera movement (estimate) — the renderer's motion strength vs the plan (the push/Ken Burns is drawn from it). */
function cameraMatch(p, plan) {
  const m = p.edit?.style?.motion;
  if (m == null) return { score: null, basis: 'estimate', note: 'no motion setting on the project' };
  return { score: X.clamp(1 - Math.abs(m - plan.render.motion) / Math.max(0.5, plan.render.motion)), basis: 'estimate', actual: { motion: m }, target: { motion: plan.render.motion }, note: 'the camera setting is compared; card scenes move too little to measure in pixels' };
}

/**
 * Audio balance — rendered: music presence and music-to-voice level measured in the MP4 vs the profile.
 * Not rendered: the project's music / effect levels vs the plan (config).
 */
function audioMatch(p, plan, profile, A, E) {
  const P = profile?.audio;
  if (!A) {
    const parts = [X.clamp(1 - Math.abs((E.audio.sfxVolume ?? 0.6) - plan.render.sfxVolume) / 0.5)];
    if (E.audio.music) parts.push(X.clamp(1 - Math.abs(E.audio.music.volume - plan.render.musicVolume) / 0.4));
    return { score: mean(parts), basis: 'config', actual: { sfxVolume: E.audio.sfxVolume, musicVolume: E.audio.music?.volume ?? null }, target: { sfxVolume: plan.render.sfxVolume, musicVolume: plan.render.musicVolume }, note: 'not rendered yet: levels compared, not sound' };
  }
  if (!P) return { score: null, basis: 'measured', note: profile ? 'the profile has no audio measurement' : 'the profile was deleted: no audio measurement to compare with', missing: true };
  const a = A.audio;
  if (!a) return { score: 0, basis: 'measured', actual: { hasAudio: false }, target: { hasMusic: P.hasMusic }, note: 'the render has no measurable audio' };
  const parts = [a.hasMusic === P.hasMusic ? 1 : 0];
  if (a.hasMusic && P.hasMusic && a.musicToVoiceDb != null && P.musicToVoiceDb != null) parts.push(X.clamp(1 - Math.abs(a.musicToVoiceDb - P.musicToVoiceDb) / 12));
  return {
    score: mean(parts), basis: 'measured', actual: { hasMusic: a.hasMusic, musicToVoiceDb: a.musicToVoiceDb }, target: { hasMusic: P.hasMusic, musicToVoiceDb: P.musicToVoiceDb },
    missingMusic: P.hasMusic && !a.hasMusic && !E.audio.music,
  };
}

const LABELS = {
  shotDuration: 'Shot duration', transitions: 'Transition mix', typography: 'Typography', captions: 'Caption style',
  color: 'Colour', density: 'Visual density', camera: 'Camera movement', audio: 'Audio balance',
};
const GROUPS = { visual: ['color', 'density', 'camera'], typography: ['typography', 'captions'], editing: ['shotDuration', 'transitions'], audio: ['audio'] };
const GROUP_LABELS = { visual: 'Visual consistency', typography: 'Typography consistency', editing: 'Editing rhythm', audio: 'Audio consistency' };

/**
 * The report. A: the analyzer's result on the rendered MP4 (null = storyboard/config only). rdTheme: the renderer's
 * theme (renderData().theme) for the unrendered colour check.
 */
export function buildReport({ p, plan, profile, A = null, rdTheme = null }) {
  const E = effectiveEdit(p.edit || {});
  const M = {
    shotDuration: shotDuration(p, plan), transitions: transitionMix(p, plan, E), typography: typographyMatch(p, plan, E), captions: captionMatch(profile, A),
    color: colorMatch(p, plan, A, rdTheme), density: densityMatch(p, plan), camera: cameraMatch(p, plan), audio: audioMatch(p, plan, profile, A, E),
  };
  const metrics = Object.fromEntries(Object.entries(M).map(([k, m]) => [k, { id: k, label: LABELS[k], ...m, score: pct(m.score) }]));
  const groups = Object.fromEntries(Object.entries(GROUPS).map(([g, ks]) => {
    const ms = ks.map((k) => metrics[k]).filter((m) => m.score != null);
    return [g, { id: g, label: GROUP_LABELS[g], score: ms.length ? Math.round(mean(ms.map((m) => m.score))) : null, estimate: ms.length > 0 && ms.every((m) => m.basis === 'estimate'), metrics: ks }];
  }));
  const gs = Object.values(groups).filter((g) => g.score != null);
  // ---- inconsistencies, each with the actions that address it (never applied automatically) ----
  const issues = [];
  const sc = (ks) => [...new Set(ks)].sort((a, b) => a - b);
  if (M.shotDuration.scenes?.length) issues.push({ metric: 'shotDuration', scenes: sc(M.shotDuration.scenes), message: `${M.shotDuration.scenes.length} scene(s) outside ${M.shotDuration.target.rangeSec[0]}–${M.shotDuration.target.rangeSec[1]} s`, actions: ['regenerate', 'intensity'] });
  if (M.transitions.scenes?.length) issues.push({ metric: 'transitions', scenes: sc(M.transitions.scenes), message: 'transitions the style (almost) never uses', actions: ['regenerate', 'restyle'] });
  if (M.density.scenes?.length) issues.push({ metric: 'density', scenes: sc(M.density.scenes), message: `item count does not fit a ${M.density.target.level}-density channel (estimate)`, actions: ['regenerate'] });
  if (M.typography.differs?.length) issues.push({ metric: 'typography', message: `differs from the style: ${M.typography.differs.map((d) => d.field).join(', ')}`, actions: ['restyle'] });
  if (M.typography.userChanged?.length) issues.push({ metric: 'typography', info: true, message: `changed by you (kept): ${M.typography.userChanged.map((d) => d.field).join(', ')}`, actions: [] });
  if (M.audio.missingMusic) issues.push({ metric: 'audio', message: 'the channel uses background music; this video has none', actions: ['music'] });
  for (const [k, m] of Object.entries(metrics)) if (m.missing) issues.push({ metric: k, info: true, message: m.note, actions: [] });
  for (const [k, m] of Object.entries(metrics)) if (m.score != null && m.score < 60 && !issues.some((i) => i.metric === k && !i.info)) issues.push({ metric: k, message: `${m.label} ${m.score}%`, actions: ['intensity'] });
  return {
    version: REPORT_VERSION, at: new Date().toISOString(), profileId: plan.profileId, profileName: plan.profileName, intensity: plan.intensity, profileDeleted: !profile,
    rendered: !!A, overall: gs.length ? Math.round(mean(gs.map((g) => g.score))) : null, groups, metrics, issues,
    actions: { regenerate: 'POST /api/projects/:id/scenes/:k/regenerate', intensity: 'PUT /api/projects/:id/style { profileId, intensity }', restyle: 'PUT /api/projects/:id/style { profileId, intensity }', accept: 'POST /api/projects/:id/style/accept', music: 'editor → audio → music' },
  };
}

/** The part of an MP4 analysis the report needs (kept on the project; the full analysis is not stored). */
export const analysisDigest = (a) => ({
  text: { caption: a.text?.caption ? { presence: a.text.caption.presence, position: a.text.caption.position, style: a.text.caption.style ?? null, lines: a.text.caption.lines } : null },
  visual: { palette: (a.visual?.palette || []).map((c) => ({ hex: c.hex, lab: c.lab, share: c.share })), background: a.visual?.background ? { hex: a.visual.background.hex, lab: a.visual.background.lab } : null },
  audio: a.audio ? { hasMusic: a.audio.hasMusic, musicToVoiceDb: a.audio.musicToVoiceDb } : null,
  editing: { cutsPerMinute: a.editing?.cutsPerMinute ?? null },
});
