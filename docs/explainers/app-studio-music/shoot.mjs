#!/usr/bin/env node
// Takes the screenshots the Music studio explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7823 --strictPort --host 127.0.0.1
//   node docs/explainers/app-studio-music/shoot.mjs [http://127.0.0.1:7823]
// Writes docs/explainers/app-studio-music/shots/*.jpg.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7823';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 2600 }, deviceScaleFactor: 2 });
const jpg = (name) => ({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 });
const open = async () => {
  await page.goto(`${base}/studio/music`);
  await page.waitForSelector('[data-testid="gallery-item"]');
  await page.waitForTimeout(900);
};
const card = page.locator('.st-side__card');
const top = async (name, height) => {
  const b = await card.boundingBox();
  await page.screenshot({ ...jpg(name), clip: { x: b.x, y: b.y, width: b.width, height: Math.min(height, b.height) } });
};

// The form: models, lyrics, style.
await open();
await page.locator('[data-testid="music-lyrics"]').fill('[Verse]\nFlour on the window, moon on the rise\nThe ovens are humming their lullabies\n\n[Chorus]\nSleep now, the bread is warm\nMoonlit bakery, safe from the storm');
await page.locator('[data-testid="studio-prompt"]').fill('dreamy lo-fi lullaby, soft female vocal, warm piano');
await page.waitForTimeout(400);
await top('form', 900);

// "Write for me".
await open();
await page.locator('[data-testid="music-write-lyrics"]').first().click();
await page.waitForTimeout(500);
await page.locator('.st-side__card textarea').first().fill('A lullaby for a bakery at night');
await page.waitForTimeout(300);
await top('write', 740);

// The edit panel of a song (the scene draws the menu's tools itself).
await open();
await page.locator('[data-testid="music-edit-open"]').first().click();
await page.waitForTimeout(800);
await top('edit', 700);
await browser.close();
console.log(`wrote the Music studio screenshots to ${out}`);
