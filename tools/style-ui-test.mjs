// Channel Style Learning — Phase 8: the Channel Style UI in a real browser (Playwright), desktop and mobile.
// Library (upload, rights refusal, analysis progress, analysis screen), profiles (create, edit, duplicate, delete,
// export, import), the style selector in "new reel" (none / saved / create new / intensity), the project style
// dialog (intensity → renderer values, consistency report), error and loading states, responsive layout.
// Screenshots: output/style-ui-*.png
//   node tools/style-ui-test.mjs     (STYLE_FIXTURES=<dir> reuses fixtures)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtures } from './style-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-styleui-'));
const OUT = path.join(ROOT, 'output');
const MOCK_PORT = 4401, PORT = 4335, MOCK = `http://127.0.0.1:${MOCK_PORT}`, BASE = `http://127.0.0.1:${PORT}`;
const procs = [];
const stopAll = () => procs.forEach((p) => { try { p.kill(); } catch {} });
process.on('exit', stopAll);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(u) { for (let i = 0; i < 1800; i++) { try { await fetch(u); return; } catch { await sleep(100); } } throw new Error('not up ' + u); }
let n = 0, failed = 0;
async function test(name, fn) { const t = Date.now(); try { await fn(); n++; console.log('✔', name, `(${Date.now() - t} ms)`); } catch (e) { failed++; console.log('✖', name, '—', e.message.split('\n')[0]); } }
const api = async (p, o = {}) => { const r = await fetch(BASE + p, { ...o, headers: { Origin: BASE, 'Content-Type': 'application/json', ...(o.headers || {}) } }); const b = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(b)}`); return b; };
async function until(desc, fn, ms = 240000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + desc); await sleep(250); } }

const FX = await makeFixtures(process.env.STYLE_FIXTURES || path.join(TMP, 'fixtures'));
procs.push(spawn('node', ['tools/mock-apis.mjs'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(MOCK_PORT) }, stdio: 'ignore' }));
procs.push(spawn('node', ['server/index.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, RS_PORT: String(PORT), RS_DATA_DIR: path.join(TMP, 'data'),
  LLM_BASE_URL: `${MOCK}/v1`, ELEVENLABS_BASE_URL: MOCK, DEEPGRAM_BASE_URL: MOCK, ELEVENLABS_API_KEY: 'mock', ELEVENLABS_VOICE_ID: 'v', DEEPGRAM_API_KEY: 'mock' } }));
await up(`${MOCK}/media/_stats`); await up(`${BASE}/api/health`);
fs.mkdirSync(OUT, { recursive: true });

const { chromium } = await import('playwright');
const browser = await chromium.launch({ args: ['--disable-gpu'] }).catch(() => chromium.launch({ channel: 'chrome' }));
const errors = [];
async function newPage(viewport) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => errors.push(e.message));
  // failed requests the UI handles on purpose (409 report without style, 404 thumbnails) are not page errors
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  return page;
}
const toastText = (page) => page.locator('#toast').textContent().catch(() => '');
const closeModal = async (page) => { await page.locator('dialog.modal [data-x]').last().click(); await page.waitForSelector('dialog.modal', { state: 'detached' }); };
const noOverflow = (page, sel = 'html') => page.evaluate((s) => { const e = document.querySelector(s); return e.scrollWidth <= e.clientWidth + 1; }, sel);

const D = await newPage({ width: 1280, height: 800 });
let profileId = null, project = null;

await test('desktop: library loads (loading → empty states), a new style without references is refused with a message', async () => {
  await D.goto(`${BASE}/#/styles`);
  await D.waitForSelector('#sfRefs[aria-busy=false]');
  assert.match(await D.locator('#sfRefs').textContent(), /لسه ما رفعتش/);
  assert.match(await D.locator('#sfProfiles').textContent(), /مفيش أساليب/);
  await D.click('#sfNew');
  await until('toast', async () => /ارفع فيديوهات مرجعية الأول/.test(await toastText(D)), 5000);
});

await test('error state: uploading without confirming the rights is refused before anything is sent', async () => {
  await D.setInputFiles('#sfFiles', FX.fast.file);
  await until('rights error', async () => /لازم تأكد/.test(await D.locator('#sfUpMsg').textContent()), 5000);
  assert.equal((await api('/api/styles/refs')).refs.length, 0);
});

