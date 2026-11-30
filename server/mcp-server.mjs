// Reel Studio as an MCP server (Streamable HTTP, JSON responses, stateless) at POST /mcp on the same 127.0.0.1 port.
// Off until the owner turns it on and creates an access token. Only the token's SHA-256 is stored: the token itself is
// shown once, when it is created. Requests need `Authorization: Bearer <token>`; a browser Origin other than this app is
// refused (the Host check in index.mjs already guards against DNS rebinding).
// There is deliberately no publishing or deleting tool: projects made here never publish on their own.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, writeFileAtomic } from './settings.mjs';
import { log as slog } from './logger.mjs';
import { LENGTHS } from './text.mjs';
import * as P from './pipeline.mjs';
import * as EM from './engines/manager.mjs';
import * as PR from './style/profile.mjs';
import { projectPublishing } from './publish/queue.mjs';
import { INTENSITIES } from './style/apply.mjs';

const FILE = path.join(DATA_DIR, 'mcp-server.json');
const CALLS = path.join(DATA_DIR, 'logs', 'mcp-server-calls.jsonl');
export const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const VERSION = '3.0.0';
const MAX_BODY = 256 * 1024;

// ---- config: enabled flag + token hash ------------------------------------------------------------------------------
function load() {
  try { const c = JSON.parse(fs.readFileSync(FILE, 'utf8')); return { enabled: c.enabled === true, tokenHash: typeof c.tokenHash === 'string' ? c.tokenHash : null, tokenHint: c.tokenHint || null, createdAt: c.createdAt || null, lastUsedAt: c.lastUsedAt || null }; }
  catch { return { enabled: false, tokenHash: null, tokenHint: null, createdAt: null, lastUsedAt: null }; }
}
let cfg = load();
const store = () => writeFileAtomic(FILE, JSON.stringify(cfg, null, 1), { mode: 0o600 });
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

export const status = (port) => ({ enabled: cfg.enabled, hasToken: !!cfg.tokenHash, tokenHint: cfg.tokenHint, createdAt: cfg.createdAt, lastUsedAt: cfg.lastUsedAt, url: `http://127.0.0.1:${port}/mcp`, tools: TOOLS.map((t) => ({ name: t.name, title: t.title, readOnly: !!t.annotations.readOnlyHint })) });
export function setEnabled(on) { cfg.enabled = on === true; store(); }
/** New token (the old one stops working). Returned once; only its hash is kept. */
export function newToken() {
  const token = 'rs_mcp_' + crypto.randomBytes(24).toString('base64url');
  cfg = { ...cfg, tokenHash: sha(token), tokenHint: token.slice(-4), createdAt: new Date().toISOString(), lastUsedAt: null };
  store();
  return token;
}
export function revokeToken() { cfg = { ...cfg, tokenHash: null, tokenHint: null, createdAt: null, lastUsedAt: null }; store(); }
export const _reload = () => { cfg = load(); };

