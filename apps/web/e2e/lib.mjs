// Shared plumbing of the end-to-end run against a REAL Moon-Pie server (see real-server.mjs): browser launch, a
// request/console log that fails the run on anything unexpected, screenshots, TOTP codes, and small API helpers.
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 7720);
export const BASE = process.env.BASE ?? `http://127.0.0.1:${PORT_BASE}`;
/** The other listeners of the test server (see real-server.mjs). */
/** The local model-file server the test server may download from (fixture-server.mjs). */
export const FIXTURE = `http://127.0.0.1:${Number(process.env.E2E_FIXTURE_PORT ?? Number(process.env.E2E_WORKER_PORT_BASE ?? 9600) + 45)}`;
export const PORTS = { full: PORT_BASE, publicApi: PORT_BASE + 1, images: PORT_BASE + 2, '3d': PORT_BASE + 3, sound: PORT_BASE + 4, video: PORT_BASE + 5 };
export const SHOTS = process.env.E2E_SHOTS ? resolve(process.env.E2E_SHOTS) : resolve(HERE, '../screenshots-real');
// E2E_STATE_DIR keeps the run's state (TOTP secret, stored sessions) somewhere else, for a second server at once.
const STATE_DIR = process.env.E2E_STATE_DIR ? resolve(process.env.E2E_STATE_DIR) : HERE;
mkdirSync(STATE_DIR, { recursive: true });
export const STATE_FILE = process.env.E2E_STATE ?? join(STATE_DIR, '.state.json');
mkdirSync(SHOTS, { recursive: true });

export const OWNER = { username: 'owner', password: 'correct-horse-battery-staple' };
export const OPERATOR = { username: 'operator', password: 'operator-password-1' };
export const VIEWER = { username: 'viewer', password: 'viewer-password-1' };

export function loadState() {
  return existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
}
export function saveState(state) {
  // Merge with what is on disk: several step processes may be saving their own keys at the same time.
  const merged = { ...loadState(), ...state };
  Object.assign(state, merged);
  writeFileSync(STATE_FILE, JSON.stringify(merged, null, 2));
}

/** RFC 6238 code for a base32 secret. */
export function totp(secret, timeMs = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timeMs / 30000)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export async function launch() {
  // The fake media devices and the autoplay switch are for the avatar step: a microphone and camera that need no
  // hardware and no permission prompt, and sound that may start without a click being the last thing that happened.
  return chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
}

/**
 * A browser context whose every page logs console errors, page errors and failed requests. `expect(pattern)` declares
 * a failure that a step causes on purpose (a wrong password is a 401); anything else is reported at the end.
 */
export async function context(browser, options = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  const problems = [];
  // Asking "who am I" while signed out answers 401 by design; that is how the app learns to show the login page.
  const allowed = [/http 401: GET .*\/api\/auth\/me$/];
  const baseline = allowed.length;
  const isAllowed = (text) => allowed.some((pattern) => pattern.test(text));
  ctx.on('page', (page) => {
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = `console: ${msg.text()} @ ${msg.location().url}`;
      // Chromium logs every non-2xx response as a console error; those are judged by the `response` handler below.
      if (/^console: Failed to load resource: the server responded with a status of/.test(text)) return;
      if (!isAllowed(text)) problems.push(text);
    });
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
    page.on('requestfailed', (request) => {
      const failure = request.failure()?.errorText ?? '';
      // Streams and media the page itself aborts (navigation, stop buttons) are not failures.
      if (/ERR_ABORTED|NS_BINDING_ABORTED/.test(failure)) return;
      const text = `requestfailed: ${request.method()} ${request.url()} ${failure}`;
      if (!isAllowed(text)) problems.push(text);
    });
    page.on('response', (response) => {
      if (response.status() < 400) return;
      const text = `http ${response.status()}: ${response.request().method()} ${response.url()}`;
      if (!isAllowed(text)) problems.push(text);
    });
  });
  return {
    ctx,
    problems,
    /** Allow failures matching `pattern` from now on (console text or `http <status>: <METHOD> <url>`). */
    expect: (pattern) => allowed.push(pattern),
    clearExpected: () => allowed.splice(baseline),
  };
}

export async function shot(page, name, { full = false } = {}) {
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full });
}

/** Sign in through the UI. */
export async function signIn(page, who, code) {
  await page.goto(`${BASE}/login`);
  await page.getByTestId('login-username').fill(who.username);
  await page.getByTestId('login-password').fill(who.password);
  await page.getByTestId('login-submit').click();
  if (code) {
    await page.getByTestId('login-totp').waitFor();
    await page.getByTestId('login-totp').fill(typeof code === 'function' ? code() : code);
  }
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15000 });
}

