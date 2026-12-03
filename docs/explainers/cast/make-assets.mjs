#!/usr/bin/env node
// Makes the pictures and screenshots the Cast and Showrunner explainers use. Run it from the repository root with the
// mock app on port 7812 (`cd apps/web && VITE_MOCK=1 npx vite --port 7812 --strictPort --host 127.0.0.1`):
//
//   node --experimental-strip-types docs/explainers/cast/make-assets.mjs
//
// The drawings come from the mock's own art (apps/web/src/api/mock/cast-art.ts); the screenshots from the mock app.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const { characterSvg, sceneSvg } = await import(join(root, 'apps/web/src/api/mock/cast-art.ts'));
const base = process.env.MOCK_URL ?? 'http://127.0.0.1:7812';

const castDir = join(here);
const filmDir = join(here, '..', 'showrunner');
for (const dir of [join(castDir, 'art'), join(castDir, 'shots'), join(filmDir, 'art'), join(filmDir, 'shots')]) mkdirSync(dir, { recursive: true });

// ---- drawings ---------------------------------------------------------------------------------------------------
const biscuit = "a dented tin robot with round brass eyes, a flour-dusted apron and a tall baker's hat. gouache storybook illustration. Captain Biscuit";
for (const slot of ['portrait', 'side', 'back', 'full']) writeFileSync(join(castDir, 'art', `biscuit-${slot}.svg`), characterSvg(biscuit, slot, 640));
writeFileSync(join(castDir, 'art', 'scene-market.svg'), sceneSvg('a tin robot at a harbour town market at dusk, houses, sea', 4, 960, 540));
writeFileSync(join(castDir, 'art', 'scene-bakery.svg'), sceneSvg('a tin robot inside a bakery kitchen with a warm oven', 2, 960, 540));
writeFileSync(join(castDir, 'art', 'scene-clip.svg'), sceneSvg('a tin robot at a lighthouse door at night, moon, sea', 7, 960, 540));

const SHOTS = [
  'a lighthouse on a rock at dusk above a calm sea',
  'a small tin robot polishing a lighthouse lamp at night',
  'a wide night sea under a big moon, a lighthouse far away',
  'a lighthouse door at dusk, fog on the sea',
  'a small tin robot looking at a wooden door inside a room',
  'an open door, a tin robot, fog and night sea outside',
  'a very small boat in thick fog at night below a lighthouse',
  'a small boat on a dark sea in fog, moon behind clouds',
  'a tin robot beside the great lamp of a lighthouse at night',
  'a lighthouse beam sweeping over a night sea toward a harbour town',
  'a small boat sailing under the moon toward a harbour town at night',
  'a sleeping harbour town at night, a lighthouse on the far shore',
];
SHOTS.forEach((prompt, index) => writeFileSync(join(filmDir, 'art', `shot-${String(index + 1).padStart(2, '0')}.svg`), sceneSvg(`${prompt} gouache storybook`, 1, 672, 384)));
// A second look for shot 4 (a redone picture) and the wide frame of the finished film.
writeFileSync(join(filmDir, 'art', 'shot-04-b.svg'), sceneSvg('a lighthouse door at dusk, fog on the sea, a small boat gouache storybook', 3, 672, 384));
writeFileSync(join(filmDir, 'art', 'film-frame.svg'), sceneSvg('a small boat sailing under the moon toward a harbour town at night, lighthouse beam gouache storybook', 1, 1280, 720));

// ---- screenshots of the mock app ----------------------------------------------------------------------------------
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const shot = (file, options = {}) => page.screenshot({ path: file, type: 'jpeg', quality: 84, ...options });
const settle = (ms) => page.waitForTimeout(ms);

await page.goto(`${base}/workflows/cast`, { waitUntil: 'networkidle' });
await settle(2500);
await shot(join(castDir, 'shots', 'sheet.jpg'));

await page.goto(`${base}/studio/images`, { waitUntil: 'networkidle' });
await settle(1500);
const picker = page.getByTestId('cast-picker').first();
await picker.scrollIntoViewIfNeeded();
await settle(1500);
await picker.click();
await settle(600);
await shot(join(castDir, 'shots', 'image-menu.jpg'));
await page.keyboard.press('Enter');
await settle(1500);
await shot(join(castDir, 'shots', 'image-refs.jpg'));

await page.goto(`${base}/studio/voice`, { waitUntil: 'networkidle' });
await settle(2000);
const voicePicker = page.getByTestId('cast-picker').first();
await voicePicker.scrollIntoViewIfNeeded();
await settle(1500);
await voicePicker.click();
await settle(500);
await page.keyboard.press('Enter');
await settle(1500);
await shot(join(castDir, 'shots', 'voice.jpg'));

await page.goto(`${base}/workflows/showrunner`, { waitUntil: 'networkidle' });
await settle(1500);
await page.getByText('The Night Baker').first().click();
await settle(3000);
await shot(join(filmDir, 'shots', 'film.jpg'));
await page.getByTestId('film-timeline').scrollIntoViewIfNeeded();
await settle(1500);
await shot(join(filmDir, 'shots', 'timeline.jpg'));
await page.goto(`${base}/workflows/showrunner`, { waitUntil: 'networkidle' });
await settle(1200);
await page.getByText("The Lighthouse Keeper's Robot").first().click();
await settle(3000);
await shot(join(filmDir, 'shots', 'storyboard.jpg'));
await page.getByTestId('film-roll').click();
await settle(11000);
await shot(join(filmDir, 'shots', 'filming.jpg'));
await browser.close();
console.log('assets written');
