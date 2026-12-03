// Drives the avatar page in mock mode through a whole conversation and saves screenshots (desktop and phone, dark
// and light). Usage: BASE=http://127.0.0.1:7841 OUT=<dir> node scripts/avatar-mock-shots.mjs
// Expects a mock build or dev server on BASE. Fails on console errors and on a turn that does not play.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7810';
const OUT = process.env.OUT ?? resolve(dirname(fileURLToPath(import.meta.url)), '../screenshots');
mkdirSync(OUT, { recursive: true });
const vps = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
let failures = 0;
for (const [vpName, viewport] of Object.entries(vps)) {
  for (const theme of ['dark', 'light']) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: vpName === 'phone' ? 2 : 1, isMobile: vpName === 'phone', hasTouch: vpName === 'phone', permissions: ['microphone', 'camera'] });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const shot = (name, full = false) => page.screenshot({ path: `${OUT}/avatar-${name}.${vpName}.${theme}.png`, fullPage: full });
    try {
      await page.goto(`${BASE}/avatar?theme=${theme}`, { waitUntil: 'load' });
      const root = page.getByTestId('avatar-root');
      await root.waitFor({ timeout: 15000 });
      await page.waitForTimeout(600);
      await shot('off', true);
      await page.getByTestId('avatar-main').click();
      await page.getByTestId('avatar-progress').waitFor();
      await page.waitForTimeout(900);
      await shot('starting');
      await page.waitForFunction(() => document.querySelector('[data-testid=avatar-root]')?.getAttribute('data-live') === '1', null, { timeout: 20000 });
      // The greeting plays; then a typed turn.
      await page.waitForFunction(() => Number(document.querySelector('[data-testid=avatar-root]')?.getAttribute('data-turns')) >= 1, null, { timeout: 30000 });
      await page.getByTestId('avatar-say').fill('Hello there!');
      await page.getByTestId('avatar-send').click();
      await page.getByTestId('avatar-caption').waitFor({ timeout: 15000 });
      await page.waitForTimeout(500);
      await shot('speaking');
      await page.waitForFunction(() => Number(document.querySelector('[data-testid=avatar-root]')?.getAttribute('data-turns')) >= 2, null, { timeout: 30000 });
      const latency = await page.getByTestId('avatar-latency').evaluate((el) => ({ audio: el.dataset.firstAudioMs, frame: el.dataset.firstFrameMs }));
      if (!latency.audio || !latency.frame) errors.push(`no latency readout: ${JSON.stringify(latency)}`);
      const drawn = await page.getByTestId('avatar-canvas').evaluate((c) => c.width);
      if (drawn < 100) errors.push(`the canvas was never drawn (width ${drawn})`);
      await shot('after-turn', true);
      // Voice and personality sections open, for the settings screenshots.
      for (const id of ['voice', 'personality']) await page.locator(`[data-testid=avatar-group-${id}] > summary`).click();
      await page.waitForTimeout(300);
      await shot('settings', true);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (overflow > 1) errors.push(`horizontal overflow: ${overflow}px`);
      console.log(`ok   ${vpName} ${theme} first audio ${latency.audio} ms, first frame ${latency.frame} ms`);
    } catch (e) {
      errors.push(`flow: ${e.message.split('\n')[0]}`);
      await shot('failed', true).catch(() => {});
    }
    if (errors.length) {
      failures++;
      console.log(`FAIL ${vpName} ${theme}\n   ${errors.slice(0, 6).join('\n   ')}`);
    }
    await ctx.close();
  }
}
// The graceful states, once each (desktop, dark).
for (const [name, flag] of [['not-installed', '0'], ['gpu-busy', 'busy'], ['no-looks', 'empty']]) {
  const ctx = await browser.newContext({ viewport: vps.desktop });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/avatar?theme=dark&mockAvatar=${flag}`, { waitUntil: 'load' });
  await page.getByTestId('avatar-root').waitFor({ timeout: 15000 });
  if (flag !== 'empty') {
    await page.getByTestId('avatar-main').click();
    await page.waitForTimeout(2500);
  }
  await page.screenshot({ path: `${OUT}/avatar-${name}.desktop.dark.png` });
  await ctx.close();
}
await browser.close();
process.exit(failures ? 1 : 0);
