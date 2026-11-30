// Channel Style Learning — Phase 9: analyzer performance and resource use on several video sizes.
// Measures per size: analysis duration, RAM (server process + its ffmpeg), CPU, then cache effectiveness (same
// reference, same content uploaded again), cancellation (time to stop, ffmpeg gone), temp-file cleanup (aborted
// upload, broken file). Results: output/style-perf.json and a table on stdout.
//   node tools/style-perf-test.mjs     (STYLE_PERF_DIR=<dir> keeps the generated videos between runs)
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-styleperf-'));
const DATA = path.join(TMP, 'data'), REFS = path.join(DATA, 'styles', 'refs');
const VIDS = process.env.STYLE_PERF_DIR || path.join(TMP, 'videos');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const PORT = 4336, BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0, failed = 0;
async function test(name, fn) { const t = Date.now(); try { await fn(); n++; console.log('✔', name, `(${Date.now() - t} ms)`); } catch (e) { failed++; console.log('✖', name, '—', e.message); } }
const H = { Origin: BASE };
const api = async (p, o = {}) => { const r = await fetch(BASE + p, { ...o, headers: { ...H, 'Content-Type': 'application/json', ...(o.headers || {}) } }); const b = await r.json(); if (!r.ok) throw Object.assign(new Error(`${p}: ${r.status} ${JSON.stringify(b)}`), { status: r.status }); return b; };
async function until(desc, fn, ms = 900000, step = 200) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(step); } }

// ---- test videos (ffmpeg sources only) ----
const SIZES = [
  { id: 'S', w: 720, h: 1280, d: 15, label: '15 s · 720×1280' },
  { id: 'M', w: 1080, h: 1920, d: 60, label: '60 s · 1080×1920' },
  { id: 'L', w: 1920, h: 1080, d: 300, label: '5 min · 1920×1080' },
];
fs.mkdirSync(VIDS, { recursive: true });
for (const s of SIZES) {
  s.file = path.join(VIDS, `perf-${s.id}.mp4`);
  if (fs.existsSync(s.file)) continue;
  // hue jumps every 2 s give the cut detector real work; a tone for the audio pass
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${s.w}x${s.h}:r=30:d=${s.d},hue=h='90*floor(t/2)'`, '-f', 'lavfi', '-i', `sine=f=220:d=${s.d}:sample_rate=48000`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-shortest', s.file]);
}
for (const s of SIZES) s.mb = +(fs.statSync(s.file).size / 1048576).toFixed(1);

const srv = spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: DATA } });
process.on('exit', () => { try { srv.kill(); } catch {} });
for (let i = 0; i < 600; i++) { try { await fetch(`${BASE}/api/health`); break; } catch { await sleep(100); } }

// ---- resource sampler: the server process and its ffmpeg children, every 250 ms ----
const CORES = os.cpus().length;
function sampler(pid) {
  const rows = [];
  if (process.platform === 'win32') {
    const stopFile = path.join(TMP, `stop-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const ps = `$ErrorActionPreference='SilentlyContinue'; while (-not (Test-Path '${stopFile}')) { $p = Get-Process -Id ${pid}; $k = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid} AND Name='ffmpeg.exe'"); $ws = ($k | Measure-Object WorkingSetSize -Sum).Sum; $cpu = ($k | ForEach-Object { ($_.KernelModeTime + $_.UserModeTime) / 1e7 } | Measure-Object -Sum).Sum; "$([DateTimeOffset]::Now.ToUnixTimeMilliseconds()),$($p.WorkingSet64),$($p.TotalProcessorTime.TotalSeconds),$([long]$ws),$([double]$cpu),$($k.Count)"; Start-Sleep -Milliseconds 250 }`;
    const proc = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
    let buf = '';
    proc.stdout.on('data', (d) => { buf += d; const ls = buf.split(/\r?\n/); buf = ls.pop(); for (const l of ls) { const v = l.split(',').map(Number); if (v.length === 6 && v.every(Number.isFinite)) rows.push({ t: v[0], ws: v[1], cpu: v[2], ffws: v[3], ffcpu: v[4], ff: v[5] }); } });
    return { rows, stop: async () => { fs.writeFileSync(stopFile, ''); await new Promise((r) => proc.on('close', r)); } };
  }
  let stop = false;
  (async () => {
    const t2s = (t) => t.split(/[-:]/).map(Number).reduce((a, b) => a * 60 + b, 0);
    while (!stop) {
      try {
        const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=,comm=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/));
        const me = out.find((r) => Number(r[0]) === pid), ff = out.filter((r) => Number(r[1]) === pid && /ffmpeg/.test(r[4]));
        if (me) rows.push({ t: Date.now(), ws: Number(me[2]) * 1024, cpu: t2s(me[3]), ffws: ff.reduce((s, r) => s + Number(r[2]) * 1024, 0), ffcpu: ff.reduce((s, r) => s + t2s(r[3]), 0), ff: ff.length });
      } catch { /* ps not available */ }
      await sleep(250);
    }
  })();
  return { rows, stop: async () => { stop = true; await sleep(300); } };
}
const MB = (b) => Math.round(b / 1048576);
const ffCount = async () => { const s = sampler(srv.pid); await sleep(900); await s.stop(); return s.rows.length ? s.rows[s.rows.length - 1].ff : 0; };

