#!/usr/bin/env node
// End-to-end run of the account-security features against a REAL Moon-Pie server and a fake SMTP server, both
// started here on a fresh, throwaway data directory (nothing else is touched; no GPU, no network):
//
//   create-owner with a generated password (must change it) -> sign in -> forced "choose your own password" step
//   -> "add a recovery email" step (the code is read from the fake SMTP server) -> two-factor on, backup codes kept
//   -> sign out -> "Forgot password?" by email + recovery code + a backup code -> sign in with the new password and
//   an authenticator code.
//
// Usage (build the web app somewhere first; this run never writes apps/web/dist):
//   node e2e/account-security.mjs --web-dir <built web dir> [--keep] [--server src|bin]
// Ports: E2E_PORT_BASE (default 7700) for the full and public-api listeners, +2 for the fake SMTP server.
// `--server src` (default) runs apps/server/src through vite-node; `bin` runs apps/server/bin/moonpie-server (dist).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const args = process.argv.slice(2);
const opt = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const webDir = opt('web-dir') ?? process.env.E2E_WEB_DIR;
if (!webDir || !existsSync(join(webDir, 'index.html'))) {
  console.error('give --web-dir <a built web app> (cd apps/web && npx vite build --outDir <dir>)');
  process.exit(2);
}
// real-server.mjs and lib.mjs read these when they are imported.
process.env.E2E_PORT_BASE ??= '7700';
process.env.E2E_LISTENERS = '2';
process.env.E2E_WEB_DIR = resolve(webDir);
process.env.E2E_SHOTS ??= join(tmpdir(), 'moonpie-e2e-account-shots');
const PORT_BASE = Number(process.env.E2E_PORT_BASE);
const SMTP_PORT = PORT_BASE + 2;
const { buildConfig } = await import('./real-server.mjs');
const { BASE, context, launch, runSteps, shot, sleep, totp, waitFor } = await import('./lib.mjs');
const { codeOf, startFakeSmtp } = await import('../../server/test/fake-smtp.mjs');

const SERVER = opt('server') ?? 'src';
const server = (...cliArgs) =>
  SERVER === 'bin' ? [join(REPO, 'apps/server/bin/moonpie-server'), cliArgs] : [join(REPO, 'node_modules/.bin/vite-node'), [join(REPO, 'apps/server/src/index.ts'), ...cliArgs]];

const home = mkdtempSync(join(tmpdir(), 'moonpie-e2e-account-'));
const SMTP = { username: 'moonpie-e2e', password: `smtp-${randomBytes(6).toString('hex')}` };
const EMAIL = 'owner@e2e.example';
const GIVEN = `given-${randomBytes(9).toString('base64url')}`;
const CHOSEN = 'my-own-password-42';
const RECOVERED = 'recovered-password-77';

const config = buildConfig(home);
config.settings = {
  ...config.settings,
  auth: { require_owner_email: true },
  mail: { enabled: true, host: '127.0.0.1', port: SMTP_PORT, secure: 'starttls', username: SMTP.username, from: 'Moon-Pie <moonpie@e2e.example>', base_url: BASE, allow_invalid_cert: true, timeout_s: 10 },
};
delete config.web.downloads_dir;
writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));

const env = { ...process.env, MOONPIE_HOME: home, NODE_NO_WARNINGS: '1', CUDA_VISIBLE_DEVICES: '' };
const cli = (input, ...cliArgs) => {
  const [cmd, argv] = server(...cliArgs, '--home', home);
  const done = spawnSync(cmd, argv, { cwd: join(REPO, 'apps/server'), input, env, encoding: 'utf8', timeout: 120_000 });
  if (done.status !== 0) throw new Error(`moonpie-server ${cliArgs[0]} failed: ${done.stderr || done.stdout}`);
  return done.stdout;
};

