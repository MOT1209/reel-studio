// YouTube publishing against the offline mock (tools/mock-apis.mjs): OAuth with PKCE, resumable upload with
// interruptions (503, dropped connections, expired sessions), restart in the middle of an upload, cancel, quota,
// audience (made for kids), Shorts detection, playlist + thumbnail, and secrets never leaking.
// Nothing is sent to Google:   node tools/publish-youtube-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-pubyt-'));
const MOCK_PORT = 4393, MOCK = `http://127.0.0.1:${MOCK_PORT}`;
Object.assign(process.env, {
  RS_DATA_DIR: path.join(TMP, 'data'), RS_VAULT_KEY: Buffer.alloc(32, 9).toString('base64'),
  YOUTUBE_CLIENT_ID: 'cid.apps.googleusercontent.com', YOUTUBE_CLIENT_SECRET: 'csecret-XYZ-123',
  YT_AUTH_URL: `${MOCK}/yt/auth`, YT_TOKEN_URL: `${MOCK}/yt/token`, YT_REVOKE_URL: `${MOCK}/yt/revoke`, YT_API_URL: `${MOCK}/yt/api`, YT_UPLOAD_URL: `${MOCK}/yt/upload`,
  YT_CHUNK_BYTES: String(256 * 1024), YT_BACKOFF_MS: '10', RS_PUBLISH_BACKOFF_MS: '20', YT_TRANSIENT_RETRIES: '5', // pinned: not taken from the shell
});

const procs = [];
process.on('exit', () => procs.forEach((p) => { try { p.kill(); } catch {} }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 15000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await sleep(20); } }
let n = 0, failed = 0;
async function test(name, fn) { try { await fn(); n++; console.log('✔', name); } catch (e) { failed++; console.log('✖', name, '—', e.stack?.split('\n').slice(0, 3).join(' | ')); } }

procs.push(spawn('node', ['tools/mock-apis.mjs'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' }));
for (let i = 0; i < 100; i++) { try { await fetch(`${MOCK}/yt/_last`); break; } catch { await sleep(100); } }
const control = (o) => fetch(`${MOCK}/yt/_control`, { method: 'POST', body: JSON.stringify(o) });
const reset = () => fetch(`${MOCK}/yt/_reset`, { method: 'POST' });
const stats = async () => (await fetch(`${MOCK}/yt/_stats`)).json();
const last = async () => (await fetch(`${MOCK}/yt/_last`)).json();

const YT = await import('../server/youtube.mjs');
const P = await import('../server/pipeline.mjs');
const Q = await import('../server/publish/queue.mjs');
const { logFile } = await import('../server/logger.mjs');
const { updateSettings } = await import('../server/settings.mjs');
const J = Q.J;

// a 1.3 MB "video" (6 chunks of 256 KiB)
const video = path.join(TMP, 'v.mp4');
fs.writeFileSync(video, Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), crypto.randomBytes(1300 * 1024)]));
const sha1 = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
const META = { title: 'اختبار', description: 'وصف', tags: ['علوم'], categoryId: '27', language: 'ar', privacy: 'unlisted', madeForKids: false };
const store = () => { let s = null; const st = { get: () => s, set: (v) => { s = v; }, clear: () => { s = null; } }; return st; };

await test('OAuth (mock provider): PKCE consent → callback → channel linked; tokens sealed on disk; state is single-use', async () => {
  const url = YT.startAuth('http://127.0.0.1:4301/oauth/youtube/callback');
  assert.match(url, /code_challenge_method=S256/);
  const hop = await fetch(url, { redirect: 'manual' });
  const cb = new URL(hop.headers.get('location'));
  const q = Object.fromEntries(cb.searchParams);
  const ch = await YT.finishAuth(q);
  assert.equal(ch.title, 'قناة تجريبية');
  assert.ok(YT.youtubeStatus().linked);
  const disk = fs.readFileSync(path.join(process.env.RS_DATA_DIR, 'youtube-token.json'), 'utf8');
  assert.ok(!/mock-refresh|mock-access/.test(disk) && /enc:v1:/.test(disk));
  await assert.rejects(YT.finishAuth(q), /انتهى|مش صحيح/);
  await assert.rejects(YT.finishAuth({ code: 'x', state: 'forged-state' }), /انتهى|مش صحيح/, 'invalid state refused');
  await assert.rejects(YT.finishAuth({ error: 'access_denied' }), /رفض/, 'consent denied');
});

await test('upload: chunked resumable upload, every byte once; metadata carries audience, language, privacy', async () => {
  await reset();
  const r = await YT.uploadVideo(video, META, { session: store() });
  assert.match(r.videoId, /^mockVid/);
  const l = await last();
  assert.equal(l.sha1, sha1(video));
  assert.equal(l.chunks, 6);
  assert.equal(l.meta.status.selfDeclaredMadeForKids, false);
  assert.equal(l.meta.snippet.defaultLanguage, 'ar');
  assert.equal(l.meta.status.privacyStatus, 'unlisted');
  const k = await YT.uploadVideo(video, { ...META, madeForKids: true, language: 'en' });
  assert.ok(k.videoId);
  const l2 = await last();
  assert.equal(l2.meta.status.selfDeclaredMadeForKids, true, 'made for kids is the user\'s choice, not hard-coded');
  assert.equal(l2.meta.snippet.defaultLanguage, 'en');
});

await test('HTTP 503 on a chunk: back off, probe, continue from the confirmed byte', async () => {
  await reset(); await control({ failChunks: [null, { status: 503 }, { status: 500 }] });
  const logs = [];
  await YT.uploadVideo(video, META, { session: store(), log: (l) => logs.push(l) });
  const l = await last(), s = await stats();
  assert.equal(l.sha1, sha1(video));
  assert.equal(s.sessions, 1, 'same session, no restart from zero');
  assert.ok(s.probes >= 2, 'asked YouTube where it was');
  assert.ok(logs.some((x) => /503/.test(x)));
});

