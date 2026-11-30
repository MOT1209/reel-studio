// Publishing core (server/publish/*): jobs, queue order, multiple platforms, duplicates, cancel, retry/backoff,
// status transitions, persistence across a restart. Uses fake platform adapters only — nothing leaves the machine.
//   node tools/publish-core-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-pubcore-'));
Object.assign(process.env, { RS_DATA_DIR: path.join(TMP, 'data'), RS_PUBLISH_BACKOFF_MS: '20', RS_PUBLISH_CONCURRENCY: '2', RS_VAULT_KEY: Buffer.alloc(32, 7).toString('base64') });

const P = await import('../server/pipeline.mjs');
const Q = await import('../server/publish/queue.mjs');
const R = await import('../server/publish/registry.mjs');
const J = Q.J;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 5000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await sleep(10); }
}
let n = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); n++; console.log('✔', name); } catch (e) { failed++; console.log('✖', name, '—', e.stack?.split('\n').slice(0, 3).join(' | ')); }
}

/** A fake platform: upload() waits on a gate when asked, can fail on purpose, and records what it was given. */
function fake(id) {
  const a = {
    id, linked: true, calls: [], gate: null, failures: [], order: [],
    status: () => ({ configured: true, linked: a.linked, account: a.linked ? { id: `${id}-acct`, name: `حساب ${id}` } : null }),
    prepare: (p, o = {}) => ({ title: o.title ?? (p.script?.title || p.topic), description: o.description ?? '', privacy: o.privacy || 'private' }),
    validate: (job) => ({ errors: job.metadata.title ? [] : ['العنوان فاضي'], warnings: job.video?.width > job.video?.height ? ['الفيديو عرضي'] : [] }),
    async upload(job, ctx) {
      a.calls.push({ job: job.id, resumed: ctx.session.get() });
      a.order.push(job.projectId);
      if (!ctx.session.get()) ctx.session.set({ uri: `https://upload.example/${id}/SECRET-SESSION-${job.id}`, offset: 0 });
      ctx.onProgress(0.5);
      if (a.gate) await new Promise((res, rej) => { a.gate.push(res); ctx.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }); });
      const f = a.failures.shift();
      if (f) throw Object.assign(new Error(f.message || 'boom'), f);
      ctx.onProgress(1);
      return { remoteId: 'r-' + job.id.slice(-6), url: `https://${id}.example/v/${job.id}`, privacy: job.metadata.privacy };
    },
  };
  R.registerAdapter(a);
  return a;
}
const A = fake('fake-a'), B = fake('fake-b');

