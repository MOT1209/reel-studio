// Projects + the 5-stage pipeline (script → voice → timing → storyboard → render).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DATA_DIR, getSettings, resolvePalette, writeFileAtomic } from './settings.mjs';
import { chatStream } from './apis.mjs';
import { countWords, LENGTHS } from './text.mjs';
import { sceneMessages, extractJson, repairStoryboard, storyboardNouns, TEMPLATES } from './storyboard.mjs';
import { LONG_FORM_SECONDS, planChapters, newChapter, assembleProject, distributeEdits, splitScriptByWordCounts, chapterProgress, chapterEdit } from './chapters.mjs';
import { makeStages } from './stage-run.mjs';
import { assertStoryboard } from './scene-schema.mjs';
import { iconsFor } from './icons.mjs';
import { redact, log as slog } from './logger.mjs';
import * as Q from './publish/queue.mjs';
import { registerAdapter } from './publish/registry.mjs';
import youtubeAdapter from './publish/adapters/youtube.mjs';
import { setThumbnail } from './youtube.mjs';
import { thumbText, titleRuns, cutStills, drawThumbnails, VARIANTS } from './thumbnail.mjs';
import { effectiveEdit, cleanEdit, layoutFor } from './edit.mjs';
import { facesFor, typographyFor } from './fonts.mjs';
import { getAsset } from './assets.mjs';
import { keptSegments, outDuration, sequenceToSegments } from './timeline.mjs';
import { PLATFORMS, durationCheck } from './platforms.mjs';
import { notifyProject } from './webhooks.mjs';
import * as ST from './style/project.mjs';
import { styleEdit, releaseUserChanges } from './style/apply.mjs';
import { buildReport, analysisDigest } from './style/validate.mjs';
import { probeVideo } from './style/refs.mjs';
import { analyzeInWorker } from './style/analyze.mjs';
import { getProfile } from './style/profile.mjs';

export const STAGES = ['script', 'voice', 'timing', 'storyboard', 'render'];
const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
fs.mkdirSync(PROJECTS_DIR, { recursive: true });


const cache = new Map(); // id → project
const buses = new Map(); // id → EventEmitter
const running = new Map(); // id → { stage, controller, promise }
export let serverPort = 4301;
export const setServerPort = (p) => { serverPort = p; };

export const projectDir = (id) => path.join(PROJECTS_DIR, id);
const validId = (id) => /^[a-z0-9-]{6,40}$/.test(id);

export function bus(id) {
  if (!buses.has(id)) { const e = new EventEmitter(); e.setMaxListeners(50); buses.set(id, e); }
  return buses.get(id);
}

const deleted = new Set(); // ids deleted in this process: a late write (an upload finishing) must not recreate them
function save(p) {
  if (deleted.has(p.id)) return;
  p.updatedAt = new Date().toISOString();
  const { lastPreview, ...persist } = p;
  writeFileAtomic(path.join(projectDir(p.id), 'project.json'), JSON.stringify(persist, null, 1));
  bus(p.id).emit('event', { type: 'state', data: publicProject(p) });
}

/** Chapter summary for the UI/SSE — the full records (words, storyboards) stay on disk and out of every state event. */
function publicChapters(chs) {
  return (chs || []).map((ch) => ({
    id: ch.id, index: ch.index, title: ch.title, seconds: ch.seconds, stages: ch.stages, error: ch.error,
    words: ch.words?.length || 0,
    render: ch.render ? { duration: ch.render.duration, frames: ch.render.frames, file: ch.render.file, status: ch.render.status, engine: ch.render.engine || null, fallbackFrom: ch.render.fallbackFrom || null } : null,
  }));
}

export function publicProject(p) {
  const { lastPreview, icons, chapters, styleCheck, ...rest } = p; // styleCheck: cached MP4 measurements (server only)
  return {
    ...rest, running: running.has(p.id) ? running.get(p.id).stage : null,
    publish: Q.projectSummary(p), publishing: Q.projectPublishing(p),
    chapters: chapters?.length ? publicChapters(chapters) : null,
    iconKeys: icons ? Object.fromEntries(Object.entries(icons).map(([k, v]) => [k, v.key])) : null,
    chapterProgress: chapters?.length ? chapterProgress(p) : null,
  };
}

export function getProject(id) {
  if (!validId(id)) return null;
  if (cache.has(id)) return cache.get(id);
  const f = path.join(projectDir(id), 'project.json');
  if (!fs.existsSync(f)) return null;
  let p;
  try { p = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { slog('error', 'unreadable project.json — skipped', { project: id, err: e }); return null; }
  if (!p?.stages || !STAGES.every((s) => p.stages[s])) { slog('error', 'project.json has no stages — skipped', { project: id }); return null; }
  for (const s of STAGES) if (p.stages[s].status === 'running') { p.stages[s].status = 'error'; p.stages[s].error = 'interrupted (server restarted)'; }
  // a chapter interrupted mid-stage goes back to idle: the next run resumes at that chapter
  for (const ch of p.chapters || []) for (const s of Object.keys(ch.stages || {})) if (ch.stages[s] === 'running') ch.stages[s] = 'idle';
  cache.set(id, p);
  return p;
}

export function listProjects() {
  return fs.readdirSync(PROJECTS_DIR).filter(validId).map(getProject).filter(Boolean)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((p) => ({ id: p.id, topic: p.topic, title: p.script?.title || '', seconds: p.seconds, createdAt: p.createdAt, statuses: Object.fromEntries(STAGES.map((s) => [s, p.stages[s].status])), running: running.has(p.id), chapters: p.chapters?.length || null, series: p.series || null }));
}

export function createProject({ topic, seconds = 30, approvals = {}, voiceMode = 'tts', options = {}, series = null }) {
  topic = String(topic || '').trim().slice(0, 300);
  if (!topic) throw httpError(400, 'topic is required');
  seconds = seconds === 'auto' ? 'auto' : Number(seconds);
  if (!LENGTHS.includes(seconds)) throw httpError(400, `length must be one of ${LENGTHS.join(', ')}`);
  const chapterSeconds = Number(options.chapterSeconds);
  const id = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const p = {
    id, topic, seconds, createdAt: new Date().toISOString(), updatedAt: null,
    voiceMode: voiceMode === 'upload' ? 'upload' : 'tts', upload: null,
    approvals: Object.fromEntries(STAGES.map((s) => [s, (approvals[s] || getSettings().approvals?.[s]) === 'wait' ? 'wait' : 'auto'])),
    options: {
      forceTemplate: TEMPLATES.includes(options.forceTemplate) ? options.forceTemplate : null, publish: options.publish ?? !!getSettings().youtube?.autoPublish,
      publishMode: Q.MODES.includes(options.publishMode) ? options.publishMode : (options.publish ?? !!getSettings().youtube?.autoPublish) ? 'auto' : 'manual',
      publishTargets: Array.isArray(options.publishTargets) && options.publishTargets.length ? options.publishTargets.filter((t) => typeof t === 'string').slice(0, 10) : ['youtube'],
      dialect: ['msa', 'levantine', 'gulf'].includes(options.dialect) ? options.dialect : 'egyptian', research: options.research !== false,
      chapters: options.chapters === true ? true : options.chapters === false ? false : 'auto',
      chapterSeconds: Number.isFinite(chapterSeconds) && chapterSeconds >= 5 && chapterSeconds <= 600 ? chapterSeconds : null,
      style: ST.cleanStyleOption(options.style), // channel style profile + intensity (server/style/), or null
    },
    chapters: null,
    research: null,
    stages: Object.fromEntries(STAGES.map((s) => [s, { status: 'idle', error: null, log: [], startedAt: null, endedAt: null }])),
    script: null, voice: null, words: null, timing: null, storyboard: null, storyboardFixes: [], icons: null, render: null, clips: {},
    edit: PLATFORMS[options.platform] ? { export: { platform: options.platform, aspect: PLATFORMS[options.platform].aspect, resolution: PLATFORMS[options.platform].resolution, fps: PLATFORMS[options.platform].fps } }
      : ['9:16', '1:1', '16:9', '4:5'].includes(options.aspect) ? { export: { aspect: options.aspect } } : {},
    publish: { status: 'idle', log: [] },
    // part of a series (server/series.mjs): which one and where in it
    series: series && typeof series.id === 'string' ? { id: series.id, name: String(series.name || '').slice(0, 60), index: Number(series.index) || 0, total: Number(series.total) || 0 } : null,
  };
  fs.mkdirSync(projectDir(id), { recursive: true });
  cache.set(id, p);
  save(p);
  notifyProject(p, 'project.created', { createdAt: p.createdAt });
  return p;
}

export async function deleteProject(id) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  deleted.add(id); // from here on, nothing in flight can write the project back to disk
  await cancel(id);
  await Q.cancelProjectJobs(id);
  Q.J.removeJobsOfProject(id);
  await thumbing.get(id)?.catch(() => {});
  await thumbUploads.get(id)?.catch(() => {});
  cache.delete(id);
  fs.rmSync(projectDir(id), { recursive: true, force: true });
}

