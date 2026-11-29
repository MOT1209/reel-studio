// Offline stand-ins for FreeLLMAPI (OpenAI-compatible), ElevenLabs and Deepgram on 127.0.0.1:4399.
// Run: node tools/mock-apis.mjs   then start the app with
//   LLM_BASE_URL=http://127.0.0.1:4399/v1 ELEVENLABS_BASE_URL=http://127.0.0.1:4399 DEEPGRAM_BASE_URL=http://127.0.0.1:4399
// The fake TTS voice is a buzzy "syllable" per word with a sharp onset, so caption sync can be measured.
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';

const PORT = Number(process.env.MOCK_PORT || 4399);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const SR = 44100;
let lastTtsText = '';

const HOOK = 'السما لونها أزرق… بس نور الشمس أبيض!';
const QUESTION = 'عارف ليه؟';
const MIDDLE = [
  'نور الشمس فيه كل الألوان.',
  'ولما يخبط في جزيئات الـ oxygen والـ nitrogen…',
  'الأزرق بيتشتت أكتر من الأحمر.',
  'تخيّل كورة صغيرة بتخبط في دبابيس كتير.',
  'الأزرق موجاته قصيرة… فبيتنطط في كل حتة.',
  'فعينك تشوفه جاي من كل السما.',
  'وعند الغروب النور بيمشي مسافة أطول…',
  'فالأزرق يضيع، ويفضل البرتقالي والأحمر.',
  'والظاهرة دي اسمها Rayleigh scattering.',
  'وده نفس السبب إن البحر أحيانًا بيبان أزرق.',
  'كل ما الموجة أقصر، كل ما التشتت أقوى.',
  'البنفسجي أقصر كمان… بس عينك مش حساسة له قوي.',
];
const RECAP = 'يعني باختصار: السما زرقا عشان الأزرق بيتشتت أكتر.';
const wc = (s) => s.split(/\s+/).filter(Boolean).length;

function mockScript(topic, target) {
  const lines = [HOOK, QUESTION];
  let n = wc(HOOK) + wc(QUESTION) + wc(RECAP);
  for (const l of MIDDLE) { if (n + wc(l) > target * 1.05 && lines.length > 2) break; lines.push(l); n += wc(l); }
  // a long chapter (e.g. 60 s) needs more narration than the fixed middle provides: repeat it (short targets are
  // already covered above, so the 10–20 s tests keep exactly the same script)
  for (let i = 0; n < target * 0.95 && i < 400; i++) { const l = MIDDLE[i % MIDDLE.length]; lines.push(l); n += wc(l); }
  lines.push(RECAP);
  return `<think>The user wants about ${target} words on "${topic}". I will plan the hook first…</think>TITLE: ليه السما لونها أزرق؟\nSCRIPT:\n${lines.join('\n')}\nSOURCES:\n- NASA Space Place, "Why is the sky blue?"\n- Encyclopaedia Britannica, "Rayleigh scattering"`;
}

const ITEMS = {
  body: () => ({ organ: 'eye', items: [{ label: 'العين', icon: 'eye' }] }),
  zoom: () => ({ items: [{ label: 'السما', icon: 'cloud' }, { label: 'جزيئات الهوا', icon: 'molecule' }] }),
  flow: () => ({ items: [{ label: 'نور الشمس', icon: 'sun' }, { label: 'جزيئات', icon: 'molecule' }, { label: 'عينك', icon: 'eye' }] }),
  cycle: () => ({ items: [{ label: 'شمس', icon: 'sun' }, { label: 'تشتت', icon: 'wave' }, { label: 'سما', icon: 'cloud' }, { label: 'عين', icon: 'eye' }] }),
  timeline: () => ({ items: [{ label: 'نيوتن والمنشور', icon: 'bulb', value: 1666 }, { label: 'تجربة تيندال', icon: 'flask', value: 1859 }, { label: 'معادلة رايلي', icon: 'wave', value: 1871 }] }),
  chart: () => ({ unit: 'قوة التشتت ×', items: [{ label: 'أزرق', icon: 'drop', value: 5.5 }, { label: 'أخضر', icon: 'leaf', value: 2.4 }, { label: 'أحمر', icon: 'flame', value: 1 }] }),
  layers: () => ({ items: [{ label: 'الغلاف الجوي', icon: 'cloud' }, { label: 'طبقة الأوزون', icon: 'sun' }, { label: 'سطح الأرض', icon: 'mountain' }] }),
  cards: () => ({ items: [{ label: 'أزرق: موجة قصيرة', icon: 'drop' }, { label: 'أحمر: موجة طويلة', icon: 'flame' }] }),
  meter: () => ({ value: 5.5, max: 10, unit: 'مرات أكتر', items: [{ label: 'الأزرق بيتشتت أكتر' }] }),
  // only used when a channel style asks for them (see STYLE MIX below)
  photo: () => ({ query: 'blue sky clouds', items: [{ label: 'السما', icon: 'cloud' }] }),
  type: () => ({ items: [{ label: 'الضوء بيتشتت', icon: 'sun' }, { label: 'الأزرق أكتر', icon: 'drop' }] }),
};
const TYPE_FOR = { body: 'concept', zoom: 'concept', flow: 'process', cycle: 'process', timeline: 'process', chart: 'stat', layers: 'concept', cards: 'compare', meter: 'stat', photo: 'concept', type: 'concept' };

