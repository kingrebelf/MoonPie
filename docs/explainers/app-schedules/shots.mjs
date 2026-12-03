// Takes the screenshots of the Schedules explainer from the mock app, with Playwright.
// Start the mock app first (in apps/web: VITE_MOCK=1 npx vite --port 7822 --strictPort --host 127.0.0.1), then:
//   node docs/explainers/app-schedules/shots.mjs <out dir>
// and convert the PNGs to JPEG into docs/explainers/app-schedules/img/ (ffmpeg -i x.png -q:v 4 x.jpg).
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

await go('/agents/schedules', 2500);
await shot('calendar', true);
await where('week', page.getByText('The next 7 days'));
await where('first row', page.getByText('Queue health check').last());

await step('new', async () => {
  await page.getByRole('button', { name: 'New schedule' }).click();
  await page.waitForTimeout(800);
  const dlg = page.getByRole('dialog');
  await dlg.getByPlaceholder('Morning issue digest').fill('Friday release notes');
  await dlg.getByText('Weekly', { exact: true }).click();
  await page.waitForTimeout(600);
  await shot('new-when-raw');
  // Fridays only, at 16:00.
  await dlg.getByText('Fr', { exact: true }).click({ timeout: 4000 });
  await dlg.getByText('Mo', { exact: true }).click({ timeout: 4000 });
  await dlg.locator('input[type="time"]').first().fill('16:00');
  await dlg.getByText('Add time').click({ timeout: 4000 });
  await dlg.locator('button[aria-label*="09:00"], button[title*="09:00"]').first().click({ timeout: 3000 }).catch(async () => { await dlg.getByText('09:00', { exact: true }).locator('xpath=..').locator('button').click({ timeout: 3000 }).catch(() => console.log('09:00 stays')); });
  await page.mouse.move(1200, 880);
  await page.waitForTimeout(1200);
  await shot('new-when');
  await where('days', dlg.getByText('Fr', { exact: true }));
  await where('preview', dlg.getByText('Preview', { exact: true }));
  await dlg.getByPlaceholder(/Read the open issues/).fill('Read this week\'s merged changes and write release notes to notes/release.md. Report the three biggest changes.');
  await step('project', async () => {
    const pick = dlg.getByText('Pick a project…').first();
    await pick.scrollIntoViewIfNeeded();
    await pick.click({ timeout: 3000 });
    await page.waitForTimeout(300);
    await page.getByRole('option', { name: 'inventory-api' }).click({ timeout: 3000 });
  });
  await dlg.getByText('What', { exact: true }).evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(500);
  await shot('new-what');
  await where('prompt', dlg.getByPlaceholder(/Read the open issues/));
  await dlg.getByText('Tell me', { exact: true }).evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);
  await shot('new-tell');
  await where('if', dlg.getByText('If…', { exact: true }));
  await where('tell me', dlg.getByText('Tell me', { exact: true }));
  await dlg.getByRole('button', { name: 'Create schedule' }).click({ timeout: 5000 });
  await page.waitForTimeout(2500);
  await shot('created', true);
  console.log('url', page.url());
  await where('new row', page.getByText('Friday release notes').last());
});

await step('detail', async () => {
  await go('/agents/schedules/sch_digest');
  await shot('detail');
  await where('run now', page.getByRole('button', { name: 'Run now' }));
  await where('history', page.getByText('Run history'));
  await page.getByRole('button', { name: 'Run now' }).first().click();
  await page.mouse.move(1200, 880);
  await page.waitForTimeout(2500);
  await shot('detail-running');
  await page.getByText('Succeeded').nth(0).click();
  await page.waitForTimeout(900);
  await shot('detail-run-open');
});

await step('notifications', async () => {
  await go('/agents/schedules');
  await page.getByRole('button', { name: /Notifications/ }).click();
  await page.waitForTimeout(900);
  await shot('notifications');
});

// Channels (Settings → Channels) and incoming webhooks have no mock data: the scene draws those two as cards.

await browser.close();
