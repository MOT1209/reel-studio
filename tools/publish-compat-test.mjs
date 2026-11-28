// Video ↔ platform compatibility (server/publish/compat.mjs + the queue's checks), on real files made by ffmpeg:
// landscape / portrait / square, no audio, an unsupported codec and container, limits for duration and size (lowered
// through data/publish/capabilities.json instead of generating huge files), thumbnails, a file that changes before the
// upload, and the "version for a platform" action. Fake platform adapters only — nothing leaves the machine.
//   node tools/publish-compat-test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-pubcompat-'));
Object.assign(process.env, { RS_DATA_DIR: path.join(TMP, 'data'), RS_PUBLISH_BACKOFF_MS: '20', RS_VAULT_KEY: Buffer.alloc(32, 4).toString('base64') });
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

const P = await import('../server/pipeline.mjs');
const Q = await import('../server/publish/queue.mjs');
const R = await import('../server/publish/registry.mjs');
const C = await import('../server/publish/compat.mjs');
const J = Q.J;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 8000) { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await sleep(10); } }
let n = 0, failed = 0;
async function test(name, fn) { try { await fn(); n++; console.log('✔', name); } catch (e) { failed++; console.log('✖', name, '—', e.stack?.split('\n').slice(0, 3).join(' | ')); } }

