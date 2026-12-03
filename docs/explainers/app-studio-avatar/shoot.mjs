#!/usr/bin/env node
// Takes the screenshots the Avatar studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7824 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-avatar/shoot.mjs [http://127.0.0.1:7824]
// Writes docs/explainers/app-studio-avatar/shots/*.jpg.
//
// The mock app has no avatar profiles or talking videos (`/v1/avatars/profiles`, `/v1/avatars/videos`), so this
// script answers those routes itself, in the page, with one example profile and its videos. The pages drawn are the
// real ones; only the data is this script's.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { shooter } from './shoot-kit.mjs';

const base = process.argv[2] ?? 'http://127.0.0.1:7824';
const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'shots');
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });

// The example person: the drawing in art/presenter.svg, as a picture and as a one-second video the page can show.
const work = mkdtempSync(join(tmpdir(), 'avatar-shoot-'));
const art = await browser.newPage({ viewport: { width: 960, height: 540 } });
await art.goto(pathToFileURL(join(here, 'art', 'presenter.svg')).href);
await art.screenshot({ path: join(work, 'p.png') });
await art.close();
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', join(work, 'p.png'), '-t', '1', '-c:v', 'libvpx', '-b:v', '400k', '-pix_fmt', 'yuv420p', join(work, 'p.webm')]);
const poster = `data:image/png;base64,${readFileSync(join(work, 'p.png')).toString('base64')}`;
const clip = `data:video/webm;base64,${readFileSync(join(work, 'p.webm')).toString('base64')}`;
rmSync(work, { recursive: true, force: true });

const page = await browser.newPage({ viewport: { width: 1320, height: 2700 }, deviceScaleFactor: 2 });

