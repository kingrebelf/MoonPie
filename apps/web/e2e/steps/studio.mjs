// Studio on the full listener, as the owner: a job of every kind through the real UI against the fake workers,
// its progress, its result viewer; cancel mid-run; delete. Helpers here are shared with studio-listeners.mjs.
import { deflateSync } from 'node:zlib';
import { BASE, PORTS, saveState, sessionApi, sessionContext, shot, waitFor, settled } from '../lib.mjs';

/** A 3D job without a stored thumbnail answers 404 on `/thumb` by design (the viewer stores one on first open). */
export const THUMB_404 = /http 404: GET .*\/v1\/jobs\/[^/]+\/thumb$/;

/** A small valid PNG (a shaded disc on a transparent ground: the 3D route only takes cut-outs) to upload as the source of a 3D model. */
export function png(size = 96) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = y * (size * 4 + 1) + 1 + x * 4;
      const inside = Math.hypot(x - size / 2, y - size / 2) < size * 0.36;
      raw[at] = inside ? 210 - y : 236;
      raw[at + 1] = inside ? 120 + x : 232;
      raw[at + 2] = inside ? 70 : 226;
      raw[at + 3] = inside ? 255 : 0;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** `?theme=` is a page-only overlay of the theme store: nothing is stored or synced to the account. */
export const themed = (url, mode) => `${url}${url.includes('?') ? '&' : '?'}theme=${mode}`;

/**
 * Click Generate and follow the new job's card in the queue until it leaves it. Returns the job id, the states the
 * card showed, the distinct progress values and the activity texts.
 */
export async function runJob(page, { timeout = 120_000, onRunning } = {}) {
  const before = new Set(await page.getByTestId('job-card').evaluateAll((els) => els.map((el) => el.dataset.jobId)));
  await page.locator('[data-testid="studio-generate"]:visible').click();
  const id = await waitFor(async () => {
    // The server's refusal is shown next to the form: fail with its sentence instead of waiting.
    const error = page.locator('[data-testid="studio-form-error"]:visible');
    const refused = (await error.count()) ? await error.first().innerText() : '';
    if (refused) throw new Error(`the form says: ${refused.replace(/\s+/g, ' ')}`);
    return (await page.getByTestId('job-card').evaluateAll((els) => els.map((el) => el.dataset.jobId))).find((x) => !before.has(x));
  }, { timeout: 90_000, every: 100, what: 'the new job in the queue' });
  const card = page.locator(`[data-testid="job-card"][data-job-id="${id}"]`);
  const states = [];
  const progress = new Set();
  const texts = new Set();
  const end = Date.now() + timeout;
  let acted = false;
  for (;;) {
    const seen = await card.evaluate((el) => ({ state: el.dataset.state, progress: Number(el.dataset.progress), text: el.querySelector('[data-testid="job-activity"]')?.textContent ?? '' })).catch(() => null);
    if (!seen) break;
    if (states[states.length - 1] !== seen.state) states.push(seen.state);
    if (seen.state === 'running') progress.add(seen.progress);
    if (seen.text) texts.add(seen.text);
    if (seen.state === 'running' && onRunning && !acted && progress.size >= 2) {
      acted = true;
      await onRunning(card);
    }
    if (Date.now() > end) throw new Error(`job ${id} is still ${seen.state} after ${timeout / 1000} s`);
    await page.waitForTimeout(120);
  }
  return { id, states, progress: [...progress], texts: [...texts] };
}

export const item = (page, id) => page.locator(`[data-testid="gallery-item"][data-job-id="${id}"]`);

/** The job must have been seen running with a bar that moved, and must sit in the gallery as succeeded. */
export async function assertRan(page, run, what) {
  if (!run.states.includes('running')) throw new Error(`${what}: never seen running (${run.states.join(' > ')})`);
  if (run.progress.length < 2) throw new Error(`${what}: the progress bar did not move (${run.progress.join(', ')})`);
  await item(page, run.id).waitFor({ timeout: 15_000 });
  const state = await item(page, run.id).getAttribute('data-state');
  if (state !== 'succeeded') throw new Error(`${what}: finished as ${state}`);
  return `${run.states.join(' > ')}, progress ${Math.min(...run.progress)}..${Math.max(...run.progress)} %, "${run.texts.slice(-2).join('", "')}"`;
}

