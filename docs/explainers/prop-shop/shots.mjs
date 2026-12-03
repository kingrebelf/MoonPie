// Takes the screenshots the Prop Shop and Share Slices explainers use, from the mock app.
//   cd apps/web && VITE_MOCK=1 npx vite --port 7816 --strictPort --host 127.0.0.1
//   node docs/explainers/prop-shop/shots.mjs            (BASE=http://127.0.0.1:7816 by default)
// Writes docs/explainers/prop-shop/shots/*.png and docs/explainers/share-slices/shots/*.png, and fails on a console error.
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7816';
const here = dirname(fileURLToPath(import.meta.url));
const out = { props: resolve(here, 'shots'), share: resolve(here, '../share-slices/shots') };
for (const dir of Object.values(out)) mkdirSync(dir, { recursive: true });

const browser = await chromium.launch();
/** Where things are in each picture (viewport pixels), so the scenes can point at them: written to shots/marks.js. */
const marks = { props: {}, share: {} };
async function mark(set, name, locator) {
  const box = await locator.first().boundingBox().catch(() => null);
  if (box) marks[set][name] = { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) };
}
const errors = [];
async function page(width = 1280, height = 720) {
  const p = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  p.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(`${p.url()}: ${m.text()}`); });
  p.on('pageerror', (e) => errors.push(`${p.url()}: ${e.message}`));
  return p;
}
// The mock's demo alerts pop up as toasts now and then: close them so they are not in the pictures.
async function shot(p, dir, name) {
  for (const close of await p.locator('.mp-toast button[aria-label], [role="status"] button[aria-label="Dismiss"], [role="alert"] button[aria-label="Dismiss"]').all()) await close.click().catch(() => undefined);
  await p.waitForTimeout(250);
  await p.screenshot({ path: resolve(dir, `${name}.png`) });
}

// ---- Prop Shop ----
{
  const p = await page();
  await p.goto(`${BASE}/workflows/prop-shop`);
  await p.getByTestId('ps-prompt').waitFor();
  await p.waitForTimeout(1200);
  // (The empty start page is not used by the scene.)
  await p.getByTestId('ps-prompt').fill('twelve props for an abandoned subway station, chunky low-poly, muted colours');
  await p.waitForTimeout(300);
  await shot(p, out.props, '02-typed');
  await mark('props', 'prompt', p.getByTestId('ps-prompt'));
  await mark('props', 'start', p.getByTestId('ps-start'));
  await p.getByTestId('ps-start').click();
  await p.getByTestId('ps-pack').waitFor();
  await p.waitForTimeout(5200);
  await shot(p, out.props, '03-painting');
  await p.getByText('Ready to review').waitFor({ timeout: 30000 });
  await p.waitForTimeout(1200);
  await shot(p, out.props, '04-review');
  await mark('props', 'style', p.locator('.ps-style'));
  await mark('props', 'sheet', p.locator('.ps-sheet'));
  await p.getByTestId('ps-prop-5').scrollIntoViewIfNeeded();
  await p.locator('[data-testid="ps-prop-5"] .ps-tile__foot label').click();
  await p.getByTestId('ps-again-3').click();
  await p.getByTestId('ps-prop-4').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await p.waitForTimeout(700);
  await shot(p, out.props, '05-again');
  await mark('props', 'again', p.getByTestId('ps-again-3'));
  await mark('props', 'untick', p.locator('[data-testid="ps-prop-5"] .ps-tile__foot label'));
  await p.getByText('Ready to review').waitFor({ timeout: 15000 });
  await p.getByText('FBX · Unity, Unreal').click();
  await p.waitForTimeout(400);
  await p.getByTestId('ps-build').scrollIntoViewIfNeeded();
  await p.waitForTimeout(300);
  await shot(p, out.props, '06-settings');
  await mark('props', 'side', p.locator('.ps-side'));
  await mark('props', 'build', p.getByTestId('ps-build'));
  await p.getByTestId('ps-build').click();
  await p.waitForTimeout(16000);
  await p.locator('.ps-head').scrollIntoViewIfNeeded();
  await p.waitForTimeout(300);
  await shot(p, out.props, '07-building');
  await mark('props', 'progress', p.getByTestId('ps-progress'));
  await p.getByTestId('ps-download').waitFor({ timeout: 120000 });
  await p.getByText('Built', { exact: true }).first().waitFor({ timeout: 120000 });
  await p.waitForFunction(() => document.querySelector('[data-testid="ps-progress"]')?.textContent?.startsWith('11 of 11'), null, { timeout: 120000 });
  await p.waitForTimeout(800);
  // (The finished pack is only waited for; the scene shows the preview.)
  await mark('props', 'download', p.getByTestId('ps-download'));
  await p.getByRole('button', { name: /3D model of Crate/ }).click();
  await p.waitForTimeout(3500);
  await shot(p, out.props, '09-preview');
  await p.close();
}

