// YouTube publishing: OAuth 2.0 (loopback redirect + PKCE) and resumable uploads (YouTube Data API v3).
// Tokens (one set per linked channel) live only in data/youtube-token.json and never reach the browser.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, getSettings, writeFileAtomic } from './settings.mjs';
import { addSecret } from './logger.mjs';
import { seal, open as unseal } from './vault.mjs';
import { capabilitiesOf } from './publish/registry.mjs';

const URLS = () => ({
  auth: process.env.YT_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  token: process.env.YT_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  revoke: process.env.YT_REVOKE_URL || 'https://oauth2.googleapis.com/revoke',
  api: process.env.YT_API_URL || 'https://www.googleapis.com/youtube/v3',
  upload: process.env.YT_UPLOAD_URL || 'https://www.googleapis.com/upload/youtube/v3',
});
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];
// adding a video to a playlist (playlistItems.insert) needs the wider "manage your YouTube account" scope; it is asked
// for only when the user wants playlists (a Playlist ID in the settings, or the link started with ?playlists=1)
const PLAYLIST_SCOPE = 'https://www.googleapis.com/auth/youtube';
const canPlaylist = (scope) => String(scope || '').split(/\s+/).some((x) => x === PLAYLIST_SCOPE || x === 'https://www.googleapis.com/auth/youtube.force-ssl');
const TOKEN_FILE = path.join(DATA_DIR, 'youtube-token.json');
const pending = new Map(); // state → { verifier, redirectUri, at }

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const TOKEN_KEYS = ['refresh_token', 'access_token'];
const LEGACY_ID = '_legacy'; // a single-channel token from before multi-channel support, whose channel id is unknown

// ---- linked channels ------------------------------------------------------------------
// data/youtube-token.json: { v: 2, default: <channel id>, accounts: { <channel id>: { refresh_token, access_token,
// expiry, scope, channel: { id, title, thumbnail } } } }, each token sealed by the vault. The older single-token layout
// ({ refresh_token, …, channel }) is read as one account and rewritten in the new layout on the next change.
function readStore() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { return { default: null, accounts: {} }; }
  const accounts = Object.create(null); // no inherited names: "constructor" or "__proto__" is never a linked channel
  const entries = raw?.v === 2 ? Object.entries(raw.accounts || {}) : raw?.refresh_token ? [[raw.channel?.id || LEGACY_ID, raw]] : [];
  for (const [id, t0] of entries) {
    const t = { ...t0 };
    for (const k of TOKEN_KEYS) if (t[k]) t[k] = unseal(DATA_DIR, t[k], `youtube ${k}`) || undefined;
    if (!t.refresh_token) continue; // unreadable (tampered / other machine): treated as not linked
    addSecret(t.refresh_token); addSecret(t.access_token);
    accounts[id] = t;
  }
  const def = raw?.v === 2 ? raw.default : Object.keys(accounts)[0];
  return { default: accounts[def] ? def : Object.keys(accounts)[0] || null, accounts };
}
function writeStore(store) {
  const accounts = {};
  for (const [id, t] of Object.entries(store.accounts)) {
    addSecret(t.refresh_token); addSecret(t.access_token); // never logged
    const out = { ...t };
    for (const k of TOKEN_KEYS) if (out[k]) out[k] = seal(DATA_DIR, out[k]); // encrypted at rest
    accounts[id] = out;
  }
  if (!Object.keys(accounts).length) { fs.rmSync(TOKEN_FILE, { force: true }); return; }
  const def = accounts[store.default] ? store.default : Object.keys(accounts)[0];
  writeFileAtomic(TOKEN_FILE, JSON.stringify({ v: 2, default: def, accounts }, null, 1), { mode: 0o600 });
}
const channelOf = (id, t) => ({ id: t.channel?.id || id, title: t.channel?.title || (id === LEGACY_ID ? 'قناتك' : id), thumbnail: t.channel?.thumbnail || '' });
/** The account for a channel id (the default one when none is given). */
function accountFor(store, channelId) {
  const id = channelId || store.default;
  return id && Object.hasOwn(store.accounts, id) ? { id, t: store.accounts[id] } : null;
}

function creds() {
  const { clientId, clientSecret } = getSettings().youtube;
  if (!clientId || !clientSecret) throw Object.assign(new Error('حط Client ID و Client secret في الإعدادات ← يوتيوب الأول'), { status: 400 });
  return { clientId, clientSecret };
}