/** A session for direct API calls (traffic generation, assertions against the server). */
export async function apiSession(who, code) {
  const res = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...who, ...(code ? { totp: code } : {}) }) });
  if (!res.ok) throw new Error(`api login failed: ${res.status} ${await res.text()}`);
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const { csrf } = await res.json();
  const call = async (path, init = {}) => {
    const headers = { cookie, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.method && init.method !== 'GET' ? { 'x-moonpie-csrf': csrf } : {}), ...(init.body !== undefined && !init.method ? { 'x-moonpie-csrf': csrf } : {}), ...init.headers };
    const r = await fetch(`${BASE}${path}`, { method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'), headers, body: init.body !== undefined ? JSON.stringify(init.body) : undefined, signal: init.signal });
    return r;
  };
  return { call, json: async (path, init) => (await call(path, init)).json() };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until nothing in the page is still fading: script-driven entrances (motion's springs) are not in
 * `document.getAnimations()`, so compare the summed opacity of every element over consecutive polls instead.
 */
export async function opacityStill(page, timeout = 6000) {
  await page.waitForFunction(() => {
    // Endless decoration (a pulsing dot) never settles: leave it and what it holds out.
    const endless = new Set(document.getAnimations().filter((a) => a.effect?.getTiming().iterations === Infinity).map((a) => a.effect?.target).filter(Boolean));
    let sum = 0;
    for (const el of document.querySelectorAll('#root *')) {
      if (endless.has(el) || endless.has(el.parentElement) || endless.has(el.parentElement?.parentElement)) continue;
      sum += Number(getComputedStyle(el).opacity);
    }
    const sig = sum.toFixed(2);
    const same = window.__mpOpacitySig === sig;
    window.__mpOpacitySig = sig;
    return same;
  }, null, { polling: 200, timeout }).catch(() => {});
}

/**
 * Wait until the page has settled, instead of sleeping: no spinner, skeleton or busy region left, web fonts loaded,
 * every finite animation (entrances, transitions) finished and two frames painted after that.
 */
export async function settled(page, { timeout = 15000 } = {}) {
  await page.waitForFunction(() => !document.querySelector('#root [aria-busy="true"], #root .mp-spinner, #root .mp-skeleton'), null, { timeout }).catch(() => {});
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let round = 0; round < 3; round++) {
      const running = document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity);
      if (!running.length) break;
      await Promise.all(running.map((a) => a.finished.catch(() => {})));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await opacityStill(page, timeout);
}

export async function waitFor(check, { timeout = 30000, every = 500, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

/** Run named steps in order, print a line per step, and collect results for the report. */
export async function runSteps(steps, only) {
  const results = [];
  for (const [name, fn] of steps) {
    if (only && !only.some((o) => name.startsWith(o))) continue;
    const started = Date.now();
    try {
      const note = await fn();
      results.push({ name, ok: true, ms: Date.now() - started, note: note ?? '' });
      console.log(`PASS ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)${note ? ` — ${note}` : ''}`);
    } catch (error) {
      results.push({ name, ok: false, ms: Date.now() - started, note: String(error?.message ?? error).split('\n')[0] });
      console.log(`FAIL ${name}: ${String(error?.stack ?? error).split('\n').slice(0, 6).join('\n   ')}`);
    }
  }
  return results;
}

// ---- signed-in contexts, shared by the steps -------------------------------------------------------------------
// One sign-in per role for the whole run, kept as a Playwright storage state next to the state file. The owner has
// two-factor on after the auth steps and a code is accepted once, so steps must not each sign the owner in again.

const storageFile = (role) => join(dirname(STATE_FILE), `.session-${role}.json`);
const WHO = { owner: OWNER, operator: OPERATOR, viewer: VIEWER };
let lastCode = '';

async function freshCode(secret) {
  // A code is accepted once, and another process (or an earlier step) may have used the current one: start at the
  // next 30-second step, which nobody can have used yet.
  let code = totp(secret);
  const seen = code;
  while (code === seen || code === lastCode) {
    await sleep(500);
    code = totp(secret);
  }
  lastCode = code;
  return code;
}

/** Make sure a stored session exists for `role` (signing in through the UI if not) and return its storage file. */
export async function ensureSession(browser, state, role) {
  const file = storageFile(role);
  if (existsSync(file)) {
    const cookies = JSON.parse(readFileSync(file, 'utf8')).cookies ?? [];
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const me = await fetch(`${BASE}/api/auth/me`, { headers: { cookie } });
    if (me.ok) return file;
  }
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, WHO[role], role === 'owner' && state.totpSecret ? await freshCode(state.totpSecret) : undefined);
  await ctx.storageState({ path: file });
  await ctx.close();
  return file;
}

/** A logged context (see `context`) already signed in as `role` (`owner` | `operator` | `viewer`). */
export async function sessionContext(browser, state, role = 'owner', options = {}) {
  const storageState = await ensureSession(browser, state, role);
  return context(browser, { storageState, ...options });
}

/** Direct API calls with the stored session of `role` (for generating traffic and checking the server's side). */
export async function sessionApi(browser, state, role = 'owner') {
  const file = await ensureSession(browser, state, role);
  const cookie = (JSON.parse(readFileSync(file, 'utf8')).cookies ?? []).map((c) => `${c.name}=${c.value}`).join('; ');
  const { csrf } = await (await fetch(`${BASE}/api/auth/me`, { headers: { cookie } })).json();
  const call = (path, init = {}) => {
    const method = init.method ?? (init.body !== undefined ? 'POST' : 'GET');
    return fetch(`${BASE}${path}`, {
      method,
      headers: { cookie, ...(method !== 'GET' ? { 'x-moonpie-csrf': csrf } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
    });
  };
  return { call, json: async (path, init) => (await call(path, init)).json() };
}