/** Uploads a file as a reference (analysis started only when asked). */
async function upload(file, name, { analyze = false } = {}) {
  const r = await fetch(`${BASE}/api/styles/refs`, { method: 'POST', body: fs.readFileSync(file), headers: { ...H, 'X-Filename': encodeURIComponent(name), 'X-Rights': 'own', 'X-Analyze': analyze ? 'true' : 'false' } });
  const b = await r.json(); if (!r.ok) throw Object.assign(new Error(`upload ${name}: ${r.status} ${JSON.stringify(b)}`), { status: r.status }); return b;
}
const refOf = (id) => api(`/api/styles/refs/${id}`);

const results = { machine: { cores: CORES, ramGB: +(os.totalmem() / 2 ** 30).toFixed(1), freeGBAtStart: +(os.freemem() / 2 ** 30).toFixed(1), platform: process.platform }, sizes: [] };
const idle = sampler(srv.pid); await sleep(1500); await idle.stop();
const baseWs = Math.max(0, ...idle.rows.map((r) => r.ws));

for (const s of SIZES) {
  await test(`analysis of ${s.label} (${s.mb} MB): time, RAM, CPU`, async () => {
    const ref = await upload(s.file, `${s.id}.mp4`);
    s.ref = ref.id;
    const smp = sampler(srv.pid);
    const progressSeen = new Set();
    let t0, done, wall;
    try { // the sampler is stopped on every path (a failed analysis must not leave PowerShell / timers running)
      await sleep(400);
      t0 = Date.now();
      await api(`/api/styles/refs/${ref.id}/analyze`, { method: 'POST', body: '{}' });
      done = await until(`analysis ${s.id}`, async () => { const r = await refOf(ref.id); progressSeen.add(r.analysis.progress); if (r.analysis.status === 'failed') throw new Error(r.analysis.error); return r.analysis.status === 'done' ? r : null; });
      wall = Date.now() - t0;
      await sleep(400);
    } finally { await smp.stop(); }
    const rows = smp.rows.filter((r) => r.t >= t0 - 300);
    assert.ok(rows.length >= 2, 'resource samples collected');
    const peakWs = Math.max(...rows.map((r) => r.ws)), peakFf = Math.max(0, ...rows.map((r) => r.ffws));
    const srvCpu = rows[rows.length - 1].cpu - rows[0].cpu;
    const ffCpu = Math.max(0, ...rows.map((r) => r.ffcpu)); // cumulative CPU of the single decode while it ran
    const a = await api(`/api/styles/refs/${ref.id}/analysis`);
    const row = { size: s.label, mb: s.mb, durationSec: s.d, analysisMs: done.analysis.ms, wallMs: wall, xRealtime: +(s.d / (wall / 1000)).toFixed(1), serverPeakMB: MB(peakWs), serverDeltaMB: MB(peakWs - baseWs), ffmpegPeakMB: MB(peakFf), coresUsed: +((srvCpu + ffCpu) / (wall / 1000)).toFixed(2), cpuPctOfMachine: Math.round(((srvCpu + ffCpu) / (wall / 1000) / CORES) * 100), denseFrames: a.sampling.dense, sparseFrames: a.sampling.sparse, progressSteps: progressSeen.size };
    results.sizes.push(row);
    console.log('   ', JSON.stringify(row));
    // budgets: faster than real time; bounded memory whatever the size (the sampling caps the decoded frames)
    assert.ok(wall / 1000 < s.d, `analysis ${(wall / 1000).toFixed(1)} s for a ${s.d} s video`);
    assert.ok(MB(peakWs - baseWs) < 450, `server grew ${MB(peakWs - baseWs)} MB`);
    assert.ok(MB(peakFf) < 500, `ffmpeg peaked at ${MB(peakFf)} MB`);
    assert.ok(a.sampling.dense <= 4000 && a.sampling.sparse <= 90, 'sampling caps');
    if (s.d >= 60) assert.ok(progressSeen.size >= 3, `progress reported (${progressSeen.size} distinct values)`);
  });
}

