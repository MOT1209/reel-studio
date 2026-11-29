// Publishing modes, through the real render-completion path of the pipeline (approving a render that waited
// for review runs pipeline.runPipeline, which hands the project to the queue):
//   manual → never publishes by itself · review → waits for approval · auto → publishes when enabled
// plus a missing account (visible, never skipped), invalid metadata, retry, and no duplicate posts.
// Fake platform only — nothing leaves the machine:   node tools/publish-modes-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-pubmodes-'));
Object.assign(process.env, { RS_DATA_DIR: path.join(TMP, 'data'), RS_PUBLISH_BACKOFF_MS: '20', RS_VAULT_KEY: Buffer.alloc(32, 5).toString('base64') });

const P = await import('../server/pipeline.mjs');
const Q = await import('../server/publish/queue.mjs');
const R = await import('../server/publish/registry.mjs');
const J = Q.J;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 5000) { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await sleep(10); } }
let n = 0, failed = 0;
async function test(name, fn) { try { await fn(); n++; console.log('✔', name); } catch (e) { failed++; console.log('✖', name, '—', e.stack?.split('\n').slice(0, 3).join(' | ')); } }

const uploads = [];
const fakeTube = {
  id: 'faketube', linked: true,
  status: () => ({ configured: true, linked: fakeTube.linked, account: fakeTube.linked ? { id: 'ch1', name: 'قناتي' } : null }),
  prepare: (p, o = {}) => ({ title: o.title ?? p.script?.title ?? p.topic, description: o.description ?? 'وصف', privacy: o.privacy || 'private', madeForKids: o.madeForKids === 'yes' ? true : o.madeForKids === 'no' ? false : o.madeForKids ?? false }),
  validate: (job) => ({ errors: [!job.metadata.title && 'العنوان فاضي', job.metadata.title?.length > 100 && 'العنوان طويل'].filter(Boolean), warnings: [] }),
  async upload(job, ctx) { uploads.push({ project: job.projectId, title: job.metadata.title }); ctx.onProgress(1); return { remoteId: 'v' + uploads.length, url: `https://faketube.example/${uploads.length}`, privacy: job.metadata.privacy }; },
};
R.registerAdapter(fakeTube);
Q.init();

/** A project whose render is done and waiting for approval: approving it is the "render finished" moment. */
function project(topic, options) {
  const p = P.createProject({ topic, seconds: 30, approvals: { render: 'wait' }, options: { publishTargets: ['faketube'], ...options } });
  for (const s of P.STAGES) p.stages[s].status = 'done';
  p.stages.render.status = 'review';
  p.script = { title: topic, text: 'نص', sources: [] };
  p.render = { duration: 30, width: 1080, height: 1920, aspect: '9:16', fps: 30, frames: 900 };
  fs.writeFileSync(path.join(P.projectDir(p.id), 'video.mp4'), Buffer.alloc(2048, 3));
  return p;
}
async function finishRender(p, { expectJobs = null } = {}) {
  const before = J.listJobs({ projectId: p.id }).length;
  await P.approve(p.id, 'render');
  await until('pipeline settled', () => !P.publicProject(P.getProject(p.id)).running);
  // the jobs are created after the thumbnails were made and the file probed (async): wait for them when some are expected
  const mode = P.publicProject(P.getProject(p.id)).publishing.mode;
  if (expectJobs ?? mode !== 'manual') await until('publishing jobs', () => J.listJobs({ projectId: p.id }).length > before, 8000).catch(() => {});
  await sleep(50);
}
const jobsOf = (p) => J.listJobs({ projectId: p.id });

await test('manual: a finished render never publishes by itself', async () => {
  const p = project('يدوي', { publishMode: 'manual' });
  await finishRender(p);
  await sleep(100);
  assert.equal(jobsOf(p).length, 0);
  assert.equal(uploads.filter((u) => u.project === p.id).length, 0);
  assert.equal(P.publicProject(P.getProject(p.id)).publishing.mode, 'manual');
  // the user starts it
  P.publishProject(p.id, { platforms: ['faketube'] });
  await until('published', () => jobsOf(p)[0]?.status === 'published');
});

await test('review: the job waits for approval; nothing is uploaded until then; edits made in review are published', async () => {
  const p = project('مراجعة', { publishMode: 'review' });
  await finishRender(p);
  const [j] = jobsOf(p);
  assert.equal(j.status, 'awaiting_review');
  assert.equal(j.mode, 'review');
  await sleep(100);
  assert.equal(J.getJob(j.id).status, 'awaiting_review', 'still waiting');
  assert.equal(uploads.filter((u) => u.project === p.id).length, 0);
  assert.throws(() => Q.approveJob(j.id, { metadata: { title: '' } }), (e) => e.status === 400, 'an invalid edit is refused');
  assert.equal(J.getJob(j.id).status, 'awaiting_review');
  assert.equal(J.getJob(j.id).metadata.title, 'مراجعة', 'and changes nothing');
  Q.approveJob(j.id, { metadata: { title: 'العنوان بعد المراجعة', privacy: 'unlisted' } });
  await until('published', () => J.getJob(j.id).status === 'published');
  assert.deepEqual(uploads.at(-1), { project: p.id, title: 'العنوان بعد المراجعة' });
  assert.equal(J.getJob(j.id).remote.privacy, 'unlisted');
});