function renderedProject(topic, { width = 1080, height = 1920 } = {}) {
  const p = P.createProject({ topic, seconds: 30, options: { publishMode: 'manual' } });
  p.stages.render.status = 'done'; p.stages.render.endedAt = new Date().toISOString();
  p.render = { duration: 30, width, height, aspect: width > height ? '16:9' : '9:16', fps: 30, frames: 900 };
  fs.writeFileSync(path.join(P.projectDir(p.id), 'video.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(4096, 1)]));
  return p;
}
const job = (id) => J.getJob(id);

Q.init();

await test('registry: every target platform is listed; only those with an adapter are implemented', async () => {
  const caps = R.capabilities();
  for (const k of ['youtube', 'tiktok', 'facebook', 'instagram']) assert.ok(caps[k], k);
  assert.equal(caps.youtube.implemented, true);
  assert.equal(caps.tiktok.implemented, false);
  assert.equal(caps['fake-a'].implemented, true);
  assert.deepEqual(caps.youtube.privacy, ['private', 'unlisted', 'public']);
});

await test('registry: data/publish/capabilities.json overrides a field without code changes', async () => {
  fs.mkdirSync(path.join(process.env.RS_DATA_DIR, 'publish'), { recursive: true });
  fs.writeFileSync(path.join(process.env.RS_DATA_DIR, 'publish', 'capabilities.json'), JSON.stringify({ youtube: { limits: { titleMax: 70 } } }));
  assert.equal(R.capabilitiesOf('youtube').limits.titleMax, 70);
  assert.equal(R.capabilitiesOf('youtube').limits.descriptionMaxBytes, 5000, 'other fields kept');
  fs.rmSync(path.join(process.env.RS_DATA_DIR, 'publish', 'capabilities.json'));
});

await test('job: created ready, uploaded, published with the remote id/url; the API copy has no session', async () => {
  const p = renderedProject('مهمة أولى');
  const r = Q.createJobs({ projectId: p.id, targets: ['fake-a'] });
  assert.equal(r.jobs.length, 1);
  const j = r.jobs[0];
  for (const k of ['id', 'projectId', 'platform', 'accountId', 'video', 'metadata', 'scheduledAt', 'status', 'progress', 'attempts', 'error', 'remote', 'createdAt', 'updatedAt']) assert.ok(k in j, k);
  assert.equal(j.accountId, 'fake-a-acct');
  await until('published', () => job(j.id).status === 'published');
  assert.match(job(j.id).remote.url, /^https:\/\/fake-a\.example\/v\//);
  assert.equal(job(j.id).progress, 1);
  assert.equal(job(j.id).session, null, 'session dropped after success');
  assert.ok(!('session' in J.publicJob(job(j.id))));
  assert.deepEqual(job(j.id).history.map((h) => h.status), ['ready', 'uploading', 'published']);
});

await test('multiple platforms: one job each; a platform with no adapter is refused with a reason', async () => {
  const p = renderedProject('منصات كتير');
  const r = Q.createJobs({ projectId: p.id, targets: ['fake-a', 'fake-b', 'tiktok', 'nope'] });
  assert.deepEqual(r.jobs.map((j) => j.platform).sort(), ['fake-a', 'fake-b']);
  assert.equal(r.refused.find((x) => x.platform === 'tiktok').code, 'not_implemented');
  assert.ok(r.refused.find((x) => x.platform === 'nope'));
  await until('both published', () => r.jobs.every((j) => job(j.id).status === 'published'));
});

await test('duplicates: the same render on the same account is refused; "publish another copy" is allowed', async () => {
  const p = renderedProject('تكرار');
  const first = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  const again = Q.createJobs({ projectId: p.id, targets: ['fake-a'] });
  assert.equal(again.jobs.length, 0);
  assert.equal(again.refused[0].code, 'duplicate');
  assert.equal(again.refused[0].duplicateOf, first.id);
  await until('published', () => job(first.id).status === 'published');
  assert.equal(Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).refused[0].code, 'duplicate', 'a published one also counts');
  const copy = Q.createJobs({ projectId: p.id, targets: ['fake-a'], allowDuplicate: true }).jobs[0];
  assert.equal(copy.duplicateOf, first.id);
  assert.equal(Q.createJobs({ projectId: p.id, targets: ['fake-a', 'fake-a'], allowDuplicate: true }).jobs.length, 1, 'one request never makes two of the same');
  await until('copy published', () => job(copy.id).status === 'published');
  await until('nothing left running', () => J.allJobs().every((j) => !['ready', 'uploading', 'recovering'].includes(j.status))); // the next test blocks uploads
});

await test('queue order: one upload per account at a time, earliest scheduled time first', async () => {
  A.gate = []; A.order = [];
  const ps = [renderedProject('ترتيب ١'), renderedProject('ترتيب ٢'), renderedProject('ترتيب ٣')];
  const t = Date.now();
  // created in the order 2, 0, 1 but scheduled (all in the past) 0 < 1 < 2
  const ids = [[2, -1000], [0, -3000], [1, -2000]].map(([k, dt]) => Q.createJobs({ projectId: ps[k].id, targets: ['fake-a'], scheduledAt: new Date(t + dt).toISOString() }).jobs[0].id);
  await until('first upload started', () => A.gate.length === 1);
  await sleep(80);
  assert.equal(A.gate.length, 1, 'only one upload at a time on the same account');
  for (let k = 0; k < 3; k++) { await until(`upload ${k}`, () => A.gate.length); A.gate.shift()(); await sleep(30); }
  await until('all published', () => ids.every((id) => job(id).status === 'published'));
  assert.deepEqual(A.order, ps.map((p) => p.id));
  A.gate = null;
});

await test('cancel: a running upload stops, its session is dropped; a queued job is cancelled at once', async () => {
  A.gate = [];
  const p = renderedProject('إلغاء'), q = renderedProject('إلغاء ٢');
  const run = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  const waiting = Q.createJobs({ projectId: q.id, targets: ['fake-a'] }).jobs[0];
  await until('running', () => job(run.id).status === 'uploading' && A.gate.length);
  assert.ok(job(run.id).session, 'session stored while uploading');
  assert.equal((await Q.cancelJob(waiting.id)).status, 'cancelled');
  assert.equal((await Q.cancelJob(run.id)).status, 'cancelled');
  assert.equal(job(run.id).session, null);
  await assert.rejects(Q.cancelJob(run.id), /خلصت/);
  A.gate = null;
});

await test('status transitions: only the table\'s moves are allowed', async () => {
  assert.ok(J.canMove('ready', 'uploading'));
  assert.ok(J.canMove('uploading', 'recovering'));
  assert.ok(!J.canMove('published', 'ready'));
  assert.ok(!J.canMove('cancelled', 'uploading'));
  const p = renderedProject('انتقالات');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  await until('published', () => job(j.id).status === 'published');
  assert.throws(() => J.setStatus(job(j.id), 'ready'), (e) => e.status === 409);
});

await test('retry: transient errors back off and retry; a permanent error fails; manual retry publishes', async () => {
  A.failures = [{ message: 'HTTP 503', retryable: true, code: 'server' }, { message: 'network reset', retryable: true, code: 'network' }];
  const p = renderedProject('إعادة');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  await until('published after retries', () => job(j.id).status === 'published', 8000);
  assert.equal(job(j.id).attempts, 3);
  assert.ok(job(j.id).history.filter((h) => h.status === 'recovering').length === 2);
  assert.ok(A.calls.filter((c) => c.job === j.id)[1].resumed, 'the retry resumed the same session');

  A.failures = [{ message: 'invalid video', retryable: false, code: 'rejected' }];
  const q = renderedProject('فشل');
  const k = Q.createJobs({ projectId: q.id, targets: ['fake-a'] }).jobs[0];
  await until('failed', () => job(k.id).status === 'failed');
  assert.equal(job(k.id).error.code, 'rejected');
  Q.retryJob(k.id);
  await until('published after manual retry', () => job(k.id).status === 'published');

  A.failures = Array.from({ length: 9 }, () => ({ message: 'HTTP 500', retryable: true }));
  const r = renderedProject('حد المحاولات');
  const l = Q.createJobs({ projectId: r.id, targets: ['fake-a'] }).jobs[0];
  await until('gives up after maxAttempts', () => job(l.id).status === 'failed', 10000);
  assert.equal(job(l.id).attempts, 5);
  A.failures = [];
});

await test('no account: the job waits visibly and starts when the account is connected', async () => {
  B.linked = false;
  const p = renderedProject('حساب');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-b'] }).jobs[0];
  assert.equal(j.status, 'awaiting_account');
  await sleep(60);
  assert.equal(job(j.id).status, 'awaiting_account', 'not skipped, not run');
  B.linked = true;
  assert.equal(Q.accountsChanged('fake-b'), 1);
  await until('published', () => job(j.id).status === 'published');
});

await test('schedule: a future job waits; moving its time to now starts it; edits are validated', async () => {
  const p = renderedProject('جدولة');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'], scheduledAt: new Date(Date.now() + 3600e3).toISOString() }).jobs[0];
  assert.equal(j.status, 'scheduled');
  assert.throws(() => Q.updateJob(j.id, { metadata: { title: '' } }), (e) => e.status === 400);
  assert.equal(job(j.id).metadata.title, 'جدولة', 'a refused edit changes nothing');
  Q.updateJob(j.id, { metadata: { title: 'عنوان جديد' }, scheduledAt: new Date(Date.now() - 1000).toISOString() });
  await until('published', () => job(j.id).status === 'published');
  assert.equal(job(j.id).metadata.title, 'عنوان جديد');
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['fake-b'], scheduledAt: 'tomorrow-ish' }), (e) => e.status === 400);
});

