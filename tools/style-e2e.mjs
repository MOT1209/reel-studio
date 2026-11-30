// Channel Style Learning — Phase 10: the whole workflow end to end on one real server (mock LLM + TTS, real
// analyzer and renderer, local synthetic test videos only, nothing is published):
//   import references → analyze → create profile → edit → script → style-aware storyboard → select media → render
//   → validate style consistency → preview vs final → export
// plus the 17 required scenarios (formats, aspects, one / many references, with / without style, switching,
// manual edits, export / import, cancel, restart during analysis, render after restart, missing / corrupted /
// unsupported files, preview = export, consistency report).
//   node tools/style-e2e.mjs     (STYLE_FIXTURES=<dir> reuses fixtures)
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtures } from './style-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true }); // results and the exported video land here (git-ignored)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-stylee2e-'));
const DATA = path.join(TMP, 'data');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg', FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const MOCK_PORT = 4402, PORT = 4337, MOCK = `http://127.0.0.1:${MOCK_PORT}`, BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0, failed = 0;
const results = [];
async function test(name, fn) { const t = Date.now(); try { await fn(); n++; results.push({ name, ok: true, ms: Date.now() - t }); console.log('✔', name, `(${Date.now() - t} ms)`); } catch (e) { failed++; results.push({ name, ok: false, error: e.message }); console.log('✖', name, '—', e.message); } }
const H = { Origin: BASE };
const raw = (p, o = {}) => fetch(BASE + p, { ...o, headers: { ...H, 'Content-Type': 'application/json', ...(o.headers || {}) } });
const api = async (p, o = {}) => { const r = await raw(p, o); const b = await r.json(); if (!r.ok) throw Object.assign(new Error(`${p}: ${r.status} ${JSON.stringify(b)}`), { status: r.status }); return b; };
async function until(desc, fn, ms = 600000, step = 300) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(step); } }
const probe = (f) => JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]).toString());

// ---- local test videos: the synthetic fixtures + other containers made from them ----
const FX = await makeFixtures(process.env.STYLE_FIXTURES || path.join(TMP, 'fixtures'));
const V = path.join(TMP, 'videos'); fs.mkdirSync(V, { recursive: true });
const ff = (args) => execFileSync(FFMPEG, ['-v', 'error', '-y', ...args]);
const F = {
  webm: path.join(V, 'fast.webm'), mov: path.join(V, 'slow.mov'), mkv: path.join(V, 'mixed.mkv'), long: path.join(V, 'long.mp4'), img: path.join(V, 'photo.jpg'),
};
ff(['-i', FX.fast.file, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '600k', '-c:a', 'libopus', F.webm]);
ff(['-i', FX.slow.file, '-c', 'copy', F.mov]);
ff(['-i', FX.mixed.file, '-c', 'copy', F.mkv]);
ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=120', '-f', 'lavfi', '-i', 'sine=f=200:d=120', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', F.long]);
ff(['-f', 'lavfi', '-i', 'testsrc=size=1200x900', '-frames:v', '1', F.img]);

// ---- processes: the fixed ports must be free, and readiness must come from OUR children (never another run's) ----
const answers = (u) => fetch(u).then(() => true, () => false);
for (const u of [`${MOCK}/media/_stats`, `${BASE}/api/health`]) if (await answers(u)) throw new Error(`port already in use (${u}) — another run is active; stop it first`);
/** Waits until url answers while child is alive; a child that exits first fails the start-up. */
async function ready(child, url, what) {
  let exited = null;
  child.once('exit', (c) => { exited = c ?? 'signal'; });
  for (let i = 0; i < 900; i++) {
    if (exited !== null) throw new Error(`${what} exited during start-up (${exited})`);
    if (await answers(url)) return;
    await sleep(100);
  }
  throw new Error(`${what} did not start`);
}
const mock = spawn('node', ['tools/mock-apis.mjs'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' });
let srv = null;
async function startServer() {
  srv = spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: DATA,
    LLM_BASE_URL: `${MOCK}/v1`, ELEVENLABS_BASE_URL: MOCK, DEEPGRAM_BASE_URL: MOCK, ELEVENLABS_API_KEY: 'mock', ELEVENLABS_VOICE_ID: 'v', DEEPGRAM_API_KEY: 'mock' } });
  await ready(srv, `${BASE}/api/health`, 'server');
}
async function killServer() { const p = srv; p.kill('SIGKILL'); await new Promise((r) => (p.exitCode != null || p.signalCode ? r() : p.on('exit', r))); await sleep(300); }
process.on('exit', () => { for (const p of [srv, mock]) try { p?.kill(); } catch {} });
await ready(mock, `${MOCK}/media/_stats`, 'mock APIs');
await startServer();