/** Public status for the UI (no tokens): every linked channel, and the default one as `channel` (older callers). */
export function youtubeStatus() {
  const store = readStore();
  const { clientId, clientSecret } = getSettings().youtube;
  const channels = Object.entries(store.accounts).map(([id, t]) => ({ ...channelOf(id, t), default: id === store.default, playlists: canPlaylist(t.scope) }));
  const def = channels.find((c) => c.default) || null;
  return { configured: !!(clientId && clientSecret), linked: channels.length > 0, channel: def ? { id: def.id, title: def.title, thumbnail: def.thumbnail } : null, channels };
}

/** Step 1: URL of Google's consent screen. redirectUri must be this server's /oauth/youtube/callback. */
export function startAuth(redirectUri, { playlists = false } = {}) {
  const { clientId } = creds();
  for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60e3) pending.delete(k);
  const state = b64url(crypto.randomBytes(18));
  const verifier = b64url(crypto.randomBytes(48));
  pending.set(state, { verifier, redirectUri, at: Date.now() });
  const q = new URLSearchParams({
    // select_account: linking "another channel" lets the user pick another Google account or brand account
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: [...SCOPES, ...(playlists || getSettings().youtube.playlistId ? [PLAYLIST_SCOPE] : [])].join(' '),
    access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'true', state,
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  });
  return `${URLS().auth}?${q}`;
}

/** Step 2: exchange the code, read the channel, store its tokens. Linking a channel again replaces its tokens. */
export async function finishAuth({ code, state, error }) {
  if (error) throw new Error(`Google رفض الربط: ${error}`);
  const p = pending.get(state);
  if (!p) throw new Error('رابط الربط انتهى أو مش صحيح — ابدأ الربط تاني من الإعدادات');
  pending.delete(state);
  const { clientId, clientSecret } = creds();
  const res = await fetch(URLS().token, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: p.redirectUri, grant_type: 'authorization_code', code_verifier: p.verifier }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`token exchange failed: ${j.error_description || j.error || res.status}`);
  addSecret(j.access_token); addSecret(j.refresh_token);
  const channel = await fetchChannel(j.access_token);
  const store = readStore();
  const old = store.accounts[channel.id] || (store.accounts[LEGACY_ID] && Object.keys(store.accounts).length === 1 ? store.accounts[LEGACY_ID] : null);
  // linkGen identifies this link: a refresh started before a relink must not touch it, even when Google reuses the
  // same refresh token for the new link
  const tok = { refresh_token: j.refresh_token || old?.refresh_token, access_token: j.access_token, expiry: Date.now() + (j.expires_in || 3600) * 1000 - 60e3, scope: j.scope, channel, linkedAt: new Date().toISOString(), linkGen: crypto.randomBytes(8).toString('hex') };
  if (!tok.refresh_token) throw new Error('Google ما رجّعش refresh token — شيل صلاحية التطبيق من حسابك وجرب تاني');
  if (store.accounts[LEGACY_ID] && old === store.accounts[LEGACY_ID]) delete store.accounts[LEGACY_ID]; // the old token now has a channel id
  store.accounts[channel.id] = tok;
  if (!store.default || !store.accounts[store.default]) store.default = channel.id;
  writeStore(store);
  return channel;
}

