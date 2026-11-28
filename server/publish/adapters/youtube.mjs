// YouTube adapter for the publishing queue. OAuth and the Data API calls live in server/youtube.mjs.
import { youtubeStatus, uploadVideo, videoMetadata } from '../../youtube.mjs';
import { capabilitiesOf } from '../registry.mjs';

const caps = () => capabilitiesOf('youtube');

export default {
  id: 'youtube',
  status() {
    const s = youtubeStatus();
    return { configured: s.configured, linked: s.linked, account: s.channel ? { id: s.channel.id, name: s.channel.title, thumbnail: s.channel.thumbnail || '' } : null };
  },
  /** Metadata from the project + the settings, then the user's overrides. */
  prepare(project, o = {}, settings) {
    const base = videoMetadata(project, o);
    const m = { ...base };
    if (typeof o.title === 'string' && o.title.trim()) m.title = o.title.trim();
    if (typeof o.description === 'string') m.description = o.description;
    if (Array.isArray(o.tags)) m.tags = o.tags.map((t) => String(t).trim()).filter(Boolean);
    else if (typeof o.tags === 'string') m.tags = o.tags.split(/[,،#\n]/).map((t) => t.trim()).filter(Boolean);
    if (o.categoryId) m.categoryId = String(o.categoryId);
    m.privacy = caps().privacy.includes(o.privacy) ? o.privacy : base.privacy || settings?.youtube?.privacy || 'private';
    return m;
  },
  validate(job) {
    const m = job.metadata || {}, L = caps().limits, errors = [], warnings = [];
    if (!String(m.title || '').trim()) errors.push('العنوان فاضي');
    if (String(m.title || '').length > L.titleMax) errors.push(`العنوان أطول من ${L.titleMax} حرف`);
    if (/[<>]/.test(m.title || '')) errors.push('YouTube مش بيقبل < أو > في العنوان');
    if (String(m.description || '').length > L.descriptionMax) errors.push(`الوصف أطول من ${L.descriptionMax} حرف`);
    if (/[<>]/.test(m.description || '')) errors.push('YouTube مش بيقبل < أو > في الوصف');
    if ((m.tags || []).join(',').length > L.tagsTotalMax) errors.push(`التاجات مع بعض أطول من ${L.tagsTotalMax} حرف`);
    if (!caps().privacy.includes(m.privacy)) errors.push('الخصوصية لازم تكون private أو unlisted أو public');
    return { errors, warnings };
  },
  async upload(job, ctx) {
    const m = job.metadata;
    const r = await uploadVideo(ctx.file, m, { privacy: m.privacy, signal: ctx.signal, onProgress: ctx.onProgress });
    return { remoteId: r.videoId, url: r.url, privacy: r.privacy };
  },
};
