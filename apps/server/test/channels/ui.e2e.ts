/**
 * Playwright check of Settings → Channels against a real server (agents + channels) and a fake Telegram:
 * add a Telegram connector with the guided setup (check token → bot name → save), see it connected, make a link
 * code, link from the "phone" (the fake), see the identity listed, send a test message.
 *
 *   cd apps/server && npx vite-node test/channels/ui.e2e.ts -- <web dist dir> <screenshot dir>
 *
 * Not a vitest file (it needs a built web UI and a browser).
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startFakeLlm } from '../agents/helpers.js';
import { FakeTelegram } from './fakes.js';
import { responder, route, startChannelServer } from './helpers.js';

const [webDir, shotDir] = process.argv.slice(2).filter((arg) => arg !== '--');
if (!webDir || !shotDir) throw new Error('usage: ui.e2e.ts <web dist dir> <screenshot dir>');
mkdirSync(shotDir, { recursive: true });

const llm = await startFakeLlm();
llm.responder = (request) => responder({ router: [route({ action: 'new', title: 'From the phone' })], agent: [{ content: 'Hello from the agent.' }] })(request);
const tg = await new FakeTelegram().start();
const server = await startChannelServer({ llmUrl: llm.url, config: { web: { dir: webDir } } as never });
const browser = await chromium.launch();
const problems: string[] = [];
try {
  for (const [name, viewport] of [['desktop', { width: 1360, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
    const page = await browser.newPage({ viewport });
    page.on('pageerror', (error) => problems.push(`${name}: page error ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error' && !/401|Failed to load resource/.test(message.text())) problems.push(`${name}: console ${message.text()}`);
    });
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.getByTestId('login-username').fill('owner');
    await page.getByTestId('login-password').fill('correct horse battery staple');
    await page.getByTestId('login-password').press('Enter');
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15_000 });
    await page.goto(`http://127.0.0.1:${server.port}/settings/channels`);
    await page.getByTestId('channels-section').waitFor({ timeout: 15_000 });
    await page.screenshot({ path: join(shotDir, `channels-empty-${name}.png`), fullPage: true });

    if (name === 'desktop') {
      await page.getByTestId('channel-add').click();
      await page.getByTestId('channel-picker').waitFor();
      await page.screenshot({ path: join(shotDir, 'channels-picker.png'), fullPage: true });
      await page.getByTestId('channel-pick-discord').click();
      await page.getByTestId('guide-discord').waitFor();
      await page.screenshot({ path: join(shotDir, 'channels-guide-discord.png'), fullPage: true });
      await page.getByRole('button', { name: 'Back' }).click();
      await page.getByTestId('channel-pick-telegram').click();
      await page.getByTestId('guide-telegram').waitFor();
      // A local Bot API address is a connector option; the wizard sends none, so the fake is reached through the
      // verify/create routes with api_base set by the test (the UI field is not offered for Telegram).
      await page.route('**/api/channels/verify', async (r) => {
        const body = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
        await r.continue({ postData: JSON.stringify({ ...body, options: { api_base: tg.url } }) });
      });
      await page.route('**/api/channels/connectors', async (r) => {
        if (r.request().method() !== 'POST') return r.continue();
        const body = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
        await r.continue({ postData: JSON.stringify({ ...body, options: { api_base: tg.url } }) });
      });
      await page.getByTestId('channel-token').fill(tg.token);
      await page.getByTestId('channel-verify').click();
      await page.getByTestId('channel-bot-name').waitFor();
      const bot = await page.getByTestId('channel-bot-name').textContent();
      if (!bot?.includes('moonpie_test_bot')) problems.push(`bot name not shown: ${bot}`);
      await page.screenshot({ path: join(shotDir, 'channels-telegram-verified.png'), fullPage: true });
      await page.getByTestId('channel-save').click();
      await page.locator('[data-testid="channel-connector-telegram"][data-state="connected"]').waitFor({ timeout: 15_000 });
      const html = await page.content();
      if (html.includes(tg.token)) problems.push('the token is in the page');

      await page.getByTestId('channel-link-code').click();
      const code = (await page.getByTestId('channel-code').textContent())?.trim() ?? '';
      if (!/^[A-Z2-7]{5}-[A-Z2-7]{5}$/.test(code)) problems.push(`no code shown: ${code}`);
      await page.screenshot({ path: join(shotDir, 'channels-link-code.png'), fullPage: true });
      tg.message(5001, `/link ${code}`);
      await tg.waitText('Linked');
      await page.getByTestId('channel-identities').waitFor({ timeout: 15_000 });
      await page.getByTestId('channel-test').click();
      await tg.waitText('Test message from Moon-Pie');
      tg.message(5001, 'hello from my phone');
      await tg.waitText('Hello from the agent.');
      await page.waitForTimeout(5500);
      await page.screenshot({ path: join(shotDir, 'channels-connected-desktop.png'), fullPage: true });
    } else {
      await page.screenshot({ path: join(shotDir, 'channels-connected-phone.png'), fullPage: true });
      const overflow = await page.evaluate("document.documentElement.scrollWidth > window.innerWidth + 1");
      if (overflow) problems.push('the phone layout scrolls sideways');
    }
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
  await tg.close();
  await llm.close();
}
if (problems.length) {
  console.error(`UI check found problems:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`UI check passed; screenshots in ${shotDir}`);
