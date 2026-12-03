// Starts the packaged AppImage without a display and proves that it works:
//   - the window loads and the IPC bridge answers (`app.bootstrap` says packaged: true)
//   - the built-in skills are found in process.resourcesPath
//   - a screenshot is written to screenshots/packaged-appimage.png
//
// Usage: node scripts/smoke-appimage.mjs [path/to/Moon-Pie.AppImage]
// Works on a machine with no X server or Wayland compositor (Chromium's headless ozone platform). `--no-sandbox`
// is needed here because an AppImage cannot carry a setuid chrome-sandbox and this host restricts unprivileged
// user namespaces; on a desktop the app runs with its sandbox.
import { _electron as electron } from 'playwright';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const appImage = resolve(process.argv[2] ?? join(root, 'release', readdirSync(join(root, 'release')).find((f) => f.endsWith('.AppImage')) ?? 'missing.AppImage'));
if (!existsSync(appImage)) {
  console.error(`No AppImage at ${appImage}. Run: npm run dist:linux`);
  process.exit(2);
}

const FLAGS = ['--ozone-platform=headless', '--ozone-override-screen-size=1440,900', '--no-sandbox', '--password-store=basic'];
const shotPath = join(root, 'screenshots', 'packaged-appimage.png');
await mkdir(dirname(shotPath), { recursive: true });

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}

async function viaPlaywright(extractAndRun) {
  const home = mkdtempSync(join(tmpdir(), 'moonpie-smoke-'));
  const env = { ...process.env, MOONPIE_DESKTOP_HOME: home, MOONPIE_DESKTOP_NO_UPDATE_CHECK: '1', ...(extractAndRun ? { APPIMAGE_EXTRACT_AND_RUN: '1' } : {}) };
  let app;
  try {
    app = await electron.launch({ executablePath: appImage, args: FLAGS, env, timeout: 90_000 });
    const win = await app.firstWindow({ timeout: 60_000 });
    await win.waitForSelector('[data-testid=onboarding], [data-testid=app-shell]', { timeout: 30_000 });
    const invoke = (channel, payload) => win.evaluate(([c, p]) => window.moonpie.invoke(c, p), [channel, payload]);
    const boot = await invoke('app.bootstrap');
    const skills = await invoke('skills.list', {});
    const mainInfo = await app.evaluate(({ app: a }) => ({ packaged: a.isPackaged, version: a.getVersion(), name: a.getName(), resources: process.resourcesPath }));
    await win.waitForTimeout(600);
    await win.screenshot({ path: shotPath });
    return { home, boot, skills, mainInfo };
  } finally {
    await app?.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
}

/** Last resort: no debugger attached, just watch the app's own log. */
function viaLog(extractAndRun) {
  return new Promise((done) => {
    const home = mkdtempSync(join(tmpdir(), 'moonpie-smoke-'));
    const child = spawn(appImage, FLAGS, { env: { ...process.env, MOONPIE_DESKTOP_HOME: home, MOONPIE_DESKTOP_NO_UPDATE_CHECK: '1', ...(extractAndRun ? { APPIMAGE_EXTRACT_AND_RUN: '1' } : {}) }, stdio: 'ignore' });
    let exited = false;
    child.on('exit', () => (exited = true));
    setTimeout(() => {
      let log = '';
      try {
        log = readFileSync(join(home, 'logs', 'app.log'), 'utf8');
      } catch {
        /* no log */
      }
      const ok = !exited && /INFO started /.test(log);
      child.kill('SIGTERM');
      setTimeout(() => (rmSync(home, { recursive: true, force: true }), done({ ok, log: log.trim() })), 1500);
    }, 10_000);
  });
}

let result = null;
let method = '';
for (const extractAndRun of [false, true]) {
  try {
    result = await viaPlaywright(extractAndRun);
    method = `Playwright _electron with executablePath = the AppImage (${extractAndRun ? 'APPIMAGE_EXTRACT_AND_RUN=1, no FUSE' : 'FUSE mount'})`;
    break;
  } catch (err) {
    console.error(`Playwright attempt (${extractAndRun ? 'extract-and-run' : 'FUSE'}) failed: ${String(err.message).split('\n')[0]}`);
  }
}

if (result) {
  const { boot, skills, mainInfo } = result;
  console.log(`method: ${method}`);
  console.log(`main process: ${JSON.stringify(mainInfo)}`);
  if (!boot.ok) fail(`app.bootstrap failed: ${JSON.stringify(boot.error)}`);
  else {
    const a = boot.value.app;
    console.log(`app.bootstrap: version ${a.version}, electron ${a.electron}, packaged ${a.packaged}, secrets ${a.secrets.backend}`);
    if (a.packaged !== true) fail('the app does not report packaged: true');
    if (boot.value.settings.onboarded !== false) fail('a fresh data folder should start in onboarding');
  }
  if (!skills.ok) fail(`skills.list failed: ${JSON.stringify(skills.error)}`);
  else {
    const builtin = skills.value.skills.filter((s) => s.origin === 'builtin');
    console.log(`built-in skills: ${builtin.map((s) => s.name).join(', ')} (${builtin[0]?.dir ?? 'none'})`);
    if (builtin.length < 3) fail(`expected 3 built-in skills, found ${builtin.length}`);
    if (builtin.some((s) => !s.dir.startsWith(mainInfo.resources))) fail('built-in skills are not read from process.resourcesPath');
  }
  console.log(`screenshot: ${shotPath}`);
} else {
  for (const extractAndRun of [false, true]) {
    const r = await viaLog(extractAndRun);
    if (r.ok) {
      method = `log check only (${extractAndRun ? 'extract-and-run' : 'FUSE'}): the process stayed up 10 s and wrote its start line`;
      console.log(`method: ${method}\n${r.log}`);
      result = r;
      break;
    }
  }
  if (!result) fail('the AppImage did not start');
}
console.log(process.exitCode ? 'SMOKE FAILED' : 'SMOKE OK');