async function fetchChannel(accessToken) {
  const res = await fetch(`${URLS().api}/channels?part=snippet&mine=true`, { headers: { Authorization: `Bearer ${accessToken}` } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`YouTube channels: ${j.error?.message || res.status}`);
  const c = j.items?.[0];
  if (!c) throw new Error('الحساب ده مالوش قناة يوتيوب');
  return { id: c.id, title: c.snippet?.title, thumbnail: c.snippet?.thumbnails?.default?.url || '' };
}

/** Same link: same link generation (older links without one: same refresh token). */
const sameLink = (cur, t) => !!cur && (cur.linkGen || t.linkGen ? cur.linkGen === t.linkGen : cur.refresh_token === t.refresh_token);

/** A valid access token for a channel (the default one if none). force=true skips the cached one (after a 401). */
async function accessToken({ force = false, channelId = null, signal } = {}) {
  const store = readStore();
  const acc = accountFor(store, channelId);
  if (!acc) {
    throw Object.assign(new Error(channelId && Object.keys(store.accounts).length ? 'القناة دي مش مربوطة (أو اتفك ربطها) — اربطها من الإعدادات ← يوتيوب' : 'القناة مش مربوطة — اربطها من الإعدادات ← يوتيوب'), { status: 409, code: 'auth' });
  }
  const t = acc.t;
  if (!force && t.access_token && Date.now() < t.expiry) return t.access_token;
  const { clientId, clientSecret } = creds();
  let res;
  try {
    res = await fetch(URLS().token, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: t.refresh_token, grant_type: 'refresh_token' }),
    });
  } catch (e) {
    if (isAbort(e, signal)) throw e; // a cancelled job stops here, not after the refresh
    throw Object.assign(new Error(`مش قادر أوصل لـ Google لتجديد الصلاحية: ${e.message}`), { code: 'network', retryable: true });
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    // any refusal belongs to the link this request used: if the channel was relinked meanwhile, use the new link
    const s2 = readStore();
    if (s2.accounts[acc.id] && !sameLink(s2.accounts[acc.id], t)) return accessToken({ force: false, channelId: acc.id, signal });
    // revoked or expired consent: only this channel is unlinked; the queue waits for it to be linked again
    if (j.error === 'invalid_grant') {
      if (!s2.accounts[acc.id]) throw Object.assign(new Error('القناة دي اتفك ربطها — اربطها تاني من الإعدادات ← يوتيوب'), { code: 'auth' });
      delete s2.accounts[acc.id]; writeStore(s2);
      throw Object.assign(new Error(`صلاحية الربط بقناة «${channelOf(acc.id, t).title}» انتهت أو اتسحبت — اربط القناة تاني`), { code: 'auth' });
    }
    // 429 / 5xx: Google is busy, the link is fine — retried later (with its Retry-After), never "relink the channel"
    if (transientStatus(res.status)) throw Object.assign(new Error(`Google مش متاح مؤقتًا لتجديد الصلاحية (${res.status})`), { code: 'server', retryable: true, retryAfterMs: retryAfter(res) });
    throw Object.assign(new Error(`token refresh failed: ${j.error_description || j.error || res.status}`), { code: 'auth', retryable: false });
  }
  addSecret(j.access_token);
  const s2 = readStore();
  // a channel relinked while this refresh was in flight keeps its new tokens, and the caller gets the new link's
  // token (this response belongs to the old link)
  if (!sameLink(s2.accounts[acc.id], t)) return accessToken({ force: false, channelId: acc.id, signal });
  s2.accounts[acc.id].access_token = j.access_token; s2.accounts[acc.id].expiry = Date.now() + (j.expires_in || 3600) * 1000 - 60e3; writeStore(s2);
  return j.access_token;
}

/** Unlinks one channel, or every channel when none is given. The refresh token is revoked at Google. */
export async function unlinkYoutube(channelId = null) {
  const store = readStore();
  const ids = channelId ? [channelId] : Object.keys(store.accounts);
  if (channelId && !Object.hasOwn(store.accounts, channelId)) throw Object.assign(new Error('القناة دي مش مربوطة'), { status: 404 });
  const grants = ids.map((id) => store.accounts[id]?.refresh_token).filter(Boolean);
  for (const id of ids) delete store.accounts[id];
  writeStore(store); // saved before any network wait, so a channel linked meanwhile is not overwritten
  // the same grant can back two entries (re-linked under another id): revoke only when nothing else uses it
  // read the store again right before each revoke: a channel linked during an earlier revoke may use the grant now
  for (const rt of new Set(grants)) {
    const inUse = Object.values(readStore().accounts).some((t) => t.refresh_token === rt);
    if (!inUse) await fetch(`${URLS().revoke}?token=${encodeURIComponent(rt)}`, { method: 'POST' }).catch(() => {});
  }
}

/** The channel used when a publish does not name one. */
export function setDefaultChannel(channelId) {
  const store = readStore();
  if (!Object.hasOwn(store.accounts, channelId)) throw Object.assign(new Error('القناة دي مش مربوطة'), { status: 404 });
  store.default = channelId;
  writeStore(store);
  return youtubeStatus();
}

// ---- metadata -----------------------------------------------------------------------
const LIMITS = { title: 100, descriptionBytes: 5000 }; // YouTube counts the description in UTF-8 bytes (an Arabic letter = 2)
/** The longest prefix of `s` that fits in `max` UTF-8 bytes, cut on a character boundary. */
/** The description limit in bytes: the configured one (data/publish/capabilities.json), else YouTube's. */
export function descriptionLimit() {
  const n = capabilitiesOf('youtube')?.limits?.descriptionMaxBytes;
  return Number.isFinite(n) && n > 0 ? n : LIMITS.descriptionBytes;
}
export function sliceBytes(s, max) {
  if (Buffer.byteLength(s) <= max) return s;
  let out = '', n = 0;
  for (const ch of s) { const b = Buffer.byteLength(ch); if (n + b > max) break; out += ch; n += b; }
  return out;
}