export function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

function log(p, stage, line) {
  const entry = `[${new Date().toISOString().slice(11, 19)}] ${redact(line)}`;
  if (/^[✖⚠]/.test(line)) slog(line.startsWith('✖') ? 'error' : 'warn', line, { project: p.id, stage });
  const L = p.stages[stage].log; L.push(entry); if (L.length > 400) L.splice(0, L.length - 400);
  bus(p.id).emit('event', { type: 'log', data: { stage, line: entry } });
}

function resetFrom(p, stage) {
  for (const s of STAGES.slice(STAGES.indexOf(stage))) {
    p.stages[s] = { status: 'idle', error: null, log: s === stage ? p.stages[s].log : [], startedAt: null, endedAt: null };
  }
  // a long project keeps its progress per chapter: the same stage (and everything after it) is reset there too
  if (p.chapters?.length) {
    for (const ch of p.chapters) {
      for (const s of STAGES.slice(STAGES.indexOf(stage))) {
        ch.stages[s] = 'idle';
        if (s === 'script') { ch.script = null; ch.title = ''; }
        if (s === 'voice') ch.voice = null;
        if (s === 'timing') { ch.words = null; ch.timing = null; }
        if (s === 'storyboard') { ch.storyboard = null; ch.storyboardFixes = []; ch.icons = null; }
        if (s === 'render') { ch.render = null; ch.clips = {}; }
      }
      ch.error = null;
    }
    assembleProject(p);
  }
}

/**
 * Chapters are used when asked for explicitly (chapters: true, e.g. a 3× 10 s test or a deliberately short-chapter
 * video) or above the long-form threshold; chapters: false and an uploaded voice-over keep a project single-pass.
 */
function isChaptered(p) {
  if (p.options?.chapters === false || p.voiceMode === 'upload' || typeof p.seconds !== 'number') return false;
  return p.options?.chapters === true || p.seconds >= LONG_FORM_SECONDS;
}

// ---- control -------------------------------------------------------------------
const renderApproved = new Set(); // ids whose render was just approved: their next run applies the publishing mode
export function runPipeline(id) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (running.has(id)) return false;
  if (!p.chapters?.length && isChaptered(p)) {
    p.chapters = planChapters(p.seconds, { chapterSeconds: p.options?.chapterSeconds || undefined }).map(newChapter);
    log(p, 'script', `long-form: ${p.chapters.length} chapters × ~${Math.round(p.seconds / p.chapters.length)} s — progress is saved after every chapter`);
    save(p);
  }
  const entry = { stage: null, controller: null };
  running.set(id, entry);
  const renderWasDone = p.stages.render.status === 'done';
  const approvedRender = renderApproved.delete(id);
  entry.promise = (async () => {
    try {
      for (const stage of STAGES) {
        const st = p.stages[stage];
        if (st.status === 'done') continue;
        if (st.status === 'review') break; // waiting for approval
        entry.stage = stage;
        entry.controller = new AbortController();
        st.status = 'running'; st.error = null; st.startedAt = new Date().toISOString(); st.endedAt = null;
        log(p, stage, `▶ ${stage} started`);
        save(p);
        try {
          // the render stage queues inside the engine manager (render.maxJobs), where the heavy part runs
          await STAGE_FN[stage](p, entry.controller.signal);
          if (entry.controller.signal.aborted) throw new Error('cancelled');
          st.endedAt = new Date().toISOString();
          st.status = p.approvals[stage] === 'wait' ? 'review' : 'done';
          log(p, stage, st.status === 'review' ? '⏸ waiting for your approval' : '✔ done');
          save(p);
          notifyProject(p, 'project.stage.done', {
            stage, status: st.status,
            ...(stage === 'render' && p.render ? { render: { file: p.render.file, duration: p.render.duration, frames: p.render.frames } } : {}),
          });
          if (st.status === 'review') break;
        } catch (e) {
          const cancelled = entry.controller.signal.aborted || e.name === 'AbortError' || e.message === 'cancelled';
          st.status = cancelled ? 'idle' : 'error';
          st.error = cancelled ? null : e.message;
          st.endedAt = new Date().toISOString();
          // a chapter left "running" is not done: the next run resumes at it
          for (const ch of p.chapters || []) if (ch.stages?.[stage] === 'running') ch.stages[stage] = 'idle';
          log(p, stage, cancelled ? '■ cancelled' : `✖ ${e.message}`);
          save(p);
          if (!cancelled) notifyProject(p, 'project.stage.failed', { stage, error: redact(e.message) });
          break;
        }
      }
    } finally {
      running.delete(id);
      save(p);
    }
    // a finished render gets its thumbnails before review/auto publishing picks one up; a cancel asked while they
    // are made (the pipeline is no longer "running" then) still stops the automatic publish
    const cancelsBefore = cancels.get(id) || 0;
    if (p.stages.render.status === 'done' && !thumbsFresh(p) && !deleted.has(id)) await generateThumbnails(id).catch(() => {});
    if ((cancels.get(id) || 0) !== cancelsBefore || deleted.has(id)) return;
    // the publishing mode decides what happens next (manual: nothing; review: jobs wait; auto: jobs are queued)
    if (p.stages.render.status === 'done' && (approvedRender || !renderWasDone)) Promise.resolve().then(() => Q.onRenderComplete(id)).catch((e) => slog('warn', 'publishing after render failed', { project: id, err: e.message }));
  })();
  return true;
}