await test('upload two references → analysis progress is shown, then both are analysed', async () => {
  await D.check('#sfRights');
  await D.setInputFiles('#sfFiles', [FX.fast.file, FX.slow.file]);
  let sawProgress = false;
  await until('both analysed', async () => {
    if (await D.locator('.refcard .bar, .refcard .st-running, .refcard .st-queued').count()) sawProgress = true;
    return (await D.locator('.refcard .st-done').count()) === 2;
  });
  assert.ok(sawProgress, 'a progress bar / running state was visible during the analysis');
  assert.equal(await D.locator('.refcard img').count(), 2, 'thumbnails');
});

await test('analysis screen of a reference: rhythm, palette, captions, transitions, audio', async () => {
  await D.locator('.refcard [data-a=open]').first().click();
  await D.waitForSelector('dialog.modal .anal');
  const t = await D.locator('dialog.modal .anal').textContent();
  for (const w of ['إيقاع المونتاج', 'الانتقالات', 'الألوان', 'الخط والكابشن', 'الصوت']) assert.ok(t.includes(w), w);
  assert.ok(await D.locator('dialog.modal .sw i').count() >= 3, 'palette swatches');
  await closeModal(D);
});

await test('create a style → profile screen with analysis and confidence indicators', async () => {
  await D.click('#sfNew');
  await D.fill('#npName', 'قناتي السريعة');
  await D.click('#npGo');
  await D.waitForSelector('dialog.modal .anal');
  assert.equal(await D.locator('dialog.modal .refstrip figure').count(), 2, 'reference thumbnails');
  assert.ok(await D.locator('dialog.modal [role=meter]').count() >= 4, 'confidence bars');
  await D.screenshot({ path: path.join(OUT, 'style-ui-profile-desktop.png') });
  profileId = (await api('/api/styles/profiles')).profiles[0].id;
});

await test('edit the profile by hand (name, shot length, theme) → saved and marked manual', async () => {
  const f = D.locator('#pfForm');
  await f.locator('[name=name]').fill('قناتي — معدلة');
  await f.locator('[name=median]').fill('2.6');
  await f.locator('[name=theme]').selectOption('light');
  await f.locator('[type=submit]').click();
  await D.waitForSelector('dialog.modal', { state: 'detached' });
  await until('card renamed', async () => /قناتي — معدلة/.test(await D.locator('#sfProfiles').textContent()), 5000);
  const p = await api(`/api/styles/profiles/${profileId}`);
  assert.equal(p.editing.medianShotDuration, 2.6); assert.equal(p.visual.theme, 'light');
  assert.ok(p.manual.includes('editing.medianShotDuration'));
  await D.screenshot({ path: path.join(OUT, 'style-ui-library-desktop.png'), fullPage: true });
});

await test('duplicate, delete (with confirmation), export and import (and a broken import file)', async () => {
  await D.locator(`[data-prof="${profileId}"] [data-a=dup]`).click();
  await until('2 cards', async () => (await D.locator('.stylecard').count()) === 2, 5000);
  const copy = (await api('/api/styles/profiles')).profiles.find((p) => p.id !== profileId);
  await D.locator(`[data-prof="${copy.id}"] [data-a=del]`).click();
  await D.locator('dialog.modal [data-y]').click();
  await until('1 card', async () => (await D.locator('.stylecard').count()) === 1, 5000);
  const href = await D.locator(`[data-prof="${profileId}"] a[download]`).getAttribute('href');
  const exp = await (await fetch(BASE + href)).json();
  assert.equal(exp.profile.id, profileId);
  const file = path.join(TMP, 'export.json'); fs.writeFileSync(file, JSON.stringify(exp));
  await D.setInputFiles('#sfImport', file);
  await until('imported', async () => (await D.locator('.stylecard').count()) === 2, 5000);
  const bad = path.join(TMP, 'bad.json'); fs.writeFileSync(bad, '{not json');
  await D.setInputFiles('#sfImport', bad);
  await until('bad import toast', async () => /JSON/.test(await toastText(D)), 5000);
  assert.equal(await D.locator('.stylecard').count(), 2);
});

