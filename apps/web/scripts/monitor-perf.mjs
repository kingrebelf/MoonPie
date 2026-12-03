// Measure what the Monitor page costs while the live stream runs.
//
//   BASE=http://127.0.0.1:7720 MP_USER=owner MP_PASS=... node scripts/monitor-perf.mjs
//
// Env:
//   BASE        URL of the web UI: a production build served by moonpie-server, or a dev server. For numbers that mean
//               something without a build, use the production-like dev server of scripts/vite.perf.config.mjs (an
//               ordinary `vite` dev server runs React's development build, about 8 times slower per frame).
//               Default http://127.0.0.1:7811
//   MP_USER / MP_PASS   account to sign in with (any role: every Monitor route needs only monitor:read)
//   STORAGE     a Playwright storage-state file of a signed-in session, used instead of MP_USER / MP_PASS (an account
//               with two-factor, or the stored sessions of the e2e run: e2e/.session-viewer.json)
//   MOCK=1      the UI runs on its in-app mock (VITE_MOCK=1): no sign-in
//   DURATION_S  how long to watch, default 300        SAMPLE_S  seconds between heap samples, default 15
//   HEIGHT      viewport height, default 9000: tall enough that EVERY panel is on screen and live (the worst case;
//               panels scrolled out of view stop updating). Use 900 for what a person sees.
//   RANGE       click this range first (1h, 6h, 24h, 7d, 30d); default stays on Live
//   OUT         write the JSON report here as well as printing it
//
// It reports:
//   - streams: how many requests to /api/monitor/stream the page opened (must be 1) and how many are open at the end
//   - frames: time per stream message from arrival to the end of React's synchronous re-render (window.__monPerf,
//     filled by src/api/hooks.ts), by event type
//   - longTasks: tasks over 50 ms seen by a PerformanceObserver
//   - cpu: main-thread script and task time per second of wall time (CDP Performance.getMetrics)
//   - heap: usedJSHeapSize after a forced GC at every sample, first, last, and the slope of a least-squares line
//   - requests: API requests per minute by route (the server limits each address to settings.limits.ip_rpm)
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const BASE = (process.env.BASE ?? 'http://127.0.0.1:7811').replace(/\/+$/, '');
const USER = process.env.MP_USER ?? 'owner';
const PASS = process.env.MP_PASS ?? '';
const DURATION_S = Number(process.env.DURATION_S ?? 300);
const SAMPLE_S = Number(process.env.SAMPLE_S ?? 15);
const HEIGHT = Number(process.env.HEIGHT ?? 9000);

const browser = await chromium.launch({ args: ['--enable-precise-memory-info', '--js-flags=--expose-gc', '--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const context = await browser.newContext({ viewport: { width: 1440, height: HEIGHT }, deviceScaleFactor: 1, ...(process.env.STORAGE ? { storageState: process.env.STORAGE } : {}) });
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send('Network.enable');
await cdp.send('Performance.enable');
await cdp.send('HeapProfiler.enable');

const streams = new Map(); // requestId -> { opened, closed }
const routes = new Map();
const failures = [];
cdp.on('Network.requestWillBeSent', (e) => {
  const u = new URL(e.request.url);
  if (!u.pathname.startsWith('/api/') && u.pathname !== '/metrics') return;
  routes.set(u.pathname, (routes.get(u.pathname) ?? 0) + 1);
  if (u.pathname === '/api/monitor/stream') streams.set(e.requestId, { opened: Date.now(), closed: null });
});
const closed = (e) => {
  const s = streams.get(e.requestId);
  if (s && !s.closed) s.closed = Date.now();
};
cdp.on('Network.loadingFinished', closed);
cdp.on('Network.loadingFailed', closed);
cdp.on('Network.responseReceived', (e) => {
  if (e.response.status >= 400 && new URL(e.response.url).pathname.startsWith('/api/')) failures.push(`${e.response.status} ${new URL(e.response.url).pathname}`);
});
// A reload (a dev server pushing an update) starts a new document: what was measured before it does not count.
let reloads = 0;
let measuring = false;
page.on('framenavigated', (frame) => {
  if (frame === page.mainFrame() && measuring) reloads++;
});
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 300)));

await page.addInitScript(() => {
  window.__monPerf = [];
  window.__longTasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__longTasks.push(Math.round(e.duration));
    }).observe({ entryTypes: ['longtask'] });
  } catch {
    /* no longtask support */
  }
});

