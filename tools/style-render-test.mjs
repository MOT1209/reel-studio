// Channel Style Learning — Phase 6: style-aware RENDERING through the real pipeline (mock LLM + TTS, real renderer).
// Renders short 720p videos in several aspects with different styles, then measures the MP4s (not the storyboard):
// size per aspect, background colour vs the style palette, editing rhythm (the style analyzer run on our own output),
// caption size per aspect, audio, and preview (render.html) vs final-frame consistency. Contact sheets are written to
// output/style-render-*.jpg for a visual check.
//   node tools/style-render-test.mjs     (STYLE_FIXTURES=<dir> reuses fixtures; needs ~2.5 GB free RAM)
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtures } from './style-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-stylerd-'));
const DATA = path.join(TMP, 'data');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg', FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const MOCK_PORT = 4399, PORT = 4333, MOCK = `http://127.0.0.1:${MOCK_PORT}`, BASE = `http://127.0.0.1:${PORT}`;
const procs = [];
const stopAll = () => procs.forEach((p) => { try { p.kill(); } catch {} });
process.on('exit', stopAll);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(u) { for (let i = 0; i < 1800; i++) { try { await fetch(u); return; } catch { await sleep(100); } } throw new Error('not up ' + u); }
let n = 0, failed = 0;
async function test(name, fn) { const t = Date.now(); try { await fn(); n++; console.log('✔', name, `(${Date.now() - t} ms)`); } catch (e) { failed++; console.log('✖', name, '—', e.message); } }
const H = { Origin: BASE };
const raw = (p, o = {}) => fetch(BASE + p, { ...o, headers: { ...H, 'Content-Type': 'application/json', ...(o.headers || {}) } });
const api = async (p, o = {}) => { const r = await raw(p, o); const b = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(b)}`); return b; };
async function until(desc, fn, ms = 600000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(500); } }

// ---- media measurements ----
const probe = (f) => JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]).toString());
/** Mean RGB of a region (fractions of the frame) at time t. */
function meanRgb(file, t, [x, y, w, h] = [0, 0, 1, 1]) {
  const b = execFileSync(FFMPEG, ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `crop=iw*${w}:ih*${h}:iw*${x}:ih*${y},scale=1:1:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  return [b[0], b[1], b[2]];
}
/** 64 px wide grey thumbnail bytes (for preview-vs-final). */
const thumb = (file, seek) => execFileSync(FFMPEG, ['-v', 'error', ...(seek != null ? ['-ss', String(seek)] : []), '-i', file, '-frames:v', '1', '-vf', 'scale=64:-2:flags=area,format=gray', '-f', 'rawvideo', '-']);
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
function volumedetect(file) {
  return new Promise((resolve) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { windowsHide: true });
    let e = ''; p.stderr.on('data', (d) => { e += d; });
    p.on('close', () => resolve({ mean: Number(/mean_volume: (-?[\d.]+)/.exec(e)?.[1]), max: Number(/max_volume: (-?[\d.]+)/.exec(e)?.[1]) }));
  });
}

const FX = await makeFixtures(process.env.STYLE_FIXTURES || path.join(TMP, 'fixtures'));
procs.push(spawn('node', ['tools/mock-apis.mjs'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' }));
procs.push(spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: DATA,
  LLM_BASE_URL: `${MOCK}/v1`, ELEVENLABS_BASE_URL: MOCK, DEEPGRAM_BASE_URL: MOCK, ELEVENLABS_API_KEY: 'mock', ELEVENLABS_VOICE_ID: 'v', DEEPGRAM_API_KEY: 'mock' } }));
await up(`${MOCK}/media/_stats`); await up(`${BASE}/api/health`);

/** Upload a video as a reference (it is analysed on upload) → { id, a: analysis }. */
async function analyzedRef(file, name) {
  const r = await (await fetch(`${BASE}/api/styles/refs`, { method: 'POST', body: fs.readFileSync(file), headers: { ...H, 'X-Filename': encodeURIComponent(name), 'X-Rights': 'own' } })).json();
  const x = await until(`analysis ${name}`, async () => { const q = await api(`/api/styles/refs/${r.id}`); return ['done', 'failed', 'cancelled'].includes(q.analysis.status) ? q : null; });
  assert.equal(x.analysis.status, 'done', x.analysis.error || '');
  return { id: r.id, a: await api(`/api/styles/refs/${r.id}/analysis`) };
}
const FAST = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'قطع سريع', refIds: [(await analyzedRef(FX.fast.file, 'fast.mp4')).id] }) });
const SLOW = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'هادي', refIds: [(await analyzedRef(FX.slow.file, 'slow.mp4')).id] }) });
// a light-theme channel with hand-set colours: user-adjusted profile values must reach the pixels
const LIGHT = await api(`/api/styles/profiles/${(await api(`/api/styles/profiles/${SLOW.id}/duplicate`, { method: 'POST', body: JSON.stringify({ name: 'ورق' }) })).id}`, {
  method: 'PATCH', body: JSON.stringify({ visual: { theme: 'light', roles: { bg: '#E8DCC0', accent: '#C0392B' } } }),
});

