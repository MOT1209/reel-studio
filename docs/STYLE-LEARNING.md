# Channel Style Learning — report

Reel Studio learns the general editing and visual style of the user's own channel from reference videos, stores it as
a reusable **Channel Style Profile**, and applies it to new, original videos: rhythm, transitions, palette, captions,
camera motion and audio levels. It changes *how* things are shown, never *what* is said, and never reuses another
video's scenes or footage. Branch `feature/channel-style-learning`, draft PR #20.

## 1. Repository audit (before the work)

- Node HTTP server (`server/`), no framework; vanilla-JS UI (`public/`, hash routing, `views/*.js`).
- Pipeline: script → voice → timing → storyboard (LLM, `server/storyboard.mjs`, validated by `schemas/scene.schema.json`)
  → render. One deterministic canvas renderer (`public/render.js`) used by the editor preview, the legacy engine
  (Playwright) and Remotion; FFmpeg does encoding, audio mixing and validation (`server/engines/`).
- Offline test harness: `tools/mock-apis.mjs` (LLM / TTS / STT / stock mocks) + one script per area in `tools/`.

## 2. Libraries reused — 3. Libraries added

Reused: FFmpeg / ffprobe (decode, sampling, audio analysis, ebur128), Node worker threads, Playwright (UI tests,
preview capture), the existing Remotion + legacy engines and `public/render.js`. **No new dependency** was added
(`package.json` only gained test scripts). No paid AI service, no Hugging Face model, no remote vision model: the
analysis is local, classic signal processing.

## 4. Files changed

New: `server/style/{analyze,apply,features,profile,project,refs,routes,validate,worker}.mjs`,
`schemas/style-profile.schema.json`, `public/views/styles.js`, `tools/style-{fixtures,test,storyboard-test,render-test,
validate-test,ui-test,perf-test,e2e}.mjs`, this document.
Changed (small, additive): `server/{index,pipeline,stage-run,storyboard,edit,fonts}.mjs`, `public/{render.js,app.js,
index.html,app.css}`, `tools/{mock-apis,unit,longform-test}.mjs`, `package.json`.

## 5. Features

- **References** (`/api/styles/refs`): upload only after the user states the video is theirs / permitted; magic-byte
  sniffing + ffprobe; thumbnail; never downloaded from a URL, never placed in a rendered video.
- **Analyzer** (worker thread, one ffmpeg decode through pipes): cuts and gradual transitions (type and length),
  shot-length distribution, camera motion (static / zoom / pan / Ken Burns), palette and background (Lab), layout and
  visual density, caption and title detection (position, lines, colours, box / outline / karaoke), audio (voice /
  music levels, music-to-voice dB, SFX per minute, silences, beat, LUFS).
- **Profiles** (`/api/styles/profiles`): built from one or many references (duration-weighted), confidence per area,
  manual corrections (remembered in `manual`, kept on rebuild), duplicate, delete, export / import (JSON, no videos).
- **Applying a style** (`server/style/apply.mjs`): profile + intensity (subtle 0.35 / balanced 0.7 / strong 1) → a
  plan stored on the project. Storyboard: scene count and length, template mix, density, transitions drawn to the
  measured mix in a per-project order, title animation (LLM constraints + deterministic post-processing). Renderer:
  palette (with a readability guard), caption style / size per aspect / colours / weights, font, transition length,
  camera-motion strength and direction, music and SFX levels. Values the user set by hand always win.
- **Consistency validator** (`/api/projects/:id/style/report`, `…/style/accept`): 8 metrics, labelled measured /
  config / estimate, grouped into visual, typography, editing rhythm, audio; issues name the scenes and the actions.
  Nothing is regenerated automatically.
- **UI**: "أسلوب القناة" view (library, analysis screen, profile screen + manual editing), style selector and intensity
  in "new reel", and a "🎨 الأسلوب" dialog in each project (change style / intensity, report, regenerate a scene,
  accept).

## 6. Style analysis capabilities and limits

Measured reliably on clean edits: hard cuts, fades / wipes / slides / zooms, shot lengths, palette, background, caption
band and style, music presence and level. Weaker (reported with lower confidence): camera motion on busy footage,
typography (the font family is not identified — only weight, size, colours), titles. Reel Studio's card scenes move
too little for pixel camera measurement, so that metric is an estimate in the report.

## 7. Profile schema (`schemas/style-profile.schema.json`)

