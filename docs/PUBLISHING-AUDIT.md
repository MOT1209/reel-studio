# Publishing audit and roadmap (multi-platform)

Scope: Reel Studio's publishing path as it was before the multi-platform work, what is kept, what was broken, and the
phase plan. Everything here was read from the code, not assumed.

## 1. What exists

| Area | Where | Notes |
|---|---|---|
| OAuth 2.0 (loopback + PKCE S256 + single-use `state`) | `server/youtube.mjs` `startAuth` / `finishAuth`, `server/index.mjs` `/oauth/youtube/*` | `state` lives in memory for 15 min; redirect URI is fixed to `http://127.0.0.1:<port>/oauth/youtube/callback` |
| Token storage | `data/youtube-token.json`, sealed per value by `server/vault.mjs` (AES-256-GCM), mode 0600 | tokens are registered with `logger.addSecret` so they are redacted from logs |
| Refresh / revoked token | `accessToken({ force })` | one forced refresh after a 401, `invalid_grant` deletes the token |
| Resumable chunked upload | `uploadVideo()` | 256 KiB-aligned chunks (`YT_CHUNK_BYTES`), offset taken from the 308 `Range` header |
| Progress / cancel | `pipeline.mjs` `publishProject`, `cancelPublish`, SSE `progress` events with `stage: 'publish'` | AbortController per project |
| Auto-publish after render | `pipeline.mjs` end of `runPipeline` | per-project `options.publish`, default from `settings.youtube.autoPublish` |
| Webhooks | `notifyProject(p, 'project.published' / 'project.publish.failed')` | via Svix, optional |
| Graceful shutdown | `pipeline.shutdown()` aborts uploads and waits | |
| Platform presets | `server/platforms.mjs` | render presets (aspect, resolution, fps, safe zones, duration hints); no API capabilities |
| Tests | `tools/e2e.mjs` (OAuth + PKCE + chunked upload against `tools/mock-apis.mjs`), `tools/robustness.mjs` (401 handling) | |

The app is local and single-user: the HTTP server binds 127.0.0.1, refuses unknown `Host` headers (DNS rebinding)
and cross-origin writes. "Project ownership" therefore means: the project id is valid and exists, and every file
path is derived on the server from the project directory, never taken from the request.

## 2. Bugs and gaps found

| # | Severity | Problem |
|---|---|---|
| 1 | high | `selfDeclaredMadeForKids: false` hard-coded: the audience was never the user's explicit choice. `defaultLanguage`/`defaultAudioLanguage` hard-coded to `ar`. |
| 2 | medium | `#shorts` appended when `duration <= 180` regardless of aspect ratio: a 16:9 two-minute video was tagged as a Short. |
| 3 | medium | Quota error claimed "about 6 videos a day per Google project". Quota is per Cloud project and can be raised; the number is not a constant. |
| 4 | high | The resumable session URI lived only in memory. One network error or a 5xx failed the whole upload; there was no status probe (`Content-Range: bytes */N`), no backoff, no resume after a restart, no handling of an expired session (404/410). |
| 5 | high | After a restart, `getProject` reset running *stages* but not `publish.status === 'running'`: the project showed "uploading" forever and the publish button never came back. |
| 6 | high | Auto-publish was skipped **silently** when the channel was not linked (`&& youtubeStatus().linked`). |
| 7 | medium | One `p.publish` object per project: no history, a second publish overwrote the first result, cancel went back to `idle` (no `cancelled` state), and nothing stopped two automatic publishes of the same render. |
| 8 | low | No capability model per platform (privacy options, scheduling, limits), so nothing could be validated before an upload. |
| 9 | low | No thumbnail, playlist, language or audience settings per video. |

## 3. Kept as is

OAuth with PKCE + single-use state, sealed tokens, `/api/youtube` (status / unlink), `/oauth/youtube/*`,
`POST /api/projects/:id/publish` and `/publish/cancel`, `PUT /api/projects/:id/options {publish}`, SSE `progress`
events, the publish panel in the render stage, the canvas publish node, the webhooks, and the existing tests.
`p.publish` is still returned by the project API, now computed from the project's publishing jobs.

## 4. Architecture

```
server/publish/
  registry.mjs   capabilities per platform + adapter registration (overrides: data/publish/capabilities.json)
  jobs.mjs       job model, status machine, dedupe key, JSON store (data/publish/jobs.json, atomic writes)
  queue.mjs      worker: ordering, schedule, retry with backoff, boot recovery, cancel, shutdown, modes
  adapters/youtube.mjs   the former server/youtube.mjs (OAuth kept) + persistent resumable upload
```

Job statuses: `awaiting_account · awaiting_review · ready · scheduled · uploading · recovering · published · failed · cancelled`.

- `awaiting_account`: the target account is not connected; the job starts by itself once it is.
- `recovering`: a transient failure (network, 5xx, 429, interrupted by shutdown); the job retries with exponential
  backoff and resumes the same upload session from the last byte the server confirmed.
- Dedupe key: `project | platform | account | render stamp`. A job is refused while another one with the same key is
  active or published, unless the request says `allowDuplicate` ("publish another copy").
- Upload session data (YouTube session URI) is sealed with the vault inside the job and stripped from every API
  response and log line.

Platforms other than YouTube are in the registry with their documented capabilities and `implemented: false`;
creating a job for them is refused with a clear message until their adapter lands.

## 5. Roadmap

| Phase | Content | Status |
|---|---|---|
| 1 | This audit + baseline (`npm test`, `npm run e2e`) | done |
| 2 | Publishing core: registry, jobs, queue, persistence, dedupe | done (this branch) |
| 3 | YouTube adapter: persistent resumable upload, probe, backoff, session expiry, metadata, audience, Shorts check, quota message | done (this branch) |
| 4 | Publishing modes Manual / Review / Auto, `awaiting_account` instead of silent skips, publish panel | done (this branch) |
| 5 | Compatibility checker (ffprobe) + render variants through the existing pipeline | next |
| 6 | TikTok adapter (Content Posting API, `FILE_UPLOAD`, status polling; unaudited apps are `SELF_ONLY`) | next |
| 7 | Facebook Pages adapter (Facebook Login → page tokens → Reels upload) | next |
| 8 | Instagram adapter (Facebook Login → Page-linked professional account → resumable REELS container → publish) | next |
| 9 | Publishing dashboard + calendar + filters | next |
| 10 | Security review of the full publishing surface | next |
| 11 | End-to-end publishing suite (all scenarios, mocks only) | next |

Decision: Instagram uses Facebook Login (accounts linked to a Facebook Page). Instagram Login, for professional
accounts with no Page, is a known limitation for now.

## 6. External requirements (not verifiable here)

- YouTube: uploads from an unverified Google Cloud project are locked to **Private** until the project passes the
  YouTube API audit. Quota depends on the Cloud project (see Google Cloud Console → Quotas).
- TikTok / Meta: production use needs app review. Until then TikTok direct posts are private (`SELF_ONLY`) and Meta
  apps work only for accounts with a role on the app.
- Every integration is tested **against mocks only** (`tools/mock-apis.mjs`); no real account was used.