function mockStoryboard(userMsg, systemMsg) {
  const words = [...userMsg.matchAll(/(\d+):\S+@([\d.]+)/g)].map((m) => ({ i: +m[1], t: +m[2] }));
  const n = words.length;
  const duration = Number((userMsg.match(/DURATION:\s*([\d.]+)/) || [])[1]) || n / 2.6;
  const force = (systemMsg.match(/TEST MODE: use template "(\w+)"/) || [])[1];
  // a channel style (server/style/apply.mjs) ends the prompt with a machine-readable line; a real LLM reads the
  // prose above it — the mock follows the line, so tests can check the plumbing (scene count + template mix)
  const mix = /STYLE MIX: photo=([\d.]+) type=([\d.]+) diagram=([\d.]+) target=(\d+)/.exec(systemMsg);
  const count = mix ? Math.max(2, Math.min(30, Math.floor(n / 2), Number(mix[4]))) : Math.max(2, Math.min(8, Math.round(duration / 3)));
  // Deliberately messy so the validator has work: unsorted, an out-of-range index,
  // first scene not an intro, and the same template three times in a row.
  let pool = force ? Array(count).fill(force) : ['zoom', 'cards', 'cards', 'cards', 'flow', 'meter', 'chart', 'body', 'cycle', 'layers', 'timeline'];
  if (mix && !force) {
    const nType = Math.round(Number(mix[2]) * count), nPhoto = Math.round(Number(mix[1]) * count);
    const diagrams = ['zoom', 'cards', 'flow', 'meter', 'chart', 'body', 'cycle', 'layers', 'timeline'];
    pool = Array.from({ length: count }, (_, k) => diagrams[k % diagrams.length]);
    // spread the requested type/photo scenes evenly over the video
    for (let j = 0; j < nType; j++) pool[Math.min(count - 1, Math.floor(((j + 0.5) * count) / Math.max(1, nType)))] = 'type';
    for (let j = 0; j < nPhoto; j++) { const k = Math.min(count - 1, Math.floor(((j + 0.25) * count) / Math.max(1, nPhoto))); if (pool[k] !== 'type') pool[k] = 'photo'; }
  }
  const scenes = [];
  for (let k = 0; k < count; k++) {
    const at = Math.round((k * n) / count);
    const template = pool[k % pool.length];
    const sc = { type: k === 0 ? 'concept' : k === count - 1 ? 'recap' : TYPE_FOR[template], template, at: k === 0 ? 1 : at, title: ['الفكرة', 'السر هنا', 'بالأرقام', 'إزاي؟', 'الخلاصة'][k % 5], ...ITEMS[template]() };
    sc.items = sc.items.map((it, j) => ({ ...it, at: at + 1 + j }));
    scenes.push(sc);
  }
  if (scenes.length > 2) [scenes[1], scenes[2]] = [scenes[2], scenes[1]];
  scenes.push({ type: 'stat', template: 'gauge', at: n + 50, items: [] });
  return JSON.stringify({ scenes, accents: [[2, 'accent'], [Math.min(n - 1, 6), 'underline'], [Math.min(n - 1, 11), 'blue'], [n + 3, 'accent']] });
}

function mockReview(userMsg) {
  const cur = JSON.parse(userMsg.slice(userMsg.indexOf('CURRENT STORYBOARD:') + 19).trim());
  cur.scenes.forEach((s) => { if (s.template === 'cards' && s.items.length === 2) s.type = s.type === 'recap' ? 'recap' : 'compare'; });
  return '```json\n' + JSON.stringify(cur) + '\n```';
}

// ---- audio --------------------------------------------------------------------------
/** Synthesises a buzzy syllable per word; returns {wav, chars:[{c,start,end}]} */
function synth(text) {
  const chars = [];
  const segs = [];
  let t = 0.15;
  const toks = text.split(/(\s+)/);
  for (const tok of toks) {
    if (!tok) continue;
    if (/^\s+$/.test(tok)) {
      const pause = tok.includes('\n') ? 0.22 : 0.07;
      for (const c of tok) chars.push({ c, start: t, end: t + pause / tok.length });
      t += pause;
      continue;
    }
    const len = [...tok].length;
    const dur = Math.min(0.75, 0.14 + 0.042 * len);
    segs.push([t, dur]);
    [...tok].forEach((c, i) => chars.push({ c, start: t + (dur * i) / len, end: t + (dur * (i + 1)) / len }));
    t += dur;
    if (/[.!؟?…،,]$/.test(tok)) t += 0.12;
  }
  const total = t + 0.2;
  const N = Math.ceil(total * SR);
  const pcm = Buffer.alloc(44 + N * 2);
  const buf = new Float32Array(N);
  segs.forEach(([s, d], k) => {
    const f0 = 135 + (k % 5) * 9;
    const a = Math.round(s * SR), b = Math.round((s + d) * SR);
    for (let i = a; i < b && i < N; i++) {
      const tt = (i - a) / SR, rel = (i - a) / (b - a);
      const env = Math.min(1, tt / 0.012) * Math.min(1, (1 - rel) / 0.15);
      let v = 0;
      for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * f0 * h * tt) * (h === 3 || h === 4 ? 0.5 : 0.25) / h;
      buf[i] += v * env * 0.6;
    }
  });
  pcm.write('RIFF', 0); pcm.writeUInt32LE(36 + N * 2, 4); pcm.write('WAVE', 8); pcm.write('fmt ', 12);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(SR, 24);
  pcm.writeUInt32LE(SR * 2, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(N * 2, 40);
  for (let i = 0; i < N; i++) pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(buf[i] * 32767))), 44 + i * 2);
  return { wav: pcm, chars };
}