const approvals = { script: 'auto', voice: 'auto', timing: 'auto', storyboard: 'wait', render: 'auto' };
/** A project with a style, stopped at the storyboard, set to the aspect (720p), then rendered. */
async function rendered(topic, style, aspect) {
  const p = await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic, seconds: 10, approvals, options: { research: false, ...(style ? { style } : {}) } }) });
  await until(`storyboard ${aspect}`, async () => { const s = (await api(`/api/projects/${p.id}`)).stages; if (s.storyboard.status === 'error') throw new Error(s.storyboard.error); return s.storyboard.status === 'review'; });
  await api(`/api/projects/${p.id}/edit`, { method: 'PUT', body: JSON.stringify({ edit: { export: { aspect, resolution: 720, fps: 30 } } }) });
  await api(`/api/projects/${p.id}/stages/storyboard/approve`, { method: 'POST' });
  const done = await until(`render ${aspect}`, async () => {
    const x = await api(`/api/projects/${p.id}`);
    const bad = Object.entries(x.stages).find(([, s]) => s.status === 'error');
    if (bad) throw new Error(`${bad[0]}: ${bad[1].error}`);
    return x.stages.render.status === 'done' ? x : null;
  });
  return { p: done, file: path.join(DATA, 'projects', p.id, 'video.mp4'), rd: await api(`/api/projects/${p.id}/render-data`), aspect };
}
const SIZE = { '9:16': [720, 1280], '16:9': [1280, 720], '1:1': [720, 720], '4:5': [720, 900] };
const V = {};
const need = (...ks) => { for (const k of ks) if (!V[k]) throw new Error(`render "${k}" is missing`); };

await test('renders: 9:16 fast (strong) · 16:9 slow · 1:1 paper (user colours) · 4:5 no style — every MP4 valid', async () => {
  V.fast = await rendered('ليه السما لونها أزرق؟', { profileId: FAST.id, intensity: 'strong' }, '9:16');
  V.slow = await rendered('ليه البحر مالح؟', { profileId: SLOW.id, intensity: 'strong' }, '16:9');
  V.light = await rendered('إزاي النحل بيعمل عسل؟', { profileId: LIGHT.id, intensity: 'strong' }, '1:1');
  V.none = await rendered('ليه السما لونها أزرق؟', null, '4:5');
  for (const v of Object.values(V)) {
    const pr = probe(v.file), vs = pr.streams.find((s) => s.codec_type === 'video');
    assert.deepEqual([vs.width, vs.height], SIZE[v.aspect], `${v.aspect} size`);
    assert.ok(pr.streams.some((s) => s.codec_type === 'audio'), `${v.aspect} has audio`);
    assert.ok(Math.abs(Number(pr.format.duration) - v.p.render.duration) < 0.2, `${v.aspect} duration ${pr.format.duration} vs ${v.p.render.duration}`);
  }
});

await test('the renderer receives the style: palette, transition length, camera motion; nothing for the unstyled video', async () => {
  need('fast', 'slow', 'light', 'none');
  for (const k of ['fast', 'slow', 'light']) {
    const plan = V[k].p.style.plan.render;
    assert.equal(V[k].rd.style.transitionSec, plan.transitionSec);
    assert.equal(V[k].rd.style.motion, plan.motion);
    assert.equal(V[k].rd.theme.colors.bg, plan.palette.bg);
  }
  assert.equal(V.none.rd.style, null);
  // readable: WCAG contrast of text on the background ≥ 4.5, and the background is not a saturated field
  const lum = (h) => { const c = rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const k of ['fast', 'slow', 'light']) {
    const C = V[k].rd.theme.colors;
    assert.ok(ratio(C.text, C.bg) >= 4.5, `${k}: text ${C.text} on bg ${C.bg} contrast ${ratio(C.text, C.bg).toFixed(2)}`);
    assert.ok(ratio(C.text, C.card) >= 4.5, `${k}: text ${C.text} on card ${C.card} contrast ${ratio(C.text, C.card).toFixed(2)}`);
    const [r, g, b] = rgb(C.bg); assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 70, `${k}: background ${C.bg} is not a saturated colour field`);
  }
  assert.notEqual(V.fast.rd.style.transitionSec, V.slow.rd.style.transitionSec, 'fast and slow channels transition differently');
});

