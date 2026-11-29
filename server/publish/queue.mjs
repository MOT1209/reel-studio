// The publishing queue: creates jobs for a project, runs them through their platform adapter in order, retries
// transient failures with exponential backoff, resumes interrupted uploads after a restart, and applies the
// project's publishing mode (manual / review / auto) when a render finishes.
// Projects are reached through configure() (pipeline.mjs owns them), so this module has no import cycle.
import fs from 'node:fs';
import path from 'node:path';
import { getSettings } from '../settings.mjs';
import { log as slog, redact } from '../logger.mjs';
import * as J from './jobs.mjs';
import { getAdapter, capabilitiesOf } from './registry.mjs';

export const MODES = ['manual', 'review', 'auto'];
const err = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

let deps = {
  getProject: () => null, projectDir: () => '', emit: () => {}, notify: () => {}, onProjectChange: () => {},
  beforeUpload: async () => {}, thumbnailFor: () => null, onPublished: () => {},
};
export function configure(d) { deps = { ...deps, ...d }; }

const running = new Map(); // job id → { ctl, promise }
const deferred = new Map(); // job id → time before which it is not started again (a write failed; memory only)
const pendingPublished = new Map(); // job id → { r, acct }: uploaded, but the "published" write failed
const defer = (id) => deferred.set(id, Date.now() + Math.max(1000, backoffBase() * 4));

/** Records a finished upload ("published" and dropping the session are one write). false = the write failed. */
function recordPublished(job, r, acct) {
  try {
    // a stop in between can never lose both the session (which knows the video id) and the result,
    // so a resumed job never uploads the video twice
    J.setStatus(job, 'published', { session: null, thumbnail: r.thumbnail || null, progress: 1, remote: { id: r.remoteId, url: r.url, privacy: r.privacy || null, at: new Date().toISOString() }, warnings: [...(job.warnings || []), ...(r.warnings || [])], note: 'published' });
  } catch (e) {
    if (e.status !== 507) throw e;
    slog('error', 'publish result not saved', { job: job.id, err: e.message });
    return false;
  }
  pendingPublished.delete(job.id); deferred.delete(job.id);
  jlog(job, `✔ اتنشر: ${r.url}${r.privacy ? ` (${r.privacy})` : ''}`);
  try { deps.onPublished(job); } catch (e) { slog('warn', 'after-publish hook failed', { job: job.id, err: e.message }); }
  for (const w of r.warnings || []) jlog(job, `⚠ ${w}`);
  deps.notify(job.projectId, 'project.published', { platform: job.platform, job: job.id, videoId: r.remoteId, url: r.url, privacy: r.privacy || null, account: acct?.name || job.accountName || null });
  return true;
}
let timer = null, started = false, stopping = false;

const concurrency = () => Math.max(1, Math.min(4, Number(process.env.RS_PUBLISH_CONCURRENCY) || 2));
const backoffBase = () => Math.max(10, Number(process.env.RS_PUBLISH_BACKOFF_MS) || 5000);
export function backoffDelay(attempt, retryAfterMs = 0) {
  const d = Math.min(10 * 60e3, backoffBase() * 2 ** Math.max(0, attempt - 1));
  return Math.max(retryAfterMs, Math.round(d * (1 + Math.random() * 0.2)));
}

/** Is this account (or, with none named, any account) connected for the platform? → the account record or null. */
export function linkedAccount(platform, accountId) {
  const st = getAdapter(platform)?.status();
  if (!st?.linked) return null;
  if (st.accounts?.length) return accountId ? st.accounts.find((a) => a.id === accountId) || null : st.account || st.accounts[0];
  return !accountId || !st.account?.id || st.account.id === accountId ? st.account || { id: accountId, name: null } : null;
}