await test('validation: a manual request with invalid metadata is refused (400) and creates nothing', async () => {
  const p = renderedProject('بيانات');
  const before = J.allJobs().length;
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['fake-a'], metadata: { 'fake-a': { title: '' } } }), (e) => e.status === 400);
  assert.equal(J.allJobs().length, before);
  assert.throws(() => Q.createJobs({ projectId: 'missing-1', targets: ['fake-a'] }), (e) => e.status === 404);
  const q = P.createProject({ topic: 'من غير رندر', seconds: 30 });
  assert.throws(() => Q.createJobs({ projectId: q.id, targets: ['fake-a'] }), (e) => e.status === 409);
});

await test('restart: an upload interrupted by a shutdown resumes its saved session; jobs survive on disk, the session is sealed', async () => {
  A.gate = [];
  const p = renderedProject('إعادة تشغيل');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  const waiting = Q.createJobs({ projectId: renderedProject('في الطابور').id, targets: ['fake-b'], scheduledAt: new Date(Date.now() + 3600e3).toISOString() }).jobs[0];
  await until('uploading', () => job(j.id).status === 'uploading' && A.gate.length);
  const disk = fs.readFileSync(path.join(process.env.RS_DATA_DIR, 'publish', 'jobs.json'), 'utf8');
  assert.ok(!disk.includes('SECRET-SESSION'), 'session URI sealed on disk');
  A.gate = null;
  await Q._restart(); // shutdown (abort) → forget memory → load from disk → boot recovery
  assert.notEqual(job(j.id), j, 'reloaded from disk');
  assert.equal(job(waiting.id).status, 'scheduled', 'queued jobs kept their state');
  await until('published after restart', () => job(j.id).status === 'published');
  const calls = A.calls.filter((c) => c.job === j.id);
  assert.equal(calls.length, 2);
  assert.match(calls[1].resumed.uri, /SECRET-SESSION/, 'resumed with the saved session');
  assert.equal(job(j.id).attempts, 1, 'a shutdown does not use up an attempt');
});

