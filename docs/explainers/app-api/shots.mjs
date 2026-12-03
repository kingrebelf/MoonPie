// Takes the screenshots of the API docs and explorer explainer from the mock app, with Playwright.
// Start the mock app first (in apps/web: VITE_MOCK=1 npx vite --port 7822 --strictPort --host 127.0.0.1), then:
//   node docs/explainers/app-api/shots.mjs <out dir>
// and convert the PNGs to JPEG into docs/explainers/app-api/img/ (ffmpeg -i x.png -q:v 4 x.jpg).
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

await go('/docs', 2500);
await shot('docs');
await where('connect', page.getByText('Connect your tools').first());
await where('openai url', page.getByText('OpenAI base URL', { exact: false }).first());

await step('key', async () => {
  await go('/keys', 2500);
  await shot('keys');
  await page.getByTestId('keys-create').click();
  await page.waitForTimeout(800);
  await page.getByTestId('key-name').fill('Laptop chat client');
  await page.waitForTimeout(500);
  await shot('key-new');
  await where('name', page.getByTestId('key-name'));
  await where('create now', page.getByTestId('key-create-now'));
  await page.getByTestId('key-create-now').click();
  await page.getByTestId('key-secret').waitFor({ timeout: 15000 });
  await page.waitForTimeout(900);
  await shot('key-secret');
  await where('secret', page.getByTestId('key-secret'));
  await step('snippet', async () => {
    await page.getByText('OpenAI · Python').click();
    await page.waitForTimeout(500);
    await page.getByText('OpenAI · Python').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await page.waitForTimeout(500);
    await shot('key-snippet');
    await where('tabs', page.getByText('OpenAI · Python'));
  });
});

await step('tryit', async () => {
  await go('/docs', 2500);
  const box = page.getByTestId('tryit-chat');
  await box.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(() => window.scrollBy(0, -90));
  await page.waitForTimeout(600);
  await shot('tryit');
  await where('box', box);
  await where('send', box.getByTestId('tryit-send'));
  await box.getByTestId('tryit-send').click();
  await box.locator('[data-testid="tryit-result"][data-done]').waitFor({ timeout: 30000 }).catch(() => console.log('no data-done'));
  await page.waitForTimeout(1500);
  await box.getByTestId('tryit-result').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(() => window.scrollBy(0, -330));
  await page.waitForTimeout(500);
  await shot('tryit-result');
  await where('result', box.getByTestId('tryit-result'));
  await box.getByText('Show as curl').click();
  await page.waitForTimeout(700);
  await shot('tryit-curl');
});

await step('sdk', async () => {
  await go('/docs/sdk-examples', 2500);
  await shot('sdk');
});

await step('explorer', async () => {
  await go('/api-explorer', 2500);
  await shot('explorer');
  const op = page.getByTestId('explorer-op-getV1Models');
  await op.click();
  await page.waitForTimeout(900);
  await op.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(() => window.scrollBy(0, -170));
  await page.waitForTimeout(500);
  await shot('explorer-op');
  await where('op', op);
  await where('send', page.getByTestId('explorer-send'));
  await page.getByTestId('explorer-send').click();
  await page.getByTestId('explorer-result').waitFor({ timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.getByTestId('explorer-result').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(500);
  await shot('explorer-result');
  await where('result', page.getByTestId('explorer-result'));
});

await browser.close();
