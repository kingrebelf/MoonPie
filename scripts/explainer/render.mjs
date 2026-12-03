#!/usr/bin/env node
// Renders a workflow explainer video: an animated HTML scene, frame by frame, plus spoken narration.
//
//   node scripts/explainer/render.mjs <scene-folder> <out.mp4> [--fps 30] [--size 1280x720] [--no-voice]
//
// The scene folder holds:
//   scene.html   the animation. It must define `window.DURATION` (seconds) and `window.seek(t)` that draws the
//                scene exactly as it looks at time t (no real-time animation: CSS animations are paused and driven
//                by seek, or everything is computed from t). Use relative paths for its images (UI screenshots taken
//                from the mock app, example results). It is opened from a file:// URL with no network.
//   narration.json  [{ "at": 0.5, "text": "..." }, ...]: lines spoken from second `at`. Optional.
//
// Narration comes from this Moon-Pie server's own speech route (Kokoro), so no outside service is used:
//   MOONPIE_URL (default http://127.0.0.1:8080) and MOONPIE_KEY_FILE (a file holding a key with the `voice` scope;
//   the key is read from the file and never printed). VOICE (default af_heart), SPEED (default 1).
// Writes <out.mp4> (H.264, yuv420p, AAC, faststart, CRF 28: keep it small, under 6 MB) and <out>.jpg (the poster,
// the frame at POSTER_AT seconds, default 40% of the way in).
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const [sceneDir, outFile] = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && args[i - 1] !== '--no-voice'));
if (!sceneDir || !outFile) {
  console.error('usage: render.mjs <scene-folder> <out.mp4> [--fps 30] [--size 1280x720] [--no-voice]');
  process.exit(2);
}
const fps = Number(flag('--fps', '30'));
const [width, height] = flag('--size', '1280x720').split('x').map(Number);
const withVoice = !args.includes('--no-voice');
const work = mkdtempSync(join(tmpdir(), 'explainer-'));

function run(cmd, argv, input) {
  return new Promise((ok, fail) => {
    const child = spawn(cmd, argv, { stdio: [input ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`${cmd} exited ${code}: ${err.slice(-800)}`))));
    if (input) input(child.stdin);
  });
}

async function speak(text, file) {
  const base = process.env.MOONPIE_URL ?? 'http://127.0.0.1:8080';
  const keyFile = process.env.MOONPIE_KEY_FILE;
  if (!keyFile) throw new Error('MOONPIE_KEY_FILE is not set (or pass --no-voice)');
  const key = readFileSync(keyFile, 'utf8').trim();
  const body = { input: text, voice: process.env.VOICE ?? 'af_heart', engine: 'kokoro', response_format: 'wav', speed: Number(process.env.SPEED ?? '1') };
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await fetch(`${base}/v1/audio/speech`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.ok) return writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const text503 = await res.text();
    if (res.status === 503 && /model_loading/.test(text503)) continue; // same request again: it keeps its place
    throw new Error(`speech failed: ${res.status} ${text503.slice(0, 300)}`);
  }
  throw new Error('speech: the voice model did not load');
}

try {
  // PLAYWRIGHT_CHROMIUM_PATH: a Chromium of your own when the one of this Playwright version is not installed.
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {});
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  await page.route(/^https?:/, (r) => r.abort());
  await page.goto(pathToFileURL(resolve(sceneDir, 'scene.html')).href);
  await page.waitForFunction(() => typeof window.seek === 'function' && typeof window.DURATION === 'number');
  await page.evaluate(() => document.fonts?.ready);
  const duration = await page.evaluate(() => window.DURATION);
  const frames = Math.round(duration * fps);
  const silent = join(work, 'video.mp4');
  await run('ffmpeg', ['-y', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-', '-c:v', 'libx264', '-preset', 'slow', '-crf', '28', '-pix_fmt', 'yuv420p', silent], async (stdin) => {
    for (let f = 0; f < frames; f++) {
      await page.evaluate((t) => window.seek(t), f / fps);
      stdin.write(await page.screenshot({ type: 'png' }));
    }
    stdin.end();
  });
  const posterAt = Number(process.env.POSTER_AT ?? duration * 0.4);
  await page.evaluate((t) => window.seek(t), posterAt);
  await page.screenshot({ path: outFile.replace(/\.mp4$/, '.jpg'), type: 'jpeg', quality: 82 });
  await browser.close();

  const narrationFile = join(sceneDir, 'narration.json');
  if (withVoice && existsSync(narrationFile)) {
    const lines = JSON.parse(readFileSync(narrationFile, 'utf8'));
    const inputs = [];
    const filters = [];
    for (const [i, line] of lines.entries()) {
      const wav = join(work, `line-${i}.wav`);
      await speak(line.text, wav);
      inputs.push('-i', wav);
      filters.push(`[${i + 1}:a]adelay=${Math.round(line.at * 1000)}|${Math.round(line.at * 1000)}[a${i}]`);
    }
    const mix = `${filters.join(';')};${lines.map((_, i) => `[a${i}]`).join('')}amix=inputs=${lines.length}:normalize=0,apad[aout]`;
    await run('ffmpeg', ['-y', '-i', silent, ...inputs, '-filter_complex', mix, '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart', outFile]);
  } else {
    await run('ffmpeg', ['-y', '-i', silent, '-c', 'copy', '-movflags', '+faststart', outFile]);
  }
  console.log(`wrote ${outFile} (${duration}s, ${frames} frames) and its poster`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
