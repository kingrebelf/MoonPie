// Theme screenshots: Monitor, Chat and Login in every built-in palette x both modes, then a labelled contact sheet.
// The theme is set by writing the localStorage key before the page loads, so each shot also proves that
// /theme-boot.js stamps <html> before first paint. Output: apps/web/screenshots-real/themes/ and
// apps/web/screenshots-real/themes-contact-sheet.png.
//
// Usage: BASE=http://127.0.0.1:7720 node scripts/theme-screenshots.mjs [--only=aurora,ocean] [--views=monitor,chat,login] [--sheet-only]
//   BASE is a real Moon-Pie server (or a dev server proxying one), or a mock-mode dev server (MOCK=1). Monitor is shot
//   as the viewer and Chat as the operator (accounts without two-factor; override with MP_VIEWER / MP_OPERATOR = user:password).
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE ?? 'http://127.0.0.1:7720';
const MOCK = process.env.MOCK === '1';
const ACCOUNTS = { viewer: (process.env.MP_VIEWER ?? 'viewer:viewer-password-1').split(':'), operator: (process.env.MP_OPERATOR ?? 'operator:operator-password-1').split(':') };
const OUT = resolve(here, '../screenshots-real/themes');
const SHEET = resolve(here, '../screenshots-real/themes-contact-sheet.png');
const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1];
const PALETTES = [
  ['moonpie', 'Moon-Pie'], ['aurora', 'Aurora'], ['strawberry', 'Strawberry Shortcake'], ['blueberry', 'Blueberry'], ['mint-chip', 'Mint Chip'],
  ['salted-caramel', 'Salted Caramel'], ['red-velvet', 'Red Velvet'], ['lavender-haze', 'Lavender Haze'], ['matcha', 'Matcha'], ['ocean', 'Ocean'],
  ['sunset', 'Sunset'], ['graphite', 'Graphite'], ['midnight', 'Midnight'], ['high-contrast', 'High Contrast'],
];
const only = arg('only')?.split(',');
const views = (arg('views') ?? 'monitor,chat,login').split(',');
const MODES = ['dark', 'light'];
const VIEWS = { monitor: { path: '/monitor', wait: 3200, as: 'viewer' }, chat: { path: '/chat', wait: 1800, as: 'operator' }, login: { path: '/login', wait: 1500, anonymous: true } };

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const problems = [];

// Sign in once and share the session cookie: one login per shot would trip the server's login rate limit.
const sessions = {};
async function signIn(role) {
  const [user, pass] = ACCOUNTS[role];
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { waitUntil: 'load' });
  const status = await page.evaluate(async ([u, p]) => (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) })).status, [user, pass]);
  if (status !== 200) throw new Error(`sign-in as ${user} failed with ${status}`);
  sessions[role] = await ctx.storageState();
  await ctx.close();
}

async function shoot(palette, mode, view, attempt = 0) {
  const v = VIEWS[view];
  let retry = false;
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference', storageState: v.anonymous || MOCK ? undefined : sessions[v.as] });
  await ctx.addInitScript(([p, m]) => {
    try { localStorage.setItem('moonpie.ui.theme', JSON.stringify({ v: 1, mode: m, palette: p, updated_at: Date.now() })); } catch { /* ignore */ }
  }, [palette, mode]);
  // Keep the shots out of the account: the theme of this run must not follow the test users to other browsers.
  await ctx.route('**/api/auth/preferences', (r) => r.fulfill({ json: { preferences: {} } }));
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`${palette} ${mode} ${view}: ${String(e).slice(0, 160)}`));
  try {
    const q = MOCK && v.anonymous ? '?mockAuth=out' : '';
    await page.goto(`${BASE}${v.path}${q}`, { waitUntil: 'load', timeout: 30000 });
    // Stamped by theme-boot.js before the app bundle ran?
    const stamped = await page.evaluate(() => [document.documentElement.dataset.palette, document.documentElement.dataset.theme]);
    if (stamped[0] !== palette || stamped[1] !== mode) problems.push(`${palette} ${mode} ${view}: <html> says ${stamped.join('/')}`);
    await page.waitForSelector('#root > *', { timeout: 20000 });
    await page.waitForTimeout(v.wait);
    // The session can end mid-run (server restart): sign in again and retake the shot.
    if (!v.anonymous && !MOCK && new URL(page.url()).pathname.startsWith('/login')) throw new Error('signed out');
    await page.screenshot({ path: `${OUT}/${view}.${palette}.${mode}.png` });
  } catch (e) {
    if (attempt < 2) retry = true;
    else problems.push(`${palette} ${mode} ${view}: ${e.message.split('\n')[0]}`);
  }
  await ctx.close();
  if (retry) {
    if (!v.anonymous && !MOCK) await signIn(v.as).catch(() => {});
    await shoot(palette, mode, view, attempt + 1);
  }
}

if (!process.argv.includes('--sheet-only')) {
  if (!MOCK) for (const role of new Set(views.map((v) => VIEWS[v].as).filter(Boolean))) await signIn(role);
  const jobs = [];
  for (const [id] of PALETTES) if (!only || only.includes(id)) for (const mode of MODES) for (const view of views) jobs.push([id, mode, view]);
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      await shoot(...job);
    }
  }));
}

// Contact sheet: one row per palette, dark and light side by side for each view.
const cell = (view, id, mode) => {
  const f = `${OUT}/${view}.${id}.${mode}.png`;
  return existsSync(f) ? `<figure><img src="${pathToFileURL(f).href}"><figcaption>${view} · ${mode}</figcaption></figure>` : `<figure class="missing"><figcaption>${view} · ${mode}: missing</figcaption></figure>`;
};
const html = `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; padding: 28px; background: #111; color: #eee; font: 15px/1.3 system-ui, sans-serif; width: 2480px; }
  h1 { font-size: 26px; margin: 0 0 6px; } p { margin: 0 0 22px; color: #aaa; }
  section { display: grid; grid-template-columns: 170px repeat(6, 1fr); gap: 10px; align-items: center; margin-bottom: 12px; }
  h2 { font-size: 19px; margin: 0; } h2 small { display: block; font-weight: 400; color: #999; font-size: 12px; margin-top: 3px; }
  figure { margin: 0; } img { display: block; width: 100%; border-radius: 6px; border: 1px solid #333; }
  figcaption { font-size: 11px; color: #999; margin-top: 3px; } .missing { height: 220px; border: 1px dashed #555; display: grid; place-items: center; }
</style><h1>Moon-Pie themes: every built-in palette in dark and light</h1><p>Monitor, Chat and Login at 1440 x 900. Generated by apps/web/scripts/theme-screenshots.mjs.</p>
${PALETTES.map(([id, name]) => `<section><h2>${name}<small>data-palette="${id}"</small></h2>${views.flatMap((view) => MODES.map((mode) => cell(view, id, mode))).join('')}</section>`).join('\n')}`;
const sheetHtml = resolve(OUT, '_contact-sheet.html');
writeFileSync(sheetHtml, html);
const ctx = await browser.newContext({ viewport: { width: 2536, height: 1200 } });
const page = await ctx.newPage();
await page.goto(pathToFileURL(sheetHtml).href, { waitUntil: 'load' });
await page.waitForTimeout(500);
await page.screenshot({ path: SHEET, fullPage: true });
await browser.close();
console.log(problems.length ? `Problems:\n  ${problems.join('\n  ')}` : 'No problems.');
console.log(`Contact sheet: ${SHEET}`);
