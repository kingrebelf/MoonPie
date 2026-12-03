// Screenshots for the Oven Window explainer, from the mock app:
//   (cd apps/web && VITE_MOCK=1 npx vite --port 7817 --strictPort --host 127.0.0.1) &
//   node docs/explainers/oven-window/capture.mjs            (from the repository root; BASE overrides the address)
import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7817';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
const shot = (name) => page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 });

await page.goto(`${BASE}/workflows/oven-window`);
await page.waitForSelector('[data-testid=oven-now] li');
await page.waitForTimeout(800);
await shot('card');

await page.goto(`${BASE}/oven`);
await page.waitForSelector('[data-testid=oven]');
await page.waitForTimeout(5500); // the controls fade, the shelf pictures load
for (let i = 0; i < 6; i++) {
  await shot(`busy-${i}`);
  await page.waitForTimeout(2600);
}
await page.mouse.move(640, 300);
await page.waitForTimeout(400);
await page.click('[data-testid=oven-names-only]');
await page.waitForTimeout(900);
await shot('names');
await page.evaluate(() => localStorage.removeItem('moonpie.oven.namesOnly'));

await page.goto(`${BASE}/oven?mockOven=idle`);
// Needs a favourite with a picture in the mock library; without one the idle shot shows the plain idle line.
await page.waitForSelector('[data-testid=oven-favourite] img', { timeout: 15000 }).catch(() => undefined);
await page.waitForTimeout(6000);
await shot('idle');
await browser.close();
console.log(`wrote the shots to ${out}`);
