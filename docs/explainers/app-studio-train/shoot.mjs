#!/usr/bin/env node
// Takes the screenshots the Train studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7824 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-train/shoot.mjs [http://127.0.0.1:7824]
// Writes docs/explainers/app-studio-train/shots/*.jpg and shots/coords.js.
import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shooter } from './shoot-kit.mjs';

const base = process.argv[2] ?? 'http://127.0.0.1:7824';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 3200 }, deviceScaleFactor: 2 });
page.setDefaultTimeout(20000);
const { shot, region, save } = shooter(page, out);
const id = (name) => `[data-testid="${name}"]`;
const studio = page.locator(id('training-studio'));
const tab = (name) => studio.getByRole('tab', { name }).first();
const btn = (name) => page.getByRole('button', { name }).first();
const step = async (name, fn) => {
  try {
    await fn();
  } catch (e) {
    console.warn(`  ${name}: ${e.message.split('\n')[0]}`);
  }
};

await page.goto(`${base}/studio/train`);
await page.waitForSelector(id('training-studio'));
await page.waitForTimeout(1800);
await shot('overview', studio, {
  tabs: tab(/Datasets/), gpus: id('tr-gpu-0'), gpu3: id('tr-gpu-3'), active: id('tr-active-tr_politetone01'), sft: id('tr-recipe-sft'), dpo: id('tr-recipe-dpo'), distill: id('tr-recipe-distill'), voice: id('training-voice-models'),
});

// ---- Datasets: the library, Hugging Face, making one.
await step('datasets', async () => {
  await tab(/Datasets/).click();
  await page.waitForTimeout(1200);
  await shot('datasets', studio, { library: id('ds-library'), bike: id('ds-card-ds_bikesupport01'), hf: page.getByText('Browse Hugging Face').first(), make: page.getByText('New dataset').first() });
});
await step('hugging face', async () => {
  await tab(/Datasets/).click();
  await page.getByText('Browse Hugging Face').first().click();
  await page.waitForTimeout(1500);
  await shot('datasets-hf', studio);
});
await step('new dataset', async () => {
  await page.getByText('New dataset').first().click();
  await page.waitForTimeout(1200);
  await shot('datasets-new', studio);
});

// ---- A new run, step by step.
await step('new run', async () => {
  await tab(/New run/).click();
  await page.waitForTimeout(1000);
  await page.locator(id('tr-method-sft')).click();
  await page.waitForTimeout(400);
  const marks = {
    steps: id('tr-step-method'), review: id('tr-step-review'), next: id('tr-next'), estimate: id('tr-estimate'), sft: id('tr-method-sft'),
    base: page.getByText('Qwen3 1.7B', { exact: true }).first(), data: page.getByText('Bike shop support').first(), start: btn(/Start training/),
  };
  await shot('run-1', studio, marks);
  for (let i = 2; i <= 5; i++) {
    await page.locator(id('tr-next')).click();
    await page.waitForTimeout(900);
    if (i === 3) {
      // The data step: the bike shop's support answers.
      await page.getByText('Bike shop support').first().click().catch(() => {});
      await page.waitForTimeout(500);
    }
    await shot(`run-${i}`, studio, marks);
  }
});

// ---- Runs: one training now, one finished; the finished one's export.
await step('runs', async () => {
  await tab(/Runs/).click();
  await page.waitForTimeout(1000);
  await shot('runs', studio, { adapter: id('tr-import-adapter'), mix: id('tr-mix-adapters'), running: id('tr-run-tr_politetone01'), done: id('tr-run-tr_bikesupport4b') });
  await page.locator(id('tr-run-tr_politetone01')).click();
  await page.waitForTimeout(1500);
  // The charts of a run in progress keep moving, so this one is a plain rectangle of the page: the top of the run.
  const box = await studio.boundingBox();
  await region('run-live', { x: box.x, y: box.y, width: box.width, height: 1160 }, { head: id('tr-run'), exportBtn: btn('Export'), loss: page.getByText('Loss', { exact: true }).first() });
});
await step('finished run', async () => {
  await tab(/Runs/).click();
  await page.waitForTimeout(600);
  await page.locator(id('tr-run-tr_bikesupport4b')).click();
  await page.waitForTimeout(1500);
  // Two rectangles of the finished run's page: its top, and what it learned (checkpoints, try it, exports).
  const box = await studio.boundingBox();
  await region('run-done', { x: box.x, y: box.y, width: box.width, height: 700 }, { exportBtn: btn('Export'), mix: btn(/Mix with/) });
  // The lower part is photographed in a shorter window, scrolled to: far down a very tall window the charts above
  // come out smeared over it.
  await page.setViewportSize({ width: 1320, height: 1300 });
  await page.locator(id('tr-evolve')).evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.mouse.wheel(0, -90);
  await page.waitForTimeout(900);
  const evolve = await page.locator(id('tr-evolve')).boundingBox();
  await region('run-learned', { x: box.x, y: evolve.y - 12, width: box.width, height: 760 }, {
    evolve: id('tr-evolve'), tryit: page.getByText('Try it', { exact: true }).first(), chat: btn(/Open in chat/),
  });
  await btn('Export').click();
  await page.waitForTimeout(900);
  await shot('export', page.locator('[role="dialog"]').last());
});
save();
await browser.close();
console.log(`wrote the Train studio screenshots to ${out}`);