await test('new reel: no style / saved style / create new; intensity enabled only with a style; the choice reaches the project', async () => {
  await D.goto(`${BASE}/#/projects`);
  await until('styles in the selector', async () => (await D.locator('#newStyle option').count()) >= 4, 5000);
  assert.equal(await D.locator('#newStyle').inputValue(), '');
  assert.ok(await D.locator('input[name=newIntensity]').first().isDisabled(), 'intensity off without a style');
  await D.selectOption('#newStyle', '__new');
  await until('to styles', async () => D.url().includes('#/styles'), 5000);
  await D.goto(`${BASE}/#/projects`);
  await until('options', async () => (await D.locator('#newStyle option').count()) >= 4, 5000);
  await D.selectOption('#newStyle', profileId);
  assert.ok(!(await D.locator('input[name=newIntensity]').first().isDisabled()), 'intensity on with a style');
  await D.check('input[name=newIntensity][value=strong]');
  await D.fill('#topic', 'ليه السما لونها أزرق؟');
  await D.selectOption('#seconds', '10');
  for (const s of await D.locator('[data-appr]').all()) await s.setChecked((await s.getAttribute('data-appr')) === 'storyboard');
  await D.click('#newSubmit');
  const first = await until('project created', async () => (await api('/api/projects')).projects[0], 10000);
  project = await until('storyboard review', async () => { const p = await api(`/api/projects/${first.id}`); return p.stages.storyboard.status === 'review' ? p : null; });
  assert.deepEqual(project.options.style, { profileId, intensity: 'strong' });
  assert.equal(project.style.plan.w, 1);
});

await test('project dialog: the consistency report is shown; changing the intensity changes the renderer values', async () => {
  const strong = project.edit.style;
  await D.click('#btnStyle');
  await D.waitForSelector('#psSel');
  await until('report loads', async () => D.locator('#psOut .report').count(), 20000);
  assert.match(await D.locator('#psOut .overall').textContent(), /\d+%/);
  assert.equal(await D.locator('#psOut .scores .score').count(), 4);
  await D.check('input[name=psInt][value=subtle]');
  await D.click('#psApply');
  const p = await until('subtle applied', async () => { const x = await api(`/api/projects/${project.id}`); return x.options.style.intensity === 'subtle' ? x : null; }, 10000);
  assert.equal(p.style.plan.w, 0.35);
  assert.ok(p.edit.style.transitionSec !== strong.transitionSec || p.edit.style.motion !== strong.motion || JSON.stringify(p.edit.style.palette) !== JSON.stringify(strong.palette), 'renderer values changed with the intensity');
  const rd = await api(`/api/projects/${project.id}/render-data`);
  assert.equal(rd.style.transitionSec, p.edit.style.transitionSec, 'the renderer receives the new value');
  await D.click('#psReport');
  await until('report again', async () => /خفيف/.test(await D.locator('#psOut .overall').textContent().catch(() => '')), 20000);
  await D.screenshot({ path: path.join(OUT, 'style-ui-report-desktop.png') });
  await D.click('#psAccept');
  await until('accepted', async () => (await api(`/api/projects/${project.id}`)).style?.accepted, 5000);
  await closeModal(D);
});

await test('mobile (390×844): library, profile screen and the new-reel selector fit the screen and work', async () => {
  const M = await newPage({ width: 390, height: 844 });
  await M.goto(`${BASE}/#/styles`);
  await M.waitForSelector('.stylecard');
  assert.ok(await noOverflow(M), 'no horizontal scroll on the library');
  const [cw, gw] = await M.evaluate(() => [document.querySelector('.stylecard').getBoundingClientRect().width, document.querySelector('#sfProfiles').getBoundingClientRect().width]);
  assert.ok(cw > gw * 0.9, `one card per row (${cw} of ${gw})`);
  await M.screenshot({ path: path.join(OUT, 'style-ui-library-mobile.png'), fullPage: true });
  await M.locator('.stylecard [data-a=open]').first().click();
  await M.waitForSelector('dialog.modal .anal');
  assert.ok(await noOverflow(M, 'dialog.modal .mbody'), 'profile screen fits');
  await M.screenshot({ path: path.join(OUT, 'style-ui-profile-mobile.png') });
  await closeModal(M);
  await M.goto(`${BASE}/#/projects`);
  await until('mobile selector', async () => (await M.locator('#newStyle option').count()) >= 4, 5000);
  await M.locator('#newStyle').scrollIntoViewIfNeeded();
  await M.selectOption('#newStyle', profileId);
  assert.ok(!(await M.locator('input[name=newIntensity]').first().isDisabled()));
  assert.ok(await noOverflow(M), 'no horizontal scroll on the projects page');
  await M.close();
});

await test('no JavaScript errors in the pages', async () => { assert.deepEqual(errors, []); });

await browser.close();
console.log(`\n${n} style UI tests passed${failed ? `, ${failed} FAILED` : ''} · screenshots in output/style-ui-*.png`);
stopAll();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exitCode = failed ? 1 : 0;
