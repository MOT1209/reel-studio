// Channel Style Learning — Phase 7: Style Consistency Validator through the real pipeline (mock LLM + TTS; one real
// render). High / low consistency, missing style attributes, different profiles, user-adjusted values, and the
// accuracy of the report (scores recomputed independently here, and the MP4 measured against the right and a wrong
// style).
//   node tools/style-validate-test.mjs     (STYLE_FIXTURES=<dir> reuses fixtures)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtures } from './style-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-stylevd-'));
const DATA = path.join(TMP, 'data');
const MOCK_PORT = 4400, PORT = 4334, MOCK = `http://127.0.0.1:${MOCK_PORT}`, BASE = `http://127.0.0.1:${PORT}`;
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
async function until(desc, fn, ms = 600000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(400); } }
const brief = (r) => `overall ${r.overall} · ${Object.values(r.groups).map((g) => `${g.id} ${g.score}${g.estimate ? '~' : ''}`).join(' · ')}`;

const FX = await makeFixtures(process.env.STYLE_FIXTURES || path.join(TMP, 'fixtures'));
procs.push(spawn('node', ['tools/mock-apis.mjs'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' }));
procs.push(spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: DATA,
  LLM_BASE_URL: `${MOCK}/v1`, ELEVENLABS_BASE_URL: MOCK, DEEPGRAM_BASE_URL: MOCK, ELEVENLABS_API_KEY: 'mock', ELEVENLABS_VOICE_ID: 'v', DEEPGRAM_API_KEY: 'mock' } }));
await up(`${MOCK}/media/_stats`); await up(`${BASE}/api/health`);

async function ref(file, name) {
  const r = await (await fetch(`${BASE}/api/styles/refs`, { method: 'POST', body: fs.readFileSync(file), headers: { ...H, 'X-Filename': encodeURIComponent(name), 'X-Rights': 'own' } })).json();
  const x = await until(`analysis ${name}`, async () => { const q = await api(`/api/styles/refs/${r.id}`); return ['done', 'failed', 'cancelled'].includes(q.analysis.status) ? q : null; });
  assert.equal(x.analysis.status, 'done', x.analysis.error || '');
  return r.id;
}
const fastRef = await ref(FX.fast.file, 'fast.mp4'), slowRef = await ref(FX.slow.file, 'slow.mp4');
const FAST = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'قطع سريع', refIds: [fastRef] }) });
const SLOW = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'هادي', refIds: [slowRef] }) });

const approvals = { script: 'auto', voice: 'auto', timing: 'auto', storyboard: 'wait', render: 'auto' };
async function storyboardOf(topic, style, seconds = 20) {
  const p = await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic, seconds, approvals, options: { research: false, ...(style ? { style } : {}) } }) });
  return until(`storyboard ${topic}`, async () => { const x = await api(`/api/projects/${p.id}`); if (x.stages.storyboard.status === 'error') throw new Error(x.stages.storyboard.error); return x.stages.storyboard.status === 'review' ? x : null; });
}
const report = (id, rendered = true) => api(`/api/projects/${id}/style/report?rendered=${rendered ? 1 : 0}`);
/** Independent recomputation of the scene lengths the renderer uses. */
const durations = (p) => { const sc = p.storyboard.scenes, W = p.words; const full = Math.max(p.voice?.duration || 0, W[W.length - 1].end + 0.3); return sc.map((s, i) => (i + 1 < sc.length ? W[sc[i + 1].at].start : full) - (i === 0 ? 0 : W[s.at].start)); };
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };

const P = {}, R = {};
await test('no style → the report is refused (409), nothing to compare with', async () => {
  P.none = await storyboardOf('ليه السما لونها أزرق؟', null, 10);
  assert.equal((await raw(`/api/projects/${P.none.id}/style/report`)).status, 409);
});

