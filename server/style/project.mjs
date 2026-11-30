// A project's channel style: which profile + intensity it uses (p.options.style), the plan applied to it (p.style)
// and the edit fields the renderer reads (p.edit.style + typography/audio/transition defaults). Used by the
// storyboard stage (server/stage-run.mjs) and the project endpoints (server/pipeline.mjs).
import { getProfile } from './profile.mjs';
import { stylePlan, styleConstraints, assignTransitions, applyDensity, styleEdit, unstyleEdit, INTENSITIES } from './apply.mjs';
import { effectiveEdit } from '../edit.mjs';

const err = (status, message) => Object.assign(new Error(message), { status });

/** Validates { profileId, intensity } from a request → the value stored in p.options.style (or null = no style). */
export function cleanStyleOption(o) {
  if (o == null || o === false || o.profileId == null || o.profileId === '') return null;
  if (!getProfile(o.profileId)) throw err(400, 'الأسلوب المختار مش موجود');
  return { profileId: o.profileId, intensity: INTENSITIES[o.intensity] ? o.intensity : 'balanced' };
}

/** The plan for a project, or null (no style / its profile was deleted → `missing` says so). */
export function planFor(p) {
  const o = p.options?.style;
  if (!o?.profileId) return { plan: null };
  const prof = getProfile(o.profileId);
  if (!prof) return { plan: null, missing: o.profileId };
  return { plan: stylePlan(prof, o.intensity), profile: prof };
}

/** Prompt constraints for a scope (project or chapter) of the given narration length. */
export const constraintsFor = (plan, duration) => (plan ? styleConstraints(plan, duration) : null);

/** Density + transitions on a storyboard (content untouched). seed: project/chapter id. */
// trim: density trimming of item lists — only for a storyboard being generated; restyling an existing one (style
// or intensity change) never removes scene content, it redraws transitions / title animations only.
export function styleStoryboard(sb, plan, seed, keep, { trim = false } = {}) {
  if (!plan) return sb;
  return { ...sb, scenes: assignTransitions(trim ? applyDensity(sb.scenes, plan) : sb.scenes, plan, seed, keep) };
}

/** Records the plan on the project and materialises the renderer's edit fields. */
export function applyToProject(p, plan) {
  if (!plan) {
    if (p.style || p.edit?.style) { p.edit = unstyleEdit(p.edit || {}); p.style = null; }
    return p;
  }
  const aspect = effectiveEdit(p.edit || {}).export.aspect;
  p.edit = styleEdit(p.edit || {}, plan, aspect);
  p.style = { profileId: plan.profileId, profileName: plan.profileName, intensity: plan.intensity, appliedAt: new Date().toISOString(), plan };
  return p;
}
