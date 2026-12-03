// Screenshots for the API keys explainer, from the mock app:
//   (cd apps/web && VITE_MOCK=1 npx vite --port 7825 --strictPort --host 127.0.0.1) &
//   node docs/explainers/app-keys/shots.mjs            (from the repository root; BASE overrides the address)
// Writes img/*.jpg (1920x1080) and img/rects.js: where the things the scene points at are, in picture pixels.
// The key the mock app "creates" is made up in the browser; it opens nothing.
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
const dialog = page.getByRole('dialog');

// The list: every key, its scopes, limits and use.
await page.goto(`${BASE}/keys`);
await page.waitForTimeout(2500);
await mark('list.create', id('keys-create'));
await mark('list.row', page.getByText('Desktop app · workstation'));
await shot('list');

// Create a key: name and scopes.
await id('keys-create').click();
await page.waitForTimeout(900);
await id('key-name').pressSequentially('Laptop chat client', { delay: 20 });
await page.waitForTimeout(500);
await mark('create.dialog', dialog);
await mark('create.name', id('key-name'));
await mark('create.presets', page.getByRole('button', { name: 'Chat client' }));
await mark('create.presets.end', page.getByRole('button', { name: 'Read-only monitor' }));
await mark('create.scope', id('key-scope-llm'));
await shot('create-name');

// Limits (step 3 of 4): a place in the queue, and ceilings.
await id('key-next').click();
await page.waitForTimeout(700);
await id('key-next').click();
await page.waitForTimeout(900);
await page.getByRole('button', { name: '60', exact: true }).click().catch(() => console.log('no 60 rpm'));
await page.waitForTimeout(600);
await mark('limits.rpm', id('key-limit-rpm'));
await mark('limits.same', page.getByText('At the same time'));
await shot('create-limits');

// Created: the secret, shown once.
await id('key-next').click();
await page.waitForTimeout(700);
await dialog.getByRole('button', { name: 'Create key' }).click();
await page.waitForTimeout(1600);
await mark('made.dialog', dialog);
await mark('made.secret', id('key-reveal'));
await mark('made.copy', page.getByRole('button', { name: 'Copy key' }));
await shot('made');

await page.getByText('I have saved the key').click();
await id('key-done').click();
await page.waitForTimeout(1200);

// Connect your tools: snippets with this server's addresses.
await page.getByRole('tab', { name: /Connect your tools/ }).click();
await page.waitForTimeout(1500);
await id('connect-snippets').evaluate((el) => el.scrollIntoView({ block: 'start' }));
await page.evaluate(() => window.scrollBy(0, -330));
await page.waitForTimeout(500);
await mark('connect.panel', id('connect-panel'));
await mark('connect.snippets', id('connect-snippets'));
await mark('connect.handoff', id('handoff-download'));
await shot('connect');

// One key: use, failures, rotate or disable.
await page.getByRole('tab', { name: /^Keys/ }).click();
await page.waitForTimeout(800);
await page.getByRole('button', { name: 'Actions for Agent fleet' }).click();
await page.waitForTimeout(500);
await page.getByRole('menuitem', { name: 'View and edit' }).click();
await page.waitForTimeout(1800);
await mark('detail.panel', id('key-detail'));
await mark('detail.rotate', id('key-rotate'));
await mark('detail.toggle', id('key-toggle'));
await mark('detail.requests', id('key-stat-requests'));
await mark('detail.failed', id('key-stat-failed'));
await shot('detail');

writeFileSync(join(out, 'rects.js'), `window.RECTS = ${JSON.stringify(rects, null, 1)};\n`);
await browser.close();
console.log(`wrote the shots to ${out}`);