await test('project summary: p.publish keeps its old shape (status/url/videoId) from the jobs', async () => {
  const p = renderedProject('ملخص');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  await until('published', () => job(j.id).status === 'published');
  const s = P.publicProject(P.getProject(p.id)).publish;
  assert.equal(s.status, 'done');
  assert.equal(s.url, job(j.id).remote.url);
  assert.equal(s.jobs.length, 1);
  const legacy = P.createProject({ topic: 'قديم', seconds: 30 });
  legacy.publish = { status: 'running', log: [] };
  assert.equal(Q.projectSummary(legacy).status, 'error', 'an old "running" upload from before a restart is not shown as running');
});

await test('delete project: its jobs are cancelled and removed', async () => {
  const p = renderedProject('مسح');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-b'], scheduledAt: new Date(Date.now() + 3600e3).toISOString() }).jobs[0];
  await P.deleteProject(p.id);
  assert.equal(job(j.id), null);
});

const PUB = path.join(process.env.RS_DATA_DIR, 'publish');

await test('review fixes: a jobs.json that is not a job store is moved aside, never overwritten', async () => {
  await Q.shutdown();
  const file = path.join(PUB, 'jobs.json');
  const keep = fs.readFileSync(file);
  fs.writeFileSync(file, '{"jobs":{}}');
  J._reload();
  assert.equal(J.allJobs().length, 0, 'starts empty instead of crashing');
  const aside = fs.readdirSync(PUB).filter((f) => f.startsWith('jobs.json.corrupt-'));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(PUB, aside[0]), 'utf8'), '{"jobs":{}}', 'the original bytes are kept for recovery');
  fs.rmSync(path.join(PUB, aside[0]));
  fs.writeFileSync(file, keep);
  J._reload(); Q.init();
  assert.ok(J.allJobs().length > 0, 'the real store loads again');
});

await test('review fixes: a failed write leaves memory unchanged (no phantom job, no unsaved status)', async () => {
  B.gate = null;
  const p = renderedProject('قرص ممتلي');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-b'], scheduledAt: new Date(Date.now() + 3600e3).toISOString() }).jobs[0];
  const file = path.join(PUB, 'jobs.json');
  const saved = fs.readFileSync(file);
  fs.rmSync(file); fs.mkdirSync(file); fs.writeFileSync(path.join(file, 'x'), ''); // every write now fails
  try {
    const before = J.allJobs().length;
    assert.throws(() => Q.createJobs({ projectId: renderedProject('تاني').id, targets: ['fake-b'] }), (e) => e.status === 507);
    assert.equal(J.allJobs().length, before, 'the job that could not be saved is not in the queue');
    assert.throws(() => J.setStatus(J.getJob(j.id), 'cancelled'), (e) => e.status === 507);
    assert.equal(J.getJob(j.id).status, 'scheduled', 'status rolled back');
  } finally { fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, saved); }
  await Q.cancelJob(j.id);
});

await test('review fixes: retrying a failed job is refused when another job already published the same video', async () => {
  A.failures = [{ message: 'rejected', retryable: false, code: 'rejected' }];
  const p = renderedProject('بديل');
  const first = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  await until('failed', () => job(first.id).status === 'failed');
  const second = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0]; // a failed job does not block a new one
  await until('published', () => job(second.id).status === 'published');
  assert.throws(() => Q.retryJob(first.id), (e) => e.status === 409 && e.duplicateOf === second.id);
});

await test('review fixes: linking the account updates the duplicate key; a job for an already published video is cancelled', async () => {
  B.linked = false;
  const p = renderedProject('ربط متأخر');
  const waiting = Q.createJobs({ projectId: p.id, targets: ['fake-b'] }).jobs[0];
  assert.equal(waiting.status, 'awaiting_account');
  B.linked = true;
  const other = Q.createJobs({ projectId: p.id, targets: ['fake-b'] }).jobs[0]; // same video, account now known
  await until('published', () => job(other.id).status === 'published');
  Q.accountsChanged('fake-b');
  assert.equal(job(waiting.id).status, 'cancelled');
  assert.equal(job(waiting.id).duplicateOf, other.id);
  assert.match(job(waiting.id).dedupeKey, /fake-b-acct/);
});

await test('review fixes: editing the metadata of a failed job drops its upload session (the new metadata must be sent)', async () => {
  A.failures = [{ message: 'later', retryable: false, code: 'rejected' }];
  const p = renderedProject('تعديل بعد فشل');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  await until('failed', () => job(j.id).status === 'failed');
  assert.ok(job(j.id).session, 'the failed upload kept its session');
  Q.updateJob(j.id, { metadata: { title: 'عنوان جديد' } });
  assert.equal(job(j.id).session, null);
  Q.retryJob(j.id);
  await until('published', () => job(j.id).status === 'published');
  assert.equal(A.calls.filter((c) => c.job === j.id).at(-1).resumed, null, 'a fresh upload, not the old session');
});

