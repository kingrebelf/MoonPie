// Screenshots for the Models explainer, from the mock app:
//   (cd apps/web && VITE_MOCK=1 npx vite --port 7825 --strictPort --host 127.0.0.1) &
//   node docs/explainers/app-models/shots.mjs          (from the repository root; BASE overrides the address)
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
// Toasts (a mock incident, "download started") would sit over what the scene points at.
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
const tab = async (name) => { await page.getByRole('tab', { name }).first().click(); await page.waitForTimeout(1500); };
const centre = (locator) => locator.first().evaluate((el) => el.scrollIntoView({ block: 'center' }));

await page.goto(`${BASE}/models`);
await page.waitForTimeout(2000);

// Discover: what fits this hardware.
await tab(/Discover/);
await page.waitForTimeout(1500);
await mark('discover.rec', id('recommended'));
await mark('discover.hardware', id('hardware-line'));
await mark('discover.card', id('rec-unsloth/gpt-oss-20b-GGUF'));
await shot('discover');

// One repository: its versions, judged against the cards.
await id('rec-unsloth/gpt-oss-20b-GGUF').click();
await page.waitForTimeout(2500);
await centre(id('download-variant-Q6_K'));
await page.waitForTimeout(600);
await mark('repo.view', id('repo-view'));
await mark('repo.fit', id('fit-Q8_0'));
await mark('repo.download', id('download-variant-Q8_0'));
await mark('repo.first', id('download-variant-F16'));
await mark('repo.last', id('download-variant-Q4_K_M'));
await shot('repo');

// Download it: the Downloads tab shows progress, then the file waits to be added.
await id('download-variant-Q8_0').click();
await page.waitForTimeout(1600);
await mark('downloading.row', id('downloads-list'));
await shot('downloading-1');
await page.waitForTimeout(2200);
await shot('downloading-2');
await page.waitForTimeout(9000);
await mark('ready.panel', id('ready-to-add'));
await mark('ready.list', id('downloads-list'));
await mark('ready.add', id('ready-add-gpt-oss-20b-Q8_0.gguf'));
await shot('downloaded');

// Add from a file on the server or this computer.
await tab(/Add from file/);
await id('local-dir-/home/moonpie/models').click().catch(() => undefined);
await page.waitForTimeout(1200);
await mark('file.server', id('server-files'));
await mark('file.upload', id('computer-upload'));
await shot('file');

// Installed: the cards, and editing one.
await tab(/Installed/);
await mark('installed.card', id('model-qwen3.8-27b'));
await mark('installed.add', id('model-add'));
await shot('installed');
await centre(id('model-edit-qwen3.8-27b'));
await page.waitForTimeout(500);
await mark('actions.card', id('model-qwen3.8-27b'));
await mark('actions.edit', id('model-edit-qwen3.8-27b'));
await mark('actions.test', id('model-test-qwen3.8-27b'));
await shot('actions');
await id('model-edit-qwen3.8-27b').click();
await page.waitForTimeout(1200);
await mark('edit.dialog', page.getByRole('dialog'));
await mark('edit.save', id('model-save'));
await shot('edit');
await page.keyboard.press('Escape');
await page.waitForTimeout(600);

// Health: every generator's files, checked on the CPU.
await tab(/Health/);
await id('health-check-all').click();
await page.waitForTimeout(6000);
await mark('health.summary', id('install-health'));
await mark('health.first', id('health-image'));
await shot('health');

writeFileSync(join(out, 'rects.js'), `window.RECTS = ${JSON.stringify(rects, null, 1)};\n`);
await browser.close();
console.log(`wrote the shots to ${out}`);
