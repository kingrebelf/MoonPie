#!/usr/bin/env node
// First-load cost of the built app as the server delivers it, on a throttled profile (default: "slow 4G" —
// 1.6 Mbit/s down, 750 kbit/s up, 150 ms round trip — and a 4x slower CPU), cold cache.
//   BASE=http://127.0.0.1:7720 node scripts/first-load.mjs [/login] [--fast]
// Prints transferred bytes by type, request count, first contentful paint, largest contentful paint and load time.
import { chromium } from 'playwright';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7720';
const path = process.argv.slice(2).find((a) => a.startsWith('/')) ?? '/login';
const fast = process.argv.includes('--fast');
const browser = await chromium.launch();
const runs = [];
for (let i = 0; i < 3; i++) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  if (!fast) {
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  }
  const types = new Map();
  const sizes = {};
  cdp.on('Network.responseReceived', (e) => types.set(e.requestId, e.type));
  cdp.on('Network.loadingFinished', (e) => { const t = types.get(e.requestId) ?? 'Other'; sizes[t] = (sizes[t] ?? 0) + e.encodedDataLength; sizes.requests = (sizes.requests ?? 0) + 1; });
  await page.addInitScript(() => {
    window.__lcp = 0;
    new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
  });
  const started = Date.now();
  await page.goto(`${BASE}${path}`, { waitUntil: 'load', timeout: 120000 });
  await page.locator('#root > *').first().waitFor({ timeout: 120000 });
  const interactive = Date.now() - started;
  await page.waitForFunction(() => window.__lcp > 0, null, { timeout: 30000 }).catch(() => {});
  const timing = await page.evaluate(() => ({ fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0, lcp: window.__lcp, load: performance.getEntriesByType('navigation')[0].loadEventEnd }));
  runs.push({ ...sizes, ...timing, interactive });
  await ctx.close();
}
await browser.close();
const median = (k) => runs.map((r) => r[k] ?? 0).sort((a, b) => a - b)[1];
const kb = (n) => `${(n / 1024).toFixed(1)} kB`;
console.log(`${BASE}${path} — ${fast ? 'unthrottled' : 'slow 4G + 4x CPU'}, cold cache, median of 3`);
console.log(`  transferred: script ${kb(median('Script'))}, stylesheet ${kb(median('Stylesheet'))}, font ${kb(median('Font'))}, document ${kb(median('Document'))}, image ${kb(median('Image'))}; ${median('requests')} requests`);
console.log(`  first contentful paint ${Math.round(median('fcp'))} ms, largest contentful paint ${Math.round(median('lcp'))} ms, load event ${Math.round(median('load'))} ms, app rendered ${Math.round(median('interactive'))} ms`);