await test('high consistency: a fast-style storyboard straight from the pipeline scores high on rhythm, transitions and typography', async () => {
  P.fast = await storyboardOf('ليه السما لونها أزرق؟', { profileId: FAST.id, intensity: 'strong' });
  R.fast = await report(P.fast.id, false);
  console.log('   ', brief(R.fast));
  assert.equal(R.fast.rendered, false);
  assert.ok(R.fast.metrics.transitions.score >= 90, `transitions ${R.fast.metrics.transitions.score}`);
  assert.ok(R.fast.metrics.shotDuration.score >= 70, `shot duration ${R.fast.metrics.shotDuration.score}`);
  assert.equal(R.fast.metrics.typography.score, 100);
  assert.equal(R.fast.metrics.color.basis, 'config'); assert.equal(R.fast.metrics.color.score, 100);
  assert.ok(R.fast.overall >= 75, `overall ${R.fast.overall}`);
  for (const g of Object.values(R.fast.groups)) assert.ok(g.score == null || (g.score >= 0 && g.score <= 100));
});

await test('report accuracy: shot-duration and transition scores match an independent recomputation', async () => {
  const p = await api(`/api/projects/${P.fast.id}`), plan = p.style.plan;
  const d = durations(p), t = plan.storyboard.secondsPerScene, m = med(d);
  assert.ok(Math.abs(R.fast.metrics.shotDuration.actual.medianSec - m) < 0.01, `median ${R.fast.metrics.shotDuration.actual.medianSec} vs ${m.toFixed(2)}`);
  const lo = Math.max(1.2, t / 1.8), hi = t * 1.8;
  const out = d.slice(0, -1).filter((x) => x < lo - 0.05 || x > hi + 0.05).length;
  const expect = Math.round(100 * (0.6 * Math.max(0, 1 - Math.abs(Math.log(m / t)) / Math.log(2)) + 0.4 * (1 - out / Math.max(1, d.length - 1))));
  assert.ok(Math.abs(R.fast.metrics.shotDuration.score - expect) <= 1, `score ${R.fast.metrics.shotDuration.score} vs recomputed ${expect}`);
  const used = p.storyboard.scenes.slice(1).map((s) => s.transition || 'push'), got = {};
  for (const x of used) got[x] = (got[x] || 0) + 1 / used.length;
  const keys = new Set([...Object.keys(got), ...Object.keys(plan.storyboard.transitions)]);
  const tvd = [...keys].reduce((s, k) => s + Math.abs((got[k] || 0) - (plan.storyboard.transitions[k] || 0)), 0) / 2;
  assert.ok(Math.abs(R.fast.metrics.transitions.score - Math.round(100 * (1 - tvd))) <= 1, `transitions ${R.fast.metrics.transitions.score} vs ${Math.round(100 * (1 - tvd))}`);
});

await test('low consistency: an edited storyboard (2 long scenes, slide transitions) scores low and names the scenes', async () => {
  const p = await storyboardOf('ليه البحر مالح؟', { profileId: FAST.id, intensity: 'strong' });
  const sc = p.storyboard.scenes;
  const two = { ...p.storyboard, scenes: [sc[0], { ...sc[Math.floor(sc.length / 2)], transition: 'slide' }] };
  await api(`/api/projects/${p.id}/edit`, { method: 'PUT', body: JSON.stringify({ storyboard: two }) });
  const r = await report(p.id, false);
  console.log('   ', brief(r));
  assert.ok(r.metrics.shotDuration.score < 40, `shot duration ${r.metrics.shotDuration.score}`);
  assert.ok(r.metrics.transitions.score <= 10, `transitions ${r.metrics.transitions.score}`);
  assert.ok(r.groups.editing.score < 30, `editing ${r.groups.editing.score}`);
  assert.ok(r.overall < R.fast.overall - 15, `overall ${r.overall} vs high ${R.fast.overall}`);
  const tr = r.issues.find((i) => i.metric === 'transitions');
  assert.deepEqual(tr.scenes, [1]); assert.ok(tr.actions.includes('regenerate'));
  assert.ok(r.issues.find((i) => i.metric === 'shotDuration').scenes.includes(0));
  // the report never changes the project
  const after = await api(`/api/projects/${p.id}`);
  assert.equal(after.storyboard.scenes.length, 2); assert.equal(after.stages.render.status === 'running', false);
});

