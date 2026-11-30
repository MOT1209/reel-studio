// Channel-style references: videos the user owns (or has permission to analyze) kept in data/styles/refs/<id>/.
// They are study material only — never added to the media library and never placed in a rendered video.
// Uploads stream to disk, are checked by magic bytes and probed with ffprobe (same rules as the media library).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, writeFileAtomic } from '../settings.mjs';
import { run, FFMPEG, FFPROBE } from '../proc.mjs';

export const REFS_DIR = path.join(DATA_DIR, 'styles', 'refs');
const ID = /^[a-f0-9]{12}$/;
export const validRefId = (id) => ID.test(String(id || ''));
const err = (status, message) => Object.assign(new Error(message), { status });
/** Upload limit for one reference (MB): RS_MAX_REF_MB, integer 1–4000, default 2000. */
export const REF_LIMIT = (() => { const v = Number(process.env.RS_MAX_REF_MB); return (Number.isInteger(v) && v >= 1 && v <= 4000 ? v : 2000) * 1024 * 1024; })();
export const RIGHTS = ['own', 'permitted'];
export const REF_FORMATS = 'mp4 · mov · m4v · webm · mkv · avi';

/** Video container sniffing from the first bytes → extension, or null. */
export function sniffVideo(b) {
  const s = (i, n) => b.subarray(i, i + n).toString('latin1');
  if (s(4, 4) === 'ftyp') return s(8, 2) === 'qt' ? 'mov' : 'mp4';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'mkv'; // EBML: webm or mkv (ffprobe tells)
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'AVI ') return 'avi';
  return null;
}

/** ffprobe → the facts the analyzer needs. Throws a 415 when the file has no readable video stream. */
export async function probeVideo(file) {
  let j;
  try {
    const { out } = await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate:stream_tags=rotate:stream_side_data=rotation', '-of', 'json', file]);
    j = JSON.parse(out || '{}');
  } catch { throw err(415, 'ffprobe مش قادر يقرأ الملف — ممكن يكون بايظ أو مش فيديو'); }
  const v = (j.streams || []).find((x) => x.codec_type === 'video' && x.width > 0);
  const a = (j.streams || []).find((x) => x.codec_type === 'audio');
  if (!v) throw err(415, 'الملف مفيهوش فيديو يتقري');
  const d = parseFloat(j.format?.duration);
  if (!(d > 0.5)) throw err(415, 'الفيديو أقصر من نص ثانية أو مدته مش معروفة');
  const rate = (r) => { const [n, k] = String(r || '').split('/').map(Number); return n > 0 && k > 0 ? n / k : null; };
  const fps = rate(v.avg_frame_rate) || rate(v.r_frame_rate) || 30;
  const rot = Math.abs(Number(v.tags?.rotate ?? v.side_data_list?.find((s) => s.rotation != null)?.rotation ?? 0)) % 180 === 90;
  return {
    width: rot ? v.height : v.width, height: rot ? v.width : v.height, fps: +Math.min(240, fps).toFixed(3), duration: +d.toFixed(3),
    vcodec: v.codec_name || null, hasAudio: !!a, acodec: a?.codec_name || null, container: String(j.format?.format_name || '').split(',')[0] || null,
  };
}

const metaPath = (id) => path.join(REFS_DIR, id, 'meta.json');
export const refDir = (id) => path.join(REFS_DIR, id);
export function getRef(id) {
  if (!validRefId(id)) return null;
  try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')); } catch { return null; }
}
export const refFile = (r) => path.join(REFS_DIR, r.id, r.file);
export function saveRef(r) { writeFileAtomic(metaPath(r.id), JSON.stringify(r, null, 1)); return r; }

/** Streams a request body to a temp file inside the refs folder (same volume → the final move is a rename). */
const uploadHashes = new Map(); // temp upload → SHA-256 of its content (computed while it streams in)
export function streamRefToTemp(req, limit = REF_LIMIT) {
  fs.mkdirSync(REFS_DIR, { recursive: true });
  const tmp = path.join(REFS_DIR, `.upload-${crypto.randomBytes(6).toString('hex')}`);
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp, { mode: 0o600 });
    const hash = crypto.createHash('sha256');
    let size = 0, failed = false;
    // the temp file is removed once its descriptor is closed (destroy() does not wait); never throws from a handler
    const fail = (e) => {
      if (failed) return; failed = true;
      req.unpipe(out); req.pause();
      const cleanup = () => { try { fs.rmSync(tmp, { force: true }); } catch { /* removed at the next start-up */ } reject(e); };
      if (out.closed) cleanup(); else { out.once('close', cleanup); out.destroy(); }
    };
    req.on('data', (c) => { size += c.length; hash.update(c); if (size > limit) fail(err(413, `الفيديو أكبر من ${Math.round(limit / 1048576)}MB`)); });
    req.on('error', fail);
    // a client that goes away mid-upload: the partial file is removed now, not at the next start-up
    req.on('close', () => { if (!req.complete) fail(err(400, 'الرفع اتقطع قبل ما يخلص')); });
    out.on('error', fail);
    out.on('finish', () => { if (failed) return; if (!size) return fail(err(400, 'ملف فاضي')); uploadHashes.set(tmp, hash.digest('hex')); resolve(tmp); });
    req.pipe(out);
  });
}

