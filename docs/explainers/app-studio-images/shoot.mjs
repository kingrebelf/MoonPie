#!/usr/bin/env node
// Takes the screenshots the Images studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7823 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-images/shoot.mjs [http://127.0.0.1:7823]
// Writes docs/explainers/app-studio-images/shots/*.jpg.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7823';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 1500 }, deviceScaleFactor: 2 });
const jpg = (name) => ({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 });
const open = async () => {
  await page.goto(`${base}/studio/images`);
  await page.waitForSelector('[data-testid="gallery-item"]');
  await page.waitForTimeout(900);
};

await open();
await page.screenshot({ ...jpg('page'), clip: { x: 0, y: 0, width: 1320, height: 742 } });
await page.locator('[data-testid="studio-prompt"]').fill('Friendly tin toy robot, front view, studio light');
await page.waitForTimeout(300);
await page.locator('.st-side__card').screenshot(jpg('form'));

// The Cutout mode of the form.
await page.locator('.st-side__card').getByText('Cutout', { exact: true }).click();
await page.waitForTimeout(500);
await page.locator('.st-side__card').screenshot(jpg('cutout'));

// The gallery with the Send to menu of the first picture open.
await open();
await page.locator('[data-testid="gallery-item"]').first().hover();
await page.locator('[data-testid="send-to"]').first().click();
await page.waitForTimeout(500);
const box = await page.locator('section.st-gallery').boundingBox();
await page.screenshot({ ...jpg('sendto'), clip: { x: box.x - 70, y: box.y + 100, width: box.width + 80, height: 480 } });
await browser.close();
console.log(`wrote the Images studio screenshots to ${out}`);
