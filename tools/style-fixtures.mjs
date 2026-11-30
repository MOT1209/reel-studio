// Synthetic reference videos with KNOWN ground truth, made only from ffmpeg's built-in sources (no third-party
// footage): cut times, transition types, camera moves, caption placement and the music-bed level are all chosen
// here, so the analyzer can be measured against them. Used by tools/style-test.mjs and tools/style-e2e.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

function ff(args, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let e = ''; p.stderr.on('data', (d) => { e += d; });
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`ffmpeg ${c}: ${e.slice(-600)}`))));
  });
}
const VERSION = 2;
const sum = (a) => a.reduce((x, y) => x + y, 0);

/** Voice-like signal: band-limited noise with ~4 syllables/s and a pause every 3 s (true silence or not). */
const voice = (dur, level = 0.55) => `anoisesrc=d=${dur}:c=pink:r=48000:a=${level},highpass=f=250,lowpass=f=3400,volume='(0.04+0.96*abs(sin(2*PI*2*t)))*gt(mod(t\\,3)\\,0.5)':eval=frame`;
const WORDS = ['Light travels fast', 'Every cell', 'Water boils here', 'Why the sky', 'Tiny atoms move', 'Heat rises', 'One big idea', 'Count the stars'];

/**
 * fast: 9:16, 11 static shots joined by hard cuts (~1.1 s each), dark background with a coloured card,
 *       white captions with a black outline in the lower part, music bed ~16 dB under the voice.
 * slow: 16:9, 4 shots of 4.5 s with a slow Ken Burns zoom-in, joined by 0.6 s cross-fades; a boxed title at the
 *       top; voice only (silent pauses), no music.
 * mixed: 1:1, 5 still shots joined by wipe, slide, fade-to-black and zoom transitions; no audio.
 */
