// Series: many reels from one list of topics, made one after another.
//
// A series is a name plus the projects created from its topics, all with the same length, dialect, platform,
// approvals and publish option. The projects run through ONE queue, one pipeline at a time, so a batch of ten
// topics does not send ten script requests and ten voice requests at once (the renders already queue in the engine
// manager). A project that stops at an approval or fails does not hold the queue: the next topic starts, and the
// stopped one waits in the project list for the user.
//
// The series is saved in data/series/<id>.json. The queue itself lives in memory: after a restart nothing starts on
// its own, and "كمّل" (resume) puts the unfinished projects back in the queue.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, getSettings, writeFileAtomic } from './settings.mjs';
import * as P from './pipeline.mjs';

const DIR = path.join(DATA_DIR, 'series');
export const MAX_TOPICS = 30;
const ID_RE = /^s-\d{8}-[0-9a-f]{6}$/;

const queue = []; // [{ seriesId, projectId }] waiting to run, in order
let current = null; // the item running now
let pumping = false;

const file = (id) => path.join(DIR, `${id}.json`);
function read(id) {
  if (!ID_RE.test(id)) return null;
  try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch { return null; }
}
function write(s) { writeFileAtomic(file(s.id), JSON.stringify(s, null, 1)); }

/** One topic per line (or an array); blank lines, list bullets and duplicates are dropped. */
export function parseTopics(input) {
  const lines = Array.isArray(input) ? input : String(input || '').split(/\r?\n/);
  const seen = new Set(), out = [];
  for (const raw of lines) {
    const t = String(raw ?? '').replace(/^\s*(?:[-*•·]|\d+[.)-])\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!t || seen.has(t)) continue;
    seen.add(t); out.push(t);
  }
  return out;
}

/** Where a project stands, from the series' point of view. */
function projectState(p) {
  if (!p) return 'missing';
  const st = P.STAGES.map((s) => p.stages[s].status);
  if (P.isRunning(p.id)) return 'running';
  if (p.stages.render.status === 'done') return 'done';
  if (queue.some((q) => q.projectId === p.id)) return 'queued'; // a failed one resumed is waiting its turn
  if (st.includes('error')) return 'error';
  if (st.includes('review')) return 'review';
  return 'idle';
}

/** The series with its projects' states and counts (what the UI shows). */
export function publicSeries(s) {
  const projects = s.projectIds.map((id) => {
    const p = P.getProject(id);
    return p ? { id, topic: p.topic, title: p.script?.title || '', state: projectState(p), stages: Object.fromEntries(P.STAGES.map((k) => [k, p.stages[k].status])) } : null;
  }).filter(Boolean);
  const count = (k) => projects.filter((x) => x.state === k).length;
  const counts = { total: projects.length, done: count('done'), running: count('running'), queued: count('queued'), review: count('review'), error: count('error'), idle: count('idle') };
  return { id: s.id, name: s.name, createdAt: s.createdAt, settings: s.settings, projects, counts, active: counts.running + counts.queued > 0 };
}

export function listSeries() {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).map((f) => f.replace(/\.json$/, '')).map(read).filter(Boolean)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicSeries);
}
export function getSeries(id) { const s = read(id); return s && publicSeries(s); }

/**
 * Creates one project per topic and queues them all.
 * body: { name, topics (lines or array), seconds, approvals, options: { dialect, platform, research, publish } }
 */
