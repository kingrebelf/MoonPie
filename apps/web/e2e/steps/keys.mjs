// API keys through the real UI: create and use a key, see its rate limit enforced and reflected in the key's detail,
// the Connect panel with the server's real addresses and the handoff file, then rotate, disable and delete.
import { readFileSync } from 'node:fs';
import { BASE, PORTS, saveState, sessionApi, sessionContext, shot, waitFor } from '../lib.mjs';

const PUBLIC_API = process.env.PUBLIC_API ?? `http://127.0.0.1:${PORTS.publicApi}`;
const KEY_NAME = 'E2E limited key';
const SPARE_NAME = 'E2E throwaway key';
const KEY_RE = /^mp_[a-z0-9]{8}_[A-Za-z0-9_-]{20,}$/;

/** One tiny chat completion on the public-api listener with an API key. */
async function callWithKey(key) {
  const res = await fetch(`${PUBLIC_API}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3.8-27b', messages: [{ role: 'user', content: 'Say hi.' }], max_tokens: 4, reasoning_effort: 'none' }),
  });
  const text = await res.text();
  return { status: res.status, retryAfter: res.headers.get('retry-after'), text };
}

const done = async (ctx, problems) => {
  await ctx.close();
  if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
};

/** Remove keys an earlier run of these steps left behind, so the steps can be re-run alone. */
async function removeKeysNamed(api, names) {
  const { keys } = await api.json('/api/keys');
  for (const k of keys.filter((x) => names.includes(x.name))) await api.call(`/api/keys/${k.id}`, { method: 'DELETE' });
}

/** Walk the create dialog and return the secret shown once. Leaves the reveal open. */
async function createKey(page, { name, scopes = [], rpm }) {
  await page.getByTestId('keys-create').click();
  await page.getByTestId('key-name').fill(name);
  // The dialog starts with the language-model scope on; add the others.
  for (const scope of scopes) {
    const card = page.getByTestId(`key-scope-${scope}`);
    if ((await card.getAttribute('aria-checked')) !== 'true') await card.click();
  }
  if (rpm !== undefined) {
    await page.getByTestId('key-next').click(); // models
    await page.getByTestId('key-next').click(); // limits
    await page.getByTestId('key-limit-rpm').fill(String(rpm));
  }
  return page;
}

async function finishCreate(page) {
  await page.getByTestId('key-create-now').click();
  const secret = page.getByTestId('key-secret');
  await secret.waitFor();
  const key = (await secret.getAttribute('data-secret')) ?? '';
  if (!KEY_RE.test(key)) throw new Error(`the reveal showed no key: ${key.slice(0, 16)}`);
  const shown = (await secret.innerText()).replace(/\s+/g, '');
  if (shown !== key) throw new Error('the key on screen is not the key that was created');
  return key;
}

async function closeReveal(page) {
  await page.getByTestId('key-reveal').getByText('I have saved the key').click();
  await page.getByTestId('key-done').click();
  await page.getByTestId('key-reveal').waitFor({ state: 'detached' });
}

export default function steps({ browser, state }) {
  return [
    ['keys: create a key in the dialog (llm + images, 2 requests a minute) and use it', async () => {
      const api = await sessionApi(browser, state, 'owner');
      await removeKeysNamed(api, [KEY_NAME]);
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/keys`);
      await createKey(page, { name: KEY_NAME, scopes: ['images'], rpm: 2 });
      await shot(page, 'keys-create-limits-dark');
      const key = await finishCreate(page);
      // The reveal offers the server's real addresses, not a placeholder.
      const snippet = await page.getByTestId('connect-snippets').innerText();
      if (!snippet.includes(`${BASE}/v1/chat/completions`)) throw new Error(`the reveal snippet does not use ${BASE}`);
      await shot(page, 'keys-reveal-dark');
      state.e2eKey = key;
      state.e2eKeyId = key.split('_')[1];
      state.e2eKeyFirstUse = Date.now();
      saveState(state);
      await closeReveal(page);
      // The list shows it with its limit; the secret is nowhere on the page any more.
      await page.getByText(KEY_NAME).first().waitFor();
      if ((await page.content()).includes(key)) throw new Error('the secret is still in the page after the reveal was closed');
      const stored = (await api.json(`/api/keys/${state.e2eKeyId}`));
      if (stored.rpm !== 2 || stored.scopes.join(',') !== 'llm,images') throw new Error(`the server stored rpm ${stored.rpm}, scopes ${stored.scopes}`);
      const first = await callWithKey(key);
      if (first.status !== 200) throw new Error(`the new key answered ${first.status}: ${first.text.slice(0, 200)}`);
      await done(ctx, problems);
      return `key ${key.slice(0, 11)}… created (scopes llm, images; rpm 2); POST ${PUBLIC_API}/v1/chat/completions with it answered 200`;
    }],

    ['keys: the rate limit is enforced and the key detail shows the refused request', async () => {
      const key = state.e2eKey;
      if (!key) throw new Error('no key from the create step (run the keys steps in order)');
      // Calls two and three inside the same minute: the third is over 2 a minute. (On a re-run, the minute may have
      // moved on, so keep calling until the limiter answers.)
      const statuses = [];
      let refused = null;
      for (let i = 0; i < 4 && !refused; i++) {
        const r = await callWithKey(key);
        statuses.push(r.status);
        if (r.status === 429) refused = r;
        else if (r.status !== 200) throw new Error(`unexpected answer ${r.status}: ${r.text.slice(0, 200)}`);
      }
      if (!refused) throw new Error(`no 429 after calls answering ${statuses.join(', ')}`);
      const retry = Number(refused.retryAfter);
      if (!(retry > 0 && retry <= 60)) throw new Error(`429 without a usable Retry-After: ${refused.retryAfter}`);
      if (!/rate_limited/.test(refused.text)) throw new Error(`429 body: ${refused.text.slice(0, 200)}`);

      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/keys/${state.e2eKeyId}`);
      await page.getByTestId('key-detail').waitFor();
      const failed = page.getByTestId('key-stat-failed');
      await waitFor(async () => Number(await failed.getAttribute('data-value')) >= 1, { what: 'the failed count of the key to rise', timeout: 40000 });
      const row = page.getByTestId('key-failure').and(page.locator('[data-status="429"]')).first();
      await row.waitFor({ timeout: 40000 });
      const rowText = (await row.innerText()).replace(/\s+/g, ' ');
      if (!/Rate limited/.test(rowText)) throw new Error(`the refused request reads: ${rowText}`);
      const failedCount = await failed.getAttribute('data-value');
      const requests = await page.getByTestId('key-stat-requests').getAttribute('data-value');
      await shot(page, 'keys-detail-dark');
      await page.getByTestId('key-failures').scrollIntoViewIfNeeded();
      await shot(page, 'keys-detail-refused-dark');
      // The request log of the key lists it too.
      await page.getByRole('tab', { name: 'Requests' }).click();
      await page.getByRole('cell', { name: 'Refused by a limit' }).first().waitFor();
      await shot(page, 'keys-detail-requests-dark');
      await done(ctx, problems);
      return `calls answered ${statuses.join(', ')} (Retry-After ${retry} s); key detail: ${requests} requests, ${failedCount} failed, listed as "${rowText.slice(0, 70)}"`;
    }],

    ['keys: Connect your tools shows the real base URLs and the handoff file downloads', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner', { acceptDownloads: true });
      const page = await ctx.newPage();
      await page.goto(`${BASE}/keys?tab=connect${state.e2eKeyId ? `&key=${state.e2eKeyId}` : ''}`);
      await page.getByTestId('connect-panel').waitFor();
      const addresses = page.getByTestId('connect-addresses').locator('li');
      await waitFor(async () => (await addresses.count()) >= 2, { what: 'the listeners in the address list' });
      const urls = await addresses.evaluateAll((els) => els.map((el) => `${el.dataset.url} (${el.dataset.reach})`));
      for (const want of [BASE, PUBLIC_API]) if (!urls.some((u) => u.startsWith(`${want} `))) throw new Error(`${want} is not among ${urls.join(', ')}`);
      if (/example\.com|YOUR[-_ ]?SERVER/i.test(await page.getByTestId('connect-panel').innerText())) throw new Error('a placeholder host is on the Connect panel');
      // Pick the public-api listener: every snippet follows.
      await page.getByTestId('connect-base-url').selectOption(PUBLIC_API);
      const snippet = page.getByTestId('connect-snippets').first();
      await waitFor(async () => (await snippet.innerText()).includes(`${PUBLIC_API}/v1/chat/completions`), { what: 'the snippet to use the chosen base URL' });
      await shot(page, 'keys-connect-dark', { full: true });
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('handoff-download').first().click()]);
      const md = readFileSync(await download.path(), 'utf8');
      const name = download.suggestedFilename();
      for (const want of [`Base URL: \`${PUBLIC_API}\``, 'qwen3.8-27b', '16,384', 'Requests per minute: 2 requests', '/v1/images/generations', 'This file holds no key']) {
        if (!md.includes(want)) throw new Error(`the handoff file lacks "${want}"`);
      }
      if (state.e2eKey && md.includes(state.e2eKey)) throw new Error('the handoff file contains the secret');
      await done(ctx, problems);
      return `addresses: ${urls.join(', ')}; ${name} downloaded (${md.length} characters) with base URL ${PUBLIC_API}, the models, the key's limits and no secret`;
    }],

    ['keys: rotate (old secret 401), disable (401), delete', async () => {
      const api = await sessionApi(browser, state, 'owner');
      await removeKeysNamed(api, [SPARE_NAME]);
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/keys`);
      await createKey(page, { name: SPARE_NAME });
      const first = await finishCreate(page);
      await closeReveal(page);
      const id = first.split('_')[1];
      const models = (key) => fetch(`${PUBLIC_API}/v1/models`, { headers: { authorization: `Bearer ${key}` } }).then((r) => r.status);
      if ((await models(first)) !== 200) throw new Error('the fresh key does not work');

      await page.goto(`${BASE}/keys/${id}`);
      await page.getByTestId('key-rotate').click();
      await page.getByRole('button', { name: 'Rotate key' }).click();
      const secret = page.getByTestId('key-secret');
      await secret.waitFor();
      const second = (await secret.getAttribute('data-secret')) ?? '';
      if (!KEY_RE.test(second) || second === first) throw new Error('rotating did not show a new secret');
      await closeReveal(page);
      const [oldStatus, newStatus] = [await models(first), await models(second)];
      if (oldStatus !== 401 || newStatus !== 200) throw new Error(`after rotating: old secret ${oldStatus}, new secret ${newStatus}`);

      await page.getByTestId('key-toggle').click();
      await page.getByRole('button', { name: 'Disable key' }).click();
      await page.locator('[data-testid="key-detail"][data-status="disabled"]').waitFor();
      const disabled = await models(second);
      if (disabled !== 401) throw new Error(`a disabled key answered ${disabled}`);
      await shot(page, 'keys-detail-disabled-dark');

      await page.getByTestId('key-delete').click();
      await page.getByTestId('key-delete-name').fill(SPARE_NAME);
      await page.getByTestId('key-delete-confirm').click();
      await page.waitForURL((url) => url.pathname === '/keys');
      const left = (await api.json('/api/keys')).keys.filter((k) => k.id === id).length;
      if (left !== 0) throw new Error('the key is still on the server after deleting it');
      const gone = await models(second);
      if (gone !== 401) throw new Error(`a deleted key answered ${gone}`);
      await page.getByText(KEY_NAME).first().waitFor();
      await shot(page, 'keys-dark');
      await done(ctx, problems);
      return `rotated: old secret 401, new secret 200; disabled: 401; deleted: gone from the list and 401`;
    }],
  ];
}
