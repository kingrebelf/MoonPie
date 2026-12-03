// Screenshots for the Logs explainer, from the mock app:
//   (cd apps/web && VITE_MOCK=1 npx vite --port 7825 --strictPort --host 127.0.0.1) &
//   node docs/explainers/app-logs/shots.mjs            (from the repository root; BASE overrides the address)
// Writes img/*.jpg (1920x1080) and img/rects.js: where the things the scene points at are, in picture pixels.
import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7825';
const out = join(dirname(fileURLToPath(import.meta.url)), 'img');
mkdirSync(out, { recursive: true });
const SCALE = 1.5;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: SCALE, colorScheme: 'dark' });
// Toasts would sit over what the scene points at.
await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { const s = document.createElement('style'); s.textContent = '.mp-toasts { display: none !important; }'; document.head.append(s); }));
const rects = {};
const shot = async (name) => { await page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 88 }); console.log('shot', name); };
/** Remembers where an element is on the screenshot about to be taken. */
const mark = async (name, locator) => {
  const b = await locator.first().boundingBox().catch(() => null);
  if (b) rects[name] = [b.x, b.y, b.width, b.height].map((v) => Math.round(v * SCALE));
  else console.log('no box for', name);
};
const id = (t) => page.getByTestId(t);
/** Puts the two panels just under the top bar, so more of the log shows. */
const settle = async () => { await id('log-files').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 76)); await page.waitForTimeout(500); };

// The files, each with the state of its service.
await page.goto(`${BASE}/logs`);
await page.waitForTimeout(2500);
await mark('top.files', id('log-files'));
await mark('top.trouble', page.getByText('1 service in trouble'));
await mark('top.since', id('log-errors-open'));
await shot('top');

// One worker's log, following along.
await id('log-file-worker-image-gpu2').click();
await page.waitForTimeout(2000);
await settle();
await mark('worker.files', id('log-files'));
await mark('worker.file', id('log-file-worker-image-gpu2'));
await mark('worker.viewer', id('log-viewer'));
await mark('worker.follow', id('log-follow'));
await mark('worker.lines', id('log-lines'));
await mark('worker.levels', page.getByRole('radio', { name: 'Errors' }));
await mark('worker.all', page.getByRole('radio', { name: 'All' }));
await mark('worker.search', page.getByPlaceholder('Search this log'));
await mark('worker.save', page.getByRole('button', { name: 'Save' }));
await mark('worker.copy', page.getByRole('button', { name: 'Copy' }));
await shot('worker-1');
await page.waitForTimeout(6000);
await shot('worker-2');

// Only the errors.
await page.getByRole('radio', { name: 'Errors' }).click();
await page.waitForTimeout(900);
await shot('errors');

// Searching for a word.
await page.getByRole('radio', { name: 'All' }).click();
await page.getByPlaceholder('Search this log').pressSequentially('memory', { delay: 30 });
await page.keyboard.press('Enter');
await page.waitForTimeout(1200);
await shot('search');
await page.getByRole('button', { name: 'Clear the search' }).click();

// Every error since..., across all the logs.
await id('log-errors-open').click();
await page.waitForTimeout(1800);
await settle();
await mark('since.panel', id('log-errors'));
await mark('since.lines', id('log-errors-lines'));
await shot('since');

writeFileSync(join(out, 'rects.js'), `window.RECTS = ${JSON.stringify(rects, null, 1)};\n`);
await browser.close();
console.log(`wrote the shots to ${out}`);