/**
 * Adds an uploaded file as a reference. rights must be 'own' or 'permitted' — the uploader states that the video is
 * theirs or that they may analyze it; nothing is ever downloaded from a URL.
 */
export async function addRef(tmpFile, { name, rights, notes = '' }) {
  try {
    if (!RIGHTS.includes(rights)) throw err(400, 'لازم تأكد إن الفيديو بتاعك أو معاك إذن تحلله');
    const fd = fs.openSync(tmpFile, 'r'); const head = Buffer.alloc(16); fs.readSync(fd, head, 0, 16, 0); fs.closeSync(fd);
    const ext = sniffVideo(head);
    if (!ext) throw err(415, `نوع الملف مش مدعوم كمرجع (${REF_FORMATS})`);
    const info = await probeVideo(tmpFile);
    const id = crypto.randomBytes(6).toString('hex');
    const dir = refDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const file = `video.${ext}`;
    fs.renameSync(tmpFile, path.join(dir, file));
    try {
      const st = fs.statSync(path.join(dir, file));
      let thumb = null;
      await run(FFMPEG, ['-hide_banner', '-y', '-ss', String(Math.min(2, info.duration * 0.3).toFixed(2)), '-i', path.join(dir, file), '-frames:v', '1', '-vf', 'scale=360:360:force_original_aspect_ratio=decrease', '-q:v', '4', path.join(dir, 'thumb.jpg')])
        .then(() => { thumb = 'thumb.jpg'; }).catch(() => {});
      const ref = {
        id, name: String(name || file).replace(/[\u0000-\u001f]/g, '').trim().slice(0, 120) || file, file, size: st.size, ...info, thumb,
        rights, notes: String(notes || '').slice(0, 300), createdAt: new Date().toISOString(),
        fingerprint: fingerprintStat(st), sha256: uploadHashes.get(tmpFile) || null, analysis: { status: 'none', progress: 0, error: null, key: null, at: null },
      };
      return saveRef(ref);
    } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  } finally { fs.rmSync(tmpFile, { force: true }); uploadHashes.delete(tmpFile); }
}

/** Size + mtime: cheap and enough to notice a replaced file (the analysis cache key adds the analyzer version). */
const fingerprintStat = (st) => `${st.size}-${Math.round(st.mtimeMs)}`;
export function currentFingerprint(r) {
  try { return fingerprintStat(fs.statSync(refFile(r))); } catch { return null; }
}

export function listRefs() {
  if (!fs.existsSync(REFS_DIR)) return [];
  return fs.readdirSync(REFS_DIR).filter((d) => ID.test(d)).map(getRef).filter(Boolean)
    .map((r) => ({ ...r, missing: !fs.existsSync(refFile(r)) }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function updateRef(id, patch = {}) {
  const r = getRef(id);
  if (!r) throw err(404, 'reference not found');
  if (typeof patch.name === 'string' && patch.name.trim()) r.name = patch.name.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 120);
  if (typeof patch.notes === 'string') r.notes = patch.notes.slice(0, 300);
  return saveRef(r);
}

export function deleteRef(id) {
  if (!getRef(id)) throw err(404, 'reference not found');
  fs.rmSync(refDir(id), { recursive: true, force: true });
}

/** On start-up: an analysis that was running when the server stopped is marked interrupted (it can be re-run). */
export function recoverInterrupted() {
  let n = 0;
  for (const r of listRefs()) {
    if (['queued', 'running'].includes(r.analysis?.status)) {
      delete r.missing;
      r.analysis = { ...r.analysis, status: 'interrupted', error: 'السيرفر وقف أثناء التحليل — شغّله تاني', progress: 0 };
      saveRef(r); n++;
    }
  }
  // temp uploads left by a crash
  if (fs.existsSync(REFS_DIR)) for (const f of fs.readdirSync(REFS_DIR)) if (f.startsWith('.upload-')) fs.rmSync(path.join(REFS_DIR, f), { force: true });
  return n;
}
