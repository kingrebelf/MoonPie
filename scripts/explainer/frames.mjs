#!/usr/bin/env node
// Draws single frames of an explainer scene, to check it while writing it (no video, no narration):
//   node scripts/explainer/frames.mjs <scene-folder> <out-folder> 0.5 7 12.25 ...
// Writes <out-folder>/t<seconds>.png for each time, at 1280x720 like render.mjs.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [sceneDir, outDir, ...times] = process.argv.slice(2);
if (!sceneDir || !outDir || !times.length) {
  console.error('usage: frames.mjs <scene-folder> <out-folder> <seconds> [<seconds> ...]');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
// PLAYWRIGHT_CHROMIUM_PATH: a Chromium of your own when the one of this Playwright version is not installed.
const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
await page.route(/^https?:/, (r) => r.abort());
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
await page.goto(pathToFileURL(resolve(sceneDir, 'scene.html')).href);
await page.waitForFunction(() => typeof window.seek === 'function' && typeof window.DURATION === 'number');
await page.evaluate(() => document.fonts?.ready);
for (const time of times) {
  await page.evaluate((t) => window.seek(t), Number(time));
  await page.screenshot({ path: join(outDir, `t${time}.png`), type: 'png' });
}
await browser.close();
if (problems.length) console.error(`page errors:\n${problems.join('\n')}`);
console.log(`wrote ${times.length} frames to ${outDir}`);
