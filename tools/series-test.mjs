// Series: many topics → one project each, run through one queue, one pipeline at a time.
// Offline (mock LLM + TTS); the projects stop at the storyboard review, so nothing is rendered. node tools/series-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-series-'));
const MOCK_PORT = 4399, PORT = 4321, MOCK = `http://127.0.0.1:${MOCK_PORT}`, BASE = `http://127.0.0.1:${PORT}`;
const procs = [];
process.on('exit', () => procs.forEach((p) => { try { p.kill(); } catch {} }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(u) { for (let i = 0; i < 100; i++) { try { await fetch(u); return; } catch { await sleep(100); } } throw new Error('not up ' + u); }
let n = 0, failed = 0;
async function test(name, fn) { try { await fn(); n++; console.log('✔', name); } catch (e) { failed++; console.log('✖', name, '—', e.message); } }
const raw = (p, o = {}) => fetch(BASE + p, { ...o, headers: { Origin: BASE, 'Content-Type': 'application/json' } });
const api = async (p, o = {}) => { const r = await raw(p, o); const b = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(b)}`); return b; };
async function until(desc, fn, ms = 120000) { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(250); } }

procs.push(spawn('node', ['tools/mock-apis.mjs'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' }));
procs.push(spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: path.join(TMP, 'data'),
  LLM_BASE_URL: `${MOCK}/v1`, ELEVENLABS_BASE_URL: MOCK, DEEPGRAM_BASE_URL: MOCK, ELEVENLABS_API_KEY: 'mock', ELEVENLABS_VOICE_ID: 'v', DEEPGRAM_API_KEY: 'mock' } }));
await up(`${MOCK}/media/_stats`); await up(`${BASE}/api/health`);

const { parseTopics } = await import('../server/series.mjs');
// the storyboard waits for approval: each project's run ends there, quickly, with nothing to render
const approvals = { script: 'auto', voice: 'auto', timing: 'auto', storyboard: 'wait', render: 'auto' };
const topics = ['ليه السما لونها أزرق؟', '- ليه البحر مالح؟', '3. ليه بنتاوب؟', 'ليه السما لونها أزرق؟', '', '  '];

await test('topics: one per line; bullets, numbers, blank lines and duplicates are dropped', async () => {
  assert.deepEqual(parseTopics(topics.join('\n')), ['ليه السما لونها أزرق؟', 'ليه البحر مالح؟', 'ليه بنتاوب؟']);
  assert.deepEqual(parseTopics(['أ', 'أ', ' ب ']), ['أ', 'ب']);
});

await test('a series needs 2 to 30 topics, and a bad setting creates nothing', async () => {
  const before = (await api('/api/projects')).projects.length;
  assert.equal((await raw('/api/series', { method: 'POST', body: JSON.stringify({ topics: 'موضوع واحد' }) })).status, 400);
  assert.equal((await raw('/api/series', { method: 'POST', body: JSON.stringify({ topics: Array.from({ length: 31 }, (_, i) => `موضوع ${i}`) }) })).status, 400);
  assert.equal((await raw('/api/series', { method: 'POST', body: JSON.stringify({ topics: 'أ\nب', seconds: 7 }) })).status, 400, 'a length that is not offered');
  await sleep(300);
  assert.equal((await api('/api/projects')).projects.length, before, 'no project left behind');
});

let series;
await test('creating a series makes one project per topic, in order, with the same settings and the series name', async () => {
  series = await api('/api/series', { method: 'POST', body: JSON.stringify({ name: 'علوم في دقيقة', topics: topics.join('\n'), seconds: 10, approvals, options: { dialect: 'msa', research: false } }) });
  assert.equal(series.projects.length, 3);
  assert.equal(series.name, 'علوم في دقيقة');
  const ps = await Promise.all(series.projects.map((x) => api(`/api/projects/${x.id}`)));
  assert.deepEqual(ps.map((p) => p.topic), ['ليه السما لونها أزرق؟', 'ليه البحر مالح؟', 'ليه بنتاوب؟']);
  assert.deepEqual(ps.map((p) => [p.series.index, p.series.total, p.series.name]), [[1, 3, 'علوم في دقيقة'], [2, 3, 'علوم في دقيقة'], [3, 3, 'علوم في دقيقة']]);
  assert.ok(ps.every((p) => p.seconds === 10 && p.options.dialect === 'msa' && p.approvals.storyboard === 'wait' && p.voiceMode === 'tts'));
  const listed = (await api('/api/projects')).projects.filter((p) => p.series?.id === series.id);
  assert.equal(listed.length, 3, 'the project list carries the series');
});

await test('the projects run one at a time, in order, and each one stopping for approval lets the next start', async () => {
  const done = await until('all three at the storyboard review', async () => {
    const s = await api(`/api/series/${series.id}`);
    return s.counts.review === 3 && s;
  });
  assert.equal(done.active, false, 'nothing left in the queue');
  const ps = await Promise.all(series.projects.map((x) => api(`/api/projects/${x.id}`)));
  for (let i = 1; i < ps.length; i++) {
    const prevEnd = ps[i - 1].stages.storyboard.endedAt, start = ps[i].stages.script.startedAt;
    assert.ok(start >= prevEnd, `project ${i + 1} started (${start}) before project ${i} stopped (${prevEnd})`);
  }
});

await test('stop takes the queued projects out and cancels the running one; resume runs the rest', async () => {
  const s2 = await api('/api/series', { method: 'POST', body: JSON.stringify({ name: 'تانية', topics: 'أ ليه؟\nب ليه؟\nج ليه؟', seconds: 10, approvals, options: { research: false } }) });
  await until('the first one running', async () => (await api(`/api/series/${s2.id}`)).counts.running === 1);
  const stopped = await api(`/api/series/${s2.id}/stop`, { method: 'POST' });
  assert.equal(stopped.counts.running + stopped.counts.queued, 0, JSON.stringify(stopped.counts));
  await sleep(1500);
  const still = await api(`/api/series/${s2.id}`);
  assert.equal(still.counts.running + still.counts.queued, 0, 'nothing started after the stop');
  const resumed = await api(`/api/series/${s2.id}/run`, { method: 'POST' });
  assert.equal(resumed.queued, 3, 'all three back in the queue');
  const end = await until('all three at the review', async () => { const x = await api(`/api/series/${s2.id}`); return x.counts.review === 3 && x; });
  assert.equal(end.active, false);
});

await test('starting a series project by hand while another one runs queues it next, never alongside', async () => {
  const s3 = await api('/api/series', { method: 'POST', body: JSON.stringify({ name: 'تالتة', topics: 'د ليه؟\nهـ ليه؟\nو ليه؟', seconds: 10, approvals, options: { research: false } }) });
  const [a, , c] = s3.projects.map((x) => x.id);
  await until('the first one running', async () => (await api(`/api/series/${s3.id}`)).projects[0].state === 'running');
  const r = await api(`/api/projects/${c}/run`, { method: 'POST' });
  assert.equal(r.started, true);
  const now = await api(`/api/series/${s3.id}`);
  assert.equal(now.counts.running, 1, 'still one at a time');
  assert.equal(now.projects[2].state, 'queued');
  const end = await until('all three at the review', async () => { const x = await api(`/api/series/${s3.id}`); return x.counts.review === 3 && x; });
  const ps = await Promise.all(end.projects.map((x) => api(`/api/projects/${x.id}`)));
  const byId = Object.fromEntries(ps.map((p) => [p.id, p]));
  // the topic started by hand went next: after the first, before the second
  assert.ok(byId[c].stages.script.startedAt >= byId[a].stages.storyboard.endedAt, 'the third did not wait for the first');
  assert.ok(byId[s3.projects[1].id].stages.script.startedAt >= byId[c].stages.storyboard.endedAt, 'the third went ahead of the second');
});

await test('a deleted project leaves its series; the series list shows both series with their counts', async () => {
  await api(`/api/projects/${series.projects[1].id}`, { method: 'DELETE' });
  const s = await api(`/api/series/${series.id}`);
  assert.deepEqual(s.projects.map((x) => x.id), [series.projects[0].id, series.projects[2].id]);
  const { series: all } = await api('/api/series');
  assert.equal(all.length, 3);
  assert.ok(all.every((x) => x.counts.total >= 2 && typeof x.counts.done === 'number'));
});

// stop the servers before their data folder goes
await Promise.all(procs.map((p) => (p.exitCode !== null || p.signalCode ? null : new Promise((r) => { const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 10000); p.once('exit', () => { clearTimeout(t); r(); }); p.kill(); }))));
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n} series tests passed${failed ? `, ${failed} FAILED` : ''}`);
process.exit(failed ? 1 : 0);