/**
 * Every start the user asks for (run, approve, re-run). A project in a series goes through the series queue
 * (server/series.mjs registers it with setStarter), so it never runs next to the series' current project.
 */
let starter = null;
export function setStarter(fn) { starter = fn; }
export function startPipeline(id) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  return starter && p.series ? starter(id) : runPipeline(id);
}

/**
 * Starts the pipeline (if it is not running already) and resolves when that run has settled: stopped at a review,
 * failed, cancelled or done (thumbnails included). Used by the series queue to run projects one after another.
 */
export function runAndWait(id) {
  runPipeline(id);
  return running.get(id)?.promise || Promise.resolve();
}
/** true while the project's pipeline runs */
export const isRunning = (id) => running.has(id);

/** Stops every running pipeline and publish and waits for them (used by the graceful shutdown). */
export async function shutdown() {
  // running stages AND uploads: an interrupted upload keeps its session and resumes at the next start
  const ids = [...running.keys()];
  const [uploads] = await Promise.all([Q.shutdown(), ...ids.map((id) => stopRun(id))]);
  for (const id of ids) { const p = cache.get(id); if (p) { try { save(p); } catch {} } }
  return ids.length + uploads;
}

const cancels = new Map(); // id → how many cancels were asked (the automatic publish after a render checks it did not change)
/** Cancel = stop the pipeline, the automatic publish it would start, and an upload under way. */
export async function cancel(id) {
  cancels.set(id, (cancels.get(id) || 0) + 1);
  // an upload under way (or about to start) stops with the pipeline, as before the queue; scheduled jobs and jobs
  // waiting for review stay (they are cancelled from the publish panel)
  await Q.cancelProjectJobs(id, { statuses: ['uploading', 'recovering', 'ready'] });
  return stopRun(id);
}

/** Aborts the running pipeline (not a publish) and waits until it has settled. */
async function stopRun(id) {
  const r = running.get(id);
  if (!r) return false;
  r.controller?.abort();
  await r.promise.catch(() => {});
  return true;
}

/**
 * An edit changes the input of every later stage. A stage still running on the old input would
 * otherwise finish on stale data (e.g. timing aligned to the new script but the old voice).
 */
async function stopForEdit(p, why) {
  const stage = running.get(p.id)?.stage;
  if (await stopRun(p.id)) log(p, stage || 'script', `■ stopped: ${why}`);
}

export async function approve(id, stage) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (p.stages[stage]?.status !== 'review') throw httpError(409, `${stage} is not waiting for approval`);
  p.stages[stage].status = 'done';
  log(p, stage, '✔ approved');
  save(p);
  if (stage === 'render') renderApproved.add(id); // the next run (direct or through a series queue) publishes like a fresh render
  startPipeline(id);
}

export async function rerun(id, stage) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (!STAGES.includes(stage)) throw httpError(400, 'unknown stage');
  await cancel(id);
  const firstMissing = STAGES.find((s) => p.stages[s].status !== 'done');
  if (STAGES.indexOf(stage) > STAGES.indexOf(firstMissing ?? 'render') && firstMissing) throw httpError(409, `finish ${firstMissing} first`);
  resetFrom(p, stage);
  log(p, stage, '↻ re-run requested');
  save(p);
  startPipeline(id);
}

export function setApprovals(id, approvals) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  for (const s of STAGES) if (approvals?.[s]) p.approvals[s] = approvals[s] === 'wait' ? 'wait' : 'auto';
  save(p);
}

/**
 * Sets, changes or removes a project's channel style ({ profileId|null, intensity }). With a storyboard: scene
 * CONTENT is kept; only the style's transitions are drawn again (restyleScenes: false keeps them too) and the
 * renderer's style fields are re-applied (values the user set by hand win). The render is reset.
 */
const styleRestarts = new Set(); // projects whose first storyboard run is being restarted for a style change
export async function setProjectStyle(id, body = {}) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  p.options.style = ST.cleanStyleOption(body);
  // the first storyboard is being generated with the previous style (its plan was taken when the stage started):
  // that run is stopped and the storyboard stage starts again, so the result always follows the style now selected
  if (!p.storyboard && (p.stages.storyboard?.status === 'running' || styleRestarts.has(id))) {
    // one restart at a time: a second change while the first restart is stopping the run only updates the option
    // (the restarted stage reads p.options.style when it starts, so it uses the latest choice)
    if (styleRestarts.has(id)) { save(p); return publicProject(p); }
    styleRestarts.add(id);
    try {
      const cancelsBefore = cancels.get(id) || 0;
      await stopForEdit(p, 'style change during the storyboard');
      // a cancel asked while the old run was stopping stays in effect: the style is kept, nothing is started
      if ((cancels.get(id) || 0) !== cancelsBefore || deleted.has(id)) { save(p); return publicProject(p); }
      resetFrom(p, 'storyboard');
      const { plan: now } = ST.planFor(p);
      log(p, 'storyboard', now ? `style → «${now.profileName}»: storyboard restarted` : 'style removed: storyboard restarted');
      save(p);
      startPipeline(id);
    } finally { styleRestarts.delete(id); }
    return publicProject(p);
  }
  if (p.storyboard) {
    const { plan } = ST.planFor(p);
    await stopForEdit(p, 'style change');
    if (plan && body.restyleScenes !== false) {
      if (p.chapters?.length) {
        for (const ch of p.chapters) if (ch.storyboard) { ch.storyboard = ST.styleStoryboard(ch.storyboard, plan, `${p.id}:${ch.id}`); assertStoryboard(ch.storyboard, { words: ch.words }); }
        assembleProject(p);
      } else {
        p.storyboard = ST.styleStoryboard(p.storyboard, plan, p.id);
        assertStoryboard(p.storyboard, { words: p.words });
      }
    }
    ST.applyToProject(p, plan);
    resetFrom(p, 'render');
    log(p, 'storyboard', plan ? `style → «${plan.profileName}» (${plan.intensity})` : 'style removed — back to the app defaults');
  }
  save(p);
  return publicProject(p);
}

/**
 * Style consistency report (server/style/validate.mjs): the project vs the style it uses (the plan stored when the
 * style was applied, so a later profile edit never moves the goalposts). With a finished render (rendered: true) the
 * MP4 is measured by the reference analyzer in a worker; that digest is cached per video file. Read-only: nothing
 * is regenerated.
 */
