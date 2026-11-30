// Channel Style Learning — Phase 5: style-aware storyboards through the real pipeline (mock LLM + TTS, offline).
// Projects stop at the storyboard review, so nothing is rendered here (see tools/style-render-test.mjs).
//   node tools/style-storyboard-test.mjs     (STYLE_FIXTURES=<dir> reuses fixtures)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtures } from './style-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-stylesb-'));
const MOCK_PORT = 4398, PORT = 4332, MOCK = `http://127.0.0.1:${MOCK_PORT}`, BASE = `http://127.0.0.1:${PORT}`;
const procs = [];
process.on('exit', () => procs.forEach((p) => { try { p.kill(); } catch {} }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(u) { for (let i = 0; i < 1800; i++) { try { await fetch(u); return; } catch { await sleep(100); } } throw new Error('not up ' + u); }
let n = 0, failed = 0;
async function test(name, fn) { const t = Date.now(); try { await fn(); n++; console.log('✔', name, `(${Date.now() - t} ms)`); } catch (e) { failed++; console.log('✖', name, '—', e.message); } }
const H = { Origin: BASE };
const raw = (p, o = {}) => fetch(BASE + p, { ...o, headers: { ...H, 'Content-Type': 'application/json', ...(o.headers || {}) } });
const api = async (p, o = {}) => { const r = await raw(p, o); const b = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(b)}`); return b; };
async function until(desc, fn, ms = 180000) { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(250); } }

const FX = await makeFixtures(process.env.STYLE_FIXTURES || path.join(TMP, 'fixtures'));
procs.push(spawn('node', ['tools/mock-apis.mjs'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' }));
procs.push(spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: path.join(TMP, 'data'),
  LLM_BASE_URL: `${MOCK}/v1`, ELEVENLABS_BASE_URL: MOCK, DEEPGRAM_BASE_URL: MOCK, ELEVENLABS_API_KEY: 'mock', ELEVENLABS_VOICE_ID: 'v', DEEPGRAM_API_KEY: 'mock' } }));
await up(`${MOCK}/media/_stats`); await up(`${BASE}/api/health`);

// ---- two channel styles from the synthetic references ----
async function analyzedRef(file, name) {
  const r = await (await fetch(`${BASE}/api/styles/refs`, { method: 'POST', body: fs.readFileSync(file), headers: { ...H, 'X-Filename': encodeURIComponent(name), 'X-Rights': 'own' } })).json();
  await until(`analysis ${name}`, async () => (await api(`/api/styles/refs/${r.id}`)).analysis.status === 'done');
  return r.id;
}
const fastRef = await analyzedRef(FX.fast.file, 'fast.mp4'), slowRef = await analyzedRef(FX.slow.file, 'slow.mp4');
const FAST = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'قطع سريع', refIds: [fastRef] }) });
const SLOW = await api('/api/styles/profiles', { method: 'POST', body: JSON.stringify({ name: 'هادي', refIds: [slowRef] }) });
// a third, hand-corrected style: a typography channel (mostly text scenes), low density
const TEXTY = await api(`/api/styles/profiles/${(await api(`/api/styles/profiles/${SLOW.id}/duplicate`, { method: 'POST', body: JSON.stringify({ name: 'كلام كبير' }) })).id}`, {
  method: 'PATCH', body: JSON.stringify({ visual: { mediaPreference: { fullscreen: 0, card: 0.2, text: 0.8 }, visualDensity: { level: 'low', score: 0.1 } }, typography: { captionStyle: null } }),
});

const approvals = { script: 'auto', voice: 'auto', timing: 'auto', storyboard: 'wait', render: 'auto' };
async function storyboardOf(topic, style, seconds = 30) {
  const p = await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic, seconds, approvals, options: { research: false, ...(style ? { style } : {}) } }) });
  return until(`storyboard of ${topic}`, async () => { const x = await api(`/api/projects/${p.id}`); if (x.stages.storyboard.status === 'error') throw new Error(x.stages.storyboard.error); return ['review', 'done'].includes(x.stages.storyboard.status) ? x : null; });
}
const transitionsOf = (p) => p.storyboard.scenes.slice(1).map((s) => s.transition);
const count = (a) => a.reduce((m, x) => ({ ...m, [x]: (m[x] || 0) + 1 }), {});
const lastPrompts = async () => (await (await fetch(`${MOCK}/llm/_log`)).json()).calls;
const logText = (p) => p.stages.storyboard.log.map((l) => (typeof l === 'string' ? l : l.text || l.line || JSON.stringify(l))).join('\n');

const P = {};
await test('no style: the storyboard is exactly what it was before (no constraints, no style fields)', async () => {
  const before = (await lastPrompts()).length;
  P.none = await storyboardOf('ليه السما لونها أزرق؟', null);
  assert.equal(P.none.options.style, null); assert.equal(P.none.style ?? null, null); assert.equal(P.none.edit?.style ?? null, null);
  const calls = (await lastPrompts()).slice(before);
  assert.ok(calls.length >= 2 && calls.every((c) => !c.system.includes('CHANNEL STYLE')), 'no style text in the prompts');
  assert.ok(P.none.storyboard.scenes.slice(1).every((s) => s.transition === null), 'scenes use the project default');
});
await test('a style reaches the LLM as structured constraints (storyboard AND self-review prompts)', async () => {
  const before = (await lastPrompts()).length;
  P.fast = await storyboardOf('ليه السما لونها أزرق؟', { profileId: FAST.id, intensity: 'strong' });
  const calls = (await lastPrompts()).slice(before);
  const sb = calls.find((c) => c.task === 'STORYBOARD'), rv = calls.find((c) => c.task === 'REVIEW');
  for (const c of [sb, rv]) {
    assert.ok(c.system.includes('CHANNEL STYLE (presentation only'), `${c.task} has the style block`);
    assert.match(c.system, /never WHAT is said/);
    assert.match(c.system, /Template mix to aim for: photo ≈ \d+%, type ≈ \d+%/);
    assert.match(c.system, /STYLE MIX: photo=[\d.]+ type=[\d.]+ diagram=[\d.]+ target=\d+/);
  }
  const target = Number(/target=(\d+)/.exec(sb.system)[1]);
  assert.ok(target >= 15, `fast style target ${target} scenes for 30 s`);
  assert.match(sb.system, new RegExp(`About ${target} scenes`));
});
await test('fast-cut style: more, shorter scenes; every cut is a hard cut; plan + renderer fields recorded', async () => {
  const p = P.fast;
  assert.ok(p.storyboard.scenes.length > P.none.storyboard.scenes.length + 3, `${p.storyboard.scenes.length} vs ${P.none.storyboard.scenes.length}`);
  assert.deepEqual(count(transitionsOf(p)), { none: p.storyboard.scenes.length - 1 });
  assert.equal(p.storyboard.scenes[0].transition, null, 'the first scene has no entrance');
  assert.equal(p.style.profileId, FAST.id); assert.equal(p.style.intensity, 'strong');
  assert.equal(p.edit.transition, 'none');
  assert.equal(p.edit.typography.captionStyle, 'outline');
  assert.equal(p.edit.style.palette.bg, FAST.visual.roles.bg, 'strong = the profile colours exactly');
  assert.ok(p.edit.style.motion < 0.5, `static channel → calm camera (${p.edit.style.motion})`);
  assert.match(logText(p), /style «قطع سريع» \(strong\)/);
});
await test('a different style (slow cross-fades): fewer, longer scenes, fade entrances, longer transitions', async () => {
  P.slow = await storyboardOf('ليه السما لونها أزرق؟', { profileId: SLOW.id, intensity: 'strong' });
  const p = P.slow;
  assert.ok(p.storyboard.scenes.length < P.fast.storyboard.scenes.length, `${p.storyboard.scenes.length} < ${P.fast.storyboard.scenes.length}`);
  assert.deepEqual(count(transitionsOf(p)), { fade: p.storyboard.scenes.length - 1 });
  assert.ok(p.edit.style.transitionSec > 0.5, `transition ${p.edit.style.transitionSec}`);
  assert.notEqual(p.edit.style.palette.bg, P.fast.edit.style.palette.bg);
  assert.ok(p.edit.style.motion > 1, `Ken Burns channel → stronger camera (${p.edit.style.motion})`);
});
await test('intensity is real: subtle < balanced < strong (scene count, transition mix, colours)', async () => {
  P.subtle = await storyboardOf('ليه السما لونها أزرق؟', { profileId: FAST.id, intensity: 'subtle' });
  P.balanced = await storyboardOf('ليه السما لونها أزرق؟', { profileId: FAST.id, intensity: 'balanced' });
  const nn = (p) => p.storyboard.scenes.length;
  assert.ok(nn(P.none) <= nn(P.subtle) && nn(P.subtle) < nn(P.balanced) && nn(P.balanced) <= nn(P.fast), [P.none, P.subtle, P.balanced, P.fast].map(nn).join(' ≤ '));
  const share = (p) => (count(transitionsOf(p)).none || 0) / (nn(p) - 1);
  assert.ok(share(P.subtle) < share(P.balanced) && share(P.balanced) < share(P.fast), `cut share ${[P.subtle, P.balanced, P.fast].map(share).map((x) => x.toFixed(2)).join(' < ')}`);
  assert.ok(Math.abs(share(P.balanced) - 0.7) <= 0.1, `balanced ≈ 70 % cuts (${share(P.balanced).toFixed(2)})`);
  assert.equal(P.subtle.edit.typography.captionStyle, 'boxed', 'subtle keeps the app caption style');
  assert.notEqual(P.subtle.edit.style.palette.bg, FAST.visual.roles.bg, 'subtle only nudges the colours');
});
await test('template mix follows the style (a typography channel gets mostly "type" scenes)', async () => {
  P.texty = await storyboardOf('ليه البحر مالح؟', { profileId: TEXTY.id, intensity: 'strong' });
  const t = P.texty.storyboard.scenes.map((s) => s.template);
  const typeShare = t.filter((x) => x === 'type').length / t.length;
  assert.ok(typeShare >= 0.35, `type share ${typeShare.toFixed(2)} (${t.join(',')})`);
  assert.ok((P.none.storyboard.scenes.filter((s) => s.template === 'type').length / P.none.storyboard.scenes.length) < 0.2);
});
await test('same style, different videos: different transition order and content (no copied sequence)', async () => {
  const other = await storyboardOf('ليه بنتاوب؟', { profileId: FAST.id, intensity: 'balanced' });
  const a = transitionsOf(P.balanced), b = transitionsOf(other), k = Math.min(a.length, b.length);
  assert.notDeepEqual(a.slice(0, k), b.slice(0, k), 'order is drawn per video');
  // the offline mock writes the same narration for every topic (other suites depend on that text), so the content
  // check here is that each project keeps its own topic; with a real LLM the narration follows the topic
  assert.notEqual(other.topic, P.balanced.topic, 'each video keeps its own topic');
  // applying the same style again gives the same order (deterministic per project)
  await api(`/api/projects/${other.id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: FAST.id, intensity: 'balanced' }) });
  assert.deepEqual(transitionsOf(await api(`/api/projects/${other.id}`)), b);
});
await test('changing the style of a finished storyboard keeps its content and redraws only the presentation', async () => {
  const id = P.balanced.id, before = P.balanced;
  const p = await api(`/api/projects/${id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: SLOW.id, intensity: 'strong' }) });
  assert.deepEqual(p.storyboard.scenes.map((s) => [s.at, s.template, s.title]), before.storyboard.scenes.map((s) => [s.at, s.template, s.title]), 'scenes unchanged');
  assert.deepEqual(count(transitionsOf(p)), { fade: p.storyboard.scenes.length - 1 });
  assert.equal(p.style.profileId, SLOW.id); assert.equal(p.edit.transition, 'fade');
  assert.equal(p.stages.render.status, 'idle', 'the render is reset');
  // a low-density style trims items only while a storyboard is generated — never on an existing one
  const low = await api(`/api/projects/${id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: TEXTY.id, intensity: 'strong' }) });
  assert.deepEqual(low.storyboard.scenes.map((s) => s.items), before.storyboard.scenes.map((s) => s.items), 'scene items kept');
  await api(`/api/projects/${id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: SLOW.id, intensity: 'strong' }) });
});
await test('a value the user set by hand survives a style change; removing the style restores the defaults', async () => {
  const id = P.balanced.id;
  await api(`/api/projects/${id}/edit`, { method: 'PUT', body: JSON.stringify({ edit: { typography: { captionStyle: 'minimal' } } }) });
  assert.equal((await api(`/api/projects/${id}`)).edit.typography.captionStyle, 'minimal');
  const p = await api(`/api/projects/${id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: FAST.id, intensity: 'strong' }) });
  assert.equal(p.edit.typography.captionStyle, 'minimal', 'the hand-picked caption style wins');
  const off = await api(`/api/projects/${id}/style`, { method: 'PUT', body: JSON.stringify({ profileId: null }) });
  assert.equal(off.options.style, null); assert.equal(off.style, null); assert.equal(off.edit.style, undefined);
  assert.equal(off.edit.typography.captionStyle, 'minimal', 'still the user value');
  assert.equal(off.edit.transition, undefined, 'the style default is gone');
});
await test('an unknown profile is refused at creation; a profile deleted later → storyboard without style', async () => {
  assert.equal((await raw('/api/projects', { method: 'POST', body: JSON.stringify({ topic: 'x', seconds: 30, options: { style: { profileId: 'cccccccccccc' } } }) })).status, 400);
  const tmp = await api(`/api/styles/profiles/${FAST.id}/duplicate`, { method: 'POST', body: '{}' });
  const p = await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic: 'ليه الشمس سخنة؟', seconds: 30, approvals, options: { research: false, style: { profileId: tmp.id } } }) });
  await api(`/api/styles/profiles/${tmp.id}`, { method: 'DELETE' });
  const done = await until('storyboard', async () => { const x = await api(`/api/projects/${p.id}`); return ['review', 'done', 'error'].includes(x.stages.storyboard.status) ? x : null; });
  assert.notEqual(done.stages.storyboard.status, 'error', done.stages.storyboard.error || '');
  assert.match(logText(done), /channel style of this project was deleted/);
  assert.equal(done.style ?? null, null);
});
await test('regenerating one scene keeps the style constraints and the scene\'s transition', async () => {
  const id = P.slow.id, k = 1;
  const before = (await lastPrompts()).length;
  const r = await api(`/api/projects/${id}/scenes/${k}/regenerate`, { method: 'POST', body: JSON.stringify({ hint: '' }) });
  const call = (await lastPrompts()).slice(before).find((c) => c.task === 'SCENE');
  assert.ok(call.system.includes('CHANNEL STYLE'), 'scene prompt has the style');
  assert.ok(!call.system.includes('STYLE MIX'), 'no machine line in the single-scene prompt');
  assert.equal(r.project.storyboard.scenes[k].transition, 'fade', 'the mock asked for "wipe", the style keeps "fade"');
});

console.log(`\n${n} style storyboard tests passed${failed ? `, ${failed} FAILED` : ''}`);
// The server and the mock keep the event loop alive, so 'exit' would never fire: stop them here.
procs.forEach((p) => { try { p.kill(); } catch {} });
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exitCode = failed ? 1 : 0;