async function upload(file, name = path.basename(file), { analyze = true } = {}) {
  const r = await fetch(`${BASE}/api/styles/refs`, { method: 'POST', body: fs.readFileSync(file), headers: { ...H, 'X-Filename': encodeURIComponent(name), 'X-Rights': 'own', 'X-Analyze': String(analyze) } });
  return { status: r.status, body: await r.json() };
}
const analysed = (id) => until(`analysis ${id}`, async () => { const r = await api(`/api/styles/refs/${id}`); return ['done', 'failed', 'cancelled', 'interrupted'].includes(r.analysis.status) ? r : null; });
const approvals = { script: 'auto', voice: 'auto', timing: 'auto', storyboard: 'wait', render: 'auto' };
async function storyboardOf(topic, style) {
  const p = await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic, seconds: 10, approvals, options: { research: false, publish: false, ...(style ? { style } : {}) } }) });
  return until(`storyboard ${topic}`, async () => { const x = await api(`/api/projects/${p.id}`); if (x.stages.storyboard.status === 'error') throw new Error(x.stages.storyboard.error); return x.stages.storyboard.status === 'review' ? x : null; });
}
async function render(id) {
  await api(`/api/projects/${id}/edit`, { method: 'PUT', body: JSON.stringify({ edit: { export: { aspect: '9:16', resolution: 720, fps: 30 } } }) });
  await api(`/api/projects/${id}/stages/storyboard/approve`, { method: 'POST' });
  return until(`render ${id}`, async () => { const x = await api(`/api/projects/${id}`); const bad = Object.entries(x.stages).find(([, s]) => s.status === 'error'); if (bad) throw new Error(`${bad[0]}: ${bad[1].error}`); return x.stages.render.status === 'done' ? x : null; }, 900000, 500);
}

const R = {}, PR = {}, PJ = {};

// ---------------------------------------------------------------- import + analyze -----------------------------
await test('3–4 · import and analyze different formats (mp4, webm, mov, mkv) and aspects (9:16, 16:9, 1:1)', async () => {
  const want = [[FX.fast.file, 'fast.mp4', '9:16'], [FX.slow.file, 'slow.mp4', '16:9'], [FX.mixed.file, 'mixed.mp4', '1:1'], [F.webm, 'fast.webm', '9:16'], [F.mov, 'slow.mov', '16:9'], [F.mkv, 'mixed.mkv', '1:1']];
  for (const [file, name, aspect] of want) {
    const up = await upload(file, name);
    assert.equal(up.status, 201, `${name}: ${JSON.stringify(up.body)}`);
    const r = await analysed(up.body.id);
    assert.equal(r.analysis.status, 'done', `${name}: ${r.analysis.error}`);
    const a = await api(`/api/styles/refs/${r.id}/analysis`);
    assert.equal(a.source.aspect, aspect, name);
    R[name] = r.id;
  }
  // the same content in another container is measured alike
  const [m4, wb] = [await api(`/api/styles/refs/${R['fast.mp4']}/analysis`), await api(`/api/styles/refs/${R['fast.webm']}/analysis`)];
  assert.ok(Math.abs(m4.editing.stats.median - wb.editing.stats.median) / m4.editing.stats.median < 0.2, `median shot mp4 ${m4.editing.stats.median} vs webm ${wb.editing.stats.median}`);
});

await test('1 · a style from one reference', async () => {
  PR.one = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'سريع — مرجع واحد', refIds: [R['fast.mp4']] }) });
  assert.equal(PR.one.references.length, 1);
  assert.ok(PR.one.editing.medianShotDuration < 2, `fast channel median ${PR.one.editing.medianShotDuration}`);
});

await test('2 · a style from several references (three formats)', async () => {
  PR.many = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'هادي — مراجع كتير', refIds: [R['slow.mp4'], R['slow.mov'], R['mixed.mkv']] }) });
  assert.equal(PR.many.references.length, 3);
  assert.ok(PR.many.editing.medianShotDuration > PR.one.editing.medianShotDuration, 'slower than the fast style');
  assert.ok(PR.many.editing.shotDurationDistribution.count > PR.one.editing.shotDurationDistribution.count / 3, 'shots from all references');
});

