// Publishing platforms: what each API can do, and which adapter implements it.
// Capabilities come from the platforms' official API documentation (links in `docs`) and change over time, so a local
// file data/publish/capabilities.json can override any field per platform without touching the code, e.g.
//   { "youtube": { "limits": { "titleMax": 90 } } }
// Platforms with no registered adapter (`implemented: false`) are listed (the UI shows them) but no job can be created for them yet.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../settings.mjs';
import { log as slog } from '../logger.mjs';

// Media limits used by the compatibility checker (server/publish/compat.mjs), as documented by each platform when this
// was written. They could NOT be re-checked against the live documentation pages from the build environment (the docs
// hosts were unreachable), so treat them as defaults: any of them can be corrected in data/publish/capabilities.json.
//   containers: ffprobe-derived (mp4/mov/webm/…) · videoCodecs/audioCodecs: ffprobe codec names · maxBytes · minSec/maxSec
//   aspect: { preferred: 'W:H', required: true|false, min, max } (min/max as width/height) · resolution: { minShort, maxLong, recommended }
//   fps: { min, max } · audio: 'recommended' | 'optional' · thumbnail: { formats, maxBytes, minWidth, recommended }
const MEDIA = {
  youtube: {
    containers: ['mp4', 'mov', 'webm', 'mkv', 'avi', 'flv', '3gp'], videoCodecs: ['h264', 'hevc', 'vp8', 'vp9', 'av1', 'mpeg4', 'prores'],
    maxBytes: 256 * 1024 ** 3, minSec: null, maxSec: null, aspect: { preferred: null }, audio: 'optional',
    thumbnail: { formats: ['jpeg', 'png'], maxBytes: 2 * 1024 ** 2, minWidth: 640, recommended: '1280x720' },
  },
  tiktok: {
    containers: ['mp4', 'webm', 'mov'], videoCodecs: ['h264', 'hevc', 'vp8', 'vp9'],
    maxBytes: 4 * 1024 ** 3, minSec: null, maxSec: 600, // the account's own limit comes from creator_info/query (up to 10 min)
    aspect: { preferred: '9:16' }, resolution: { minShort: 360, maxLong: 4096, recommended: '1080x1920' }, fps: { min: 23, max: 60 }, audio: 'recommended',
  },
  facebook: { // Reels
    containers: ['mp4', 'mov'], videoCodecs: ['h264', 'hevc'],
    maxBytes: null, minSec: 3, maxSec: 90, aspect: { preferred: '9:16', required: true },
    resolution: { minShort: 540, recommended: '1080x1920' }, fps: { min: 24, max: 60 }, audio: 'recommended',
  },
  instagram: { // Reels
    containers: ['mp4', 'mov'], videoCodecs: ['h264', 'hevc'], audioCodecs: ['aac'],
    maxBytes: 300 * 1024 ** 2, minSec: 3, maxSec: 900, aspect: { preferred: '9:16', min: 0.01, max: 10 },
    resolution: { maxLong: 1920, recommended: '1080x1920' }, fps: { min: 23, max: 60 }, audio: 'recommended',
    thumbnail: { formats: ['jpeg'], maxBytes: 8 * 1024 ** 2, minWidth: 0, recommended: '1080x1920' },
  },
};