const styleChecks = new Map();
export async function styleReport(id, { rendered = true } = {}) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (!p.style?.plan) throw httpError(409, 'المشروع ده مفيهوش أسلوب قناة — مفيش حاجة تتقارن');
  if (!p.storyboard || !p.words?.length) throw httpError(409, 'storyboard is not ready');
  const plan = p.style.plan;
  let A = null;
  const video = path.join(projectDir(id), 'video.mp4');
  if (rendered && p.stages.render.status === 'done' && fs.existsSync(video)) {
    const st = fs.statSync(video), key = `${st.size}-${Math.round(st.mtimeMs)}`;
    if (p.styleCheck?.key === key) A = p.styleCheck.digest;
    else {
      // in-flight measurements are shared per video FILE: a newer render never waits for (or stores) an older one's
      const flight = `${id}:${key}`;
      if (!styleChecks.has(flight)) styleChecks.set(flight, (async () => analysisDigest(await analyzeInWorker(video, await probeVideo(video))))().finally(() => styleChecks.delete(flight)));
      A = await styleChecks.get(flight);
      const now = fs.existsSync(video) ? fs.statSync(video) : null;
      if (now && `${now.size}-${Math.round(now.mtimeMs)}` === key) p.styleCheck = { key, digest: A, at: new Date().toISOString() }; // still that file
    }
  }
  // the style can change while the MP4 was being measured: the report always uses the style applied NOW
  const cur = p.style?.plan;
  if (!cur) throw httpError(409, 'الأسلوب اتشال أثناء القياس');
  let rdTheme = null;
  try { rdTheme = renderData(p).theme; } catch {}
  const report = buildReport({ p, plan: cur, profile: getProfile(cur.profileId), A, rdTheme });
  report.reportId = crypto.randomBytes(6).toString('hex');
  p.styleReport = { id: report.reportId, styleAt: p.style.appliedAt, at: report.at, overall: report.overall, rendered: report.rendered, groups: Object.fromEntries(Object.values(report.groups).map((g) => [g.id, g.score])) };
  save(p);
  return report;
}

/**
 * The user accepts the result as it is (recorded with the score it had). A new style or intensity clears it.
 * reportId: the report the user saw — if another report was made since (another tab), the acceptance is refused (409).
 */
export function acceptStyleReport(id, { reportId } = {}) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (!p.style?.plan) throw httpError(409, 'المشروع ده مفيهوش أسلوب قناة');
  if (!p.styleReport) throw httpError(409, 'اعمل تقرير التطابق الأول');
  // the exact report the user saw is required; a newer report, or a style changed since, makes it stale
  if (!reportId || reportId !== p.styleReport.id || p.styleReport.styleAt !== p.style.appliedAt) throw httpError(409, 'التقرير اتغيّر من ساعة ما فتحته — حدّث التقرير وبعدين اقبل');
  p.style.accepted = { at: new Date().toISOString(), overall: p.styleReport.overall ?? null, rendered: !!p.styleReport.rendered, reportId: p.styleReport.id };
  log(p, 'render', `✓ style result accepted${p.style.accepted.overall != null ? ` (${p.style.accepted.overall}%)` : ''}`);
  save(p);
  return publicProject(p);
}

/** Manual edits. Editing a stage's output invalidates every later stage. */
export async function editStage(id, stage, body) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (!['script', 'timing', 'storyboard'].includes(stage)) throw httpError(400, `${stage} cannot be edited (re-run it instead)`);
  validateEdit(p, stage, body);
  await stopForEdit(p, `${stage} edited`);
  const st = p.stages[stage];
  if (stage === 'script') {
    const text = String(body?.text ?? '').trim();
    const title = String(body.title ?? p.script?.title ?? '').trim();
    const sources = Array.isArray(body.sources) ? body.sources.map(String) : p.script?.sources || [];
    if (p.chapters?.length) {
      // an edited full script goes back to the chapters at line boundaries, keeping their sizes
      const parts = splitScriptByWordCounts(text, p.chapters.map((ch) => ch.words?.length || ch.script?.words || 1));
      p.chapters.forEach((ch, i) => {
        ch.script = { ...(ch.script || {}), title, text: parts[i], sources, words: countWords(parts[i]), edited: true };
        if (i === 0) ch.title = title || ch.title;
        ch.stages.script = 'done';
      });
      assembleProject(p);
    } else {
      p.script = { ...(p.script || {}), title, text, sources, edited: true, words: countWords(text) };
    }
  } else if (stage === 'timing') {
    body.words.forEach((w, i) => {
      const s = Number(w.start), e = Number(w.end);
      if (Number.isFinite(s)) p.words[i].start = +s.toFixed(3);
      if (Number.isFinite(e)) p.words[i].end = +Math.max(e, p.words[i].start + 0.05).toFixed(3);
      if (typeof w.text === 'string' && w.text.trim()) p.words[i].text = w.text.trim();
    });
    if (p.chapters?.length) distributeEdits(p, p.words, null);
  } else {
    const { storyboard, fixes } = repairStoryboard(body._parsed, p.words, { forceTemplate: p.options.forceTemplate });
    assertStoryboard(storyboard, { words: p.words });
    if (p.chapters?.length) distributeEdits(p, null, storyboard);
    else { p.storyboard = storyboard; p.storyboardFixes = fixes; p.icons = iconsFor(storyboardNouns(storyboard)); }
  }
  log(p, stage, '✎ edited by user');
  if (st.status === 'idle' || st.status === 'error') st.status = 'done';
  const next = STAGES[STAGES.indexOf(stage) + 1];
  if (next) resetFrom(p, next);
  save(p);
}

function validateEdit(p, stage, body) {
  if (stage === 'script' && !String(body?.text ?? '').trim()) throw httpError(400, 'script text is empty');
  if (stage === 'timing' && (!Array.isArray(body?.words) || !p.words || body.words.length !== p.words.length)) throw httpError(400, 'words must be an array with the same length');
  if (stage === 'storyboard') {
    if (!p.words?.length) throw httpError(409, 'timing is not done yet');
    let raw;
    try { raw = typeof body?.storyboard === 'string' ? extractJson(body.storyboard) : body?.storyboard; }
    catch (e) { throw httpError(400, `storyboard JSON: ${e.message}`); }
    if (!raw || typeof raw !== 'object') throw httpError(400, 'storyboard must be a JSON object');
    body._parsed = raw;
  }
}

export async function saveUpload(id, buf, filename, mime) {
  if (!buf?.length) throw httpError(400, 'empty upload');
  if (!looksLikeMedia(buf)) throw httpError(415, UPLOAD_BAD);
  const tmp = path.join(projectDir(id), `.upload-${crypto.randomBytes(6).toString('hex')}`);
  if (!getProject(id)) throw httpError(404, 'project not found');
  fs.writeFileSync(tmp, buf);
  return saveUploadFile(id, tmp, filename, mime);
}
const UPLOAD_BAD = 'الملف مش ملف صوت معروف (mp3/wav/m4a/aac/ogg/opus/flac/webm/mp4)';

