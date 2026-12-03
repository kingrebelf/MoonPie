// Takes the screenshots both explainers use (Recipes and Moonlight Shift) from the mock app, with Playwright.
// Start the mock app first (in apps/web: VITE_MOCK=1 npx vite --port 7811 --strictPort --host 127.0.0.1), then:
//   node docs/explainers/recipes/shots.mjs <out dir> [hub] [recipes] [how] [moon]
// and convert the PNGs you need to JPEG into docs/explainers/<slug>/img/ (ffmpeg -i x.png -q:v 3 x.jpg).
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BASE = 'http://127.0.0.1:7811';
const out = process.argv[2];
const only = process.argv.slice(3);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5, colorScheme: 'dark' });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message.slice(0, 300)}`));
const shot = async (name, opts = {}) => { await page.screenshot({ path: join(out, `${name}.png`), ...opts }); console.log('shot', name); };
const want = (name) => only.length === 0 || only.includes(name);
const go = async (path, wait = 1500) => { await page.goto(`${BASE}${path}`); await page.waitForTimeout(wait); };

if (want('hub')) { await go('/workflows'); await shot('hub'); }

if (want('recipes')) {
  await go('/workflows/recipes', 2500);
  await page.getByTestId('recipe-builtin_desk_toy').click();
  await page.waitForTimeout(2500);
  await shot('recipes-done');
  await page.getByTestId('blank-input').fill('a clockwork owl librarian with brass spectacles');
  await shot('recipes-blank');
  await page.getByTestId('recipe-bake').click();
  await page.waitForTimeout(1500);
  await page.getByTestId('recipe-run').first().evaluate((el) => { el.style.scrollMarginTop = '96px'; el.scrollIntoView({ block: 'start' }); });
  await page.waitForTimeout(400);
  await shot('recipes-writing');
  // Wait for the pick pause (four pictures), then choose one.
  const mine = page.getByTestId('recipe-run').first();
  await mine.getByTestId('pick-paint-2').waitFor({ timeout: 60000 });
  await page.waitForTimeout(2500);
  const top = async () => { await mine.evaluate((el) => { el.style.scrollMarginTop = '96px'; el.scrollIntoView({ block: 'start' }); }); await page.waitForTimeout(500); };
  await top();
  await shot('recipes-pick');
  await mine.getByTestId('pick-paint-2').click();
  await page.waitForTimeout(5000);
  await top();
  await shot('recipes-running');
  await page.waitForFunction(() => document.querySelector('[data-testid="recipe-run"]')?.getAttribute('data-state') === 'succeeded', null, { timeout: 120000 });
  await page.waitForTimeout(3000);
  await top();
  await shot('recipes-finished');
  await page.evaluate(() => document.querySelector('[data-testid="recipe-detail"]')?.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(400);
  await page.getByTestId('recipe-schedule').click();
  await page.waitForTimeout(600);
  await shot('recipes-schedule');
  await page.keyboard.press('Escape');
  await page.getByTestId('recipe-new').click();
  await page.waitForTimeout(700);
  await shot('recipes-editor');
  await page.keyboard.press('Escape');
}

if (want('how')) {
  await go('/studio/images', 2500);
  const id = await page.evaluate(async () => {
    const res = await fetch('/v1/jobs?kind=cutout&limit=50');
    const jobs = (await res.json()).jobs;
    return (jobs.find((j) => /robot/i.test(j.name ?? '')) ?? jobs[0]).id;
  });
  console.log('cutout job', id);
  await go(`/studio/images?job=${id}`, 3000);
  await shot('drawer');
  await page.getByTestId('drawer-how-made').scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shot('drawer-button');
  await page.getByTestId('drawer-how-made').click();
  await page.waitForTimeout(2500);
  await shot('how-made');
}

if (want('moon')) {
  await go('/studio/images', 2000);
  await page.getByTestId('studio-prompt').fill('20 logo ideas for the bakery, flat, two colours');
  await page.waitForTimeout(400);
  await shot('studio-moon');
  await page.getByTestId('studio-tonight').click();
  await page.waitForTimeout(1200);
  await shot('studio-moon-toast');
  await go('/workflows/moonlight-shift', 3500);
  await shot('moonlight');
  await page.getByTestId('wish-input').fill('eight tiny pixel-art potions');
  await page.waitForTimeout(900);
  await shot('moonlight-typing');
  await page.getByTestId('wish-add').click();
  await page.waitForTimeout(800);
  await page.getByTestId('moonlight-settings').click();
  await page.waitForTimeout(900);
  await shot('moonlight-settings');
  await page.keyboard.press('Escape');
  await page.getByTestId('moonlight-run-now').click();
  await page.waitForTimeout(5000);
  await shot('moonlight-working');
}

await browser.close();
if (errors.length) { console.log('CONSOLE ERRORS:'); for (const e of [...new Set(errors)].slice(0, 12)) console.log(' ', e); }