/**
 * Shorts eligibility from the video itself, not from the duration alone: up to 3 minutes AND square or vertical.
 * (YouTube decides in the end; this only decides whether Reel Studio adds the #Shorts hint.)
 */
export function shortsCheck({ duration, width, height } = {}) {
  const reasons = [];
  if (!(duration > 0)) reasons.push('مدة الفيديو مش معروفة');
  else if (duration > 180) reasons.push(`أطول من 3 دقايق (${Math.round(duration)} ث)`);
  if (!(width > 0 && height > 0)) reasons.push('أبعاد الفيديو مش معروفة');
  else if (width / height > 1) reasons.push(`الفيديو عرضي (${width}×${height}) — الـ Shorts لازم مربع أو طولي`);
  return { eligible: reasons.length === 0, reasons };
}

const kids = (v) => (v === true || v === 'yes' || v === 'true' ? true : v === false || v === 'no' || v === 'false' ? false : null);

/** Title/description/tags/audience for a project, from the settings; `o` are the user's overrides for this video. */
export function videoMetadata(p, o = {}) {
  const yt = getSettings().youtube;
  const r = p.render || {};
  const shorts = shortsCheck({ duration: r.duration, width: r.width || (r.aspect === '16:9' ? 1920 : 1080), height: r.height || (r.aspect === '16:9' ? 1080 : 1920) });
  const tags = (Array.isArray(o.tags) ? o.tags : String(o.tags ?? yt.tags ?? '').split(/[,،#\n]/)).map((x) => String(x).trim()).filter(Boolean).slice(0, 30);
  const addShorts = shorts.eligible && yt.shortsTag !== false;
  const auto = `${p.script?.title || p.topic}`;
  const title = typeof o.title === 'string' && o.title.trim() ? o.title.trim() : addShorts ? `${auto.slice(0, LIMITS.title - 8)} #shorts` : auto.slice(0, LIMITS.title);
  const sources = (p.script?.sources || []).length ? `\n\nالمصادر:\n${p.script.sources.map((s) => '• ' + s).join('\n')}` : '';
  const credits = (r.credits || []).length ? `\n\n${r.credits.join('\n')}` : '';
  const description = typeof o.description === 'string' ? o.description : sliceBytes(
    `${(p.script?.text || '').trim()}${sources}${credits}\n\n${tags.map((t) => '#' + t.replace(/\s+/g, '_')).join(' ')}`, descriptionLimit());
  return {
    title, description, tags, categoryId: String(o.categoryId || yt.categoryId || '27'),
    language: typeof o.language === 'string' ? o.language : yt.language ?? 'ar',
    privacy: ['private', 'unlisted', 'public'].includes(o.privacy) ? o.privacy : yt.privacy || 'private',
    madeForKids: kids(o.madeForKids ?? yt.madeForKids), // null = not chosen: the upload is refused until it is
    playlistId: typeof o.playlistId === 'string' ? o.playlistId.trim() : yt.playlistId || '',
    thumbnail: typeof o.thumbnail === 'string' ? o.thumbnail : '',
    shorts: { eligible: shorts.eligible, tagged: addShorts && !(typeof o.title === 'string' && o.title.trim()), reasons: shorts.reasons },
  };
}

// ---- errors ---------------------------------------------------------------------------
/** code: auth | quota | rejected | invalid_metadata | server | network | expired; retryable → the queue tries again. */
const ytError = (message, { code = 'rejected', retryable = false, retryAfterMs = 0, status } = {}) => Object.assign(new Error(message), { code, retryable, retryAfterMs, status });
const isAbort = (e, signal) => signal?.aborted || e?.name === 'AbortError';
const transientStatus = (s) => s >= 500 || s === 429 || s === 408;
const retryAfter = (res) => { const v = Number(res.headers.get('retry-after')); return Number.isFinite(v) && v > 0 ? Math.min(v, 600) * 1000 : 0; };
async function errorFrom(res, where) {
  const j = await res.json().catch(() => ({}));
  const reason = j.error?.errors?.[0]?.reason || '';
  const msg = j.error?.message || `HTTP ${res.status}`;
  if (reason === 'quotaExceeded') return ytError('YouTube رفض الرفع: حصة YouTube Data API لمشروع Google Cloud بتاعك خلصت. الحصة بتختلف من مشروع لمشروع وبتتجدد كل يوم — راجعها أو اطلب زيادة من Google Cloud Console ← Quotas.', { code: 'quota', status: res.status });
  if (reason === 'uploadLimitExceeded') return ytError('القناة وصلت لحد الرفع اللي YouTube حاطه ليها دلوقتي — جرّب تاني بعد شوية ساعات.', { code: 'quota', status: res.status });
  if (res.status === 401 || reason === 'forbidden' && res.status === 403 && /scope|permission/i.test(msg)) return ytError(`YouTube رفض الصلاحية (${res.status}) — اربط القناة تاني من الإعدادات ← يوتيوب`, { code: 'auth', status: res.status });
  if (transientStatus(res.status)) return ytError(`${where}: YouTube مش متاح مؤقتًا (${res.status})`, { code: 'server', retryable: true, retryAfterMs: retryAfter(res), status: res.status });
  if (res.status === 400) return ytError(`${where}: YouTube رفض بيانات الفيديو — ${msg}`, { code: 'invalid_metadata', status: 400 });
  return ytError(`${where}: ${msg}`, { code: 'rejected', status: res.status });
}
/** A fetch that fails at the connection level (reset, DNS, timeout) becomes a retryable 'network' error; aborts stay aborts. */
async function net(fn) {
  try { return await fn(); }
  catch (e) {
    if (e?.name === 'AbortError' || e?.code) throw e;
    throw ytError(`الاتصال بـ YouTube اتقطع (${e?.cause?.code || e?.message || 'network'})`, { code: 'network', retryable: true });
  }
}
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })); }, { once: true });
});

