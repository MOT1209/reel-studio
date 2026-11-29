// Publishing jobs: the model, the allowed status transitions, the duplicate key and the store.
// Store: data/publish/jobs.json, rewritten atomically on every change (a few hundred jobs at most for a local studio).
// Upload-session data (resumable URIs and the like) is sealed with the vault and never leaves this module
// except through sessionOf(): publicJob() strips it, and the logger knows the plain value as a secret.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, writeFileAtomic } from '../settings.mjs';
import { seal, open as unseal } from '../vault.mjs';
import { addSecret, log as slog } from '../logger.mjs';

export const STATUSES = ['awaiting_account', 'awaiting_review', 'ready', 'scheduled', 'uploading', 'recovering', 'published', 'failed', 'cancelled'];
export const ACTIVE = new Set(['awaiting_account', 'awaiting_review', 'ready', 'scheduled', 'uploading', 'recovering']);
export const TERMINAL = new Set(['published', 'failed', 'cancelled']);
export const EDITABLE = new Set(['awaiting_account', 'awaiting_review', 'ready', 'scheduled', 'failed']);

const NEXT = {
  awaiting_account: ['ready', 'scheduled', 'awaiting_review', 'cancelled', 'failed', 'published'],
  awaiting_review: ['ready', 'scheduled', 'awaiting_account', 'cancelled', 'failed'],
  ready: ['uploading', 'scheduled', 'awaiting_account', 'cancelled', 'failed'],
  scheduled: ['ready', 'uploading', 'awaiting_account', 'cancelled', 'failed'],
  uploading: ['published', 'recovering', 'failed', 'cancelled', 'awaiting_account'],
  recovering: ['uploading', 'ready', 'awaiting_account', 'cancelled', 'failed', 'published'],
  failed: ['ready', 'scheduled', 'awaiting_account', 'cancelled', 'published'], // retry; published = a video found in its session
  published: [],
  cancelled: [],
};
export const canMove = (from, to) => from === to || (NEXT[from] || []).includes(to);

const FILE = () => path.join(DATA_DIR, 'publish', 'jobs.json');
let jobs = null; // id → job
const listeners = new Set();
export const onJobChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

/** A job record as written by this module (the minimum the queue relies on). */
const validRecord = (j) => j && typeof j === 'object' && validJobId(j.id) && STATUSES.includes(j.status) && typeof j.projectId === 'string' && typeof j.platform === 'string'
  && Array.isArray(j.history) && Array.isArray(j.log);

/** File operations the store relies on (tests replace them to simulate a failing disk). */
export const _fsx = { rename: (a, b) => fs.renameSync(a, b), copy: (a, b) => fs.copyFileSync(a, b), write: (f, data, o) => writeFileAtomic(f, data, o) };

/**
 * Loads the store. Nothing is ever lost: a store that cannot be read (other than missing) is an error, not an empty
 * queue; a store that is not ours is moved aside first and only then replaced by an empty queue; a store with broken
 * records (or a repeated id) is copied aside whole before the valid records are used (the next write drops the broken ones).
 */