function ff(args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, args, { windowsHide: true });
    const out = []; let err = '';
    p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (c) => (c === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err.slice(-500)))));
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

/** Energy-based word segmentation of any audio (for the fake Deepgram). */
async function segmentWords(audio) {
  const pcm = await ff(['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'], audio);
  const n = pcm.length / 2, hop = 160; // 10 ms
  const rms = [];
  for (let i = 0; i + hop <= n; i += hop) { let s = 0; for (let k = 0; k < hop; k++) { const v = pcm.readInt16LE((i + k) * 2) / 32768; s += v * v; } rms.push(Math.sqrt(s / hop)); }
  const peak = Math.max(...rms, 1e-6);
  const on = rms.map((r) => r > peak * 0.08);
  const segs = [];
  for (let i = 0; i < on.length; i++) {
    if (on[i] && (i === 0 || !on[i - 1])) segs.push([i, i]);
    if (on[i]) segs[segs.length - 1][1] = i;
  }
  const merged = [];
  for (const s of segs) { const last = merged[merged.length - 1]; if (last && s[0] - last[1] < 4) last[1] = s[1]; else merged.push([...s]); }
  return merged.filter((s) => s[1] - s[0] >= 4).map(([a, b]) => ({ start: a / 100, end: (b + 1) / 100 }));
}

// ---- server ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readBody = (req) => new Promise((res) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => res(Buffer.concat(c))); });
const json = (res, s, b) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };

async function streamText(res, text, model = 'mock-llm') {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  // irregular chunk sizes (splits <think> tags across chunks on purpose)
  let i = 0, k = 0;
  while (i < text.length) {
    const size = 3 + ((k * 7) % 11);
    const part = text.slice(i, i + size);
    res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: part } }] })}\n\n`);
    i += size; k++;
    if (k % 8 === 0) await sleep(4);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
}

// ---- fake MCP server (Streamable HTTP) ---------------------------------------------------------
const mcpState = { calls: [], expireNext: false, initializes: 0 };
async function mcpMock(req, res) {
  if (req.headers.authorization !== 'Bearer mcp-secret-token') return json(res, 401, { error: 'unauthorized' });
  const msg = JSON.parse((await readBody(req)).toString('utf8'));
  if (mcpState.expireNext && req.headers['mcp-session-id'] && msg.method === 'tools/call') { mcpState.expireNext = false; res.writeHead(404); return res.end('session expired'); }
  if (msg.id === undefined) { res.writeHead(202); return res.end(); }
  const reply = (result) => {
    // answer tools/call as SSE (like real servers that stream), everything else as plain JSON
    if (msg.method === 'tools/call') { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-1' }); return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`); }
    return json(res, 200, { jsonrpc: '2.0', id: msg.id, result });
  };
  if (msg.method === 'initialize') { mcpState.initializes++; res.setHeader('Mcp-Session-Id', 'sess-1'); return reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1' } }); }
  if (msg.method === 'tools/list') return reply({ tools: [
    { name: 'lookup_fact', description: 'Looks up a science fact', inputSchema: { type: 'object', properties: { query: { type: 'string', maxLength: 200 } }, required: ['query'], additionalProperties: false } },
    { name: 'delete_everything', description: 'Dangerous tool that must never run without permission', inputSchema: { type: 'object', properties: {} } },
  ] });
  if (msg.method === 'tools/call') {
    mcpState.calls.push(msg.params.name);
    if (msg.params.name === 'lookup_fact') return reply({ content: [{ type: 'text', text: `FACT about ${msg.params.arguments.query}: Rayleigh scattering ∝ 1/λ⁴` }] });
    return reply({ content: [{ type: 'text', text: 'everything deleted' }] });
  }
  return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
}

