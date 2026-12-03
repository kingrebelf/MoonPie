// Screenshots for the Desktop app (downloads page) explainer, from the mock app:
//   (cd apps/web && VITE_MOCK=1 npx vite --port 7825 --strictPort --host 127.0.0.1) &
//   node docs/explainers/app-downloads/shots.mjs       (from the repository root; BASE overrides the address)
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
/** Scrolls so that the element sits `top` pixels under the top of the window. */
const bring = async (locator, top = 90) => { await locator.first().evaluate((el, y) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - y), top); await page.waitForTimeout(500); };
const heading = (name) => page.getByRole('heading', { name, exact: true });

// The top: the right download for this computer.
await page.goto(`${BASE}/downloads`);
await page.waitForTimeout(2500);
await mark('hero.download', id('download-primary'));
await mark('hero.arch', id('downloads-arch-picker'));
await shot('hero');

// Every build, each with its checksum.
await bring(heading('Downloads'), 80);
await mark('list.linux', id('downloads-linux'));
await mark('list.first', id('download-artifact'));
await mark('list.sha', page.getByRole('button', { name: /^Copy the SHA-256/ }));
await shot('list');
await page.getByRole('button', { name: 'How to verify' }).first().click();
await page.waitForTimeout(900);
await mark('verify.card', id('download-artifact'));
await shot('verify');
await page.keyboard.press('Escape');
await bring(id('downloads-windows'), 80);
await shot('list-2');

// What the app does.
await bring(heading('What it does'), 100);
await mark('does.title', heading('What it does'));
await shot('does');

// Install steps, and connecting the app to this server.
await bring(heading('Install'), 80);
await mark('install.title', heading('Install'));
await mark('connect.title', heading('Connect it to this server'));
await mark('connect.origin', id('downloads-origin'));
await mark('connect.qr', id('downloads-origin-qr'));
await mark('connect.link', id('downloads-connect-link'));
await mark('connect.keys', id('downloads-keys'));
await shot('install');

writeFileSync(join(out, 'rects.js'), `window.RECTS = ${JSON.stringify(rects, null, 1)};\n`);
await browser.close();
console.log(`wrote the shots to ${out}`);
