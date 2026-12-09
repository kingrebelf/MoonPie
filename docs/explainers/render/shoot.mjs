#!/usr/bin/env node
// Takes the screenshots the Render explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7813 --strictPort --host 127.0.0.1
//   node docs/explainers/render/shoot.mjs [http://127.0.0.1:7813]
// Writes docs/explainers/render/shots/*.jpg.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7813';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
// PLAYWRIGHT_CHROMIUM_PATH: a Chromium of your own when the one of this Playwright version is not installed.
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {});
const page = await browser.newPage({ viewport: { width: 1320, height: 1010 }, deviceScaleFactor: 2 });
const jpg = (name) => ({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 });

await page.goto(`${base}/workflows/render`);
await page.waitForSelector('[data-testid="rn-start"]');
await page.waitForTimeout(900);
await page.locator('[data-testid="rn-example"]').click();
await page.getByRole('radiogroup', { name: 'What to render' }).getByRole('radio', { name: 'Animation' }).click();
await page.getByRole('radiogroup', { name: 'GPUs' }).getByRole('radio', { name: '3' }).click();
await page.waitForTimeout(300);
await page.locator('.rn-form').screenshot(jpg('form'));
await page.locator('[data-testid="rn-start"]').click();
await page.waitForTimeout(6000);
await page.locator('[data-testid="rn-card"]').first().screenshot(jpg('card-running'));
await page.locator('.fo-picks').screenshot(jpg('renders'));
await browser.close();
console.log(`wrote the Render screenshots to ${out}`);
