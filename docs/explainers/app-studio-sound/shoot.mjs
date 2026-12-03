#!/usr/bin/env node
// Takes the screenshots the Sound studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7823 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-sound/shoot.mjs [http://127.0.0.1:7823]
// Writes docs/explainers/app-studio-sound/shots/*.jpg.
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

await page.goto(`${base}/studio/sound`);
await page.waitForSelector('[data-testid="gallery-item"]');
await page.waitForTimeout(900);
await page.locator('[data-testid="studio-prompt"]').fill('Old wooden door creaking open slowly');
await page.waitForTimeout(300);
await page.locator('.st-side__card').screenshot(jpg('form'));

// The gallery with the menu of one sound open (downloads, run again, new seed).
await page.getByRole('button', { name: /^Actions for Rain/ }).click();
await page.waitForTimeout(500);
const box = await page.locator('section.st-gallery').boundingBox();
await page.screenshot({ ...jpg('menu'), clip: { x: box.x, y: box.y + 95, width: box.width, height: 560 } });
await browser.close();
console.log(`wrote the Sound studio screenshots to ${out}`);
