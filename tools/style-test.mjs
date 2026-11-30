// Channel Style Learning — Phase 2 (reference import) + Phase 3 (analyzer) against a real server.
// The reference videos are synthetic (tools/style-fixtures.mjs) with known ground truth, so accuracy is measured.
//   node tools/style-test.mjs          (STYLE_FIXTURES=<dir> reuses fixtures made earlier)
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtures } from './style-fixtures.mjs';
import * as X from '../server/style/features.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-style-'));
const DATA = path.join(TMP, 'data');
const PORT = 4331, BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0, failed = 0;
const results = {};
async function test(name, fn) { const t = Date.now(); try { await fn(); n++; console.log('✔', name, `(${Date.now() - t} ms)`); } catch (e) { failed++; console.log('✖', name, '—', e.message); } }

let server = null;
function startServer() {
  server = spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: DATA, RS_MAX_REF_MB: '20' } });
  return (async () => { for (let i = 0; i < 150; i++) { try { await fetch(`${BASE}/api/health`); return; } catch { await sleep(100); } } throw new Error('server not up'); })();
}
async function stopServer(hard = false) {
  if (!server) return;
  const p = server; server = null;
  const gone = new Promise((r) => p.once('exit', r));
  p.kill(hard ? 'SIGKILL' : 'SIGTERM');
  await Promise.race([gone, sleep(10000)]);
}
process.on('exit', () => { try { server?.kill('SIGKILL'); } catch {} });

