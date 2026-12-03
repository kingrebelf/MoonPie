#!/usr/bin/env node
// Takes the screenshots the Foley explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7813 --strictPort --host 127.0.0.1
//   node docs/explainers/foley/shoot.mjs [http://127.0.0.1:7813]
// Writes docs/explainers/foley/shots/*.jpg.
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

await page.goto(`${base}/studio/video`);
await page.waitForSelector('[data-testid="gallery-item"]');
await page.waitForTimeout(900);
await page.locator('[data-testid="gallery-item"]', { hasText: 'Rainy alley' }).first().screenshot(jpg('card'));

await page.goto(`${base}/workflows/foley`);
await page.waitForSelector('[data-testid="foley-pick"]');
await page.waitForTimeout(900);
await page.locator('[data-testid="foley-pick"]', { hasText: 'Rainy alley' }).first().locator('[data-testid="foley-open"]').click();
await page.waitForSelector('[data-testid="foley-cue"]', { timeout: 10000 });
await page.waitForTimeout(600);
const dialog = page.locator('.fo-dialog');
await dialog.screenshot(jpg('sheet'));
// Drag the door cue half a second later.
const bar = page.locator('[data-testid="foley-bar"][data-cue="c2"]');
const box = await bar.boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.mouse.down();
await page.mouse.move(box.x + box.width / 2 + 62, box.y + box.height / 2, { steps: 6 });
await page.mouse.up();
// Untick the second bed so the worked example is the one the narration tells: rain, door, footsteps.
await page.locator('[data-testid="foley-cue"][data-cue="c4"] .mp-check__box').click();
await page.waitForTimeout(300);
await dialog.screenshot(jpg('sheet-dragged'));
await page.locator('[data-testid="foley-make"]').click();
await page.waitForSelector('[data-testid="foley-sounded"] [data-testid="foley-open"]', { timeout: 40000 });
await page.waitForTimeout(4500); // the toast goes
await page.screenshot(jpg('page-made'));
await page.locator('[data-testid="foley-sounded"] [data-testid="foley-open"]').first().click();
await page.waitForSelector('[data-testid="foley-redo"]');
await page.waitForTimeout(500);
await page.locator('[data-testid="foley-redo"]').nth(1).click();
await page.waitForTimeout(300);
await dialog.screenshot(jpg('take-redo'));
await browser.close();
console.log(`wrote the Foley screenshots to ${out}`);
