#!/usr/bin/env node
// Takes the screenshots the Job queue explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7821 --strictPort --host 127.0.0.1
//   node docs/explainers/app-queue/shoot.mjs [http://127.0.0.1:7821]
// Writes shots/*.jpg (the page without the side menu and top bar) and shots/rects.js: where the things the scene
// points at are in each screenshot, so its rings sit on them without hand-measured numbers.
// The mock's queue is a running simulation: the script waits until one model has a line of waiting jobs, so
// the names and numbers differ from run to run (scene.html and the narration name no job).
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] ?? 'http://127.0.0.1:7821';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
mkdirSync(out, { recursive: true });
const CLIP = { x: 248, y: 56, width: 1032, height: 750 };
// Dialogs sit in the middle of the window, so their pictures are taken around the middle.
const MIDDLE = { x: 124, y: 28, width: 1032, height: 750 };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 806 }, deviceScaleFactor: 1.25 });
const rects = {};
const tid = (id) => page.locator(`[data-testid="${id}"]`).first();
/** Screenshot the page area as `name`, and note where each of `marks` (name: locator or selector) is in it. */
async function snap(name, marks = {}, park = true, clip = CLIP) {
  await page.addStyleTag({ content: '.mp-toasts, .mp-toast, .mp-toastbar { display: none !important; }' }).catch(() => undefined);
  if (park) await page.mouse.move(700, 800);
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 84, clip });
  for (const [key, target] of Object.entries(marks)) {
    const box = await (typeof target === 'string' ? page.locator(target).first() : target).boundingBox().catch(() => null);
    if (!box) { console.warn(`no box for ${name}.${key}`); continue; }
    rects[`${name}.${key}`] = [Math.round(box.x - clip.x), Math.round(box.y - clip.y), Math.round(box.width), Math.round(box.height)];
  }
}
/** Scroll so `locator` sits `gap` pixels under the top bar. */
const under = async (locator, gap = 18) => {
  await locator.evaluate((el, g) => { const top = el.getBoundingClientRect().top + window.scrollY; window.scrollTo(0, top - 56 - g); }, gap);
  await page.waitForTimeout(500);
};

// Wait for a model with a line of at least four jobs that are not running yet. The simulation starts over on each
// load, so when it stays quiet for a while the page is loaded again.
let pick = null;
for (let attempt = 0; attempt < 30 && !pick; attempt++) {
  await page.goto(`${base}/queue`);
  await page.waitForSelector('[data-testid="queue-stats"]');
  await page.getByText('Everyone', { exact: true }).click();
  pick = await page.waitForFunction(() => {
    const lane = [...document.querySelectorAll('.aq-lane')].find((l) => l.querySelectorAll('.aq-job:not(.is-running)').length >= 4);
    if (!lane) return null;
    const waiting = [...lane.querySelectorAll('.aq-job:not(.is-running)')].map((j) => j.dataset.testid);
    return { lane: lane.dataset.testid, waiting: waiting.slice(0, 5) };
  }, null, { timeout: 30000, polling: 500 }).then((h) => h.jsonValue()).catch(() => null);
}
if (!pick) throw new Error('the mock queue stayed too quiet');
await page.waitForTimeout(1200);
console.log(`using ${pick.lane} with ${pick.waiting.length} waiting jobs`);
const lane = tid(pick.lane);
const target = tid(pick.waiting[pick.waiting.length - 1]);
const first = tid(pick.waiting[0]);
const button = (job, name) => job.getByRole('button', { name });

await page.evaluate(() => window.scrollTo(0, 0));
await snap('top', { stats: tid('queue-stats'), who: tid('queue-who'), mine: page.getByText('Only mine', { exact: true }).locator('xpath=..'), lane });
await under(lane, 14);
await snap('lane', {
  lane, first, target, move: button(target, 'Move to the front of the line'), prio: button(target, 'Change priority'), cancel: button(target, 'Cancel this job'),
  actions: target.locator('.aq-job__actions, .aq-job__side').first(),
});
await button(target, 'Change priority').click();
await page.waitForTimeout(500);
await snap('prio', { menu: page.locator('[role="menu"]').first(), target }, false);
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
await button(target, 'Move to the front of the line').click();
await page.waitForTimeout(1500);
await under(lane, 14);
await snap('moved', { lane, target });
// Tick the two jobs at the end of the line, as someone clearing out the queue would.
const rest = pick.waiting.slice(0, -1);
for (const id of rest.slice(-2)) await tid(id).locator('input[type="checkbox"]').first().evaluate((el) => el.click());
await page.waitForTimeout(500);
await under(tid('queue-bulk'), 14);
await snap('ticked', { bulk: tid('queue-bulk'), cancel: tid('queue-cancel-selected'), a: tid(rest[rest.length - 2]), b: tid(rest[rest.length - 1]) });
await tid('queue-cancel-selected').click();
await page.waitForTimeout(700);
await snap('confirm', { dialog: page.locator('[role="alertdialog"], [role="dialog"]').last() }, true, MIDDLE);

writeFileSync(join(out, 'rects.js'), `// Made by shoot.mjs: [x, y, width, height] in screenshot pixels (1032 x 750).\nwindow.RECTS = ${JSON.stringify(rects)};\n`);
await browser.close();
console.log(`wrote the Job queue screenshots to ${out}`);