function load() {
  if (jobs) return jobs;
  const next = new Map();
  let text;
  try { text = fs.readFileSync(FILE(), 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') { jobs = next; return jobs; } // a fresh queue
    slog('error', 'publish/jobs.json cannot be read — publishing paused until it can', { err: e.message });
    throw Object.assign(new Error(`مش قادر أقرا مهام النشر من الجهاز: ${e.message}`), { status: 503, cause: e });
  }
  let raw;
  try { raw = JSON.parse(text); } catch { raw = undefined; }
  const ok = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.version === 1 && Array.isArray(raw.jobs);
  if (!ok) {
    const keep = `${FILE()}.corrupt-${Date.now()}`;
    try { _fsx.rename(FILE(), keep); }
    catch (e) {
      slog('error', 'publish/jobs.json is not a valid job store and could not be moved aside — publishing paused', { err: e.message });
      throw Object.assign(new Error(`ملف مهام النشر بايظ ومش قادر أحفظه على جنب: ${e.message}`), { status: 503, cause: e });
    }
    slog('error', 'publish/jobs.json is not a valid job store — moved aside, starting empty', { keptAs: path.basename(keep) });
    jobs = next;
    return jobs;
  }
  let bad = 0;
  for (const j of raw.jobs) { if (validRecord(j) && !next.has(j.id)) next.set(j.id, j); else bad++; } // a repeated id: the first record wins
  if (bad) {
    const keep = `${FILE()}.backup-${Date.now()}`;
    try { _fsx.copy(FILE(), keep); }
    catch (e) {
      slog('error', 'publish/jobs.json has broken records and could not be backed up — publishing paused', { err: e.message });
      throw Object.assign(new Error(`ملف مهام النشر فيه سجلات بايظة ومش قادر أعمل نسخة منه: ${e.message}`), { status: 503, cause: e });
    }
    slog('warn', `publish/jobs.json: ${bad} unreadable job record(s) skipped — the whole file was kept`, { keptAs: path.basename(keep) });
  }
  jobs = next;
  return jobs;
}
function persist() {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  _fsx.write(FILE(), JSON.stringify({ version: 1, jobs: [...load().values()] }, null, 1), { mode: 0o600 });
}
/**
 * Applies a change to a job and writes the store; if the write fails (disk full, permissions) the job is put back the
 * way it was, so memory never holds a state that is not on disk. Listeners hear only about saved changes.
 */
function commit(job, mutate, why) {
  const before = structuredClone(job);
  mutate();
  job.updatedAt = new Date().toISOString();
  try { persist(); }
  catch (e) {
    for (const k of Object.keys(job)) if (!(k in before)) delete job[k];
    Object.assign(job, before);
    throw Object.assign(new Error(`مش قادر أحفظ حالة النشر على الجهاز: ${e.message}`), { status: 507, cause: e });
  }
  for (const fn of listeners) { try { fn(job, why); } catch (e) { slog('error', 'publish listener failed', { err: e.message }); } }
}
/** Forget the in-memory copy (tests use it to simulate a restart). */
export function _reload() { jobs = null; load(); }

export const validJobId = (id) => typeof id === 'string' && /^pj_[a-f0-9]{16}$/.test(id);
export const getJob = (id) => (validJobId(id) ? load().get(id) || null : null);
export const allJobs = () => [...load().values()];

/** Same project, platform, account and render → same key. */
export const dedupeKey = ({ projectId, platform, accountId, renderStamp }) => [projectId, platform, accountId || '-', renderStamp || '-'].join('|');

/** Queue order: scheduled time (or creation time), then creation time. */
export const orderKey = (j) => `${j.scheduledAt || j.createdAt}|${j.createdAt}`;

export function listJobs({ projectId, platform, status, accountId } = {}) {
  const st = status ? new Set(String(status).split(',')) : null;
  return allJobs()
    .filter((j) => (!projectId || j.projectId === projectId) && (!platform || j.platform === platform) && (!accountId || j.accountId === accountId) && (!st || st.has(j.status)))
    .sort((a, b) => orderKey(a).localeCompare(orderKey(b)));
}

export function findDuplicate(key, { except = null } = {}) {
  return allJobs().find((j) => j.id !== except && j.dedupeKey === key && (ACTIVE.has(j.status) || j.status === 'published')) || null;
}

function newJob(fields, now) {
  return {
    id: 'pj_' + crypto.randomBytes(8).toString('hex'),
    projectId: fields.projectId, platform: fields.platform, accountId: fields.accountId || null, accountName: fields.accountName || null,
    mode: fields.mode || 'manual', title: fields.title || '',
    video: fields.video, // { file: 'video.mp4', size, renderStamp, duration, width, height }
    metadata: fields.metadata || {},
    scheduledAt: fields.scheduledAt || null,
    status: fields.status || 'ready', progress: 0, attempts: 0, maxAttempts: fields.maxAttempts || 5, nextAttemptAt: null,
    error: fields.error || null, warnings: fields.warnings || [], remote: null,
    dedupeKey: fields.dedupeKey, duplicateOf: fields.duplicateOf || null,
    session: null, log: [], history: [{ at: now, status: fields.status || 'ready', note: 'created' }],
    createdAt: now, updatedAt: now,
  };
}
/** Inserts several jobs in one write: all of them are saved, or none (a failed write leaves the queue as it was). */
export function insertJobs(list) {
  const now = new Date().toISOString();
  const made = list.map((f) => newJob(f, now));
  for (const j of made) load().set(j.id, j);
  try { if (made.length) persist(); }
  catch (e) {
    for (const j of made) load().delete(j.id);
    throw Object.assign(new Error(`مش قادر أحفظ مهمة النشر على الجهاز: ${e.message}`), { status: 507, cause: e });
  }
  for (const job of made) for (const fn of listeners) { try { fn(job, 'created'); } catch (e) { slog('error', 'publish listener failed', { err: e.message }); } }
  return made;
}
export const insertJob = (fields) => insertJobs([fields])[0];

export function setStatus(job, status, { note = '', ...patch } = {}) {
  if (!canMove(job.status, status)) throw Object.assign(new Error(`ما ينفعش تنقل المهمة من «${job.status}» لـ «${status}»`), { status: 409 });
  commit(job, () => {
    const changed = job.status !== status;
    Object.assign(job, patch, { status });
    if (changed) { job.history.push({ at: new Date().toISOString(), status, note: String(note).slice(0, 200) }); if (job.history.length > 50) job.history.splice(0, job.history.length - 50); }
  }, 'status');
  return job;
}

export function patchJob(job, patch, why = 'patch') { commit(job, () => Object.assign(job, patch), why); return job; }

/** Progress is frequent: memory first, disk at most every 2 s (the session offset is the durable part). */
let progressTimer = null;
export function setProgress(job, f) {
  job.progress = Math.max(0, Math.min(1, f));
  for (const fn of listeners) { try { fn(job, 'progress'); } catch {} }
  if (!progressTimer) {
    progressTimer = setTimeout(() => {
      progressTimer = null;
      // a failed write here only loses a progress figure; the next update tries again (never crash the server from a timer)
      try { persist(); } catch (e) { slog('warn', 'publish progress not saved', { err: e.message }); }
    }, 2000);
    progressTimer.unref?.();
  }
}

export function appendLog(job, line) {
  const entry = `[${new Date().toISOString().slice(11, 19)}] ${line}`;
  job.log.push(entry); if (job.log.length > 100) job.log.splice(0, job.log.length - 100);
  for (const fn of listeners) { try { fn(job, 'log', entry); } catch {} }
  return entry;
}

// ---- upload sessions (secret) ---------------------------------------------------------
export function sessionOf(job) {
  if (!job.session) return null;
  try {
    const s = JSON.parse(unseal(DATA_DIR, job.session, 'upload session') || 'null');
    if (s?.uri) addSecret(s.uri);
    return s;
  } catch { return null; }
}
export function setSession(job, s) {
  if (s?.uri) addSecret(s.uri);
  const sealed = s ? seal(DATA_DIR, JSON.stringify(s)) : null;
  commit(job, () => { job.session = sealed; }, 'session');
}

/** What the API and the browser see: no session, nothing sealed. */
export function publicJob(j) {
  if (!j) return null;
  const { session, ...rest } = j;
  return { ...rest, resumable: !!session };
}

export function removeJobsOfProject(projectId) {
  const removed = [];
  for (const [id, j] of load()) if (j.projectId === projectId && j.status !== 'uploading') { load().delete(id); removed.push(j); }
  if (!removed.length) return 0;
  try { persist(); }
  catch (e) {
    for (const j of removed) load().set(j.id, j); // memory stays what is on disk
    throw Object.assign(new Error(`مش قادر أحفظ حالة النشر على الجهاز: ${e.message}`), { status: 507, cause: e });
  }
  return removed.length;
}
