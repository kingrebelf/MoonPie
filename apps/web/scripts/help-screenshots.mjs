// Settings help screenshots: the Agents, Security, Tunnel, Listeners and API keys pages with a help popover open,
// in two palettes, light and dark, desktop and phone width, plus the danger confirmation dialog and the search.
// Output: apps/web/screenshots/help/. Also checks that each popover opens on hover, on keyboard focus and on click,
// closes on Escape, and stays inside the viewport.
//
// Usage: BASE=http://127.0.0.1:7711 node scripts/help-screenshots.mjs     (a mock-mode dev server: npm run dev:mock)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE ?? 'http://127.0.0.1:7711';
const OUT = resolve(here, '../screenshots/help');
mkdirSync(OUT, { recursive: true });

const PAGES = [
  { name: 'agents', path: '/settings/agents', tip: 'help-agents.allow_unsandboxed' },
  { name: 'agents-public-api', path: '/settings/agents', tip: 'help-agents.expose_public_api' },
  { name: 'security', path: '/settings/security', tip: 'help-settings.cors.origins' },
  { name: 'tunnel', path: '/settings/tunnel', tip: 'help-ui.tunnel.token' },
  { name: 'listeners', path: '/settings/listeners', tip: 'help-listeners.*.host', phoneTip: 'help-ui.listeners.profiles.full' },
  { name: 'keys', path: '/keys', open: 'keys-create', tip: 'help-ui.keys.scopes.admin' },
];
const THEMES = [['moonpie', 'dark'], ['strawberry', 'light']];
const SIZES = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const problems = [];

const browser = await chromium.launch();
async function context(palette, mode, size) {
  const ctx = await browser.newContext({ viewport: SIZES[size], deviceScaleFactor: size === 'phone' ? 2 : 1, hasTouch: size === 'phone' });
  await ctx.addInitScript(([p, m]) => { try { localStorage.setItem('moonpie.ui.theme', JSON.stringify({ v: 1, mode: m, palette: p, updated_at: Date.now() })); } catch { /* ignore */ } }, [palette, mode]);
  return ctx;
}

async function popoverBox(page) {
  const pop = page.locator('.mp-helppop');
  await pop.waitFor({ state: 'visible', timeout: 4000 });
  await page.waitForTimeout(250);
  // The first page of a fresh dev server may still be settling: a missing box is not a failure of the popover.
  return pop.boundingBox({ timeout: 3000 }).catch(() => null);
}

for (const [palette, mode] of THEMES) {
  for (const size of Object.keys(SIZES)) {
    const ctx = await context(palette, mode, size);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => problems.push(`${palette} ${size}: ${String(e).slice(0, 200)}`));
    for (const p of PAGES) {
      const tag = `${p.name}.${palette}-${mode}.${size}`;
      try {
        await page.goto(`${BASE}${p.path}`, { waitUntil: 'networkidle' });
        await page.waitForTimeout(700);
        if (p.open) { await page.getByTestId(p.open).first().click(); await page.waitForTimeout(600); }
        const btn = page.getByTestId(size === 'phone' && p.phoneTip ? p.phoneTip : p.tip).first();
        await btn.scrollIntoViewIfNeeded();
        // Click (tap on a phone): pins the popover open.
        await btn.click();
        const box = await popoverBox(page);
        const vp = SIZES[size];
        if (box && (box.x < 0 || box.y < 0 || box.x + box.width > vp.width + 1 || box.y + box.height > vp.height + 1)) problems.push(`${tag}: popover outside the viewport ${JSON.stringify(box)}`);
        if (size === 'desktop' && palette === 'moonpie') {
          await page.locator('.mp-helppop__more', { hasText: 'Learn more' }).first().click().catch(() => {});
          await page.waitForTimeout(200);
        }
        await page.screenshot({ path: `${OUT}/${tag}.png` });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(250);
        if (await page.locator('.mp-helppop').count()) problems.push(`${tag}: Escape did not close the popover`);
        if (size === 'desktop' && palette === 'moonpie') {
          // Hover opens it, leaving closes it.
          await btn.hover();
          await popoverBox(page);
          await page.mouse.move(2, 2);
          await page.waitForTimeout(500);
          if (await page.locator('.mp-helppop').count()) problems.push(`${tag}: moving away did not close the hover popover`);
          // Keyboard focus opens it too (from somewhere else: Escape left the focus on the button).
          await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
          await btn.focus();
          await popoverBox(page);
          await page.keyboard.press('Escape');
          await page.waitForTimeout(200);
        }
      } catch (e) {
        problems.push(`${tag}: ${String(e).split('\n')[0]}`);
      }
    }
    // The danger confirmation and the search, once per theme and size.
    try {
      await page.goto(`${BASE}/settings/agents`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(700);
      const track = page.getByTestId('field-agents.allow_unsandboxed').locator('.mp-switch__track').first();
      await track.scrollIntoViewIfNeeded();
      await track.click();
      await page.waitForTimeout(500);
      await page.getByTestId('settings-save').click({ force: true });
      await page.getByTestId('risk-confirm-list').waitFor({ timeout: 4000 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${OUT}/confirm.${palette}-${mode}.${size}.png` });
      if (!(await page.getByTestId('risk-confirm').isDisabled())) problems.push(`confirm ${palette} ${size}: Save anyway is enabled before the box is ticked`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await page.getByTestId('settings-discard').click({ force: true });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.getByTestId('settings-search').fill('internet');
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}/search.${palette}-${mode}.${size}.png` });
      await page.getByTestId('settings-search').fill('');
      await page.locator('.mp-helpintro > summary').first().click();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${OUT}/intro.${palette}-${mode}.${size}.png` });
    } catch (e) {
      problems.push(`confirm/search ${palette} ${size}: ${String(e).split('\n')[0]}`);
    }
    await ctx.close();
  }
}
await browser.close();
if (problems.length) {
  console.error(`${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`wrote ${OUT}`);
