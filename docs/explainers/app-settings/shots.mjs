// Screenshots for the Settings explainer, from the mock app:
//   (cd apps/web && VITE_MOCK=1 npx vite --port 7825 --strictPort --host 127.0.0.1) &
//   node docs/explainers/app-settings/shots.mjs        (from the repository root; BASE overrides the address)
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
// Toasts would sit over what the scene points at.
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
const go = async (section) => { await page.goto(`${BASE}/settings/${section}`); await page.waitForTimeout(1800); };
/** Scrolls so that the element sits `top` pixels under the top of the window. */
const bring = async (locator, top = 90) => { await locator.first().evaluate((el, y) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - y), top); await page.waitForTimeout(500); };

// Your account: who you are, then the sign-in security cards.
await go('account');
await mark('account.nav', id('settings-nav-account'));
await mark('account.nav.end', id('settings-nav-about'));
await mark('account.search', id('settings-search'));
await shot('account');
await bring(page.getByText('Your password', { exact: true }), 120);
await mark('security.password', page.getByText('Your password', { exact: true }));
await mark('security.twofactor', page.getByRole('button', { name: /Set up two-factor/ }));
await mark('security.twofactor.title', page.getByText('Two-factor sign-in', { exact: true }));
await shot('security');
await bring(page.getByText('Where you are signed in', { exact: true }), 120);
await mark('sessions.title', page.getByText('Where you are signed in', { exact: true }));
await shot('sessions');

// Appearance: mode and palette. The second palette is picked so the whole app changes colour, then put back.
await go('appearance');
await bring(page.getByText('Palette', { exact: true }), 110);
const palettes = page.locator('button, [role=radio]').filter({ hasText: 'How is the queue?' });
await mark('appearance.first', palettes.nth(0));
await mark('appearance.second', palettes.nth(1));
await shot('appearance-1');
await palettes.nth(1).click();
await page.waitForTimeout(900);
await shot('appearance-2');
await palettes.nth(0).click();
await page.waitForTimeout(600);

// The owner's sections.
for (const section of ['pool', 'network', 'backup']) {
  await go(section);
  await mark(`${section}.nav`, id(`settings-nav-${section}`));
  await shot(section);
}

// Search every setting.
await go('pool');
await id('settings-search').pressSequentially('idle', { delay: 40 });
await page.waitForTimeout(1200);
await mark('search.box', id('settings-search'));
await mark('search.first', page.getByText('Idle unload', { exact: true }));
await shot('search');

// Help on one setting, and what changing it looks like.
await go('pool');
const field = id('field-pool.min_residency_s');
// The live pool cards above the field grow while the page is open, so it is brought back into place before each shot.
const help = page.getByRole('button', { name: 'About Min residency' });
await bring(field, 260);
await mark('field.box', field);
await mark('field.help', help);
await shot('field');
await bring(field, 260);
await help.click({ timeout: 5000 });
await page.waitForTimeout(500);
await mark('help.field', field);
await mark('help.popover', page.locator('[role=dialog], [role=tooltip], .mp-popover').last());
await shot('help');
await page.keyboard.press('Escape');
await page.waitForTimeout(400);
await field.fill('90', { timeout: 5000 });
await page.mouse.move(700, 30); // off the help buttons, which open on hover
await page.waitForTimeout(700);
await bring(field, 260);
await mark('changed.field', field);
await mark('changed.unsaved', page.getByText('1 unsaved change'));
await mark('changed.save', page.getByRole('button', { name: 'Save', exact: true }));
await shot('changed');

writeFileSync(join(out, 'rects.js'), `window.RECTS = ${JSON.stringify(rects, null, 1)};\n`);
await browser.close();
console.log(`wrote the shots to ${out}`);