// ---- events → project SSE + webhooks --------------------------------------------------
J.onJobChange((job, why, line) => {
  if (why === 'log') deps.emit(job.projectId, { type: 'log', data: { stage: 'publish', platform: job.platform, job: job.id, line } });
  else if (why === 'progress') deps.emit(job.projectId, { type: 'progress', data: { stage: 'publish', platform: job.platform, job: job.id, frame: Math.round(job.progress * 100), total: 100 } });
  else deps.onProjectChange(job.projectId); // a 'state' event with the new publish summary
});
function jlog(job, line) {
  const clean = redact(String(line));
  J.appendLog(job, clean);
  if (/^✖/.test(clean)) slog('warn', clean, { project: job.projectId, platform: job.platform, job: job.id });
}

// ---- startup / shutdown ----------------------------------------------------------------
/** Boot recovery: an upload that was running when the process stopped resumes from its saved session. */
export function init() {
  if (started) return;
  started = true; stopping = false;
  let all;
  try { all = J.allJobs(); }
  catch (e) {
    // the store cannot be read: publishing waits (nothing is replaced) and tries again
    started = false;
    const t = setTimeout(init, 10e3); t.unref?.();
    return;
  }
  for (const j of all) {
    if (j.status === 'uploading') {
      J.setStatus(j, 'recovering', { note: 'interrupted (server restarted)', nextAttemptAt: new Date().toISOString() });
      jlog(j, '↻ السيرفر اتقفل أثناء الرفع — هنكمّل من آخر جزء وصل');
    }
  }
  schedule(0);
}
export async function shutdown() {
  stopping = true;
  deferred.clear(); pendingPublished.clear();
  clearTimeout(timer); timer = null;
  const all = [...running.values()];
  for (const r of all) r.ctl.abort('shutdown');
  await Promise.all(all.map((r) => r.promise.catch(() => {})));
  started = false;
  return all.length;
}
/** Tests: drop memory state and start again as if the process had restarted. */
export async function _restart() { await shutdown(); J._reload(); init(); }

// ---- the worker ------------------------------------------------------------------------
function dueAt(j) {
  if (j.status === 'ready') return 0;
  if (j.status === 'scheduled') return Date.parse(j.scheduledAt) || 0;
  if (j.status === 'recovering') return Date.parse(j.nextAttemptAt) || 0;
  return null;
}
function schedule(ms) {
  if (stopping) return;
  clearTimeout(timer);
  timer = setTimeout(tick, Math.max(0, ms));
  timer.unref?.();
}
function tick() {
  timer = null;
  if (stopping) return;
  const now = Date.now();
  const lanes = new Set([...running.keys()].map((id) => { const j = J.getJob(id); return j ? `${j.platform}|${j.accountId}` : ''; }));
  let next = Infinity;
  for (const [id, until] of deferred) if (until <= now) deferred.delete(id); else next = Math.min(next, until - now);
  for (const [id, { r, acct }] of pendingPublished) {
    const j = J.getJob(id);
    if (!j || deferred.has(id)) continue;
    if (!recordPublished(j, r, acct)) defer(id);
  }
  for (const j of J.listJobs()) {
    const due = dueAt(j);
    if (due === null || running.has(j.id) || deferred.has(j.id) || pendingPublished.has(j.id)) continue;
    if (due > now) { next = Math.min(next, due - now); continue; }
    const lane = `${j.platform}|${j.accountId}`;
    if (running.size >= concurrency() || lanes.has(lane)) { next = Math.min(next, 1000); continue; } // one upload per account at a time
    lanes.add(lane);
    start(j);
  }
  if (next !== Infinity) schedule(Math.min(next, 60e3));
}

function start(job) {
  const ctl = new AbortController();
  const promise = runJob(job, ctl)
    .catch((e) => {
      // a status write failed before anything was sent (disk full, store unreadable): wait before trying this job
      // again, without another write (that is what failed)
      defer(job.id);
      slog('error', 'publishing job could not start', { job: job.id, err: e.message });
    })
    .finally(() => { running.delete(job.id); schedule(0); });
  running.set(job.id, { ctl, promise });
}