await test('RAM does not grow with the video: the 5-minute 1080p file needs about the memory of the 15-second one', async () => {
  const S = results.sizes.find((r) => r.durationSec === 15), L = results.sizes.find((r) => r.durationSec === 300);
  assert.ok(S && L, 'both sizes measured');
  assert.ok(L.serverDeltaMB < S.serverDeltaMB + 200 && L.ffmpegPeakMB < S.ffmpegPeakMB * 3 + 100, `S ${S.serverDeltaMB}/${S.ffmpegPeakMB} MB vs L ${L.serverDeltaMB}/${L.ffmpegPeakMB} MB`);
});

await test('cache: asking again for an unchanged file returns the stored analysis at once (no ffmpeg)', async () => {
  const L = SIZES[2];
  const t0 = Date.now();
  const r = await api(`/api/styles/refs/${L.ref}/analyze`, { method: 'POST', body: '{}' });
  const ms = Date.now() - t0;
  assert.equal(r.cached, true);
  assert.ok(ms < 500, `${ms} ms`);
  assert.equal(await ffCount(), 0);
  results.cache = { sameRefMs: ms };
});

await test('cache: the same video uploaded again reuses the analysis by content (no second decode)', async () => {
  const M = SIZES[1];
  const t0 = Date.now();
  const r = await upload(M.file, 'M-again.mp4', { analyze: true });
  const ms = Date.now() - t0; // the upload itself (transfer + probe + thumbnail); the reuse adds nothing to it
  // reused while the upload request was answered: no analysis job, no decode
  assert.equal(r.analysis.status, 'done', 'analysis ready in the upload response');
  assert.equal(r.analysis.ms, 0);
  const done = await refOf(r.id);
  assert.equal(done.analysis.reusedFrom, M.ref);
  assert.equal(await ffCount(), 0, 'no ffmpeg running');
  const a1 = await api(`/api/styles/refs/${M.ref}/analysis`), a2 = await api(`/api/styles/refs/${r.id}/analysis`);
  assert.equal(a2.editing.cutsPerMinute, a1.editing.cutsPerMinute);
  const full = results.sizes.find((x) => x.durationSec === 60)?.wallMs;
  results.cache.reuploadMs = ms; results.cache.fullAnalysisMs = full;
  console.log(`    upload (analysis reused) ${ms} ms vs a full analysis of the same file ${full} ms`);
  // a different file under the same name is analysed for real
  const other = await upload(SIZES[0].file, 'M-again.mp4');
  assert.notEqual(other.sha256, done.sha256);
  await api(`/api/styles/refs/${other.id}`, { method: 'DELETE' });
});

