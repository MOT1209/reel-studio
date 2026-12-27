// Verification tests for new templates (split, code), beat detection, style presets, and vault warm-up.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-enh-'));
process.env.RS_DATA_DIR = TMP;
process.env.RS_VAULT_DPAPI = '0';

const { TEMPLATES, ITEM_RANGE, repairStoryboard } = await import('../server/storyboard.mjs');
const { validateStoryboard } = await import('../server/scene-schema.mjs');
const { detectBeatsFromPcm } = await import('../server/beats.mjs');
const { listPresets, getPresetProfile, applyPreset } = await import('../server/style/presets.mjs');
const { validateProfile } = await import('../server/style/profile.mjs');
const { warmUp } = await import('../server/vault.mjs');

let n = 0;
function test(name, fn) {
  fn();
  n++;
  console.log('✔', name);
}

test('templates: split and code are registered and pass schema validation after repair', () => {
  assert.ok(TEMPLATES.includes('split'));
  assert.ok(TEMPLATES.includes('code'));
  assert.deepEqual(ITEM_RANGE.split, [2, 2]);
  assert.deepEqual(ITEM_RANGE.code, [1, 5]);
  const words = [
    { i: 0, text: 'أول', start: 0, end: 0.5 },
    { i: 1, text: 'ثاني', start: 0.5, end: 1.0 },
    { i: 2, text: 'ثالث', start: 1.0, end: 1.5 },
    { i: 3, text: 'رابع', start: 1.5, end: 2.0 },
    { i: 4, text: 'خامس', start: 2.0, end: 2.5 },
    { i: 5, text: 'سادس', start: 2.5, end: 3.0 },
  ];
  const raw = {
    scenes: [
      { type: 'compare', template: 'split', at: 0, title: 'قبل وبعد', items: [{ label: 'قبل', icon: 'x', at: 0 }, { label: 'بعد', icon: 'check', at: 1 }] },
      { type: 'process', template: 'code', at: 3, title: 'الأمر', items: [{ label: '$ npm start', icon: 'code', at: 3 }, { label: 'ready on 4301', icon: 'check', at: 4 }] },
    ],
    accents: [[1, 'accent']],
  };
  const { storyboard } = repairStoryboard(raw, words);
  assert.equal(storyboard.scenes[0].template, 'split');
  assert.equal(storyboard.scenes[1].template, 'code');
  const v = validateStoryboard(storyboard);
  assert.equal(v.ok, true, v.errors?.join('; '));
});

test('beats: silence returns empty beats and null bpm', () => {
  const sr = 16000;
  const pcm = Buffer.alloc(sr * 2 * 2); // 2 seconds of silence
  const r = detectBeatsFromPcm(pcm, sr);
  assert.equal(r.bpm, null);
  assert.equal(r.count, 0);
  assert.deepEqual(r.beats, []);
});

test('beats: synthetic 120 BPM click track is detected accurately', () => {
  const sr = 16000;
  const secs = 5;
  const pcm = Buffer.alloc(sr * secs * 2);
  // 120 BPM = one impulse every 0.5 s
  for (let beat = 0; beat < 10; beat++) {
    const startSample = Math.round((0.25 + beat * 0.5) * sr);
    for (let i = 0; i < 640 && startSample + i < sr * secs; i++) {
      const env = Math.exp(-i / 180);
      const val = Math.round(Math.sin(2 * Math.PI * 120 * (i / sr)) * env * 28000);
      pcm.writeInt16LE(Math.max(-32767, Math.min(32767, val)), (startSample + i) * 2);
    }
  }
  const r = detectBeatsFromPcm(pcm, sr);
  assert.ok(r.count >= 8 && r.count <= 11, `expected ~10 beats, got ${r.count}`);
  assert.ok(r.bpm >= 115 && r.bpm <= 125, `expected ~120 BPM, got ${r.bpm}`);
});

test('style presets: all 5 curated presets are valid against style-profile.schema.json', () => {
  const list = listPresets();
  assert.equal(list.length, 5);
  for (const item of list) {
    const prof = getPresetProfile(item.id);
    assert.ok(prof, `missing profile for ${item.id}`);
    const v = validateProfile(prof);
    assert.equal(v.ok, true, `${item.id}: ${v.errors.join('; ')}`);
  }
});

test('style presets: applyPreset saves a real profile into data/styles/profiles', () => {
  const saved = applyPreset('noir-science', { name: 'ستايل تجريبي' });
  assert.ok(saved.id);
  assert.equal(saved.name, 'ستايل تجريبي');
  assert.equal(saved.visual.theme, 'dark');
});

test('vault: warmUp returns true cleanly', () => {
  assert.equal(warmUp(TMP), true);
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n} enhancement tests passed`);
