// Reel Studio as an MCP server (POST /mcp): off by default, bearer token (hash only stored), origin check,
// JSON-RPC handshake, tool listing (no publish/delete tool), argument checks, project tools, call log.
// node tools/mcp-server-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-mcps-'));
const DATA = path.join(TMP, 'data');
const MOCK_PORT = 4386, PORT = 4322, MOCK = `http://127.0.0.1:${MOCK_PORT}`, BASE = `http://127.0.0.1:${PORT}`;
const procs = [];
process.on('exit', () => procs.forEach((p) => { try { p.kill(); } catch {} }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(u) { for (let i = 0; i < 100; i++) { try { await fetch(u); return; } catch { await sleep(100); } } throw new Error('not up ' + u); }
let n = 0, failed = 0;
async function test(name, fn) { try { await fn(); n++; console.log('✔', name); } catch (e) { failed++; console.log('✖', name, '—', e.message); } }
async function api(p, opts = {}) {
  const res = await fetch(BASE + p, { ...opts, headers: { Origin: BASE, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  return { status: res.status, body: (res.headers.get('content-type') || '').includes('json') ? await res.json() : await res.text() };
}
let TOKEN = null, rid = 0;
async function mcp(body, { token = TOKEN, headers = {} } = {}) {
  const res = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}
const call = async (name, args = {}) => (await mcp({ jsonrpc: '2.0', id: ++rid, method: 'tools/call', params: { name, arguments: args } })).body.result;

procs.push(spawn('node', ['tools/mock-apis.mjs'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' }));
procs.push(spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: DATA,
  LLM_BASE_URL: `${MOCK}/v1`, ELEVENLABS_BASE_URL: MOCK, DEEPGRAM_BASE_URL: MOCK, ELEVENLABS_API_KEY: 'mock', ELEVENLABS_VOICE_ID: 'v', DEEPGRAM_API_KEY: 'mock' } }));
await up(`${MOCK}/media/_stats`); await up(`${BASE}/api/health`);
async function until(desc, fn, ms = 60000) { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(250); } }

await test('off by default: /mcp refuses, status shows no token', async () => {
  const s = await api('/api/mcp-server');
  assert.equal(s.body.enabled, false); assert.equal(s.body.hasToken, false);
  assert.equal(s.body.url, `${BASE}/mcp`);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 403);
});
await test('enabled without a token: every request is 401 with WWW-Authenticate', async () => {
  assert.equal((await api('/api/mcp-server', { method: 'PUT', body: JSON.stringify({ enabled: 'yes' }) })).status, 400);
  assert.equal((await api('/api/mcp-server', { method: 'PUT', body: JSON.stringify({ enabled: true }) })).body.enabled, true);
  const r = await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'rs_mcp_guess' });
  assert.equal(r.status, 401); assert.match(r.headers.get('www-authenticate'), /Bearer/);
});
await test('a token is shown once; only its hash is stored on disk', async () => {
  const r = await api('/api/mcp-server/token', { method: 'POST' });
  assert.equal(r.status, 201); TOKEN = r.body.token;
  assert.match(TOKEN, /^rs_mcp_[A-Za-z0-9_-]{32}$/);
  assert.equal(r.body.tokenHint, TOKEN.slice(-4));
  const s = await api('/api/mcp-server');
  assert.ok(!JSON.stringify(s.body).includes(TOKEN), 'status never returns the token');
  const disk = fs.readFileSync(path.join(DATA, 'mcp-server.json'), 'utf8');
  assert.ok(!disk.includes(TOKEN)); assert.match(disk, /"tokenHash": "[a-f0-9]{64}"/);
});
await test('cross-origin browser requests are refused even with the token', async () => {
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { Origin: BASE } })).status, 200);
});
await test('transport: JSON only, POST only, known protocol version, size limit', async () => {
  const bad = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(bad.status, 415);
  assert.equal((await fetch(`${BASE}/mcp`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 405);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { 'MCP-Protocol-Version': '1999-01-01' } })).status, 400);
  assert.equal((await mcp('{not json')).body.error.code, -32700);
  assert.equal((await mcp(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(300 * 1024) }))).status, 413);
});
await test('initialize negotiates the protocol version; notifications get 202; batches work', async () => {
  const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.body.result.protocolVersion, '2025-03-26');
  assert.equal(init.body.result.serverInfo.name, 'reel-studio');
  assert.ok(init.body.result.capabilities.tools);
  const future = await mcp({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
  assert.equal(future.body.result.protocolVersion, '2025-06-18');
  assert.equal((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const batch = await mcp([{ jsonrpc: '2.0', id: 7, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 8, method: 'nope' }]);
  assert.equal(batch.body.length, 2);
  assert.deepEqual(batch.body[0], { jsonrpc: '2.0', id: 7, result: {} });
  assert.equal(batch.body[1].error.code, -32601);
});
await test('malformed params get a JSON-RPC error for that message only; the rest of a batch is kept', async () => {
  for (const params of [null, [], 'x', 5]) for (const method of ['tools/call', 'ping', 'tools/list']) assert.equal((await mcp({ jsonrpc: '2.0', id: 3, method, params })).body.error?.code, -32602, `${method} ${JSON.stringify(params)}`);
  for (const args of [null, [], 'x']) assert.equal((await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_projects', arguments: args } })).body.error?.code, -32602, `arguments ${JSON.stringify(args)}`);
  assert.deepEqual((await mcp({ jsonrpc: '2.0', id: 3, method: 'ping' })).body.result, {}, 'omitted params are fine');
  assert.ok(!(await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_projects' } })).body.result.isError, 'omitted arguments are fine');
  assert.equal((await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { arguments: {} } })).body.error.code, -32602, 'missing name');
  assert.equal((await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_projects', arguments: [] } })).body.error.code, -32602, 'array arguments');
  const before = (await call('list_projects', { limit: 200 })).structuredContent.projects.length;
  const r = await mcp([
    { jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'create_project', arguments: { topic: 'دفعة', autostart: false } } },
    { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: null },
    null,
  ]);
  assert.equal(r.status, 200);
  const byId = Object.fromEntries(r.body.map((x) => [x.id, x]));
  assert.ok(byId.a.result.structuredContent.id, 'the created project is reported');
  assert.equal(byId.b.error.code, -32602);
  assert.equal(r.body.length, 3, 'the invalid member gets its own error');
  assert.equal((await call('list_projects', { limit: 200 })).structuredContent.projects.length, before + 1);
});
await test('tools/list: every tool has a schema and annotations; there is no publish or delete tool', async () => {
  const { tools } = (await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result;
  assert.ok(tools.length >= 10);
  for (const t of tools) { assert.equal(t.inputSchema.type, 'object', t.name); assert.ok(t.annotations, t.name); assert.equal(t.run, undefined); }
  assert.ok(!tools.some((t) => /publish|delete|remove|upload/i.test(t.name)), tools.map((t) => t.name).join());
});
await test('arguments are checked against the schema before anything runs', async () => {
  const r1 = await call('create_project', { topic: 'x', seconds: 7 });
  assert.equal(r1.isError, true); assert.match(r1.content[0].text, /seconds/);
  const r2 = await call('create_project', { topic: 'x', shell: 'rm -rf /' });
  assert.match(r2.content[0].text, /not a known argument/);
  const r3 = await call('get_project', { projectId: '../../etc' });
  assert.match(r3.content[0].text, /invalid format/);
  const r4 = await call('get_project', {});
  assert.match(r4.content[0].text, /projectId is required/);
  for (const k of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const r = await mcp(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_project","arguments":{"topic":"x","autostart":false,"${k}":"unexpected"}}}`);
    assert.equal(r.body.result.isError, true, k); assert.match(r.body.result.content[0].text, /not a known argument/, k);
  }
  const unknown = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'publish_video', arguments: {} } });
  assert.equal(unknown.body.error.code, -32602);
});
let pid;
await test('create_project (no autostart) never publishes; list/get report its state', async () => {
  const r = await call('create_project', { topic: 'ليه السما زرقا؟', seconds: 30, dialect: 'msa', aspect: '1:1', waitForApproval: ['script'], autostart: false });
  assert.ok(!r.isError, JSON.stringify(r)); pid = r.structuredContent.id;
  assert.equal(r.structuredContent.stages.script.status, 'idle');
  assert.equal(r.structuredContent.video, null);
  assert.match(r.structuredContent.editorUrl, new RegExp(`/#/p/${pid}$`));
  const full = (await api(`/api/projects/${pid}`)).body;
  const proj = full.project || full;
  assert.equal(proj.options.publish, false); assert.equal(proj.options.publishMode, 'manual');
  assert.equal(proj.options.dialect, 'msa'); assert.equal(proj.approvals.script, 'wait'); assert.equal(proj.approvals.voice, 'auto');
  const list = await call('list_projects', { limit: 5 });
  assert.ok(list.structuredContent.projects.some((p) => p.id === pid));
  const got = await call('get_project', { projectId: pid });
  assert.equal(got.structuredContent.topic, 'ليه السما زرقا؟');
  assert.equal((await call('get_project', { projectId: 'nope-123' })).isError, true);
});
await test('pipeline over MCP: run → waits for approval → approve_stage continues → cancel_project stops', async () => {
  const c = (await call('create_project', { topic: 'ليه البحر مالح؟', seconds: 30, waitForApproval: ['script', 'timing'] })).structuredContent;
  let last; const atScript = await until('script waits', async () => { const g = (await call('get_project', { projectId: c.id })).structuredContent; last = g; return g.waitingFor === 'script' && g; }, 20000).catch((e) => { throw new Error(e.message + ' ' + JSON.stringify(last)); });
  assert.ok(atScript.title || atScript.stages.script.status === 'waiting');
  const early = await call('approve_stage', { projectId: c.id, stage: 'voice' });
  assert.equal(early.isError, true, 'a stage that is not waiting cannot be approved');
  assert.ok(!(await call('approve_stage', { projectId: c.id, stage: 'script' })).isError);
  const atTiming = await until('timing waits', async () => { const g = (await call('get_project', { projectId: c.id })).structuredContent; return g.waitingFor === 'timing' && g; });
  assert.equal(atTiming.stages.voice.status, 'done');
  assert.equal((await call('cancel_project', { projectId: c.id })).isError, undefined);
  const after = (await call('get_project', { projectId: c.id })).structuredContent;
  assert.ok(!after.running, JSON.stringify(after.running)); assert.equal(after.video, null);
  assert.equal(after.stages.storyboard.status, 'idle', 'nothing ran past the stage waiting for approval');
});
await test('projects set to publish automatically cannot be run, approved or re-run over MCP', async () => {
  const p = (await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic: 'نشر تلقائي', seconds: 30, autostart: false, options: { publish: true, publishMode: 'auto' } }) })).body;
  assert.ok(p.id, JSON.stringify(p));
  for (const [tool, args] of [['run_project', {}], ['approve_stage', { stage: 'render' }], ['rerun_stage', { stage: 'script' }]]) {
    const r = await call(tool, { projectId: p.id, ...args });
    assert.equal(r.isError, true, tool); assert.match(r.content[0].text, /publish automatically/, tool);
  }
  const after = (await call('get_project', { projectId: p.id })).structuredContent;
  assert.equal(after.stages.script.status, 'idle', 'nothing ran');
  const legacy = (await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic: 'قديم', seconds: 30, autostart: false, options: { publish: true } }) })).body;
  assert.match((await call('run_project', { projectId: legacy.id })).content[0].text, /publish automatically/, 'older projects with publish: true count as auto');
  const review = (await api('/api/projects', { method: 'POST', body: JSON.stringify({ topic: 'مراجعة', seconds: 30, autostart: false, options: { publish: true, publishMode: 'review' } }) })).body;
  const ok = await call('cancel_project', { projectId: review.id });
  assert.ok(!ok.isError, 'other tools still work on any project');
  assert.ok(!(await call('get_project', { projectId: p.id })).isError);
});
await test('read-only tools: style profiles and render queue', async () => {
  const s = await call('list_style_profiles');
  assert.ok(Array.isArray(s.structuredContent.profiles)); assert.ok(s.structuredContent.intensities.includes('balanced'));
  const q = await call('get_render_queue');
  assert.ok(q.structuredContent.queue); assert.ok(Array.isArray(q.structuredContent.jobs));
});
await test('every call is logged (tool, ok, ms) without its arguments', async () => {
  await call('create_project', { topic: 'سجل', seconds: 7 }); // refused
  await call('create_project', { topic: 'سجل التجربة', autostart: false }); // accepted
  const s = await api('/api/mcp-server');
  assert.ok(s.body.calls.length >= 2);
  assert.ok(s.body.calls.some((c) => c.tool === 'create_project' && c.ok));
  assert.ok(s.body.calls.some((c) => c.tool === 'create_project' && !c.ok));
  assert.ok(!JSON.stringify(s.body.calls).includes('سجل'), 'topics are not written to the log');
  assert.ok(s.body.lastUsedAt);
});
await test('a new token replaces the old one; turning off refuses; revoking stops access', async () => {
  const old = TOKEN;
  TOKEN = (await api('/api/mcp-server/token', { method: 'POST' })).body.token;
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: old })).status, 401);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  await api('/api/mcp-server', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 403);
  await api('/api/mcp-server', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
  assert.equal((await api('/api/mcp-server/token', { method: 'DELETE' })).body.hasToken, false);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
});
await test('the settings API refuses cross-origin changes (CSRF)', async () => {
  const r = await fetch(`${BASE}/api/mcp-server/token`, { method: 'POST', headers: { Origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
});

console.log(`\n${n} MCP server tests passed${failed ? `, ${failed} FAILED` : ''}`);
await Promise.all(procs.map((p) => (p.exitCode !== null || p.signalCode ? null : new Promise((r) => { const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 10000); p.once('exit', () => { clearTimeout(t); r(); }); p.kill(); }))));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
