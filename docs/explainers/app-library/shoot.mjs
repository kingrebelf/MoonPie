#!/usr/bin/env node
// Takes the screenshots the Library explainer uses, from the mock app:
//   cd apps/web && VITE_MOCK=1 npx vite --port 7824 --strictPort --host 127.0.0.1
//   node docs/explainers/app-library/shoot.mjs [http://127.0.0.1:7824]
// Writes docs/explainers/app-library/shots/*.jpg and shots/coords.js.
import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shooter } from './shoot-kit.mjs';

const base = process.argv[2] ?? 'http://127.0.0.1:7824';
const out = join(dirname(fileURLToPath(import.meta.url)), 'shots');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1320, height: 1000 }, deviceScaleFactor: 2 });
page.setDefaultTimeout(8000);
const { shot, region, save } = shooter(page, out);
const id = (name) => `[data-testid="${name}"]`;
const btn = (name) => page.getByRole('button', { name }).first();
const tile = (text) => page.locator(id('gallery-item'), { hasText: text }).first();
const step = async (name, fn) => {
  try {
    await fn();
  } catch (e) {
    console.warn(`  ${name}: ${e.message.split('\n')[0]}`);
  }
};
/** The page beside the app's own menu, as far as the window shows it. */
async function view(name, marks = {}) {
  await page.evaluate(() => { window.scrollTo(0, 0); document.querySelectorAll('*').forEach((el) => { if (el.scrollTop) el.scrollTop = 0; }); });
  await page.waitForTimeout(200);
  const main = await page.locator('main').first().boundingBox();
  await region(name, { x: main.x, y: 56, width: 1320 - main.x, height: 1000 - 56 }, marks);
}
const search = page.getByPlaceholder(/Search prompts/);

await page.goto(`${base}/library`);
await page.waitForSelector(id('gallery-item'));
await page.waitForTimeout(1800);
// The mock server's alerts (a model that failed to load ...) pop up over the page: not part of this story.
await page.addStyleTag({ content: '[class*="toast"] { display: none !important; }' });
const pageMarks = {
  results: page.getByText('Results', { exact: true }).first(), space: page.getByText('Space used').first(), everything: page.getByRole('button', { name: /^Everything/ }).first(), favourites: page.getByRole('button', { name: /^Favourites/ }).first(),
  failed: page.getByRole('button', { name: /^Failed/ }).first(), collections: page.getByText('Collections', { exact: true }).nth(1), search, brain: id('library-brain-link'), select: id('select-mode'), kinds: page.getByRole('button', { name: /^Image/ }).first(),
  video: page.getByRole('button', { name: /^Video/ }).first(), grid: id('library-grid'), first: page.locator(id('gallery-item')).first(), star: page.locator(id('gallery-item')).nth(1).getByRole('button', { name: /favourites/ }),
};
await view('page', pageMarks);

// ---- Find things: search, kinds.
await step('search', async () => {
  await search.fill('robot');
  await page.waitForTimeout(1200);
  await view('search', pageMarks);
  await search.fill('');
  await page.waitForTimeout(600);
});
await step('kind', async () => {
  await page.getByRole('button', { name: /^Video/ }).first().click();
  await page.waitForTimeout(1000);
  await view('videos', pageMarks);
  await page.getByRole('button', { name: /^Video/ }).first().click();
  await page.waitForTimeout(600);
});

// ---- One result: its details, a tag.
await step('details', async () => {
  await tile('A lighthouse').getByRole('button', { name: /^Open/ }).click();
  await page.waitForTimeout(1200);
  const tag = page.getByPlaceholder('Add a tag');
  await tag.fill('bakery');
  await tag.press('Enter');
  await page.waitForTimeout(600);
  await region('details', { x: 800, y: 0, width: 520, height: 1000 }, { download: btn('Download'), studio: btn('Open in the Studio'), share: btn('Share'), tags: page.getByText('Tags', { exact: true }).last(), next: btn('Next result') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
});

// ---- Many at once: select, the bar, tag, collect, delete.
await step('select', async () => {
  await page.locator(id('select-mode')).click();
  await page.waitForTimeout(400);
  for (const n of [0, 3, 5]) {
    await page.locator(id('gallery-item')).nth(n).locator(id('select-mark')).click();
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(500);
  const barMarks = { bar: id('bulk-bar'), pick: btn(/^Pick/), star: id('bulk-favourite'), tag: id('bulk-tag'), collect: id('bulk-collect'), zip: id('bulk-download'), del: id('bulk-delete') };
  await view('selected', barMarks);
  await step('pick menu', async () => {
    await btn(/^Pick/).click();
    await page.waitForTimeout(500);
    await view('pick', { ...barMarks, menu: page.getByRole('menu').first() });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  });
  await step('collect', async () => {
    await page.locator(id('bulk-collect')).click();
    await page.waitForTimeout(700);
    await view('collect-menu', barMarks);
    await page.getByRole('menuitem', { name: /New collection/ }).click();
    await page.waitForTimeout(700);
    const dialog = page.locator('[role="dialog"]').last();
    await dialog.locator('input').first().fill('Bakery campaign');
    await page.waitForTimeout(300);
    await shot('collection-new', dialog);
    await dialog.getByRole('button', { name: /Create|Save|Make|Add/ }).last().click();
    await page.waitForTimeout(1200);
    await view('collected', { ...barMarks, collection: page.getByText('Bakery campaign').first() });
  });
  await step('delete', async () => {
    await page.locator(id('bulk-delete')).click();
    await page.waitForTimeout(800);
    await shot('delete', page.locator('[role="dialog"], [role="alertdialog"]').last());
    await page.keyboard.press('Escape');
  });
});
await step('collection', async () => {
  await page.keyboard.press('Escape');
  await page.getByText('Bakery campaign').first().click();
  await page.waitForTimeout(1200);
  await view('collection', pageMarks);
});
save();
await browser.close();
console.log(`wrote the Library screenshots to ${out}`);
