// Applying a Channel Style Profile to a project. A profile + an intensity (subtle / balanced / strong) becomes a
// PLAN of concrete parameters the existing pipeline already understands:
//   storyboard: seconds per scene, template mix, density, transitions per scene, title animation (LLM constraints)
//   renderer:   palette, caption style/size/colours, font, transition length, camera motion, audio levels
// Intensity w ∈ {0.35, 0.7, 1} blends every value between the app's default and the profile's measurement.
// The plan is stored on the project (p.style) so a later edit of the profile never changes a video silently.
import { THEMES } from '../settings.mjs';
import { allFamilies } from '../fonts.mjs';
import { TEMPLATES, SCENE_TRANSITIONS, TITLE_ANIMS, ITEM_RANGE } from '../storyboard.mjs';
import * as X from './features.mjs';

export const INTENSITIES = { subtle: 0.35, balanced: 0.7, strong: 1 };
export const DEFAULTS = { secondsPerScene: 3.2, transition: 'push', transitionSec: 0.42, motion: 1, musicVolume: 0.25, sfxVolume: 0.6, captionSize: 52, captionStyle: 'boxed' };
const DIAGRAMS = TEMPLATES.filter((t) => t !== 'photo' && t !== 'type');
const lerp = (a, b, k) => a + (b - a) * k;
const lab = (h) => X.rgbToLab(X.fromHex(h));
/** Colour blend in Lab (perceptually even). */
const mixHex = (a, b, k) => X.hex(X.labToRgb(lab(a).map((v, i) => lerp(v, lab(b)[i], k))));
/** Design height of the renderer's layout per aspect (server/edit.mjs layoutFor): caption sizes are in these units. */
const DESIGN_H = { '9:16': 1280, '1:1': 720, '16:9': 720, '4:5': 900 };

const BG_MAX_CHROMA = 22, BG_DARK_MAX_L = 22, BG_LIGHT_MIN_L = 84;
/**
 * Readability guard on a style palette. A measured background can be the colour of the channel's footage (a green
 * field, a saturated test card) rather than a design background; behind diagrams and captions that is unreadable.
 * The background is kept on its theme's side (dark ≤ L 22, light ≥ L 84) with limited saturation (it keeps its
 * hue); cards follow it unless they are already a calm surface near it; text, secondary text and the accent keep a
 * minimum lightness distance to it (Lab L: text ≥ 55, secondary ≥ 35, accent ≥ 20).
 */
export function readablePalette(pal, theme) {
  const out = { ...pal }, paper = theme === 'paper', base = THEMES[theme] || THEMES.dark;
  const [L0, a0, b0] = lab(out.bg);
  const k = Math.hypot(a0, b0) > BG_MAX_CHROMA ? BG_MAX_CHROMA / Math.hypot(a0, b0) : 1;
  const L = paper ? Math.max(L0, BG_LIGHT_MIN_L) : Math.min(L0, BG_DARK_MAX_L), A = a0 * k, B = b0 * k;
  out.bg = X.hex(X.labToRgb([L, A, B]));
  for (const [key, dl] of [['card', paper ? -4 : 7], ['elev', paper ? -9 : 13]]) {
    const c = lab(out[key]);
    if (Math.abs(c[0] - (L + dl)) > 12 || X.chroma(c) > BG_MAX_CHROMA + 8) out[key] = X.hex(X.labToRgb([X.clamp(L + dl, 0, 100), A, B]));
  }
  const far = (h, min) => Math.abs(lab(h)[0] - L) >= min;
  if (!far(out.text, 55)) out.text = base.text;
  if (!far(out.sec, 35)) out.sec = mixHex(out.text, out.bg, 0.45);
  if (!far(out.accent, 20)) { const c = lab(out.accent); out.accent = X.hex(X.labToRgb([X.clamp(paper ? L - 35 : L + 45, 0, 100), c[1], c[2]])); }
  return out;
}