/** Takes ownership of an already-written temp file (streamed from the request — never held in RAM). Always removes it on failure. */
export async function saveUploadFile(id, tmp, filename, mime) {
  try {
    const p = getProject(id);
    if (!p) throw httpError(404, 'project not found');
    const fd = fs.openSync(tmp, 'r'); const head = Buffer.alloc(64); const got = fs.readSync(fd, head, 0, 64, 0); fs.closeSync(fd);
    if (!got) throw httpError(400, 'empty upload');
    if (!looksLikeMedia(head.subarray(0, got))) throw httpError(415, UPLOAD_BAD);
    if (p.chapters?.length) throw httpError(409, 'المشروع ده بالنظام الفصلي — الصوت المرفوع للمشاريع القصيرة فقط');
    await stopForEdit(p, 'new voice-over uploaded');
    const ext = (path.extname(filename || '').toLowerCase().match(/^\.(mp3|wav|m4a|aac|ogg|opus|flac|webm|mp4)$/) || [, 'mp3'])[1];
    for (const f of fs.readdirSync(projectDir(id))) if (f.startsWith('upload.')) fs.rmSync(path.join(projectDir(id), f));
    const dest = path.join(projectDir(id), `upload.${ext}`);
    try { fs.renameSync(tmp, dest); } catch { fs.copyFileSync(tmp, dest); fs.rmSync(tmp, { force: true }); }
    const size = fs.statSync(dest).size;
    p.upload = { file: `upload.${ext}`, mime: mime || 'audio/mpeg', name: String(filename || '').slice(0, 120), size };
    p.voiceMode = 'upload';
    if (p.stages.voice.status !== 'idle') resetFrom(p, 'voice');
    log(p, 'voice', `uploaded voice-over ${p.upload.name || p.upload.file} (${(size / 1024).toFixed(0)} KB)`);
    save(p);
  } finally { fs.rmSync(tmp, { force: true }); }
}

/** Magic-byte check: the bytes must be a container ffmpeg can read as audio, whatever the file name says. */
export function looksLikeMedia(buf) {
  const a = (i, s) => buf.subarray(i, i + s.length).toString('latin1') === s;
  return a(0, 'ID3') || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) // mp3 / aac (ADTS)
    || (a(0, 'RIFF') && a(8, 'WAVE')) || a(4, 'ftyp') || a(0, 'OggS') || a(0, 'fLaC')
    || (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3); // webm / matroska
}

export async function setVoiceMode(id, mode) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (p.chapters?.length && mode === 'upload') throw httpError(409, 'المشروع ده بالنظام الفصلي — الصوت المرفوع للمشاريع القصيرة فقط');
  if ((mode === 'upload' ? 'upload' : 'tts') !== p.voiceMode) await stopForEdit(p, 'voice mode changed');
  p.voiceMode = mode === 'upload' ? 'upload' : 'tts';
  if (p.stages.voice.status !== 'idle') resetFrom(p, 'voice');
  save(p);
}

// ---- stages --------------------------------------------------------------------
// The stage bodies live in stage-run.mjs (the same code runs a whole short project or one chapter of a long one).
const STAGE_FN = makeStages({ log, save, bus, projectDir, renderData, port: () => serverPort });

/**
 * Editor save: storyboard and/or word timings and/or the edit model in one call. Anything that changes the picture
 * or the sound resets the render stage, so the next render shows exactly what the editor shows.
 */
export async function saveEdit(id, body) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (!p.words?.length || !p.storyboard) throw httpError(409, 'المحرر بيشتغل بعد ما الستوري بورد يخلص');
  const duration = Math.max(p.voice?.duration || 0, p.words[p.words.length - 1].end + 0.3) + 0.6;
  // validate everything first — an invalid edit must not stop a running render
  let words = null, sb = null, fixes = [];
  if (Array.isArray(body?.words)) {
    if (body.words.length !== p.words.length) throw httpError(400, 'words must keep the same length');
    words = p.words.map((w, i) => {
      const n = body.words[i] || {};
      const st = Number.isFinite(Number(n.start)) ? Math.max(0, Math.min(duration, Number(n.start))) : w.start;
      return { ...w, start: +st.toFixed(3), end: +Math.max(st + 0.05, Number.isFinite(Number(n.end)) ? Number(n.end) : w.end).toFixed(3), text: typeof n.text === 'string' && n.text.trim() ? n.text.trim().slice(0, 40) : w.text };
    });
    for (let i = 1; i < words.length; i++) if (words[i].start < words[i - 1].start) words[i].start = words[i - 1].start;
  }
  if (body?.storyboard) {
    if (typeof body.storyboard !== 'object') throw httpError(400, 'storyboard must be an object');
    const r = repairStoryboard(body.storyboard, words || p.words, { forceTemplate: p.options.forceTemplate });
    for (const sc of r.storyboard.scenes) if (sc.image && !getAsset(sc.image)) throw httpError(400, `scene image ${sc.image} is not in the library`);
    assertStoryboard(r.storyboard, { words: words || p.words });
    sb = r.storyboard; fixes = r.fixes;
  }
  const edit = body?.edit ? cleanEdit(body.edit, { duration }) : null;
  await stopForEdit(p, 'editor change');
  if (p.chapters?.length) {
    // the editor works on the joined timeline; the edits are mapped back to the chapters that own those words
    fixes = distributeEdits(p, words, sb);
  } else {
    if (words) p.words = words;
    if (sb) { p.storyboard = sb; p.storyboardFixes = fixes; p.icons = iconsFor(storyboardNouns(sb)); }
  }
  if (edit) {
    const prev = p.edit || {};
    // style-owned values the user just changed become the user's; a new aspect re-sizes the style's captions
    let next = releaseUserChanges(prev, { ...prev, ...edit });
    if (p.style?.plan && effectiveEdit(next).export.aspect !== effectiveEdit(prev).export.aspect) next = styleEdit(next, p.style.plan, effectiveEdit(next).export.aspect);
    p.edit = next;
  }
  if (words || sb) { if (['idle', 'error'].includes(p.stages.storyboard.status)) p.stages.storyboard.status = 'done'; if (p.stages.timing.status !== 'done') p.stages.timing.status = 'done'; }
  if (words || sb || edit) resetFrom(p, 'render');
  log(p, 'render', `✎ editor: ${[words && 'timing', sb && 'scenes', edit && Object.keys(edit).join('/')].filter(Boolean).join(' + ')} changed${fixes.length ? ` (${fixes.length} auto-fixes)` : ''}`);
  save(p);
  return { project: publicProject(p), fixes };
}

/**
 * Regenerates one scene with the LLM (optionally steered by a hint), keeps its start word and media, repairs and
 * validates the whole storyboard, and resets the render. The other scenes are untouched.
 */