// ---- Share Slices ----
{
  const p = await page();
  await p.goto(`${BASE}/workflows/share-slices`);
  await p.getByText('Your links').waitFor();
  await p.waitForTimeout(1000);
  await shot(p, out.share, '01-links');
  await mark('share', 'off', p.getByTestId('share-off'));
  await mark('share', 'row', p.locator('.shr-item'));
  await p.goto(`${BASE}/library`);
  await p.waitForTimeout(2500);
  // (The Library grid is not used by the scene.)
  const tile = p.locator('[data-testid^="library-item"], .lib-tile, .lib-card').first();
  if (await tile.count()) {
    await tile.click();
    await p.waitForTimeout(1200);
    const open = p.getByTestId('share-open').first();
    if (await open.count()) {
      await shot(p, out.share, '03-details');
      await mark('share', 'share', open);
      await open.click();
      await p.getByTestId('share-create').waitFor();
      await p.getByLabel('Passcode').fill('moonlight');
      await p.waitForTimeout(500);
      await shot(p, out.share, '04-dialog');
      await mark('share', 'expires', p.getByRole('radiogroup', { name: 'Expires' }));
      await mark('share', 'passcode', p.getByLabel('Passcode'));
      await mark('share', 'create', p.getByTestId('share-create'));
      await p.getByTestId('share-create').click();
      await p.getByTestId('share-link').waitFor();
      await p.waitForTimeout(600);
      await shot(p, out.share, '05-link');
      await mark('share', 'link', p.getByTestId('share-link'));
    } else errors.push('the Library details panel shows no Share button');
  } else errors.push('no Library tile found to open');
  await p.goto(`${BASE}/share.html?t=FlourDustFlourDustFlourDustFlourDustFlour9t`);
  await p.getByTestId('share-item').waitFor();
  await p.waitForTimeout(1500);
  await shot(p, out.share, '06-song');
  await p.goto(`${BASE}/share.html?t=SubwayPropsSubwayPropsSubwayPropsSubwayPr4Q`);
  await p.getByTestId('share-grid').waitFor();
  await p.waitForTimeout(1500);
  await shot(p, out.share, '07-collection');
  await p.locator('.sp-tile').first().click();
  await p.waitForTimeout(3500);
  await shot(p, out.share, '08-model');
  await p.goto(`${BASE}/share.html?t=${'x'.repeat(43)}`);
  await p.waitForTimeout(900);
  await shot(p, out.share, '09-ended');
  await p.goto(`${BASE}/settings/security`);
  await p.waitForTimeout(1500);
  const row = p.getByText('Let share links be made', { exact: false }).first();
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await p.waitForTimeout(500);
  await shot(p, out.share, '10-setting');
  await mark('share', 'enabled', row.locator('xpath=ancestor::*[self::div or self::label][3]'));
  await mark('share', 'enabledText', row);
  await p.close();
}

await browser.close();
writeFileSync(resolve(out.props, 'marks.js'), `window.MARKS = ${JSON.stringify(marks.props)};\n`);
writeFileSync(resolve(out.share, 'marks.js'), `window.MARKS = ${JSON.stringify(marks.share)};\n`);
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log('screenshots written');