await test('review fixes: invalid capability overrides are ignored, valid partial ones still apply', async () => {
  const f = path.join(PUB, 'capabilities.json');
  fs.writeFileSync(f, 'null');
  assert.deepEqual(R.capabilitiesOf('youtube').privacy, ['private', 'unlisted', 'public']);
  fs.writeFileSync(f, JSON.stringify({ youtube: { privacy: null, limits: { titleMax: 'long', tagsTotalMax: 400 } }, tiktok: 5 }));
  const c = R.capabilitiesOf('youtube');
  assert.deepEqual(c.privacy, ['private', 'unlisted', 'public'], 'null does not replace a list');
  assert.equal(c.limits.titleMax, 100, 'a string does not replace a number');
  assert.equal(c.limits.tagsTotalMax, 400, 'a valid partial override applies');
  assert.equal(R.capabilitiesOf('tiktok').name, 'TikTok');
  fs.rmSync(f);
});

// ---- round 2 of the review ---------------------------------------------------------------
const STORE = path.join(PUB, 'jobs.json');
/** Makes every write of the store fail (the file becomes a directory); returns a function that undoes it. */
function breakStore() {
  const saved = fs.readFileSync(STORE);
  fs.rmSync(STORE); fs.mkdirSync(STORE); fs.writeFileSync(path.join(STORE, 'x'), '');
  return () => { fs.rmSync(STORE, { recursive: true, force: true }); fs.writeFileSync(STORE, saved); };
}

await test('round 2: a store that cannot be read is an error, never an empty queue', async () => {
  await Q.shutdown();
  const fix = breakStore();
  try {
    assert.throws(() => J._reload(), (e) => e.status === 503);
    assert.ok(fs.statSync(STORE).isDirectory(), 'nothing replaced it');
  } finally { fix(); }
  J._reload(); Q.init();
  assert.ok(J.allJobs().length > 0);
});

await test('round 2: an invalid store whose move aside fails is kept and reported, never replaced', async () => {
  await Q.shutdown();
  const saved = fs.readFileSync(STORE);
  const realRename = J._fsx.rename;
  J._fsx.rename = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  fs.writeFileSync(STORE, '{"version":1,"jobs":"oops"}');
  try {
    assert.throws(() => J._reload(), (e) => e.status === 503);
    assert.equal(fs.readFileSync(STORE, 'utf8'), '{"version":1,"jobs":"oops"}');
  } finally { J._fsx.rename = realRename; fs.writeFileSync(STORE, saved); }
  J._reload(); Q.init();
});