await test('cancellation: a running analysis stops within 2 s, its ffmpeg is gone, it can run again', async () => {
  const L = SIZES[2];
  await api(`/api/styles/refs/${L.ref}/analyze`, { method: 'POST', body: JSON.stringify({ force: true }) });
  await until('running', async () => { const r = await refOf(L.ref); return r.analysis.status === 'running' && r.analysis.progress >= 0.1; }, 120000, 100);
  const t0 = Date.now();
  await api(`/api/styles/refs/${L.ref}/cancel`, { method: 'POST' });
  await until('cancelled', async () => (await refOf(L.ref)).analysis.status === 'cancelled', 5000, 50);
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, `stopped in ${ms} ms`);
  await sleep(500);
  assert.equal(await ffCount(), 0, 'no ffmpeg left');
  results.cancel = { stopMs: ms };
  await api(`/api/styles/refs/${L.ref}/analyze`, { method: 'POST', body: '{}' });
  await until('re-run', async () => (await refOf(L.ref)).analysis.status === 'done', 900000, 300);
});

await test('temp files: an aborted upload and a broken file leave nothing behind; analysis writes no frame files', async () => {
  const leftovers = () => (fs.existsSync(REFS) ? fs.readdirSync(REFS).filter((f) => f.startsWith('.upload-')) : []);
  const dirsBefore = fs.readdirSync(REFS).length;
  await new Promise((resolve) => {
    const req = http.request(`${BASE}/api/styles/refs`, { method: 'POST', headers: { ...H, 'X-Filename': 'cut.mp4', 'X-Rights': 'own', 'Content-Length': String(50 * 1048576) } });
    req.on('error', () => resolve());
    req.write(Buffer.alloc(4 * 1048576, 1));
    setTimeout(() => { req.destroy(); resolve(); }, 600);
  });
  await sleep(800);
  assert.deepEqual(leftovers(), [], 'partial upload removed');
  const r = await fetch(`${BASE}/api/styles/refs`, { method: 'POST', body: Buffer.alloc(200000, 7), headers: { ...H, 'X-Filename': 'x.mp4', 'X-Rights': 'own' } });
  assert.equal(r.status, 415);
  await sleep(200);
  assert.deepEqual(leftovers(), []);
  assert.equal(fs.readdirSync(REFS).length, dirsBefore, 'no reference folder created');
  const ok = /^(video\.\w+|thumb\.jpg|meta\.json|analysis\.json)$/;
  const files = fs.readdirSync(REFS).filter((d) => /^[a-f0-9]{12}$/.test(d)).flatMap((d) => fs.readdirSync(path.join(REFS, d)));
  assert.ok(files.every((f) => ok.test(f)), `unexpected files: ${files.filter((f) => !ok.test(f)).join(', ')}`);
});

fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'output', 'style-perf.json'), JSON.stringify(results, null, 1));
console.log('\n| video | MB | analysis | × real time | server +RAM | ffmpeg RAM | CPU (cores) |\n|---|---|---|---|---|---|---|');
for (const r of results.sizes) console.log(`| ${r.size} | ${r.mb} | ${(r.wallMs / 1000).toFixed(1)} s | ${r.xRealtime}× | ${r.serverDeltaMB} MB | ${r.ffmpegPeakMB} MB | ${r.coresUsed} of ${CORES} |`);
console.log(`\n${n} style performance tests passed${failed ? `, ${failed} FAILED` : ''} · output/style-perf.json`);
try { srv.kill(); } catch {}
if (!process.env.STYLE_PERF_DIR) try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exitCode = failed ? 1 : 0;
