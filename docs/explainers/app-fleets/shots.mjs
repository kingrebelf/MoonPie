// Takes the screenshots of the Fleet board explainer from the mock app, with Playwright.
// Start the mock app first (in apps/web: VITE_MOCK=1 npx vite --port 7822 --strictPort --host 127.0.0.1), then:
//   node docs/explainers/app-fleets/shots.mjs <out dir>
// and convert the PNGs to JPEG into docs/explainers/app-fleets/img/ (ffmpeg -i x.png -q:v 4 x.jpg).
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

const PROMPTS = ['Add input validation to POST /items and tests for each rejected case', 'Write the users route (list, create, disable) with tests', 'Document every route in docs/api.md with curl examples', 'Add a CSV export route for the whole inventory'];

await go('/agents/fleets', 2500);
await shot('board', true);
await where('first task', page.getByTestId('agents-task').first());
await where('needs you', page.getByText('Needs you').first());

await step('start', async () => {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole('button', { name: 'Start a fleet' }).click();
  await page.waitForTimeout(800);
  await page.locator('#ag-sb-name').fill('Friday tidy-up');
  await page.locator('#ag-sb-prompts').fill(PROMPTS.join('\n'));
  await page.getByRole('slider').first().focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(500);
  await shot('start-top');
  await where('at once', page.getByText('Agents at once'));
  await page.locator('#ag-sb-prompts').scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shot('start-tasks');
  await where('prompts', page.locator('#ag-sb-prompts'));
  await where('launch', page.getByRole('button', { name: /Launch/ }));
  await page.getByRole('button', { name: /Launch/ }).click();
  await page.waitForTimeout(6000);
  await shot('launched', true);
  await where('first task', page.getByTestId('agents-task').first());
  await page.waitForFunction(() => document.querySelector('[data-testid="agents-fleet-state"]')?.getAttribute('data-state') !== 'running', null, { timeout: 180000 }).catch(() => console.log('still running after 3 min'));
  await page.waitForTimeout(1500);
  await shot('done', true);
  await page.getByRole('button', { name: 'Results' }).click();
  await page.waitForTimeout(900);
  await page.getByTestId('agents-result').first().click().catch(() => {});
  await page.waitForTimeout(600);
  await shot('results');
});

// Swarm: one task that splits itself, chosen when a session starts.
await step('swarm', async () => {
  await go('/agents/projects/prj_inventory');
  await page.getByRole('button', { name: 'New session' }).first().click();
  await page.waitForTimeout(700);
  await page.locator('#ag-ns-prompt').fill('Write tests for the three modules in src/routes.');
  await page.getByText('Swarm: auto').click();
  await page.waitForTimeout(500);
  await shot('swarm');
  await where('team', page.getByText('Swarm: auto'));
});

await browser.close();