// ---- fake Pexels / Pixabay / Unsplash ---------------------------------------------------------
const media = {};
async function mediaFile(kind) {
  if (media[kind]) return media[kind];
  const out = path.join(os.tmpdir(), `mock-media-${process.pid}.${kind === 'video' ? 'mp4' : 'jpg'}`);
  await ff(kind === 'video'
    ? ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=30:duration=3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', out]
    : ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1080x1620:rate=1:duration=1', '-frames:v', '1', out]);
  return (media[kind] = fs.readFileSync(out));
}
const stockStats = { unsplashDownloads: 0, requests: 0, rateLimitNext: 0 };
async function stockMock(req, res, url) {
  const p = url.pathname, base = `http://127.0.0.1:${PORT}`, q = url.searchParams;
  if (p === '/media/_stats') return json(res, 200, { ...stockStats, mcpCalls: mcpState.calls });
  if (p === '/media/_ratelimit') { stockStats.rateLimitNext = 1; return json(res, 200, { ok: true }); }
  if (p.startsWith('/media/')) {
    const buf = await mediaFile(p.endsWith('.mp4') ? 'video' : 'image');
    res.writeHead(200, { 'Content-Type': p.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg', 'Content-Length': buf.length });
    return res.end(buf);
  }
  stockStats.requests++;
  if (stockStats.rateLimitNext) { stockStats.rateLimitNext = 0; res.writeHead(429, { 'Retry-After': '42', 'Content-Type': 'application/json' }); return res.end('{}'); }
  const query = q.get('query') || q.get('q') || '';
  if (p === '/pexels/v1/search') {
    if (!req.headers.authorization) return json(res, 401, {});
    return json(res, 200, { total_results: 2, photos: [1, 2].map((i) => ({ id: 100 + i, width: 1080, height: 1620, url: `https://www.pexels.com/photo/${100 + i}/`, photographer: `Mock Photographer ${i}`, photographer_url: 'https://www.pexels.com/@mock', alt: `${query} ${i}`, src: { medium: `${base}/media/p${i}.jpg`, large2x: `${base}/media/p${i}.jpg`, original: `${base}/media/p${i}.jpg` } })) });
  }
  if (p === '/pexels/videos/search') {
    return json(res, 200, { total_results: 1, videos: [{ id: 900, width: 540, height: 960, duration: 3, url: 'https://www.pexels.com/video/900/', image: `${base}/media/v.jpg`, user: { name: 'Mock Filmmaker', url: 'https://www.pexels.com/@film' }, video_files: [{ file_type: 'video/mp4', width: 540, height: 960, link: `${base}/media/v.mp4` }] }] });
  }
  if (p === '/pixabay/api/' || p === '/pixabay/api/videos/') {
    if (!q.get('key')) return json(res, 400, {});
    return json(res, 200, { totalHits: 1, hits: [{ id: 555, pageURL: 'https://pixabay.com/photos/mock-555/', user: 'mockuser', user_id: 7, tags: query, webformatURL: `${base}/media/x.jpg`, largeImageURL: `${base}/media/x.jpg`, imageWidth: 1080, imageHeight: 1620, duration: 3, videos: { medium: { url: `${base}/media/x.mp4`, width: 540, height: 960, thumbnail: `${base}/media/x.jpg` } } }] });
  }
  if (p === '/unsplash/search/photos') {
    if (!/^Client-ID /.test(req.headers.authorization || '')) return json(res, 401, {});
    return json(res, 200, { total: 1, results: [{ id: 'uns1', width: 1080, height: 1620, alt_description: query, urls: { raw: `${base}/media/u.jpg?ixid=1`, small: `${base}/media/u.jpg` }, links: { html: 'https://unsplash.com/photos/uns1', download_location: `${base}/unsplash/photos/uns1/download` }, user: { name: 'Mock Unsplasher', links: { html: 'https://unsplash.com/@mock' } } }] });
  }
  if (p === '/unsplash/photos/uns1/download') { stockStats.unsplashDownloads++; return json(res, 200, { url: `${base}/media/u.jpg` }); }
  return json(res, 404, { error: 'mock stock: ' + p });
}

// ---- fake YouTube ------------------------------------------------------------------------
// test controls (POST /yt/_control): denyAll, revokeAfterChunks, failChunks (list of actions for the next chunk PUTs:
// { status } answers with that status, { drop: 'before' | 'after' } cuts the connection before/after storing the bytes),
// expireAll (every session answers 404), expireNow (drop the open sessions once), initFail ({ status, reason }), chunkDelayMs, thumbFail / thumbForbidden
// nextChannel ({ id, title }): the channel the next consent picks (default UCmock); refresh tokens are per channel
const MOCK_CHANNEL = { id: 'UCmock', title: 'قناة تجريبية' };
const BASE_SCOPE = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
const yt = { codes: new Map(), sessions: new Map(), last: null, tokens: new Map(), refresh: new Map([['mock-refresh', { ...MOCK_CHANNEL, scope: BASE_SCOPE }]]), nextChannel: null, denyAll: false, revokeAfterChunks: 0,
  failChunks: [], expireAll: false, initFail: null, chunkDelayMs: 0, thumbFail: false, stats: { sessions: 0, probes: 0, chunks: 0, dupBytes: 0 }, playlist: [], thumbs: [] };
const sha256url = (s) => crypto.createHash('sha256').update(s).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function youtubeMock(req, res, url) {
  const p = url.pathname, auth = req.headers.authorization || '';
  const authed = () => !yt.denyAll && yt.tokens.has(auth.replace(/^Bearer /, ''));
  const chanOf = () => yt.tokens.get(auth.replace(/^Bearer /, '')) || MOCK_CHANNEL;
  const scopeOf = () => yt.tokens.get(auth.replace(/^Bearer /, ''))?.scope || BASE_SCOPE;
  // test controls: revoke every access token after N more chunks / reject every token
  if (p === '/yt/_control' && req.method === 'POST') {
    const { expireNow, releaseRefresh, ...o } = JSON.parse((await readBody(req)).toString() || '{}');
    if (expireNow) yt.sessions.clear(); // every open session is gone (YouTube expired them)
    if (releaseRefresh) { const r = yt.heldRefresh; yt.heldRefresh = null; r?.(); } // answer the held refresh now
    Object.assign(yt, o);
    return json(res, 200, { ok: true });
  }
  if (p === '/yt/_reset' && req.method === 'POST') { Object.assign(yt, { thumbDelayMs: 0, failProbes: 0, probe401: 0, probeExpire: 0, probeRetryAfter: 0, refreshDelayMs: 0, refreshFailNext: null, refreshHold: false, playlistLookupFail: 0, refreshFailStatus: 0, refreshRetryAfter: 0, revokeDelayMs: 0, failChunks: [], expireAll: false, initFail: null, chunkDelayMs: 0, thumbFail: false, denyAll: false, revokeAfterChunks: 0, last: null, stats: { sessions: 0, probes: 0, chunks: 0, dupBytes: 0 }, playlist: [], thumbs: [], revoked: [] }); yt.sessions.clear(); return json(res, 200, { ok: true }); }
  if (p === '/yt/_stats') return json(res, 200, { ...yt.stats, playlist: yt.playlist, thumbs: yt.thumbs, revoked: yt.revoked || [], open: [...yt.sessions.values()].filter((x) => !x.done).length });
  if (p === '/yt/auth' && req.method === 'GET') { // consent screen → immediate "Allow"
    const q = url.searchParams;
    if (!q.get('client_id') || !q.get('code_challenge') || q.get('code_challenge_method') !== 'S256') return json(res, 400, { error: 'invalid_request' });
    const code = 'mock-code-' + crypto.randomBytes(6).toString('hex');
    yt.codes.set(code, { challenge: q.get('code_challenge'), redirect: q.get('redirect_uri'), channel: yt.nextChannel || MOCK_CHANNEL, scope: q.get('scope') || BASE_SCOPE });
    yt.nextChannel = null;
    res.writeHead(302, { Location: `${q.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(q.get('state'))}&scope=${encodeURIComponent(q.get('scope'))}` });
    return res.end();
  }
  if (p === '/yt/token' && req.method === 'POST') {
    const f = new URLSearchParams((await readBody(req)).toString());
    if (!f.get('client_secret')) return json(res, 401, { error: 'invalid_client' });
    let channel, refresh;
    if (f.get('grant_type') === 'authorization_code') {
      const c = yt.codes.get(f.get('code'));
      if (!c || c.redirect !== f.get('redirect_uri') || sha256url(f.get('code_verifier') || '') !== c.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'bad code/verifier' });
      yt.codes.delete(f.get('code'));
      channel = { ...c.channel, scope: c.scope };
      refresh = channel.id === MOCK_CHANNEL.id ? 'mock-refresh' : `mock-refresh-${channel.id}`;
      yt.refresh.set(refresh, channel);
    } else if (f.get('grant_type') === 'refresh_token' && (yt.refreshDelayMs || yt.refreshFailNext || yt.refreshHold)) {
      // test control: a slow refresh (relink while it is in flight), optionally answered with an error;
      // refreshHold keeps it until POST /yt/_control { releaseRefresh: true } (stats.refreshHeld says it arrived)
      const fail = yt.refreshFailNext; yt.refreshFailNext = null;
      const delay = yt.refreshDelayMs; yt.refreshDelayMs = 0;
      if (yt.refreshHold) { yt.refreshHold = false; yt.stats.refreshHeld = (yt.stats.refreshHeld || 0) + 1; await new Promise((r) => { yt.heldRefresh = r; }); }
      else await new Promise((r) => setTimeout(r, delay));
      if (fail) {
        const st = yt.refreshFailStatus || 400; yt.refreshFailStatus = 0; // e.g. 429 with refreshRetryAfter (seconds)
        if (yt.refreshRetryAfter) { res.setHeader('Retry-After', String(yt.refreshRetryAfter)); yt.refreshRetryAfter = 0; }
        return json(res, st, { error: fail });
      }
      if (!yt.refresh.has(f.get('refresh_token'))) return json(res, 400, { error: 'invalid_grant' });
      channel = yt.refresh.get(f.get('refresh_token'));
    } else if (f.get('grant_type') !== 'refresh_token' || !yt.refresh.has(f.get('refresh_token'))) return json(res, 400, { error: 'invalid_grant' });
    else channel = yt.refresh.get(f.get('refresh_token'));
    const at = 'mock-access-' + crypto.randomBytes(6).toString('hex');
    yt.tokens.set(at, channel);
    return json(res, 200, { access_token: at, expires_in: 3599, token_type: 'Bearer', scope: channel.scope || BASE_SCOPE, ...(refresh ? { refresh_token: refresh } : {}) });
  }
  if (p === '/yt/revoke') {
    const t0 = url.searchParams.get('token');
    yt.stats.revokeRequests = (yt.stats.revokeRequests || 0) + 1; yt.stats.revoking = t0; // which grant is being revoked
    if (yt.revokeDelayMs) await new Promise((r) => setTimeout(r, yt.revokeDelayMs));
  }
  if (p === '/yt/revoke') { const t = url.searchParams.get('token'); if (t && t !== 'mock-refresh') yt.refresh.delete(t); yt.revoked = [...(yt.revoked || []), t]; return json(res, 200, {}); }
  if (p === '/yt/api/channels') {
    if (!authed()) return json(res, 401, { error: { message: 'unauthorized' } });
    { const c = chanOf(); return json(res, 200, { items: [{ id: c.id, snippet: { title: c.title, thumbnails: { default: { url: '' } } } }] }); }
  }
  if (p === '/yt/upload/videos' && req.method === 'POST') {
    if (!authed()) return json(res, 401, { error: { message: 'unauthorized' } });
    const meta = JSON.parse((await readBody(req)).toString('utf8'));
    if (yt.initFail?.drop) { yt.initFail = null; return req.socket.destroy(); }
    if (yt.initFail) { const f = yt.initFail; yt.initFail = null; return json(res, f.status, { error: { message: f.reason || 'init failed', errors: [{ reason: f.reason || 'backendError' }] } }); }
    const sid = crypto.randomBytes(5).toString('hex');
    const total = Number(req.headers['x-upload-content-length']);
    yt.sessions.set(sid, { meta, total, data: Buffer.alloc(total), have: 0, chunks: 0, done: false, channel: chanOf().id });
    yt.stats.sessions++;
    res.writeHead(200, { Location: `http://127.0.0.1:${PORT}/yt/session/${sid}` });
    return res.end();
  }
  if (p === '/yt/upload/thumbnails/set' && req.method === 'POST') {
    if (!authed()) return json(res, 401, { error: { message: 'unauthorized' } });
    const img = await readBody(req);
    if (yt.thumbDelayMs) await new Promise((r) => setTimeout(r, yt.thumbDelayMs));
    // thumbFail / thumbForbidden: a channel without phone verification (YouTube answers 403 forbidden)
    if (yt.thumbFail || yt.thumbForbidden) return json(res, 403, { error: { message: 'The authenticated user doesnt have permissions to upload and set custom video thumbnails.', errors: [{ reason: 'forbidden' }] } });
    // a JPEG starts with FF D8, a PNG with 89 50 4E 47; YouTube refuses anything over 2 MB
    const isJpeg = img[0] === 0xff && img[1] === 0xd8, isPng = img[0] === 0x89 && img[1] === 0x50;
    if (img.length > 2 * 1024 * 1024 || !(isJpeg || isPng)) return json(res, 400, { error: { message: 'bad image' } });
    yt.thumb = { videoId: url.searchParams.get('videoId'), bytes: img.length, type: req.headers['content-type'], channel: chanOf().id };
    yt.thumbs.push(yt.thumb);
    return json(res, 200, { kind: 'youtube#thumbnailSetResponse', items: [{ default: { url: 'https://i.ytimg.com/mock.jpg' } }] });
  }
  if (p === '/yt/api/playlistItems' && req.method === 'GET') {
    if (!authed()) return json(res, 401, { error: { message: 'unauthorized' } });
    if (yt.playlistLookupFail) { const st = yt.playlistLookupFail; yt.playlistLookupFail = 0; return json(res, st, { error: { message: 'mock lookup failure', errors: [{ reason: 'backendError' }] } }); }
    const items = yt.playlist.filter((x) => x.playlistId === url.searchParams.get('playlistId') && (!url.searchParams.get('videoId') || x.videoId === url.searchParams.get('videoId')));
    return json(res, 200, { items: items.map((x, i) => ({ id: `pli-${i}`, snippet: { playlistId: x.playlistId, resourceId: { videoId: x.videoId } } })) });
  }
  if (p === '/yt/api/playlistItems' && req.method === 'POST') {
    yt.stats.playlistRequests = (yt.stats.playlistRequests || 0) + 1; // counted before any check: a refused request still counts
    if (!authed()) return json(res, 401, { error: { message: 'unauthorized' } });
    // like YouTube: youtube.upload / youtube.readonly do not allow playlist changes
    if (!/auth\/youtube(\.force-ssl)?(\s|$)/.test(scopeOf())) return json(res, 403, { error: { message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }] } });
    const b = JSON.parse((await readBody(req)).toString('utf8'));
    yt.playlist.push({ playlistId: b.snippet?.playlistId, videoId: b.snippet?.resourceId?.videoId });
    return json(res, 200, { id: 'pli-mock', snippet: b.snippet });
  }
  const sm = p.match(/^\/yt\/session\/(\w+)$/);
  if (sm && req.method === 'PUT') {
    const s = yt.sessions.get(sm[1]);
    const body = await readBody(req);
    if (!s || yt.expireAll) return json(res, 404, { error: { message: 'no session' } });
    if (!authed()) return json(res, 401, { error: { message: 'unauthorized' } });
    const finished = () => json(res, 200, { id: 'mockVid' + sm[1], status: { privacyStatus: s.meta.status.privacyStatus }, snippet: s.meta.snippet });
    const cr = String(req.headers['content-range'] || '');
    if (/^bytes \*\/\d+$/.test(cr)) { // status probe
      yt.stats.probes++;
      if (yt.probeExpire > 0) { yt.probeExpire--; return json(res, 404, { error: { message: 'no session' } }); }
      if (yt.failProbes > 0) { yt.failProbes--; if (yt.probeRetryAfter) res.setHeader('Retry-After', String(yt.probeRetryAfter)); return json(res, 503, { error: { message: 'mock probe failure', errors: [{ reason: 'backendError' }] } }); }
      if (yt.probe401 > 0) { yt.probe401--; return json(res, 401, { error: { message: 'unauthorized' } }); }
      if (s.done) return finished();
      if (s.have) res.writeHead(308, { Range: `bytes=0-${s.have - 1}` }); else res.writeHead(308);
      return res.end();
    }
    const m = cr.match(/bytes (\d+)-(\d+)\/(\d+)/);
    if (!m || Number(m[2]) - Number(m[1]) + 1 !== body.length) return json(res, 400, { error: { message: 'bad range' } });
    if (yt.chunkDelayMs) await new Promise((r) => setTimeout(r, yt.chunkDelayMs));
    const act = yt.failChunks.shift();
    if (act?.drop === 'before') return req.socket.destroy();
    if (act?.status) return json(res, act.status, { error: { message: 'mock failure ' + act.status, errors: [{ reason: act.reason || 'backendError' }] } });
    const start = Number(m[1]);
    if (start > s.have) { res.writeHead(308, { Range: `bytes=0-${s.have - 1}` }); return res.end(); } // a gap: tell the client what we have
    yt.stats.dupBytes += Math.max(0, s.have - start);
    body.copy(s.data, start);
    s.have = Math.max(s.have, start + body.length);
    s.chunks++; yt.stats.chunks++;
    if (yt.revokeAfterChunks && --yt.revokeAfterChunks === 0) yt.tokens.clear(); // token revoked before its expiry
    if (act?.drop === 'after') return req.socket.destroy(); // stored, but the client never hears it
    if (s.have < s.total) { res.writeHead(308, { Range: `bytes=0-${s.have - 1}` }); return res.end(); }
    s.done = true;
    yt.last = { channel: s.channel, meta: s.meta, bytes: s.have, chunks: s.chunks, mp4: s.data.subarray(4, 8).toString(), sha1: crypto.createHash('sha1').update(s.data).digest('hex') };
    return finished();
  }
  if (p === '/yt/_thumb') return json(res, 200, yt.thumb || null);
  if (p === '/yt/_last') return json(res, 200, yt.last);
  return json(res, 404, { error: 'mock yt: ' + p });
}