await test('network interruption: the connection drops (before and after the server stored the chunk) → no lost or duplicated bytes', async () => {
  await reset(); await control({ failChunks: [null, { drop: 'before' }, null, { drop: 'after' }] });
  await YT.uploadVideo(video, META, { session: store() });
  const l = await last(), s = await stats();
  assert.equal(l.sha1, sha1(video));
  assert.equal(s.dupBytes, 0, 'the probe told us what the server already had');
  assert.equal(s.sessions, 1);
});

await test('expired session (404) mid-upload: a new session, the upload still completes', async () => {
  await reset();
  const st = store();
  let n404 = 0;
  const p = YT.uploadVideo(video, META, { session: st, onProgress: (f) => { if (f > 0.3 && !n404++) control({ expireNow: true }); } });
  await p;
  const l = await last(), s = await stats();
  assert.equal(l.sha1, sha1(video));
  assert.equal(s.sessions, 2, 'exactly one new session');
  assert.match(st.get()?.videoId || '', /^mockVid/, 'the session remembers the uploaded video until the queue records it');
});

await test('resume from a saved session: only the missing bytes are sent; a stale saved session starts over', async () => {
  await reset();
  const st = store();
  const ctl = new AbortController();
  await assert.rejects(YT.uploadVideo(video, META, { session: st, signal: ctl.signal, onProgress: (f) => { if (f >= 0.5) ctl.abort(); } }));
  const saved = st.get();
  assert.ok(saved?.uri && saved.offset > 0, 'session URI and offset kept');
  const before = (await stats()).chunks;
  await YT.uploadVideo(video, META, { session: st });
  const s = await stats(), l = await last();
  assert.equal(s.sessions, 1, 'resumed the same session');
  assert.ok(s.chunks - before <= 4, `only the rest was sent (${s.chunks - before} chunks)`);
  assert.equal(l.sha1, sha1(video));
  // a saved session older than a week (or for another file) is not reused
  const old = { ...saved, createdAt: Date.now() - 8 * 24 * 3600e3 };
  const st2 = store(); st2.set(old);
  await reset();
  await YT.uploadVideo(video, META, { session: st2 });
  assert.equal((await stats()).sessions, 1);
  assert.equal((await stats()).probes, 0, 'stale session not even probed');
});

await test('cancel: an aborted upload stops right away', async () => {
  await reset(); await control({ chunkDelayMs: 60 });
  const ctl = new AbortController();
  const t0 = Date.now();
  const p = YT.uploadVideo(video, META, { signal: ctl.signal });
  setTimeout(() => ctl.abort(), 100);
  await assert.rejects(p, (e) => e.name === 'AbortError' || /cancel|abort/i.test(e.message));
  assert.ok(Date.now() - t0 < 2000);
  assert.equal((await stats()).open, 1, 'the session was never completed');
  await control({ chunkDelayMs: 0 });
});

await test('quota: a clear, current message (no hard-coded "6 videos a day"), not retried', async () => {
  await reset(); await control({ initFail: { status: 403, reason: 'quotaExceeded' } });
  await assert.rejects(YT.uploadVideo(video, META), (e) => e.code === 'quota' && !e.retryable && /Quotas/.test(e.message) && !/6 فيديو/.test(e.message));
  await control({ initFail: { status: 503, reason: 'backendError' } });
  await assert.rejects(YT.uploadVideo(video, META), (e) => e.code === 'server' && e.retryable);
  await control({ initFail: { status: 400, reason: 'invalidTitle' } });
  await assert.rejects(YT.uploadVideo(video, META), (e) => e.code === 'invalid_metadata' && !e.retryable);
});

await test('review fixes: a probe that fails is retried before any bytes are sent again (no write at a stale offset)', async () => {
  await reset(); await control({ failChunks: [null, { drop: 'after' }], failProbes: 2 });
  await YT.uploadVideo(video, META, { session: store() });
  const l = await last(), st = await stats();
  assert.equal(l.sha1, sha1(video));
  assert.equal(st.dupBytes, 0, 'nothing resent before YouTube said where it was');
  assert.ok(st.probes >= 3);
});

await test('review fixes: a dropped connection when opening the session is a retryable network error', async () => {
  await reset(); await control({ initFail: { drop: true } });
  await assert.rejects(YT.uploadVideo(video, META), (e) => e.code === 'network' && e.retryable === true);
});

await test('review fixes: a probe answered 401 twice stops with an auth error (one refresh, no loop)', async () => {
  await reset();
  const st = store();
  const ctl = new AbortController();
  await assert.rejects(YT.uploadVideo(video, META, { session: st, signal: ctl.signal, onProgress: (f) => { if (f >= 0.3) ctl.abort(); } }));
  await control({ probe401: 5 });
  await assert.rejects(YT.uploadVideo(video, META, { session: st }), (e) => e.code === 'auth');
  assert.ok((await stats()).probes <= 2, 'at most one retry after a refresh');
  await control({ probe401: 0 });
});

await test('review fixes: a session that already holds the video id never uploads again', async () => {
  await reset();
  const st = store(); st.set({ uri: 'http://127.0.0.1:9/never', size: fs.statSync(video).size, mtimeMs: Math.round(fs.statSync(video).mtimeMs), createdAt: Date.now(), videoId: 'mockVidDONE', privacy: 'unlisted' });
  const r = await YT.uploadVideo(video, META, { session: st });
  assert.equal(r.videoId, 'mockVidDONE');
  const x = await stats();
  assert.equal(x.sessions + x.probes + x.chunks, 0, 'no request to YouTube for the video');
});