await test('8 · edit a profile manually (persists, marked manual)', async () => {
  PR.one = await api(`/api/styles/profiles/${PR.one.id}`, { method: 'PATCH', body: JSON.stringify({ description: 'معدّل يدوياً', typography: { captionStyle: { style: 'outline' } }, editing: { medianShotDuration: 2.4 } }) });
  assert.equal(PR.one.typography.captionStyle.style, 'outline');
  assert.ok(PR.one.manual.includes('editing.medianShotDuration') && PR.one.manual.includes('typography.captionStyle.style'));
});

await test('9 · export and import a profile', async () => {
  const r = await raw(`/api/styles/profiles/${PR.many.id}/export`);
  assert.match(r.headers.get('content-disposition') || '', /attachment/);
  const exp = await r.json();
  const imp = await api('/api/styles/profiles/import', { method: 'POST', body: JSON.stringify(exp) });
  assert.notEqual(imp.id, PR.many.id);
  assert.deepEqual(imp.editing.transitionPreferences, PR.many.editing.transitionPreferences);
  assert.deepEqual(imp.visual.roles, PR.many.visual.roles);
  PR.imported = imp;
});

// ---------------------------------------------------------------- cancel + restart -----------------------------
await test('10 · cancel a running analysis', async () => {
  const up = await upload(F.long, 'long.mp4', { analyze: false });
  R.long = up.body.id;
  await api(`/api/styles/refs/${R.long}/analyze`, { method: 'POST', body: '{}' });
  await until('running', async () => { const r = await api(`/api/styles/refs/${R.long}`); return r.analysis.status === 'running' && r.analysis.progress >= 0.05; }, 120000, 100);
  await api(`/api/styles/refs/${R.long}/cancel`, { method: 'POST' });
  const r = await until('cancelled', async () => { const x = await api(`/api/styles/refs/${R.long}`); return x.analysis.status === 'cancelled' ? x : null; }, 5000, 50);
  assert.equal(r.analysis.progress, 0);
});

await test('11 · restart the application during an analysis → marked interrupted, runs again, profiles and edits kept', async () => {
  await api(`/api/styles/refs/${R.long}/analyze`, { method: 'POST', body: '{}' });
  await until('running', async () => { const r = await api(`/api/styles/refs/${R.long}`); return r.analysis.status === 'running' && r.analysis.progress >= 0.05; }, 120000, 100);
  await killServer();
  await startServer();
  const r = await api(`/api/styles/refs/${R.long}`);
  assert.equal(r.analysis.status, 'interrupted');
  const left = fs.readdirSync(path.join(DATA, 'styles', 'refs')).filter((f) => f.startsWith('.upload-'));
  assert.deepEqual(left, []);
  const one = await api(`/api/styles/profiles/${PR.one.id}`);
  assert.equal(one.editing.medianShotDuration, 2.4, 'manual edit survived the restart');
  await api(`/api/styles/refs/${R.long}/analyze`, { method: 'POST', body: '{}' });
  const done = await analysed(R.long);
  assert.equal(done.analysis.status, 'done');
});

// ---------------------------------------------------------------- broken inputs --------------------------------
await test('13 · a reference whose file went missing is reported; analysis refused (410); its profile keeps working', async () => {
  const up = await upload(FX.mixed.file, 'will-vanish.mp4');
  await analysed(up.body.id);
  const prof = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'يتيم', refIds: [up.body.id] }) });
  const dir = path.join(DATA, 'styles', 'refs', up.body.id);
  for (const f of fs.readdirSync(dir)) if (f.startsWith('video.')) fs.rmSync(path.join(dir, f));
  const r = await api(`/api/styles/refs/${up.body.id}`);
  assert.equal(r.missing, true);
  assert.equal((await raw(`/api/styles/refs/${up.body.id}/analyze`, { method: 'POST', body: '{}' })).status, 410);
  const p = await api(`/api/styles/profiles/${prof.id}`);
  assert.ok(p.editing.medianShotDuration > 0, 'profile still usable');
});