await page.addInitScript(({ poster, clip }) => {
  const now = Math.floor(Date.now() / 1000);
  const check = (id, label, status, value, unit, tip = '') => ({ id, label, status, value, unit, tip });
  const mkClip = (id, name, step, seconds, verdict, checks) => ({
    id, name, step, still: false, bytes: seconds * 900000, mime: 'video/mp4', uploaded_at: now - 86400, seconds,
    analysis: { state: 'done', job_id: null, verdict, checks, error: null }, file_url: '',
  });
  const good = [check('res', 'Resolution', 'good', 1080, 'p'), check('face', 'Face size', 'good', 340, 'px'), check('light', 'Lighting', 'good', 0.82, ''), check('sound', 'Sound', 'good', -18, 'dB')];
  const profile = {
    id: 'ap_demo0001', name: 'Me, studio look', owner: 'you', created_at: now - 90000, updated_at: now - 4000, framing: 'half_body', voice: null, settings: {},
    clips: [
      mkClip('c1', 'Talk to the camera', 'talk', 124, 'good', good),
      mkClip('c2', 'Talk with your hands', 'gestures', 61, 'good', good),
      mkClip('c3', 'Turn your head', 'turns', 22, 'ok', [...good.slice(0, 2), check('blur', 'Motion blur', 'ok', 0.41, '', 'Turn a little slower, or add light, so your face stays sharp.'), good[3]]),
      mkClip('c4', 'Expressions', 'expressions', 31, 'good', good),
      mkClip('c5', 'Listen quietly', 'idle', 21, 'good', good),
    ],
    readiness: { usable_seconds: 259, by_step: { talk: 124, gestures: 61, turns: 22, expressions: 31, idle: 21 }, instant_ready: true, train_ready: true, train_recommended: true, missing_steps: [] },
    prepare: { state: 'done', job_id: 'job_prep', error: null, segments: 86, kinds: null },
    trainings: [{ job_id: 'job_train1', state: 'succeeded', created_at: now - 50000, steps: 800, progress: 1, message: null, result: { train_seconds: 7260, footage_seconds: 259, final_loss: 0.0412 }, error: null, active: true }],
    active_training: 'job_train1', poster_url: poster, idle_url: clip, portrait_url: poster, live_looks: {},
  };
  const video = (id, name, state, extra = {}) => ({
    id, kind: 'avatar', model: 'latentsync', state, class: 'interactive', key_id: null, progress: state === 'succeeded' ? 1 : 0.42, message: state === 'succeeded' ? null : 'Lip-sync: part 1 of 2', outputs: [], error: null,
    params: { profile_id: profile.id, engine: 'lipsync', trained_with: 'job_train1' }, created_at: now - 3600, started_at: now - 3500, finished_at: state === 'succeeded' ? now - 3000 : null, op: 'video', files: [],
    metadata: state === 'succeeded' ? { seconds: 21, render_seconds: 545, seconds_per_video_second: 26, width: 1920, height: 1080, fps: 25 } : {}, name, favorite: false, has_thumb: false, parent_id: null, gpu: 1, replica: null, attempts: 1,
    queue_position: null, waiting_reason: null, status_url: '', events_url: '', profile_id: profile.id, ...(state === 'succeeded' ? { video_url: clip } : {}), ...extra,
  });
  const videos = [video('avv_welcome01', 'Welcome to the bakery', 'succeeded')];
  const target = (language, name, note = null) => ({ language, name, engine: 'chatterbox_mtl', engine_label: 'Chatterbox Multilingual', go_between: false, note });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const answer = async (method, path, init) => {
    if (path === '/v1/avatars/profiles' && method === 'GET') return json({ profiles: [profile] });
    if (path.startsWith('/v1/avatars/profiles/') && method === 'GET') return json(profile);
    if (path.startsWith('/v1/avatars/profiles/')) return json(profile);
    if (path === '/v1/avatars/videos' && method === 'GET') return json({ total: videos.length, videos });
    if (path === '/v1/avatars/videos' && method === 'POST') {
      const made = video('avv_new00001', 'Friday special', 'running');
      made.created_at = now;
      videos.unshift(made);
      return json(made);
    }
    if (/\/translate\/preview$/.test(path)) {
      return json({
        job_id: 'avv_welcome01', kind: 'avatar', language: 'es', source_language: 'en',
        source_text: 'Hi, welcome to the Moonlit Bakery. We bake through the night, so the bread is warm when you wake up.',
        text: 'Hola, bienvenidos a la Panadería Moonlit. Horneamos toda la noche, para que el pan esté caliente cuando despiertes.',
        target: target('es', 'Spanish'), model: 'qwen3.8-27b',
      });
    }
    if (/\/translate$/.test(path) && method === 'GET') {
      return json({
        job_id: 'avv_welcome01', kind: 'avatar', translatable: true, reason: null, source_engine: 'chatterbox', source_language: 'en',
        source_text: 'Hi, welcome to the Moonlit Bakery. We bake through the night, so the bread is warm when you wake up.',
        targets: [target('es', 'Spanish', 'Spoken in your cloned voice by Chatterbox Multilingual; the mouth is lip-synced again to the new speech.'), target('fr', 'French'), target('de', 'German'), target('it', 'Italian'), target('pt', 'Portuguese'), target('ja', 'Japanese')],
      });
    }
    if (/\/translate$/.test(path)) {
      const made = video('avv_es000001', 'Welcome to the bakery (Spanish)', 'succeeded');
      made.params = { ...made.params, translation: { language: 'Spanish' } };
      made.created_at = now;
      videos.unshift(made);
      return json({ jobs: [{ id: made.id, name: made.name }] });
    }
    return null;
  };
  // The mock server replaces window.fetch when the app starts; whatever it installs is wrapped here.
  let current = window.fetch;
  const wrap = (inner) => async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, location.origin);
    if (url.origin === location.origin && /^\/v1\/avatars\/(profiles|videos)/.test(url.pathname)) {
      const res = await answer((init?.method ?? 'GET').toUpperCase(), url.pathname, init);
      if (res) return res;
    }
    return inner(input, init);
  };
  Object.defineProperty(window, 'fetch', { configurable: true, get: () => current, set: (next) => { current = wrap(next); } });
}, { poster, clip });

const { shot, save } = shooter(page, out);
const btn = (name) => page.getByRole('button', { name }).first();