export function createSeries(body = {}) {
  const topics = parseTopics(body.topics);
  if (topics.length < 2) throw P.httpError(400, 'السلسلة محتاجة موضوعين على الأقل — موضوع في كل سطر');
  if (topics.length > MAX_TOPICS) throw P.httpError(400, `أقصى عدد في السلسلة ${MAX_TOPICS} موضوع`);
  const name = String(body.name || getSettings().seriesTag || 'سلسلة').replace(/\s+/g, ' ').trim().slice(0, 60) || 'سلسلة';
  const id = `s-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const settings = {
    seconds: body.seconds ?? 30, approvals: body.approvals || {},
    options: { dialect: body.options?.dialect, platform: body.options?.platform, research: body.options?.research, publish: body.options?.publish },
  };
  // create every project first: a bad length or setting fails the whole series before anything is queued
  const projects = [];
  let s;
  try {
    topics.forEach((topic, i) => projects.push(P.createProject({
      topic, seconds: settings.seconds, approvals: settings.approvals, voiceMode: 'tts', options: settings.options,
      series: { id, name, index: i + 1, total: topics.length },
    })));
    s = { id, name, createdAt: new Date().toISOString(), settings, projectIds: projects.map((p) => p.id) };
    write(s); // the series record too: if it cannot be saved, no project is left without its series
  } catch (e) {
    for (const p of projects) P.deleteProject(p.id).catch(() => {});
    throw e;
  }
  enqueue(s);
  return publicSeries(s);
}

/** Puts the series' unfinished projects (not done, not waiting for approval, not already queued) in the queue. */
function enqueue(s) {
  let n = 0;
  for (const pid of s.projectIds) {
    const p = P.getProject(pid);
    if (!p || p.stages.render.status === 'done' || P.isRunning(pid)) continue;
    if (P.STAGES.some((k) => p.stages[k].status === 'review')) continue; // the user's turn, not the queue's
    if (queue.some((q) => q.projectId === pid) || current?.projectId === pid) continue;
    queue.push({ seriesId: s.id, projectId: pid }); n++;
  }
  pump();
  return n;
}

/** Resume: queue the series' projects that have not finished (a failed one is tried again). */
export function resumeSeries(id) {
  const s = read(id);
  if (!s) throw P.httpError(404, 'series not found');
  const queued = enqueue(s);
  return { ...publicSeries(s), queued };
}

/**
 * Stop: take the series' projects out of the queue, cancel the one running now, and cancel any YouTube upload a
 * project of the series still has running (an automatic publish starts after its pipeline, while the queue moves on).
 */
export async function stopSeries(id) {
  const s = read(id);
  if (!s) throw P.httpError(404, 'series not found');
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].seriesId === id) queue.splice(i, 1);
  // every project, not only the queue's current one: a project started outside the queue (an approved render
  // finishing its thumbnail) must not publish after the stop either; a cancel on an idle project changes nothing
  await Promise.all(s.projectIds.map((pid) => P.cancel(pid)));
  return publicSeries(s);
}

/**
 * A start the user asked for on a project of a series (run, approve, re-run): it goes to the FRONT of the queue —
 * next, ahead of the other topics — instead of running next to the series' current project.
 */
function startSeriesProject(pid) {
  const p = P.getProject(pid);
  if (!p?.series) return P.runPipeline(pid);
  if (P.isRunning(pid)) return false;
  // the render was just approved: nothing left to queue, only the finishing work (thumbnail, automatic publish)
  if (P.STAGES.every((k) => p.stages[k].status === 'done')) return P.runPipeline(pid);
  // still `current` but its pipeline ended (its thumbnail is being made): queue it — it runs right after
  const i = queue.findIndex((q) => q.projectId === pid);
  if (i >= 0) queue.splice(i, 1);
  queue.unshift({ seriesId: p.series.id, projectId: pid });
  pump();
  return true;
}
P.setStarter(startSeriesProject);

/** Runs the queue, one project at a time. */
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      current = queue.shift();
      const p = P.getProject(current.projectId);
      if (!p || p.stages.render.status === 'done') continue; // deleted, or finished by hand meanwhile
      try { await P.runAndWait(current.projectId); } catch {} // a failure stays on the project; the next one starts
    }
  } finally {
    current = null;
    pumping = false;
  }
}

/** A deleted project leaves its series (and the queue). */
export function forgetProject(pid) {
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].projectId === pid) queue.splice(i, 1);
  if (!fs.existsSync(DIR)) return;
  for (const f of fs.readdirSync(DIR)) {
    const s = read(f.replace(/\.json$/, ''));
    if (s?.projectIds.includes(pid)) { s.projectIds = s.projectIds.filter((x) => x !== pid); write(s); }
  }
}

/** Server shutdown: nothing more starts (the running project is stopped by the pipeline's own shutdown). */
export function shutdown() { queue.length = 0; }