await test('round 2: broken records are skipped only after the whole file was copied aside', async () => {
  await Q.shutdown();
  const saved = fs.readFileSync(STORE, 'utf8');
  const raw = JSON.parse(saved);
  raw.jobs.push({ id: 'broken', status: 'weird' });
  const text = JSON.stringify(raw);
  fs.writeFileSync(STORE, text);
  J._reload();
  assert.equal(J.allJobs().length, raw.jobs.length - 1);
  const backups = fs.readdirSync(PUB).filter((f) => f.startsWith('jobs.json.backup-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(PUB, backups[0]), 'utf8'), text, 'the broken record is kept in the copy');
  fs.rmSync(path.join(PUB, backups[0]));
  // and when the copy cannot be made, nothing is loaded (and nothing will be written over it)
  const realCopy = J._fsx.copy;
  J._fsx.copy = () => { throw new Error('ENOSPC'); };
  try { assert.throws(() => J._reload(), (e) => e.status === 503); } finally { J._fsx.copy = realCopy; }
  fs.writeFileSync(STORE, saved);
  J._reload(); Q.init();
});

await test('round 2: approval edits and project cleanup roll back with a failed write', async () => {
  const p = renderedProject('مراجعة وقرص ممتلي');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-b'], mode: 'review', onInvalid: 'keep' }).jobs[0];
  assert.equal(j.status, 'awaiting_review');
  const fix = breakStore();
  try {
    assert.throws(() => Q.approveJob(j.id, { metadata: { title: 'عنوان جديد' } }), (e) => e.status === 507);
    assert.equal(job(j.id).status, 'awaiting_review');
    assert.equal(job(j.id).metadata.title, 'مراجعة وقرص ممتلي', 'the edit did not stay in memory');
    assert.throws(() => J.removeJobsOfProject(p.id), (e) => e.status === 507);
    assert.ok(job(j.id), 'the job is still in the queue');
  } finally { fix(); }
  Q.rejectJob(j.id);
});

await test('round 2: a metadata edit and dropping the upload session are one write', async () => {
  A.failures = [{ message: 'later', retryable: false, code: 'rejected' }];
  const p = renderedProject('تعديل في كتابة واحدة');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
  await until('failed', () => job(j.id).status === 'failed');
  const session = job(j.id).session;
  assert.ok(session);
  const fix = breakStore();
  try {
    assert.throws(() => Q.updateJob(j.id, { metadata: { title: 'جديد' } }), (e) => e.status === 507);
    assert.equal(job(j.id).session, session, 'session kept');
    assert.notEqual(job(j.id).metadata.title, 'جديد', 'metadata kept');
  } finally { fix(); }
  const writes = await writesDuring(() => Q.updateJob(j.id, { metadata: { title: 'جديد' } }));
  assert.equal(writes, 1, 'the edit and the dropped session are a single write');
  assert.equal(job(j.id).session, null);
  assert.equal(job(j.id).metadata.title, 'جديد');
});

await test('round 2: a failed "uploading" write does not restart the job in a loop', async () => {
  let calls = 0;
  const realStatus = B.status;
  const p = renderedProject('حلقة كتابة');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-b'], scheduledAt: new Date(Date.now() + 250).toISOString() }).jobs[0];
  B.status = () => { calls++; return realStatus(); };
  const fix = breakStore();
  try {
    await sleep(900);
    assert.ok(calls <= 1, `started ${calls} times in 650 ms`);
    assert.equal(job(j.id).status, 'scheduled', 'nothing changed in memory');
  } finally { fix(); B.status = realStatus; }
  await until('published once the disk works again', () => job(j.id).status === 'published', 5000);
});

await test('round 2: a failed "published" write never leads to a second upload; the result is recorded later', async () => {
  const p = renderedProject('نتيجة ما اتحفظتش');
  let fix = null;
  const before = A.calls.length;
  const realUpload = A.upload;
  A.upload = async (jb, ctx) => { const r = await realUpload(jb, ctx); fix = breakStore(); return r; }; // the disk fails right after the upload
  try {
    const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
    await until('uploaded', () => fix);
    await sleep(300);
    assert.notEqual(job(j.id).status, 'failed', 'not failed (a failed job could be uploaded again)');
    assert.equal(job(j.id).status, 'uploading');
    fix(); fix = null;
    await until('recorded', () => job(j.id).status === 'published', 5000);
    assert.equal(A.calls.length - before, 1, 'uploaded exactly once');
  } finally { A.upload = realUpload; if (fix) fix(); }
});

await test('round 2: an override cannot set a required limit to null', async () => {
  const f = path.join(PUB, 'capabilities.json');
  fs.writeFileSync(f, JSON.stringify({ youtube: { limits: { titleMax: null, tagsTotalMax: 400 } }, instagram: { media: { maxSec: null } } }));
  try {
    assert.equal(R.capabilitiesOf('youtube').limits.titleMax, 100);
    assert.equal(R.capabilitiesOf('youtube').limits.tagsTotalMax, 400);
  } finally { fs.rmSync(f); }
});

// ---- round 3 of the review ---------------------------------------------------------------
/** Counts the store writes made while fn runs. */
async function writesDuring(fn) {
  const real = J._fsx.write;
  let n = 0;
  J._fsx.write = (...a) => { n++; return real(...a); };
  try { await fn(); } finally { J._fsx.write = real; }
  return n;
}

await test('round 3: a repeated job id is backed up; the first record wins', async () => {
  await Q.shutdown();
  const saved = fs.readFileSync(STORE, 'utf8');
  const raw = JSON.parse(saved);
  const first = raw.jobs[0];
  raw.jobs.push({ ...first, title: 'نسخة مكررة' });
  const text = JSON.stringify(raw);
  fs.writeFileSync(STORE, text);
  J._reload();
  assert.equal(J.getJob(first.id).title, first.title, 'first record kept');
  const backups = fs.readdirSync(PUB).filter((f) => f.startsWith('jobs.json.backup-'));
  assert.equal(backups.length, 1, 'the whole file was copied aside');
  assert.equal(fs.readFileSync(path.join(PUB, backups[0]), 'utf8'), text);
  fs.rmSync(path.join(PUB, backups[0]));
  fs.writeFileSync(STORE, saved);
  J._reload();
  assert.equal(fs.readdirSync(PUB).filter((f) => f.startsWith('jobs.json.backup-')).length, 0, 'unique ids: no backup');
  Q.init();
});

await test('round 3: an edit is one write; a new time and its queue status are saved together', async () => {
  const p = renderedProject('تعديل الميعاد');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-b'], scheduledAt: new Date(Date.now() + 3600e3).toISOString() }).jobs[0];
  assert.equal(j.status, 'scheduled');
  const fix = breakStore();
  try {
    assert.throws(() => Q.updateJob(j.id, { scheduledAt: new Date(Date.now() - 1000).toISOString(), metadata: { title: 'جديد' } }), (e) => e.status === 507);
    assert.equal(job(j.id).status, 'scheduled');
    assert.ok(Date.parse(job(j.id).scheduledAt) > Date.now(), 'the old time is kept with the old status');
  } finally { fix(); }
  const writes = await writesDuring(() => Q.updateJob(j.id, { scheduledAt: new Date(Date.now() + 7200e3).toISOString(), metadata: { title: 'جديد' } }));
  assert.equal(writes, 1, 'metadata, time and status in one write');
  assert.equal(job(j.id).metadata.title, 'جديد');
  await Q.cancelJob(j.id);
});

await test('round 3: approving a review job created before the account was linked binds that account', async () => {
  B.linked = false;
  const p = renderedProject('مراجعة قبل الربط');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-b'], mode: 'review', onInvalid: 'keep' }).jobs[0];
  assert.equal(j.status, 'awaiting_review');
  assert.equal(j.accountId, null);
  B.linked = true;
  Q.approveJob(j.id);
  assert.equal(job(j.id).accountId, 'fake-b-acct', 'account bound in the approval');
  assert.ok(job(j.id).dedupeKey.includes('fake-b-acct'), 'duplicate key follows the account');
  await until('published', () => job(j.id).status === 'published');
  // a second review job for the same render: approving it finds the published one
  B.linked = false;
  const k = Q.createJobs({ projectId: p.id, targets: ['fake-b'], mode: 'review', onInvalid: 'keep', allowDuplicate: false }).jobs[0];
  B.linked = true;
  assert.ok(k, 'created (not yet bound, so not a duplicate yet)');
  Q.approveJob(k.id);
  assert.equal(job(k.id).status, 'cancelled');
  assert.equal(job(k.id).duplicateOf, j.id);
});

await test('round 3: a non-positive description limit override is ignored by generation and validation alike', async () => {
  const f = path.join(PUB, 'capabilities.json');
  fs.writeFileSync(f, JSON.stringify({ youtube: { limits: { descriptionMaxBytes: 0, titleMax: 90 } } }));
  try {
    assert.equal(R.capabilitiesOf('youtube').limits.descriptionMaxBytes, 5000);
    assert.equal(R.capabilitiesOf('youtube').limits.titleMax, 90);
    const yt = R.getAdapter('youtube');
    const v = yt.validate({ metadata: { title: 'x', description: 'وصف قصير', privacy: 'private', madeForKids: false } }, {});
    assert.ok(!v.errors.some((e) => /الوصف/.test(e)), v.errors.join());
  } finally { fs.rmSync(f); }
});

await test('round 3: a failed recovery write at startup is retried; nothing starts before it is saved', async () => {
  await Q.shutdown();
  const p = renderedProject('استرجاع بعد قرص بايظ');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'], scheduledAt: new Date(Date.now() + 3600e3).toISOString() }).jobs[0];
  const raw = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  raw.jobs.find((x) => x.id === j.id).status = 'uploading';
  raw.jobs.find((x) => x.id === j.id).scheduledAt = null;
  fs.writeFileSync(STORE, JSON.stringify(raw));
  J._reload();
  const before = A.calls.length;
  const fix = breakStore();
  try {
    Q.init();
    await sleep(200);
    assert.equal(job(j.id).status, 'uploading', 'not moved in memory');
    assert.equal(A.calls.length, before, 'nothing started');
  } finally { fix(); }
  Q.init(); // the retry (the timer would do it after 10 s)
  await until('resumed and published', () => job(j.id).status === 'published', 5000);
});

await test('round 3: a failed status write after the upload started is kept and retried until saved', async () => {
  const p = renderedProject('حالة ما اتحفظتش');
  let fix = null;
  const realUpload = A.upload;
  A.upload = async (jb, ctx) => {
    if (!fix) { fix = breakStore(); throw Object.assign(new Error('503 مؤقت'), { retryable: true, code: 'server' }); }
    return realUpload(jb, ctx);
  };
  try {
    const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
    await until('failed attempt', () => fix);
    await sleep(2500); // more than one retry of the write while the disk is still broken
    assert.equal(job(j.id).status, 'uploading', 'still uploading in memory and on disk (not saved yet)');
    fix(); fix = () => {};
    await until('saved as recovering, then retried and published', () => job(j.id).status === 'published', 6000);
    assert.ok(job(j.id).history.some((h) => h.status === 'recovering'));
  } finally { A.upload = realUpload; }
});

await test('round 3: a "published" write that fails twice is still recorded once the disk works', async () => {
  const p = renderedProject('نتيجة بعد محاولتين');
  let fix = null;
  const realUpload = A.upload;
  A.upload = async (jb, ctx) => { const r = await realUpload(jb, ctx); fix = breakStore(); return r; };
  try {
    const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
    await until('uploaded', () => fix);
    await sleep(2500); // the first deferred retry fails too
    assert.equal(job(j.id).status, 'uploading');
    fix(); fix = null;
    await until('recorded', () => job(j.id).status === 'published', 5000);
  } finally { A.upload = realUpload; if (fix) fix(); }
});

// ---- round 4 of the review ---------------------------------------------------------------
await test('round 4: a batch with one invalid target writes nothing; a failed write leaves no part of it', async () => {
  const p = renderedProject('دفعة');
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['fake-a', 'fake-b'], metadata: { 'fake-b': { title: '' } } }), (e) => e.status === 400);
  assert.equal(J.listJobs({ projectId: p.id }).length, 0, 'the valid target was not saved either');
  const fix = breakStore();
  try { assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['fake-a', 'fake-b'] }), (e) => e.status === 507); }
  finally { fix(); }
  assert.equal(J.listJobs({ projectId: p.id }).length, 0);
  const writes = await writesDuring(() => Q.createJobs({ projectId: p.id, targets: ['fake-a', 'fake-b'], scheduledAt: new Date(Date.now() + 3600e3).toISOString() }));
  assert.equal(writes, 1, 'both jobs in one write');
  for (const j of J.listJobs({ projectId: p.id })) await Q.cancelJob(j.id);
});

