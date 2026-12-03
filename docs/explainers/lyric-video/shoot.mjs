#!/usr/bin/env node
// Takes the screenshots the Lyric Video explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7813 --strictPort --host 127.0.0.1
//   node docs/explainers/lyric-video/shoot.mjs [http://127.0.0.1:7813]
// Writes docs/explainers/lyric-video/shots/*.jpg.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7813';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 1010 }, deviceScaleFactor: 2 });
const jpg = (name) => ({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 });
const seek = async (t) => {
  await page.evaluate((time) => {
    const audio = document.querySelector('[data-testid="lyric-audio"]');
    audio.currentTime = time;
    audio.dispatchEvent(new Event('seeked'));
  }, t);
  await page.waitForTimeout(300);
};

await page.goto(`${base}/workflows/lyric-video`);
await page.waitForSelector('[data-testid="lyric-song"]');
await page.waitForTimeout(900);
await page.locator('[data-testid="lyric-song"]', { hasText: 'Moonlit Bakery' }).screenshot(jpg('song'));
await page.locator('[data-testid="lyric-song"]', { hasText: 'Moonlit Bakery' }).locator('[data-testid="lyric-open"]').click();
await page.waitForSelector('[data-testid="lyric-audio"]', { timeout: 15000 });
const dialog = page.locator('.lv-dialog');
await seek(5.6);
await dialog.screenshot(jpg('karaoke-tall'));
await page.getByRole('radio', { name: '16:9' }).click();
await seek(13.6);
await dialog.screenshot(jpg('karaoke-wide'));
await page.locator('[data-testid="lyric-style-visualiser"]').click();
await page.getByRole('radio', { name: '1:1' }).click();
await page.waitForTimeout(800);
await seek(11.4);
await dialog.screenshot(jpg('visualiser-square'));
await page.locator('[data-testid="lyric-style-music_video"]').click();
await page.getByRole('radio', { name: '16:9' }).click();
await seek(19.4);
await dialog.screenshot(jpg('music-video'));
await page.locator('[data-testid="lyric-style-karaoke"]').click();
await page.getByRole('radio', { name: '9:16 tall' }).click();
await page.locator('[data-testid="lyric-render"]').click();
await page.waitForFunction(() => document.querySelector('[data-testid="lyric-made"] a'), null, { timeout: 40000 });
await page.waitForTimeout(4500); // the toast goes
await page.screenshot(jpg('page-made'));
await browser.close();
console.log(`wrote the Lyric Video screenshots to ${out}`);
