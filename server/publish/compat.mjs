// Compatibility of a rendered video (and a thumbnail) with each publishing platform, from what ffprobe reads in the
// file itself — not from the project settings. The limits live in the registry (capabilities.<id>.media).
// Nothing here changes the video: a mismatch is reported; making a version for a platform is the user's choice.
import fs from 'node:fs';
import path from 'node:path';
import { run, FFPROBE } from '../proc.mjs';

const cache = new Map(); // file → { key, info }
const MB = 1024 * 1024;
const fmtMB = (b) => (b >= 1024 * MB ? `${(b / 1024 / MB).toFixed(1)} GB` : `${Math.round(b / MB)} MB`);
const ratioOf = (s) => { const m = /^(\d+):(\d+)$/.exec(s || ''); return m ? Number(m[1]) / Number(m[2]) : null; };

/** Container family from ffprobe's format name (+ the extension, since mp4 and mov share one demuxer). */
function containerOf(formatName, file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const f = String(formatName || '');
  if (/mov|mp4/.test(f)) return ext === 'mov' ? 'mov' : ext === '3gp' ? '3gp' : 'mp4';
  if (/matroska|webm/.test(f)) return ext === 'webm' ? 'webm' : 'mkv';
  if (/^avi/.test(f)) return 'avi';
  if (/flv/.test(f)) return 'flv';
  if (/image2|jpeg_pipe|mjpeg/.test(f)) return 'jpeg';
  if (/png/.test(f)) return 'png';
  return f.split(',')[0] || ext || 'unknown';
}
const fpsOf = (r) => { const m = /^(\d+)\/(\d+)$/.exec(r || ''); return m && Number(m[2]) ? Number(m[1]) / Number(m[2]) : null; };