await test('14 · corrupted references (truncated, garbage) are refused or fail cleanly; the server keeps running', async () => {
  for (const [file, name] of [[FX.broken.truncated, 'truncated.mp4'], [FX.broken.garbage, 'garbage.mp4']]) {
    const up = await upload(file, name);
    if (up.status === 201) {
      const r = await analysed(up.body.id);
      assert.ok(['failed', 'done'].includes(r.analysis.status), `${name}: ${r.analysis.status}`);
      if (r.analysis.status === 'failed') assert.ok(r.analysis.error, 'with a reason');
    } else assert.ok(up.status >= 400 && up.status < 500 && up.body.error, `${name}: ${up.status}`);
  }
  assert.equal((await fetch(`${BASE}/api/health`)).ok, true);
});

await test('15 · unsupported media (text file named .mp4, audio only) is refused with a message', async () => {
  for (const [file, name] of [[FX.broken.text, 'notes.mp4'], [FX.broken.audioOnly, 'tone.mp3']]) {
    const up = await upload(file, name);
    assert.equal(up.status, 415, `${name}: ${up.status}`);
    assert.ok(up.body.error);
  }
  assert.deepEqual(fs.readdirSync(path.join(DATA, 'styles', 'refs')).filter((f) => f.startsWith('.upload-')), []);
});

// ---------------------------------------------------------------- videos ---------------------------------------
await test('5 · 12 · a video with a saved style: script → style-aware storyboard → photo from the library → render (after the restart) → export', async () => {
  PJ.styled = await storyboardOf('ليه السما لونها أزرق؟', { profileId: PR.one.id, intensity: 'strong' });
  assert.ok(PJ.styled.script?.text, 'script written');
  assert.equal(PJ.styled.style.profileId, PR.one.id);
  assert.ok(PJ.styled.storyboard.scenes.slice(1).some((s) => s.transition), 'style transitions on the scenes');
  // select media: a photo from the library on scene 2
  const img = await (await fetch(`${BASE}/api/assets`, { method: 'POST', body: fs.readFileSync(F.img), headers: { ...H, 'X-Filename': 'photo.jpg', 'X-Folder': 'img' } })).json();
  const sb = structuredClone(PJ.styled.storyboard);
  sb.scenes[1] = { ...sb.scenes[1], template: 'photo', image: img.id, items: [{ label: 'ضوء الشمس', icon: 'sun', value: null, at: null }] };
  await api(`/api/projects/${PJ.styled.id}/edit`, { method: 'PUT', body: JSON.stringify({ storyboard: sb }) });
  PJ.styled = await render(PJ.styled.id);
  // export: the MP4 is downloadable and valid; nothing was published
  const r = await fetch(`${BASE}/api/projects/${PJ.styled.id}/files/video.mp4`);
  assert.equal(r.status, 200);
  const file = path.join(TMP, 'export-styled.mp4'); fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  const pr = probe(file), vs = pr.streams.find((s) => s.codec_type === 'video');
  assert.deepEqual([vs.width, vs.height], [720, 1280]);
  assert.ok(pr.streams.some((s) => s.codec_type === 'audio'));
  assert.equal(PJ.styled.options.publish, false);
  assert.equal(PJ.styled.publishing.mode, 'manual', 'publishing is manual (nothing queued after the render)');
  assert.equal((PJ.styled.publish?.jobs || []).length, 0, 'no publish job');
  fs.copyFileSync(file, path.join(ROOT, 'output', 'style-e2e-styled.mp4'));
});

await test('6 · a video without a style renders exactly as before (no style fields)', async () => {
  PJ.plain = await storyboardOf('ليه البحر مالح؟', null);
  assert.equal(PJ.plain.style ?? null, null);
  PJ.plain = await render(PJ.plain.id);
  const rd = await api(`/api/projects/${PJ.plain.id}/render-data`);
  assert.equal(rd.style, null);
  const pr = probe(path.join(DATA, 'projects', PJ.plain.id, 'video.mp4'));
  assert.ok(pr.streams.some((s) => s.codec_type === 'video'));
});