// ---- Live: switch on, say something.
await page.goto(`${base}/studio/avatar`);
await page.waitForSelector('[data-testid="avatar-main"]');
await page.waitForTimeout(1200);
const root = page.locator('[data-testid="avatar-root"]');
const liveMarks = {
  stage: '[data-testid="avatar-stage"]', main: '[data-testid="avatar-main"]', say: '[data-testid="avatar-say"]', send: '[data-testid="avatar-send"]',
  latency: '[data-testid="avatar-latency"]', transcript: '[data-testid="avatar-transcript"]', characters: '[data-testid="avatar-preset-maya-interviewer"]',
  faces: '[data-testid="avatar-group-look"]', addface: '[data-testid="avatar-look-add"]', voice: '[data-testid="avatar-group-voice"]', personality: '[data-testid="avatar-group-personality"]',
};
await shot('live-off', root, liveMarks);
await page.locator('[data-testid="avatar-main"]').click();
await page.waitForTimeout(6000);
await page.locator('[data-testid="avatar-say"]').fill('What should I ask in a job interview?');
await page.locator('[data-testid="avatar-send"]').click();
await page.waitForTimeout(4200);
await shot('live-on', root, liveMarks);
// The face while it talks: a few frames of the stage, for the mouth to move in the video.
for (let i = 1; i <= 4; i++) {
  await page.waitForTimeout(170);
  await shot(`face-${i}`, '[data-testid="avatar-canvas"]');
}
await page.locator('[data-testid="avatar-off"]').click().catch(() => {});
await page.waitForTimeout(500);

// ---- Prerecorded: the profile.
await page.getByText('Prerecorded: talking videos').click();
await page.waitForSelector('.mp-avs');
await page.waitForTimeout(1500);
const studio = page.locator('.mp-avs');
await page.getByRole('tab', { name: /Profiles/ }).click();
await page.waitForTimeout(1500);
await shot('profile', studio, {
  card: '.mp-avs-pcard', idle: '.mp-avs-detail__idle', ready: '.mp-avs-ready', record: btn('Record yourself'), upload: 'label.mp-btn', clips: '.mp-avs-clips',
  tip: '.mp-avs-clip__tip', live: btn('From my idle footage'), train: btn(/Start training/), trained: '.mp-avs-trainings',
});

// ---- Translate first, while no video is being made: the page reloads its lists every 3 s while one is, and that
// reload starts the Translate dialog again.
await page.getByRole('tab', { name: /Videos/ }).click();
await page.waitForTimeout(1200);
await page.getByRole('button', { name: /^Translate/ }).first().click();
await page.waitForSelector('[data-testid="translate-language"]');
await page.waitForTimeout(600);
const dialog = page.locator('[role="dialog"]').last();
await shot('translate', dialog, { language: '[data-testid="translate-language"]', edit: '[data-testid="translate-edit-first"]', now: '[data-testid="translate-now"]' });
await page.locator('[data-testid="translate-edit-first"]').click();
await page.waitForSelector('[data-testid="translate-make"]');
await page.waitForTimeout(700);
await shot('translate-text', dialog, { language: '[data-testid="translate-language"]', text: '[data-testid="translate-text"]', make: '[data-testid="translate-make"]' });
await page.locator('[data-testid="translate-make"]').click();
await page.waitForTimeout(1500);
await shot('videos-translated', studio, { first: page.locator('.mp-avs-vcard').first(), badge: page.getByText('translated: Spanish') });

// ---- A fresh page (the example data starts again), then the worked example: make a video.
await page.reload();
await page.waitForSelector('.mp-avs');
await page.waitForTimeout(1500);
await page.getByRole('tab', { name: /Make a video/ }).click();
await page.waitForTimeout(600);
const makeMarks = { who: page.locator('.mp-avs-make select').first(), script: page.locator('.mp-avs-make textarea').first(), voice: page.locator('.mp-avs-make select').nth(1), engine: page.getByText('Instant (your footage)', { exact: true }).first(), side: '.mp-avs-make__side', make: btn('Make the video') };
await shot('make-empty', studio, makeMarks);
await page.locator('.mp-avs-make textarea').first().fill('Hi, it is Friday, and that means cinnamon knots. They come out of the oven at seven. Come early: last week they were gone by nine.');
const voice = page.locator('.mp-avs-make select').nth(1);
const mine = await voice.locator('option').evaluateAll((os) => os.find((o) => /your voice/.test(o.textContent ?? ''))?.value ?? '');
if (mine) await voice.selectOption(mine);
await page.waitForTimeout(500);
await shot('make', studio, makeMarks);
await btn('Make the video').click();
await page.waitForTimeout(1500);
await shot('videos', studio, { first: page.locator('.mp-avs-vcard').first(), second: page.locator('.mp-avs-vcard').nth(1), translate: page.getByRole('button', { name: /^Translate/ }).first() });
save();
await browser.close();
console.log(`wrote the Avatar studio screenshots to ${out}`);
