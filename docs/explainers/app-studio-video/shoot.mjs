#!/usr/bin/env node
// Takes the screenshots the Video studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7823 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-video/shoot.mjs [http://127.0.0.1:7823]
// Writes docs/explainers/app-studio-video/shots/*.jpg.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7823';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 2000 }, deviceScaleFactor: 2 });
const jpg = (name) => ({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 });
const open = async (query = '') => {
  await page.goto(`${base}/studio/video${query}`);
  await page.waitForSelector('[data-testid="gallery-item"]');
  await page.waitForTimeout(900);
};
const card = page.locator('.st-side__card');

// The form of a new clip.
await open();
await page.locator('[data-testid="studio-prompt"]').fill('A rainy alley at night, a wooden door opens and warm light spills out');
await page.waitForTimeout(300);
await card.screenshot(jpg('form'));

// The buttons under a clip, and the Extend dialog.
const first = page.locator('[data-testid="gallery-item"]').first();
const fb = await first.boundingBox();
await page.screenshot({ ...jpg('card-foot'), clip: { x: fb.x, y: fb.y + fb.height - 110, width: fb.width, height: 110 } });
await page.locator('[data-testid="clip-extend"]').first().click();
await page.waitForTimeout(600);
await page.locator('[role=dialog]').getByText('Smooth continuation').click();
await page.locator('[role=dialog] textarea').fill('Someone steps out onto the wet gravel and looks up at the rain');
await page.waitForTimeout(400);
await page.locator('[role=dialog]').screenshot(jpg('extend'));
await page.keyboard.press('Escape');

// The Recast mode of the form.
await open('?mode=recast');
await page.waitForSelector('[data-testid="recast-form"]');
await page.waitForTimeout(500);
await card.screenshot(jpg('recast'));
await browser.close();
console.log(`wrote the Video studio screenshots to ${out}`);