await test('review fixes: the description limit is 5000 UTF-8 bytes (Arabic letters count 2)', async () => {
  const p = renderedProject('وصف طويل');
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['youtube'], metadata: { youtube: { description: 'ع'.repeat(3000) } } }), (e) => e.status === 400 && /بايت/.test(e.message));
  const long = { topic: 't', script: { title: 'عنوان', text: 'ع'.repeat(4000) }, stages: {}, render: { duration: 30, width: 1080, height: 1920 } };
  const d = YT.videoMetadata(long).description;
  assert.ok(Buffer.byteLength(d) <= 5000, Buffer.byteLength(d));
  assert.equal(YT.sliceBytes('أبج', 5), 'أب', 'cut on a character boundary');
});

await test('Shorts: decided from duration AND aspect ratio', async () => {
  assert.ok(YT.shortsCheck({ duration: 60, width: 1080, height: 1920 }).eligible);
  assert.ok(YT.shortsCheck({ duration: 60, width: 1080, height: 1080 }).eligible, 'square is fine');
  assert.ok(!YT.shortsCheck({ duration: 60, width: 1920, height: 1080 }).eligible, 'landscape is not a Short');
  assert.ok(!YT.shortsCheck({ duration: 200, width: 1080, height: 1920 }).eligible, 'over 3 minutes');
  const base = { topic: 't', script: { title: 'عنوان', text: 'نص' }, stages: {} };
  assert.match(YT.videoMetadata({ ...base, render: { duration: 30, width: 1080, height: 1920 } }).title, /#shorts$/);
  assert.doesNotMatch(YT.videoMetadata({ ...base, render: { duration: 30, width: 1920, height: 1080, aspect: '16:9' } }).title, /#shorts/);
  assert.equal(YT.videoMetadata({ ...base, render: { duration: 30, width: 1080, height: 1920 } }, { title: 'عنواني' }).title, 'عنواني', 'a title the user typed is not changed');
});

// ---- through the queue ---------------------------------------------------------------
function renderedProject(topic) {
  const p = P.createProject({ topic, seconds: 30, options: { publishMode: 'manual' } });
  p.script = { title: topic, text: 'نص تجريبي', sources: [] };
  p.stages.render.status = 'done'; p.stages.render.endedAt = new Date().toISOString();
  p.render = { duration: 30, width: 1080, height: 1920, aspect: '9:16', fps: 30, frames: 900 };
  fs.copyFileSync(video, path.join(P.projectDir(p.id), 'video.mp4'));
  return p;
}
Q.init();

await test('audience: with no "made for kids" choice the job is refused; with one it is sent as chosen', async () => {
  updateSettings({ youtube: { madeForKids: '' } });
  const p = renderedProject('جمهور');
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['youtube'] }), (e) => e.status === 400 && /أطفال/.test(e.message));
  // auto mode: the failure is visible on a job instead of a silent skip
  const auto = Q.createJobs({ projectId: p.id, targets: ['youtube'], mode: 'auto', onInvalid: 'fail' }).jobs[0];
  assert.equal(auto.status, 'failed'); assert.equal(auto.error.code, 'invalid_metadata');
  await reset();
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'], metadata: { youtube: { madeForKids: 'yes', privacy: 'private' } } }).jobs[0];
  await until('published', () => J.getJob(j.id).status === 'published');
  assert.equal((await last()).meta.status.selfDeclaredMadeForKids, true);
  updateSettings({ youtube: { madeForKids: 'no' } });
});