async function runJob(job, ctl) {
  const adapter = getAdapter(job.platform);
  if (!adapter) { J.setStatus(job, 'failed', { error: { code: 'not_implemented', message: `${job.platform}: النشر على المنصة دي لسه مش متاح` } }); return; }
  const acct = linkedAccount(job.platform, job.accountId);
  if (!acct) {
    J.setStatus(job, 'awaiting_account', { note: 'account not connected' });
    jlog(job, `⏸ مستني ربط حساب ${capabilitiesOf(job.platform)?.name || job.platform}${job.accountName ? ` «${job.accountName}»` : ''}`);
    return;
  }
  const project = deps.getProject(job.projectId);
  const file = project ? path.join(deps.projectDir(job.projectId), job.video?.file || 'video.mp4') : null;
  if (!file || !fs.existsSync(file)) { J.setStatus(job, 'failed', { error: { code: 'missing_video', message: 'ملف الفيديو مش موجود — اعمل رندر تاني' } }); return; }
  const resumed = !!job.session;
  J.setStatus(job, 'uploading', { attempts: job.attempts + 1, error: null, nextAttemptAt: null, note: resumed ? 'resume' : 'start' });
  jlog(job, `▶ ${resumed ? 'استكمال' : 'رفع'} على ${capabilitiesOf(job.platform)?.name || job.platform} «${acct.name || job.accountName || '?'}» — محاولة ${job.attempts}/${job.maxAttempts}`);
  try {
    await deps.beforeUpload(job);
    const r = await adapter.upload(job, {
      file, signal: ctl.signal, thumbnail: deps.thumbnailFor(job.projectId),
      onProgress: (f) => J.setProgress(job, f),
      session: { get: () => J.sessionOf(job), set: (s) => J.setSession(job, s), clear: () => J.setSession(job, null) },
      log: (line) => jlog(job, line),
    });
    // "published" and dropping the upload session are one write: a stop in between can never lose both the session
    // (which knows the video id) and the result, so a resumed job never uploads the video twice
    if (!recordPublished(job, r, acct)) {
      // the video exists but the result could not be saved: keep it in memory and try again later; the job never
      // becomes failed (that would allow a fresh upload), and after a restart its session still holds the video id
      pendingPublished.set(job.id, { r, acct });
      defer(job.id);
      jlog(job, '⚠ الفيديو اترفع بس مش قادر أحفظ النتيجة على الجهاز — هحاول تاني');
    }
  } catch (e) {
    const reason = ctl.signal.aborted ? ctl.signal.reason : null;
    if (reason === 'cancel') {
      if (job.session) J.setSession(job, null);
      J.setStatus(job, 'cancelled', { note: 'cancelled by user' });
      jlog(job, '■ النشر اتلغى');
      return;
    }
    if (reason === 'shutdown') {
      J.setStatus(job, 'recovering', { note: 'shutdown', attempts: Math.max(0, job.attempts - 1), nextAttemptAt: new Date().toISOString() });
      jlog(job, '⏸ السيرفر بيقفل — الرفع هيكمل لما يشتغل تاني');
      return;
    }
    const msg = redact(e.message || String(e));
    const error = { code: e.code || 'upload_failed', message: msg, retryable: !!e.retryable, at: new Date().toISOString() };
    if (e.code === 'auth') {
      J.setStatus(job, 'awaiting_account', { error, note: 'auth' });
      jlog(job, `✖ ${msg}`);
    } else if (e.retryable && job.attempts < job.maxAttempts) {
      const wait = backoffDelay(job.attempts, e.retryAfterMs || 0);
      J.setStatus(job, 'recovering', { error, nextAttemptAt: new Date(Date.now() + wait).toISOString(), note: error.code });
      jlog(job, `↻ ${msg} — محاولة تانية بعد ${Math.round(wait / 1000)} ث`);
    } else {
      J.setStatus(job, 'failed', { error, note: error.code });
      jlog(job, `✖ ${msg}`);
      deps.notify(job.projectId, 'project.publish.failed', { platform: job.platform, job: job.id, error: msg });
    }
  }
}

