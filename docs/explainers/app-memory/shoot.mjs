#!/usr/bin/env node
// Takes the screenshots the Memory explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7821 --strictPort --host 127.0.0.1
//   node docs/explainers/app-memory/shoot.mjs [http://127.0.0.1:7821]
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
// Dialogs sit in the middle of the window, so their pictures are taken around the middle.
const MIDDLE = { x: 124, y: 28, width: 1032, height: 750 };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 806 }, deviceScaleFactor: 1.25 });
const rects = {};
/** Screenshot the page area as `name`, and note where each of `marks` (name: locator or selector) is in it. */
async function snap(name, marks = {}, clip = CLIP) {
  await page.addStyleTag({ content: '.mp-toasts, .mp-toast, .mp-toastbar { display: none !important; }' }).catch(() => undefined);
  await page.mouse.move(1270, 800);
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 84, clip });
  for (const [key, target] of Object.entries(marks)) {
    const box = await (typeof target === 'string' ? page.locator(target).first() : target).boundingBox().catch(() => null);
    if (!box) { console.warn(`no box for ${name}.${key}`); continue; }
    rects[`${name}.${key}`] = [Math.round(box.x - clip.x), Math.round(box.y - clip.y), Math.round(box.width), Math.round(box.height)];
  }
}
const button = (name) => page.getByRole('button', { name, exact: true }).first();
const dialog = page.locator('[role="dialog"]').last();
const card = (name) => page.locator('.mem-list > *, .mem-card, li', { has: page.getByText(name, { exact: true }) }).last();

await page.goto(`${base}/memory`);
await button('New memory').waitFor();
await page.waitForTimeout(1200);
const bar = { exportJson: button('Export JSON'), exportMd: button('Export Markdown'), importBtn: button('Import'), add: button('New memory'), search: page.getByLabel('Search memories'), type: page.getByLabel('Type') };
await snap('list', { ...bar, first: card('Editor'), second: card('Home server'), third: card('Short answers'), edit: page.getByLabel('Edit Short answers'), del: page.getByLabel('Delete Short answers') });

// The worked example: one new memory.
await button('New memory').click();
await dialog.waitFor();
await page.waitForTimeout(500);
await dialog.getByLabel('Name', { exact: true }).fill('City');
await dialog.getByLabel('Short description').fill('Lives in Montreal');
await dialog.locator('textarea').fill('Lives in Montreal. Use metric units and Canadian spelling.');
await snap('new', { dialog, name: dialog.getByLabel('Name', { exact: true }), type: dialog.locator('select, [role="combobox"]').first(), text: dialog.locator('textarea'), save: dialog.getByRole('button', { name: 'Save' }) }, MIDDLE);
await dialog.getByRole('button', { name: 'Save' }).click();
await page.getByText('City', { exact: true }).first().waitFor();
await page.waitForTimeout(900);
await snap('saved', { city: card('City'), count: page.getByText(/of 2000/) });

// Edit one.
await page.getByLabel('Edit Short answers').click();
await dialog.waitFor();
await page.waitForTimeout(500);
await snap('edit', { dialog, text: dialog.locator('textarea') }, MIDDLE);
await dialog.getByRole('button', { name: 'Cancel' }).click();
await page.waitForTimeout(400);

// Import: what another assistant remembers, pasted as text.
await button('Import').click();
await dialog.waitFor();
await page.waitForTimeout(500);
await snap('import', { dialog, tabs: dialog.getByText('Paste text', { exact: true }).locator('xpath=../..'), file: dialog.getByText('A file', { exact: true }), paste: dialog.getByText('Paste text', { exact: true }), llm: dialog.getByText('Paste, split by the LLM', { exact: true }), help: dialog.getByText('Where do I get my memories from other assistants?') }, MIDDLE);
await dialog.getByText('Paste text', { exact: true }).click();
await page.waitForTimeout(400);
await dialog.locator('textarea').first().fill('- Works night shifts as a nurse\n- Is learning Spanish, at beginner level\n- Prefers recipes without nuts');
await snap('pasted', { dialog, text: dialog.locator('textarea').first(), preview: dialog.getByRole('button', { name: 'Preview' }) }, MIDDLE);
await dialog.getByRole('button', { name: 'Preview' }).click();
await page.waitForTimeout(1500);
await snap('preview', { dialog, go: dialog.locator('button.mp-btn--primary').last() }, MIDDLE);
await dialog.locator('button.mp-btn--primary').last().click();
await page.waitForTimeout(1500);
await snap('imported', { count: page.getByText(/of 2000/), dialog }, MIDDLE);
await dialog.getByRole('button', { name: 'Done' }).click();
await page.waitForTimeout(900);
await snap('after', { count: page.getByText(/of 2000/), list: page.locator('.mem-list').first() });

writeFileSync(join(out, 'rects.js'), `// Made by shoot.mjs: [x, y, width, height] in screenshot pixels (1032 x 750).\nwindow.RECTS = ${JSON.stringify(rects)};\n`);
await browser.close();
console.log(`wrote the Memory screenshots to ${out}`);
