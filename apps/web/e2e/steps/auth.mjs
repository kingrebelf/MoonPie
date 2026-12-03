// First run and sign-in: the setup wizard with the one-time token, wrong password, two-factor enrolment and sign-in.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE, OPERATOR, OWNER, VIEWER, apiSession, context, saveState, shot, signIn, totp } from '../lib.mjs';

export default function steps({ browser, state, home }) {
  return [
    ['auth: first-run wizard with the setup token', async () => {
      // A forwarded address makes the server treat the browser as remote, as through the tunnel: the token is needed.
      const { ctx, problems } = await context(browser, { extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.9' } });
      const page = await ctx.newPage();
      await page.goto(BASE);
      await page.waitForURL(/\/setup/);
      await page.getByTestId('setup-wizard').waitFor();
      await shot(page, 'setup-1-welcome');
      await page.getByTestId('setup-start').click();
      await page.getByTestId('setup-token').waitFor();
      await shot(page, 'setup-2-token');
      // A wrong token is refused before the real one is accepted.
      await page.getByTestId('setup-token').fill('not-the-token');
      await page.getByTestId('setup-token-submit').click();
      await page.getByText(/not accepted/i).first().waitFor({ timeout: 8000 });
      const token = readFileSync(join(home, 'secrets/setup-token'), 'utf8').trim();
      await page.getByTestId('setup-token').fill(token);
      await page.getByTestId('setup-token-submit').click();
      await page.getByTestId('setup-username').fill(OWNER.username);
      await page.getByTestId('setup-password').fill(OWNER.password);
      await page.getByTestId('setup-password-confirm').fill(OWNER.password);
      await shot(page, 'setup-3-owner');
      await page.getByTestId('setup-create-owner').click();
      // Two-factor: skipped here (enrolled later from the account page); machine; first key.
      await page.getByTestId('setup-skip').click();
      await page.getByTestId('setup-machine').waitFor();
      await shot(page, 'setup-4-machine');
      await page.getByTestId('setup-next').click();
      await page.getByTestId('setup-key-name').fill('Wizard key');
      await page.getByTestId('setup-key-create').click();
      const key = (await page.getByTestId('setup-key-value').locator('code').innerText()).trim();
      if (!/^mp_[a-z0-9]{8}_/.test(key)) throw new Error(`the wizard showed no key: ${key.slice(0, 20)}`);
      await shot(page, 'setup-5-key');
      await page.getByTestId('setup-next').click();
      await page.getByTestId('setup-finish').click();
      await page.waitForURL(/\/monitor/);
      const status = await (await fetch(`${BASE}/api/setup/status`)).json();
      if (!status.setup_complete) throw new Error('setup is not complete on the server');
      state.wizardKey = key;
      saveState(state);
      await ctx.close();
      if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
      return 'token refused when wrong, owner created, first key made, landed on Monitor';
    }],

    ['auth: other roles exist (created through the API as the owner)', async () => {
      const owner = await apiSession(OWNER);
      for (const [who, role] of [[OPERATOR, 'operator'], [VIEWER, 'viewer']]) {
        const res = await owner.call('/api/auth/users', { body: { ...who, role, must_change_password: false } });
        if (res.status !== 200 && res.status !== 201 && res.status !== 409) throw new Error(`create ${role}: ${res.status} ${await res.text()}`);
      }
    }],

    ['auth: wrong password is refused with a clear message', async () => {
      const { ctx, problems, expect } = await context(browser);
      expect(/http 401: POST .*\/api\/auth\/login/);
      const page = await ctx.newPage();
      await page.goto(`${BASE}/login`);
      await shot(page, 'login');
      await page.getByTestId('login-username').fill(OWNER.username);
      await page.getByTestId('login-password').fill('definitely-wrong-1');
      await page.getByTestId('login-submit').click();
      const error = page.getByTestId('login-error');
      await error.waitFor();
      const text = await error.innerText();
      if (!/wrong|password/i.test(text)) throw new Error(`unclear message: ${text}`);
      await shot(page, 'login-wrong-password');
      await ctx.close();
      if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
      return `message: "${text.replace(/\s+/g, ' ').slice(0, 80)}"`;
    }],

    ['auth: owner enrols two-factor, signs out, signs in with a code', async () => {
      const { ctx, problems, expect } = await context(browser);
      const page = await ctx.newPage();
      await signIn(page, OWNER);
      await page.goto(`${BASE}/settings/account`);
      await page.getByTestId('totp-enable').click();
      // Enrolling takes the password first.
      await page.getByTestId('totp-password').fill(OWNER.password);
      await page.getByTestId('totp-start').click();
      await page.getByTestId('totp-qr').waitFor();
      const secret = await page.getByTestId('totp-secret').getAttribute('data-secret');
      if (!secret) throw new Error('no TOTP secret on the page');
      await shot(page, 'account-totp-enrol');
      await page.getByTestId('totp-code').fill(totp(secret));
      const verify = page.getByTestId('totp-verify');
      if (await verify.isEnabled().catch(() => false)) await verify.click().catch(() => undefined);
      // The ten backup codes are shown once; the dialog closes when they are saved.
      await page.getByTestId('backup-codes').waitFor({ timeout: 10000 });
      if ((await page.locator('[data-testid="backup-codes"] li').count()) !== 10) throw new Error('not ten backup codes');
      await page.getByTestId('backup-codes-done').click();
      await page.locator('[data-testid="totp-status"][data-state="on"]').waitFor({ timeout: 10000 });
      state.totpSecret = secret;
      saveState(state);
      await page.getByTestId('account-signout').click();
      await page.waitForURL(/\/login/);
      // Password alone is not enough any more: the form asks for the code (401 with param "totp").
      expect(/http 401: POST .*\/api\/auth\/login/);
      await page.getByTestId('login-username').fill(OWNER.username);
      await page.getByTestId('login-password').fill(OWNER.password);
      await page.getByTestId('login-submit').click();
      await page.getByTestId('login-totp').waitFor();
      await shot(page, 'login-totp');
      // A code is accepted once: wait for the next 30 s step if the enrolment used this one.
      const used = totp(secret);
      let code = used;
      // The code changes on the 30 s clock: wait exactly for the next step boundary, not a guessed time.
      if (code === used) {
        await page.waitForTimeout(30_000 - (Date.now() % 30_000) + 50);
        code = totp(secret);
      }
      await page.getByTestId('login-totp').fill(code);
      await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15000 });
      await ctx.close();
      if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
      return 'enrolled from the account page, code step shown at sign-in, signed in';
    }],
  ];
}

/** The owner's current code, never the same one twice in a row (the server accepts a code once). */
let lastCode = '';
export async function ownerCode(state) {
  if (!state.totpSecret) return undefined;
  let code = totp(state.totpSecret);
  while (code === lastCode) {
    await new Promise((r) => setTimeout(r, 1000));
    code = totp(state.totpSecret);
  }
  lastCode = code;
  return code;
}