const regenerating = new Set();
export async function regenerateScene(id, k, { hint = '' } = {}) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (!p.words || !p.storyboard) throw httpError(409, 'storyboard is not ready');
  const scenes = p.storyboard.scenes;
  k = Number(k);
  if (!Number.isInteger(k) || k < 0 || k >= scenes.length) throw httpError(400, `scene ${k} does not exist`);
  if (regenerating.has(id)) throw httpError(409, 'a scene is already being regenerated');
  regenerating.add(id);
  try {
    const sc = scenes[k];
    const to = k + 1 < scenes.length ? scenes[k + 1].at : p.words.length;
    const { plan } = ST.planFor(p);
    const msgs = sceneMessages({ title: p.script?.title || p.topic, words: p.words.slice(sc.at, to), scene: sc, prev: scenes[k - 1], next: scenes[k + 1], hint: String(hint || '').slice(0, 300), style: ST.constraintsFor(plan, p.voice?.duration || 30) });
    const r = await chatStream(getSettings(), msgs, { temperature: 0.8, maxTokens: 900 });
    let raw = extractJson(r.text);
    if (Array.isArray(raw?.scenes)) raw = raw.scenes[0];
    if (!raw || typeof raw !== 'object') throw httpError(502, 'the model did not return a scene');
    // the scene keeps its place in time and the media the user picked for it
    const next = { ...raw, at: sc.at, image: raw.template === 'photo' || sc.bg === 'full' ? sc.image : null, bg: sc.bg, imageOffset: sc.imageOffset };
    if (plan) { next.transition = sc.transition ?? null; next.titleAnim = sc.titleAnim ?? null; } // the style's entrance stays with the scene
    if (k === 0) next.type = 'intro';
    const rep = repairStoryboard({ ...p.storyboard, scenes: scenes.map((s, i) => (i === k ? next : s)) }, p.words, { forceTemplate: p.options.forceTemplate });
    assertStoryboard(rep.storyboard, { words: p.words });
    if (rep.storyboard.scenes.length !== scenes.length) throw httpError(422, 'the new scene would merge with a neighbour — try again');
    await stopForEdit(p, 'scene regeneration');
    if (p.chapters?.length) distributeEdits(p, null, rep.storyboard);
    else { p.storyboard = rep.storyboard; p.icons = iconsFor(storyboardNouns(rep.storyboard)); }
    resetFrom(p, 'render');
    const ns = rep.storyboard.scenes[k];
    log(p, 'storyboard', `↻ scene ${k + 1} regenerated: ${sc.template} → ${ns.template}${hint ? ` (hint: ${String(hint).slice(0, 60)})` : ''}${rep.fixes.length ? ` · ${rep.fixes.length} auto-fixes` : ''}`);
    save(p);
    return { project: publicProject(p), scene: ns, fixes: rep.fixes };
  } finally { regenerating.delete(id); }
}

// ---- publish ----------------------------------------------------------------------
// The queue (server/publish/queue.mjs) owns publishing; these wrappers keep the original project endpoints.
registerAdapter(youtubeAdapter);
Q.configure({
  getProject, projectDir,
  emit: (id, ev) => bus(id).emit('event', ev),
  notify: (id, type, data) => { const p = getProject(id); if (p) notifyProject(p, type, data); },
  onProjectChange: (id) => { const p = cache.get(id); if (p) bus(id).emit('event', { type: 'state', data: publicProject(p) }); },
  // an upload waits for a running thumbnail regeneration, then takes the design chosen at that moment
  beforeUpload: async (job) => { await thumbing.get(job.projectId)?.catch(() => {}); },
  thumbnailFor: (projectId) => { const opt = chosenThumbnail(getProject(projectId)); return opt ? { file: opt.file, gen: opt.gen || null } : null; },
  // a design chosen (or regenerated) while the video was uploading reaches it now, unless the job set its own
  // thumbnail or the user cancelled it (a cancel sends nothing more). The generation of the design is compared, not
  // the file name (every run writes thumb-1..3.jpg); a regeneration still running is waited for, then re-checked.
  onPublished: (job, { cancelled = false } = {}) => {
    if (cancelled || job.platform !== 'youtube' || job.metadata?.thumbnail) return;
    const p = getProject(job.projectId);
    if (!p) return;
    const opt = chosenThumbnail(p);
    if (thumbing.has(p.id) || (opt && !sameDesign(job.thumbnail, opt))) queueThumbnail(p, [job], { onlyIfStale: true }).catch(() => {});
  },
});
export const startPublishing = () => Q.init();

/** "Publish" in the render panel: one manual YouTube job (or the targets given). */
export function publishProject(id, { privacy, platforms, channels, metadata, scheduledAt, allowDuplicate = false } = {}) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  // channels: YouTube channel ids to publish to (one job each); none = the project's saved YouTube targets, so a saved
  // channel that is not linked waits for it ("awaiting account") instead of going to another channel
  const chans = Array.isArray(channels) ? channels.filter((c) => typeof c === 'string' && /^[\w-]{1,64}$/.test(c)).slice(0, 10) : [];
  const saved = Q.projectPublishing(p).targets.filter((t) => t.platform === 'youtube').map((t) => (t.accountId ? `youtube:${t.accountId}` : 'youtube'));
  const targets = Array.isArray(platforms) && platforms.length ? platforms : chans.length ? chans.map((c) => `youtube:${c}`) : saved.length ? saved : ['youtube'];
  const meta = { ...(metadata && typeof metadata === 'object' ? metadata : {}) };
  if (privacy) meta.youtube = { ...(meta.youtube || {}), privacy };
  const r = Q.createJobs({ projectId: id, targets, metadata: meta, scheduledAt, mode: 'manual', allowDuplicate: !!allowDuplicate, onInvalid: 'reject' });
  if (!r.jobs.length) throw Object.assign(httpError(r.refused[0]?.code === 'duplicate' ? 409 : 400, r.refused.map((x) => x.reason).join(' · ') || 'ما اتعملتش مهمة نشر'), { refused: r.refused });
  return { jobs: r.jobs.map(Q.J.publicJob), refused: r.refused };
}
/** Publishing mode (manual | review | auto) and targets; `publish: true/false` is the old switch (auto / manual). */
export function setPublishOption(id, on) { return setPublishing(id, { mode: on ? 'auto' : 'manual' }); }
export function setPublishing(id, { mode, targets } = {}) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  const o = { ...(p.options || {}) };
  if (mode !== undefined) {
    if (!Q.MODES.includes(mode)) throw httpError(400, 'publishMode must be manual, review or auto');
    o.publishMode = mode; o.publish = mode === 'auto';
  }
  if (targets !== undefined) {
    if (!Array.isArray(targets) || !targets.length || targets.some((t) => typeof t !== 'string' || !/^[a-z0-9-]{2,30}(:[\w-]{1,64})?$/.test(t))) throw httpError(400, 'publishTargets must be a list of platform ids (or platform:account)');
    o.publishTargets = [...new Set(targets)].slice(0, 10);
  }
  p.options = o;
  save(p);
  return p;
}
export function cancelPublish(id) { return Q.cancelProjectJobs(id); }

/** The render preset (server/platforms.mjs) that fits each publishing platform. */
export const VARIANT_PRESET = { youtube: 'youtube-shorts', tiktok: 'tiktok', instagram: 'instagram-reels', facebook: 'facebook-reels' };
/**
 * "Make a version for <platform>": the user's explicit choice (never automatic). It sets the export preset (aspect,
 * resolution, fps of that platform; the other export settings are kept) and renders again with the normal pipeline.
 * The new render replaces video.mp4 — the UI asks for confirmation first.
 */
export async function makeVariant(id, platform) {
  const preset = VARIANT_PRESET[platform];
  if (!preset || !PLATFORMS[preset]) throw httpError(400, 'unknown platform');
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  if (running.has(id)) throw httpError(409, 'المشروع شغال دلوقتي — استنى لما يخلص');
  if (Q.J.listJobs({ projectId: id }).some((j) => j.status === 'uploading')) throw httpError(409, 'فيه فيديو بيترفع من المشروع ده — استنى لما يخلص أو الغيه الأول');
  const { aspect, resolution, fps, platform: _old, ...keep } = p.edit?.export || {};
  await saveEdit(id, { edit: { export: { ...keep, platform: preset } } });
  log(p, 'render', `↻ نسخة لـ ${PLATFORMS[preset].name}: ${PLATFORMS[preset].aspect} · ${PLATFORMS[preset].resolution}p`);
  startPipeline(id); // a series project goes through the series queue, like the other re-runs
  return publicProject(getProject(id));
}