await test('pixels: the background of each video is its style\'s palette colour (measured in the MP4)', async () => {
  need('fast', 'slow', 'light', 'none');
  // a top-left corner strip is background (+ the faint grid); sampled mid-video
  // the renderer darkens the edges (vignette), so the corner is compared to the palette bg AND to the other theme:
  // it must be close to its own and clearly nearer to it than to the opposite look
  const other = { dark: '#F2E9D8', paper: '#0C1014' };
  for (const k of ['fast', 'slow', 'light', 'none']) {
    const v = V[k], got = meanRgb(v.file, v.p.render.duration / 2, [0.01, 0.01, 0.06, 0.03]), want = rgb(v.rd.theme.colors.bg);
    const opp = rgb(other[v.rd.theme.name] || other.dark);
    assert.ok(dist(got, want) < 45 && dist(got, want) * 3 < dist(got, opp), `${k}: corner ${got} vs palette bg ${v.rd.theme.colors.bg} (Δ ${dist(got, want).toFixed(1)}, to the other look ${dist(got, opp).toFixed(1)})`);
  }
  const light = meanRgb(V.light.file, V.light.p.render.duration / 2, [0.01, 0.01, 0.06, 0.03]);
  assert.ok(light.reduce((a, b) => a + b) / 3 > 170, `the paper channel really renders light (${light})`);
});

/**
 * Frame-to-frame change of the scene CARD around a scene boundary (transitions animate the card; header, background
 * and captions stay). Returns the share of the whole change that happens in the single biggest frame step:
 * ≈ 1 for a hard cut, small for a cross-fade spread over many frames.
 */
