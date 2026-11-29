// YouTube thumbnails: three 1280×720 designs made from the finished video and the project's look.
//
// 1. Three stills are cut from the rendered video (ffmpeg). On a vertical video the strip with the burned-in
//    captions is cropped away, so a still shows the scene, not a sentence that would compete with the title.
// 2. public/thumb.html draws each design with the project's palette and Arabic font (Chromium shapes the text),
//    and Playwright saves it as a JPEG well under YouTube's 2 MB limit.
//
// The title may mark one word with *asterisks*: that word is drawn in the accent color. Without a mark, the
// last word is highlighted.
import fs from 'node:fs';
import path from 'node:path';
import { run, FFMPEG, trackBrowser, untrackBrowser } from './proc.mjs';
import { launchBrowser } from './render.mjs';

export const THUMB_W = 1280, THUMB_H = 720;
export const VARIANTS = ['frame', 'bold', 'split'];
export const MAX_TEXT = 70;
const MAX_BYTES = 2 * 1024 * 1024; // YouTube refuses a thumbnail over 2 MB

/** The text drawn on the thumbnail: the user's text, or the script title. */
export function thumbText(p, text) {
  const t = String(text ?? p.thumbnails?.text ?? p.script?.title ?? p.topic ?? '').replace(/\s+/g, ' ').trim();
  return t.slice(0, MAX_TEXT);
}

/** "ليه *السما* زرقا" → [{ text, hi }] runs; with no *mark*, the last word is the highlighted one. */
export function titleRuns(text) {
  const t = String(text || '').trim();
  if (!t) return [];
  if (/\*[^*]+\*/.test(t)) {
    return t.split(/(\*[^*]+\*)/).filter(Boolean).map((s) => (s.startsWith('*') && s.endsWith('*') && s.length > 2 ? { text: s.slice(1, -1), hi: true } : { text: s.replace(/\*/g, ''), hi: false })).filter((r) => r.text);
  }
  // no word is marked: a stray or empty "**" is not drawn, and the last word is the highlight
  const words = t.replace(/\*+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!words.length) return [];
  if (words.length < 2) return [{ text: words[0], hi: true }];
  return [{ text: words.slice(0, -1).join(' ') + ' ', hi: false }, { text: words.at(-1), hi: true }];
}

/** Candidate times (s) for the stills: spread over the video, away from the first fade-in and the end card. */
export function candidateTimes(duration, n = 8) {
  const d = Math.max(0.5, Number(duration) || 0);
  return Array.from({ length: n }, (_, i) => +(d * (0.12 + (0.78 * i) / (n - 1))).toFixed(2));
}

/**
 * Cuts the stills from the video into `dir` (thumb-frame-1.jpg … thumb-frame-3.jpg); returns their file names.
 * Eight candidates are cut and the three with the most detail are kept, in time order: a moment where a scene is
 * still fading in is nearly empty, and its JPEG is much smaller than one of a fully drawn scene.
 */
export async function cutStills(video, dir, { duration, width, height, signal } = {}) {
  const vertical = (Number(height) || 1920) > (Number(width) || 1080);
  // a vertical reel carries its captions in the lower third: keep the scene area above them
  const crop = vertical ? 'crop=iw:ih*0.62:0:ih*0.07,' : '';
  const cands = [];
  try {
    for (const [i, t] of candidateTimes(duration).entries()) {
      const file = path.join(dir, `thumb-cand-${i}.jpg`);
      await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(t), '-i', video, '-frames:v', '1',
        '-vf', `${crop}scale='min(1280,iw)':-2`, '-q:v', '3', file], { signal });
      if (fs.existsSync(file)) cands.push({ t, file, bytes: fs.statSync(file).size });
    }
    if (!cands.length) throw new Error('could not cut a still from the video');
    const best = [...cands].sort((a, b) => b.bytes - a.bytes).slice(0, 3).sort((a, b) => a.t - b.t);
    while (best.length < 3) best.push(best[best.length - 1]); // a very short video: repeat the last still
    const out = [];
    for (const [i, c] of best.entries()) {
      const name = `thumb-frame-${i + 1}.jpg`;
      fs.copyFileSync(c.file, path.join(dir, name));
      out.push(name);
    }
    return out;
  } finally {
    for (let i = 0; i < 8; i++) fs.rmSync(path.join(dir, `thumb-cand-${i}.jpg`), { force: true }); // also a half-written one
  }
}

/**
 * Draws every design with thumb.html and saves thumb-1.jpg … next to the stills.
 * `pageUrl(variant, i)` is the address of the page for design i (it reads the project's thumb data).
 */
export async function drawThumbnails(dir, pageUrl, { log = () => {}, signal } = {}) {
  const browser = await launchBrowser(log);
  trackBrowser(browser, (gone) => browser.on('disconnected', gone));
  const files = [];
  try {
    const page = await browser.newPage({ viewport: { width: THUMB_W, height: THUMB_H }, deviceScaleFactor: 1 });
    for (const [i, variant] of VARIANTS.entries()) {
      if (signal?.aborted) throw new Error('cancelled');
      await page.goto(pageUrl(variant, i), { waitUntil: 'load' });
      await page.waitForFunction(() => window.__ready === true || window.__error, null, { timeout: 30000 });
      const err = await page.evaluate(() => window.__error || null);
      if (err) throw new Error(`thumb.html: ${err}`);
      let quality = 90, buf;
      do { buf = await page.screenshot({ type: 'jpeg', quality, clip: { x: 0, y: 0, width: THUMB_W, height: THUMB_H } }); quality -= 12; } while (buf.length > MAX_BYTES && quality > 40);
      const name = `thumb-${i + 1}.jpg`;
      fs.writeFileSync(path.join(dir, name), buf);
      files.push({ file: name, variant, bytes: buf.length });
    }
  } finally {
    await browser.close().catch(() => {});
    untrackBrowser(browser);
  }
  return files;
}