// ---- fixtures (small, fast: 4 s, low resolution where the size does not matter) -----------------------
const FX = path.join(TMP, 'fx');
fs.mkdirSync(FX);
function make(name, { w, h, sec = 4, audio = true, vcodec = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], acodec = ['-c:a', 'aac'], fps = 30 }) {
  const out = path.join(FX, name);
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${w}x${h}:rate=${fps}:duration=${sec}`];
  if (audio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${sec}`);
  args.push(...vcodec, ...(audio ? acodec : ['-an']), '-shortest', out);
  execFileSync(FFMPEG, args);
  return out;
}
const fx = {
  portrait: make('portrait.mp4', { w: 540, h: 960 }),
  landscape: make('landscape.mp4', { w: 960, h: 540 }),
  square: make('square.mp4', { w: 720, h: 720 }),
  silent: make('silent.mp4', { w: 540, h: 960, audio: false }),
  tiny: make('tiny.mp4', { w: 240, h: 426 }),
  mpeg4avi: make('old.avi', { w: 540, h: 960, vcodec: ['-c:v', 'mpeg4'], acodec: ['-c:a', 'libmp3lame'] }),
  slow: make('slow.mp4', { w: 540, h: 960, fps: 15 }),
  webm: make('clip.webm', { w: 540, h: 960, vcodec: ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8'], acodec: ['-c:a', 'libopus'] }),
};
const img = (name, w, h) => { const out = path.join(FX, name); execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=teal:size=${w}x${h}`, '-frames:v', '1', out]); return out; };

const caps = (id) => R.capabilitiesOf(id);
const codes = (issues, level) => issues.filter((i) => !level || i.level === level).map((i) => i.code);
const CAPS_FILE = path.join(process.env.RS_DATA_DIR, 'publish', 'capabilities.json');
const override = (o) => { fs.mkdirSync(path.dirname(CAPS_FILE), { recursive: true }); fs.writeFileSync(CAPS_FILE, JSON.stringify(o)); };

await test('probe: reads dimensions, duration, codecs, audio, fps and container from the file itself', async () => {
  const m = await C.probeMedia(fx.portrait);
  assert.equal(m.width, 540); assert.equal(m.height, 960);
  assert.ok(Math.abs(m.duration - 4) < 0.2, m.duration);
  assert.equal(m.videoCodec, 'h264'); assert.equal(m.audioCodec, 'aac'); assert.equal(m.hasAudio, true);
  assert.equal(m.container, 'mp4'); assert.equal(Math.round(m.fps), 30);
  assert.equal((await C.probeMedia(fx.silent)).hasAudio, false);
  assert.equal((await C.probeMedia(fx.webm)).container, 'webm');
  assert.equal((await C.probeMedia(fx.mpeg4avi)).container, 'avi');
  assert.equal(C.cachedProbe(fx.portrait), m, 'cached');
});

await test('portrait 9:16: fine everywhere (resolution hints only)', async () => {
  const m = await C.probeMedia(fx.portrait);
  for (const id of ['youtube', 'tiktok', 'instagram', 'facebook']) assert.deepEqual(codes(C.checkMedia(m, caps(id)), 'error'), [], id);
  assert.ok(codes(C.checkMedia(m, caps('youtube'))).includes('shorts'), 'YouTube: a Short');
  assert.deepEqual(codes(C.checkMedia(m, caps('tiktok')), 'warning'), []);
});

await test('landscape: a warning for TikTok/Instagram (not suited), refused for Facebook Reels, fine on YouTube (not a Short)', async () => {
  const m = await C.probeMedia(fx.landscape);
  assert.ok(codes(C.checkMedia(m, caps('tiktok')), 'warning').includes('aspect_mismatch'));
  const ig = C.checkMedia(m, caps('instagram'));
  assert.ok(codes(ig, 'warning').includes('aspect_mismatch'));
  assert.match(ig.find((i) => i.code === 'aspect_mismatch').message, /عرضي.*9:16/);
  assert.ok(codes(C.checkMedia(m, caps('facebook')), 'error').includes('aspect_mismatch'));
  const yt = C.checkMedia(m, caps('youtube'));
  assert.deepEqual(codes(yt, 'error'), []);
  assert.ok(codes(yt).includes('not_shorts'));
});

await test('square: a warning where 9:16 is preferred; YouTube Short ok', async () => {
  const m = await C.probeMedia(fx.square);
  assert.ok(codes(C.checkMedia(m, caps('instagram')), 'warning').includes('aspect_mismatch'));
  assert.match(C.checkMedia(m, caps('instagram')).find((i) => i.code === 'aspect_mismatch').message, /مربع/);
  assert.ok(codes(C.checkMedia(m, caps('youtube'))).includes('shorts'));
});

await test('unsupported formats: AVI/MPEG-4 refused where not supported; WebM accepted by TikTok, refused by Instagram', async () => {
  const avi = await C.probeMedia(fx.mpeg4avi);
  assert.ok(codes(C.checkMedia(avi, caps('instagram')), 'error').includes('format'));
  assert.ok(codes(C.checkMedia(avi, caps('instagram')), 'error').includes('codec'));
  assert.ok(codes(C.checkMedia(avi, caps('tiktok')), 'error').includes('format'));
  assert.deepEqual(codes(C.checkMedia(avi, caps('youtube')), 'error'), [], 'YouTube takes AVI/MPEG-4');
  const webm = await C.probeMedia(fx.webm);
  assert.deepEqual(codes(C.checkMedia(webm, caps('tiktok')), 'error'), []);
  const ig = codes(C.checkMedia(webm, caps('instagram')), 'error');
  assert.ok(ig.includes('format') && ig.includes('codec') && ig.includes('audio_codec'), ig.join());
});

await test('missing audio, low resolution, frame rate: warnings with the reason', async () => {
  const silent = C.checkMedia(await C.probeMedia(fx.silent), caps('tiktok'));
  assert.ok(codes(silent, 'warning').includes('no_audio'));
  assert.deepEqual(codes(C.checkMedia(await C.probeMedia(fx.silent), caps('youtube')), 'warning'), [], 'YouTube: audio optional');
  assert.ok(codes(C.checkMedia(await C.probeMedia(fx.tiny), caps('facebook')), 'warning').includes('low_res'));
  assert.ok(codes(C.checkMedia(await C.probeMedia(fx.slow), caps('instagram')), 'warning').includes('fps'));
});

await test('duration and size limits (lowered through capabilities.json): too long, too short and too large are errors', async () => {
  const m = await C.probeMedia(fx.portrait);
  override({ tiktok: { media: { maxSec: 1 } }, instagram: { media: { minSec: 5 } }, youtube: { media: { maxBytes: 1000 } } });
  try {
    assert.ok(codes(C.checkMedia(m, caps('tiktok')), 'error').includes('too_long'));
    assert.ok(codes(C.checkMedia(m, caps('instagram')), 'error').includes('too_short'));
    const yt = C.checkMedia(m, caps('youtube'));
    assert.ok(codes(yt, 'error').includes('size'));
    assert.match(yt.find((i) => i.code === 'size').message, /أكبر من الحد/);
  } finally { fs.rmSync(CAPS_FILE, { force: true }); }
});

await test('thumbnails: format, size, minimum width and aspect for YouTube', async () => {
  const good = img('good.jpg', 1280, 720), small = img('small.jpg', 320, 180), tall = img('tall.png', 720, 1280), gif = path.join(FX, 'anim.gif');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:size=1280x720', '-frames:v', '1', gif]);
  assert.deepEqual(await C.checkThumbnail(good, caps('youtube')), []);
  assert.ok(codes(await C.checkThumbnail(small, caps('youtube')), 'error').includes('thumb_dims'));
  assert.ok(codes(await C.checkThumbnail(tall, caps('youtube')), 'warning').includes('thumb_aspect'));
  assert.ok(codes(await C.checkThumbnail(gif, caps('youtube')), 'error').includes('thumb_format'));
  assert.ok(codes(await C.checkThumbnail(path.join(FX, 'nope.jpg'), caps('youtube'))).includes('thumb_missing'));
  override({ youtube: { media: { thumbnail: { maxBytes: 100 } } } });
  try { assert.ok(codes(await C.checkThumbnail(good, caps('youtube')), 'error').includes('thumb_size')); } finally { fs.rmSync(CAPS_FILE, { force: true }); }
});

// ---- through the queue -----------------------------------------------------------------------------------
const uploads = [];
function fakePlatform(id, base) {
  const a = {
    id, capabilities: { name: id, media: R.capabilitiesOf(base).media }, // a fake platform with a real platform's limits
    status: () => ({ configured: true, linked: true, account: { id: `${id}-1`, name: id } }),
    prepare: (p, o = {}) => ({ title: o.title || p.topic, thumbnail: o.thumbnail || '' }),
    validate: () => ({ errors: [], warnings: [] }),
    async upload(job, ctx) { uploads.push(job.id); ctx.onProgress(1); return { remoteId: 'x' + uploads.length, url: `https://${id}.example/${uploads.length}` }; },
  };
  R.registerAdapter(a);
  return a;
}
fakePlatform('fake-reels', 'instagram'); // 9:16 preferred, AAC only, 3 s minimum
fakePlatform('fake-fb', 'facebook'); // 9:16 required
fakePlatform('fake-yt', 'youtube');
Q.init();

function project(topic, file, { width, height } = {}) {
  const p = P.createProject({ topic, seconds: 30, options: { publishMode: 'manual' } });
  for (const s of P.STAGES) p.stages[s].status = 'done';
  p.stages.render.endedAt = new Date().toISOString();
  p.render = { duration: 30, width: width || 1080, height: height || 1920, aspect: '9:16', fps: 30, frames: 900 }; // what the settings say…
  fs.copyFileSync(file, path.join(P.projectDir(p.id), 'video.mp4')); // …and what the file really is
  return p;
}

await test('queue: checks use the real file (not the render settings); errors refuse the job, warnings ride along', async () => {
  const p = project('عرضي', fx.landscape); // settings claim 1080×1920, the file is 960×540
  await Q.probeProject(p.id);
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['fake-fb'] }), (e) => e.status === 400 && /9:16/.test(e.message));
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-reels'] }).jobs[0];
  assert.ok(j.warnings.some((w) => /عرضي/.test(w)), j.warnings.join());
  await until('published', () => J.getJob(j.id).status === 'published');
  const auto = Q.createJobs({ projectId: p.id, targets: ['fake-fb'], mode: 'auto', onInvalid: 'fail' }).jobs[0];
  assert.equal(auto.status, 'failed'); assert.equal(auto.error.code, 'invalid_metadata');
});