function authorized(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
  if (!m || !cfg.tokenHash) return false;
  const a = Buffer.from(sha(m[1]), 'hex'), b = Buffer.from(cfg.tokenHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- tools ------------------------------------------------------------------------------------------------------------
const err = (status, message) => Object.assign(new Error(message), { status });
const STAGE_ENUM = [...P.STAGES];
const ID = { type: 'string', pattern: '^[A-Za-z0-9-]{1,40}$', description: 'Project id (from list_projects or create_project).' };
const project = (id) => { const p = P.getProject(String(id)); if (!p) throw err(404, `project not found: ${id}`); return p; };
/** A project that would publish on its own when its render finishes is driven only from the app, never from here. */
const manualOnly = (p) => { if (projectPublishing(p).mode === 'auto') throw err(409, `project ${p.id} is set to publish automatically when rendered: run it from Reel Studio, or switch its publishing to manual or review first`); return p; };
const fileUrl = (port, id, f) => `http://127.0.0.1:${port}/api/projects/${encodeURIComponent(id)}/files/${f}`;

/** What an agent needs to follow a project, without the full storyboard/word timings. */
function brief(p, port) {
  const pub = P.publicProject(p);
  const done = p.stages.render?.status === 'done' && p.render?.file === 'video.mp4';
  return {
    id: p.id, topic: p.topic, title: p.script?.title || '', seconds: p.seconds, createdAt: p.createdAt, running: pub.running,
    stages: Object.fromEntries(P.STAGES.map((s) => [s, { status: p.stages[s].status, ...(p.stages[s].error ? { error: p.stages[s].error } : {}) }])),
    waitingFor: P.STAGES.find((s) => p.stages[s].status === 'review') || null, // 'review' = done, waiting for approve_stage
    style: p.options?.style || null,
    chapters: pub.chapterProgress || null,
    video: done ? { url: fileUrl(port, p.id, 'video.mp4'), duration: p.render.duration ?? null } : null,
    editorUrl: `http://127.0.0.1:${port}/#/p/${encodeURIComponent(p.id)}`,
  };
}

export const TOOLS = [
  {
    name: 'list_projects', title: 'List projects', annotations: { readOnlyHint: true },
    description: 'Lists Reel Studio projects, newest first, with the status of each stage (script, voice, timing, storyboard, render).',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200, default: 30 } }, additionalProperties: false },
    run: ({ limit = 30 }) => ({ projects: P.listProjects().slice(0, limit) }),
  },
  {
    name: 'get_project', title: 'Get project', annotations: { readOnlyHint: true },
    description: 'Status of one project: each stage, the stage waiting for approval, its style, and the video URL once rendered.',
    inputSchema: { type: 'object', properties: { projectId: ID }, required: ['projectId'], additionalProperties: false },
    run: ({ projectId }, { port }) => brief(project(projectId), port),
  },
  {
    name: 'create_project', title: 'Create video project', annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    description: 'Creates a video project from a topic and (by default) starts the pipeline: script → voice → timing → storyboard → render. Uses the AI providers configured in Reel Studio. Never publishes: the video stays local until someone publishes it from the app.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['topic'],
      properties: {
        topic: { type: 'string', minLength: 1, maxLength: 300, description: 'What the video is about (Arabic or English).' },
        seconds: { enum: LENGTHS, default: 30, description: 'Target length in seconds, or "auto".' },
        dialect: { enum: ['egyptian', 'msa', 'levantine', 'gulf'], default: 'egyptian' },
        aspect: { enum: ['9:16', '1:1', '16:9', '4:5'], default: '9:16' },
        styleProfileId: { type: 'string', description: 'Channel style profile id from list_style_profiles (optional).' },
        styleIntensity: { enum: Object.keys(INTENSITIES), default: 'balanced' },
        waitForApproval: { type: 'array', items: { enum: STAGE_ENUM }, uniqueItems: true, description: 'Stages that pause until approve_stage is called.' },
        autostart: { type: 'boolean', default: true },
      },
    },
    run: (a, { port }) => {
      const approvals = Object.fromEntries(STAGE_ENUM.map((s) => [s, (a.waitForApproval || []).includes(s) ? 'wait' : 'auto']));
      const p = P.createProject({
        topic: a.topic, seconds: a.seconds ?? 30, approvals,
        options: { dialect: a.dialect, aspect: a.aspect, publish: false, publishMode: 'manual', style: a.styleProfileId ? { profileId: a.styleProfileId, intensity: a.styleIntensity } : null },
      });
      if (a.autostart !== false) P.runPipeline(p.id);
      return brief(p, port);
    },
  },
  {
    name: 'run_project', title: 'Run / resume project', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Starts or resumes the pipeline of a project from its first unfinished stage. Refused for projects set to publish automatically.',
    inputSchema: { type: 'object', properties: { projectId: ID }, required: ['projectId'], additionalProperties: false },
    run: ({ projectId }, { port }) => { manualOnly(project(projectId)); return { started: P.startPipeline(projectId), project: brief(project(projectId), port) }; },
  },
  {
    name: 'cancel_project', title: 'Stop project', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    description: 'Stops the running stage of a project. Finished stages are kept; run_project resumes it.',
    inputSchema: { type: 'object', properties: { projectId: ID }, required: ['projectId'], additionalProperties: false },
    run: async ({ projectId }) => { project(projectId); return { cancelled: await P.cancel(projectId) }; },
  },
  {
    name: 'approve_stage', title: 'Approve stage', annotations: { readOnlyHint: false, destructiveHint: false },
    description: 'Approves a stage that is waiting for review (get_project.waitingFor), so the pipeline continues. Refused for projects set to publish automatically.',
    inputSchema: { type: 'object', properties: { projectId: ID, stage: { enum: STAGE_ENUM } }, required: ['projectId', 'stage'], additionalProperties: false },
    run: async ({ projectId, stage }, { port }) => { manualOnly(project(projectId)); await P.approve(projectId, stage); return brief(project(projectId), port); },
  },
  {
    name: 'rerun_stage', title: 'Re-run stage', annotations: { readOnlyHint: false, destructiveHint: true },
    description: 'Runs a stage again; the stages after it are redone too (their previous output is replaced). Refused for projects set to publish automatically.',
    inputSchema: { type: 'object', properties: { projectId: ID, stage: { enum: STAGE_ENUM } }, required: ['projectId', 'stage'], additionalProperties: false },
    run: async ({ projectId, stage }, { port }) => { manualOnly(project(projectId)); await P.rerun(projectId, stage); return brief(project(projectId), port); },
  },
  {
    name: 'list_style_profiles', title: 'List channel styles', annotations: { readOnlyHint: true },
    description: 'Channel style profiles learned from reference videos (palette, pace, transitions, captions).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => ({ profiles: PR.listProfiles().map(PR.summary).map(({ thumbRef, ...s }) => s), intensities: Object.keys(INTENSITIES) }),
  },
  {
    name: 'set_project_style', title: 'Set project style', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    description: 'Applies a channel style profile to a project (or removes it with profileId null). A storyboard being generated restarts with the new style.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['projectId', 'profileId'],
      properties: { projectId: ID, profileId: { type: ['string', 'null'] }, intensity: { enum: Object.keys(INTENSITIES), default: 'balanced' } },
    },
    run: async ({ projectId, profileId, intensity }, { port }) => { project(projectId); await P.setProjectStyle(projectId, profileId ? { profileId, intensity } : null); return brief(project(projectId), port); },
  },
  {
    name: 'get_style_report', title: 'Style consistency report', annotations: { readOnlyHint: true },
    description: 'Checks how closely a project follows its channel style (shot length, transitions, typography, captions, color, audio). With rendered=true the finished MP4 is measured.',
    inputSchema: { type: 'object', properties: { projectId: ID, rendered: { type: 'boolean', default: true } }, required: ['projectId'], additionalProperties: false },
    run: async ({ projectId, rendered = true }) => { project(projectId); return P.styleReport(projectId, { rendered }); },
  },
  {
    name: 'get_render_queue', title: 'Render queue', annotations: { readOnlyHint: true },
    description: 'Render jobs of this session and the queue (running / waiting).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => ({ queue: EM.queueSnapshot(), jobs: EM.listJobs().slice(-20) }),
  },
];
const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// ---- argument check (the subset of JSON Schema the tools above use) ----------------------------------------------------
function check(schema, v, at = 'arguments') {
  const errs = [];
  const types = schema.type ? [].concat(schema.type) : null;
  const typeOf = (x) => (x === null ? 'null' : Array.isArray(x) ? 'array' : Number.isInteger(x) ? 'integer' : typeof x);
  if (types && !types.some((t) => t === typeOf(v) || (t === 'number' && typeof v === 'number'))) return [`${at} must be ${types.join(' or ')}`];
  if (schema.enum && !schema.enum.includes(v)) return [`${at} must be one of ${schema.enum.join(', ')}`];
  if (typeof v === 'string') {
    if (schema.minLength && v.length < schema.minLength) errs.push(`${at} is too short`);
    if (schema.maxLength && v.length > schema.maxLength) errs.push(`${at} is longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(v)) errs.push(`${at} has an invalid format`);
  }
  if (typeof v === 'number') {
    if (schema.minimum != null && v < schema.minimum) errs.push(`${at} must be ≥ ${schema.minimum}`);
    if (schema.maximum != null && v > schema.maximum) errs.push(`${at} must be ≤ ${schema.maximum}`);
  }
  if (Array.isArray(v)) {
    if (schema.uniqueItems && new Set(v).size !== v.length) errs.push(`${at} has duplicates`);
    if (schema.items) v.forEach((x, i) => errs.push(...check(schema.items, x, `${at}[${i}]`)));
  }
  if (typeOf(v) === 'object' && schema.properties) {
    for (const k of schema.required || []) if (!Object.hasOwn(v, k)) errs.push(`${at}.${k} is required`);
    for (const [k, x] of Object.entries(v)) {
      if (Object.hasOwn(schema.properties, k)) errs.push(...check(schema.properties[k], x, `${at}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${at}.${k} is not a known argument`);
    }
  }
  return errs;
}

// ---- JSON-RPC ---------------------------------------------------------------------------------------------------------
const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const publicTool = ({ run, ...t }) => t;

function logCall(entry) {
  try { fs.mkdirSync(path.dirname(CALLS), { recursive: true }); fs.appendFileSync(CALLS, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'); } catch {}
}
export function callLog(n = 50) {
  try { return fs.readFileSync(CALLS, 'utf8').trim().split('\n').slice(-n).map((l) => JSON.parse(l)).reverse(); } catch { return []; }
}

/** One message → its response; an unexpected error answers that message only (a batch keeps its other responses). */
async function handle(msg, ctx) {
  try { return await dispatch(msg, ctx); }
  catch (e) { slog('error', 'MCP request failed', { err: e }); return msg && typeof msg === 'object' && 'id' in msg ? rpcErr(msg.id, -32603, 'internal error') : null; }
}

async function dispatch(msg, ctx) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcErr(msg?.id, -32600, 'invalid request');
  const isNote = !('id' in msg);
  const { id, method } = msg;
  if (isNote) return null;
  const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
  const params = Object.hasOwn(msg, 'params') ? msg.params : {}; // omitted → {}; null, arrays and scalars are refused
  if (!isObj(params)) return rpcErr(id, -32602, 'params must be an object'); // notifications/initialized, notifications/cancelled: nothing to answer
  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return { jsonrpc: '2.0', id, result: {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'reel-studio', title: 'Reel Studio', version: VERSION },
        instructions: 'Reel Studio makes Arabic short videos locally. create_project starts script → voice → timing → storyboard → render; poll get_project until stages.render.status is "done" (rendering takes minutes); when waitingFor names a stage, its output is ready for review and approve_stage continues. Nothing is ever published from here: projects set to publish automatically can only be run from the app.',
      } };
    }
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(publicTool) } };
    case 'tools/call': {
      if (typeof params.name !== 'string') return rpcErr(id, -32602, 'params.name must be a tool name');
      const tool = BY_NAME.get(params.name);
      if (!tool) return rpcErr(id, -32602, `unknown tool: ${params.name}`);
      const args = Object.hasOwn(params, 'arguments') ? params.arguments : {};
      if (!isObj(args)) return rpcErr(id, -32602, 'params.arguments must be an object');
      const t0 = Date.now();
      const bad = check(tool.inputSchema, args);
      if (bad.length) { logCall({ tool: tool.name, ok: false, ms: 0, out: bad[0] }); return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Invalid arguments: ' + bad.join('; ') }] } }; }
      try {
        const out = await tool.run(args, ctx);
        logCall({ tool: tool.name, ok: true, ms: Date.now() - t0 });
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out } };
      } catch (e) {
        logCall({ tool: tool.name, ok: false, ms: Date.now() - t0, out: String(e.message).slice(0, 200) });
        if (!e.status) slog('error', 'MCP tool failed', { tool: tool.name, err: e });
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: e.status ? e.message : 'internal error: ' + e.message }] } };
      }
    }
    default: return rpcErr(id, -32601, `method not found: ${method}`);
  }
}

/** The /mcp endpoint. `allowedHosts`: this app's own host:port names (a browser Origin must be one of them). */
export async function mcpRoute(req, res, { port, allowedHosts }) {
  const send = (status, body, headers = {}) => { res.writeHead(status, { 'Cache-Control': 'no-store', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }); res.end(body !== undefined ? JSON.stringify(body) : undefined); };
  const origin = req.headers.origin;
  if (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ''))) return send(403, rpcErr(null, -32000, 'origin not allowed'));
  if (!cfg.enabled) return send(403, rpcErr(null, -32000, 'the Reel Studio MCP server is turned off (Skills → MCP server)'));
  if (!authorized(req)) return send(401, rpcErr(null, -32001, 'missing or invalid access token'), { 'WWW-Authenticate': 'Bearer realm="reel-studio"' });
  const pv = req.headers['mcp-protocol-version'];
  if (pv && !PROTOCOLS.includes(String(pv))) return send(400, rpcErr(null, -32000, `unsupported MCP-Protocol-Version: ${pv}`));
  if (req.method === 'GET') return send(405, undefined, { Allow: 'POST' }); // no server-initiated stream
  if (req.method === 'DELETE') return send(405, undefined, { Allow: 'POST' }); // stateless: no session to end
  if (req.method !== 'POST') return send(405, undefined, { Allow: 'POST' });
  if (!/application\/json/i.test(String(req.headers['content-type'] || ''))) return send(415, rpcErr(null, -32700, 'Content-Type must be application/json'));

  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_BODY) return send(413, rpcErr(null, -32600, 'request too large')); chunks.push(c); }
  let msg;
  try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, rpcErr(null, -32700, 'parse error')); }
  // record the last use, at most once a minute (agents poll get_project often)
  if (!cfg.lastUsedAt || Date.now() - Date.parse(cfg.lastUsedAt) > 60_000) { cfg.lastUsedAt = new Date().toISOString(); store(); }

  const ctx = { port };
  if (Array.isArray(msg)) { // older clients may batch
    if (!msg.length) return send(400, rpcErr(null, -32600, 'empty batch'));
    const out = (await Promise.all(msg.map((m) => handle(m, ctx)))).filter(Boolean);
    return out.length ? send(200, out) : send(202);
  }
  const out = await handle(msg, ctx);
  return out ? send(200, out) : send(202);
}