await test('review: rejecting cancels without publishing; approving with a future time schedules it', async () => {
  const p = project('رفض', { publishMode: 'review' });
  await finishRender(p);
  const [j] = jobsOf(p);
  Q.rejectJob(j.id);
  assert.equal(J.getJob(j.id).status, 'cancelled');
  const q = project('جدولة بعد المراجعة', { publishMode: 'review' });
  await finishRender(q);
  const [k] = jobsOf(q);
  Q.approveJob(k.id, { scheduledAt: new Date(Date.now() + 3600e3).toISOString() });
  assert.equal(J.getJob(k.id).status, 'scheduled');
  await sleep(80);
  assert.equal(uploads.filter((u) => u.project === q.id).length, 0, 'not before its time');
  await Q.cancelJob(k.id);
});

await test('auto: publishes right after the render, only when enabled', async () => {
  const p = project('تلقائي', { publishMode: 'auto' });
  await finishRender(p);
  await until('published', () => jobsOf(p)[0]?.status === 'published');
  assert.equal(jobsOf(p)[0].mode, 'auto');
  const off = project('تلقائي مقفول', { publishMode: 'auto' });
  P.setPublishing(off.id, { mode: 'manual' });
  await finishRender(off);
  await sleep(80);
  assert.equal(jobsOf(off).length, 0, 'switched off → nothing');
});

await test('auto: older projects with options.publish = true still auto-publish', async () => {
  const p = project('قديم', {});
  p.options = { ...p.options, publish: true, publishMode: undefined };
  await finishRender(p);
  await until('published', () => jobsOf(p)[0]?.status === 'published');
});

await test('auto + no account: a visible "waiting for account" job, never a silent skip; it publishes once linked', async () => {
  fakeTube.linked = false;
  const p = project('من غير حساب', { publishMode: 'auto' });
  await finishRender(p);
  const [j] = jobsOf(p);
  assert.equal(j.status, 'awaiting_account');
  assert.equal(P.publicProject(P.getProject(p.id)).publish.jobStatus, 'awaiting_account', 'shown on the project');
  fakeTube.linked = true;
  Q.accountsChanged('faketube');
  await until('published', () => J.getJob(j.id).status === 'published');
});

await test('auto + invalid metadata: a failed job with the reason; fixing it and retrying publishes', async () => {
  const p = project('x'.repeat(120), { publishMode: 'auto' }); // title too long for the platform
  await finishRender(p);
  const [j] = jobsOf(p);
  assert.equal(j.status, 'failed');
  assert.equal(j.error.code, 'invalid_metadata');
  assert.throws(() => Q.retryJob(j.id), (e) => e.status === 400, 'retry re-validates');
  Q.updateJob(j.id, { metadata: { title: 'عنوان أقصر' } });
  Q.retryJob(j.id);
  await until('published', () => J.getJob(j.id).status === 'published');
});

await test('no duplicates: finishing the same render again does not post it twice', async () => {
  const p = project('مرة واحدة', { publishMode: 'auto' });
  await finishRender(p);
  await until('published', () => jobsOf(p)[0]?.status === 'published');
  const before = uploads.length;
  p.stages.render.status = 'review';
  await finishRender(p); // same file, same render
  await sleep(80);
  assert.equal(jobsOf(p).length, 1);
  assert.equal(uploads.length, before);
  assert.throws(() => P.publishProject(p.id, { platforms: ['faketube'] }), (e) => e.status === 409, 'a manual publish of the same render is refused too');
  P.publishProject(p.id, { platforms: ['faketube'], allowDuplicate: true }); // unless asked for explicitly
  await until('copy published', () => jobsOf(p).length === 2 && jobsOf(p).every((j) => j.status === 'published'));
});

await test('mode setting: validated; the project exposes mode and targets', async () => {
  const p = project('إعدادات', {});
  assert.throws(() => P.setPublishing(p.id, { mode: 'sometimes' }), (e) => e.status === 400);
  assert.throws(() => P.setPublishing(p.id, { targets: ['../x'] }), (e) => e.status === 400);
  P.setPublishing(p.id, { mode: 'review', targets: ['faketube', 'tiktok'] });
  assert.deepEqual(P.publicProject(P.getProject(p.id)).publishing, { mode: 'review', targets: [{ platform: 'faketube' }, { platform: 'tiktok' }] });
  await finishRender(p);
  assert.equal(jobsOf(p).length, 1, 'TikTok has no adapter yet: refused (logged), YouTube-like target still prepared');
  assert.equal(jobsOf(p)[0].status, 'awaiting_review');
});

await test('round 4: a mode change with invalid targets is refused as a whole (nothing saved)', async () => {
  const p = project('خيارات مرفوضة', { publishMode: 'manual' });
  assert.throws(() => P.setPublishing(p.id, { mode: 'auto', targets: ['../x'] }), (e) => e.status === 400);
  assert.equal(P.publicProject(P.getProject(p.id)).publishing.mode, 'manual', 'the mode was not saved either');
});

await Q.shutdown();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n} publishing-mode tests passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