const BASE = {
  youtube: {
    name: 'YouTube', accountKind: 'channel',
    formats: ['mp4', 'mov', 'webm'], videoCodecs: ['h264', 'hevc', 'vp9', 'av1'],
    aspects: 'any', durationMaxSec: null, // long uploads need a verified account; checked by YouTube, not here
    shorts: { maxSec: 180, maxAspect: 1 }, // Shorts: up to 3 min, square or vertical
    limits: { titleMax: 100, descriptionMaxBytes: 5000, tagsTotalMax: 500 }, // the description limit is in UTF-8 bytes
    privacy: ['private', 'unlisted', 'public'],
    scheduling: 'queue', // Reel Studio's queue starts the upload at the scheduled time
    upload: 'resumable', statusPolling: false,
    metadata: ['title', 'description', 'tags', 'categoryId', 'language', 'privacy', 'madeForKids', 'playlistId', 'thumbnail'],
    docs: 'https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol',
    requirements: ['Uploads from an unverified Google Cloud project stay Private until it passes the YouTube API audit.', 'API quota depends on the Google Cloud project (Cloud Console → Quotas).'],
  },
  tiktok: {
    name: 'TikTok', accountKind: 'user',
    formats: ['mp4', 'webm', 'mov'], videoCodecs: ['h264', 'hevc', 'vp8', 'vp9'],
    aspects: 'any', durationMaxSec: null, // the real limit comes from creator_info/query per account
    limits: { titleMax: 2200 },
    privacy: ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'],
    scheduling: 'queue', upload: 'chunked (FILE_UPLOAD)', statusPolling: true,
    metadata: ['title', 'privacy', 'disableComment', 'disableDuet', 'disableStitch', 'coverTimestampMs'],
    docs: 'https://developers.tiktok.com/doc/content-posting-api-get-started',
    requirements: ['Apps that have not passed TikTok\'s audit can only post as SELF_ONLY (private).'],
  },
  facebook: {
    name: 'Facebook Pages', accountKind: 'page',
    formats: ['mp4', 'mov'], videoCodecs: ['h264', 'hevc'],
    aspects: 'any', durationMaxSec: null, reels: { minSec: 3, maxSec: 90, aspect: '9:16' },
    limits: { titleMax: 255, descriptionMax: 63206 },
    privacy: [], scheduling: 'native', upload: 'resumable (rupload)', statusPolling: true,
    metadata: ['title', 'description', 'thumbnail', 'scheduledAt'],
    docs: 'https://developers.facebook.com/docs/video-api/guides/reels-publishing',
    requirements: ['Pages only (not personal profiles).', 'Needs pages_manage_posts and App Review for production.'],
  },
  instagram: {
    name: 'Instagram', accountKind: 'professional',
    formats: ['mp4', 'mov'], videoCodecs: ['h264', 'hevc'],
    aspects: ['9:16', '4:5', '1:1'], durationMaxSec: 900, reels: { minSec: 3, maxSec: 900 },
    limits: { captionMax: 2200, hashtagsMax: 30 },
    privacy: [], scheduling: 'queue', upload: 'resumable container (rupload)', statusPolling: true,
    metadata: ['caption', 'coverUrl', 'thumbOffsetMs', 'shareToFeed'],
    docs: 'https://developers.facebook.com/docs/instagram-platform/content-publishing',
    requirements: ['Professional accounts linked to a Facebook Page (Facebook Login).', 'Publishing is rate limited per account (content_publishing_limit).'],
  },
};

const CAPS_FILE = () => path.join(DATA_DIR, 'publish', 'capabilities.json');
const adapters = new Map(); // platform → adapter

const kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
/**
 * Merges a local override into the built-in value. A field may only be replaced by a value of the same kind (a limit
 * that is null by default may become a number; a number never becomes null), so a bad override can never break a
 * platform; it is logged and ignored.
 */
function merge(base, over, where = '') {
  if (over === undefined) return base;
  const kb = kind(base), ko = kind(over);
  if (kb === 'object' && ko === 'object') {
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v, `${where}.${k}`);
    return out;
  }
  if (ko === 'number' && where.includes('.limits.') && !(over > 0)) { slog('warn', `publish/capabilities.json: ${where.slice(1)} ignored (a limit must be a positive number)`); return base; }
  if (base === undefined || kb === ko || (kb === 'null' && ['number', 'string'].includes(ko))) { // a null default may get a value; a value never becomes null
    if (ko === 'array' && kb === 'array' && over.some((x) => kind(x) !== kind(base[0] ?? x))) { slog('warn', `publish/capabilities.json: ${where.slice(1)} ignored (wrong item type)`); return base; }
    return over;
  }
  slog('warn', `publish/capabilities.json: ${where.slice(1)} ignored (expected ${kb}, got ${ko})`);
  return base;
}
function overrides() {
  let o;
  try { o = JSON.parse(fs.readFileSync(CAPS_FILE(), 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') slog('warn', 'publish/capabilities.json ignored', { err: e.message }); return {}; }
  if (kind(o) !== 'object') { slog('warn', 'publish/capabilities.json ignored (the root must be an object of platforms)'); return {}; }
  for (const [k, v] of Object.entries(o)) if (kind(v) !== 'object') { slog('warn', `publish/capabilities.json: ${k} ignored (must be an object)`); delete o[k]; }
  return o;
}

/** Capabilities of every known platform (with local overrides). */
export function capabilities() {
  const o = overrides(), out = {};
  for (const id of new Set([...Object.keys(BASE), ...adapters.keys()])) {
    const base = BASE[id] || adapters.get(id)?.capabilities || { name: id };
    out[id] = { ...merge({ media: MEDIA[id] || {}, ...base }, o[id], `.${id}`), id, implemented: adapters.has(id) };
  }
  return out;
}
export const capabilitiesOf = (id) => capabilities()[id] || null;

/**
 * Adapter interface:
 *   id, status() → { configured, linked, account: { id, name } | null }
 *   prepare(project, overrides, settings) → metadata
 *   validate(job, media) → { errors: [], warnings: [] }
 *   upload(job, ctx) → { remoteId, url, privacy, warnings? }   ctx: { file, signal, onProgress, session: { get, set, clear }, log }
 */
export function registerAdapter(adapter) { adapters.set(adapter.id, adapter); }
export function unregisterAdapter(id) { adapters.delete(id); }
export const getAdapter = (id) => adapters.get(id) || null;
export const platformIds = () => Object.keys(capabilities());