// ---- job creation ---------------------------------------------------------------------
/** What the adapters need to know about the rendered file. */
export function mediaOf(project) {
  const file = path.join(deps.projectDir(project.id), 'video.mp4');
  let st = null;
  try { st = fs.statSync(file); } catch {}
  const r = project.render || {};
  return {
    file: 'video.mp4', dir: deps.projectDir(project.id), size: st?.size || 0, exists: !!st,
    duration: r.duration || null, width: r.width || null, height: r.height || null, aspect: r.aspect || null, codec: r.codec || 'h264', format: 'mp4',
    renderStamp: `${project.stages?.render?.endedAt || ''}|${st ? Math.round(st.mtimeMs) : ''}|${st?.size || ''}`,
  };
}

function normTargets(targets) {
  const list = Array.isArray(targets) ? targets : targets ? [targets] : [];
  return list.map((t) => {
    if (typeof t !== 'string') return t;
    const i = t.indexOf(':'); // "youtube:UCxxxx" = a specific channel; "youtube" = the default one
    return i > 0 ? { platform: t.slice(0, i), accountId: t.slice(i + 1) } : { platform: t };
  }).filter((t) => t && typeof t.platform === 'string' && (t.accountId == null || /^[\w-]{1,64}$/.test(t.accountId))).slice(0, 10);
}
function parseWhen(v) {
  if (v == null || v === '') return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw err(400, 'ميعاد النشر مش صالح');
  return new Date(t).toISOString();
}

/**
 * Creates one job per target. Returns { jobs, refused: [{ platform, reason, duplicateOf? }] }.
 * onInvalid: 'reject' → 400 (manual request), 'fail' → a failed job the user can see (auto), 'keep' → stays for review.
 */
export function createJobs({ projectId, targets, metadata = {}, scheduledAt = null, mode = 'manual', allowDuplicate = false, onInvalid = 'reject' }) {
  const project = deps.getProject(projectId);
  if (!project) throw err(404, 'project not found');
  if (project.stages?.render?.status !== 'done' || !project.render) throw err(409, 'الرندر لسه ما خلصش');
  const media = mediaOf(project);
  if (!media.exists) throw err(409, 'ملف الفيديو مش موجود — اعمل رندر تاني');
  const when = parseWhen(scheduledAt);
  const list = normTargets(targets);
  if (!list.length) throw err(400, 'اختار منصة واحدة على الأقل');
  if (!MODES.includes(mode)) throw err(400, 'mode must be manual, review or auto');
  const out = { jobs: [], refused: [] };
  const seen = new Set();
  for (const t of list) {
    const adapter = getAdapter(t.platform);
    const caps = capabilitiesOf(t.platform);
    if (!caps) { out.refused.push({ platform: t.platform, reason: 'منصة مش معروفة' }); continue; }
    if (!adapter) { out.refused.push({ platform: t.platform, reason: `${caps.name}: النشر على المنصة دي لسه مش متاح في النسخة دي`, code: 'not_implemented' }); continue; }
    const st = adapter.status();
    const acct = linkedAccount(t.platform, t.accountId);
    const accountId = t.accountId || acct?.id || null;
    const known = acct || (st.accounts || []).find((a) => a.id === accountId);
    const key = J.dedupeKey({ projectId, platform: t.platform, accountId, renderStamp: media.renderStamp });
    if (seen.has(key)) continue;
    seen.add(key);
    const dup = J.findDuplicate(key);
    if (dup && !allowDuplicate) { out.refused.push({ platform: t.platform, reason: dup.status === 'published' ? 'الفيديو ده اتنشر قبل كده على نفس الحساب' : 'فيه مهمة نشر شغالة لنفس الفيديو على نفس الحساب', code: 'duplicate', duplicateOf: dup.id }); continue; }
    const meta = adapter.prepare(project, { ...(metadata.common || {}), ...(metadata[t.platform] || {}) }, getSettings());
    const draft = { platform: t.platform, accountId, metadata: meta, video: media, scheduledAt: when };
    const v = adapter.validate(draft, media);
    let status = mode === 'review' ? 'awaiting_review' : !acct ? 'awaiting_account' : when && Date.parse(when) > Date.now() ? 'scheduled' : 'ready';
    let error = null;
    if (v.errors.length) {
      if (onInvalid === 'reject') throw err(400, v.errors.join(' · '), { errors: v.errors });
      error = { code: 'invalid_metadata', message: v.errors.join(' · '), retryable: false };
      if (onInvalid === 'fail') status = 'failed';
    }
    const job = J.insertJob({
      projectId, platform: t.platform, accountId, accountName: known?.name || null, mode, title: meta.title || '',
      video: { file: media.file, size: media.size, renderStamp: media.renderStamp, duration: media.duration, width: media.width, height: media.height },
      metadata: meta, scheduledAt: when, status, dedupeKey: key, duplicateOf: dup?.id || null, warnings: v.warnings,
    });
    if (error) J.patchJob(job, { error });
    jlog(job, status === 'awaiting_account' ? `⏸ مستني ربط حساب ${caps.name}` : status === 'awaiting_review' ? '⏸ مستني موافقتك قبل النشر' : status === 'scheduled' ? `🕒 متجدول ${when}` : status === 'failed' ? `✖ ${error.message}` : '• في الطابور');
    for (const w of v.warnings) jlog(job, `⚠ ${w}`);
    out.jobs.push(job);
  }
  schedule(0);
  return out;
}

