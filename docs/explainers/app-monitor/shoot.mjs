#!/usr/bin/env node
// Takes the screenshots the Monitor explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7821 --strictPort --host 127.0.0.1
//   node docs/explainers/app-monitor/shoot.mjs [http://127.0.0.1:7821]
// Writes shots/*.jpg (the page without the side menu and top bar) and shots/rects.js: where the things the scene
// points at are in each screenshot, so its rings sit on them without hand-measured numbers.
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7821';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const CLIP = { x: 248, y: 56, width: 1032, height: 750 };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 806 }, deviceScaleFactor: 1.25 });
const rects = {};
/** Screenshot the page area as `name`, and note where each of `marks` (name: locator or selector) is in it. */
async function snap(name, marks = {}) {
  await page.addStyleTag({ content: '.mp-toasts, .mp-toast, .mp-toastbar { display: none !important; }' }).catch(() => undefined);
  await page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 84, clip: CLIP });
  for (const [key, target] of Object.entries(marks)) {
    const box = await (typeof target === 'string' ? page.locator(target).first() : target).boundingBox().catch(() => null);
    if (!box) { console.warn(`no box for ${name}.${key}`); continue; }
    rects[`${name}.${key}`] = [Math.round(box.x - CLIP.x), Math.round(box.y - CLIP.y), Math.round(box.width), Math.round(box.height)];
  }
}
const tab = async (label) => {
  await page.getByRole('button', { name: label, exact: true }).or(page.getByRole('tab', { name: label, exact: true })).first().click();
  await page.waitForTimeout(1300);
};
const panel = (id) => page.locator(`[data-testid="${id}"]`).first();
/** Scroll so `locator` sits just under the sticky tab bar. */
const under = async (locator, gap = 70) => {
  await locator.evaluate((el, g) => { const top = el.getBoundingClientRect().top + window.scrollY; window.scrollTo(0, top - 56 - g); }, gap);
  await page.waitForTimeout(900);
};

await page.goto(`${base}/monitor`);
await page.waitForSelector('[data-testid="monitor-gpu"]');
await page.waitForTimeout(2500);
await snap('overview', { tabs: '.mon-tabs, [role="tablist"]', clock: '[data-testid="monitor-clock"]', pause: '[data-testid="monitor-pause"]' });

await tab('GPUs');
const gpus = page.locator('[data-testid="monitor-gpu"]');
await snap('gpus', { gpu0: gpus.nth(0), gpu1: gpus.nth(1), gpu2: gpus.nth(2), gpu3: gpus.nth(3) });

await under(panel('monitor-panel-thermals'));
await snap('thermals', { panel: panel('monitor-panel-thermals'), profile: '[data-testid="monitor-thermal-profile"]', hot: '[data-testid="thermal-gpu-1"]', fans: '[data-testid="thermal-fans"]' });

await tab('Queues');
const q = panel('monitor-panel-queues-by-model');
await snap('queues', { panel: q, video: q.getByText('wan22-vace-fun', { exact: true }).locator('xpath=ancestor::*[2]'), videoName: q.getByText('wan22-vace-fun', { exact: true }), open: '[data-testid="monitor-open-queue"]' });

await tab('Power');
await snap('power', { panel: panel('monitor-panel-power') });

await under(panel('monitor-panel-alert-list'));
await snap('alerts', { panel: panel('monitor-panel-alert-list') });

writeFileSync(join(out, 'rects.js'), `// Made by shoot.mjs: [x, y, width, height] in screenshot pixels (1032 x 750).\nwindow.RECTS = ${JSON.stringify(rects, null, 1)};\n`);
await browser.close();
console.log(`wrote the Monitor screenshots to ${out}`);