/** Open the lightbox of an image tile and check the full picture really decoded. */
export async function viewImage(page, id) {
  await item(page, id).getByTestId('image-open').click();
  const img = page.locator('[data-testid="lightbox-image"][data-full="true"]');
  await img.waitFor({ timeout: 20_000 });
  const size = await waitFor(() => img.evaluate((el) => (el.complete && el.naturalWidth > 0 ? { w: el.naturalWidth, h: el.naturalHeight } : null)), { timeout: 10_000, every: 150, what: 'the picture to decode' });
  return size;
}

/** Open a model on the turntable and check three.js drew something: read the canvas inside an animation frame. */
export async function viewModel(page, id) {
  await item(page, id).getByTestId('asset-open').click();
  const viewer = page.getByTestId('asset-stage').locator('[data-testid="glb-viewer"][data-status="ready"]');
  await viewer.waitFor({ timeout: 120_000 });
  const stats = await waitFor(() => viewer.locator('canvas').evaluate((canvas) => new Promise((resolve) => {
    // The viewer renders in its own animation frame; ours runs after it in the same frame, before the buffer is cleared.
    requestAnimationFrame(() => {
      const copy = document.createElement('canvas');
      copy.width = 160;
      copy.height = 120;
      const g = copy.getContext('2d');
      g.drawImage(canvas, 0, 0, copy.width, copy.height);
      const data = g.getImageData(0, 0, copy.width, copy.height).data;
      let opaque = 0;
      const colours = new Set();
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 200) {
          opaque += 1;
          colours.add(`${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`);
        }
      }
      resolve(opaque > 300 && colours.size >= 3 ? { opaque, colours: colours.size, width: canvas.width, height: canvas.height } : null);
    });
  })), { timeout: 15_000, every: 300, what: 'the model to be drawn on the canvas' });
  const triangles = (await viewer.innerText()).match(/([\d,]+)\s+triangles/)?.[1] ?? '?';
  return { ...stats, triangles };
}

/** A waveform row: peaks are drawn on its canvas, and pressing play moves the playhead. */
export async function playWave(page, scope) {
  const player = scope.getByTestId('wave-player').first();
  await player.waitFor({ timeout: 30_000 });
  const drawn = await waitFor(() => player.locator('canvas').evaluate((canvas) => {
    if (!canvas.width || !canvas.height) return null;
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    const columns = new Set();
    let tall = 0;
    const heights = new Map();
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 40) {
        const x = (i >> 2) % canvas.width;
        columns.add(x);
        heights.set(x, (heights.get(x) ?? 0) + 1);
      }
    }
    for (const h of heights.values()) if (h > canvas.height * 0.25) tall += 1;
    return columns.size > 20 ? { columns: columns.size, tall } : null;
  }), { timeout: 20_000, every: 300, what: 'the waveform to be drawn' });
  await player.getByRole('button', { name: /^Play/ }).click();
  const time = await waitFor(async () => {
    const t = Number(await player.getAttribute('data-time'));
    return t > 0.15 ? t : null;
  }, { timeout: 15_000, every: 100, what: 'the audio to play' });
  await player.getByRole('button', { name: /^Pause/ }).click().catch(() => undefined);
  return { ...drawn, time };
}

/** A clip card: ask for the video, check it decoded and that it plays. */
export async function playVideo(page, id) {
  await item(page, id).getByTestId('video-play').click();
  const video = item(page, id).locator('video');
  await video.waitFor({ timeout: 30_000 });
  return waitFor(() => video.evaluate((v) => (v.videoWidth > 0 && v.currentTime > 0.1 && !v.paused ? { w: v.videoWidth, h: v.videoHeight, t: Number(v.currentTime.toFixed(2)), d: v.duration } : null)), { timeout: 20_000, every: 150, what: 'the video to play' });
}

const done = async (ctx, problems) => {
  await ctx.close();
  if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
};