/** The plan for one project. Pure: same profile + intensity → same plan. */
export function stylePlan(profile, intensity = 'balanced') {
  const w = INTENSITIES[intensity] ?? INTENSITIES.balanced;
  const E = profile.editing, V = profile.visual, T = profile.typography, A = profile.audio;
  // ---- rhythm: the storyboard repair merges scenes under 1.2 s, and scenes start on word onsets (uneven), so the
  // plan aims at ≥ 1.6 s on average — faster channels are capped there (reported as cappedRhythm) ----
  const median = X.clamp(E.medianShotDuration ?? DEFAULTS.secondsPerScene, 2.2, 9);
  const secondsPerScene = +lerp(DEFAULTS.secondsPerScene, median, w).toFixed(2);
  const spread = E.shotDurationDistribution?.p25 && E.shotDurationDistribution?.p75 ? [E.shotDurationDistribution.p25, E.shotDurationDistribution.p75] : null;
  // ---- transitions: profile distribution blended with the default (push) ----
  const dist = Object.fromEntries(SCENE_TRANSITIONS.map((t) => [t, 0]));
  const prefs = (E.transitionPreferences || []).filter((t) => t.type in dist);
  for (const t of prefs) dist[t.type] += t.share * w;
  dist[DEFAULTS.transition] += prefs.length ? 1 - w : 1;
  const tot = Object.values(dist).reduce((a, b) => a + b, 0) || 1;
  const transitions = Object.fromEntries(Object.entries(dist).filter(([, v]) => v > 0.0001).map(([k, v]) => [k, +(v / tot).toFixed(3)]));
  const mainTransition = Object.entries(transitions).sort((a, b) => b[1] - a[1])[0]?.[0] || DEFAULTS.transition;
  const measuredTrans = E.transitionDuration > 0 ? X.clamp(E.transitionDuration, 0.15, 0.9) : DEFAULTS.transitionSec;
  const transitionSec = +lerp(DEFAULTS.transitionSec, measuredTrans, w).toFixed(3);
  // ---- camera: a still channel calms the Ken Burns / push, a moving one strengthens it ----
  const C = E.cameraMovement || {};
  const moving = (C.zoomShare || 0) + (C.panShare || 0);
  const target = moving >= 0.35 ? X.clamp((C.zoomRate || 0.03) / 0.02, 0.6, 2.5) : (C.staticShare ?? 0) >= 0.7 ? 0.2 : 1;
  const motion = +lerp(DEFAULTS.motion, target, w).toFixed(3);
  const panDir = C.panDirection === 'left' ? -1 : 1;
  // ---- template mix from how the channel shows things (full-screen footage / plain text / cards & diagrams) ----
  const mp = V.mediaPreference || { fullscreen: 0, card: 1, text: 0 };
  const capPresent = (T.captionStyle?.presence ?? 0) > 0.3;
  const want = { photo: X.clamp(mp.fullscreen ?? 0), type: X.clamp(capPresent ? (mp.text ?? 0) * 0.6 : (mp.text ?? 0)), diagram: 0 };
  want.diagram = Math.max(0, 1 - want.photo - want.type);
  const base = { photo: 0.15, type: 0.1, diagram: 0.75 }; // what the default prompt tends to produce
  const templateMix = Object.fromEntries(Object.keys(base).map((k) => [k, +lerp(base[k], want[k], w).toFixed(2)]));
  const density = V.visualDensity?.level || 'medium';
  // ---- palette ----
  const theme = V.theme === 'light' ? 'paper' : 'dark';
  const baseCol = THEMES[theme];
  const palette = readablePalette(Object.fromEntries(Object.keys(baseCol).map((k) => [k, V.roles?.[k] ? mixHex(baseCol[k], V.roles[k], w) : baseCol[k]])), theme);
  // ---- typography (renderer units); "subtle" keeps the app's caption style and only nudges sizes/colours ----
  const cs = T.captionStyle;
  const families = new Set(allFamilies().map((f) => f.id));
  const typography = {};
  if (cs?.style) typography.captionStyle = w >= 0.5 ? cs.style : DEFAULTS.captionStyle;
  if (cs?.weight) typography.captionWeight = Math.round(lerp(700, X.clamp(cs.weight, 400, 900), w) / 100) * 100;
  if (T.titleStyle?.weight) typography.titleWeight = Math.round(lerp(700, X.clamp(T.titleStyle.weight, 400, 900), w) / 100) * 100;
  if (T.fontFamily && families.has(T.fontFamily)) { typography.font = T.fontFamily; typography.captionFont = T.fontFamily; }
  if (T.titleFont && families.has(T.titleFont)) typography.font = T.titleFont;
  if (cs?.textColor && w >= 0.5) typography.captionColor = mixHex('#FFFFFF', cs.textColor, w);
  if (cs?.highlightColor) typography.highlightColor = mixHex(palette.accent, cs.highlightColor, w);
  const titleAnim = TITLE_ANIMS.includes(T.titleStyle?.animation) ? T.titleStyle.animation : null;
  // caption size: measured line height (fraction of the frame height) → renderer px per aspect (line ≈ 0.885 × font size)
  const captionSizeFor = (aspect) => (cs?.size ? Math.round(X.clamp(lerp(DEFAULTS.captionSize, (cs.size * (DESIGN_H[aspect] || 1280)) / 0.885, w), 28, 90)) : null);
  // ---- audio ----
  let musicVolume = DEFAULTS.musicVolume, sfxVolume = DEFAULTS.sfxVolume;
  if (A) {
    if (A.hasMusic && A.musicToVoiceDb != null) musicVolume = lerp(DEFAULTS.musicVolume, X.clamp(10 ** (A.musicToVoiceDb / 20), 0.03, 0.8), w);
    else if (!A.hasMusic) musicVolume = lerp(DEFAULTS.musicVolume, 0.08, w);
    const sfx = A.soundEffectFrequency ?? 4;
    sfxVolume = lerp(DEFAULTS.sfxVolume, sfx < 2 ? 0.2 : sfx > 10 ? 0.85 : 0.6, w);
  }
  return {
    profileId: profile.id, profileName: profile.name, intensity: INTENSITIES[intensity] ? intensity : 'balanced', w,
    storyboard: { secondsPerScene, spread, templateMix, density, transitions, mainTransition, titleAnim, pace: E.editingPace || null, cappedRhythm: (E.medianShotDuration ?? 9) < 2.2 },
    render: {
      theme, palette, transition: mainTransition, transitionSec, motion, panDir, typography, captionSize: Object.fromEntries(Object.keys(DESIGN_H).map((a) => [a, captionSizeFor(a)])),
      musicVolume: +musicVolume.toFixed(3), sfxVolume: +sfxVolume.toFixed(3),
    },
  };
}

