// Loads every view in mock mode at desktop and phone widths in both themes, fails on console errors, and saves
// PNGs to apps/web/screenshots/. Usage: node scripts/screenshots.mjs [--only=monitor,chat] [--theme=dark] [--vp=desktop]
// Expects the mock dev server (npm run dev:mock) or preview on BASE (default http://127.0.0.1:7810).
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7810';
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../screenshots');
const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1];
const only = arg('only')?.split(',');
const themes = arg('theme') ? [arg('theme')] : ['dark', 'light'];
const vps = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const vpNames = arg('vp') ? [arg('vp')] : Object.keys(vps);

/** name, path, extra query (mock flags), optional prepare(page), fullPage */
const VIEWS = [
  { name: 'login', path: '/login', q: 'mockAuth=out' },
  { name: 'setup', path: '/setup', q: 'mockSetup=1' },
  { name: 'monitor', path: '/monitor', wait: 3500, full: true },
  { name: 'monitor-top', path: '/monitor', wait: 3500 },
  { name: 'chat', path: '/chat', wait: 1500 },
  { name: 'chat-empty', path: '/chat', q: 'new=1', wait: 800 },
  { name: 'agents-projects', path: '/agents' },
  { name: 'agents-project', path: '/agents/projects/prj_inventory', wait: 1200 },
  { name: 'agents-session', path: '/agents/sessions/ses_inventory_1', wait: 2500 },
  { name: 'agents-fleet', path: '/agents/fleets', wait: 2500, full: true },
  { name: 'studio-images', path: '/studio/images', wait: 1500 },
  { name: 'library', path: '/library', wait: 1500, full: true },
  { name: 'studio-3d', path: '/studio/3d', wait: 3000 },
  { name: 'studio-sound', path: '/studio/sound', wait: 1500 },
  { name: 'studio-video', path: '/studio/video', wait: 1500 },
  { name: 'studio-avatar', path: '/studio/avatar', wait: 1500 },
  { name: 'studio-voice', path: '/studio/voice', wait: 1500 },
  { name: 'studio-decisions', path: '/studio/decisions', wait: 1500, full: true },
  { name: 'studio-decisions-run', path: '/studio/decisions', wait: 1200, full: true, run: true },
  { name: 'keys', path: '/keys', wait: 1200, full: true },
  { name: 'keys-empty', path: '/keys', q: 'mockEmpty=1' },
  { name: 'settings-models', path: '/settings/models', full: true },
  { name: 'settings-pool', path: '/settings/pool', full: true },
  { name: 'settings-thermal', path: '/settings/thermal', wait: 1500, full: true },
  { name: 'settings-security', path: '/settings/security', full: true },
  { name: 'settings-tunnel', path: '/settings/tunnel', full: true },
  { name: 'settings-listeners', path: '/settings/listeners', full: true },
  { name: 'settings-logging', path: '/settings/logging', full: true },
  { name: 'settings-backup', path: '/settings/backup', full: true },
  { name: 'settings-audit', path: '/settings/audit' },
  { name: 'settings-about', path: '/settings/about', full: true },
  { name: 'docs', path: '/docs', wait: 1200 },
  { name: 'downloads', path: '/downloads' },
  { name: 'gallery', path: '/gallery', wait: 2500, full: true },
  { name: 'gallery-top', path: '/gallery', wait: 2000 },
  { name: 'viewer-monitor', path: '/chat', q: 'mockRole=viewer', wait: 2500 },
  { name: 'offline', path: '/monitor', q: 'mockOffline=1', wait: 9000 },
  { name: 'not-found', path: '/nope' },
];

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
let failures = 0;
const report = [];
for (const vpName of vpNames) {
  for (const theme of themes) {
    for (const v of VIEWS) {
      if (only && !only.some((o) => v.name.startsWith(o))) continue;
      // A fresh context per view: mock flags live in sessionStorage and must not leak between views.
      const ctx = await browser.newContext({ viewport: vps[vpName], deviceScaleFactor: vpName === 'phone' ? 2 : 1, isMobile: vpName === 'phone', hasTouch: vpName === 'phone', reducedMotion: 'no-preference' });
      const page = await ctx.newPage();
      const errors = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      const url = `${BASE}${v.path}?theme=${theme}${v.q ? `&${v.q}` : ''}`;
      try {
        await page.goto(url, { waitUntil: 'load', timeout: 30000 });
        await page.waitForSelector('#root > *', { timeout: 15000 });
        await page.waitForTimeout(v.wait ?? 1000);
        // `run`: press the view's Run button (the Decisions playground) and wait for the answers.
        if (v.run) {
          await page.getByTestId('decisions-run').click();
          await page.getByTestId('decisions-timing').waitFor({ timeout: 10000 });
          await page.waitForTimeout(1200);
        }
        // Horizontal overflow check: the document must not scroll sideways.
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (overflow > 1) errors.push(`horizontal overflow: ${overflow}px`);
        const file = `${OUT}/${v.name}.${vpName}.${theme}.png`;
        await page.screenshot({ path: file, fullPage: !!v.full });
      } catch (e) {
        errors.push(`navigation: ${e.message}`);
      }
      const ignorable = (t) => v.q?.includes('mockOffline') && /503|Failed to load resource/.test(t);
      const real = errors.filter((e) => !ignorable(e));
      if (real.length) {
        failures++;
        report.push(`FAIL ${v.name} ${vpName} ${theme}\n   ${real.slice(0, 5).join('\n   ')}`);
      } else report.push(`ok   ${v.name} ${vpName} ${theme}`);
      await ctx.close();
    }
  }
}
await browser.close();
console.log(report.join('\n'));
console.log(failures ? `\n${failures} view(s) had console errors or overflow` : '\nAll views clean');
process.exit(failures ? 1 : 0);
