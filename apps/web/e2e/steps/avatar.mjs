// The avatar against the real server, with the fake worker playing its voice and face (`tts`, `speak`, `prepare`,
// `voices`): the page at the legacy address /avatar/, a face uploaded and prepared, power on with its progress, a
// spoken line and a full turn through the language model (binary J / A / V frames decoded, sound scheduled, latency
// read out), a voice picked, interruption, the microphone and camera permission paths, a saved character, power off.
// The stand-in's pictures are not real JPEGs, so nothing can be drawn: the checks are on frames received, sound
// played and what the page shows, not on pixels.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BASE, HERE, sessionApi, sessionContext, shot, waitFor } from '../lib.mjs';

const LOOK_NAME = 'E2E face';
const OPENING = 'Welcome back. I am ready when you are.';
const root = (page) => page.getByTestId('avatar-root');
const attr = (page, name) => root(page).getAttribute(name);
const turns = async (page) => Number(await attr(page, 'data-turns'));
const waitTurns = (page, n, timeout = 120_000) => page.waitForFunction((want) => Number(document.querySelector('[data-testid=avatar-root]')?.getAttribute('data-turns')) >= want, n, { timeout });
const openGroup = async (page, id) => {
  const group = page.getByTestId(`avatar-group-${id}`);
  if (!(await group.evaluate((el) => el.open))) await group.locator('> summary').click();
  return group;
};
/**
 * Every frame of the turn streams a page receives, counted by kind from the bytes themselves. Done inside the page
 * (a second reader on a clone of the response): the browser's debugging protocol hands an event-stream body out as
 * text, which destroys the binary frames.
 */
async function watchTurns(ctx) {
  await ctx.addInitScript(() => {
    const wire = (window.__avatarWire = []);
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await realFetch(input, init);
      const url = typeof input === 'string' ? input : input.url ?? String(input);
      if (!url.endsWith('/v1/avatars/turn') || !response.ok) return response;
      const entry = { J: 0, A: 0, V: 0, bytes: 0, types: [], request: JSON.parse(init?.body ?? '{}'), ended: false };
      wire.push(entry);
      response.clone().arrayBuffer().then((buffer) => {
        const body = new Uint8Array(buffer);
        const view = new DataView(buffer);
        for (let at = 0; at + 5 <= body.length; ) {
          const kind = String.fromCharCode(body[at]);
          const length = view.getUint32(at + 1);
          if (kind === 'J') entry.types.push(JSON.parse(new TextDecoder().decode(body.subarray(at + 5, at + 5 + length))).type);
          entry[kind] = (entry[kind] ?? 0) + 1;
          at += 5 + length;
        }
        entry.bytes = body.length;
        entry.ended = true;
      }, () => { entry.ended = true; });
      return response;
    };
  });
  /** The streams seen so far (finished ones have `ended`). */
  return (page) => page.evaluate(() => window.__avatarWire ?? []);
}

