// Lightweight beat & onset detection for music/audio assets using ffmpeg PCM decoding (no Python needed).
import { spawn } from 'node:child_process';
import { FFMPEG, trackChild } from './proc.mjs';

const SAMPLE_RATE = 16000;
const HOP_SAMPLES = 320; // 20 ms per frame
const MIN_GAP_SEC = 0.25; // max ~240 BPM

/**
 * Pure PCM beat/onset detector (16-bit signed LE mono PCM).
 * Returns { bpm: number|null, duration: number, beats: number[], count: number }.
 */
export function detectBeatsFromPcm(pcm, sampleRate = SAMPLE_RATE, { hop = HOP_SAMPLES, minGapSec = MIN_GAP_SEC, maxBeats = 2000 } = {}) {
  const totalSamples = Math.floor(pcm.length / 2);
  const duration = totalSamples / sampleRate;
  const frames = Math.floor(totalSamples / hop);
  if (frames < 4) return { bpm: null, duration: +duration.toFixed(3), beats: [], count: 0 };

  const rms = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const base = f * hop * 2;
    for (let i = 0; i < hop; i++) {
      const s = pcm.readInt16LE(base + i * 2) / 32768;
      sum += s * s;
    }
    rms[f] = Math.sqrt(sum / hop);
  }

  // Positive energy flux (onset strength)
  const flux = new Float32Array(frames);
  for (let f = 1; f < frames; f++) {
    const d = rms[f] - rms[f - 1];
    flux[f] = d > 0 ? d : 0;
  }

  // Global noise floor to skip silence
  let maxFlux = 0;
  for (let f = 0; f < frames; f++) if (flux[f] > maxFlux) maxFlux = flux[f];
  if (maxFlux < 0.005) return { bpm: null, duration: +duration.toFixed(3), beats: [], count: 0 };

  // Adaptive local threshold (moving average over ±0.4s)
  const win = Math.max(4, Math.round((0.4 * sampleRate) / hop));
  const minGapFrames = Math.max(1, Math.round((minGapSec * sampleRate) / hop));
  const beats = [];
  let lastBeat = -minGapFrames;

  for (let f = 1; f < frames - 1; f++) {
    if (f - lastBeat < minGapFrames) continue;
    // Local peak check
    if (flux[f] < flux[f - 1] || flux[f] < flux[f + 1]) continue;
    const lo = Math.max(0, f - win), hi = Math.min(frames - 1, f + win);
    let mean = 0;
    for (let k = lo; k <= hi; k++) mean += flux[k];
    mean /= hi - lo + 1;
    const threshold = Math.max(mean * 2.2, maxFlux * 0.14);
    if (flux[f] >= threshold) {
      beats.push(+((f * hop) / sampleRate).toFixed(3));
      lastBeat = f;
      if (beats.length >= maxBeats) break;
    }
  }

  // Estimate BPM from median inter-onset interval folded into [60, 180]
  let bpm = null;
  if (beats.length >= 2) {
    const gaps = [];
    for (let i = 1; i < beats.length; i++) {
      const g = beats[i] - beats[i - 1];
      if (g >= 0.2 && g <= 2.5) gaps.push(g);
    }
    if (gaps.length) {
      gaps.sort((a, b) => a - b);
      const med = gaps[Math.floor(gaps.length / 2)];
      let est = 60 / med;
      while (est < 60) est *= 2;
      while (est > 180) est /= 2;
      bpm = Math.round(est);
    }
  }

  return { bpm, duration: +duration.toFixed(3), beats, count: beats.length };
}

/** Decodes up to maxSeconds of an audio/video file to PCM via ffmpeg and detects beats. */
export async function analyzeBeats(file, { signal, maxSeconds = 600, timeoutMs = 60000 } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-i', file, '-t', String(maxSeconds), '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1'];
  const pcm = await new Promise((resolve, reject) => {
    const p = trackChild(spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
    const chunks = [];
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    timer.unref?.();
    const onAbort = () => p.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => { err += d; if (err.length > 8000) err = err.slice(-4000); });
    p.on('error', (e) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new Error('cancelled'));
      if (code !== 0) return reject(new Error(`ffmpeg exited ${code}: ${err.slice(-300)}`));
      resolve(Buffer.concat(chunks));
    });
  });
  return detectBeatsFromPcm(pcm, SAMPLE_RATE);
}