/** Structured constraints for the storyboard prompt (and a machine-readable line the offline mock follows). */
export function styleConstraints(plan, duration) {
  const S = plan.storyboard;
  const target = Math.max(2, Math.min(30, Math.round(duration / S.secondsPerScene)));
  const pct = (x) => `${Math.round(x * 100)}%`;
  const densityRule = { low: 'keep scenes sparse: prefer the LOWEST item count each template allows', medium: 'normal item counts', high: 'rich scenes: use the full item count a template allows' }[S.density] || 'normal item counts';
  return {
    target,
    text: `CHANNEL STYLE (presentation only — it decides HOW things are shown, never WHAT is said; the topic and the narration decide the content; never reuse another video's scenes or wording):
- Rhythm: about ${target} scenes (≈ ${S.secondsPerScene.toFixed(1)} s each${S.spread ? `, typical range ${S.spread[0].toFixed(1)}–${S.spread[1].toFixed(1)} s` : ''}). Pace: ${S.pace || 'medium'}. Vary scene lengths naturally; never below 1.2 s.
- Template mix to aim for: photo ≈ ${pct(S.templateMix.photo)}, type ≈ ${pct(S.templateMix.type)}, illustrated templates (${DIAGRAMS.join(', ')}) ≈ ${pct(S.templateMix.diagram)} — still pick, scene by scene, the template that best SHOWS that moment.
- Visual density: ${S.density} → ${densityRule}.
- Transitions and title animations are applied automatically from the style; do not set "transition" or "titleAnim".
STYLE MIX: photo=${S.templateMix.photo} type=${S.templateMix.type} diagram=${S.templateMix.diagram} target=${target}`,
  };
}

