// Launches the built app under Playwright, headless, with its own data folder.
// Used by the end-to-end tests and by the screenshot scripts.
import { _electron as electron } from 'playwright';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Scratch folder for data folders, work folders and the gateway (MOONPIE_E2E_TMP moves it, e.g. for screenshots). */
export const e2eTmp = process.env.MOONPIE_E2E_TMP ? resolve(process.env.MOONPIE_E2E_TMP) : resolve(desktopDir, 'e2e/.tmp');

/** Headless Chromium flags that work on a machine without any display server. */
export const HEADLESS_ARGS = ['--ozone-platform=headless', '--no-sandbox', '--password-store=basic'];

/**
 * @param {{ home: string, outDir?: string, size?: [number, number], env?: Record<string,string>, saveDir?: string, debug?: boolean, args?: string[] }} opts
 */
export async function launchApp(opts) {
  const [w, h] = opts.size ?? [1440, 900];
  const entry = resolve(desktopDir, opts.outDir ?? 'out', 'main/index.js');
  mkdirSync(opts.home, { recursive: true });
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [entry, ...HEADLESS_ARGS, ...(opts.args ?? []), `--ozone-override-screen-size=${w},${h}`],
    cwd: desktopDir,
    env: {
      ...process.env,
      MOONPIE_DESKTOP_HOME: opts.home,
      // Native confirmations (stdio MCP server, data folder) cannot be clicked from Playwright: a development build
      // answers them yes under this flag (the installed app ignores it).
      MOONPIE_E2E_AUTO_CONFIRM: '1',
      // The test machine has no keyring: accept Electron's basic_text backend so keys survive a restart.
      MOONPIE_DESKTOP_ALLOW_WEAK_SECRETS: '1',
      // A session bus without a secret service makes the keychain probe wait for its timeout; skip the bus.
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-moonpie-e2e',
      ...(opts.saveDir ? { MOONPIE_E2E_SAVE_DIR: opts.saveDir } : {}),
      ...(opts.debug ? { MOONPIE_DESKTOP_DEBUG: '1' } : {}),
      ...opts.env,
    },
  });
  const errors = [];
  if (opts.debug) {
    app.process().stderr?.on('data', (d) => {
      const s = String(d);
      if (!/dbus|Gtk|GLib|Fontconfig|vaapi|gpu|Debugger|inspector|deprecated/i.test(s)) process.stderr.write(`[main] ${s}`);
    });
  }
  const win = await app.firstWindow();
  win.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  win.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  await win.waitForSelector('[data-testid=onboarding], [data-testid=app-shell]', { timeout: 30_000 });
  /** Call a main-process channel from the page, as the UI does. Throws on failure. */
  const call = async (channel, payload) => {
    const res = await win.evaluate(([c, p]) => window.moonpie.invoke(c, p), [channel, payload]);
    if (!res.ok) throw new Error(`${channel}: ${res.error.code} ${res.error.message}`);
    return res.value;
  };
  return { app, win, errors, call };
}

/** Walk through onboarding with a server address and key. */
export async function onboard(win, { url, apiKey, name = 'Studio server', model, mode }) {
  await win.click('[data-testid=onb-start]');
  await win.fill('[data-testid=onb-url]', url);
  await win.fill('[data-testid=onb-key]', apiKey);
  await win.fill('[data-testid=onb-name]', name);
  await win.click('[data-testid=onb-test]');
  await win.waitForSelector('[data-testid=connection-checks][data-ok=true]', { timeout: 30_000 });
  await win.click('[data-testid=onb-next]');
  if (model) await win.click(`[data-testid="onb-model-${model}"]`);
  await win.click('[data-testid=onb-next]');
  if (mode) await win.click(`[data-testid=onb-mode-${mode}]`);
  await win.click('[data-testid=onb-next]');
  await win.click('[data-testid=onb-finish]');
  await win.waitForSelector('[data-testid=app-shell]', { timeout: 15_000 });
}

/** Skip onboarding by saving the profile through the app's own channels (for tests that are not about onboarding). */
export async function quickSetup(call, win, { url, apiKey, name = 'Studio server', mode = 'ask', contextWindow = 16384 }) {
  const test = await call('servers.test', { url, apiKey });
  if (!test.ok) throw new Error(`server test failed: ${JSON.stringify(test.steps)}`);
  await call('servers.save', { name, url, apiKey, scopes: test.scopes, makeActive: true });
  await call('settings.update', {
    onboarded: true,
    defaults: { model: 'qwen3.8-27b', permissionMode: mode, contextWindow },
    // The small test model answers faster and more predictably without its thinking phase.
    sampling: { thinking: 'off', temperature: 0.2 },
    models: { 'qwen3.8-27b': { contextWindow }, 'qwen3.8-27b-uncensored': { contextWindow } },
    notifications: { approval: false, finished: false, serverAlerts: false },
  });
  await win.reload();
  await win.waitForSelector('[data-testid=app-shell]', { timeout: 15_000 });
}