if (!process.env.MOCK && !process.env.STORAGE) {
  const res = await context.request.post(`${BASE}/api/auth/login`, { data: { username: USER, password: PASS } });
  if (!res.ok()) throw new Error(`sign-in as ${USER} failed: ${res.status()} ${await res.text()}`);
}
await page.goto(`${BASE}/monitor`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.mon-overview', { timeout: 30_000 });
if (process.env.RANGE) {
  await page.locator('.mon-bar__controls').getByText(process.env.RANGE, { exact: true }).click();
}
// Let the first paint, the backfill and the entrance animations finish before measuring.
await page.waitForTimeout(8000);
await page.evaluate(() => {
  window.__monPerf.length = 0;
  window.__longTasks.length = 0;
});

const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
const heapSample = async () => {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const m = await metrics();
  const page_ = await page.evaluate(() => ({ used: performance.memory?.usedJSHeapSize ?? null, nodes: document.getElementsByTagName('*').length, panels: document.querySelectorAll('[data-panel]').length, charts: document.querySelectorAll('canvas').length }));
  return { t: Date.now(), usedJSHeapSize: page_.used, jsHeapUsed: m.JSHeapUsedSize, nodes: page_.nodes, domNodes: m.Nodes, listeners: m.JSEventListeners, panels: page_.panels, charts: page_.charts };
};

measuring = true;
const start = Date.now();
const m0 = await metrics();
const samples = [await heapSample()];
const requestsAtStart = new Map(routes);
while ((Date.now() - start) / 1000 < DURATION_S) {
  await page.waitForTimeout(Math.min(SAMPLE_S, DURATION_S) * 1000);
  samples.push(await heapSample());
  process.stderr.write(`  ${Math.round((Date.now() - start) / 1000)} s  heap ${(samples.at(-1).usedJSHeapSize / 1048576).toFixed(2)} MiB  nodes ${samples.at(-1).nodes}\n`);
}
const m1 = await metrics();
const elapsedS = (Date.now() - start) / 1000;

const perf = await page.evaluate(() => ({ frames: window.__monPerf.slice(), long: window.__longTasks.slice() }));
const stat = (xs) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const r = (v) => Math.round(v * 100) / 100;
  return { count: s.length, mean_ms: r(s.reduce((a, b) => a + b, 0) / s.length), p50_ms: r(q(0.5)), p95_ms: r(q(0.95)), max_ms: r(s[s.length - 1]) };
};
const frames = {};
for (const ev of ['snapshot', 'fast', 'slow', 'alert']) frames[ev] = stat(perf.frames.filter((f) => f.event === ev).map((f) => f.ms));
frames.all = stat(perf.frames.map((f) => f.ms));

// Least-squares slope of the heap over time.
const xs = samples.map((s) => (s.t - samples[0].t) / 60_000);
const ys = samples.map((s) => s.usedJSHeapSize / 1024);
const mean = (a) => a.reduce((p, c) => p + c, 0) / a.length;
const mx = mean(xs);
const my = mean(ys);
const slope = xs.reduce((p, x, i) => p + (x - mx) * (ys[i] - my), 0) / (xs.reduce((p, x) => p + (x - mx) ** 2, 0) || 1);
// The second half only: the first minutes still fill the live ring (bounded), which is growth but not a leak.
const half = Math.floor(samples.length / 2);
const xs2 = xs.slice(half);
const ys2 = ys.slice(half);
const mx2 = mean(xs2);
const my2 = mean(ys2);
const slope2 = xs2.reduce((p, x, i) => p + (x - mx2) * (ys2[i] - my2), 0) / (xs2.reduce((p, x) => p + (x - mx2) ** 2, 0) || 1);

const perMinute = {};
for (const [route, n] of routes) {
  const d = n - (requestsAtStart.get(route) ?? 0);
  if (d > 0) perMinute[route] = Math.round((d / elapsedS) * 60 * 10) / 10;
}

const open = [...streams.values()].filter((s) => !s.closed).length;
const report = {
  base: BASE,
  duration_s: Math.round(elapsedS),
  viewport: { width: 1440, height: HEIGHT },
  page: { panels: samples.at(-1).panels, canvases: samples.at(-1).charts, dom_nodes_start: samples[0].nodes, dom_nodes_end: samples.at(-1).nodes, listeners_start: samples[0].listeners, listeners_end: samples.at(-1).listeners },
  reloads,
  streams: { opened: streams.size, open_at_end: open, ok: streams.size === 1 && open === 1 && reloads === 0 },
  frames,
  longTasks: { count: perf.long.length, total_ms: perf.long.reduce((a, b) => a + b, 0), max_ms: perf.long.length ? Math.max(...perf.long) : 0 },
  cpu: {
    script_ms_per_s: Math.round(((m1.ScriptDuration - m0.ScriptDuration) / elapsedS) * 1000 * 10) / 10,
    task_ms_per_s: Math.round(((m1.TaskDuration - m0.TaskDuration) / elapsedS) * 1000 * 10) / 10,
    layout_ms_per_s: Math.round(((m1.LayoutDuration - m0.LayoutDuration) / elapsedS) * 1000 * 10) / 10,
    style_ms_per_s: Math.round(((m1.RecalcStyleDuration - m0.RecalcStyleDuration) / elapsedS) * 1000 * 10) / 10,
  },
  heap: {
    start_mib: Math.round((samples[0].usedJSHeapSize / 1048576) * 100) / 100,
    end_mib: Math.round((samples.at(-1).usedJSHeapSize / 1048576) * 100) / 100,
    min_mib: Math.round((Math.min(...samples.map((s) => s.usedJSHeapSize)) / 1048576) * 100) / 100,
    max_mib: Math.round((Math.max(...samples.map((s) => s.usedJSHeapSize)) / 1048576) * 100) / 100,
    slope_kib_per_min: Math.round(slope * 10) / 10,
    slope_second_half_kib_per_min: Math.round(slope2 * 10) / 10,
    samples_mib: samples.map((s) => Math.round((s.usedJSHeapSize / 1048576) * 100) / 100),
  },
  requests_per_min: perMinute,
  failed_responses: failures.slice(0, 20),
  page_errors: pageErrors.slice(0, 10),
};
console.log(JSON.stringify(report, null, 2));
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(report, null, 2));
await browser.close();
if (reloads > 0) console.error(`The page reloaded ${reloads} time(s) during the run (a dev server pushed an update): the numbers above are not valid. Run against a build, or a dev server with HMR off (scripts/vite.perf.config.mjs).`);
process.exit(report.streams.ok ? 0 : 1);