/** Deterministic PRNG from a string (project id): each project gets its own, reproducible transition order. */
function seeded(str) { let h = 2166136261; for (const c of String(str)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return X.rng(h >>> 0); }

/**
 * Scene transitions drawn to match the plan's distribution exactly (largest remainder), in an order shuffled per
 * project (the same profile never produces the same sequence for every video). The first scene has no entrance.
 * Scenes in `keep` (indices) keep their own transition.
 */
export function assignTransitions(scenes, plan, seed, keep = new Set()) {
  const dist = plan.storyboard.transitions;
  const n = scenes.length - 1;
  if (n <= 0) return scenes.map((s) => ({ ...s, titleAnim: plan.storyboard.titleAnim ?? s.titleAnim ?? null }));
  const quota = Object.entries(dist).map(([t, s]) => ({ t, exact: s * n, k: Math.floor(s * n) }));
  let left = n - quota.reduce((a, q) => a + q.k, 0);
  for (const q of [...quota].sort((a, b) => (b.exact - b.k) - (a.exact - a.k))) { if (left <= 0) break; q.k++; left--; }
  const bag = quota.flatMap((q) => Array(q.k).fill(q.t));
  const rand = seeded(seed);
  for (let i = bag.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [bag[i], bag[j]] = [bag[j], bag[i]]; }
  return scenes.map((s, i) => {
    if (keep.has(i)) return s;
    const transition = i === 0 ? null : bag[i - 1] ?? plan.storyboard.mainTransition;
    return { ...s, transition, titleAnim: plan.storyboard.titleAnim ?? s.titleAnim ?? null };
  });
}

/** Low-density channels (balanced/strong): trim item lists to the template's minimum + 1 where a range is allowed. */
export function applyDensity(scenes, plan) {
  if (plan.storyboard.density !== 'low' || plan.w < 0.7) return scenes;
  return scenes.map((s) => {
    const [lo, hi] = ITEM_RANGE[s.template];
    const cap = Math.max(lo, Math.min(hi, lo + 1));
    return s.items.length > cap && ['flow', 'cycle', 'timeline', 'layers', 'chart'].includes(s.template) ? { ...s, items: s.items.slice(0, cap) } : s;
  });
}

/**
 * The edit fields the renderer reads, materialised from the plan. Values the user chose win: only fields that are
 * unset, or that the style itself set last time (`edit.style.owned`), are replaced.
 */
export function styleEdit(prevEdit = {}, plan, aspect = '9:16') {
  const R = plan.render;
  const owned = new Set(prevEdit.style?.owned || []);
  const mine = (k, cur) => cur === undefined || cur === null || owned.has(k);
  const typo = { ...(prevEdit.typography || {}) };
  const newOwned = [];
  for (const k of owned) if (k.startsWith('typography.')) delete typo[k.slice(11)]; // the previous style's values go first
  for (const [k, v] of Object.entries({ ...R.typography, captionSize: R.captionSize[aspect] ?? null })) {
    if (v == null) continue;
    if (mine(`typography.${k}`, typo[k])) { typo[k] = v; newOwned.push(`typography.${k}`); }
  }
  const audio = { ...(prevEdit.audio || {}) };
  if (mine('audio.sfxVolume', prevEdit.audio?.sfxVolume)) { audio.sfxVolume = R.sfxVolume; newOwned.push('audio.sfxVolume'); }
  if (prevEdit.audio?.music && mine('audio.music.volume', prevEdit.audio.music.volume)) { audio.music = { ...prevEdit.audio.music, volume: R.musicVolume }; newOwned.push('audio.music.volume'); }
  const out = { ...prevEdit, typography: typo, audio };
  if (mine('transition', prevEdit.transition)) { out.transition = R.transition; newOwned.push('transition'); }
  out.style = { profileId: plan.profileId, intensity: plan.intensity, theme: R.theme, palette: R.palette, transitionSec: R.transitionSec, motion: R.motion, panDir: R.panDir, musicVolume: R.musicVolume, owned: newOwned };
  return out;
}

/**
 * After an editor save: a style-owned field whose value the user changed becomes the user's (dropped from `owned`),
 * so a later re-application of the style (another aspect, another intensity) never overwrites a hand-made choice.
 */
export function releaseUserChanges(prevEdit = {}, nextEdit = {}) {
  if (!nextEdit.style?.owned) return nextEdit;
  const get = (e, k) => (k.startsWith('typography.') ? e.typography?.[k.slice(11)] : k === 'audio.sfxVolume' ? e.audio?.sfxVolume : k === 'audio.music.volume' ? e.audio?.music?.volume : e[k]);
  const owned = nextEdit.style.owned.filter((k) => get(nextEdit, k) === get(prevEdit, k));
  return owned.length === nextEdit.style.owned.length ? nextEdit : { ...nextEdit, style: { ...nextEdit.style, owned } };
}

/** Removes everything a style put into an edit (the project goes back to the app's defaults; user values stay). */
export function unstyleEdit(prevEdit = {}) {
  if (!prevEdit.style) return prevEdit;
  const owned = new Set(prevEdit.style.owned || []);
  const out = { ...prevEdit, typography: { ...(prevEdit.typography || {}) }, audio: { ...(prevEdit.audio || {}) } };
  for (const k of owned) {
    if (k.startsWith('typography.')) delete out.typography[k.slice(11)];
    else if (k === 'audio.sfxVolume') delete out.audio.sfxVolume;
    else if (k === 'audio.music.volume' && out.audio.music) { out.audio.music = { ...out.audio.music }; delete out.audio.music.volume; }
    else if (k === 'transition') delete out.transition;
  }
  delete out.style;
  return out;
}