await test('round 4: cancelling a recovering job whose video already exists keeps it as published', async () => {
  const p = renderedProject('إلغاء بعد الرفع');
  const realUpload = A.upload;
  A.finished = (s) => (s?.videoId ? { remoteId: s.videoId, url: `https://fake-a.example/v/${s.videoId}` } : null);
  A.upload = async (jb, ctx) => { ctx.session.set({ uri: 'https://upload.example/x', videoId: 'vDONE' }); throw Object.assign(new Error('stopped after the upload'), { retryable: true, retryAfterMs: 60e3 }); };
  try {
    const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
    await until('recovering', () => job(j.id).status === 'recovering');
    const r = await Q.cancelJob(j.id);
    assert.equal(r.status, 'published');
    assert.equal(r.remote.id, 'vDONE');
    assert.equal(job(j.id).session, null);
  } finally { A.upload = realUpload; delete A.finished; }
});

await test('round 4: cancelling while the "published" write is pending records the video instead', async () => {
  const p = renderedProject('إلغاء والنتيجة مستنية');
  let fix = null;
  const realUpload = A.upload;
  A.upload = async (jb, ctx) => { const r = await realUpload(jb, ctx); fix = breakStore(); return r; };
  try {
    const j = Q.createJobs({ projectId: p.id, targets: ['fake-a'] }).jobs[0];
    await until('uploaded', () => fix);
    await sleep(50);
    await assert.rejects(Q.cancelJob(j.id), (e) => e.status === 409, 'still cannot save: the cancel is refused, the video is kept');
    fix(); fix = null;
    const r = await Q.cancelJob(j.id);
    assert.equal(r.status, 'published', 'the video is recorded, not cancelled');
    assert.ok(r.remote?.id);
  } finally { A.upload = realUpload; if (fix) fix(); }
});

