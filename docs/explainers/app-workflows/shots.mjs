// Takes the screenshots of the Workflows hub explainer from the mock app, with Playwright.
// Start the mock app first (in apps/web: VITE_MOCK=1 npx vite --port 7822 --strictPort --host 127.0.0.1), then:
//   node docs/explainers/app-workflows/shots.mjs <out dir>
// and convert the PNGs to JPEG into docs/explainers/app-workflows/img/ (ffmpeg -i x.png -q:v 4 x.jpg).
// Pictures are 1920 px wide (a 1280 px window at 1.5x); full-page ones are as tall as the page.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7822';
const out = process.argv[2];
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1.5, colorScheme: 'dark' });
// Toasts come and go (the mock also raises a demo alert now and then): keep them out of the pictures.
await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = '.mp-toasts { display: none !important; }'; document.head.append(s); }));
page.on('pageerror', (e) => console.log('pageerror', e.message.slice(0, 200)));
const shot = async (name, fullPage = false) => { await page.screenshot({ path: join(out, `${name}.png`), fullPage }); console.log('shot', name); };
const go = async (path, wait = 2200) => { await page.goto(`${BASE}${path}`); await page.waitForTimeout(wait); };
const step = async (name, fn) => { try { await fn(); } catch (e) { console.log('FAILED', name, e.message.split('\n')[0]); } };
/** Where an element is in the picture (picture pixels), to aim the camera in scene.html. */
const where = async (name, locator) => { const b = await locator.first().boundingBox().catch(() => null); if (b) console.log('  at', name, [b.x, b.y, b.width, b.height].map((v) => Math.round(v * 1.5)).join(', ')); else console.log('  at', name, 'not found'); };

await go('/workflows', 3000);
await shot('hub', true);
const headings = await page.evaluate(() => [...document.querySelectorAll('main h2, main h3')].map((h) => `${h.tagName} ${h.textContent.trim()} @${Math.round((h.getBoundingClientRect().top + scrollY) * 1.5)}`).join(' | '));
console.log(headings);
await where('showrunner card', page.getByTestId('workflow-showrunner'));
await where('recipes card', page.getByTestId('workflow-recipes'));

await step('video', async () => {
  await page.evaluate(() => window.scrollTo(0, 0));
  const card = page.getByTestId('workflow-showrunner');
  await where('how it works', card.getByRole('button', { name: /How it works/ }));
  await where('open', card.getByRole('link', { name: 'Open' }));
  await card.getByRole('button', { name: /How it works/ }).click();
  await page.waitForTimeout(600);
  await page.evaluate(() => { const v = document.querySelector('video'); if (v) { v.pause(); v.currentTime = 14; } });
  await page.waitForTimeout(1500);
  await shot('video');
  await where('dialog', page.getByRole('dialog'));
  await page.keyboard.press('Escape');
});

await step('open', async () => {
  await go('/workflows/showrunner', 3000);
  await shot('showrunner');
  await where('header how', page.getByRole('button', { name: /How it works/ }));
  await go('/workflows/recipes', 3000);
  await shot('recipes');
});

await browser.close();
