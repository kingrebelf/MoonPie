// Voice studio, as the owner, against the fake voice worker: clone a voice from an uploaded WAV (consent required),
// speak with it (the engine indicator turns to Chatterbox), pick an emotion preset, make three takes side by side
// and keep one; then the same page at phone width in both themes. Cloning runs ffmpeg in the server (no GPU).
import { BASE, saveState, sessionApi, sessionContext, shot, waitFor } from '../lib.mjs';
import { playWave } from './studio.mjs';

/**
 * A mono 16-bit WAV of continuous speech-like sound: a gliding tone with vowel-ish harmonics and syllable-rate
 * amplitude movement, never silent (the server's clean-up cuts silences, and at least 5 s must be left).
 */
export function speechyWav(seconds = 8, rate = 24000) {
  const n = Math.round(seconds * rate);
  const data = Buffer.alloc(44 + n * 2);
  const peak = 10 ** (-12 / 20);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const f0 = 140 + 30 * Math.sin(2 * Math.PI * 0.7 * t) + 15 * Math.sin(2 * Math.PI * 3.1 * t);
    phase += (2 * Math.PI * f0) / rate;
    const voice = Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.3 * Math.sin(3 * phase) + 0.15 * Math.sin(5 * phase);
    const syllables = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4 * t);
    const v = (voice / 1.95) * syllables * peak;
    data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), 44 + i * 2);
  }
  data.write('RIFF', 0, 'ascii');
  data.writeUInt32LE(36 + n * 2, 4);
  data.write('WAVEfmt ', 8, 'ascii');
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36, 'ascii');
  data.writeUInt32LE(n * 2, 40);
  return data;
}

const done = async (ctx, problems) => {
  await ctx.close();
  if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
};