// ---- actions --------------------------------------------------------------------------
function need(id) {
  const j = J.getJob(id);
  if (!j) throw err(404, 'publishing job not found');
  return j;
}
/** Where a job goes once it may run (works on a job or on a job-with-pending-edits). */
function readyStatus(job) {
  if (!linkedAccount(job.platform, job.accountId)) return 'awaiting_account';
  return job.scheduledAt && Date.parse(job.scheduledAt) > Date.now() ? 'scheduled' : 'ready';
}
function revalidate(job) {
  const adapter = getAdapter(job.platform);
  const project = deps.getProject(job.projectId);
  if (!adapter || !project) throw err(409, 'المشروع أو المنصة مش موجودين');
  const v = adapter.validate(job, mediaOf(project));
  if (v.errors.length) throw err(400, v.errors.join(' · '), { errors: v.errors });
  return v.warnings;
}

export async function cancelJob(id) {
  const j = need(id);
  if (J.TERMINAL.has(j.status)) throw err(409, 'المهمة خلصت بالفعل');
  const r = running.get(id);
  if (r) { r.ctl.abort('cancel'); return r.promise.then(() => J.publicJob(j)); }
  if (j.session) J.setSession(j, null);
  J.setStatus(j, 'cancelled', { note: 'cancelled by user' });
  jlog(j, '■ النشر اتلغى');
  return Promise.resolve(J.publicJob(j));
}

export function retryJob(id) {
  const j = need(id);
  if (!['failed', 'recovering', 'awaiting_account'].includes(j.status)) throw err(409, 'ينفع تعيد المحاولة على مهمة فشلت بس');
  if (running.has(id)) throw err(409, 'المهمة شغالة بالفعل');
  // another job may have published (or be publishing) the same video on the same account since this one failed;
  // only a copy the user asked for explicitly ("publish another copy") may go anyway
  const dup = j.duplicateOf ? null : J.findDuplicate(j.dedupeKey, { except: j.id });
  if (dup) throw err(409, dup.status === 'published' ? 'الفيديو ده اتنشر بالفعل على نفس الحساب من مهمة تانية' : 'فيه مهمة تانية شغالة لنفس الفيديو على نفس الحساب', { duplicateOf: dup.id });
  const warnings = revalidate(j);
  J.setStatus(j, readyStatus(j), { attempts: 0, error: null, nextAttemptAt: null, warnings, note: 'retry' });
  jlog(j, '↻ إعادة محاولة');
  schedule(0);
  return J.publicJob(j);
}