export default function steps({ browser, state }) {
  const open = async (path, options) => {
    const session = await sessionContext(browser, state, 'owner', options);
    session.expect(THUMB_404);
    const page = await session.ctx.newPage();
    await page.goto(`${BASE}${path}`);
    await page.getByTestId('studio-gallery').waitFor({ timeout: 20_000 });
    return { ...session, page };
  };
  const serverJob = async (id) => {
    const api = await sessionApi(browser, state, 'owner');
    const res = await api.call(`/v1/jobs/${id}`);
    return { status: res.status, job: res.ok ? await res.json() : null };
  };

  return [
    ['studio: image job with progress, then the lightbox', async () => {
      const { ctx, problems, page } = await open('/studio/images');
      await page.locator('[data-testid="studio-prompt"]:visible').fill('A lighthouse on a sea stack at dusk');
      const run = await runJob(page);
      const note = await assertRan(page, run, 'image');
      const size = await viewImage(page, run.id);
      await shot(page, 'studio-image-lightbox-dark');
      await page.keyboard.press('Escape');
      await page.getByTestId('lightbox').waitFor({ state: 'detached' });
      state.studioImage = run.id;
      saveState(state);
      await done(ctx, problems);
      return `${run.id}: ${note}; lightbox picture ${size.w}x${size.h}`;
    }],

    ['studio: 3D model from an uploaded cut-out, then the GLB in three.js', async () => {
      // The 3D route only takes cut-outs (transparent or black background). The fake cutout worker of the test
      // server writes no transparency, so "Send to 3D" from a library picture is refused there (see the next step);
      // an uploaded cut-out goes the whole way.
      const { ctx, problems, page } = await open('/studio/3d');
      await page.locator('.st-form:visible .st-drop input[type="file"]').first().setInputFiles({ name: 'disc.png', mimeType: 'image/png', buffer: png() });
      await page.locator('.st-drop__item:visible').first().waitFor({ timeout: 10_000 });
      const run = await runJob(page, { timeout: 180_000 });
      const note = await assertRan(page, run, '3D');
      const model = await viewModel(page, run.id);
      await settled(page);
      await shot(page, 'studio-3d-viewer-dark');
      const server = await serverJob(run.id);
      if (!server.job?.glb_url) throw new Error('the server lists no glb_url for the finished model');
      await done(ctx, problems);
      return `${run.id}: ${note}; canvas ${model.width}x${model.height} with ${model.opaque} drawn pixels in ${model.colours} colours, ${model.triangles} triangles`;
    }],

    ['studio: "Send to 3D" from a library image hands the picture to the 3D form and shows what the server answers', async () => {
      const { ctx, problems, page, expect } = await open('/studio/images');
      // With the fake cutout worker the server refuses (its cut-out has no transparency): a 4xx/5xx is expected here.
      expect(/http (422|502|503|400): POST .*\/v1\/images\/[^/]+\/to-3d$/);
      const tile = state.studioImage ? item(page, state.studioImage) : page.locator('[data-testid="gallery-item"][data-state="succeeded"]').first();
      await tile.waitFor({ timeout: 15_000 });
      await tile.hover();
      await tile.getByRole('button', { name: /^Send .* to 3D$/ }).click();
      await page.waitForURL(/\/studio\/3d/);
      await page.locator('.st-drop__item:visible').first().waitFor({ timeout: 15_000 });
      await page.locator('.st-form:visible').getByText('From the gallery', { exact: true }).waitFor();
      const request = page.waitForResponse((r) => /\/v1\/images\/[^/]+\/to-3d$/.test(r.url()) && r.request().method() === 'POST', { timeout: 200_000 });
      await page.locator('[data-testid="studio-generate"]:visible').click();
      const answer = await request;
      let note;
      if (answer.status() === 202) {
        const { job_id: id } = await answer.json();
        await page.locator(`[data-job-id="${id}"]`).first().waitFor({ timeout: 30_000 });
        note = `the server queued ${id} (background removed first)`;
      } else {
        const refused = page.locator('[data-testid="studio-form-error"]:visible');
        await refused.waitFor({ timeout: 10_000 });
        note = `the server answered ${answer.status()} and the form shows it: "${(await refused.innerText()).replace(/\s+/g, ' ').slice(0, 150)}"`;
      }
      await shot(page, 'studio-3d-from-library-dark');
      await done(ctx, problems);
      return note;
    }],

    ['studio: sound job, then waveform and playback', async () => {
      const { ctx, problems, page } = await open('/studio/sound');
      await page.locator('[data-testid="studio-prompt"]:visible').fill('Rain on a tin roof');
      const run = await runJob(page);
      const note = await assertRan(page, run, 'sound');
      const wave = await playWave(page, item(page, run.id));
      await shot(page, 'studio-sound-playing-dark');
      await done(ctx, problems);
      return `${run.id}: ${note}; waveform ${wave.columns} columns (${wave.tall} tall), playhead reached ${wave.time} s`;
    }],

    ['studio: video job, then the player', async () => {
      const { ctx, problems, page } = await open('/studio/video');
      await page.locator('[data-testid="studio-prompt"]:visible').fill('A fox trotting through fresh snow');
      const run = await runJob(page, { timeout: 180_000 });
      const note = await assertRan(page, run, 'video');
      const video = await playVideo(page, run.id);
      await shot(page, 'studio-video-playing-dark');
      await done(ctx, problems);
      return `${run.id}: ${note}; video ${video.w}x${video.h}, ${video.d} s, playing at ${video.t} s`;
    }],

    ['studio: speech answers with audio that plays', async () => {
      const session = await sessionContext(browser, state, 'owner');
      const page = await session.ctx.newPage();
      await page.goto(`${BASE}/studio/voice`);
      await page.getByTestId('voice-text').fill('Your render is ready. I saved it to the gallery.');
      await page.getByTestId('voice-speak').click();
      const take = page.getByTestId('voice-take');
      await take.waitFor({ timeout: 60_000 });
      const wave = await playWave(page, take);
      await shot(page, 'studio-voice-dark');
      // The line is also kept as a job and listed below.
      const rows = await waitFor(async () => (await page.locator('[data-testid="gallery-item"][data-kind="voice"][data-state="succeeded"]').count()) || null, { timeout: 15_000, what: 'the spoken line in the list' });
      await done(session.ctx, session.problems);
      return `played from the answer of the request: waveform ${wave.columns} columns, playhead reached ${wave.time} s; ${rows} line(s) listed`;
    }],

    ['studio: cancel a job mid-run, then delete it', async () => {
      const { ctx, problems, page } = await open('/studio/video');
      await page.locator('[data-testid="studio-prompt"]:visible').fill('Slow push-in on a ringed planet');
      let at = null;
      const run = await runJob(page, {
        onRunning: async (card) => {
          at = Number(await card.getAttribute('data-progress'));
          await card.getByTestId('job-cancel').click();
        },
      });
      if (at === null) throw new Error(`the job was never running long enough to cancel (${run.states.join(' > ')})`);
      const cancelled = item(page, run.id);
      await cancelled.waitFor({ timeout: 15_000 });
      const shown = await cancelled.getAttribute('data-state');
      if (shown !== 'cancelled') throw new Error(`the UI shows ${shown}, not cancelled`);
      if (!/Cancelled/.test(await cancelled.innerText())) throw new Error('the card does not say Cancelled');
      const server = await serverJob(run.id);
      if (server.job?.state !== 'cancelled') throw new Error(`the server says ${server.job?.state}`);
      await shot(page, 'studio-video-cancelled-dark');
      await cancelled.getByTestId('job-delete').click();
      await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await cancelled.waitFor({ state: 'detached', timeout: 15_000 });
      const after = await serverJob(run.id);
      if (after.status !== 404) throw new Error(`the server still answers ${after.status} for the deleted job`);
      const listed = await (await sessionApi(browser, state, 'owner')).json('/v1/jobs?kind=video&limit=200');
      if (listed.jobs.some((j) => j.id === run.id)) throw new Error('the deleted job is still in the list');
      await done(ctx, problems);
      return `${run.id}: cancelled at ${at} %, UI and server say cancelled; deleted, gone from the gallery, server answers 404`;
    }],

    ['studio: screenshots of every tab (dark, light, phone)', async () => {
      const taken = [];
      for (const [mode, viewport, suffix] of [['dark', { width: 1440, height: 900 }, 'dark'], ['light', { width: 1440, height: 900 }, 'light'], ['dark', { width: 390, height: 844 }, 'phone-dark']]) {
        const session = await sessionContext(browser, state, 'owner', { viewport });
        session.expect(THUMB_404);
        const page = await session.ctx.newPage();
        for (const tab of ['images', '3d', 'sound', 'video', 'voice', 'avatar']) {
          await page.goto(themed(`${BASE}/studio/${tab}`, mode));
          if (tab === 'avatar') await page.getByTestId('avatar-phase').waitFor({ timeout: 15_000 });
          else {
            await page.getByTestId('studio-gallery').waitFor({ timeout: 15_000 });
            await page.locator('[data-testid="gallery-item"]').first().waitFor({ timeout: 15_000 }).catch(() => undefined);
          }
          await settled(page);
          await shot(page, `studio-${tab}-${suffix}`);
          taken.push(`studio-${tab}-${suffix}`);
        }
        if (suffix === 'light' && state.studioImage) {
          await page.goto(themed(`${BASE}/studio/images?job=${state.studioImage}`, mode));
          await page.getByRole('dialog').waitFor({ timeout: 15_000 });
          await settled(page);
          await shot(page, 'studio-job-drawer-light');
          taken.push('studio-job-drawer-light');
        }
        await done(session.ctx, session.problems);
      }
      return `${taken.length} screenshots`;
    }],
  ];
}