await test('different profiles: the same content restyled slow is consistent with the slow style, not the fast one', async () => {
  const p = await storyboardOf('ليه السما لونها أزرق؟', { profileId: FAST.id, intensity: 'strong' });
  await api(`/api/projects/${p.id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: SLOW.id, intensity: 'strong' }) });
  const r = await report(p.id, false);
  console.log('   ', brief(r));
  assert.equal(r.profileId, SLOW.id);
  assert.ok(r.metrics.transitions.score >= 90, `restyled transitions follow the slow style: ${r.metrics.transitions.score}`);
  // the scene CONTENT (and lengths) are the fast storyboard's: the rhythm is honestly reported as off for slow
  assert.ok(r.metrics.shotDuration.score < R.fast.metrics.shotDuration.score, `slow rhythm ${r.metrics.shotDuration.score} < fast ${R.fast.metrics.shotDuration.score}`);
  assert.notDeepEqual(r.metrics.transitions.target, R.fast.metrics.transitions.target);
});

await test('user-adjusted values: a caption size set by hand is listed as the user\'s and not scored against the style', async () => {
  const p = await api(`/api/projects/${P.fast.id}`);
  await api(`/api/projects/${p.id}/edit`, { method: 'PUT', body: JSON.stringify({ edit: { typography: { ...p.edit.typography, captionSize: 77 } } }) });
  const r = await report(p.id, false);
  assert.equal(r.metrics.typography.score, 100, 'not penalised');
  assert.ok(r.metrics.typography.userChanged.some((u) => u.field === 'captionSize' && u.value === 77));
  assert.ok(r.issues.some((i) => i.info && /changed by you/.test(i.message)));
});

await test('missing style attributes: a profile without captions and a deleted profile → those metrics are "missing", the rest still scores', async () => {
  const noCaps = await api(`/api/styles/profiles/${(await api(`/api/styles/profiles/${SLOW.id}/duplicate`, { method: 'POST', body: JSON.stringify({ name: 'بلا كابشن' }) })).id}`, {
    method: 'PATCH', body: JSON.stringify({ typography: { captionStyle: null } }),
  });
  const p = await storyboardOf('إزاي النحل بيعمل عسل؟', { profileId: noCaps.id, intensity: 'balanced' }, 10);
  await api(`/api/styles/profiles/${noCaps.id}`, { method: 'DELETE' });
  const r = await report(p.id, false);
  console.log('   ', brief(r));
  assert.equal(r.profileDeleted, true);
  assert.equal(r.metrics.captions.score, null); assert.equal(r.metrics.captions.missing, true);
  assert.ok(r.metrics.transitions.score != null && r.metrics.shotDuration.score != null, 'the stored plan still drives the comparison');
  assert.ok(r.issues.some((i) => i.metric === 'captions' && i.info));
  assert.ok(Number.isFinite(r.overall));
});

await test('rendered: the MP4 is measured (colour, captions, audio) and the result can be accepted', async () => {
  const p = P.fast;
  await api(`/api/projects/${p.id}/edit`, { method: 'PUT', body: JSON.stringify({ edit: { export: { aspect: '9:16', resolution: 720, fps: 30 } } }) });
  await api(`/api/projects/${p.id}/stages/storyboard/approve`, { method: 'POST' });
  await until('render', async () => { const x = await api(`/api/projects/${p.id}`); const bad = Object.entries(x.stages).find(([, s]) => s.status === 'error'); if (bad) throw new Error(`${bad[0]}: ${bad[1].error}`); return x.stages.render.status === 'done'; });
  const t0 = Date.now();
  R.rendered = await report(p.id, true);
  const first = Date.now() - t0;
  console.log('   ', brief(R.rendered), `· measured in ${first} ms`);
  assert.equal(R.rendered.rendered, true);
  for (const k of ['color', 'captions', 'audio']) assert.equal(R.rendered.metrics[k].basis, 'measured', k);
  assert.ok(R.rendered.metrics.color.score >= 70, `colour ${R.rendered.metrics.color.score} ${JSON.stringify(R.rendered.metrics.color.actual)}`);
  assert.ok(R.rendered.metrics.captions.score != null, 'captions compared');
  // the audio of the MP4 is measured (what the analyzer hears; the missing-music rule is checked on known values below)
  assert.equal(typeof R.rendered.metrics.audio.actual.hasMusic, 'boolean', JSON.stringify(R.rendered.metrics.audio));
  console.log('    audio measured:', JSON.stringify(R.rendered.metrics.audio.actual), 'vs channel', JSON.stringify(R.rendered.metrics.audio.target));
  // cached: the second report does not analyse the MP4 again
  const t1 = Date.now(); const again = await report(p.id, true);
  assert.ok(Date.now() - t1 < Math.max(500, first / 3), 'second report from the cache');
  assert.equal(again.metrics.color.score, R.rendered.metrics.color.score);
  // accept
  // the acceptance is bound to the report the user saw: a newer report (another tab) makes the old one stale
  const newer = await report(p.id, false);
  assert.equal((await raw(`/api/projects/${p.id}/style/accept`, { method: 'POST', body: JSON.stringify({ reportId: again.reportId }) })).status, 409, 'stale report refused');
  const acc = await api(`/api/projects/${p.id}/style/accept`, { method: 'POST', body: JSON.stringify({ reportId: newer.reportId }) });
  assert.equal(acc.style.accepted.reportId, newer.reportId);
  assert.equal(acc.style.accepted.rendered, false, 'records the report that was accepted');
  assert.equal(acc.style.accepted.overall, newer.overall);
  assert.equal(acc.styleCheck, undefined, 'the cached measurements stay on the server');
});

await test('accuracy on pixels: the same MP4 measured against a different palette scores clearly lower on colour', async () => {
  const { buildReport } = await import('../server/style/validate.mjs');
  const { analyzeFile } = await import('../server/style/analyze.mjs');
  const { probeVideo } = await import('../server/style/refs.mjs');
  const { analysisDigest } = await import('../server/style/validate.mjs');
  const file = path.join(DATA, 'projects', P.fast.id, 'video.mp4');
  const A = analysisDigest(await analyzeFile(file, await probeVideo(file)));
  const p = await api(`/api/projects/${P.fast.id}`);
  const own = buildReport({ p, plan: p.style.plan, profile: FAST, A });
  const wrongPlan = { ...p.style.plan, render: { ...p.style.plan.render, palette: { ...p.style.plan.render.palette, bg: '#F2E9D8', card: '#FBF6EC', text: '#1F1B16', accent: '#2F6DB5' } } };
  const other = buildReport({ p, plan: wrongPlan, profile: FAST, A });
  assert.ok(other.metrics.color.score < own.metrics.color.score - 30, `own ${own.metrics.color.score} vs wrong palette ${other.metrics.color.score}`);
  // audio rule on known measurements: a music channel vs a render without music / with music at the channel's level
  const musicProfile = { ...FAST, audio: { ...(FAST.audio || {}), hasMusic: true, musicToVoiceDb: -16 } };
  const noMusic = buildReport({ p, plan: p.style.plan, profile: musicProfile, A: { ...A, audio: { hasMusic: false, musicToVoiceDb: null } } });
  assert.equal(noMusic.metrics.audio.score, 0);
  assert.ok(noMusic.issues.some((i) => i.metric === 'audio' && i.actions.includes('music')), 'missing music reported with the "add music" action');
  const sameLevel = buildReport({ p, plan: p.style.plan, profile: musicProfile, A: { ...A, audio: { hasMusic: true, musicToVoiceDb: -16 } } });
  assert.equal(sameLevel.metrics.audio.score, 100);
  const louder = buildReport({ p, plan: p.style.plan, profile: musicProfile, A: { ...A, audio: { hasMusic: true, musicToVoiceDb: -10 } } });
  assert.equal(louder.metrics.audio.score, 75, '6 dB off → 1 − 6/12 on the level half');
});

console.log(`\n${n} style validator tests passed${failed ? `, ${failed} FAILED` : ''}`);
stopAll();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exitCode = failed ? 1 : 0;