await test('7 · switch between several profiles on one project (and back)', async () => {
  const p = await storyboardOf('إزاي النحل بيعمل عسل؟', { profileId: PR.one.id, intensity: 'balanced' });
  const a = await api(`/api/projects/${p.id}/render-data`);
  const b = await api(`/api/projects/${p.id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: PR.many.id, intensity: 'balanced' }) });
  const rb = await api(`/api/projects/${p.id}/render-data`);
  assert.equal(b.style.profileId, PR.many.id);
  assert.notEqual(rb.style.transitionSec, a.style.transitionSec, 'the renderer values follow the profile');
  const c = await api(`/api/projects/${p.id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: PR.imported.id, intensity: 'strong' }) });
  assert.equal(c.style.profileId, PR.imported.id);
  const back = await api(`/api/projects/${p.id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: PR.one.id, intensity: 'balanced' }) });
  const rback = await api(`/api/projects/${p.id}/render-data`);
  assert.equal(back.style.profileId, PR.one.id);
  assert.equal(rback.style.transitionSec, a.style.transitionSec, 'back to the first profile → same renderer values');
  assert.deepEqual(back.storyboard.scenes.map((s) => s.template), p.storyboard.scenes.map((s) => s.template), 'content unchanged by switching');
});

await test('16 · preview and export are the same frames (render.html vs the exported MP4)', async () => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ args: ['--disable-gpu'] }).catch(() => chromium.launch({ channel: 'chrome' }));
  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 1280 } });
    const file = path.join(DATA, 'projects', PJ.styled.id, 'video.mp4');
    const thumb = (f, seek) => execFileSync(FFMPEG, ['-v', 'error', ...(seek != null ? ['-ss', String(seek)] : []), '-i', f, '-frames:v', '1', '-vf', 'scale=64:-2:flags=area,format=gray', '-f', 'rawvideo', '-']);
    const diffs = [];
    for (const t of [1.5, PJ.styled.render.duration / 2, PJ.styled.render.duration - 1.5]) {
      const tf = Math.round(t * 30) / 30;
      await page.goto(`${BASE}/render.html?project=${PJ.styled.id}&t=${tf}`);
      await page.waitForFunction(() => window.__ready || window.__error);
      await page.evaluate(async (tt) => { if (window.prepareFrame) await window.prepareFrame(tt); window.drawFrame(tt); }, tf);
      const png = path.join(TMP, `pv-${diffs.length}.png`);
      fs.writeFileSync(png, Buffer.from((await page.evaluate(() => document.getElementById('c').toDataURL('image/png'))).split(',')[1], 'base64'));
      const a = thumb(png, null), b = thumb(file, tf + 0.5 / 30);
      let d = 0; const m = Math.min(a.length, b.length); for (let i = 0; i < m; i++) d += Math.abs(a[i] - b[i]);
      diffs.push(d / m);
    }
    assert.ok(Math.max(...diffs) < 6, `mean |Δ| per pixel ${diffs.map((x) => x.toFixed(2)).join(', ')}`);
  } finally { await browser.close(); }
});

await test('17 · style consistency report on the rendered video (measured), then accepted', async () => {
  const r = await api(`/api/projects/${PJ.styled.id}/style/report`);
  assert.equal(r.rendered, true);
  assert.equal(r.profileId, PR.one.id);
  for (const k of ['color', 'captions', 'audio']) assert.equal(r.metrics[k].basis, 'measured', k);
  assert.ok(Number.isFinite(r.overall) && r.overall >= 50, `overall ${r.overall}`);
  console.log('    report:', r.overall, Object.values(r.groups).map((g) => `${g.id} ${g.score}`).join(' · '));
  assert.equal((await raw(`/api/projects/${PJ.styled.id}/style/accept`, { method: 'POST', body: '{}' })).status, 409, 'no reportId → refused');
  const acc = await api(`/api/projects/${PJ.styled.id}/style/accept`, { method: 'POST', body: JSON.stringify({ reportId: r.reportId }) });
  assert.equal(acc.style.accepted.overall, r.overall);
  assert.equal((await raw(`/api/projects/${PJ.plain.id}/style/report`)).status, 409, 'no style → no report');
});

await test('nothing was published during the run', async () => {
  const all = (await api('/api/projects')).projects;
  for (const p of all) { const x = await api(`/api/projects/${p.id}`); assert.ok(!x.youtube?.videoId && !(x.publish?.jobs || []).some((j) => j.status === 'done'), `${p.id} published`); }
});

fs.writeFileSync(path.join(ROOT, 'output', 'style-e2e-results.json'), JSON.stringify(results, null, 1));
console.log(`\n${n} end-to-end tests passed${failed ? `, ${failed} FAILED` : ''} · output/style-e2e-results.json`);
for (const p of [srv, mock]) try { p.kill(); } catch {}
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exitCode = failed ? 1 : 0;