export function updateJob(id, { metadata, scheduledAt } = {}) {
  const j = need(id);
  if (!J.EDITABLE.has(j.status) || running.has(id)) throw err(409, 'ما ينفعش تعدّل مهمة بترفع أو خلصت');
  const adapter = getAdapter(j.platform);
  const project = deps.getProject(j.projectId);
  if (!adapter || !project) throw err(409, 'المشروع أو المنصة مش موجودين');
  const patch = {};
  if (metadata && typeof metadata === 'object') { patch.metadata = adapter.prepare(project, { ...j.metadata, ...metadata }, getSettings()); patch.title = patch.metadata.title || j.title; }
  if (scheduledAt !== undefined) patch.scheduledAt = parseWhen(scheduledAt);
  const v = adapter.validate({ ...j, ...patch }, mediaOf(project));
  if (v.errors.length) throw err(400, v.errors.join(' · '), { errors: v.errors });
  // a saved resumable session carries the metadata it was opened with: an edit must start a new upload to take effect
  // a saved session carries the metadata it was opened with: an edit drops it in the same write, so the edit and
  // a fresh upload always go together (a failed write keeps both the old metadata and the old session)
  const dropSession = !!(patch.metadata && j.session);
  J.patchJob(j, { ...patch, ...(dropSession ? { session: null } : {}), warnings: v.warnings, error: j.error?.code === 'invalid_metadata' ? null : j.error });
  if (dropSession) jlog(j, '↻ البيانات اتغيرت — الرفع هيبدأ من الأول عشان التعديل يوصل');
  if (['ready', 'scheduled'].includes(j.status)) J.setStatus(j, readyStatus(j), { note: 'edited' });
  jlog(j, '✎ البيانات اتعدلت');
  schedule(0);
  return J.publicJob(j);
}

export function approveJob(id, edits = {}) {
  const j = need(id);
  if (j.status !== 'awaiting_review') throw err(409, 'المهمة مش مستنية مراجعة');
  const adapter = getAdapter(j.platform), project = deps.getProject(j.projectId);
  if (!adapter || !project) throw err(409, 'المشروع أو المنصة مش موجودين');
  const patch = {};
  if (edits.metadata && typeof edits.metadata === 'object') { patch.metadata = adapter.prepare(project, { ...j.metadata, ...edits.metadata }, getSettings()); patch.title = patch.metadata.title || j.title; }
  if (edits.scheduledAt !== undefined) patch.scheduledAt = parseWhen(edits.scheduledAt);
  const v = adapter.validate({ ...j, ...patch }, mediaOf(project)); // nothing is changed if the edit is invalid
  if (v.errors.length) throw err(400, v.errors.join(' · '), { errors: v.errors });
  // the edits and the approval are one write: a failed write leaves the job exactly as it was
  J.setStatus(j, readyStatus({ ...j, ...patch }), { ...patch, warnings: v.warnings, error: null, note: 'approved' });
  jlog(j, '✔ اتوافق على النشر');
  schedule(0);
  return J.publicJob(j);
}

export function rejectJob(id) {
  const j = need(id);
  if (j.status !== 'awaiting_review') throw err(409, 'المهمة مش مستنية مراجعة');
  J.setStatus(j, 'cancelled', { note: 'rejected in review' });
  jlog(j, '✖ اترفض في المراجعة');
  return J.publicJob(j);
}

/** "Publish another copy": same video and settings, a new job. */
export function duplicateJob(id) {
  const j = need(id);
  const r = createJobs({ projectId: j.projectId, targets: [{ platform: j.platform, accountId: j.accountId }], metadata: { [j.platform]: j.metadata }, mode: 'manual', allowDuplicate: true });
  if (!r.jobs.length) throw err(409, r.refused[0]?.reason || 'ما اتعملتش مهمة');
  return J.publicJob(r.jobs[0]);
}