// ---- resumable upload -------------------------------------------------------------------
const SESSION_MAX_AGE = 6 * 24 * 3600e3; // YouTube keeps a resumable session for about a week; restart a little before
const TRANSIENT_MAX = () => Math.max(1, Number(process.env.YT_TRANSIENT_RETRIES) || 5);
const BACKOFF_MS = () => Math.max(1, Number(process.env.YT_BACKOFF_MS) || 1000);
const memorySession = () => { let s = null; return { get: () => s, set: (v) => { s = v; }, clear: () => { s = null; } }; };

/**
 * Resumable upload of a finished video (YouTube Data API v3 resumable protocol). Returns { videoId, url, privacy, warnings }.
 *  - session { get, set, clear }: where the session URI and confirmed offset are kept (the queue seals it on disk), so a
 *    restart resumes from the last byte YouTube confirmed instead of uploading again.
 *  - network errors, 5xx and 429 are retried with exponential backoff after asking YouTube how much it has (status probe);
 *    an expired session (404/410) starts a new one; other errors are thrown with a code (see ytError).
 */
export async function uploadVideo(file, meta, { privacy = meta?.privacy || 'private', signal, onProgress = () => {}, session = memorySession(), log = () => {}, channelId = null } = {}) {
  const st = fs.statSync(file);
  const size = st.size;
  let token = await accessToken({ channelId, signal });
  const authed = (h = {}) => ({ Authorization: `Bearer ${token}`, ...h });

  async function startSession() {
    const body = JSON.stringify({
      snippet: { title: meta.title, description: meta.description, tags: meta.tags, categoryId: meta.categoryId, ...(meta.language ? { defaultLanguage: meta.language, defaultAudioLanguage: meta.language } : {}) },
      status: { privacyStatus: privacy, selfDeclaredMadeForKids: meta.madeForKids === true, embeddable: true },
    });
    const send = () => fetch(`${URLS().upload}/videos?uploadType=resumable&part=snippet,status`, {
      method: 'POST', signal,
      headers: authed({ 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(size) }), body,
    });
    let res = await net(send);
    if (res.status === 401) { token = await accessToken({ force: true, channelId, signal }); res = await net(send); } // revoked before expiry
    if (!res.ok) throw await errorFrom(res, 'YouTube upload init');
    const uri = res.headers.get('location');
    if (!uri) throw ytError('YouTube ما رجّعش رابط جلسة الرفع', { code: 'server', retryable: true });
    addSecret(uri);
    const s = { uri, size, mtimeMs: Math.round(st.mtimeMs), offset: 0, createdAt: Date.now() };
    session.set(s);
    return s;
  }
  const done = async (res) => {
    const j = await res.json().catch(() => ({}));
    if (!j.id) throw ytError('YouTube قال إن الرفع خلص بس ما رجّعش رقم الفيديو', { code: 'server', retryable: false });
    return j;
  };
  /** Ask YouTube how many bytes it has: { offset } | { complete: body } | { expired: true }. One token refresh at most. */
  async function probe(s, authTry = 0) {
    const res = await net(() => fetch(s.uri, { method: 'PUT', signal, headers: authed({ 'Content-Length': '0', 'Content-Range': `bytes */${size}` }) }));
    if (res.status === 308) { const r = res.headers.get('range'); return { offset: r ? Number(r.split('-')[1]) + 1 : 0 }; }
    if (res.ok) return { complete: await done(res) };
    if (res.status === 404 || res.status === 410) return { expired: true };
    if (res.status === 401) {
      if (authTry) throw ytError('YouTube رفض الصلاحية (401) — اربط القناة تاني', { code: 'auth', status: 401 });
      token = await accessToken({ force: true, channelId, signal });
      return probe(s, 1);
    }
    throw await errorFrom(res, 'YouTube upload status');
  }
  /** After a transient failure: wait (backoff), then ask YouTube where it is. Never sends bytes until a probe answered. */
  let transient = 0, hint = 0, lastProbeErr = null; // hint: a Retry-After that came with a failed probe
  async function recover(res) {
    for (;;) {
      if (++transient > TRANSIENT_MAX()) {
        if (res) throw await errorFrom(res, 'YouTube upload');
        // the last probe failed too: its Retry-After (if any) goes to the queue's next attempt
        throw lastProbeErr || ytError('الاتصال بـ YouTube بيقطع — هنحاول تاني بعد شوية', { code: 'network', retryable: true });
      }
      const wait = Math.max(res ? retryAfter(res) : 0, hint, BACKOFF_MS() * 2 ** (transient - 1));
      hint = 0;
      log(`↻ ${res ? `YouTube رد ${res.status}` : 'الاتصال اتقطع'} — محاولة ${transient}/${TRANSIENT_MAX()} بعد ${Math.round(wait / 100) / 10} ث`);
      await sleep(wait, signal);
      try { const r = await probe(s); lastProbeErr = null; return r; }
      catch (e) {
        if (isAbort(e, signal) || !e.retryable) throw e; // a real error from the probe
        res = null; hint = e.retryAfterMs || 0; lastProbeErr = e; // the probe failed too (still offline / 5xx): wait longer and ask again
      }
    }
  }

  let s = session.get();
  // the last chunk may have reached YouTube before a stop, and YouTube no longer knows the session: whether the video
  // exists cannot be confirmed, so nothing is uploaded again by itself (the user checks the channel first)
  const unconfirmed = () => ytError('آخر جزء من الفيديو اتبعت قبل ما الرفع يقف، وجلسة YouTube انتهت — مش قادر أتأكد إن الفيديو اتنشر. بص على القناة: لو الفيديو مش موجود استخدم «انشر نسخة تانية»', { code: 'unconfirmed', retryable: false });
  if (s?.finalizing && !s.videoId && (s.size !== size || s.mtimeMs !== Math.round(st.mtimeMs))) throw unconfirmed();
  // a session that already holds the video id is finished, and one whose last chunk may have arrived is checked with
  // YouTube below: neither is expired by age (that could upload the video again)
  if (s && !s.videoId && !s.finalizing && (s.size !== size || s.mtimeMs !== Math.round(st.mtimeMs) || Date.now() - (s.createdAt || 0) > SESSION_MAX_AGE)) {
    log('↻ جلسة الرفع القديمة مش صالحة (الملف اتغير أو الجلسة قديمة) — هنبدأ جلسة جديدة');
    session.clear(); s = null;
  }
  let offset = 0, result = null;
  if (s?.videoId) result = { id: s.videoId, status: { privacyStatus: s.privacy || privacy } }; // uploaded before a restart: never upload twice
  else if (s) {
    const pr = await probe(s);
    if (pr.complete) result = pr.complete;
    else if (pr.expired) {
      if (s.finalizing) throw unconfirmed();
      log('↻ جلسة الرفع انتهت عند YouTube — هنبدأ جلسة جديدة'); session.clear(); s = null;
    }
    else { offset = pr.offset; log(`↻ استكمال الرفع من ${Math.round((100 * offset) / size)}%`); onProgress(offset / size); }
  }
  if (!result && !s) s = await startSession();

  const KB256 = 256 * 1024; // chunks must be multiples of 256 KiB (except the last one)
  const CHUNK = Math.max(1, Math.round((Number(process.env.YT_CHUNK_BYTES) || 8 * 1024 * 1024) / KB256)) * KB256;
  const fd = result ? null : fs.openSync(file, 'r');
  try {
    let authRetries = 0, restarted = 0, finalUnanswered = false; // the last chunk was sent and got no clear answer
    while (!result) {
      if (signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      const len = Math.min(CHUNK, size - offset);
      if (offset + len === size && !s.finalizing) {
        // the last chunk can complete the video: save that first, so a stop that loses the answer (and an expired
        // session after a long stop) never leads to a second upload of a video that may already exist
        s = { ...s, offset, finalizing: true };
        try { session.set(s); }
        catch (e) { throw ytError(`مش قادر أحفظ حالة الرفع على الجهاز: ${e.message}`, { code: 'storage', retryable: true }); }
      }
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, offset);
      let res;
      try {
        res = await fetch(s.uri, { method: 'PUT', signal, headers: authed({ 'Content-Length': String(len), 'Content-Range': `bytes ${offset}-${offset + len - 1}/${size}` }), body: buf });
      } catch (e) {
        if (isAbort(e, signal)) throw e;
        res = null; // connection reset / DNS / timeout: the chunk may or may not have arrived
      }
      if (res && res.status === 308) { // chunk accepted — continue from what the server has (no Range = nothing stored yet)
        const r = res.headers.get('range');
        offset = r ? Number(r.split('-')[1]) + 1 : 0;
        authRetries = 0; transient = 0;
        session.set({ ...s, offset });
        onProgress(offset / size);
        continue;
      }
      if (res && (res.status === 200 || res.status === 201)) { result = await done(res); break; }
      if (res && res.status === 401) {
        // the cached token was revoked early: refresh once; a second 401 in a row is a real failure
        if (++authRetries > 1) throw ytError('YouTube رفض الصلاحية (401) — اربط القناة تاني', { code: 'auth', status: 401 });
        token = await accessToken({ force: true, channelId, signal });
        continue;
      }
      if (res && (res.status === 404 || res.status === 410)) { // the session expired: a new one, from byte 0
        if (finalUnanswered) throw unconfirmed();
        if (++restarted > 1) throw ytError('جلسة الرفع على YouTube بتنتهي على طول — جرّب تاني بعدين', { code: 'expired', retryable: true });
        log('↻ جلسة الرفع انتهت — بنبدأ جلسة جديدة');
        session.clear();
        s = await startSession(); offset = 0; onProgress(0);
        continue;
      }
      if (res && !transientStatus(res.status)) throw await errorFrom(res, 'YouTube upload');
      if (offset + len === size) finalUnanswered = true;
      // transient: wait, then ask YouTube where we are instead of resending blindly
      const pr = await recover(res);
      if (pr.complete) { result = pr.complete; break; }
      if (pr.expired) {
        if (finalUnanswered) throw unconfirmed();
        if (++restarted > 1) throw ytError('جلسة الرفع على YouTube بتنتهي على طول — جرّب تاني بعدين', { code: 'expired', retryable: true });
        log('↻ جلسة الرفع انتهت — بنبدأ جلسة جديدة');
        session.clear(); s = await startSession(); offset = 0; continue;
      }
      offset = pr.offset; finalUnanswered = false; session.set({ ...s, offset }); onProgress(offset / size); // YouTube answered: not complete
    }
  } finally { if (fd !== null) fs.closeSync(fd); }
  onProgress(1);
  const videoId = result.id;
  // the session stays, marked with the video id, until the queue has recorded "published" (then the queue drops it):
  // a stop in between resumes here instead of uploading the video a second time
  const resumedDone = !!s?.videoId; // finished before a stop: what came after the upload may already be done
  let done2 = { ...(s || {}), offset: size, videoId, privacy: result.status?.privacyStatus || privacy };
  const keep = () => { try { session.set(done2); } catch { /* not saved: the queue still records the result */ } };
  keep();
  const mark = (k) => { done2 = { ...done2, [k]: true }; keep(); };
  const warnings = [];
  // the video exists now: a user cancel only skips the remaining extras (the job keeps the video it published);
  // a shutdown still interrupts them, and the saved session finishes them after the restart
  const cancelledAfterUpload = () => signal?.aborted && signal.reason === 'cancel';
  const chan = readStore().accounts[channelId || readStore().default];
  if (meta.playlistId && !done2.playlistDone && !canPlaylist(chan?.scope)) {
    warnings.push('الفيديو اتنشر بس ما اتضافش لقائمة التشغيل: القناة اتربطت من غير صلاحية قوائم التشغيل — اكتب Playlist ID في الإعدادات ← يوتيوب واربط القناة تاني');
  } else if (meta.playlistId && !done2.playlistDone) {
    try {
      // after a stop, the insert may have happened without being recorded: YouTube allows duplicates, so look first
      if (resumedDone) {
        const q = await fetch(`${URLS().api}/playlistItems?part=id&playlistId=${encodeURIComponent(meta.playlistId)}&videoId=${encodeURIComponent(videoId)}`, { signal, headers: authed() });
        const body = q.ok ? await q.json().catch(() => null) : null;
        // only a valid answer says the video is not there yet; otherwise inserting could add it twice
        if (!Array.isArray(body?.items)) throw new Error(`مش قادر أتأكد إن الفيديو مش في القائمة بالفعل (${q.ok ? 'رد غير مفهوم' : q.status}) — ضيفه بإيدك لو مش موجود`);
        if (body.items.length) { mark('playlistDone'); throw Object.assign(new Error('already in the playlist'), { skip: true }); }
      }
      const res = await fetch(`${URLS().api}/playlistItems?part=snippet`, { method: 'POST', signal, headers: authed({ 'Content-Type': 'application/json' }), body: JSON.stringify({ snippet: { playlistId: meta.playlistId, resourceId: { kind: 'youtube#video', videoId } } }) });
      if (!res.ok) warnings.push(`الفيديو اتنشر بس ما اتضافش لقائمة التشغيل: ${(await errorFrom(res, 'playlist')).message}`);
      else mark('playlistDone');
    } catch (e) {
      if (isAbort(e, signal) && !cancelledAfterUpload()) throw e;
      if (!e.skip) warnings.push(isAbort(e, signal) ? 'الفيديو اتنشر — الإضافة لقائمة التشغيل اتلغت' : `الفيديو اتنشر بس ما اتضافش لقائمة التشغيل: ${e.message}`);
    }
  }
  let thumbnail = null;
  if (meta.thumbnailFile && !done2.thumbDone && cancelledAfterUpload()) {
    warnings.push('الفيديو اتنشر — رفع الصورة المصغّرة اتلغى');
  } else if (meta.thumbnailFile && !done2.thumbDone) {
    try {
      await setThumbnail(videoId, meta.thumbnailFile, { signal, channelId });
      mark('thumbDone');
      thumbnail = { file: path.basename(meta.thumbnailFile), at: new Date().toISOString() };
    } catch (e) {
      if (isAbort(e, signal) && !cancelledAfterUpload()) throw e; // a shutdown: the saved session finishes this step later
      thumbnail = { error: isAbort(e, signal) ? 'اتلغى' : e.message };
      warnings.push(`الفيديو اتنشر بس الصورة المصغّرة ما اترفعتش: ${e.message}`);
    }
  } else if (meta.thumbnailFile) thumbnail = { file: path.basename(meta.thumbnailFile), at: new Date().toISOString() };
  return { videoId, url: `https://youtu.be/${videoId}`, privacy: result.status?.privacyStatus || privacy, warnings, thumbnail };
}