function cutSharpness(v, tb) {
  const { place: P, S } = v.rd.layout, inset = 0.08;
  const w = 648 * P.k * S, h = 684 * P.k * S;
  const crop = `crop=${Math.round(w * (1 - 2 * inset))}:${Math.round(h * (1 - 2 * inset))}:${Math.round(P.x * S + w * inset)}:${Math.round(P.y * S + h * inset)}`;
  const buf = execFileSync(FFMPEG, ['-v', 'error', '-ss', Math.max(0, tb - 4 / 30).toFixed(3), '-i', v.file, '-t', '1.2', '-vf', `${crop},scale=32:32:flags=area,format=gray`, '-f', 'rawvideo', '-']);
  const F = 1024, steps = [];
  for (let o = F; o + F <= buf.length; o += F) { let d = 0; for (let i = 0; i < F; i++) d += Math.abs(buf[o + i] - buf[o - F + i]); steps.push(d / F); }
  const sum = steps.reduce((a, b) => a + b, 0);
  return sum > 0 ? Math.max(...steps) / sum : 0;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
await test('transitions in the MP4: the fast style cuts hard (change in one frame), the slow style cross-fades (change spread out)', async () => {
  need('fast', 'slow');
  const sharp = (v, kind) => v.rd.scenes.map((s, i) => ({ s, i })).filter(({ s, i }) => i > 0 && s.transition === kind && s.start > 0.3 && s.start < v.p.render.duration - 1.3).map(({ s }) => cutSharpness(v, s.start));
  const f = sharp(V.fast, 'none'), s = sharp(V.slow, 'fade');
  assert.ok(f.length >= 2, `fast render has ${f.length} measurable hard cuts`);
  assert.ok(s.length >= 1, `slow render has ${s.length} measurable fades`);
  assert.ok(median(f) >= 0.45, `hard cuts: ${f.map((x) => x.toFixed(2)).join(', ')} of the change in one frame`);
  assert.ok(median(s) <= 0.3, `fades: ${s.map((x) => x.toFixed(2)).join(', ')} of the change in one frame`);
  // rhythm: more scenes per second in the fast video
  assert.ok(V.fast.rd.scenes.length / V.fast.p.render.duration > V.slow.rd.scenes.length / V.slow.p.render.duration, 'fast has more scenes per second');
});

await test('captions: the style\'s caption size is the one for the video\'s aspect; a new aspect re-sizes it; a hand-set size stays', async () => {
  need('fast', 'slow', 'light');
  for (const k of ['fast', 'slow', 'light']) {
    const want = V[k].p.style.plan.render.captionSize[V[k].aspect];
    if (want != null) assert.equal(V[k].rd.typography.captionSize, want, `${k} ${V[k].aspect}`);
  }
  const id = V.fast.p.id, plan = V.fast.p.style.plan.render;
  await api(`/api/projects/${id}/edit`, { method: 'PUT', body: JSON.stringify({ edit: { export: { aspect: '16:9', resolution: 720 } } }) });
  let rd = await api(`/api/projects/${id}/render-data`);
  if (plan.captionSize['16:9'] != null) assert.equal(rd.typography.captionSize, plan.captionSize['16:9'], 'resized for 16:9');
  const typo = { ...(await api(`/api/projects/${id}`)).edit.typography, captionSize: 71 };
  await api(`/api/projects/${id}/edit`, { method: 'PUT', body: JSON.stringify({ edit: { typography: typo } }) });
  await api(`/api/projects/${id}/edit`, { method: 'PUT', body: JSON.stringify({ edit: { export: { aspect: '1:1', resolution: 720 } } }) });
  rd = await api(`/api/projects/${id}/render-data`);
  assert.equal(rd.typography.captionSize, 71, 'the user value survives the aspect change');
});

await test('audio: voice + effects mixed and normalised; the effect level is the style\'s', async () => {
  need('fast', 'slow');
  for (const k of ['fast', 'slow']) {
    const x = await volumedetect(V[k].file);
    assert.ok(x.mean > -30 && x.max <= 0.1, `${k}: mean ${x.mean} dB, peak ${x.max} dB`);
    assert.equal(V[k].p.edit.audio.sfxVolume, V[k].p.style.plan.render.sfxVolume, `${k} sfx level`);
  }
});

let browser = null;
const page = async (w, h) => {
  if (!browser) { const { chromium } = await import('playwright'); browser = await chromium.launch({ args: ['--disable-gpu'] }).catch(() => chromium.launch({ channel: 'chrome' })); }
  return browser.newPage({ viewport: { width: w, height: h } });
};
await test('captions stay inside the frame (safe area) in every aspect', async () => {
  need('slow', 'light', 'none');
  for (const k of ['slow', 'light', 'none']) {
    const v = V[k], pg = await page(...SIZE[v.aspect]);
    await pg.goto(`${BASE}/render.html?project=${v.p.id}`);
    await pg.waitForFunction(() => window.__ready || window.__error);
    const L = await pg.evaluate(() => window.__layout());
    // the full caption block (max lines × the renderer's line height 1.42) stays inside the frame with a 2 % margin
    // (without a platform there is no app-UI safe zone; with one, render.js moves captions above it)
    const c = L.cap, half = (c.lines * (v.rd.typography.captionSize || 52) * (c.scale || 1) * 1.42) / 2;
    assert.ok(c.cy - half > L.DH * 0.02 && c.cy + half < L.DH * 0.98, `${k}: caption ${Math.round(c.cy - half)}–${Math.round(c.cy + half)} of ${L.DH}`);
    assert.ok(c.cx - c.maxW / 2 >= L.DW * 0.03 && c.cx + c.maxW / 2 <= L.DW * 0.97, `${k}: caption width ${c.cx - c.maxW / 2}–${c.cx + c.maxW / 2} of ${L.DW}`);
    await pg.close();
  }
});
await test('preview = final: render.html draws the same frame the MP4 contains (mean pixel difference)', async () => {
  need('light');
  const v = V.light, pg = await page(...SIZE['1:1']), diffs = [];
  for (const t of [1.5, v.p.render.duration / 2, v.p.render.duration - 1.5]) {
    const tf = Math.round(t * 30) / 30;
    await pg.goto(`${BASE}/render.html?project=${v.p.id}&t=${tf}`);
    await pg.waitForFunction(() => window.__ready || window.__error);
    await pg.evaluate(async (tt) => { if (window.prepareFrame) await window.prepareFrame(tt); window.drawFrame(tt); }, tf);
    const png = path.join(TMP, `prev-${diffs.length}.png`);
    fs.writeFileSync(png, Buffer.from((await pg.evaluate(() => document.getElementById('c').toDataURL('image/png'))).split(',')[1], 'base64'));
    const a = thumb(png, null), b = thumb(v.file, tf + 0.5 / 30);
    let d = 0; const m = Math.min(a.length, b.length);
    for (let i = 0; i < m; i++) d += Math.abs(a[i] - b[i]);
    diffs.push(d / m);
  }
  await pg.close();
  assert.ok(Math.max(...diffs) < 6, `mean |Δ| per pixel ${diffs.map((d) => d.toFixed(2)).join(', ')} (0–255)`);
});
if (browser) await browser.close();

// contact sheets for the visual check (not assertions)
for (const [k, v] of Object.entries(V)) {
  try {
    const out = path.join(ROOT, 'output', `style-render-${k}-${v.aspect.replace(':', 'x')}.jpg`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    execFileSync(FFMPEG, ['-v', 'error', '-y', '-i', v.file, '-vf', `fps=${(8 / v.p.render.duration).toFixed(3)},scale=320:-2,tile=4x2`, '-frames:v', '1', out]);
    console.log('  contact sheet:', out);
  } catch (e) { console.log('  (contact sheet failed:', e.message.slice(0, 160), ')'); }
}

console.log(`\n${n} style render tests passed${failed ? `, ${failed} FAILED` : ''}`);
stopAll();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exitCode = failed ? 1 : 0;
