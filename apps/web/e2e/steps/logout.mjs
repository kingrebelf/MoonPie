// Signing out through the UI: the login page shows, the session is gone on the server, and the live stream is closed.
import { BASE, OPERATOR, context, shot, signIn, waitFor } from '../lib.mjs';

export default function steps({ browser }) {
  return [
    ['logout: signing out ends the session and closes the monitor stream', async () => {
      // A throwaway context with its own sign-in, so the stored sessions of the other steps stay valid.
      const { ctx, problems } = await context(browser);
      const page = await ctx.newPage();
      const streams = new Map();
      page.on('request', (request) => { if (request.url().includes('/api/monitor/stream')) streams.set(request, 'open'); });
      for (const event of ['requestfinished', 'requestfailed']) page.on(event, (request) => { if (streams.has(request)) streams.set(request, 'closed'); });
      await signIn(page, OPERATOR);
      await page.goto(`${BASE}/settings/account`);
      await page.getByTestId('account-signout').waitFor();
      await waitFor(() => [...streams.values()].includes('open'), { timeout: 15000, what: 'the monitor stream to open' });
      const opened = streams.size;
      await page.getByTestId('account-signout').click();
      await page.getByTestId('login-username').waitFor();
      if (new URL(page.url()).pathname !== '/login') throw new Error(`after sign-out the page is ${page.url()}`);
      await shot(page, 'logout-login-page');
      const me = await ctx.request.get(`${BASE}/api/auth/me`);
      if (me.status() !== 401) throw new Error(`/api/auth/me answers ${me.status()} after sign-out`);
      await waitFor(() => [...streams.values()].every((s) => s === 'closed'), { timeout: 10000, what: 'the monitor stream to close' });
      // Nothing reconnects while signed out.
      await page.waitForTimeout(2500);
      if (streams.size !== opened) throw new Error('the monitor stream was opened again after sign-out');
      // A protected page asked for now leads back to the login page.
      await page.goto(`${BASE}/settings/pool`);
      await page.getByTestId('login-username').waitFor();
      await ctx.close();
      if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
      return `signed out from the account page: login page shown, /api/auth/me 401, ${opened} monitor stream connection(s) closed and none reopened`;
    }],
  ];
}
