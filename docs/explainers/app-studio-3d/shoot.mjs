#!/usr/bin/env node
// Takes the screenshots the 3D studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7823 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-3d/shoot.mjs [http://127.0.0.1:7823]
// Writes docs/explainers/app-studio-3d/shots/*.jpg.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7823';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 2400 }, deviceScaleFactor: 2 });
const jpg = (name) => ({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 });
const open = async () => {
  await page.goto(`${base}/studio/3d`);
  await page.waitForSelector('[data-testid="gallery-item"]');
  await page.waitForTimeout(900);
};

// The form: a gallery picture picked, then "Make side and back views first" switched on.
await open();
await page.getByRole('button', { name: 'Use an image from the gallery' }).click();
await page.locator('[role=dialog] button').filter({ hasText: /robot/i }).first().click();
await page.locator('[data-testid="multiview-option"] input[role=switch]').evaluate((e) => e.click());
await page.waitForSelector('[data-testid="multiview-setup"]');
await page.waitForTimeout(500);
await page.locator('.st-side__card').screenshot(jpg('form-views'));

// A model on the turntable with its workbench open (the scene draws its own turntable: the mock mesh is a ring).
await open();
await page.locator('[data-testid="asset-open"]').first().click();
await page.waitForTimeout(2500);
await page.getByRole('button', { name: /Export & parts/ }).click();
await page.waitForTimeout(1500);
const gallery = await page.locator('section.st-gallery').boundingBox();
await page.screenshot({ ...jpg('workbench'), clip: { x: gallery.x, y: gallery.y + 440, width: gallery.width, height: 1270 } });
await browser.close();
console.log(`wrote the 3D studio screenshots to ${out}`);