let child = null;
let smtp = null;
let browser = null;
let results = [];
try {
  smtp = await startFakeSmtp({ port: SMTP_PORT, tls: 'starttls', auth: SMTP });
  cli(`${SMTP.password}\n`, 'mail-password', '--password-stdin');
  const made = cli(`${GIVEN}\n`, 'create-owner', '--username', 'owner', '--password-stdin');
  if (!/chooses a new password at first sign-in/.test(made)) throw new Error(`create-owner did not say the owner must change the password: ${made}`);

  const [cmd, argv] = server('start', '--home', home);
  child = spawn(cmd, argv, { cwd: join(REPO, 'apps/server'), env, stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  let log = '';
  child.stderr.on('data', (chunk) => { log = (log + chunk).slice(-4000); });
  await waitFor(async () => (await fetch(`${BASE}/health`).catch(() => null))?.ok, { timeout: 60_000, what: `the server on ${BASE} (${log.slice(-300)})` });

  browser = await launch();
  const state = { backupCodes: [], totpSecret: null, enrolStep: 0 };
  /** The newest message to `to` whose headers match `subject`, received after `since` (ms). */
  const forMessage = async (to, subject, since) => {
    const message = await smtp.waitForMessage((m) => m.time >= since && m.to.includes(to) && subject.test(m.data), 15_000);
    const code = codeOf(message);
    if (!code) throw new Error('no code in the message');
    return { message, code };
  };

  const { ctx, problems, expect } = await context(browser);
  const page = await ctx.newPage();
  const clean = () => { if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`); };
  results = await runSteps([
    ['account: sign in with the generated password, forced to choose a new one', async () => {
      await page.goto(`${BASE}/login`);
      await page.getByTestId('login-username').fill('owner');
      await page.getByTestId('login-password').fill(GIVEN);
      await page.getByTestId('login-submit').click();
      await page.locator('[data-testid="account-steps"][data-step="password"]').waitFor({ timeout: 15_000 });
      await shot(page, 'account-1-choose-password');
      // The server refuses everything else meanwhile.
      const me = await page.evaluate(async () => (await fetch('/api/auth/me')).json());
      if (!me.account?.must_change_password) throw new Error('the session does not say the password must change');
      expect(/http 403: GET .*\/api\/auth\/whoami/);
      const blocked = await page.evaluate(async () => (await fetch('/api/auth/whoami')).status);
      if (blocked !== 403) throw new Error(`whoami answered ${blocked} during the forced change`);
      await page.getByTestId('step-password-current').fill(GIVEN);
      await page.getByTestId('step-password-new').fill(CHOSEN);
      await page.getByTestId('step-password-confirm').fill(CHOSEN);
      await page.getByTestId('step-password-submit').click();
      await page.locator('[data-testid="account-steps"][data-step="email"]').waitFor({ timeout: 15_000 });
      clean();
      return 'password replaced; the recovery-email step follows';
    }],

    ['account: add a recovery email with the code sent to it', async () => {
      await shot(page, 'account-2-add-email');
      await page.getByTestId('step-email-input').fill(EMAIL);
      await page.getByTestId('step-email-password').fill(CHOSEN);
      const since = Date.now();
      await page.getByTestId('step-email-send').click();
      const { code, message } = await forMessage(EMAIL, /Subject: Moon-Pie: your code is/, since);
      if (!message.tls || message.auth !== SMTP.username) throw new Error('the code was not sent over STARTTLS with AUTH');
      await page.locator('[data-testid="step-email"][data-phase="code"]').waitFor();
      await shot(page, 'account-3-email-code');
      await page.getByTestId('step-email-code').fill(code);
      await page.getByTestId('account-steps').waitFor({ state: 'detached', timeout: 15_000 });
      await page.goto(`${BASE}/settings/account`);
      await page.locator('[data-testid="email-status"][data-state="verified"]').waitFor({ timeout: 15_000 });
      const shown = await page.getByTestId('email-address').innerText();
      if (shown !== EMAIL) throw new Error(`the account page shows ${shown}`);
      clean();
      return `verified ${EMAIL} with code from the fake SMTP server`;
    }],

    ['account: two-factor on, ten backup codes shown once', async () => {
      await page.getByTestId('totp-enable').click();
      // Enrolling takes the password first.
      await page.getByTestId('totp-password').fill(CHOSEN);
      await page.getByTestId('totp-start').click();
      await page.getByTestId('totp-qr').waitFor();
      state.totpSecret = await page.getByTestId('totp-secret').getAttribute('data-secret');
      state.enrolStep = Math.floor(Date.now() / 30_000);
      await page.getByTestId('totp-code').fill(totp(state.totpSecret));
      await page.getByTestId('totp-verify').click();
      await page.getByTestId('backup-codes').waitFor({ timeout: 10_000 });
      state.backupCodes = await page.locator('[data-testid="backup-codes"] li').evaluateAll((items) => items.map((li) => li.getAttribute('data-code')));
      if (state.backupCodes.length !== 10) throw new Error(`${state.backupCodes.length} backup codes`);
      await shot(page, 'account-4-backup-codes');
      await page.getByTestId('backup-codes-done').click();
      await page.locator('[data-testid="totp-status"][data-state="on"]').waitFor({ timeout: 10_000 });
      await page.locator('[data-testid="backup-codes-left"]', { hasText: '10 left' }).waitFor();
      await page.getByTestId('account-signout').click();
      await page.waitForURL(/\/login/);
      clean();
      return 'enrolled; signed out';
    }],

    ['account: forgot password, email code plus a backup code', async () => {
      await page.getByTestId('login-forgot').click();
      await page.waitForURL(/\/recover/);
      await page.getByTestId('recover-login').fill(EMAIL);
      const since = Date.now();
      await page.getByTestId('recover-send').click();
      const { code } = await forMessage(EMAIL, /Subject: Moon-Pie account recovery code/, since);
      await page.locator('[data-testid="recover-page"][data-stage="reset"]').waitFor();
      await page.getByTestId('recover-code').fill(code);
      await page.getByTestId('recover-password').fill(RECOVERED);
      await page.getByTestId('recover-password-confirm').fill(RECOVERED);
      // Two-factor is on: the email alone is refused with 401 param second_factor.
      expect(/http 401: POST .*\/api\/auth\/recover\/complete/);
      await page.getByTestId('recover-submit').click();
      await page.getByTestId('recover-factor').waitFor({ timeout: 10_000 });
      const hint = await page.getByTestId('recover-error').innerText();
      if (!/reset-password/.test(hint)) throw new Error(`the message does not name the way out: ${hint}`);
      await shot(page, 'account-5-recover-second-factor');
      await page.getByTestId('recover-factor-switch').click();
      await page.getByTestId('recover-backup-code').fill(state.backupCodes[0]);
      await page.getByTestId('recover-submit').click();
      await page.getByTestId('recover-done').waitFor({ timeout: 10_000 });
      await smtp.waitForMessage((m) => /Subject: Moon-Pie: your password was reset/.test(m.data), 10_000);
      clean();
      return 'password reset with the email code and backup code 1; the mailbox was told';
    }],

    ['account: sign in with the new password and an authenticator code', async () => {
      await page.getByTestId('recover-signin').click();
      await page.waitForURL(/\/login/);
      await page.getByTestId('login-username').fill('owner');
      await page.getByTestId('login-password').fill(RECOVERED);
      expect(/http 401: POST .*\/api\/auth\/login/);
      await page.getByTestId('login-submit').click();
      await page.getByTestId('login-totp').waitFor();
      // A code is accepted once: use a step after the one the enrolment used.
      while (Math.floor(Date.now() / 30_000) <= state.enrolStep) await sleep(500);
      await page.getByTestId('login-totp').fill(totp(state.totpSecret));
      await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15_000 });
      await page.goto(`${BASE}/settings/account`);
      await page.locator('[data-testid="backup-codes-left"]', { hasText: '9 left' }).waitFor({ timeout: 15_000 });
      if (await page.getByTestId('account-steps').count()) throw new Error('an account step is still pending');
      await shot(page, 'account-6-signed-in');
      clean();
      return 'signed in; 9 backup codes left';
    }],
  ]);
  await ctx.close();
} catch (error) {
  console.error(`FAIL setup: ${error?.stack ?? error}`);
  results.push({ ok: false });
} finally {
  await browser?.close().catch(() => undefined);
  if (child) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    for (let i = 0; i < 60 && child.exitCode === null && child.signalCode === null; i += 1) await sleep(250);
  }
  await smtp?.close();
  if (args.includes('--keep')) console.log(`kept ${home}`);
  else rmSync(home, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length || results.length === 0 ? 1 : 0);