await test('round 4: retrying a failed job created before any account binds the account now linked', async () => {
  const p = renderedProject('إعادة قبل الربط');
  B.linked = false;
  let j;
  try { j = Q.createJobs({ projectId: p.id, targets: ['fake-b'], metadata: { 'fake-b': { title: '' } }, mode: 'auto', onInvalid: 'fail' }).jobs[0]; }
  finally { B.linked = true; }
  assert.equal(j.status, 'failed');
  assert.equal(j.accountId, null);
  Q.updateJob(j.id, { metadata: { title: 'عنوان' } });
  Q.retryJob(j.id);
  assert.equal(job(j.id).accountId, 'fake-b-acct');
  assert.ok(job(j.id).dedupeKey.includes('fake-b-acct'));
  await until('published', () => job(j.id).status === 'published');
});

await test('round 4: a ready job given a future time becomes scheduled in the same single write', async () => {
  const p = renderedProject('جاهز ← متجدول'), q = renderedProject('شاغل الحساب');
  B.gate = [];
  const busy = Q.createJobs({ projectId: q.id, targets: ['fake-b'] }).jobs[0]; // holds the account's lane
  await until('lane busy', () => job(busy.id).status === 'uploading');
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-b'] }).jobs[0];
  assert.equal(job(j.id).status, 'ready');
  const writes = await writesDuring(() => Q.updateJob(j.id, { scheduledAt: new Date(Date.now() + 3600e3).toISOString() }));
  assert.equal(writes, 1);
  assert.equal(job(j.id).status, 'scheduled');
  const g = B.gate; B.gate = null; g.forEach((r) => r());
  await until('busy published', () => job(busy.id).status === 'published');
  await Q.cancelJob(j.id);
});

await Q.shutdown();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n} publish-core tests passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