await test('queue: a file that became incompatible before the upload is not sent', async () => {
  const p = project('اتغير', fx.portrait);
  await Q.probeProject(p.id);
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-fb'], scheduledAt: new Date(Date.now() + 3600e3).toISOString() }).jobs[0];
  assert.equal(j.status, 'scheduled');
  fs.copyFileSync(fx.landscape, path.join(P.projectDir(p.id), 'video.mp4')); // re-rendered landscape meanwhile
  const before = uploads.length;
  Q.updateJob(j.id, { scheduledAt: new Date(Date.now() - 1000).toISOString() });
  await until('failed', () => J.getJob(j.id).status === 'failed');
  assert.equal(J.getJob(j.id).error.code, 'incompatible');
  assert.match(J.getJob(j.id).error.message, /9:16/);
  assert.equal(uploads.length, before, 'nothing uploaded');
});

await test('queue: a thumbnail that breaks the rules is refused; a good one passes', async () => {
  const p = project('صورة', fx.portrait);
  fs.copyFileSync(img('t1.jpg', 320, 180), path.join(P.projectDir(p.id), 'small.jpg'));
  fs.copyFileSync(img('t2.jpg', 1280, 720), path.join(P.projectDir(p.id), 'thumb.jpg'));
  await Q.probeProject(p.id);
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['fake-yt'], metadata: { 'fake-yt': { thumbnail: 'small.jpg' } } }), (e) => e.status === 400 && /640/.test(e.message));
  const j = Q.createJobs({ projectId: p.id, targets: ['fake-yt'], metadata: { 'fake-yt': { thumbnail: 'thumb.jpg' } } }).jobs[0];
  await until('published', () => J.getJob(j.id).status === 'published');
});