/** A platform account was linked or unlinked: waiting jobs move on. */
export function accountsChanged(platform) {
  let n = 0;
  for (const j of J.listJobs({ platform, status: 'awaiting_account' })) {
    const acct = linkedAccount(platform, j.accountId);
    if (!acct) continue;
    // binding the account changes the duplicate key: a job for the same video on that account may exist already
    const accountId = j.accountId || acct.id;
    const key = J.dedupeKey({ projectId: j.projectId, platform, accountId, renderStamp: j.video?.renderStamp });
    const dup = j.duplicateOf ? null : J.findDuplicate(key, { except: j.id });
    if (dup) {
      J.setStatus(j, 'cancelled', { accountId, dedupeKey: key, duplicateOf: dup.id, note: 'duplicate after account link' });
      jlog(j, `■ اتلغت: نفس الفيديو ${dup.status === 'published' ? 'اتنشر' : 'في الطابور'} بالفعل على «${acct.name || ''}»`);
      continue;
    }
    J.setStatus(j, j.scheduledAt && Date.parse(j.scheduledAt) > Date.now() ? 'scheduled' : 'ready', { accountId, dedupeKey: key, accountName: acct.name || j.accountName, error: null, note: 'account linked' });
    jlog(j, `✔ الحساب اتربط «${acct.name || ''}» — المهمة دخلت الطابور`);
    n++;
  }
  schedule(0);
  return n;
}

/** Cancels a project's jobs: every active one, or only those in the given statuses. */
export function cancelProjectJobs(projectId, { statuses = null } = {}) {
  const want = statuses ? new Set(statuses) : J.ACTIVE;
  return Promise.all(J.listJobs({ projectId }).filter((j) => want.has(j.status)).map((j) => cancelJob(j.id).catch(() => {})));
}

// ---- publishing modes ----------------------------------------------------------------
/** The project's mode and targets (older projects only have options.publish: true/false). */
export function projectPublishing(p) {
  const o = p.options || {};
  const mode = MODES.includes(o.publishMode) ? o.publishMode : o.publish ? 'auto' : 'manual';
  const targets = normTargets(o.publishTargets).length ? normTargets(o.publishTargets) : [{ platform: 'youtube' }];
  return { mode, targets };
}

/** Called once a render finished. Manual: nothing. Review: jobs wait for approval. Auto: jobs are queued. */
export function onRenderComplete(projectId) {
  const p = deps.getProject(projectId);
  if (!p) return { jobs: [], refused: [] };
  const { mode, targets } = projectPublishing(p);
  if (mode === 'manual') return { jobs: [], refused: [] };
  try {
    const r = createJobs({ projectId, targets, mode, onInvalid: mode === 'auto' ? 'fail' : 'keep' });
    for (const x of r.refused) if (x.code !== 'duplicate') slog('warn', 'auto-publish refused', { project: projectId, platform: x.platform, reason: x.reason });
    return r;
  } catch (e) {
    slog('warn', 'auto-publish failed', { project: projectId, err: e.message });
    return { jobs: [], refused: [{ platform: '*', reason: e.message }] };
  }
}

// ---- the project's publish summary (the old p.publish shape) ---------------------------
const LEGACY = { uploading: 'running', recovering: 'running', published: 'done', failed: 'error' };
export function projectSummary(p) {
  const jobs = J.listJobs({ projectId: p.id }).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!jobs.length) {
    const old = p.publish || { status: 'idle', log: [] };
    // a pre-queue upload that was running when the server stopped is not running any more
    return old.status === 'running' ? { ...old, status: 'error', error: 'interrupted (server restarted)' } : { ...old, jobs: [] };
  }
  const yt = jobs.filter((j) => j.platform === 'youtube');
  const cur = [...jobs].reverse().find((j) => J.ACTIVE.has(j.status)) || jobs[jobs.length - 1];
  const lastDone = [...(yt.length ? yt : jobs)].reverse().find((j) => j.status === 'published');
  return {
    status: LEGACY[cur.status] || (cur.status === 'cancelled' ? 'idle' : cur.status),
    jobStatus: cur.status, job: cur.id, platform: cur.platform, progress: cur.progress, error: cur.error?.message || null,
    videoId: lastDone?.remote?.id || null, url: lastDone?.remote?.url || null, privacy: lastDone?.remote?.privacy || null,
    channel: lastDone ? { id: lastDone.accountId, title: lastDone.accountName } : null, at: lastDone?.remote?.at || null,
    thumbnail: lastDone?.thumbnail || null,
    log: cur.log, jobs: jobs.map(J.publicJob),
  };
}

export { J };
