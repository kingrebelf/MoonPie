#!/usr/bin/env node
// Takes the screenshots the Incidents explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7821 --strictPort --host 127.0.0.1
//   node docs/explainers/app-incidents/shoot.mjs [http://127.0.0.1:7821]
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
const tid = (id) => page.locator(`[data-testid="${id}"]`).first();
/** Screenshot the page area as `name`, and note where each of `marks` (name: locator or selector) is in it. */
async function snap(name, marks = {}) {
  await page.addStyleTag({ content: '.mp-toasts, .mp-toast, .mp-toastbar { display: none !important; }' }).catch(() => undefined);
  await page.mouse.move(700, 800);
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 84, clip: CLIP });
  for (const [key, target] of Object.entries(marks)) {
    const box = await (typeof target === 'string' ? page.locator(target).first() : target).boundingBox().catch(() => null);
    if (!box) { console.warn(`no box for ${name}.${key}`); continue; }
    rects[`${name}.${key}`] = [Math.round(box.x - CLIP.x), Math.round(box.y - CLIP.y), Math.round(box.width), Math.round(box.height)];
  }
}
/** Scroll so `locator` sits `gap` pixels under the top bar. */
const under = async (locator, gap = 18) => {
  await locator.evaluate((el, g) => { const top = el.getBoundingClientRect().top + window.scrollY; window.scrollTo(0, top - 56 - g); }, gap);
  await page.waitForTimeout(700);
};

await page.goto(`${base}/incidents`);
await page.waitForSelector('[data-testid="incidents-list"]');
await page.waitForTimeout(1500);
await snap('top', {
  run: tid('watchdog-run'), open: tid('open-count'), browser: tid('browser-alerts'), checks: tid('watchdog-checks'),
  firing: tid('check-model_load_failed'), ok: tid('check-public_down'), mute: tid('mute-model_load_failed-60'), timeline: tid('incidents-list'),
});

const incident = page.locator('[data-testid^="incident-inc_"]').first();
await under(page.getByText('Timeline', { exact: true }), 14);
await snap('timeline', { list: tid('incidents-list'), first: incident, second: page.locator('[data-testid^="incident-inc_"]').nth(1), third: page.locator('[data-testid^="incident-inc_"]').nth(2) });
await incident.click();
await page.waitForSelector('[data-testid="incident-detail"]');
await page.waitForTimeout(700);
await under(page.getByText('Timeline', { exact: true }), 14);
await snap('detail', { first: incident, detail: tid('incident-detail'), facts: tid('incident-facts'), ack: tid('incident-ack'), logs: tid('incident-excerpts'), sent: tid('incident-deliveries') });
await under(tid('incident-excerpts'), 60);
await snap('proof', { logs: tid('incident-excerpts'), sent: tid('incident-deliveries') });
await under(page.getByText('Timeline', { exact: true }), 14);
await tid('incident-ack').click();
await page.waitForSelector('[data-testid="incident-acked"]');
await page.waitForTimeout(600);
await snap('acked', { acked: tid('incident-acked'), facts: tid('incident-facts') });

await page.evaluate(() => window.scrollTo(0, 0));
await tid('mute-model_load_failed-60').click();
await page.waitForSelector('[data-testid="unmute-model_load_failed"]');
await page.waitForTimeout(600);
await snap('muted', { firing: tid('check-model_load_failed'), unmute: tid('unmute-model_load_failed') });

await under(page.getByText('Latest readings', { exact: true }), 14);
await snap('readings', { network: tid('probe-network'), pub: tid('probe-public'), tunnel: tid('probe-tunnel') });

writeFileSync(join(out, 'rects.js'), `// Made by shoot.mjs: [x, y, width, height] in screenshot pixels (1032 x 750).\nwindow.RECTS = ${JSON.stringify(rects)};\n`);
await browser.close();
console.log(`wrote the Incidents screenshots to ${out}`);