await test('report: every platform with a level and reasons, from the real file', async () => {
  const p = project('تقرير', fx.landscape);
  const r = await Q.compatReport(p.id);
  assert.equal(r.media.width, 960); assert.equal(r.media.probed, true);
  const by = Object.fromEntries(r.platforms.map((x) => [x.platform, x]));
  assert.equal(by.youtube.level, 'ok'); assert.equal(by.youtube.implemented, true === !!R.getAdapter('youtube'));
  assert.equal(by.tiktok.level, 'warning'); assert.equal(by.instagram.level, 'warning'); assert.equal(by.facebook.level, 'error');
  assert.ok(!('dir' in r.media), 'no local path in the report');
  await assert.rejects(Q.compatReport('nope-123'), (e) => e.status === 404);
});

await test('version for a platform: only on request; sets the platform preset, keeps the other export settings, re-renders', async () => {
  const p = project('نسخة', fx.landscape);
  p.words = [{ text: 'كلمة', start: 0, end: 1 }]; p.voice = { duration: 1 };
  p.storyboard = { scenes: [] }; p.edit = { export: { platform: 'youtube', aspect: '16:9', resolution: 1080, fps: 30, quality: 'high', codec: 'h265' } };
  await P.makeVariant(p.id, 'instagram');
  const e = P.getProject(p.id).edit.export;
  assert.equal(e.platform, 'instagram-reels');
  assert.equal(e.aspect, '9:16', 'the preset\'s aspect, not the old 16:9');
  assert.equal(e.quality, 'high'); assert.equal(e.codec, 'h265'); // the other export settings are kept
  assert.notEqual(P.getProject(p.id).stages.render.status, 'done', 'render reset to run again');
  await P.cancel(p.id); // the fixture project has no real storyboard to render
  await assert.rejects(P.makeVariant(p.id, 'myspace'), (x) => x.status === 400);
});

await Q.shutdown();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n} compatibility tests passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
