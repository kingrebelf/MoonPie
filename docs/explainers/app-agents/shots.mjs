// Takes the screenshots of the Agents explainer from the mock app, with Playwright.
// Start the mock app first (in apps/web: VITE_MOCK=1 npx vite --port 7822 --strictPort --host 127.0.0.1), then:
//   node docs/explainers/app-agents/shots.mjs <out dir>
// and convert the PNGs to JPEG into docs/explainers/app-agents/img/ (ffmpeg -i x.png -q:v 4 x.jpg).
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

const TASK = 'Add pagination metadata to GET /items. Keep the change small and run the tests when you are done.';

await go('/agents');
await shot('projects');
await go('/agents/projects/prj_inventory');
await shot('project');
await where('new session', page.getByRole('button', { name: 'New session' }));

// A new session in "Plan first" mode.
await page.getByRole('button', { name: 'New session' }).first().click();
await page.waitForTimeout(700);
await page.locator('#ag-ns-prompt').fill(TASK);
await page.getByRole('radio', { name: /Plan first/ }).click();
await page.waitForTimeout(500);
await shot('new-session');
await where('prompt', page.locator('#ag-ns-prompt'));
await where('plan first', page.getByRole('radio', { name: /Plan first/ }));
await where('start', page.getByRole('button', { name: 'Start session' }));
await page.getByRole('button', { name: 'Start session' }).click();
await page.waitForURL(/\/agents\/sessions\//);
await page.getByTestId('session-info-toggle').click();
await page.mouse.move(1200, 880);
await page.getByTestId('agents-tool').first().waitFor({ timeout: 30000 });
await page.waitForTimeout(300);
await shot('working');
await page.getByTestId('agents-plan').waitFor({ timeout: 60000 });
await page.waitForTimeout(3500); // the "Session started" toast leaves
await page.getByTestId('agents-plan').evaluate((el) => el.scrollIntoView({ block: 'center' }));
await page.waitForTimeout(500);
await shot('plan');
await where('plan card', page.getByTestId('agents-plan'));
await where('approve', page.getByTestId('agents-plan').getByRole('button', { name: /Approve and run/ }));
await page.getByTestId('agents-plan').getByRole('button', { name: /Approve and run/ }).click();
await page.getByTestId('agents-endnote').waitFor({ timeout: 90000 });
await page.waitForTimeout(1500);
await shot('finished');
await where('write card', page.getByTestId('agents-tool').last());
await where('endnote', page.getByTestId('agents-endnote'));

// The project afterwards (client-side navigation: a reload would reset the mock): the file the agent wrote.
await step('files', async () => {
  await page.locator('a[href="/agents/projects/prj_inventory"]').first().click();
  await page.waitForTimeout(2000);
  await page.getByText('plan-result.md').first().click();
  await page.waitForTimeout(1000);
  await shot('files');
  await where('file', page.getByText('plan-result.md').first());
});

// A session that waits for an approval (a task of the demo fleet).
await step('approval', async () => {
  await go('/agents/projects/prj_inventory');
  await page.locator('a[href*="/agents/sessions/"]', { hasText: 'Needs approval' }).first().click();
  await page.waitForTimeout(2500);
  await page.getByTestId('agents-permission').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(500);
  await shot('approval');
  await where('permission', page.getByTestId('agents-permission'));
  await where('allow', page.getByRole('button', { name: 'Allow once' }));
});

await browser.close();
