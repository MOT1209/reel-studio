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
  awaiting_account: ['ready', 'scheduled', 'awaiting_review', 'cancelled', 'failed'],
  awaiting_review: ['ready', 'scheduled', 'awaiting_account', 'cancelled', 'failed'],
  ready: ['uploading', 'scheduled', 'awaiting_account', 'cancelled', 'failed'],
  scheduled: ['ready', 'uploading', 'awaiting_account', 'cancelled', 'failed'],
  uploading: ['published', 'recovering', 'failed', 'cancelled', 'awaiting_account'],
  recovering: ['uploading', 'ready', 'awaiting_account', 'cancelled', 'failed'],
  failed: ['ready', 'scheduled', 'awaiting_account', 'cancelled'], // retry
  published: [],
  cancelled: [],
};
export const canMove = (from, to) => from === to || (NEXT[from] || []).includes(to);

const FILE = () => path.join(DATA_DIR, 'publish', 'jobs.json');
let jobs = null; // id → job
const listeners = new Set();
export const onJobChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

function load() {
  if (jobs) return jobs;
  jobs = new Map();
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(FILE(), 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') slog('error', 'publish/jobs.json unreadable — starting empty', { err: e.message }); }
  for (const j of raw?.jobs || []) if (j?.id && STATUSES.includes(j.status)) jobs.set(j.id, j);
  return jobs;
}
function persist() {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  writeFileAtomic(FILE(), JSON.stringify({ version: 1, jobs: [...load().values()] }, null, 1), { mode: 0o600 });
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

export function findDuplicate(key) {
  return allJobs().find((j) => j.dedupeKey === key && (ACTIVE.has(j.status) || j.status === 'published')) || null;
}

export function insertJob(fields) {
  const now = new Date().toISOString();
  const job = {
    id: 'pj_' + crypto.randomBytes(8).toString('hex'),
    projectId: fields.projectId, platform: fields.platform, accountId: fields.accountId || null, accountName: fields.accountName || null,
    mode: fields.mode || 'manual', title: fields.title || '',
    video: fields.video, // { file: 'video.mp4', size, renderStamp, duration, width, height }
    metadata: fields.metadata || {},
    scheduledAt: fields.scheduledAt || null,
    status: fields.status || 'ready', progress: 0, attempts: 0, maxAttempts: fields.maxAttempts || 5, nextAttemptAt: null,
    error: null, warnings: fields.warnings || [], remote: null,
    dedupeKey: fields.dedupeKey, duplicateOf: fields.duplicateOf || null,
    session: null, log: [], history: [{ at: now, status: fields.status || 'ready', note: 'created' }],
    createdAt: now, updatedAt: now,
  };
  load().set(job.id, job);
  touch(job, 'created');
  return job;
}

function touch(job, why) {
  job.updatedAt = new Date().toISOString();
  persist();
  for (const fn of listeners) { try { fn(job, why); } catch (e) { slog('error', 'publish listener failed', { err: e.message }); } }
}

/** Status change through the transition table; anything else is a programming error (409 for the API). */
export function setStatus(job, status, { note = '', ...patch } = {}) {
  if (!canMove(job.status, status)) throw Object.assign(new Error(`ما ينفعش تنقل المهمة من «${job.status}» لـ «${status}»`), { status: 409 });
  const changed = job.status !== status;
  Object.assign(job, patch, { status });
  if (changed) { job.history.push({ at: new Date().toISOString(), status, note: String(note).slice(0, 200) }); if (job.history.length > 50) job.history.splice(0, job.history.length - 50); }
  touch(job, 'status');
  return job;
}

export function patchJob(job, patch, why = 'patch') { Object.assign(job, patch); touch(job, why); return job; }

/** Progress is frequent: memory first, disk at most every 2 s (the session offset is the durable part). */
let progressTimer = null;
export function setProgress(job, f) {
  job.progress = Math.max(0, Math.min(1, f));
  for (const fn of listeners) { try { fn(job, 'progress'); } catch {} }
  if (!progressTimer) progressTimer = setTimeout(() => { progressTimer = null; persist(); }, 2000);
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
  job.session = s ? seal(DATA_DIR, JSON.stringify(s)) : null;
  touch(job, 'session');
}

/** What the API and the browser see: no session, nothing sealed. */
export function publicJob(j) {
  if (!j) return null;
  const { session, ...rest } = j;
  return { ...rest, resumable: !!session };
}

export function removeJobsOfProject(projectId) {
  let n = 0;
  for (const [id, j] of load()) if (j.projectId === projectId && !['uploading'].includes(j.status)) { load().delete(id); n++; }
  if (n) persist();
  return n;
}