// ---- thumbnails ------------------------------------------------------------------
const thumbing = new Map(); // id → promise of the running generation
const thumbUploads = new Map(); // id → tail of the queued thumbnail uploads (a re-choice on a published video)
/** thumbnails exist and were made from the current render */
function thumbsFresh(p) {
  const t = p.thumbnails;
  return !!(t?.status === 'done' && t.options?.length && p.render?.at && t.renderAt === p.render.at
    && t.options.every((o) => fs.existsSync(path.join(projectDir(p.id), o.file))));
}
/** What thumb.html draws: text runs, the project's palette and title font, the stills. */
export function thumbData(p) {
  const typo = typographyFor(p.edit);
  const v = encodeURIComponent(p.thumbnails?.renderAt || p.render?.at || '');
  return {
    runs: titleRuns(thumbText(p)), seriesTag: getSettings().seriesTag || '',
    colors: resolvePalette(), font: facesFor(typo.font), weight: typo.titleWeight || 700,
    frames: [1, 2, 3].map((n) => `/api/projects/${encodeURIComponent(p.id)}/files/thumb-frame-${n}.jpg?v=${v}`),
  };
}
/** Makes the three designs from the rendered video. A second call while one runs joins it. */
export function generateThumbnails(id, { text } = {}) {
  const p = getProject(id);
  if (!p) return Promise.reject(httpError(404, 'project not found'));
  const video = path.join(projectDir(id), 'video.mp4');
  if (p.stages.render.status !== 'done' || !p.render || !fs.existsSync(video)) return Promise.reject(httpError(409, 'الصورة المصغّرة بتتعمل من الفيديو — استنى الرندر يخلص'));
  // a job already running may belong to an earlier render or another text: let it finish, then make sure the
  // designs match the current render (a plain second call for the same render just gets the finished designs)
  if (thumbing.has(id)) {
    return thumbing.get(id).catch(() => {}).then(() => {
      const cur = getProject(id);
      return cur && text === undefined && thumbsFresh(cur) ? cur.thumbnails : generateThumbnails(id, { text });
    });
  }
  const job = (async () => {
    await null; // the map entry below exists before anything here can fail and clean it up
    let prev = {};
    try {
      prev = p.thumbnails || {};
      p.thumbnails = { ...prev, text: thumbText(p, text), status: 'running', error: null };
      save(p);
      const renderAt = p.render.at || null;
      await cutStills(video, projectDir(id), { duration: p.render.duration, width: p.render.width, height: p.render.height });
      p.thumbnails.renderAt = renderAt; // thumbData() versions the still URLs with it
      const stamp = Date.now();
      const options = (await drawThumbnails(projectDir(id), (variant, i) => `http://127.0.0.1:${serverPort}/thumb.html?project=${encodeURIComponent(id)}&variant=${variant}&frame=${i + 1}&t=${stamp}`))
        .map((o) => ({ ...o, gen: String(stamp) })); // same file names every run: the generation tells two runs apart
      const chosen = Number.isInteger(prev.chosen) && prev.chosen < options.length ? prev.chosen : 0;
      Object.assign(p.thumbnails, { status: 'done', options, chosen, renderAt, at: new Date().toISOString() });
      log(p, 'render', `🖼 ${options.length} صور مصغّرة جاهزة (${options.map((o) => o.variant).join(' · ')})`);
      save(p);
      return p.thumbnails;
    } catch (e) {
      const msg = String(e.message || e).split('\n')[0].slice(0, 300); // Playwright appends the whole browser log
      p.thumbnails = { ...(p.thumbnails || prev), status: 'error', error: msg };
      try { log(p, 'render', `✖ الصورة المصغّرة: ${msg}`); save(p); } catch {}
      throw e;
    } finally { if (thumbing.get(id) === job) thumbing.delete(id); }
  })();
  thumbing.set(id, job);
  return job;
}
/** A line in the log of a pre-queue publication (p.publish), shown on the project like before. */
function plog(p, line) {
  p.publish = p.publish || { status: 'idle', log: [] };
  p.publish.log = p.publish.log || [];
  const entry = `[${new Date().toISOString().slice(11, 19)}] ${redact(line)}`;
  p.publish.log.push(entry); if (p.publish.log.length > 100) p.publish.log.splice(0, p.publish.log.length - 100);
}
/** An uploaded thumbnail result is this design: same file and, when both know it, the same generation. */
const sameDesign = (up, opt) => !!up && !up.error && up.file === opt.file && (!up.gen || !opt.gen || up.gen === opt.gen);
/** The chosen design's file name, or null (no finished designs). */
export function chosenThumbnail(p) {
  const t = p?.thumbnails, opt = t?.status === 'done' ? t.options?.[t.chosen ?? 0] : null;
  return opt && fs.existsSync(path.join(projectDir(p.id), opt.file)) ? opt : null;
}
/** Thumbnails for the current render, made now if they are missing or stale (a problem is logged, never thrown). */
export async function ensureThumbnails(id) {
  const p = getProject(id);
  if (!p || p.stages.render.status !== 'done' || thumbsFresh(p)) return;
  await generateThumbnails(id).catch((e) => log(p, 'render', `⚠ الصورة المصغّرة ما اتعملتش: ${e.message}`));
}
/** Picks one of the designs; on videos already on YouTube the new choice replaces their thumbnail there too. */
export async function chooseThumbnail(id, n) {
  const p = getProject(id);
  if (!p) throw httpError(404, 'project not found');
  const k = Number(n);
  if (p.thumbnails?.status !== 'done' || !Number.isInteger(k) || k < 0 || k >= (p.thumbnails.options?.length || 0)) throw httpError(400, 'اختيار صورة مش موجود');
  p.thumbnails.chosen = k;
  save(p);
  // jobs still uploading pick the new choice up when they are published (onPublished above)
  const published = Q.J.listJobs({ projectId: id, platform: 'youtube', status: 'published' }).filter((j) => j.remote?.id && !j.metadata?.thumbnail);
  // a video published before the queue existed lives only in p.publish (default channel)
  // (also next to newer jobs, unless one of them is that same video)
  const legacy = p.publish?.videoId && !Q.J.listJobs({ projectId: id }).some((j) => j.remote?.id === p.publish.videoId) ? [{ legacy: true, remote: { id: p.publish.videoId }, accountId: null }] : [];
  if (published.length || legacy.length) {
    const errors = await queueThumbnail(p, [...published, ...legacy]);
    if (errors.length) throw httpError(409, errors.join(' · '));
  }
  return publicProject(p);
}
/**
 * One thumbnail update at a time per project, each reading the choice when it starts (the last choice is the one on
 * YouTube), and each after any running regeneration (its designs are what gets uploaded). Resolves to the errors.
 */
