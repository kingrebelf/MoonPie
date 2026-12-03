#!/usr/bin/env node
// Makes what the Recast explainer shows besides its own drawing:
//   assets/source.mp4     a 6 s cartoon clip of a person waving and talking (drawn by figure.js), the "video to recast"
//   assets/character.png  the new character's portrait, the "reference picture"
//   shots/*.png           the Recast form, the workflow page and the hub card, from the mock app
//
//   (cd apps/web && VITE_MOCK=1 npx vite --port 7818 --strictPort --host 127.0.0.1) &
//   node docs/explainers/recast/make-assets.mjs [http://127.0.0.1:7818]
// Then the video (narrated by this server's own speech route; the poster is the title frame):
//   POSTER_AT=5.5 MOONPIE_KEY_FILE=<file with a voice key> node scripts/explainer/render.mjs docs/explainers/recast apps/web/public/explainers/recast.mp4
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const base = process.argv[2] ?? 'http://127.0.0.1:7818';
mkdirSync(join(here, 'assets'), { recursive: true });
mkdirSync(join(here, 'shots'), { recursive: true });
const browser = await chromium.launch();

// 1. The cartoon clip and the portrait.
const draw = await browser.newPage({ viewport: { width: 480, height: 480 } });
const frames = mkdtempSync(join(tmpdir(), 'recast-assets-'));
await draw.setContent('<body style="margin:0;background:#000"><div id="f"></div></body>');
await draw.addScriptTag({ path: join(here, 'figure.js') });
for (let n = 0; n < 96; n += 1) {
  await draw.evaluate((t) => { document.getElementById('f').innerHTML = window.RecastFigure.frameSvg(t, 'original', 480); }, n / 16);
  await draw.screenshot({ path: join(frames, `${String(n).padStart(4, '0')}.png`) });
}
const ffmpeg = spawnSync('ffmpeg', ['-y', '-v', 'error', '-framerate', '16', '-i', join(frames, '%04d.png'), '-f', 'lavfi', '-i', 'sine=frequency=220:duration=6', '-shortest',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '26', '-c:a', 'aac', '-b:a', '48k', join(here, 'assets', 'source.mp4')]);
if (ffmpeg.status !== 0) throw new Error(`ffmpeg: ${ffmpeg.stderr}`);
rmSync(frames, { recursive: true, force: true });
await draw.setViewportSize({ width: 320, height: 370 });
await draw.evaluate(() => { document.getElementById('f').innerHTML = window.RecastFigure.portraitSvg(320); });
await draw.screenshot({ path: join(here, 'assets', 'character.png') });
await draw.close();

// 2. The app, in mock mode.
const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
await page.goto(`${base}/workflows`, { waitUntil: 'networkidle' });
const card = page.locator('.wf-card', { hasText: 'Recast' }).first();
await card.screenshot({ path: join(here, 'shots', 'card.png') });
await page.goto(`${base}/workflows/recast`, { waitUntil: 'networkidle' });
await page.locator('[data-testid="recast-workflow"]').screenshot({ path: join(here, 'shots', 'workflow.png') });
await page.goto(`${base}/studio/video?mode=recast`, { waitUntil: 'networkidle' });
const form = page.locator('[data-testid="recast-form"]');
const panel = form.locator('xpath=ancestor::*[contains(@class,"st-card") or contains(@class,"st-panel") or self::section][1]');
const shoot = async (name) => { await ((await panel.count()) ? panel : form).screenshot({ path: join(here, 'shots', name) }); };
await shoot('form-empty.png');
await form.locator('[data-testid="recast-source"] input[type=file]').setInputFiles(join(here, 'assets', 'source.mp4'));
await page.waitForTimeout(1200);
await form.locator('.st-drop:not(.rc-source) input[type=file]').first().setInputFiles(join(here, 'assets', 'character.png'));
await page.waitForTimeout(600);
await form.locator('textarea').first().fill('A woman with short red hair in a green raincoat');
await form.locator('select').first().selectOption({ index: 1 });
await page.waitForTimeout(200);
await shoot('form-filled.png');
await form.getByText('Everyone real who appears').click();
await page.waitForTimeout(200);
await shoot('form-consent.png');
await page.locator('[data-testid="studio-generate"]').click();
await page.waitForTimeout(2500);
await page.setViewportSize({ width: 1280, height: 720 });
await page.screenshot({ path: join(here, 'shots', 'started.png') });
await browser.close();
console.log('assets and shots written');