export async function makeFixtures(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const index = path.join(dir, 'fixtures.json');
  try { // reuse a complete set made earlier (same generator version)
    const old = JSON.parse(fs.readFileSync(index, 'utf8'));
    if (old.version === VERSION && [old.fast.file, old.slow.file, old.mixed.file, ...Object.values(old.broken), ...Object.values(old.fast.stems)].every((f) => fs.existsSync(f))) return old;
  } catch {}
  fs.copyFileSync(path.join(ROOT, 'assets', 'fonts', 'IBMPlexSansArabic-Bold.ttf'), path.join(dir, 'font.ttf'));
  const out = {};

  // ---- fast ----
  {
    const D = [0.9, 1.3, 0.7, 1.6, 1.1, 0.8, 1.4, 1.0, 1.2, 0.9, 1.1];
    const cards = ['F28A30', '27B8C7', 'F4F3EE', '5978FF', 'F28A30', '36C98F', '27B8C7', 'F4F3EE', 'F28A30', '5978FF', '36C98F'];
    const total = sum(D);
    const parts = D.map((d, k) => `color=c=0x0E1A24:s=540x960:r=30:d=${d},drawbox=x=${60 + (k % 3) * 20}:y=${200 + (k % 4) * 30}:w=${380 - (k % 2) * 60}:h=${330 + (k % 3) * 40}:color=0x${cards[k]}:t=fill,drawbox=x=${150 + (k % 5) * 25}:y=${300 + (k % 2) * 60}:w=120:h=120:color=0x${cards[(k + 3) % cards.length]}:t=fill,drawbox=x=0:y=ih*0.72:w=iw:h=ih*0.16:color=0xC8CED6:t=fill[v${k}]`);
    // captions on a light lower strip (so the black outline is visible), a new phrase every 1.5 s
    const caps = [];
    for (let t = 0, k = 0; t < total - 0.2; t += 1.5, k++) caps.push(`drawtext=fontfile=font.ttf:text='${WORDS[k % WORDS.length]}':fontsize=46:fontcolor=white:borderw=4:bordercolor=black:x=(w-tw)/2:y=h*0.79:enable='between(t,${t.toFixed(2)},${Math.min(total, t + 1.5).toFixed(2)})'`);
    const music = `sine=f=220:d=${total}:r=48000,volume=0.1[m1];sine=f=330:d=${total}:r=48000,volume=0.08[m2];[m1][m2]amix=inputs=2:normalize=0`;
    const fc = `${parts.join(';')};${D.map((_, k) => `[v${k}]`).join('')}concat=n=${D.length}:v=1:a=0,${caps.join(',')}[v];` +
      `${voice(total)}[vo];${music}[mu];[vo][mu]amix=inputs=2:normalize=0[a]`;
    await ff(['-filter_complex', fc, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-t', String(total), 'fast.mp4'], dir);
    // the two stems alone: the ground truth for the voice level and the music bed
    await ff(['-filter_complex', `${voice(total)},aresample=16000,aformat=sample_fmts=s16:channel_layouts=mono[a]`, '-map', '[a]', '-f', 's16le', 'fast-voice.pcm'], dir);
    await ff(['-filter_complex', `${music},aresample=16000,aformat=sample_fmts=s16:channel_layouts=mono[a]`, '-map', '[a]', '-f', 's16le', 'fast-music.pcm'], dir);
    let t = 0; const cuts = D.slice(0, -1).map((d) => +(t += d).toFixed(3));
    out.fast = { file: path.join(dir, 'fast.mp4'), duration: total, aspect: '9:16', shots: D, cuts, transitions: 'none', camera: 'static', caption: { position: 'bottom', outline: true, changeEvery: 1.5 }, music: true, bg: '#0E1A24',
      stems: { voice: path.join(dir, 'fast-voice.pcm'), music: path.join(dir, 'fast-music.pcm') } };
  }

  // ---- slow ----
  {
    const n = 4, d = 4.5, xf = 0.6, fps = 25;
    for (let k = 0; k < n; k++) await ff(['-f', 'lavfi', '-i', `testsrc2=s=1920x1080:r=1,hue=h=${k * 90}:s=${1 + k * 0.2}`, '-frames:v', '1', `still${k}.png`], dir);
    const ins = [];
    for (let k = 0; k < n; k++) ins.push('-i', `still${k}.png`);
    const zp = Array.from({ length: n }, (_, k) => `[${k}:v]zoompan=z='1+0.0016*on':d=${Math.round(d * fps)}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=960x540:fps=${fps},format=yuv420p,setsar=1[z${k}]`);
    let chain = '[z0]', fc = zp.join(';') + ';';
    for (let k = 1; k < n; k++) { fc += `${chain}[z${k}]xfade=transition=fade:duration=${xf}:offset=${(k * (d - xf)).toFixed(2)}[x${k}];`; chain = `[x${k}]`; }
    const total = n * d - (n - 1) * xf;
    fc += `${chain}drawbox=x=180:y=30:w=600:h=78:color=0x101418:t=fill,drawtext=fontfile=font.ttf:text='SLOW TITLE':fontsize=44:fontcolor=0xF4F3EE:x=(w-tw)/2:y=46[v];${voice(total, 0.6)}[a]`;
    await ff([...ins, '-filter_complex', fc, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-t', String(total), 'slow.mp4'], dir);
    const cuts = Array.from({ length: n - 1 }, (_, k) => +((k + 1) * (d - xf) + xf / 2).toFixed(3));
    out.slow = { file: path.join(dir, 'slow.mp4'), duration: total, aspect: '16:9', shots: null, cuts, transitions: 'fade', camera: 'zoom', title: { position: 'top', boxed: true }, music: false };
  }

  // ---- mixed transitions ----
  {
    const n = 5, d = 2.6, xf = 0.5, fps = 30, kinds = ['wipeleft', 'slideleft', 'fadeblack', 'zoomin'];
    const colors = ['0xE4572E', '0x2F6DB5', '0x2E9E6B', '0xF2E9D8', '0x7A3E9D'];
    const parts = colors.map((c, k) => `color=c=${c}:s=720x720:r=${fps}:d=${d},drawbox=x=${100 + k * 40}:y=${120 + k * 30}:w=300:h=260:color=0x${['FFFFFF', '000000', 'FFD400', '1F1B16', '00E0C0'][k]}:t=fill,drawgrid=w=90:h=90:t=3:c=0x000000@0.5,format=yuv420p,setsar=1[c${k}]`);
    let chain = '[c0]', fc = parts.join(';') + ';';
    for (let k = 1; k < n; k++) { fc += `${chain}[c${k}]xfade=transition=${kinds[k - 1]}:duration=${xf}:offset=${(k * (d - xf)).toFixed(2)}[m${k}];`; chain = `[m${k}]`; }
    fc = fc.replace(/;$/, '');
    const total = n * d - (n - 1) * xf;
    await ff(['-filter_complex', fc, '-map', chain, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-t', String(total), 'mixed.mp4'], dir);
    const cuts = Array.from({ length: n - 1 }, (_, k) => +((k + 1) * (d - xf) + xf / 2).toFixed(3));
    out.mixed = { file: path.join(dir, 'mixed.mp4'), duration: total, aspect: '1:1', cuts, transitionTypes: ['wipe', 'slide', 'fade', 'zoom'], music: false, hasAudio: false };
  }

  // ---- broken inputs ----
  const fast = fs.readFileSync(out.fast.file);
  fs.writeFileSync(path.join(dir, 'truncated.mp4'), fast.subarray(0, Math.floor(fast.length * 0.35))); // moov atom at the end is lost
  fs.writeFileSync(path.join(dir, 'garbage.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(4096, 7)]));
  fs.writeFileSync(path.join(dir, 'notes.mp4'), 'this is a text file, not a video\n'.repeat(20));
  await ff(['-f', 'lavfi', '-i', 'sine=f=440:d=2', '-c:a', 'libmp3lame', 'tone.mp3'], dir);
  out.broken = { truncated: path.join(dir, 'truncated.mp4'), garbage: path.join(dir, 'garbage.mp4'), text: path.join(dir, 'notes.mp4'), audioOnly: path.join(dir, 'tone.mp3') };
  out.version = VERSION;
  fs.writeFileSync(index, JSON.stringify(out, null, 1));
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const dir = process.argv[2] || path.join(ROOT, 'output', 'style-fixtures');
  const t = Date.now();
  const f = await makeFixtures(dir);
  console.log(JSON.stringify(f, null, 1), `\n${Date.now() - t} ms →`, dir);
}
