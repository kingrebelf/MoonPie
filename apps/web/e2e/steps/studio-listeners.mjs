// The four `studio:<kind>` listeners (the legacy hostnames): each serves the focused single-studio page at `/`,
// behind an API key with the scope of that kind. Keys are made through the API as the owner; everything else is
// driven in the browser.
import { PORTS, context, saveState, sessionApi, shot, waitFor, settled } from '../lib.mjs';
import { THUMB_404, assertRan, item, playVideo, playWave, png, runJob, themed, viewImage, viewModel } from './studio.mjs';

const STUDIOS = [
  { kind: 'images', port: PORTS['images'], title: 'Image Studio' },
  { kind: '3d', port: PORTS['3d'], title: '3D Studio' },
  { kind: 'sound', port: PORTS['sound'], title: 'Sound Studio' },
  { kind: 'video', port: PORTS['video'], title: 'Video Studio' },
];
/** The key gate asks a result route of a job that does not exist whether the key holds the sound / video scope: 404 = yes. */
const origin = (studio) => `http://127.0.0.1:${studio.port}`;

export default function steps({ browser, state }) {
  const keyFor = (kind) => {
    const key = state.studioKeys?.[kind];
    if (!key) throw new Error(`no key for ${kind}: run the "studio-listeners: a key per studio" step first`);
    return key;
  };
  const finish = async (ctx, problems) => {
    await ctx.close();
    if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
  };
  const gateError = async (page) => (await page.getByTestId('studio-gate').getByRole('alert').innerText()).replace(/\s+/g, ' ').trim();
  const tryKey = async (page, key) => {
    await page.getByTestId('studio-key-input').fill(key);
    await page.getByTestId('studio-key-submit').click();
  };

  /** Gate, wrong key, right key, one job to completion, its viewer. */
  const studioStep = (studio) => [`studio-listeners: ${studio.kind} on :${studio.port} (key gate, a job, its viewer)`, async () => {
    const { ctx, problems, expect } = await context(browser);
    expect(THUMB_404);
    expect(new RegExp(`http 401: GET ${origin(studio)}/api/studio/v1/jobs\\?kind=[^&]+&limit=1$`));
    const page = await ctx.newPage();
    await page.goto(`${origin(studio)}/`);
    await page.getByTestId('studio-gate').waitFor({ timeout: 20_000 });
    const heading = await page.getByTestId('studio-gate').getByRole('heading').innerText();
    if (heading !== studio.title) throw new Error(`the gate is titled "${heading}", not "${studio.title}"`);
    await shot(page, `studio-listener-${studio.kind}-gate-dark`);

    await tryKey(page, 'mp_notarealkey_0000000000000000000000000000');
    await page.getByTestId('studio-gate').getByRole('alert').waitFor({ timeout: 15_000 });
    const wrong = await gateError(page);
    if (!/not known to this server/.test(wrong)) throw new Error(`unclear message for a wrong key: ${wrong}`);
    if (studio.kind === 'images') await shot(page, 'studio-listener-images-gate-wrong-key-dark');

    await tryKey(page, keyFor(studio.kind));
    await page.getByTestId('studio-header').waitFor({ timeout: 20_000 });
    await page.getByTestId('studio-gallery').waitFor({ timeout: 20_000 });
    // Only this studio: no tab strip, no way to another kind.
    if (await page.getByRole('navigation', { name: 'Studio' }).count()) throw new Error('the focused page shows the tab strip of the full app');

    let note;
    if (studio.kind === 'images') {
      await page.locator('[data-testid="studio-prompt"]:visible').fill('A paper boat in a rain gutter');
      const run = await runJob(page);
      note = await assertRan(page, run, 'image');
      const size = await viewImage(page, run.id);
      await shot(page, 'studio-listener-images-lightbox-dark');
      await page.keyboard.press('Escape');
      await page.getByTestId('lightbox').waitFor({ state: 'detached' });
      note = `${run.id}: ${note}; lightbox picture ${size.w}x${size.h}`;
    } else if (studio.kind === '3d') {
      // The image library is not mounted on this listener: the picker must not be offered.
      if (await page.getByRole('button', { name: 'Use an image from the gallery' }).count()) throw new Error('the 3D studio offers the image library, which this listener does not serve');
      await page.locator('.st-form:visible .st-drop input[type="file"]').first().setInputFiles({ name: 'disc.png', mimeType: 'image/png', buffer: png() });
      await page.locator('.st-drop__item:visible').first().waitFor({ timeout: 10_000 });
      const run = await runJob(page, { timeout: 180_000 });
      note = await assertRan(page, run, '3D');
      const model = await viewModel(page, run.id);
      await settled(page);
      await shot(page, 'studio-listener-3d-viewer-dark');
      note = `${run.id}: ${note}; canvas ${model.opaque} drawn pixels in ${model.colours} colours, ${model.triangles} triangles`;
    } else if (studio.kind === 'sound') {
      await page.locator('[data-testid="studio-prompt"]:visible').fill('Soft, bright confirmation chime');
      const run = await runJob(page);
      note = await assertRan(page, run, 'sound');
      const wave = await playWave(page, item(page, run.id));
      await shot(page, 'studio-listener-sound-playing-dark');
      note = `${run.id}: ${note}; waveform ${wave.columns} columns, playhead reached ${wave.time} s`;
    } else {
      await page.locator('[data-testid="studio-prompt"]:visible').fill('Campfire at night, sparks drifting up');
      const run = await runJob(page, { timeout: 180_000 });
      note = await assertRan(page, run, 'video');
      const video = await playVideo(page, run.id);
      await shot(page, 'studio-listener-video-playing-dark');
      note = `${run.id}: ${note}; video ${video.w}x${video.h} playing at ${video.t} s`;
    }

    // The key is kept for this tab (sessionStorage; localStorage only with "Remember on this device"): a reload goes
    // straight in. "Forget key" brings the gate back.
    await page.reload();
    await page.getByTestId('studio-header').waitFor({ timeout: 20_000 });
    await page.getByTestId('studio-forget').click();
    await page.getByTestId('studio-gate').waitFor({ timeout: 10_000 });
    const stored = await page.evaluate(() => localStorage.getItem('moonpie.studio.key') ?? sessionStorage.getItem('moonpie.studio.key'));
    if (stored !== null) throw new Error('the key is still stored after Forget key');
    await finish(ctx, problems);
    return `wrong key: "${wrong.slice(0, 60)}…"; ${note}; reload keeps the key, Forget key clears it`;
  }];

  return [
    ['studio-listeners: a key per studio (made through the API as the owner)', async () => {
      const api = await sessionApi(browser, state, 'owner');
      const keys = {};
      for (const studio of STUDIOS) {
        const res = await api.call('/api/keys', { body: { name: `E2E ${studio.kind} studio`, scopes: [studio.kind] } });
        if (!res.ok) throw new Error(`creating the ${studio.kind} key: ${res.status} ${await res.text()}`);
        const made = await res.json();
        if (JSON.stringify(made.api_key.scopes) !== JSON.stringify([studio.kind])) throw new Error(`the ${studio.kind} key has scopes ${made.api_key.scopes}`);
        keys[studio.kind] = made.key;
      }
      state.studioKeys = keys;
      saveState(state);
      return `4 keys, one scope each: ${STUDIOS.map((s) => `${s.kind} ${keys[s.kind].slice(0, 11)}…`).join(', ')}`;
    }],

    ...STUDIOS.map(studioStep),

    ['studio-listeners: a key of another kind is refused with the scope message', async () => {
      const studio = STUDIOS[2];
      const { ctx, problems, expect } = await context(browser);
      // The studio's own job list refuses a key of another service: that 403 is the scope check (no probe request).
      expect(new RegExp(`http 403: GET ${origin(studio)}/api/studio/v1/jobs\\?`));
      const page = await ctx.newPage();
      await page.goto(`${origin(studio)}/`);
      await page.getByTestId('studio-gate').waitFor({ timeout: 20_000 });
      await tryKey(page, keyFor('images'));
      await page.getByTestId('studio-gate').getByRole('alert').waitFor({ timeout: 15_000 });
      const text = await gateError(page);
      if (!/lacks the "sound" scope/.test(text)) throw new Error(`unclear message: ${text}`);
      if (await page.getByTestId('studio-header').count()) throw new Error('the studio opened with a key of another kind');
      await shot(page, 'studio-listener-sound-gate-wrong-scope-dark');
      await finish(ctx, problems);
      return `images key on the sound listener: "${text}"`;
    }],

    ['studio-listeners: /docs still serves the legacy API page on every listener', async () => {
      const seen = [];
      for (const studio of STUDIOS) {
        const res = await fetch(`${origin(studio)}/docs`);
        const html = await res.text();
        const title = html.match(/<title>([^<]+)<\/title>/)?.[1] ?? '';
        if (res.status !== 200 || !/Studio API$/.test(title) || !/<table>/.test(html) || /id="root"/.test(html)) throw new Error(`${studio.kind}: /docs answered ${res.status} "${title}"`);
        const openapi = await fetch(`${origin(studio)}/openapi.json`);
        if (!openapi.ok || !(await openapi.json()).paths) throw new Error(`${studio.kind}: /openapi.json is not the route list`);
        // The legacy job route keeps its legacy error body (not the unified one).
        const legacy = await fetch(`${origin(studio)}/v1/jobs/x`);
        const body = await legacy.json();
        if (legacy.status !== 401 || typeof body.detail !== 'string') throw new Error(`${studio.kind}: the legacy /v1 route answered ${legacy.status} ${JSON.stringify(body)}`);
        seen.push(`${studio.kind} "${title}"`);
      }
      return `${seen.join(', ')}; /openapi.json lists routes; legacy /v1 keeps its {"detail"} errors`;
    }],

    ['studio-listeners: screenshots (dark, light, phone)', async () => {
      const taken = [];
      for (const [mode, viewport, suffix] of [['dark', { width: 1440, height: 900 }, 'dark'], ['light', { width: 1440, height: 900 }, 'light'], ['dark', { width: 390, height: 844 }, 'phone-dark']]) {
        for (const studio of STUDIOS) {
          const { ctx, problems, expect } = await context(browser, { viewport });
          expect(THUMB_404);
          const page = await ctx.newPage();
          await page.goto(themed(`${origin(studio)}/`, mode));
          await page.getByTestId('studio-gate').waitFor({ timeout: 20_000 });
          if (suffix !== 'dark') {
            await shot(page, `studio-listener-${studio.kind}-gate-${suffix}`);
            taken.push(`gate-${suffix}`);
          }
          await tryKey(page, keyFor(studio.kind));
          await page.getByTestId('studio-gallery').waitFor({ timeout: 20_000 });
          await page.locator('[data-testid="gallery-item"]').first().waitFor({ timeout: 15_000 }).catch(() => undefined);
          await settled(page);
          await shot(page, `studio-listener-${studio.kind}-${suffix}`);
          taken.push(`${studio.kind}-${suffix}`);
          await finish(ctx, problems);
        }
      }
      return `${taken.length} screenshots`;
    }],

    ['studio-listeners: a key that made nothing sees an empty studio', async () => {
      // A fresh key sees only its own jobs: the designed empty state of each studio.
      const api = await sessionApi(browser, state, 'owner');
      const notes = [];
      for (const studio of STUDIOS) {
        const res = await api.call('/api/keys', { body: { name: `E2E ${studio.kind} empty`, scopes: [studio.kind] } });
        if (!res.ok) throw new Error(`creating a key: ${res.status}`);
        const made = await res.json();
        const { ctx, problems, expect } = await context(browser);
        const page = await ctx.newPage();
        await page.goto(`${origin(studio)}/`);
        await page.getByTestId('studio-gate').waitFor({ timeout: 20_000 });
        await tryKey(page, made.key);
        await page.getByTestId('studio-gallery').waitFor({ timeout: 20_000 });
        const count = await waitFor(async () => page.getByTestId('studio-gallery').getAttribute('data-count'), { timeout: 10_000, what: 'the gallery' });
        if (count !== '0') throw new Error(`${studio.kind}: a new key sees ${count} jobs of other keys`);
        await page.getByTestId('studio-gallery').locator('svg').first().waitFor({ timeout: 10_000 });
        await settled(page);
        await shot(page, `studio-listener-${studio.kind}-empty-dark`);
        notes.push(await page.getByTestId('studio-gallery').getByRole('heading', { level: 3 }).first().innerText().catch(() => studio.kind));
        await finish(ctx, problems);
        await api.call(`/api/keys/${made.api_key.id}`, { method: 'DELETE' });
      }
      return `empty galleries: ${notes.map((n) => `"${n}"`).join(', ')}`;
    }],
  ];
}