/** What the file really is. Cached by path + size + mtime. */
export async function probeMedia(file, { signal } = {}) {
  const st = fs.statSync(file);
  const key = `${st.size}|${st.mtimeMs}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.info;
  const { out } = await run(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { signal });
  const j = JSON.parse(out);
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  // a phone video stored landscape with a 90° rotation is shown portrait
  const rot = Math.abs(Number(v?.tags?.rotate) || Number((v?.side_data_list || []).find((d) => d.rotation != null)?.rotation) || 0) % 180;
  const w = Number(v?.width) || null, h = Number(v?.height) || null;
  const info = {
    container: containerOf(j.format?.format_name, file), videoCodec: v?.codec_name || null, audioCodec: a?.codec_name || null, hasAudio: !!a,
    width: rot === 90 ? h : w, height: rot === 90 ? w : h, duration: Number(j.format?.duration) || Number(v?.duration) || null,
    size: st.size, fps: fpsOf(v?.avg_frame_rate) || fpsOf(v?.r_frame_rate), bitrate: Number(j.format?.bit_rate) || null, probed: true,
  };
  cache.set(file, { key, info });
  return info;
}
export const cachedProbe = (file) => {
  try { const st = fs.statSync(file); const hit = cache.get(file); return hit?.key === `${st.size}|${st.mtimeMs}` ? hit.info : null; } catch { return null; }
};

/**
 * Checks one video against one platform → [{ level: 'error'|'warning'|'info', code, message }].
 * error = the platform would refuse it; warning = it uploads but may look wrong or be pushed less; info = good to know.
 */
export function checkMedia(media, caps) {
  const L = caps?.media || {}, name = caps?.name || caps?.id || '';
  const out = [];
  const add = (level, code, message) => out.push({ level, code, message: `${name}: ${message}` });
  if (!media) return out;
  if (L.containers && media.container && !L.containers.includes(media.container)) add('error', 'format', `صيغة الملف ${media.container.toUpperCase()} مش مدعومة (المدعوم: ${L.containers.join(' / ').toUpperCase()})`);
  if (L.videoCodecs && media.videoCodec && !L.videoCodecs.includes(media.videoCodec)) add('error', 'codec', `ترميز الفيديو ${media.videoCodec} مش مدعوم (المدعوم: ${L.videoCodecs.join(' / ')})`);
  if (media.probed && !media.videoCodec) add('error', 'no_video', 'الملف مافيهوش فيديو');
  if (L.audioCodecs && media.audioCodec && !L.audioCodecs.includes(media.audioCodec)) add('error', 'audio_codec', `ترميز الصوت ${media.audioCodec} مش مدعوم (المطلوب ${L.audioCodecs.join(' / ').toUpperCase()})`);
  if (L.maxBytes && media.size > L.maxBytes) add('error', 'size', `حجم الملف ${fmtMB(media.size)} أكبر من الحد (${fmtMB(L.maxBytes)})`);
  const d = media.duration;
  if (d > 0 && L.maxSec && d > L.maxSec + 0.05) add('error', 'too_long', `مدة الفيديو ${Math.round(d)} ث أطول من الحد (${L.maxSec} ث)`);
  if (d > 0 && L.minSec && d < L.minSec - 0.05) add('error', 'too_short', `مدة الفيديو ${d.toFixed(1)} ث أقصر من الحد الأدنى (${L.minSec} ث)`);
  if (media.width > 0 && media.height > 0) {
    const r = media.width / media.height;
    const A = L.aspect || {};
    if (A.min && r < A.min || A.max && r > A.max) add('error', 'aspect', `نسبة العرض للطول ${media.width}×${media.height} خارج المسموح`);
    const pref = ratioOf(A.preferred);
    if (pref && Math.abs(r - pref) / pref > 0.03) {
      const kind = r > 1.05 ? 'عرضي' : r < 0.95 ? 'طولي' : 'مربع';
      add(A.required ? 'error' : 'warning', 'aspect_mismatch', `الفيديو ${kind} (${media.width}×${media.height}) — المنصة دي ${A.required ? 'محتاجة' : 'بتفضّل'} ${A.preferred}${r > 1.05 ? '، وهيظهر صغير بشرايط سودا أو هيتقص' : ''}`);
    }
    const R = L.resolution || {};
    const short = Math.min(media.width, media.height), long = Math.max(media.width, media.height);
    if (R.minShort && short < R.minShort) add('warning', 'low_res', `الدقة ${media.width}×${media.height} أقل من المسموح (${R.minShort}p على الأقل)${R.recommended ? ` — الموصى به ${R.recommended}` : ''}`);
    if (R.maxLong && long > R.maxLong) add('warning', 'high_res', `الدقة ${media.width}×${media.height} أعلى من ${R.maxLong} — المنصة هتصغّرها`);
  }
  if (L.fps && media.fps && (media.fps < L.fps.min - 0.5 || media.fps > L.fps.max + 0.5)) add('warning', 'fps', `معدل الفريمات ${Math.round(media.fps)} fps خارج المدى (${L.fps.min}–${L.fps.max})`);
  if (media.probed && !media.hasAudio && L.audio === 'recommended') add('warning', 'no_audio', 'الفيديو مافيهوش صوت — المنصة دي بتعتمد على الصوت وممكن توصله لناس أقل');
  if (caps?.shorts && d > 0 && media.width > 0) {
    const ok = d <= caps.shorts.maxSec && media.width / media.height <= caps.shorts.maxAspect;
    add('info', ok ? 'shorts' : 'not_shorts', ok ? 'هيتعرض كـ Short' : `مش هيتعرض كـ Short (${d > caps.shorts.maxSec ? `أطول من ${caps.shorts.maxSec} ث` : 'لازم طولي أو مربع'})`);
  }
  return out;
}

/** Thumbnail / cover image checks from an already probed image → same shape as checkMedia. */
export function thumbnailIssues(info, size, caps) {
  const T = caps?.media?.thumbnail, name = caps?.name || caps?.id || '';
  if (!T || !info) return [];
  const out = [];
  const add = (level, code, message) => out.push({ level, code, message: `${name}: ${message}` });
  if (T.maxBytes && size > T.maxBytes) add('error', 'thumb_size', `الصورة المصغرة ${fmtMB(size)} أكبر من ${fmtMB(T.maxBytes)}`);
  const fmt = info.videoCodec === 'mjpeg' ? 'jpeg' : info.videoCodec;
  if (T.formats && !T.formats.includes(fmt)) add('error', 'thumb_format', `الصورة المصغرة لازم تكون ${T.formats.join(' أو ').toUpperCase()}`);
  if (T.minWidth && info.width && info.width < T.minWidth) add('error', 'thumb_dims', `الصورة المصغرة عرضها ${info.width}px — أقل من ${T.minWidth}px`);
  else if (T.recommended && info.width && info.height) {
    const [rw, rh] = T.recommended.split('x').map(Number);
    if (Math.abs(info.width / info.height - rw / rh) > 0.05) add('warning', 'thumb_aspect', `مقاس الصورة المصغرة ${info.width}×${info.height} — الموصى به ${T.recommended}`);
  }
  return out;
}
/** Same, reading the file. */
export async function checkThumbnail(file, caps, { signal } = {}) {
  const name = caps?.name || caps?.id || '';
  if (!caps?.media?.thumbnail || !file) return [];
  let st;
  try { st = fs.statSync(file); } catch { return [{ level: 'error', code: 'thumb_missing', message: `${name}: الصورة المصغرة مش موجودة` }]; }
  try { return thumbnailIssues(await probeMedia(file, { signal }), st.size, caps); }
  catch { return [{ level: 'error', code: 'thumb_unreadable', message: `${name}: الصورة المصغرة مش صورة سليمة` }]; }
}

/** Splits a list of issues into the job's shape. */
export function summarize(issues) {
  return {
    errors: issues.filter((x) => x.level === 'error').map((x) => x.message),
    warnings: issues.filter((x) => x.level === 'warning').map((x) => x.message),
    info: issues.filter((x) => x.level === 'info').map((x) => x.message),
  };
}