export default function steps({ browser, state }) {
  let shared = null;
  /** One page for the whole area: the call is a live thing, and the steps follow one another in it. */
  const open = async () => {
    if (shared) return shared;
    const { ctx, problems, expect } = await sessionContext(browser, state, 'owner', { permissions: ['microphone', 'camera'] });
    const wire = await watchTurns(ctx);
    const page = await ctx.newPage();
    shared = { ctx, page, problems, expect, wire };
    return shared;
  };
  const check = (problems) => {
    if (problems.length) throw new Error(`unexpected: ${problems.splice(0).slice(0, 4).join(' | ')}`);
  };

  return [
    ['avatar: the legacy address /avatar/ serves the page; off, and honest about having no face yet', async () => {
      const api = await sessionApi(browser, state, 'owner');
      // A clean slate when the step is run again on the same server.
      await api.call('/v1/avatars/power', { body: { on: false } });
      for (const look of (await api.json('/v1/avatars/state')).looks) if (!look.builtin) await api.call(`/v1/avatars/looks/${look.id}`, { method: 'DELETE' });
      const { page, problems } = await open();
      await page.goto(`${BASE}/avatar/`);
      await root(page).waitFor();
      if ((await attr(page, 'data-power')) !== 'off') throw new Error('the avatar should be off at first');
      await page.getByText('No face exists on this server yet').waitFor();
      await page.getByTestId('avatar-phase').getByText(/^Off/).waitFor();
      await shot(page, 'avatar-off-dark');
      // The same experience is the Avatar tab of the studio.
      await page.goto(`${BASE}/studio/avatar`);
      await root(page).waitFor();
      await page.goto(`${BASE}/avatar/`);
      await root(page).waitFor();
      check(problems);
      return 'served at /avatar/ and /studio/avatar';
    }],

    ['avatar: upload a still as a new look (named in a dialog, poster made by the server)', async () => {
      const { page, problems } = await open();
      await openGroup(page, 'look');
      await page.getByTestId('avatar-look-file').setInputFiles({ name: 'face.png', mimeType: 'image/png', buffer: readFileSync(resolve(HERE, '../public/icon-512.png')) });
      await page.getByTestId('avatar-name-input').fill(LOOK_NAME);
      await page.getByTestId('avatar-name-confirm').click();
      const card = page.locator('.av-look--on', { hasText: LOOK_NAME });
      await card.waitFor({ timeout: 20_000 });
      // The poster the server made with ffmpeg is a real picture and is shown on the card and the stage.
      await card.locator('img').waitFor();
      await page.getByTestId('avatar-stage').locator('img.av-stage__poster').waitFor();
      await card.getByText('Prepared on first use').waitFor();
      await shot(page, 'avatar-look-added-dark');
      check(problems);
      const api = await sessionApi(browser, state, 'owner');
      const looks = (await api.json('/v1/avatars/state')).looks;
      if (looks.length !== 1 || looks[0].prepared) throw new Error(`expected one unprepared look, got ${JSON.stringify(looks)}`);
      state.avatarLook = looks[0].id;
      return `look ${looks[0].id}`;
    }],

    ['avatar: switch on (GPU, models, face prepared, with progress), then the opening line is spoken', async () => {
      const { page, problems, wire } = await open();
      // A fixed opening line: the first thing it says does not depend on the language model.
      await openGroup(page, 'rules');
      await page.getByTestId('avatar-field-opening').fill(OPENING);
      const before = await turns(page);
      await page.getByTestId('avatar-main').click();
      const progress = page.getByTestId('avatar-progress');
      await progress.waitFor();
      await progress.getByRole('progressbar').waitFor();
      await shot(page, 'avatar-starting-dark');
      await page.waitForFunction(() => document.querySelector('[data-testid=avatar-root]')?.getAttribute('data-power') === 'on', null, { timeout: 60_000 });
      await page.waitForFunction(() => document.querySelector('[data-testid=avatar-root]')?.getAttribute('data-look-ready') === '1', null, { timeout: 60_000 });
      await page.waitForFunction(() => document.querySelector('[data-testid=avatar-root]')?.getAttribute('data-live') === '1', null, { timeout: 20_000 });
      await waitTurns(page, before + 1);
      await page.getByTestId('avatar-transcript').getByText(OPENING).waitFor();
      const latency = await page.getByTestId('avatar-latency').evaluate((el) => ({ audio: Number(el.dataset.firstAudioMs), frame: Number(el.dataset.firstFrameMs) }));
      if (!(latency.audio > 0) || !(latency.frame > 0)) throw new Error(`no latency readout: ${JSON.stringify(latency)}`);
      await page.getByTestId('avatar-timings').getByText(/voice \d/).waitFor();
      const first = await waitFor(async () => (await wire(page)).find((w) => w.ended), { what: 'the turn stream to be read', timeout: 10_000 });
      if (first.request.say !== OPENING) throw new Error(`the opening line was not sent as say: ${JSON.stringify(first.request).slice(0, 200)}`);
      if (!(first.A >= 1 && first.V >= 5 && first.types.includes('seg') && first.types.at(-1) === 'done')) throw new Error(`unexpected stream: ${JSON.stringify({ ...first, request: undefined })}`);
      // The page counted the same frames the wire carried.
      await page.getByTestId('avatar-timings').getByText(new RegExp(`\\b${first.V} pictures`)).waitFor();
      await shot(page, 'avatar-live-dark');
      check(problems);
      const api = await sessionApi(browser, state, 'owner');
      const live = await api.json('/v1/avatars/state');
      if (live.power.gpu === null || !live.looks[0].prepared) throw new Error(`not running: ${JSON.stringify(live.power)}`);
      return `on GPU ${live.power.gpu}; opening line: ${first.A} sound + ${first.V} picture frames, first audio ${latency.audio} ms, first frame ${latency.frame} ms`;
    }],

    ['avatar: pick another voice and test it; the turn carries the choice', async () => {
      const { page, problems, wire } = await open();
      await openGroup(page, 'voice');
      // With the avatar on, the list comes from the voice worker.
      const select = page.getByTestId('avatar-field-voice');
      await select.locator('option[value="am_michael"]').waitFor({ state: 'attached', timeout: 15_000 });
      await select.selectOption('am_michael');
      const before = await turns(page);
      const sent = (await wire(page)).length;
      await page.getByTestId('avatar-voice-test').click();
      await waitTurns(page, before + 1);
      const test = await waitFor(async () => (await wire(page)).slice(sent).find((w) => w.ended), { what: 'the voice test stream', timeout: 10_000 });
      if (test.request.settings.voice !== 'am_michael' || !/^Hi, I'm /.test(test.request.say ?? '')) throw new Error(`the voice test did not carry the voice: ${JSON.stringify(test.request).slice(0, 300)}`);
      if (!(test.A >= 1 && test.V >= 5)) throw new Error('the voice test had no sound or pictures');
      check(problems);
      return `am_michael spoken: ${test.A} sound + ${test.V} picture frames`;
    }],

    ['avatar: a typed turn goes through the language model and comes back as text, sound and pictures', async () => {
      const { page, problems, wire } = await open();
      const before = await turns(page);
      const sent = (await wire(page)).length;
      await page.getByTestId('avatar-say').fill('Hello! Please greet me in one short sentence.');
      await page.getByTestId('avatar-send').click();
      const log = page.getByTestId('avatar-transcript');
      await log.locator('[data-who=you]', { hasText: 'Please greet me' }).waitFor({ timeout: 60_000 });
      await waitTurns(page, before + 1, 300_000);
      const turn = await waitFor(async () => (await wire(page)).slice(sent).find((w) => w.ended), { what: 'the turn stream', timeout: 10_000 });
      if (turn.request.text !== 'Hello! Please greet me in one short sentence.' || typeof turn.request.session !== 'string') throw new Error('the typed words were not sent as text');
      if (turn.types.includes('error')) throw new Error(`the turn failed: ${JSON.stringify(turn.types)}`);
      const reply = (await log.locator('[data-who=them]').last().innerText()).replace(/\s+/g, ' ');
      if (!turn.types.includes('text') || turn.A < 1 || turn.V < 1 || reply.length < 8) throw new Error(`no spoken reply: ${JSON.stringify({ J: turn.J, A: turn.A, V: turn.V })} "${reply}"`);
      const latency = await page.getByTestId('avatar-latency').evaluate((el) => ({ audio: Number(el.dataset.firstAudioMs), frame: Number(el.dataset.firstFrameMs) }));
      if (!(latency.audio > 0) || !(latency.frame > 0)) throw new Error(`no latency readout: ${JSON.stringify(latency)}`);
      await page.getByTestId('avatar-timings').getByText(/thought \d/).waitFor();
      await shot(page, 'avatar-turn-dark');
      check(problems);
      return `${turn.J} messages, ${turn.A} sound, ${turn.V} picture frames; first audio ${latency.audio} ms, first frame ${latency.frame} ms; reply "${reply.slice(0, 60)}"`;
    }],

    ['avatar: Stop cuts it off mid-sentence, and the next turn works', async () => {
      const { page, problems } = await open();
      const api = await sessionApi(browser, state, 'owner');
      await openGroup(page, 'rules');
      // A long line said word for word: several seconds of speech to interrupt.
      const long = 'This is a long line that I will not be allowed to finish. '.repeat(6).trim();
      await page.getByTestId('avatar-field-opening').fill(long);
      const before = await turns(page);
      await page.getByTestId('avatar-new').click();
      await page.getByTestId('avatar-caption').waitFor({ timeout: 30_000 });
      await page.getByTestId('avatar-phase').getByText('Speaking').waitFor();
      await shot(page, 'avatar-speaking-dark');
      await page.getByTestId('avatar-stop').click();
      await waitTurns(page, before + 1, 5_000);
      await page.getByTestId('avatar-caption').waitFor({ state: 'detached' });
      await page.getByTestId('avatar-stop').waitFor({ state: 'detached' });
      await page.getByTestId('avatar-transcript').getByText('(interrupted)').waitFor();
      // Nothing of the cancelled turn is left running on the worker.
      await waitFor(async () => (await api.json('/api/pool')).replicas.filter((r) => r.model === 'avatar').every((r) => r.busy === 0), { what: 'the avatar worker to be idle', timeout: 15_000 });
      await page.getByTestId('avatar-field-opening').fill(OPENING);
      await page.getByTestId('avatar-voice-test').click();
      await waitTurns(page, before + 2);
      check(problems);
      return 'stopped while speaking; worker idle; next line spoken';
    }],

    ['avatar: microphone and camera: hands-free or hold-to-talk when allowed, a clear fallback when not', async () => {
      const { page, problems } = await open();
      const allowed = await page.evaluate(() => (document.permissionsPolicy ?? document.featurePolicy)?.allowsFeature('microphone') ?? true);
      let note;
      if (allowed) {
        await page.getByTestId('avatar-mute').waitFor();
        await page.getByTestId('avatar-phase').getByText(/Listening|Hearing you|Thinking|Speaking/).waitFor();
        await openGroup(page, 'conversation');
        await page.getByTestId('avatar-group-conversation').getByRole('radio', { name: 'Hold to talk' }).click();
        await page.getByTestId('avatar-hold').waitFor();
        note = 'microphone open: hands-free with mute, and hold-to-talk';
      } else {
        // The server forbids the microphone on its pages: the page says so and typing still works (shown above).
        await page.getByTestId('avatar-mic-denied').getByText('Permissions-Policy').waitFor();
        await page.getByTestId('avatar-phase').getByText('Ready to type').waitFor();
        note = 'the server sends Permissions-Policy microphone=(): the page explains it and falls back to typing';
      }
      // The camera is asked for only after an explicit yes.
      await openGroup(page, 'vision');
      await page.getByTestId('avatar-group-vision').getByText('Let it see you (camera)').click();
      const dialog = page.getByRole('dialog', { name: 'Let the avatar see you?' });
      await dialog.waitFor();
      await shot(page, 'avatar-camera-consent-dark');
      await page.getByTestId('avatar-camera-no').click();
      await dialog.waitFor({ state: 'detached' });
      if (await page.getByTestId('avatar-group-vision').getByRole('switch', { name: 'Let it see you (camera)' }).isChecked()) throw new Error('declining should switch "Let it see you" off again');
      await shot(page, 'avatar-mic-dark');
      check(problems);
      return note;
    }],

    ['avatar: save the character, then switch off: the GPU is given back', async () => {
      const { page, problems, ctx } = await open();
      const api = await sessionApi(browser, state, 'owner');
      await page.getByTestId('avatar-preset-save').click();
      await page.getByTestId('avatar-name-input').fill('E2E character');
      await page.getByTestId('avatar-name-confirm').click();
      await page.locator('.av-chip--on', { hasText: 'E2E character' }).waitFor();
      const saved = (await api.json('/v1/avatars/presets')).presets.find((p) => p.name === 'E2E character');
      if (!saved || saved.builtin || saved.settings.voice !== 'am_michael') throw new Error(`the character was not saved with its settings: ${JSON.stringify(saved)?.slice(0, 200)}`);
      await shot(page, 'avatar-on-dark', { full: true });
      await page.getByTestId('avatar-off').click();
      await page.waitForFunction(() => document.querySelector('[data-testid=avatar-root]')?.getAttribute('data-power') === 'off', null, { timeout: 15_000 });
      await page.getByTestId('avatar-phase').getByText('Off · Turned off').waitFor();
      if ((await attr(page, 'data-live')) !== '0') throw new Error('the call should have ended with the power');
      const pool = await api.json('/api/pool');
      if ((pool.pinned ?? pool.config?.pinned ?? []).includes('avatar')) throw new Error('the avatar is still pinned in the pool');
      await api.call(`/v1/avatars/presets/${saved.id}`, { method: 'DELETE' });
      // The same page in the light theme and at phone width (off: a reload ends the call).
      await page.goto(`${BASE}/avatar/?theme=light`);
      await root(page).waitFor();
      await page.locator('.av-look', { hasText: LOOK_NAME }).locator('img').waitFor();
      await shot(page, 'avatar-off-light', { full: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await shot(page, 'avatar-phone-light', { full: true });
      await page.goto(`${BASE}/avatar/?theme=dark`);
      await root(page).waitFor();
      await shot(page, 'avatar-phone-dark', { full: true });
      check(problems);
      await ctx.close();
      shared = null;
      return 'character saved with the chosen voice; power off, call ended';
    }],
  ];
}