function queueThumbnail(p, jobs, opts) {
  const id = p.id;
  const upload = (thumbUploads.get(id) || Promise.resolve()).then(() => thumbing.get(id)?.catch(() => {})).then(() => applyThumbnail(p, jobs, opts));
  const tail = upload.catch(() => {});
  thumbUploads.set(id, tail);
  tail.then(() => { if (thumbUploads.get(id) === tail) thumbUploads.delete(id); });
  return upload;
}
/** Sets the chosen design on each published video (each on its own channel); the result is kept on each job. */
async function applyThumbnail(p, jobs, { signal, onlyIfStale = false } = {}) {
  const t = p.thumbnails, opt = chosenThumbnail(p);
  const errors = [];
  for (const j0 of jobs) {
    const j = j0.legacy ? j0 : Q.J.getJob(j0.id) || j0;
    // a check queued after the upload: done already if the video got this very design meanwhile
    if (onlyIfStale && (!opt || sameDesign(j.thumbnail, opt))) continue;
    let result;
    if (!opt) {
      // no finished designs (a regeneration failed): say so instead of reporting a choice that never reached YouTube
      result = { error: t?.status === 'error' ? `الصور المصغّرة فشلت: ${t.error || ''} — اعملها تاني واختار` : 'مفيش صورة مصغّرة جاهزة' };
    } else {
      try {
        await setThumbnail(j.remote.id, path.join(projectDir(p.id), opt.file), { signal, channelId: j.accountId });
        result = { file: opt.file, ...(opt.gen ? { gen: opt.gen } : {}), at: new Date().toISOString() };
      } catch (e) { result = { error: e.message }; }
    }
    const line = result.error ? `⚠ الصورة المصغّرة ما اترفعتش: ${result.error}` : `🖼 الصورة المصغّرة اترفعت (${opt.variant})`;
    if (j.legacy) { p.publish.thumbnail = result; plog(p, line); }
    else {
      try { Q.J.patchJob(Q.J.getJob(j.id) || j, { thumbnail: result }, 'thumbnail'); } catch (e) { result = { error: e.message }; }
      Q.J.appendLog(Q.J.getJob(j.id) || j, line);
    }
    if (result.error) errors.push(`${j.accountName ? `«${j.accountName}»: ` : ''}${result.error}`);
  }
  if (!deleted.has(p.id)) save(p);
  return errors;
}


/** Subtitle export follows the project's trim and digit style. */
export function subtitleOptions(p) {
  const e = p.edit || {};
  // a chaptered video is always the joined chapters in order (trim/cuts/custom order are single-pass edits), so the
  // subtitles use one full segment and stay in sync with the rendered video
  const segments = p.chapters?.length ? [[0, Math.max(0.1, p.voice?.duration || 0)]] : renderData(p).segments;
  return { segments, digits: e.typography?.digits || getSettings().look.typography?.digits || 'latin' };
}

/** Everything render.html needs; times are resolved here so the page stays deterministic. */
export function renderData(p, { chapter = null } = {}) {
  const ch = chapter ? (p.chapters || []).find((x) => x.id === chapter) : null;
  if (chapter && !ch) throw httpError(404, `chapter ${chapter} not found`);
  // a chapter render gets the chapter's own words/storyboard/voice on a project-scoped view (asset and clip URLs
  // live under the project) plus the project's export settings
  const S = ch ? { ...ch, id: p.id, topic: p.topic, edit: chapterEdit(p.edit, ch), options: p.options } : p;
  if (!S.words || !S.storyboard) throw httpError(409, ch ? `chapter ${chapter}: storyboard is not ready` : 'storyboard is not ready');
  const E = effectiveEdit(S.edit);
  const L = layoutFor(E.export.aspect, E.export.resolution);
  const typo = typographyFor(S.edit);
  const lastEnd = S.words[S.words.length - 1]?.end || 0;
  // the joined chapters already carry the 0.6 s tail in each chapter video; a single render still gets one
  const joined = Array.isArray(S.chapters) && S.chapters.length > 0;
  const full = Math.max(S.voice?.duration || 0, lastEnd + 0.3) + (joined ? 0 : 0.6);
  const start = Math.min(E.trim.start, full - 1);
  const end = E.trim.end ? Math.min(E.trim.end, full) : full;
  let segments = E.sequence ? sequenceToSegments(E.sequence) : keptSegments(start, end, E.cuts); // custom order wins
  // only the default trim/cut path falls back; a custom sequence is validated (cleanSequence) and kept as is
  if (!E.sequence && outDuration(segments) < 0.5) segments = [[start, end]];
  const sc = S.storyboard.scenes;
  const scenes = sc.map((s, i) => ({
    ...s,
    start: i === 0 ? 0 : S.words[s.at].start,
    end: i + 1 < sc.length ? S.words[sc[i + 1].at].start : full,
    items: s.items.map((it) => ({ ...it, t: it.at != null ? S.words[it.at].start : null })),
    clip: S.clips?.[`scene-${i}`] ? clipRef(S, `scene-${i}`) : null,
  }));
  const media = {};
  const addMedia = (id) => {
    const a = id && getAsset(id);
    if (!a || media[id]) return;
    media[id] = { kind: a.kind, name: a.name, src: a.kind === 'image' ? `/api/assets/${id}/scaled?max=${Math.max(L.width, L.height)}` : `/api/assets/${id}/file`, width: a.width, height: a.height, duration: a.duration };
  };
  scenes.forEach((s) => addMedia(s.image));
  E.overlays.forEach((o) => addMedia(o.asset));
  return {
    id: p.id, title: S.script?.title || p.topic, seriesTag: getSettings().seriesTag, duration: outDuration(segments), start, end, full, segments, fps: E.export.fps,
    music: E.audio.music && getAsset(E.audio.music.asset) ? { src: `/api/assets/${E.audio.music.asset}/file`, volume: E.audio.music.volume, voiceVolume: E.audio.voiceVolume } : null,
    // a channel style replaces the palette (its theme and colours, blended by its intensity) — see server/style/apply.mjs
    theme: E.style?.palette ? { name: E.style.theme || getSettings().look.theme, colors: { ...resolvePalette(), ...E.style.palette }, grid: getSettings().look.grid !== false } : { name: getSettings().look.theme, colors: resolvePalette(), grid: getSettings().look.grid !== false },
    style: E.style ? { motion: E.style.motion, transitionSec: E.style.transitionSec, panDir: E.style.panDir, profileId: E.style.profileId, intensity: E.style.intensity } : null,
    layout: L, typography: typo, transition: E.transition,
    platform: E.export.platform ? { id: E.export.platform, ...PLATFORMS[E.export.platform], check: durationCheck(E.export.platform, outDuration(segments)) } : null,
    words: S.words.map(({ i, text, line, start: st, end: en }) => ({ i, text, line, start: st, end: en })),
    accents: S.storyboard.accents, scenes, icons: S.icons || {}, media,
    overlays: E.overlays.map((o) => ({ ...o, clip: S.clips?.[`ov-${o.id}`] ? clipRef(S, `ov-${o.id}`) : null })),
    fonts: { main: facesFor(typo.font), captions: facesFor(typo.captionFont) },
  };
}
const clipRef = (p, ref) => ({ ...p.clips[ref], url: `/api/projects/${p.id}/clips/${encodeURIComponent(p.clips[ref].key)}/` });