```
id, name, description, version, status, references[{id,name,duration,aspect,external?}]
visual:     colorPalette[{hex,share}], roles{bg,card,elev,text,sec,accent,blue,success,warning}, theme, background,
            composition, mediaPreference{fullscreen,card,text}, visualDensity{level,score,elements}
editing:    averageShotDuration, medianShotDuration, shotDurationDistribution{p10..p90,cv,samples}, cutsPerMinute,
            editingPace, rhythmVariation, transitionPreferences[{type,share}], transitionDuration, cameraMovement{…}
typography: fontFamily, titleFont, fontWeight, titleStyle{…}, captionStyle{style,position,size,weight,textColor,
            highlightColor,outline,boxed,lines,captionSec,wordsPerCaption,readingSpeed,animation,align,presence}
audio:      voiceLevel, musicLevel, musicToVoiceDb, hasMusic, soundEffectFrequency, integratedLufs, audioStyle{…}
confidence: editing, transitions, camera, visual, typography, captions, audio   (0–1)
manual[] (paths corrected by hand), analyzer{version,refs}, createdAt, updatedAt
```

## 8. UI changes

One new rail item and view (`#/styles`), one fieldset in the new-reel form, one button + dialog in the project header.
No other section was redesigned.

## 9. Performance (this machine: 4 cores, 7.8 GB RAM, about 1 GB free during the runs)

| video | MB | analysis | × real time | server +RAM | ffmpeg RAM | CPU (cores) |
|---|---|---|---|---|---|---|
| 15 s · 720×1280 | 8.5 | 2.8–5.9 s | 2.5–5.3× | 117–128 MB | 47–50 MB | 0.7–0.9 of 4 |
| 60 s · 1080×1920 | 69.7 | 10.6–20.4 s | 2.9–5.6× | 179–181 MB | 62 MB | 1.2–2.1 of 4 |
| 5 min · 1920×1080 | 349.4 | 44.6–61.2 s | 4.9–6.7× | 151–165 MB | 61–62 MB | 1.8–2.2 of 4 |

Ranges are two runs (the slower one with less free RAM). Memory is flat in the video length (adaptive sampling:
≤ 4000 dense frames at ≤ 12 fps, ≤ 90 sparse frames, small frame sizes, decode through pipes, worker heap limit
1 GB). Cache: an unchanged reference returns at once without ffmpeg; the same video uploaded again reuses the
analysis by content hash (SHA-256 computed during the upload). Cancel stops the decode in < 2 s. An interrupted upload
is deleted immediately; leftovers from a crash are removed at start-up; the analysis writes no temporary frames.

## 10–11. Tests after each phase and results

| phase | command | result |
|---|---|---|
| 2–4 references, analyzer, profiles | `npm run test:style` | 25 / 25 (one run 24/25: health latency 622 ms > 500 ms while RAM was exhausted; 25/25 on re-run) |
| 5 style-aware storyboard | `npm run test:style-storyboard` | 11 / 11 |
| 6 style-aware rendering (real MP4s, 4 aspects) | `npm run test:style-render` | 8 / 8 |
| 7 consistency validator | `npm run test:style-validate` | 9 / 9 |
| 8 UI (Playwright, desktop + mobile) | `npm run test:style-ui` | 11 / 11 |
| 9 performance | `npm run test:style-perf` | 8 / 8 (analysis 3–5× faster than real time, RAM flat in video length, cancel < 2 s, no temp files) |
| 10 end to end, 17 scenarios | `npm run test:style-e2e` | 15 / 16 on the first run — every scenario worked; the one failure was a wrong assertion about the `publishing` field (it describes the setting, it is not a publish record), fixed; consistency report on the rendered video: 95 % |

Bugs found by running and fixed: storyboard test never exited; caption size not re-sized on an aspect change; a
hand-set value could be overwritten by re-applying a style; a footage colour measured as "background" flooded the
video with green (readability guard); the style list reset a choice made while it was loading; English notes in the
Arabic report; reversed video dimensions in RTL; partial uploads left on disk until restart; identical videos analysed
twice.

## 12. Remaining limitations

- Analysis is heuristic (no vision model): font families are not recognised; camera motion and density on Reel
  Studio's own card scenes are estimates.
- The analyzer reads the synthetic test voice as "music" (steady noise); real voice-overs were not available to test.
- The five suites that already failed before this work (robustness, phase1, webhooks, publish-core,
  publish-youtube) were not re-run on this machine because of low free memory.
- Tests ran with about 1 GB free RAM; timings vary about ×2 with memory pressure.

## 13. Commands

```
npm start                         # the app (http://127.0.0.1:4301 unless RS_PORT / PORT is set)
npm run test:style                # phases 2–4
npm run test:style-storyboard     # phase 5
npm run test:style-render         # phase 6  (renders 4 videos; output/style-render-*.jpg)
npm run test:style-validate       # phase 7
npm run test:style-ui             # phase 8  (output/style-ui-*.png)
npm run test:style-perf           # phase 9  (output/style-perf.json)
npm run test:style-e2e            # phase 10 (output/style-e2e-results.json)
```
All suites run offline against `tools/mock-apis.mjs` with synthetic local videos; nothing is uploaded or published.
