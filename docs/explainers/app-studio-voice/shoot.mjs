#!/usr/bin/env node
// Takes the screenshots the Voice studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7824 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-voice/shoot.mjs [http://127.0.0.1:7824]
// Writes docs/explainers/app-studio-voice/shots/*.jpg and shots/coords.js.
import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shooter } from './shoot-kit.mjs';

const base = process.argv[2] ?? 'http://127.0.0.1:7824';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 2500 }, deviceScaleFactor: 2 });
const { shot, region, save } = shooter(page, out);
const id = (name) => `[data-testid="${name}"]`;
const form = page.locator(id('voice-form'));

/** The right-hand column (what was just spoken, the script board, the gallery), from the form's top down. */
async function column(name, height, marks) {
  await page.evaluate(() => document.querySelectorAll('*').forEach((el) => { if (el.scrollTop) el.scrollTop = 0; }));
  await page.waitForTimeout(150);
  const col = await page.locator(id('studio-gallery')).locator('xpath=..').boundingBox();
  await region(name, { x: col.x - 8, y: col.y - 8, width: col.width + 16, height }, marks);
}

await page.goto(`${base}/studio/voice`);
await page.waitForSelector(id('voice-text'));
await page.waitForTimeout(1200);
const formMarks = { text: id('voice-text'), tags: id('voice-insert-pause'), engine: id('voice-engine'), voices: id('voice-option'), warm: id('voice-preset-warm'), speed: id('voice-param-speed'), speak: id('voice-speak') };
await shot('form-empty', form, formMarks);

// ---- One take: a line, an expressive engine, a mood, Speak it.
await page.locator(id('voice-text')).fill('Good evening. [pause 300ms] The ovens are warm, and the first loaves are almost ready.');
await page.locator(id('voice-engine-change')).click();
await page.waitForTimeout(300);
await shot('engines', form, { list: id('voice-engine-kokoro'), chatterbox: id('voice-engine-chatterbox') });
await page.locator(id('voice-engine-chatterbox')).click();
await page.waitForTimeout(500);
await page.locator(id('voice-preset-warm')).click();
await page.waitForTimeout(400);
await shot('form-take', form, formMarks);
await page.locator(id('voice-speak')).click();
await page.waitForTimeout(5000);
await column('spoken', 520, { take: page.getByText('Take 1').first(), keep: page.getByRole('button', { name: /Keep/ }).first(), first: page.locator(id('gallery-item')).first() });

// ---- My voices: the cloned voice, cloning one.
await page.getByRole('tab', { name: /My voices/ }).click();
await page.waitForTimeout(600);
await shot('mine', form, { voice: id('voice-option'), clone: page.getByRole('button', { name: 'Clone a voice' }), profile: page.getByRole('button', { name: 'New voice profile' }) });
await page.getByRole('button', { name: 'Clone a voice' }).click();
await page.waitForTimeout(700);
const dialog = page.locator('[role="dialog"]').last();
await dialog.getByPlaceholder(/Narrator/).fill('Me on a good day');
await dialog.locator('input[type="checkbox"]').check({ force: true }).catch(() => {});
await page.waitForTimeout(300);
await shot('clone', dialog, { ways: dialog.getByText('Upload', { exact: true }).first(), name: dialog.getByPlaceholder(/Narrator/), consent: dialog.getByText(/I have the right/), go: dialog.getByRole('button', { name: 'Clone the voice' }) });
await page.keyboard.press('Escape');
await page.waitForTimeout(400);

// ---- A script with several voices, recorded as one file.
await page.getByText('Script & long text').click();
await page.waitForTimeout(500);
await page.locator(id('voice-script-example')).click();
await page.waitForTimeout(800);
await shot('script', form, { text: id('voice-script-text'), summary: id('voice-script-summary'), cast: id('voice-cast'), go: id('voice-script-go') });
await page.locator(id('voice-script-go')).click();
await page.waitForTimeout(4500);
await column('board', 520, { board: page.getByText(/parts ready/).first() });
await page.waitForTimeout(12000);
await column('board-done', 620, {});

save();
await browser.close();
console.log(`wrote the Voice studio screenshots to ${out}`);