await test('playlist + thumbnail after the upload; a refused thumbnail is a warning, not a failure', async () => {
  await reset();
  const p = renderedProject('قائمة تشغيل');
  fs.writeFileSync(path.join(P.projectDir(p.id), 'thumb.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['youtube'], metadata: { youtube: { thumbnail: '../../etc/passwd' } } }), (e) => e.status === 400, 'no paths outside the project');
  // linked without the playlist permission: the video publishes, the playlist step is a warning and is not even tried
  const j0 = Q.createJobs({ projectId: p.id, targets: ['youtube'], metadata: { youtube: { playlistId: 'PLmock123' } } }).jobs[0];
  await until('published', () => J.getJob(j0.id).status === 'published');
  assert.ok(J.getJob(j0.id).warnings.some((w) => /صلاحية قوائم التشغيل/.test(w)));
  assert.equal((await stats()).playlist.length, 0);
  assert.equal((await stats()).playlistRequests || 0, 0, 'no playlist request sent at all (not even a refused one)');
  // a Playlist ID in the settings makes the next link ask for the playlist scope
  updateSettings({ youtube: { playlistId: 'PLmock123' } });
  assert.match(YT.startAuth('http://127.0.0.1:4301/oauth/youtube/callback'), /auth%2Fyoutube(\+|&|$)/);
  const hop = await fetch(YT.startAuth('http://127.0.0.1:4301/oauth/youtube/callback'), { redirect: 'manual' });
  await YT.finishAuth(Object.fromEntries(new URL(hop.headers.get('location')).searchParams));
  assert.equal(YT.youtubeStatus().channels.find((c) => c.id === 'UCmock').playlists, true);
  updateSettings({ youtube: { playlistId: '' } });
  const p2 = renderedProject('قائمة تشغيل ٢');
  fs.writeFileSync(path.join(P.projectDir(p2.id), 'thumb.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  const j = Q.createJobs({ projectId: p2.id, targets: ['youtube'], metadata: { youtube: { playlistId: 'PLmock123', thumbnail: 'thumb.jpg' } } }).jobs[0];
  await until('published', () => J.getJob(j.id).status === 'published');
  const s = await stats();
  assert.deepEqual(s.playlist[0], { playlistId: 'PLmock123', videoId: J.getJob(j.id).remote.id });
  assert.equal(s.thumbs[0].type, 'image/jpeg');
  await control({ thumbFail: true });
  const q = renderedProject('صورة مرفوضة');
  fs.writeFileSync(path.join(P.projectDir(q.id), 'thumb.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const k = Q.createJobs({ projectId: q.id, targets: ['youtube'], metadata: { youtube: { thumbnail: 'thumb.png' } } }).jobs[0];
  await until('published', () => J.getJob(k.id).status === 'published');
  assert.ok(J.getJob(k.id).warnings.some((w) => /الصورة المصغّ?رة/.test(w)));
});

await test('restart during an upload: the job resumes the same YouTube session after the server comes back', async () => {
  await reset(); await control({ chunkDelayMs: 80 });
  const p = renderedProject('إعادة تشغيل');
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'] }).jobs[0];
  await until('half uploaded', () => J.getJob(j.id).progress >= 0.3);
  await Q._restart(); // graceful shutdown → reload from disk → boot recovery
  assert.ok(['recovering', 'uploading'].includes(J.getJob(j.id).status));
  await control({ chunkDelayMs: 0 });
  await until('published', () => J.getJob(j.id).status === 'published');
  const s = await stats(), l = await last();
  assert.equal(s.sessions, 1, 'no second session');
  assert.ok(s.probes >= 1, 'resumed by asking YouTube for the offset');
  assert.equal(l.sha1, sha1(video));
  assert.equal(J.getJob(j.id).session, null);
});

await test('transient failures through the queue: retried with backoff until published; duplicate refused', async () => {
  await reset(); await control({ failChunks: Array.from({ length: 7 }, () => ({ status: 503 })) }); // more than one upload attempt can absorb
  const p = renderedProject('إعادة محاولة');
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'] }).jobs[0];
  await until('published', () => J.getJob(j.id).status === 'published', 20000);
  assert.ok(J.getJob(j.id).attempts >= 2, 'the queue retried after the upload gave up');
  assert.equal((await stats()).sessions, 1, 'and resumed the same session');
  assert.equal(Q.createJobs({ projectId: p.id, targets: ['youtube'] }).refused[0].code, 'duplicate');
});

await test('revoked consent: the job waits for the account instead of failing; linking again resumes it', async () => {
  await reset();
  const tokenFile = path.join(process.env.RS_DATA_DIR, 'youtube-token.json');
  const saved = fs.readFileSync(tokenFile);
  const { writeFileAtomic } = await import('../server/settings.mjs');
  writeFileAtomic(tokenFile, JSON.stringify({ refresh_token: 'revoked-refresh', access_token: 'stale', expiry: 0, channel: { id: 'UCmock', title: 'قناة تجريبية' } }));
  const p = renderedProject('صلاحية');
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'] }).jobs[0];
  await until('awaiting account', () => J.getJob(j.id).status === 'awaiting_account');
  assert.match(J.getJob(j.id).error.message, /اربط/);
  fs.writeFileSync(tokenFile, saved);
  Q.accountsChanged('youtube');
  await until('published', () => J.getJob(j.id).status === 'published');
});

async function linkChannel(channel) {
  await control({ nextChannel: channel });
  const hop = await fetch(YT.startAuth('http://127.0.0.1:4301/oauth/youtube/callback'), { redirect: 'manual' });
  return YT.finishAuth(Object.fromEntries(new URL(hop.headers.get('location')).searchParams));
}

await test('channels: a second and third channel are linked next to the first; the first stays the default', async () => {
  await linkChannel({ id: 'UCtwo', title: 'القناة التانية' });
  await linkChannel({ id: 'UCthree', title: 'القناة التالتة' });
  const st = YT.youtubeStatus();
  assert.deepEqual(st.channels.map((c) => c.id).sort(), ['UCmock', 'UCthree', 'UCtwo']);
  assert.equal(st.channel.id, 'UCmock', 'default unchanged');
  assert.equal(st.channels.filter((c) => c.default).length, 1);
  assert.ok(!JSON.stringify(st).includes('mock-refresh'), 'no tokens in the status');
  const disk = fs.readFileSync(path.join(process.env.RS_DATA_DIR, 'youtube-token.json'), 'utf8');
  assert.ok(!/mock-refresh|mock-access/.test(disk), 'every channel\'s tokens sealed');
  // linking the same channel again replaces its tokens, it does not add a copy
  await linkChannel({ id: 'UCtwo', title: 'القناة التانية' });
  assert.equal(YT.youtubeStatus().channels.length, 3);
});

await test('channels: each job uploads with its own channel\'s token; one render goes to several channels (no duplicate refusal)', async () => {
  await reset();
  const p = renderedProject('قنوات كتير');
  const r = Q.createJobs({ projectId: p.id, targets: ['youtube:UCtwo', 'youtube:UCthree', 'youtube'] });
  assert.equal(r.jobs.length, 3, JSON.stringify(r.refused));
  assert.deepEqual(r.jobs.map((j) => j.accountId).sort(), ['UCmock', 'UCthree', 'UCtwo']);
  assert.equal(r.jobs.find((j) => j.accountId === 'UCtwo').accountName, 'القناة التانية');
  for (const j of r.jobs) await until(`published ${j.accountId}`, () => J.getJob(j.id).status === 'published');
  assert.equal((await stats()).sessions, 3, 'one upload per channel (the next test checks which channel receives it)');
  assert.equal(Q.createJobs({ projectId: p.id, targets: ['youtube:UCtwo'] }).refused[0].code, 'duplicate', 'the same channel twice is still refused');
  assert.throws(() => Q.createJobs({ projectId: p.id, targets: ['youtube:../../x'] }), (e) => e.status === 400, 'a bad channel id is not a target');
});

await test('channels: the upload really goes to the chosen channel', async () => {
  await reset();
  const q = renderedProject('قناة محددة');
  const j = Q.createJobs({ projectId: q.id, targets: ['youtube:UCthree'] }).jobs[0];
  await until('published', () => J.getJob(j.id).status === 'published');
  assert.equal((await last()).channel, 'UCthree');
  const k = Q.createJobs({ projectId: q.id, targets: ['youtube'] }).jobs[0];
  await until('published', () => J.getJob(k.id).status === 'published');
  assert.equal((await last()).channel, 'UCmock', 'no channel named → the default one');
});

await test('channels: change the default; unlink one channel (revoked at Google), the others stay linked', async () => {
  YT.setDefaultChannel('UCtwo');
  assert.equal(YT.youtubeStatus().channel.id, 'UCtwo');
  assert.throws(() => YT.setDefaultChannel('UCnope'), (e) => e.status === 404);
  await reset();
  await YT.unlinkYoutube('UCthree');
  const st = YT.youtubeStatus();
  assert.deepEqual(st.channels.map((c) => c.id).sort(), ['UCmock', 'UCtwo']);
  assert.deepEqual((await stats()).revoked, ['mock-refresh-UCthree']);
  await assert.rejects(YT.unlinkYoutube('UCthree'), (e) => e.status === 404);
  // unlinking the default makes another channel the default
  await YT.unlinkYoutube('UCtwo');
  assert.equal(YT.youtubeStatus().channel.id, 'UCmock');
});

await test('channels: a job for an unlinked channel waits for it (other channels do not take it); linking it again starts it', async () => {
  await reset();
  const p = renderedProject('قناة اتفكت');
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube:UCtwo'] }).jobs[0];
  assert.equal(j.status, 'awaiting_account');
  assert.equal(Q.accountsChanged('youtube'), 0, 'UCmock is linked, but it is not the job\'s channel');
  await linkChannel({ id: 'UCtwo', title: 'القناة التانية' });
  assert.equal(Q.accountsChanged('youtube'), 1);
  await until('published', () => J.getJob(j.id).status === 'published');
  assert.equal((await last()).channel, 'UCtwo');
});

await test('channels: a token revoked for one channel unlinks only that channel', async () => {
  await reset();
  await linkChannel({ id: 'UCfour', title: 'القناة الرابعة' });
  await fetch(`${MOCK}/yt/revoke?token=mock-refresh-UCfour`, { method: 'POST' }); // revoked from the Google account page
  // force a refresh: expire the cached access token of UCfour
  const file = path.join(process.env.RS_DATA_DIR, 'youtube-token.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')); raw.accounts.UCfour.expiry = 0; fs.writeFileSync(file, JSON.stringify(raw));
  const p = renderedProject('صلاحية قناة');
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube:UCfour'] }).jobs[0];
  await until('awaiting account', () => J.getJob(j.id).status === 'awaiting_account');
  const ids = YT.youtubeStatus().channels.map((c) => c.id).sort();
  assert.deepEqual(ids, ['UCmock', 'UCtwo']);
  await Q.cancelJob(j.id);
});

await test('round 2: a finished session (video id saved) older than the session limit still never uploads again', async () => {
  await reset();
  const st = store(); st.set({ uri: 'http://127.0.0.1:9/never', size: fs.statSync(video).size, mtimeMs: Math.round(fs.statSync(video).mtimeMs), createdAt: Date.now() - 9 * 24 * 3600e3, videoId: 'mockVidOLD', privacy: 'unlisted' });
  const r = await YT.uploadVideo(video, META, { session: st });
  assert.equal(r.videoId, 'mockVidOLD');
  const x = await stats();
  assert.equal(x.sessions + x.probes + x.chunks, 0);
});

await test('round 2: a Retry-After sent with a failed status probe is honoured', async () => {
  await reset(); await control({ failChunks: [null, { drop: 'after' }], failProbes: 1, probeRetryAfter: 1 });
  const t0 = Date.now();
  await YT.uploadVideo(video, META, { session: store() });
  assert.ok(Date.now() - t0 >= 900, `waited ${Date.now() - t0} ms`);
  assert.equal((await last()).sha1, sha1(video));
  await control({ probeRetryAfter: 0 });
});

await test('round 2: a session found expired by a probe counts against the same single restart', async () => {
  await reset(); await control({ failChunks: [{ status: 503 }, { status: 503 }], probeExpire: 2 });
  await assert.rejects(YT.uploadVideo(video, META, { session: store() }), (e) => e.code === 'expired' && e.retryable);
  assert.equal((await stats()).sessions, 2, 'one restart, not an endless loop');
});

await test('round 2: a refresh that finishes after a relink (same refresh token reused) leaves the new link alone', async () => {
  await reset();
  await linkChannel({ id: 'UCgen', title: 'قناة الجيل' });
  const file = path.join(process.env.RS_DATA_DIR, 'youtube-token.json');
  const expire = () => { const raw = JSON.parse(fs.readFileSync(file, 'utf8')); raw.accounts.UCgen.expiry = 0; fs.writeFileSync(file, JSON.stringify(raw)); };
  /** Starts a refresh, waits until the mock holds it, relinks, then releases it: no timing assumptions. */
  async function raced(fail) {
    expire();
    const held = (await stats()).refreshHeld || 0;
    await control({ refreshHold: true, ...(fail ? { refreshFailNext: fail } : {}) });
    const pending = YT._accessTokenForTests({ channelId: 'UCgen' });
    const outcome = pending.then((v) => ({ v }), (e) => ({ e })); // handler attached before the answer is released
    await until('the old refresh reached the mock', async () => ((await stats()).refreshHeld || 0) > held);
    await linkChannel({ id: 'UCgen', title: 'قناة الجيل' }); // relink while the refresh is in flight (Google returns the same refresh token)
    const gen = JSON.parse(fs.readFileSync(file, 'utf8')).accounts.UCgen.linkGen;
    await control({ releaseRefresh: true });
    return { ...(await outcome), gen };
  }
  // a successful but stale refresh
  const a = await raced(null);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).accounts.UCgen.linkGen, a.gen, 'the new link was not overwritten');
  assert.ok(!a.e, a.e?.message);
  assert.equal(a.v, await YT._accessTokenForTests({ channelId: 'UCgen' }), 'the caller got the new link’s token');
  // an invalid_grant answer that belongs to the old link
  const b = await raced('invalid_grant');
  assert.ok(!b.e, 'the new link answers instead: ' + b.e?.message);
  // any other refusal of the old link (e.g. invalid_client, fixed meanwhile) does not count against the new link
  const c = await raced('invalid_client');
  assert.ok(!c.e, 'the new link answers instead: ' + c.e?.message);
  assert.ok(YT.youtubeStatus().channels.some((c) => c.id === 'UCgen'), 'the relinked channel is still linked');
  await YT.unlinkYoutube('UCgen');
});

await test('round 2: the generated description follows the configured byte limit', async () => {
  const f = path.join(process.env.RS_DATA_DIR, 'publish', 'capabilities.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ youtube: { limits: { descriptionMaxBytes: 1000 } } }));
  try {
    const d = YT.videoMetadata({ topic: 't', script: { title: 'عنوان', text: 'ع'.repeat(3000) }, stages: {}, render: { duration: 30, width: 1080, height: 1920 } }).description;
    assert.ok(Buffer.byteLength(d) <= 1000, Buffer.byteLength(d));
  } finally { fs.rmSync(f, { force: true }); }
});

await test('round 2: after a stop, a playlist insert that already happened is not repeated', async () => {
  await reset();
  assert.ok(YT.youtubeStatus().channels.find((c) => c.id === 'UCmock')?.playlists, 'UCmock was relinked with the playlist scope above');
  const st = store();
  const r = await YT.uploadVideo(video, { ...META, playlistId: 'PLonce' }, { session: st, channelId: 'UCmock' });
  assert.equal((await stats()).playlist.length, 1);
  // the stop came after the insert but before "playlistDone" was saved
  const { playlistDone, ...rest } = st.get();
  st.set(rest);
  const before = (await stats()).playlistRequests;
  const r2 = await YT.uploadVideo(video, { ...META, playlistId: 'PLonce' }, { session: st, channelId: 'UCmock' });
  assert.equal(r2.videoId, r.videoId);
  const x = await stats();
  assert.equal(x.playlistRequests, before, 'no second insert');
  assert.equal(x.playlist.length, 1);
});

/** Runs fn with fewer local probe retries (keeps the waits short). */
async function fewRetries(fn) { const was = process.env.YT_TRANSIENT_RETRIES; process.env.YT_TRANSIENT_RETRIES = '2'; try { return await fn(); } finally { process.env.YT_TRANSIENT_RETRIES = was; } }
/** failChunks entries that let every chunk but the last one through. */
const untilLast = () => Array(Math.ceil(fs.statSync(video).size / (256 * 1024)) - 1).fill({});

await test('round 3: the last probe’s Retry-After reaches the queue when the probe budget runs out', async () => {
  await reset(); await control({ failChunks: [{ status: 503 }], failProbes: 50, probeRetryAfter: 1 });
  await fewRetries(() => assert.rejects(YT.uploadVideo(video, META, { session: store() }), (e) => e.retryable && e.retryAfterMs >= 1000));
});

await test('round 3: a failed playlist lookup after a stop never inserts (it could add the video twice)', async () => {
  await reset();
  const st = store();
  const r = await YT.uploadVideo(video, { ...META, playlistId: 'PLlookup' }, { session: st, channelId: 'UCmock' });
  const { playlistDone, ...rest } = st.get();
  st.set(rest);
  const before = (await stats()).playlistRequests;
  await control({ playlistLookupFail: 503 });
  const r2 = await YT.uploadVideo(video, { ...META, playlistId: 'PLlookup' }, { session: st, channelId: 'UCmock' });
  assert.equal(r2.videoId, r.videoId);
  assert.equal((await stats()).playlistRequests, before, 'no insert without a confirmed answer');
  assert.ok(r2.warnings.some((w) => /أتأكد/.test(w)), r2.warnings.join());
  assert.equal((await stats()).playlist.length, 1);
});

await test('round 3: a stop after the last chunk was sent + an expired session → no second upload, a clear message', async () => {
  await reset();
  const st = store();
  // the connection drops after YouTube stored the last chunk (the answer is lost)
  await control({ failChunks: [...untilLast(), { drop: 'after' }], failProbes: 50 });
  await fewRetries(() => assert.rejects(YT.uploadVideo(video, META, { session: st }), (e) => e.retryable));
  assert.ok(st.get()?.finalizing, 'the last chunk was marked before it was sent');
  // a long stop: the session is old and YouTube no longer knows it
  st.set({ ...st.get(), createdAt: Date.now() - 9 * 24 * 3600e3 });
  await control({ failProbes: 0, expireNow: true });
  const sessions = (await stats()).sessions;
  await assert.rejects(YT.uploadVideo(video, META, { session: st }), (e) => e.code === 'unconfirmed' && !e.retryable);
  assert.equal((await stats()).sessions, sessions, 'no new upload session');
  // an unanswered last chunk whose session expires in the same run is not re-uploaded either
  await reset(); await control({ failChunks: [...untilLast(), { drop: 'after' }], probeExpire: 1 });
  await assert.rejects(YT.uploadVideo(video, META, { session: store() }), (e) => e.code === 'unconfirmed');
  assert.equal((await stats()).sessions, 1);
  // while a last chunk refused outright with 404 (nothing stored) still starts a new session
  await reset(); await control({ failChunks: [...untilLast(), { status: 404 }] });
  const ok = await YT.uploadVideo(video, META, { session: store() });
  assert.ok(ok.videoId);
});

const jpeg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7)]);
function withDesigns(p) {
  p.thumbnails = { status: 'done', chosen: 0, options: [{ file: 'thumb-1.jpg', variant: 'frame' }, { file: 'thumb-2.jpg', variant: 'bold' }], at: new Date().toISOString() };
  fs.writeFileSync(path.join(P.projectDir(p.id), 'thumb-1.jpg'), jpeg(100));
  fs.writeFileSync(path.join(P.projectDir(p.id), 'thumb-2.jpg'), jpeg(222));
  return p;
}

await test('merge review: a design chosen while the video uploads is the one the video ends up with', async () => {
  await reset(); await control({ chunkDelayMs: 60 });
  const p = withDesigns(renderedProject('اختيار أثناء الرفع'));
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'] }).jobs[0];
  await until('uploading', () => J.getJob(j.id).status === 'uploading');
  await P.chooseThumbnail(p.id, 1); // nothing published yet: succeeds, nothing sent now
  await control({ chunkDelayMs: 0 });
  await until('published', () => J.getJob(j.id).status === 'published');
  await until('thumbnail reconciled', async () => J.getJob(j.id).thumbnail?.file === 'thumb-2.jpg');
  const t = (await stats()).thumbs.filter((x) => x.videoId === J.getJob(j.id).remote.id).at(-1);
  assert.equal(t.bytes, 226, 'the second design is on the video');
});

await test('merge review: cancelling during the thumbnail step keeps the published video on the job', async () => {
  await reset(); await control({ thumbDelayMs: 800 });
  const p = withDesigns(renderedProject('إلغاء أثناء الصورة'));
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'] }).jobs[0];
  await until('video uploaded', async () => (await last())?.bytes === fs.statSync(video).size && J.getJob(j.id).progress === 1);
  await sleep(100);
  const r = await Q.cancelJob(j.id);
  await control({ thumbDelayMs: 0 });
  assert.equal(r.status, 'published', 'the video exists: the job says so');
  assert.match(r.remote.id, /^mockVid/);
  assert.equal((await stats()).sessions, 1);
});

await test('merge review: choosing a design updates a video published before the queue existed', async () => {
  await reset();
  const p = withDesigns(renderedProject('نشر قديم'));
  p.publish = { status: 'done', videoId: 'mockVidLEGACY', url: 'https://youtu.be/mockVidLEGACY', log: [] };
  await P.chooseThumbnail(p.id, 1);
  const t = (await stats()).thumbs.at(-1);
  assert.equal(t.videoId, 'mockVidLEGACY');
  assert.equal(P.getProject(p.id).publish.thumbnail.file, 'thumb-2.jpg');
});

// ---- round 4 of the review ----------------------------------------------------------------
await test('round 4: a saved channel that is not linked waits for it; nothing goes to the default channel', async () => {
  await reset();
  const p = renderedProject('قناة مش مربوطة');
  P.setPublishing(p.id, { targets: ['youtube:UCgone'] });
  const before = (await stats()).sessions;
  const r = P.publishProject(p.id, { channels: [], metadata: { youtube: { madeForKids: 'no' } } });
  assert.equal(r.jobs.length, 1);
  assert.equal(r.jobs[0].accountId, 'UCgone');
  assert.equal(r.jobs[0].status, 'awaiting_account');
  await sleep(150);
  assert.equal((await stats()).sessions, before, 'no upload to the default channel');
  await Q.cancelJob(r.jobs[0].id);
});

const tokenFile = () => path.join(process.env.RS_DATA_DIR, 'youtube-token.json');
function expireToken(id) { const raw = JSON.parse(fs.readFileSync(tokenFile(), 'utf8')); raw.accounts[id].expiry = 0; fs.writeFileSync(tokenFile(), JSON.stringify(raw)); }

await test('round 4: a 429 from the token endpoint is retryable (with its Retry-After), not "relink the channel"', async () => {
  await reset();
  expireToken('UCmock');
  await control({ refreshFailNext: 'rate_limit_exceeded', refreshFailStatus: 429, refreshRetryAfter: 3 });
  await assert.rejects(YT._accessTokenForTests({ channelId: 'UCmock' }), (e) => e.retryable && e.code === 'server' && e.retryAfterMs === 3000);
  assert.ok(YT.youtubeStatus().channels.some((c) => c.id === 'UCmock'), 'still linked');
});

await test('round 4: cancelling a job while its token refresh hangs ends at once', async () => {
  await reset();
  expireToken('UCmock');
  const held = (await stats()).refreshHeld || 0;
  await control({ refreshHold: true });
  const ctl = new AbortController();
  const t0 = Date.now();
  const up = YT.uploadVideo(video, META, { session: store(), signal: ctl.signal, channelId: 'UCmock' }).then(() => 'done', (e) => e);
  await until('refresh held', async () => ((await stats()).refreshHeld || 0) > held);
  ctl.abort('cancel');
  const e = await up;
  assert.notEqual(e, 'done', 'the upload stopped'); // fetch rejects with the abort reason itself
  assert.ok(Date.now() - t0 < 2000, 'did not wait for the refresh');
  await control({ releaseRefresh: true });
});

await test('round 4: an inherited name is never a linked channel (404, store unchanged)', async () => {
  const before = fs.readFileSync(tokenFile(), 'utf8');
  assert.throws(() => YT.setDefaultChannel('constructor'), (e) => e.status === 404);
  await assert.rejects(YT.unlinkYoutube('constructor'), (e) => e.status === 404);
  assert.equal(fs.readFileSync(tokenFile(), 'utf8'), before);
});

await test('round 4: unlink-all does not revoke a grant that was linked again during an earlier revoke', async () => {
  await reset();
  await linkChannel({ id: 'UCra', title: 'أ' });
  await linkChannel({ id: 'UCrb', title: 'ب' });
  await control({ revokeDelayMs: 300 });
  const n0 = (await stats()).revokeRequests || 0;
  const all = YT.unlinkYoutube();
  await until('first revoke started', async () => ((await stats()).revokeRequests || 0) > n0);
  const first = (await stats()).revoking;
  const again = first === 'mock-refresh-UCrb' ? { id: 'UCra', title: 'أ' } : { id: 'UCrb', title: 'ب' };
  await linkChannel(again); // same grant as before (the mock reuses it per channel)
  await all;
  await control({ revokeDelayMs: 0 });
  assert.ok(!(await stats()).revoked.includes(`mock-refresh-${again.id}`), 'the relinked grant was not revoked');
  assert.ok(YT.youtubeStatus().channels.some((c) => c.id === again.id));
  await linkChannel({ id: 'UCmock', title: 'قناة تجريبية' }); // back to the default channel for the next tests
  for (const c of YT.youtubeStatus().channels) if (c.id !== 'UCmock') await YT.unlinkYoutube(c.id);
  YT.setDefaultChannel('UCmock');
});

await test('round 4: a regeneration during the upload (same file names) still puts the new design on the video', async () => {
  await reset(); await control({ chunkDelayMs: 60 });
  const p = withDesigns(renderedProject('توليد أثناء الرفع'));
  p.thumbnails.options = p.thumbnails.options.map((o) => ({ ...o, gen: 'g1' }));
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'], metadata: { youtube: { madeForKids: 'no' } } }).jobs[0];
  await until('uploading', () => J.getJob(j.id).status === 'uploading');
  // a new run rewrites thumb-1.jpg with a new design
  p.thumbnails.options = p.thumbnails.options.map((o) => ({ ...o, gen: 'g2' }));
  fs.writeFileSync(path.join(P.projectDir(p.id), 'thumb-1.jpg'), jpeg(333));
  await control({ chunkDelayMs: 0 });
  await until('published', () => J.getJob(j.id).status === 'published');
  await until('new generation on the video', () => J.getJob(j.id).thumbnail?.gen === 'g2');
  const t = (await stats()).thumbs.filter((x) => x.videoId === J.getJob(j.id).remote.id).at(-1);
  assert.equal(t.bytes, 337);
});

await test('round 4: a user cancel after the video exists sends no later thumbnail update', async () => {
  await reset(); await control({ thumbDelayMs: 600 });
  const p = withDesigns(renderedProject('إلغاء من غير صورة بعدها'));
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'], metadata: { youtube: { madeForKids: 'no' } } }).jobs[0];
  await until('video uploaded', async () => (await last())?.bytes === fs.statSync(video).size && J.getJob(j.id).progress === 1);
  await sleep(60);
  P.getProject(p.id).thumbnails.chosen = 1; // another design chosen meanwhile
  const r = await Q.cancelJob(j.id);
  assert.equal(r.status, 'published');
  await control({ thumbDelayMs: 0 });
  await sleep(400);
  assert.ok(!(await stats()).thumbs.some((x) => x.videoId === r.remote.id && x.bytes === 226), 'design 2 was not sent after the cancel');
});

await test('round 4: a video published before the queue gets the new choice even when the project has newer jobs', async () => {
  await reset();
  const p = withDesigns(renderedProject('قديم وجديد'));
  p.publish = { status: 'done', videoId: 'mockVidOLD', url: 'https://youtu.be/mockVidOLD', log: [] };
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'], mode: 'review', onInvalid: 'keep', metadata: { youtube: { madeForKids: 'no' } } }).jobs[0];
  await P.chooseThumbnail(p.id, 1);
  assert.ok((await stats()).thumbs.some((x) => x.videoId === 'mockVidOLD' && x.bytes === 226));
  Q.rejectJob(j.id);
});

await test('round 4: an unconfirmed upload cannot be edited into a new upload, nor retried', async () => {
  await reset();
  const p = renderedProject('مش مؤكد');
  const st = store();
  await control({ failChunks: [...untilLast(), { drop: 'after' }], failProbes: 50 });
  const j = Q.createJobs({ projectId: p.id, targets: ['youtube'], metadata: { youtube: { madeForKids: 'no' } } }).jobs[0];
  // the queue job: make it look like the unconfirmed case (finalizing session, failed with code unconfirmed)
  await until('settled', () => ['recovering', 'failed', 'published'].includes(J.getJob(j.id).status), 20000);
  await Q.cancelJob(j.id).catch(() => {});
  const k = J.insertJob({ projectId: p.id, platform: 'youtube', accountId: 'UCmock', video: J.getJob(j.id).video, metadata: J.getJob(j.id).metadata, status: 'ready', dedupeKey: 'unconfirmed-test', duplicateOf: j.id });
  J.setSession(k, { uri: 'http://127.0.0.1:4393/yt/session/x', size: 1, mtimeMs: 1, offset: 0, finalizing: true, createdAt: Date.now() });
  J.setStatus(k, 'uploading', {}); J.setStatus(k, 'failed', { error: { code: 'unconfirmed', message: 'x' } });
  const sessions = (await stats()).sessions;
  assert.throws(() => Q.updateJob(k.id, { metadata: { title: 'جديد' } }), (e) => e.status === 409);
  assert.ok(J.getJob(k.id).session, 'session kept');
  assert.throws(() => Q.retryJob(k.id), (e) => e.status === 409);
  await sleep(100);
  assert.equal((await stats()).sessions, sessions, 'no new upload');
  void st;
});

await test('secrets: session URLs and tokens never reach logs, job JSON or the API copy', async () => {
  const disk = fs.readFileSync(path.join(process.env.RS_DATA_DIR, 'publish', 'jobs.json'), 'utf8');
  const logs = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  const api = JSON.stringify(J.allJobs().map(J.publicJob));
  for (const [where, text] of [['jobs.json', disk], ['server.log', logs], ['API', api]]) {
    assert.ok(!/\/yt\/session\//.test(text), `${where}: no upload session URL`);
    assert.ok(!/mock-access-|mock-refresh|csecret-XYZ/.test(text), `${where}: no token or client secret`);
  }
});

await Q.shutdown();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n} YouTube publishing tests passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