export default function steps({ browser, state }) {
  const open = async (options = {}, query = '') => {
    const session = await sessionContext(browser, state, 'owner', options);
    const page = await session.ctx.newPage();
    await page.goto(`${BASE}/studio/voice${query}`);
    // At phone width the form lives in the (closed) bottom sheet: attached, not visible.
    await page.getByTestId('voice-form').first().waitFor({ state: 'attached', timeout: 20_000 });
    return { ...session, page };
  };

  return [
    ['voice: clone a voice from an uploaded recording, with consent', async () => {
      const { ctx, problems, page } = await open();
      await page.getByRole('tab', { name: /My voices/ }).click();
      await page.getByTestId('voice-clone-open').click();
      await page.getByTestId('voice-clone-file').setInputFiles({ name: 'me.wav', mimeType: 'audio/wav', buffer: speechyWav(8) });
      await page.getByTestId('voice-clone-name').fill('E2E narrator');
      // Without the consent box the form refuses.
      await page.getByTestId('voice-clone-create').click();
      await page.getByText(/right to use this voice/).last().waitFor();
      // The box is drawn over a hidden native checkbox: click its label, as a person does.
      const consent = page.getByTestId('voice-clone-consent').getByText(/I have the right to use this voice/);
      await consent.scrollIntoViewIfNeeded();
      await consent.click();
      if (!(await page.getByTestId('voice-clone-consent').locator('input[type="checkbox"]').isChecked())) throw new Error('the consent box did not tick');
      await page.getByTestId('voice-clone-create').click();
      const result = page.getByTestId('voice-clone-result');
      await result.waitFor({ timeout: 60_000 });
      const said = (await result.innerText()).replace(/\s+/g, ' ').slice(0, 120);
      await shot(page, 'voice-clone-done-dark');
      await page.getByTestId('voice-clone-done').click();
      const engine = page.getByTestId('voice-engine');
      await waitFor(async () => ((await engine.getAttribute('data-engine')) === 'chatterbox' ? true : null), { timeout: 10_000, what: 'the engine indicator to show Chatterbox' });
      const api = await sessionApi(browser, state, 'owner');
      const list = await (await api.call('/v1/audio/voices')).json();
      const mine = (list.library ?? []).find((v) => v.name === 'E2E narrator');
      if (!mine) throw new Error('the new voice is not in GET /v1/audio/voices');
      if (!mine.consent?.given) throw new Error('the consent was not stored with the voice');
      state.voiceClone = mine.id;
      saveState(state);
      await done(ctx, problems);
      return `${mine.id}: ${mine.seconds} s kept; engine indicator Chatterbox; "${said}"`;
    }],

    ['voice: speak with the clone, Excited preset, three takes side by side, keep one', async () => {
      const { ctx, problems, page } = await open();
      await page.getByRole('tab', { name: /My voices/ }).click();
      const option = page.locator(`[data-testid="voice-option"][data-voice-id="${state.voiceClone}"]`);
      await option.click();
      await page.getByTestId('voice-text').fill('Three takes of one line. [pause 300ms] Pick the *best* one.');
      await page.getByTestId('voice-preset-excited').click();
      const note = await page.getByTestId('voice-preset-note').innerText();
      await page.getByRole('radiogroup', { name: 'How many takes' }).getByRole('radio', { name: '3' }).click();
      await page.getByTestId('voice-speak').click();
      const board = page.getByTestId('voice-take');
      await board.waitFor({ timeout: 60_000 });
      const cards = board.getByTestId('voice-take-card');
      await waitFor(async () => ((await board.locator('[data-testid="voice-take-card"][data-state="done"]').count()) === 3 ? true : null), { timeout: 90_000, what: 'three finished takes' });
      const seeds = await cards.evaluateAll((els) => els.map((el) => el.getAttribute('data-seed')));
      if (new Set(seeds).size !== 3) throw new Error(`takes share a seed: ${seeds.join(', ')}`);
      const wave = await playWave(page, cards.nth(0));
      await cards.nth(1).getByTestId('voice-take-keep').click();
      await waitFor(async () => ((await cards.nth(1).getAttribute('class'))?.includes('is-kept') ? true : null), { timeout: 5000, what: 'the kept take' });
      await shot(page, 'voice-takes-dark');
      await page.goto(`${BASE}/studio/voice?theme=light`);
      await page.locator('[data-testid="voice-form"]:visible').waitFor();
      await shot(page, 'voice-form-light');
      await done(ctx, problems);
      return `seeds ${seeds.join(', ')}; take 1 played to ${wave.time} s; preset note "${note.slice(0, 80)}"`;
    }],

    ['voice: engines: Chatterbox Multilingual in German, CosyVoice with an instruction, the IndexTTS-2 licence gate', async () => {
      const { ctx, problems, page } = await open();
      const sent = [];
      page.on('request', (req) => { if (req.method() === 'POST' && req.url().endsWith('/v1/audio/speech')) sent.push(req.postDataJSON()); });
      const engine = async (id) => {
        if (!(await page.getByTestId(`voice-engine-${id}`).isVisible())) await page.getByTestId('voice-engine-change').click();
        await page.getByTestId(`voice-engine-${id}`).click();
      };
      const speak = async (text) => {
        const before = sent.length;
        await page.getByTestId('voice-text').fill(text);
        await page.getByTestId('voice-speak').click();
        await waitFor(async () => (sent.length > before && (await page.locator('[data-testid="voice-take"] [data-testid="voice-take-card"][data-state="done"]').count()) ? true : null), { timeout: 90_000, what: 'a finished take' });
        return sent[sent.length - 1];
      };
      // The engine list: CosyVoice installed, IndexTTS-2 not.
      await page.getByTestId('voice-engine-change').click();
      const cosyAvailable = await page.getByTestId('voice-engine-cosyvoice').getAttribute('data-available');
      const indexAvailable = await page.getByTestId('voice-engine-indextts').getAttribute('data-available');
      if (cosyAvailable !== 'true' || indexAvailable !== 'false') throw new Error(`availability: cosyvoice ${cosyAvailable}, indextts ${indexAvailable}`);
      await shot(page, 'voice-engines-dark');
      // Chatterbox Multilingual, German, with the clone.
      await engine('chatterbox_mtl');
      await page.getByRole('tab', { name: /My voices/ }).click();
      await page.locator(`[data-testid="voice-option"][data-voice-id="${state.voiceClone}"]`).click();
      await page.getByTestId('voice-mtl-language').selectOption('de');
      const mtl = await speak('Guten Morgen. Hier ist, was über Nacht passiert ist.');
      if (mtl.engine !== 'chatterbox_mtl' || mtl.language !== 'de' || mtl.voice !== state.voiceClone) throw new Error(`multilingual request: ${JSON.stringify(mtl)}`);
      // CosyVoice: an official instruction chip and a vocal tag.
      await engine('cosyvoice');
      await page.getByTestId('voice-cosyvoice-panel').waitFor();
      await page.getByTestId('voice-instruct-happy').click();
      await page.getByTestId('voice-text').fill('What a day. ');
      await page.getByTestId('voice-insert-laughter').click();
      const text = await page.getByTestId('voice-text').inputValue();
      const cosy = await speak(`${text} I did not expect that.`);
      if (cosy.engine !== 'cosyvoice' || cosy.instruct !== '请非常开心地说一句话。' || !cosy.input.includes('[laughter]')) throw new Error(`cosyvoice request: ${JSON.stringify(cosy)}`);
      await page.getByTestId('voice-cosyvoice-panel').scrollIntoViewIfNeeded();
      await shot(page, 'voice-cosyvoice-dark');
      // IndexTTS-2: the licence gate first, then its panel; it cannot speak here (not installed).
      await engine('indextts');
      const gate = page.getByTestId('voice-licence-gate');
      await gate.waitFor();
      const note = (await gate.innerText()).replace(/\s+/g, ' ').slice(0, 90);
      await shot(page, 'voice-indextts-licence-dark');
      if (!(await page.getByTestId('voice-licence-accept').isDisabled())) throw new Error('the licence button works without the box ticked');
      await gate.getByText(/non-commercial purposes only/).click();
      await page.getByTestId('voice-licence-accept').click();
      await page.getByTestId('voice-indextts-panel').waitFor();
      const problem = await page.getByTestId('voice-problem').innerText();
      if (!/not installed/i.test(problem)) throw new Error(`expected "not installed", got: ${problem}`);
      if (!(await page.getByTestId('voice-speak').isDisabled())) throw new Error('Speak is enabled for an engine that is not installed');
      await page.getByTestId('voice-indextts-panel').scrollIntoViewIfNeeded();
      await shot(page, 'voice-indextts-dark');
      await done(ctx, problems);
      return `chatterbox_mtl de: ${mtl.repetition_penalty} rep, preset ${mtl.preset}; cosyvoice instruct ${cosy.instruct}; gate "${note}"; indextts: ${problem.slice(0, 60)}`;
    }],

    ['voice: engine picker, CosyVoice and IndexTTS-2 panels at desktop and 375 px, light and dark', async () => {
      const notes = [];
      for (const [vp, options] of [['desktop', {}], ['phone', { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true }]]) {
        for (const theme of ['light', 'dark']) {
          const { ctx, problems, page } = await open(options, `?theme=${theme}`);
          const scope = vp === 'phone' ? '[data-testid="voice-form"]:visible ' : '';
          if (vp === 'phone') {
            await page.getByRole('button', { name: /New line/ }).click();
            await page.locator('[data-testid="voice-form"]:visible').waitFor();
          }
          const q = (id) => page.locator(`${scope}[data-testid="${id}"]`).first();
          await q('voice-engine-change').click();
          await page.waitForTimeout(400);
          await q('voice-engine-change').scrollIntoViewIfNeeded();
          await shot(page, `voice-engines-${vp}-${theme}`);
          await q('voice-engine-cosyvoice').click();
          await q('voice-instruct-soft').click();
          await q('voice-cosyvoice-panel').scrollIntoViewIfNeeded();
          await page.waitForTimeout(500);
          await shot(page, `voice-cosyvoice-${vp}-${theme}`);
          await q('voice-engine-change').click();
          await q('voice-engine-indextts').click();
          await page.getByTestId('voice-licence-gate').waitFor();
          await page.getByTestId('voice-licence-gate').getByText(/non-commercial purposes only/).click();
          await page.getByTestId('voice-licence-accept').click();
          await q('voice-indextts-panel').scrollIntoViewIfNeeded();
          await page.waitForTimeout(500);
          await shot(page, `voice-indextts-${vp}-${theme}`);
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          if (overflow > 1) problems.push(`horizontal overflow of ${overflow}px (${vp} ${theme})`);
          await done(ctx, problems);
          notes.push(`${vp} ${theme} ok`);
        }
      }
      return notes.join('; ');
    }],

    ['voice: the studio at phone width, dark and light', async () => {
      const notes = [];
      for (const theme of ['dark', 'light']) {
        const { ctx, problems, page } = await open({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true }, `?theme=${theme}`);
        await page.getByRole('button', { name: /New line/ }).click();
        await page.locator('[data-testid="voice-form"]:visible').waitFor({ timeout: 10_000 });
        await page.locator('[data-testid="voice-preset-calm"]:visible').click();
        await page.locator('[data-testid="voice-preset-calm"][aria-checked="true"]:visible').waitFor();
        await page.waitForTimeout(600); // let the chip colours finish their transition before the picture
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (overflow > 1) problems.push(`horizontal overflow of ${overflow}px at 375 px (${theme})`);
        await shot(page, `voice-phone-${theme}`);
        await done(ctx, problems);
        notes.push(`${theme}: no overflow`);
      }
      // Leave the server as we found it.
      if (state.voiceClone) {
        const api = await sessionApi(browser, state, 'owner');
        const res = await api.call(`/v1/audio/voices/${state.voiceClone}`, { method: 'DELETE' });
        notes.push(`clone deleted: ${res.status}`);
      }
      return notes.join('; ');
    }],
  ];
}