/**
 * Sets a video's custom thumbnail (JPEG, ≤ 2 MB). YouTube allows custom thumbnails only on channels that verified a
 * phone number; its refusal is turned into a message that says so.
 */
export async function setThumbnail(videoId, file, { signal, channelId = null } = {}) {
  const body = fs.readFileSync(file);
  if (body.length > 2 * 1024 * 1024) throw new Error('الصورة أكبر من 2 MB (حد يوتيوب)');
  let token = await accessToken({ channelId, signal });
  const send = () => net(() => fetch(`${URLS().upload}/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`, {
    method: 'POST', signal,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': /\.png$/i.test(file) ? 'image/png' : 'image/jpeg', 'Content-Length': String(body.length) },
    body,
  }));
  let res = await send();
  if (res.status === 401) { token = await accessToken({ force: true, channelId, signal }); res = await send(); }
  if (res.ok) return true;
  const j = await res.json().catch(() => ({}));
  const reason = j.error?.errors?.[0]?.reason;
  if (res.status === 403 && /forbidden|insufficientPermissions/i.test(reason || '')) {
    throw new Error('يوتيوب رفض الصورة المصغّرة — القناة لازم تكون موثّقة برقم تليفون (youtube.com/verify)');
  }
  throw new Error(`YouTube thumbnail: ${j.error?.message || res.status}`);
}

/** Tests only: the access-token path (refresh, relink races) without an upload around it. */
export const _accessTokenForTests = (o) => accessToken(o);