const H = { Origin: BASE };
const api = async (p, o = {}) => { const r = await fetch(BASE + p, { ...o, headers: { ...H, 'Content-Type': 'application/json', ...(o.headers || {}) } }); const b = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(b)}`); return b; };
const upload = (file, { name = path.basename(file), rights = 'own', analyze = false } = {}) => fetch(`${BASE}/api/styles/refs`, {
  method: 'POST', body: fs.readFileSync(file), headers: { ...H, 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(name), ...(rights ? { 'X-Rights': rights } : {}), 'X-Analyze': String(analyze) },
});
async function until(desc, fn, ms = 180000) { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(200); } }
const tempLeft = () => { const d = path.join(DATA, 'styles', 'refs'); return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.startsWith('.upload-')) : []; };
async function analyzed(id) {
  await api(`/api/styles/refs/${id}/analyze`, { method: 'POST', body: '{}' });
  const r = await until(`analysis of ${id}`, async () => { const x = await api(`/api/styles/refs/${id}`); return ['done', 'failed', 'cancelled'].includes(x.analysis.status) ? x : null; });
  assert.equal(r.analysis.status, 'done', r.analysis.error || '');
  return { ref: r, a: await api(`/api/styles/refs/${id}/analysis`) };
}
/** recall / precision of detected boundary times against the truth (± tol s) */
function match(detected, truth, tol = 0.2) {
  const used = new Set(); let hit = 0;
  for (const t of truth) { const k = detected.findIndex((d, i) => !used.has(i) && Math.abs(d - t) <= tol); if (k >= 0) { used.add(k); hit++; } }
  return { recall: hit / truth.length, precision: detected.length ? hit / detected.length : 0 };
}

// ---------------------------------------------------------------------------------------------------
const FX_DIR = process.env.STYLE_FIXTURES || path.join(TMP, 'fixtures');
const t0 = Date.now();
const FX = await makeFixtures(FX_DIR);
console.log(`fixtures ready in ${Date.now() - t0} ms → ${FX_DIR}`);
// a 60 s 720p clip: long enough to cancel an analysis half-way
const LONG = path.join(FX_DIR, 'long.mp4');
if (!fs.existsSync(LONG)) execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=60', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '40', LONG]);
await startServer();

const ids = {};
console.log('— Phase 2: reference import —');
await test('upload without stating ownership/permission is refused and nothing reaches disk', async () => {
  const r = await upload(FX.fast.file, { rights: null });
  assert.equal(r.status, 400);
  const r2 = await upload(FX.fast.file, { rights: 'borrowed' });
  assert.equal(r2.status, 400);
  assert.deepEqual(tempLeft(), []);
  assert.equal((await api('/api/styles/refs')).refs.length, 0);
});
await test('several local videos import with their metadata (9:16, 16:9, 1:1)', async () => {
  for (const k of ['fast', 'slow', 'mixed']) {
    const r = await upload(FX[k].file, { name: `${k} reference.mp4` });
    const b = await r.json();
    assert.equal(r.status, 201, JSON.stringify(b));
    ids[k] = b.id;
    assert.match(b.id, /^[a-f0-9]{12}$/);
    assert.equal(b.name, `${k} reference.mp4`);
    assert.equal(b.rights, 'own');
    assert.ok(Math.abs(b.duration - FX[k].duration) < 0.2, `${k} duration ${b.duration}`);
    assert.equal(b.analysis.status, 'none');
  }
  const list = (await api('/api/styles/refs')).refs;
  assert.equal(list.length, 3);
  const asp = (r) => (r.width / r.height).toFixed(2);
  assert.deepEqual(list.map(asp).sort(), ['0.56', '1.00', '1.78']);
  assert.equal((await api(`/api/styles/refs/${ids.slow}`)).hasAudio, true);
  assert.equal((await api(`/api/styles/refs/${ids.mixed}`)).hasAudio, false);
});
await test('thumbnail is a JPEG and the preview video is seekable (range request → 206)', async () => {
  const t = await fetch(`${BASE}/api/styles/refs/${ids.fast}/thumb`);
  assert.equal(t.status, 200);
  const b = Buffer.from(await t.arrayBuffer());
  assert.equal(b[0], 0xff); assert.equal(b[1], 0xd8);
  const v = await fetch(`${BASE}/api/styles/refs/${ids.fast}/video`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(v.status, 206);
  assert.equal((await v.arrayBuffer()).byteLength, 100);
  assert.equal(v.headers.get('content-type'), 'video/mp4');
});
await test('invalid files are refused with a reason: text, fake container, audio only, truncated (moov lost)', async () => {
  for (const [k, code] of [['text', 415], ['garbage', 415], ['audioOnly', 415], ['truncated', 415]]) {
    const r = await upload(FX.broken[k]);
    const b = await r.json();
    assert.equal(r.status, code, `${k}: ${r.status} ${JSON.stringify(b)}`);
    assert.ok(b.error && b.error.length > 5, `${k} has a reason`);
  }
  assert.deepEqual(tempLeft(), [], 'no temp file left behind');
  assert.equal((await api('/api/styles/refs')).refs.length, 3, 'nothing was added');
});
await test('a file over the size limit is refused with 413 while streaming (limit RS_MAX_REF_MB=20)', async () => {
  const big = path.join(TMP, 'big.mp4');
  fs.writeFileSync(big, Buffer.concat([fs.readFileSync(FX.fast.file).subarray(0, 64), Buffer.alloc(22 * 1024 * 1024, 1)]));
  const r = await upload(big).catch((e) => ({ status: 'reset', e }));
  assert.ok(r.status === 413 || r.status === 'reset', `got ${r.status}`);
  await sleep(300);
  assert.deepEqual(tempLeft(), []);
  assert.equal((await api('/api/styles/refs')).refs.length, 3);
});
await test('rename and remove a reference (its folder is deleted)', async () => {
  const extra = await (await upload(FX.fast.file, { name: 'duplicate.mp4', rights: 'permitted' })).json();
  assert.equal(extra.rights, 'permitted');
  const ren = await api(`/api/styles/refs/${extra.id}`, { method: 'PATCH', body: JSON.stringify({ name: 'renamed', notes: 'my second channel' }) });
  assert.equal(ren.name, 'renamed'); assert.equal(ren.notes, 'my second channel');
  await api(`/api/styles/refs/${extra.id}`, { method: 'DELETE' });
  assert.equal((await fetch(`${BASE}/api/styles/refs/${extra.id}`)).status, 404);
  assert.ok(!fs.existsSync(path.join(DATA, 'styles', 'refs', extra.id)));
  assert.equal((await api('/api/styles/refs')).refs.length, 3);
});
await test('restart: references and their metadata survive', async () => {
  const before = (await api('/api/styles/refs')).refs.map(({ analyzing, missing, ...r }) => r);
  await stopServer(); await startServer();
  const after = (await api('/api/styles/refs')).refs.map(({ analyzing, missing, ...r }) => r);
  assert.deepEqual(after, before);
});
await test('a reference whose file was removed from disk is reported missing and cannot be analyzed', async () => {
  const extra = await (await upload(FX.mixed.file, { name: 'will vanish.mp4' })).json();
  fs.rmSync(path.join(DATA, 'styles', 'refs', extra.id, extra.file));
  const r = await api(`/api/styles/refs/${extra.id}`);
  assert.equal(r.missing, true);
  const a = await fetch(`${BASE}/api/styles/refs/${extra.id}/analyze`, { method: 'POST', headers: H });
  assert.equal(a.status, 410);
  await api(`/api/styles/refs/${extra.id}`, { method: 'DELETE' });
});

console.log('— Phase 3: analyzer —');
await test('fast (9:16): hard cuts, rhythm, static camera, palette, outlined captions, music bed', async () => {
  const { a } = await analyzed(ids.fast); results.fast = a;
  const det = a.editing.boundaries.map((b) => b.t);
  const m = match(det, FX.fast.cuts, 0.15);
  assert.ok(m.recall >= 0.9 && m.precision >= 0.9, `cuts recall ${m.recall} precision ${m.precision} (${det.join(', ')})`);
  assert.ok(a.editing.boundaries.every((b) => b.kind === 'cut' && b.type === 'none'));
  const truthMedian = X.median(FX.fast.shots);
  assert.ok(Math.abs(a.editing.stats.median - truthMedian) / truthMedian < 0.15, `median ${a.editing.stats.median} vs ${truthMedian}`);
  assert.ok(['fast', 'very-fast'].includes(a.editing.pace));
  assert.ok(a.camera.staticShare >= 0.8, `static ${a.camera.staticShare}`);
  assert.ok(X.deltaE(a.visual.background.lab, X.rgbToLab(X.fromHex(FX.fast.bg))) < 10, `bg ${a.visual.background.hex}`);
  assert.equal(a.visual.theme, 'dark');
  assert.ok(a.visual.layout.card >= 0.6, `card layout ${JSON.stringify(a.visual.layout)}`);
  const cap = a.text.caption;
  assert.ok(cap, 'caption band found');
  assert.equal(cap.position, 'bottom'); assert.equal(cap.outline, true); assert.equal(cap.style, 'outline'); assert.equal(cap.align, 'center');
  assert.ok(X.rgbToLab(X.fromHex(cap.textColor))[0] > 85, `white text ${cap.textColor}`);
  assert.ok(cap.captionSec > 0.8 && cap.captionSec < 4, `caption time ${cap.captionSec} (truth 1.5 s, estimate)`);
  // audio against the stems rendered alone
  const pcm = (f) => { const b = fs.readFileSync(f); return new Int16Array(b.buffer, b.byteOffset, b.length / 2); };
  const vTruth = X.audioFeatures(pcm(FX.fast.stems.voice)).voiceDb;
  const mp = pcm(FX.fast.stems.music); let s = 0; for (const v of mp) s += v * v;
  const mTruth = 10 * Math.log10(s / mp.length / 32768 / 32768);
  assert.equal(a.audio.hasMusic, true);
  assert.ok(Math.abs(a.audio.voiceDb - vTruth) <= 2, `voice ${a.audio.voiceDb} vs ${vTruth.toFixed(1)}`);
  assert.ok(Math.abs(a.audio.musicDb - mTruth) <= 3.5, `music ${a.audio.musicDb} vs ${mTruth.toFixed(1)}`);
  results.fastAudioTruth = { voice: +vTruth.toFixed(1), music: +mTruth.toFixed(1) };
});
await test('slow (16:9): cross-fades, long shots, Ken Burns zoom-in, boxed title, voice without music', async () => {
  const { a } = await analyzed(ids.slow); results.slow = a;
  const det = a.editing.boundaries.map((b) => b.t);
  const m = match(det, FX.slow.cuts, 0.3);
  assert.ok(m.recall === 1 && m.precision === 1, `fades ${det.join(', ')}`);
  assert.ok(a.editing.boundaries.every((b) => b.kind === 'gradual' && b.type === 'fade'), JSON.stringify(a.editing.boundaries));
  assert.ok(Math.abs(a.editing.transitionSec - 0.6) <= 0.25, `transition length ${a.editing.transitionSec}`);
  assert.ok(a.editing.stats.median > 3.5 && a.editing.stats.median < 4.6);
  assert.ok(['slow', 'medium'].includes(a.editing.pace));
  assert.ok(a.camera.kenBurnsShare >= 0.5 && a.camera.zoomDirection === 'in', JSON.stringify(a.camera));
  assert.equal(a.visual.layout.full >= 0.6, true);
  assert.ok(a.text.title && a.text.title.position === 'top' && a.text.title.boxed, JSON.stringify(a.text.title));
  assert.equal(a.audio.hasMusic, false);
  assert.ok(a.audio.silence.count >= 4, `silences ${a.audio.silence.count}`);
});
await test('mixed (1:1, no audio): four gradual transitions found, at least 3 of 4 types right', async () => {
  const { a } = await analyzed(ids.mixed); results.mixed = a;
  const det = a.editing.boundaries.map((b) => b.t);
  const m = match(det, FX.mixed.cuts, 0.3);
  assert.ok(m.recall === 1 && m.precision === 1, `boundaries ${det.join(', ')}`);
  const types = a.editing.boundaries.map((b) => b.type);
  const right = types.filter((t, i) => t === FX.mixed.transitionTypes[i]).length;
  assert.ok(right >= 3, `types ${types.join(',')} vs ${FX.mixed.transitionTypes.join(',')}`);
  assert.equal(a.audio, null);
  results.mixedTypes = { detected: types, truth: FX.mixed.transitionTypes };
});
await test('cache: analyzing an unchanged file again reuses the stored result', async () => {
  const t = Date.now();
  const r = await api(`/api/styles/refs/${ids.fast}/analyze`, { method: 'POST', body: '{}' });
  assert.equal(r.cached, true);
  assert.ok(Date.now() - t < 1000);
  const forced = await api(`/api/styles/refs/${ids.fast}/analyze`, { method: 'POST', body: JSON.stringify({ force: true }) });
  assert.equal(forced.queued, true, 'force re-analyzes');
  await until('forced done', async () => (await api(`/api/styles/refs/${ids.fast}`)).analysis.status === 'done');
});
let longId;
await test('cancel: a running analysis stops at once and can be started again', async () => {
  const r = await (await upload(LONG, { name: 'long.mp4' })).json();
  longId = r.id;
  await api(`/api/styles/refs/${longId}/analyze`, { method: 'POST', body: '{}' });
  await until('running with progress', async () => { const x = await api(`/api/styles/refs/${longId}`); return x.analysis.status === 'running' && x.analysis.progress > 0 ? x : null; }, 60000);
  // the analysis runs in a worker thread: the server keeps answering while it works
  const lat = [];
  for (let k = 0; k < 5; k++) { const t = Date.now(); await fetch(`${BASE}/api/health`); lat.push(Date.now() - t); await sleep(100); }
  results.healthLatencyMs = lat;
  assert.ok(Math.max(...lat) < 500, `server blocked during analysis: ${lat.join(', ')} ms`);
  const c = await api(`/api/styles/refs/${longId}/cancel`, { method: 'POST', body: '{}' });
  assert.equal(c.cancelled, true);
  const after = await until('cancelled', async () => { const x = await api(`/api/styles/refs/${longId}`); return x.analysis.status === 'cancelled' ? x : null; }, 10000);
  assert.equal(after.analyzing, false);
  assert.equal((await fetch(`${BASE}/api/styles/refs/${longId}/analysis`)).status, 404, 'no partial result stored');
});
await test('restart during an analysis: the reference is marked interrupted and analyzes fine afterwards', async () => {
  await api(`/api/styles/refs/${longId}/analyze`, { method: 'POST', body: '{}' });
  await until('running', async () => (await api(`/api/styles/refs/${longId}`)).analysis.status === 'running', 60000);
  await stopServer(true); // hard kill: no graceful shutdown
  await startServer();
  const r = await api(`/api/styles/refs/${longId}`);
  assert.equal(r.analysis.status, 'interrupted');
  const t = Date.now();
  const { a } = await analyzed(longId);
  results.long = { ms: a.sampling.ms, wall: Date.now() - t, frames: a.sampling };
  assert.ok(a.editing.stats.count >= 1);
});
await test('performance: analysis time per reference (logged), < 1× real time on the long clip', async () => {
  for (const k of ['fast', 'slow', 'mixed']) console.log(`    ${k}: ${results[k].sampling.ms} ms for ${results[k].source.duration} s (${results[k].sampling.dense} dense + ${results[k].sampling.sparse} sparse frames)`);
  console.log(`    long (60 s 720p): ${results.long.ms} ms`);
  assert.ok(results.long.ms < 60000, `long clip took ${results.long.ms} ms`);
});

console.log('— Phase 4: style profiles —');
const profiles = {};
const raw = (p, o = {}) => fetch(BASE + p, { ...o, headers: { ...H, 'Content-Type': 'application/json', ...(o.headers || {}) } });
await test('create a profile from ONE reference: structured values, schema-valid, confidence per section', async () => {
  const p = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'قناة سريعة', description: 'cuts', refIds: [ids.fast] }) });
  profiles.one = p;
  assert.match(p.id, /^[a-f0-9]{12}$/);
  assert.equal(p.references.length, 1); assert.equal(p.references[0].aspect, '9:16');
  assert.ok(Math.abs(p.editing.medianShotDuration - X.median(FX.fast.shots)) < 0.2);
  assert.deepEqual(p.editing.transitionPreferences, [{ type: 'none', share: 1 }]);
  assert.ok(['fast', 'very-fast'].includes(p.editing.editingPace));
  assert.equal(p.editing.shotDurationDistribution.samples.length, p.editing.shotDurationDistribution.count);
  assert.equal(p.visual.theme, 'dark');
  assert.ok(X.deltaE(X.rgbToLab(X.fromHex(p.visual.roles.bg)), X.rgbToLab(X.fromHex(FX.fast.bg))) < 10, p.visual.roles.bg);
  assert.ok(X.rgbToLab(X.fromHex(p.visual.roles.text))[0] > 85, `text role ${p.visual.roles.text}`);
  assert.equal(p.typography.captionStyle.style, 'outline'); assert.equal(p.typography.captionStyle.position, 'bottom');
  assert.equal(p.typography.fontFamily, null, 'the font is never "identified"');
  assert.equal(p.audio.hasMusic, true);
  for (const k of ['editing', 'transitions', 'camera', 'visual', 'typography', 'captions', 'audio']) assert.ok(p.confidence[k] >= 0 && p.confidence[k] <= 1, `confidence.${k}`);
  assert.deepEqual(p.manual, []);
});
await test('create a profile from SEVERAL references: distributions merge, agreement lowers the editing confidence', async () => {
  const p = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'mix', refIds: [ids.fast, ids.slow, ids.mixed] }) });
  profiles.many = p;
  assert.equal(p.references.length, 3);
  const types = p.editing.transitionPreferences.map((t) => t.type);
  assert.ok(types.includes('none') && types.includes('fade'), types.join(','));
  assert.ok(Math.abs(p.editing.transitionPreferences.reduce((s, t) => s + t.share, 0) - 1) < 0.01);
  assert.equal(p.editing.shotDurationDistribution.count, results.fast.editing.shots.length + results.slow.editing.shots.length + results.mixed.editing.shots.length);
  assert.ok(p.confidence.editing < profiles.one.confidence.editing, `${p.confidence.editing} < ${profiles.one.confidence.editing}`);
  const list = (await api('/api/styles/profiles')).profiles;
  assert.equal(list.length, 2);
  assert.ok(list.every((s) => s.palette.length && s.references >= 1 && s.createdAt));
});
await test('a profile needs analyzed references (409 names them) and existing ones (404)', async () => {
  const fresh = await (await upload(FX.mixed.file, { name: 'not analyzed.mp4' })).json();
  const r = await raw('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ refIds: [ids.fast, fresh.id] }) });
  assert.equal(r.status, 409); assert.deepEqual((await r.json()).pending, ['not analyzed.mp4']);
  assert.equal((await raw('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ refIds: ['aaaaaaaaaaaa'] }) })).status, 404);
  assert.equal((await raw('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ refIds: [] }) })).status, 400);
  await api(`/api/styles/refs/${fresh.id}`, { method: 'DELETE' });
});
await test('edit by hand: values change, the paths are recorded, colours keep the roles consistent', async () => {
  const p = await api(`/api/styles/profiles/${profiles.one.id}`, { method: 'PATCH', body: JSON.stringify({
    name: 'قناة سريعة ٢', typography: { fontFamily: 'cairo', captionStyle: { style: 'karaoke', highlightColor: '#FFD23F' } }, editing: { medianShotDuration: 1.6, transitionPreferences: [{ type: 'none', share: 3 }, { type: 'zoom', share: 1 }] },
  }) });
  assert.equal(p.name, 'قناة سريعة ٢'); assert.equal(p.typography.captionStyle.style, 'karaoke'); assert.equal(p.typography.fontFamily, 'cairo');
  assert.equal(p.typography.captionStyle.position, 'bottom', 'untouched values stay');
  assert.deepEqual(p.editing.transitionPreferences, [{ type: 'none', share: 0.75 }, { type: 'zoom', share: 0.25 }], 'shares normalised');
  assert.equal(p.visual.roles.accent, '#FFD23F', 'a new highlight colour becomes the accent');
  for (const m of ['typography.fontFamily', 'typography.captionStyle.style', 'typography.captionStyle.highlightColor', 'editing.medianShotDuration', 'editing.transitionPreferences']) assert.ok(p.manual.includes(m), `manual has ${m}`);
  assert.deepEqual(await api(`/api/styles/profiles/${p.id}`), p, 'saved');
  profiles.one = p;
});
await test('invalid edits are refused with the schema errors and nothing changes on disk', async () => {
  for (const bad of [{ visual: { theme: 'purple' } }, { visual: { roles: { bg: 'red' } } }, { editing: { medianShotDuration: -3 } }, { typography: { captionStyle: { style: 'comic' } } }, { visual: 'x' }, { editing: { unknownField: 1 } }]) {
    const r = await raw(`/api/styles/profiles/${profiles.one.id}`, { method: 'PATCH', body: JSON.stringify(bad) });
    const b = await r.json();
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.ok(b.error, JSON.stringify(b));
  }
  assert.deepEqual(await api(`/api/styles/profiles/${profiles.one.id}`), profiles.one);
});
await test('rebuild from the references re-measures but keeps every hand-corrected value', async () => {
  const p = await api(`/api/styles/profiles/${profiles.one.id}/rebuild`, { method: 'POST', body: JSON.stringify({ refIds: [ids.fast, ids.slow] }) });
  assert.equal(p.references.length, 2);
  assert.equal(p.typography.captionStyle.style, 'karaoke'); assert.equal(p.editing.medianShotDuration, 1.6); assert.equal(p.typography.fontFamily, 'cairo');
  assert.ok(p.editing.shotDurationDistribution.count > profiles.one.editing.shotDurationDistribution.count, 're-measured');
  profiles.one = p;
});
await test('duplicate → an independent copy', async () => {
  const d = await api(`/api/styles/profiles/${profiles.one.id}/duplicate`, { method: 'POST', body: '{}' });
  assert.notEqual(d.id, profiles.one.id); assert.match(d.name, /نسخة/);
  assert.deepEqual({ ...d, id: 0, name: 0, createdAt: 0, updatedAt: 0 }, { ...profiles.one, id: 0, name: 0, createdAt: 0, updatedAt: 0 });
  await api(`/api/styles/profiles/${d.id}`, { method: 'PATCH', body: JSON.stringify({ editing: { medianShotDuration: 5 } }) });
  assert.equal((await api(`/api/styles/profiles/${profiles.one.id}`)).editing.medianShotDuration, 1.6, 'the original is untouched');
  profiles.dup = d;
});
await test('export → a downloadable JSON file; import → a new profile; broken imports are refused', async () => {
  const r = await fetch(`${BASE}/api/styles/profiles/${profiles.one.id}/export`);
  assert.match(r.headers.get('content-disposition'), /attachment/);
  const file = await r.json();
  assert.equal(file.kind, 'reel-studio-style-profile');
  assert.ok(!JSON.stringify(file).includes(DATA), 'no local paths in the export');
  const imp = await api('/api/styles/profiles/import', { method: 'POST', body: JSON.stringify(file) });
  assert.notEqual(imp.id, profiles.one.id);
  assert.deepEqual(imp.typography, profiles.one.typography); assert.deepEqual(imp.editing, profiles.one.editing);
  assert.ok(imp.references.every((x) => x.external === false), 'references on this machine are linked');
  const foreign = structuredClone(file); foreign.profile.references = [{ id: 'bbbbbbbbbbbb', name: 'other machine' }];
  const imp2 = await api('/api/styles/profiles/import', { method: 'POST', body: JSON.stringify(foreign) });
  assert.equal(imp2.references[0].external, true);
  for (const bad of ['"just a string"', '{"kind":"reel-studio-style-profile","profile":{"name":"x"}}', JSON.stringify({ ...file, profile: { ...file.profile, visual: { ...file.profile.visual, theme: 'neon' } } })]) {
    const b = await raw('/api/styles/profiles/import', { method: 'POST', body: bad });
    assert.equal(b.status, 400, bad.slice(0, 60));
  }
  assert.equal((await raw('/api/styles/profiles/import', { method: 'POST', body: '{broken json' })).status, 400);
  profiles.imported = [imp.id, imp2.id];
});
await test('delete a profile; the rest survive a restart unchanged', async () => {
  await api(`/api/styles/profiles/${profiles.dup.id}`, { method: 'DELETE' });
  assert.equal((await raw(`/api/styles/profiles/${profiles.dup.id}`)).status, 404);
  const before = (await api('/api/styles/profiles')).profiles.map((s) => s.id).sort();
  const one = await api(`/api/styles/profiles/${profiles.one.id}`);
  await stopServer(); await startServer();
  assert.deepEqual((await api('/api/styles/profiles')).profiles.map((s) => s.id).sort(), before);
  assert.deepEqual(await api(`/api/styles/profiles/${profiles.one.id}`), one);
  assert.equal(before.length, 4);
});
await test('a profile keeps working after one of its reference videos is deleted', async () => {
  const p = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'orphan', refIds: [longId] }) });
  await api(`/api/styles/refs/${longId}`, { method: 'DELETE' });
  const again = await api(`/api/styles/profiles/${p.id}`);
  assert.equal(again.editing.medianShotDuration, p.editing.medianShotDuration);
  assert.equal((await raw(`/api/styles/profiles/${p.id}/rebuild`, { method: 'POST', body: '{}' })).status, 404, 'rebuild explains the reference is gone');
  const s = (await api('/api/styles/profiles')).profiles.find((x) => x.id === p.id);
  assert.equal(s.thumbRef, null);
});

await test('a profile saved with invalid manual paths (older import) stays editable; the paths are cleaned on save', async () => {
  const ready = (await api('/api/styles/refs')).refs.find((r) => r.analysis.status === 'done' && !r.stale);
  const p = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'قديم', refIds: [ready.id] }) });
  const f = path.join(DATA, 'styles', 'profiles', `${p.id}.json`);
  const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.manual = ['name', 'references', 'editing.medianShotDuration']; fs.writeFileSync(f, JSON.stringify(j));
  const e = await api(`/api/styles/profiles/${p.id}`, { method: 'PATCH', body: JSON.stringify({ description: 'اتعدل' }) });
  assert.deepEqual(e.manual, ['editing.medianShotDuration']);
  assert.equal((await api(`/api/styles/profiles/${p.id}/duplicate`, { method: 'POST', body: '{}' })).manual.length, 1);
});

await stopServer();
fs.writeFileSync(path.join(TMP, 'results.json'), JSON.stringify(results, null, 1));
console.log(`\n${n} style tests passed${failed ? `, ${failed} FAILED` : ''} · results: ${path.join(TMP, 'results.json')}`);
process.exitCode = failed ? 1 : 0;