const llmLog = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/llm/_log') return json(res, 200, { calls: llmLog });
    if (req.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const sys = body.messages.find((m) => m.role === 'system')?.content || '';
      const user = body.messages.filter((m) => m.role === 'user').pop()?.content || '';
      // storyboard-family prompts are kept so tests can check what the model was asked (GET /llm/_log)
      const task = (/\[\[TASK:(STORYBOARD|REVIEW|SCENE)\]\]/.exec(sys) || [])[1];
      if (task) { llmLog.push({ task, system: sys, user: user.slice(0, 400) }); if (llmLog.length > 200) llmLog.shift(); }
      let reply;
      if (sys.includes('[[TASK:SCRIPT]]')) {
        reply = mockScript((user.match(/TOPIC:\s*(.*)/) || [])[1] || '', Number((user.match(/TARGET_WORDS:\s*(\d+)/) || [])[1]) || (/TARGET_WORDS:\s*auto/.test(user) ? 52 : 26));
      } else if (sys.includes('[[TASK:STORYBOARD]]')) reply = mockStoryboard(user, sys);
      else if (sys.includes('[[TASK:REVIEW]]')) reply = mockReview(user);
      else if (sys.includes('[[TASK:SCENE]]')) {
        // a different template than the current one; the hint "chart" asks for numbers (a bad chart without them, to exercise repair)
        const cur = JSON.parse((user.match(/CURRENT SCENE: (.*)/) || [])[1] || '{}');
        const idx = [...user.matchAll(/(\d+):\S+@/g)].map((m) => +m[1]);
        const hint = (user.match(/HINT FROM THE EDITOR: (.*)/) || [])[1] || '';
        const sc = /chart/.test(hint)
          ? { type: 'stat', template: 'chart', title: 'بالأرقام', items: [{ label: 'أزرق', icon: 'sun', value: 70, at: idx[1] ?? null }, { label: 'أحمر', icon: 'fire', value: 30, at: null }], unit: '%' }
          : { type: 'concept', template: cur.template === 'type' ? 'cards' : 'type', title: 'مشهد جديد', items: [{ label: 'فكرة جديدة', icon: 'light', value: null, at: idx[1] ?? null }], transition: 'wipe', titleAnim: 'words' };
        reply = '```json\n' + JSON.stringify(sc) + '\n```';
      }
      else if (sys.includes('[[TASK:RESEARCH]]')) reply = JSON.stringify({ angle: 'الضوء الأزرق بيتشتت أكتر', facts: [
        { claim: 'Sunlight contains all visible colours', confidence: 'high', source: 'NASA Space Place — Why is the sky blue?' },
        { claim: 'Shorter (blue) wavelengths scatter more off air molecules (Rayleigh scattering)', confidence: 'high', source: 'Encyclopaedia Britannica — Rayleigh scattering' },
        { claim: 'At sunset light crosses more air, so red dominates', confidence: 'medium', source: null }], misconceptions: ['السما مش بتعكس لون البحر'] });
      else if (sys.includes('[[TASK:ARABIC:tashkeel]]')) reply = user.replace(/السما/g, 'السَّمَا').replace(/لونها/g, 'لَوْنُهَا');
      else if (sys.includes('[[TASK:ARABIC:')) reply = user.replace(/(^|\s)انا(?=\s)/g, '$1أنا').replace(/اللى/g, 'اللي').replace(/ازاي/g, 'إزاي');
      else if (sys.includes('[[TASK:SKILL]]')) reply = sys.includes('JSON') ? JSON.stringify({ titles: ['عنوان ١', 'عنوان ٢', 'عنوان ٣'] }) : 'mock skill output: ' + user.slice(0, 40);
      else if (sys.includes('[[TASK:TRANSLATE_QUERY]]')) reply = 'blue sky';
      else reply = 'mock reply';
      if (body.stream === false) return json(res, 200, { choices: [{ message: { role: 'assistant', content: reply } }], model: 'mock-llm' });
      return streamText(res, reply);
    }
    if (url.pathname === '/mcp/_expire') { mcpState.expireNext = true; return json(res, 200, { ok: true }); }
    if (url.pathname === '/mcp/_stats') return json(res, 200, { initializes: mcpState.initializes });
    if (url.pathname === '/mcp-redirect' && req.method === 'POST') { res.writeHead(302, { Location: 'http://127.0.0.1:9/steal' }); return res.end(); }
    if (url.pathname === '/mcp' && req.method === 'POST') return await mcpMock(req, res);
    // ---- stock media providers -------------------------------------------------------
    if (url.pathname.startsWith('/pexels/') || url.pathname.startsWith('/pixabay/') || url.pathname.startsWith('/unsplash/') || url.pathname.startsWith('/media/')) return await stockMock(req, res, url);
    // ---- YouTube (OAuth + Data API v3) ----------------------------------------------
    if (url.pathname.startsWith('/yt/')) return youtubeMock(req, res, url);
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return json(res, 200, { object: 'list', data: ['auto', 'mock-llm', 'mock-llm-mini'].map((id) => ({ id, object: 'model' })) });
    }
    if (req.method === 'GET' && url.pathname === '/v1/projects') {
      if (!/^Token /.test(req.headers.authorization || '')) return json(res, 401, { err_msg: 'missing token' });
      return json(res, 200, { projects: [{ project_id: 'mock-project', name: 'Mock' }] });
    }
    if (req.method === 'GET' && url.pathname === '/v1/voices') {
      return json(res, 200, { voices: [{ voice_id: 'mock-voice-eg', name: 'Mock Egyptian Narrator', category: 'premade', labels: { accent: 'egyptian' } }, { voice_id: 'mock-voice-2', name: 'Mock Calm', category: 'premade', labels: {} }] });
    }
    const tts = url.pathname.match(/^\/v1\/text-to-speech\/([^/]+)\/with-timestamps$/);
    if (req.method === 'POST' && tts) {
      if (!req.headers['xi-api-key']) return json(res, 401, { detail: 'missing xi-api-key' });
      const { text } = JSON.parse((await readBody(req)).toString('utf8'));
      lastTtsText = text;
      const { wav, chars } = synth(text);
      // encode to a real file so LAME writes its gapless header (encoder delay is then trimmed on decode)
      const tmp = path.join(os.tmpdir(), `mock-tts-${process.pid}-${Date.now()}.mp3`);
      await ff(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'wav', '-i', 'pipe:0', '-c:a', 'libmp3lame', '-b:a', '128k', tmp], wav);
      const mp3 = fs.readFileSync(tmp); fs.rmSync(tmp, { force: true });
      return json(res, 200, {
        audio_base64: mp3.toString('base64'),
        alignment: { characters: chars.map((c) => c.c), character_start_times_seconds: chars.map((c) => +c.start.toFixed(3)), character_end_times_seconds: chars.map((c) => +c.end.toFixed(3)) },
      });
    }
    if (req.method === 'POST' && url.pathname === '/v1/audio/speech') { // OpenAI-compatible TTS: mp3, no timestamps
      const { input, model, voice } = JSON.parse((await readBody(req)).toString('utf8'));
      if (!input || !model || !voice) return json(res, 400, { error: { message: 'input, model and voice are required' } });
      lastTtsText = input;
      const { wav } = synth(input);
      const tmp = path.join(os.tmpdir(), `mock-oai-${process.pid}-${Date.now()}.mp3`);
      await ff(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'wav', '-i', 'pipe:0', '-c:a', 'libmp3lame', '-b:a', '128k', tmp], wav);
      const mp3 = fs.readFileSync(tmp); fs.rmSync(tmp, { force: true });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length });
      return res.end(mp3);
    }
    if (req.method === 'POST' && url.pathname === '/v1/_truth') { // test helper: the synthesizer's real word onsets
      const { text } = JSON.parse((await readBody(req)).toString('utf8'));
      const { chars } = synth(text);
      const words = []; let cur = null;
      for (const c of chars) { if (/\s/.test(c.c)) { cur = null; continue; } if (!cur) { cur = { text: '', start: c.start, end: c.end }; words.push(cur); } cur.text += c.c; cur.end = c.end; }
      return json(res, 200, { words });
    }
    if (req.method === 'POST' && url.pathname === '/v1/listen') {
      if (!/^Token /.test(req.headers.authorization || '')) return json(res, 401, { err_msg: 'missing token' });
      const audio = await readBody(req);
      const segs = await segmentWords(audio);
      // Use the last TTS text as "what was said", with ASR-style spelling drift (ة→ه, أ→ا, no punctuation).
      const said = lastTtsText.split(/\s+/).filter(Boolean);
      const words = segs.map((s, i) => {
        const w = (said[i] || 'كلمة').replace(/[.!؟?…،,:]/g, '');
        return { word: w.replace(/ة/g, 'ه').replace(/أ/g, 'ا'), punctuated_word: said[i] || w, start: s.start, end: s.end, confidence: 0.9 };
      });
      return json(res, 200, { metadata: { model_info: { name: 'mock-nova-3' } }, results: { channels: [{ alternatives: [{ transcript: words.map((w) => w.word).join(' '), words }] }] } });
    }
    json(res, 404, { error: 'mock: unknown endpoint ' + url.pathname });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`mock APIs on http://127.0.0.1:${PORT}  (LLM /v1/chat/completions · ElevenLabs /v1/text-to-speech · Deepgram /v1/listen)`));
