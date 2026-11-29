// YouTube adapter for the publishing queue. OAuth and the Data API calls live in server/youtube.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { youtubeStatus, uploadVideo, videoMetadata, descriptionLimit } from '../../youtube.mjs';
import { capabilitiesOf } from '../registry.mjs';

const caps = () => capabilitiesOf('youtube');
const THUMB_RE = /^[\w.-]{1,80}\.(jpe?g|png)$/i; // a file in the project folder, never a path

export default {
  id: 'youtube',
  /** account = the default channel; accounts = every linked channel (a job names the one it publishes to). */
  status() {
    const s = youtubeStatus();
    const acc = (c) => ({ id: c.id, name: c.title, thumbnail: c.thumbnail || '', default: !!c.default });
    return { configured: s.configured, linked: s.linked, account: s.channel ? acc({ ...s.channel, default: true }) : null, accounts: (s.channels || []).map(acc) };
  },
  /** Metadata from the project + the settings, then the user's overrides for this video. */
  prepare(project, o = {}) {
    const m = videoMetadata(project, o);
    if (!caps().privacy.includes(m.privacy)) m.privacy = 'private';
    return m;
  },
  validate(job, media = {}) {
    const m = job.metadata || {}, L = caps().limits, errors = [], warnings = [];
    if (!String(m.title || '').trim()) errors.push('العنوان فاضي');
    if (String(m.title || '').length > L.titleMax) errors.push(`العنوان أطول من ${L.titleMax} حرف`);
    if (/[<>]/.test(m.title || '')) errors.push('YouTube مش بيقبل < أو > في العنوان');
    const DMAX = descriptionLimit(); // the same limit the generated description is cut to
    if (Buffer.byteLength(String(m.description || '')) > DMAX) errors.push(`الوصف أطول من المسموح (${DMAX} بايت — الحرف العربي بياخد 2 بايت، يعني حوالي ${Math.floor(DMAX / 2)} حرف عربي)`);
    if (/[<>]/.test(m.description || '')) errors.push('YouTube مش بيقبل < أو > في الوصف');
    if ((m.tags || []).join(',').length > L.tagsTotalMax) errors.push(`التاجات مع بعض أطول من ${L.tagsTotalMax} حرف`);
    if (!caps().privacy.includes(m.privacy)) errors.push('الخصوصية لازم تكون private أو unlisted أو public');
    if (typeof m.madeForKids !== 'boolean') errors.push('حدد جمهور الفيديو: موجّه للأطفال ولا لأ (YouTube بيطلبه لكل فيديو) — من الإعدادات ← يوتيوب أو من خانة النشر');
    if (m.language && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(m.language)) errors.push('كود اللغة مش صالح (مثال: ar أو en)');
    if (m.playlistId && !/^[\w-]{2,64}$/.test(m.playlistId)) errors.push('رقم قائمة التشغيل مش صالح');
    if (m.thumbnail) {
      if (!THUMB_RE.test(m.thumbnail)) errors.push('الصورة المصغرة لازم تكون ملف JPG أو PNG من ملفات المشروع');
      else if (media.dir && !fs.existsSync(path.join(media.dir, m.thumbnail))) errors.push(`الصورة المصغرة «${m.thumbnail}» مش موجودة في المشروع`);
    }
    if (m.privacy !== 'private') warnings.push('لو مشروع Google Cloud بتاعك لسه ما عدّاش مراجعة YouTube API، الفيديو هيترفع Private مهما اخترت');
    if (m.shorts && !m.shorts.eligible && media.duration && media.duration <= 180) warnings.push(`مش هيتعلّم كـ Short: ${m.shorts.reasons.join('، ')}`);
    return { errors, warnings };
  },
  async upload(job, ctx) {
    const m = job.metadata;
    // an explicit thumbnail for this job, else the design chosen for the project when the upload starts
    const chosen = typeof ctx.thumbnail === 'string' ? { file: ctx.thumbnail } : ctx.thumbnail || null; // { file, gen }
    const pick = m.thumbnail || chosen?.file || '';
    const thumbnailFile = pick && THUMB_RE.test(pick) ? path.join(path.dirname(ctx.file), path.basename(pick)) : null;
    const r = await uploadVideo(ctx.file, { ...m, thumbnailFile }, { privacy: m.privacy, signal: ctx.signal, onProgress: ctx.onProgress, session: ctx.session, log: ctx.log, channelId: job.accountId });
    // the design's generation goes with the result, so a later regeneration is recognised even with the same file name
    const thumbnail = r.thumbnail ? { ...r.thumbnail, ...(!m.thumbnail && chosen?.gen ? { gen: chosen.gen } : {}) } : null;
    return { remoteId: r.videoId, url: r.url, privacy: r.privacy, warnings: r.warnings, thumbnail };
  },
  /** A saved upload session that already holds the video: the result to record instead of uploading again. */
  finished(session) {
    if (!session?.videoId) return null;
    return { remoteId: session.videoId, url: `https://youtu.be/${session.videoId}`, privacy: session.privacy || null };
  },
};
