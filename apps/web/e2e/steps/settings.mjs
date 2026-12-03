// Settings as the owner, through the UI: a schema-driven setting saved to config.json, the GPU pool controls, the
// audit log, a backup download, the desktop downloads page (empty and with a published file) and the appearance
// palette (applied at once, before first paint after a reload, and stored with the account).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { BASE, FIXTURE, PORTS, sessionApi, sessionContext, shot, waitFor, settled } from '../lib.mjs';

const SECTIONS = ['account', 'appearance', 'models', 'pool', 'generators', 'agents', 'requests', 'security', 'tunnel', 'listeners', 'services', 'logging', 'backup', 'audit', 'about'];

export default function steps({ browser, state, home }) {
  const config = () => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  const heartbeat = () => config().settings?.queue?.heartbeat_s ?? 10;
  const drained = () => config().pool?.drained ?? [];
  const pinned = () => config().pool?.pinned ?? [];
  const done = async (ctx, problems) => {
    await ctx.close();
    if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
  };
  /** Draw the page in the light mode without touching the stored (account-wide) theme. */
  const light = (page) => page.evaluate(() => {
    const d = document.documentElement;
    d.dataset.theme = 'light';
    d.dataset.mode = 'light';
    d.style.backgroundColor = '';
  });

  return [
    ['settings: a setting drawn from the schema is saved to config.json and reset', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/settings/requests`);
      const field = page.getByTestId('field-settings.queue.heartbeat_s');
      await field.waitFor();
      const before = heartbeat();
      const target = before === 12 ? 13 : 12;
      await field.fill(String(target));
      await page.getByTestId('settings-savebar').waitFor();
      await page.getByTestId('settings-save').click();
      const notice = page.getByTestId('saved-changes');
      await notice.waitFor();
      const said = (await notice.innerText()).replace(/\s+/g, ' ').trim();
      if (!said.includes('Heartbeat') || !said.includes(String(target))) throw new Error(`the saved notice does not name the change: ${said}`);
      await waitFor(() => heartbeat() === target, { timeout: 5000, what: 'heartbeat_s in config.json' });
      await shot(page, 'settings-saved-notice');
      // Below the schema minimum: flagged in the browser, Save is off.
      await field.fill('0');
      await page.getByTestId('settings-problem').waitFor();
      const problem = (await page.getByTestId('settings-problem').innerText()).trim();
      if (!(await page.getByTestId('settings-save').isDisabled())) throw new Error('Save is enabled with an invalid value');
      await page.getByTestId('settings-discard').click();
      // Back to where it was.
      await field.fill(String(before));
      await page.getByTestId('settings-save').click();
      await waitFor(() => heartbeat() === before, { timeout: 5000, what: 'heartbeat_s restored' });
      await done(ctx, problems);
      return `heartbeat_s ${before} -> ${target} in config.json, notice "${said}", invalid value blocked ("${problem}"), restored to ${before}`;
    }],

    ['settings: pool, generators, monitor and agents are schema-driven forms; a bad value is marked on its field', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      const at = (path) => path.split('.').reduce((v, k) => (v === undefined || v === null ? undefined : v[k]), config());
      const said = [];
      // One value per extension section, each drawn from the schema the server serves, saved, checked in config.json
      // and put back. `fallback` is the schema default (config.json only holds what was set).
      const edits = [
        ['pool', 'pool.min_yield_idle_s', 20, 45],
        ['pool', 'pool.load_retry.backoff_s', 2, 7],
        ['generators', 'generators.retention.failed_days', 7, 9],
        ['logging', 'monitor.idle_interval_s', 5, 6],
        ['agents', 'agents.fleets.max_tasks', 200, 150],
      ];
      for (const [section, path, fallback, wanted] of edits) {
        await page.goto(`${BASE}/settings/${section}`);
        const field = page.getByTestId(`field-${path}`);
        await field.waitFor();
        if (await page.locator(`[data-testid="json-${section === 'logging' ? 'monitor' : section}"]`).count()) throw new Error(`${section} still has a JSON editor for the whole section`);
        const before = at(path) ?? fallback;
        const target = before === wanted ? wanted + 1 : wanted;
        const shown = await field.inputValue();
        if (shown !== '' && Number(shown) !== before) throw new Error(`${path} shows ${shown}, config.json has ${before}`);
        await field.fill(String(target));
        await page.getByTestId('settings-save').click();
        await waitFor(() => at(path) === target, { timeout: 5000, what: `${path} = ${target} in config.json` });
        // The notice names the change (the leaf, or the group it created when config.json did not have it yet).
        await waitFor(async () => (await page.locator('[data-testid="saved-changes"] [data-path]').evaluateAll((els, p) => els.some((el) => p === el.dataset.path || p.startsWith(`${el.dataset.path}.`)), path)), { timeout: 5000, what: `the saved notice for ${path}` });
        await field.fill(String(before));
        await page.getByTestId('settings-save').click();
        await waitFor(() => at(path) === before, { timeout: 5000, what: `${path} restored` });
        said.push(`${path} ${before} -> ${target} -> ${before}`);
      }

      // A record of objects (the generator models) is a list of cards, each with its own fields.
      await page.goto(`${BASE}/settings/pool`);
      await page.getByTestId('obj-pool.models.image-toggle').click();
      const priority = page.getByTestId('field-pool.models.image.priority');
      await priority.waitFor();
      await page.getByTestId('field-pool.models.image.spawn.cmd').waitFor();
      // What the model runs with now (config.json may not name it: then it is the worker manifest's default).
      const live = (await (await sessionApi(browser, state, 'owner')).json('/api/pool')).models.find((m) => m.id === 'image');
      const priorityBefore = at('pool.models.image.priority') ?? live?.priority ?? 0;
      const priorityTo = priorityBefore === 77 ? 78 : 77;
      await priority.fill(String(priorityTo));
      await page.getByTestId('settings-save').click();
      await waitFor(() => at('pool.models.image.priority') === priorityTo, { timeout: 5000, what: 'pool.models.image.priority in config.json' });
      await priority.fill(String(priorityBefore));
      await page.getByTestId('settings-save').click();
      await waitFor(() => at('pool.models.image.priority') === priorityBefore, { timeout: 5000, what: 'pool.models.image.priority restored' });
      await shot(page, 'settings-pool-model-card', { full: true });

      // Below the schema's minimum: the message sits on the field (tied to it for screen readers), Save is off.
      const tick = page.getByTestId('field-pool.tick_ms');
      const tickBefore = await tick.inputValue();
      await tick.fill('1');
      const error = page.getByTestId('error-pool.tick_ms');
      await error.waitFor();
      const message = (await error.innerText()).trim();
      if (!/at least 50/.test(message)) throw new Error(`the field error does not say the limit: ${message}`);
      const described = await tick.getAttribute('aria-describedby');
      if (!described || (await page.locator(`[id="${described}"]`).count()) !== 1) throw new Error('the field error is not tied to the input with aria-describedby');
      if (!(await page.getByTestId('settings-save').isDisabled())) throw new Error('Save is enabled with an invalid value');
      await shot(page, 'settings-pool-field-error');
      await page.getByTestId('settings-discard').click();
      if ((await tick.inputValue()) !== tickBefore) throw new Error('Discard did not put the value back');

      // What the browser cannot know, the server refuses: its 400 names the field, and the form marks it.
      await page.route('**/api/settings', async (route) => {
        if (route.request().method() !== 'PATCH') return route.continue();
        // The same request, with a value the server's own schema rejects (the form's check is bypassed on purpose).
        const body = JSON.parse(route.request().postData() ?? '{}');
        body.pool = { ...(body.pool ?? {}), tick_ms: 1 };
        await route.continue({ postData: JSON.stringify(body) });
      });
      await page.getByTestId('field-pool.min_yield_idle_s').fill('46');
      const refused = page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'PATCH');
      await page.getByTestId('settings-save').click();
      if ((await refused).status() !== 400) throw new Error('the server accepted pool.tick_ms = 1');
      await page.getByTestId('error-pool.tick_ms').waitFor();
      const fromServer = (await page.getByTestId('error-pool.tick_ms').innerText()).trim();
      await page.getByTestId('settings-save-error').waitFor();
      await shot(page, 'settings-pool-server-refusal');
      await page.unroute('**/api/settings');
      await page.getByTestId('settings-discard').click();
      if (at('pool.min_yield_idle_s') === 46) throw new Error('a refused save changed config.json');
      await done(ctx, problems.filter((p) => !/http 400: PATCH .*\/api\/settings$/.test(p)));
      return `${said.join('; ')}; pool.models.image edited as a card; tick_ms = 1 blocked in the form ("${message}") and, sent anyway, refused by the server and marked ("${fromServer}")`;
    }],

    ['settings: drain and resume GPU 0, pin and release a model', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/settings/pool`);
      const tile = page.getByTestId('gpu-0');
      await tile.waitFor();
      if (drained().includes(0)) await page.getByTestId('gpu-resume-0').click();
      await page.getByTestId('gpu-drain-0').click();
      await page.getByRole('button', { name: 'Drain GPU' }).click();
      await page.getByTestId('gpu-resume-0').waitFor();
      await page.getByTestId('pool-drained-note').waitFor();
      if (!drained().includes(0)) throw new Error(`pool.drained in config.json is ${JSON.stringify(drained())}`);
      if ((await tile.getAttribute('data-draining')) === null) throw new Error('the GPU tile does not show the drained state');
      await shot(page, 'settings-pool-drained', { full: true });
      await page.getByTestId('gpu-resume-0').click();
      await page.getByTestId('gpu-drain-0').waitFor();
      if (drained().includes(0)) throw new Error('GPU 0 is still in pool.drained after Resume');

      const loadButton = page.locator('[data-testid^="pool-load-"]').first();
      await loadButton.waitFor();
      const model = (await loadButton.getAttribute('data-testid')).replace('pool-load-', '');
      await loadButton.click();
      await page.getByTestId(`pool-unload-${model}`).waitFor();
      await page.getByTestId(`pool-pinned-${model}`).waitFor();
      if (!pinned().includes(model)) throw new Error(`pool.pinned in config.json is ${JSON.stringify(pinned())}`);
      await page.getByTestId(`pool-unload-${model}`).click();
      await page.getByTestId(`pool-load-${model}`).waitFor();
      if (pinned().includes(model)) throw new Error(`${model} is still pinned after Release`);
      await done(ctx, problems);
      return `GPU 0 drained (config pool.drained [0], tile marked) and resumed; ${model} kept loaded (pool.pinned) and released`;
    }],

    ['settings: a model downloads from the local fixture with progress, a checksum, a cancel and the disk refusal', async () => {
      const { ctx, problems, expect } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      const name = 'e2e-tiny.gguf';
      const id = 'e2e-tiny';
      const api = await sessionApi(browser, state, 'owner');
      // Leftovers of an earlier run of this step.
      await api.call(`/api/models/${id}`, { method: 'DELETE' });
      for (const d of (await api.json('/api/models/downloads')).downloads ?? []) await api.call(`/api/models/downloads/${d.id}`, { method: 'DELETE' });
      for (const f of [name, 'slow-e2e.gguf']) rmSync(join(home, 'models/llm', f), { force: true });
      const sha = (await (await fetch(`${FIXTURE}/sha256/${name}`)).text()).trim();

      // Settings → Model library: the downloads are on their own tab, the registered models under Installed.
      const tab = (name) => page.getByRole('tab', { name: new RegExp(`^${name}`) }).click();
      await page.goto(`${BASE}/settings/models?tab=downloads`);
      await page.getByTestId('downloads-empty').waitFor();
      await shot(page, 'settings-models-downloads-empty', { full: true });

      // A host that is not on the allow-list: the server's refusal lands on the link field.
      expect(/http 400: POST .*\/api\/models\/downloads$/);
      await page.getByTestId('download-open').click();
      await page.getByTestId('download-url').fill('https://example.com/models/nope.gguf');
      await page.getByTestId('download-start').click();
      const urlError = (await page.getByTestId('download-url-error').innerText()).trim();
      if (!/allow-list/.test(urlError)) throw new Error(`the refusal is not about the allow-list: ${urlError}`);
      await shot(page, 'settings-models-download-refused');

      // The real thing: a file from the fixture, with its sha256, registered as a model when complete.
      await page.getByTestId('download-url').fill(`${FIXTURE}/models/${name}`);
      if ((await page.getByTestId('download-filename').inputValue()) !== name) throw new Error('the file name was not taken from the link');
      if ((await page.getByTestId('download-model-id').inputValue()) !== id) throw new Error('the model id was not derived from the file name');
      await page.getByTestId('download-sha').fill(sha);
      await page.getByTestId('download-start').click();
      const row = page.getByTestId(`download-${name}`);
      await row.waitFor();
      // Progress arrives over server-sent events: the bar has a value and the text counts bytes of the total.
      const bar = row.getByRole('progressbar');
      await waitFor(async () => (await row.getAttribute('data-state')) !== 'queued', { timeout: 10000, every: 50, what: 'the download to start' });
      let seen = '';
      await waitFor(async () => {
        if ((await row.getAttribute('data-state')) === 'done') return true;
        const text = await page.getByTestId(`download-progress-${name}`).innerText().catch(() => '');
        if (/ of /.test(text)) seen = text.replace(/\s+/g, ' ').trim();
        return seen !== '' && (await bar.count()) > 0 && (await bar.first().getAttribute('aria-valuenow')) !== null;
      }, { timeout: 15000, every: 50, what: 'progress with a value' });
      if (seen) await shot(page, 'settings-models-download-progress');
      await waitFor(async () => (await row.getAttribute('data-state')) === 'done', { timeout: 30000, every: 100, what: 'the download to complete' });
      await row.getByText(`Added as ${id}`).waitFor();
      await row.getByText('sha256 matches').waitFor();
      const onDisk = join(home, 'models/llm', name);
      if (!existsSync(onDisk)) throw new Error(`${onDisk} does not exist`);
      const real = createHash('sha256').update(readFileSync(onDisk)).digest('hex');
      if (real !== sha) throw new Error('the downloaded file does not have the fixture sha256');
      await shot(page, 'settings-models-download-done', { full: true });

      // The registered model has a card; its checksum is computed by the server and compared.
      await tab('Installed');
      await page.getByTestId(`model-${id}`).waitFor();
      await page.getByTestId(`model-checksum-${id}`).click();
      await page.getByTestId('checksum-expected').fill(sha);
      await page.getByTestId('checksum-run').click();
      const result = page.getByTestId('checksum-result');
      await result.waitFor();
      const verdict = (await result.innerText()).replace(/\s+/g, ' ');
      if (!verdict.includes('Matches') || !verdict.includes(sha)) throw new Error(`checksum result: ${verdict}`);
      await page.getByTestId('checksum-expected').fill('f'.repeat(64));
      await page.getByTestId('checksum-run').click();
      await result.getByText('Does not match').waitFor();
      await shot(page, 'settings-models-checksum');
      await page.getByRole('button', { name: 'Close' }).first().click();

      // A slow file: cancel it part-way; nothing of it stays on disk.
      await tab('Downloads');
      await page.getByTestId('download-open').click();
      await page.getByTestId('download-url').fill(`${FIXTURE}/models/slow-e2e.gguf`);
      await page.getByText('Add it as a language model').click();
      await page.getByTestId('download-start').click();
      const slow = page.getByTestId('download-slow-e2e.gguf');
      await waitFor(async () => / of /.test(await page.getByTestId('download-progress-slow-e2e.gguf').innerText().catch(() => '')), { timeout: 15000, every: 100, what: 'the slow download to move' });
      await page.getByTestId('download-cancel-slow-e2e.gguf').click();
      await page.getByRole('button', { name: 'Cancel download' }).click();
      await waitFor(async () => (await slow.getAttribute('data-state')) === 'cancelled', { timeout: 10000, every: 100, what: 'the cancelled state' });
      await waitFor(() => !existsSync(join(home, 'models/llm', 'slow-e2e.gguf')) && !existsSync(join(home, 'models/llm', 'slow-e2e.gguf.part')), { timeout: 5000, what: 'the partial file to be removed' });

      // A file larger than the disk: refused before the first byte, and the row says why.
      await page.getByTestId('download-open').click();
      await page.getByTestId('download-url').fill(`${FIXTURE}/models/huge-e2e.gguf`);
      await page.getByText('Add it as a language model').click();
      await page.getByTestId('download-start').click();
      const hugeError = page.getByTestId('download-error-huge-e2e.gguf');
      await hugeError.waitFor({ timeout: 15000 });
      const disk = (await hugeError.innerText()).replace(/\s+/g, ' ').trim();
      if (!/disk/i.test(disk)) throw new Error(`the failure is not about disk space: ${disk}`);
      await shot(page, 'settings-models-downloads-states', { full: true });

      // Tidy up: forget the rows, remove the model and its file (nothing ever loads it).
      for (const f of ['huge-e2e.gguf', 'slow-e2e.gguf', name]) await page.getByTestId(`download-forget-${f}`).click();
      await page.getByTestId('downloads-empty').waitFor();
      await tab('Installed');
      await page.getByTestId(`model-delete-${id}`).click();
      await page.getByRole('button', { name: 'Remove model' }).click();
      await waitFor(async () => (await page.getByTestId(`model-${id}`).count()) === 0, { timeout: 8000, what: 'the model card to go' });
      rmSync(onDisk, { force: true });
      await done(ctx, problems);
      return `refused off the allow-list ("${urlError}"); ${name} downloaded${seen ? ` (saw "${seen}")` : ''}, sha256 verified on disk, registered as ${id}; checksum matches and mismatch shown; slow file cancelled and removed; oversized file refused ("${disk.slice(0, 90)}")`;
    }],

    ['settings: the audit log shows those actions with the owner as actor', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/settings/audit`);
      const table = page.getByTestId('audit-table');
      await table.waitFor();
      const seen = [];
      for (const [prefix, words] of [['settings.', ['update']], ['pool.', ['gpu.drain', 'gpu.resume', 'model.load', 'model.unload']]]) {
        await page.getByTestId('audit-action').selectOption(prefix);
        await waitFor(async () => {
          const rows = (await table.locator('tbody tr').allInnerTexts()).map((r) => r.toLowerCase());
          return rows.length > 0 && rows.every((r) => r.includes(prefix.slice(0, -1)));
        }, { timeout: 8000, what: `audit rows filtered by ${prefix}` });
        const rows = (await table.locator('tbody tr').allInnerTexts()).map((r) => r.toLowerCase());
        for (const word of words) {
          const row = rows.find((r) => r.includes(word));
          if (!row) throw new Error(`no ${prefix}${word} entry in the audit log`);
          if (!row.includes('owner')) throw new Error(`${prefix}${word} is not shown with the owner as actor: ${row.replace(/\s+/g, ' ')}`);
          seen.push(`${prefix}${word}`);
        }
      }
      await shot(page, 'settings-audit-pool');
      // The detail drawer of one entry.
      await table.locator('tbody tr').first().click();
      await page.getByText('The audit log never holds secrets').waitFor();
      await shot(page, 'settings-audit-entry');
      await done(ctx, problems);
      return `found ${seen.join(', ')}, each by owner`;
    }],

    ['settings: a backup downloads as a gzip archive with the chosen parts; a restore is staged and cancelled', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/settings/backup`);
      const entries = (file) => execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
      // The default: database, config and manifest, nothing else.
      const [plain] = await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-download').click()]);
      const plainFile = await plain.path();
      const bytes = readFileSync(plainFile);
      if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new Error('the backup is not gzip');
      if (!/^moonpie-backup-.*\.tar\.gz$/.test(plain.suggestedFilename())) throw new Error(`odd file name ${plain.suggestedFilename()}`);
      const basic = entries(plainFile);
      if (!basic.some((e) => e.endsWith('moonpie.sqlite')) || !basic.some((e) => e.endsWith('config.json'))) throw new Error(`the archive lacks the database or the config: ${basic.join(', ')}`);
      if (basic.some((e) => /master\.key|metrics\.sqlite/.test(e))) throw new Error(`the default archive holds opt-in parts: ${basic.join(', ')}`);
      await page.getByTestId('backup-last').waitFor();
      // With the master key and the monitor history.
      await page.getByText('Include the master key').click();
      // A dangerous option: the help registry's confirmation names the risk and needs a tick first.
      await page.getByTestId('risk-confirm-list').getByRole('checkbox').check({ force: true });
      await page.getByTestId('risk-confirm').click();
      await page.getByText('Include monitor history').click();
      const [full] = await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-download').click()]);
      const fullFile = await full.path();
      const all = entries(fullFile);
      if (!all.some((e) => e.endsWith('master.key'))) throw new Error(`include_secrets did not add the master key: ${all.join(', ')}`);
      if (!all.some((e) => e.endsWith('metrics.sqlite'))) throw new Error(`include_metrics did not add the metrics database: ${all.join(', ')}`);
      await waitFor(async () => /master key/.test(await page.getByTestId('backup-last').innerText()), { timeout: 5000, what: 'the note of the second backup' });
      await shot(page, 'settings-backup-dark', { full: true });

      // Restore the plain archive: staged with the safe defaults, shown as waiting, then cancelled.
      await page.getByTestId('restore-file').setInputFiles({ name: plain.suggestedFilename(), mimeType: 'application/gzip', buffer: bytes });
      await page.getByText('The settings (config.json)').waitFor();
      await shot(page, 'settings-restore-dialog');
      await page.getByText('I understand that newer data will be lost').click();
      await page.getByTestId('restore-confirm').click();
      const pending = page.getByTestId('restore-pending');
      await pending.waitFor();
      const staged = (await page.getByTestId('restore-staged').innerText()).replace(/\s+/g, ' ').trim();
      const skipped = (await page.getByTestId('restore-skipped').innerText()).replace(/\s+/g, ' ').trim();
      if (!/sqlite/.test(staged)) throw new Error(`the staged list does not name the database: ${staged}`);
      if (!/config/.test(skipped)) throw new Error(`config.json should be listed as left alone: ${skipped}`);
      await shot(page, 'settings-restore-pending', { full: true });
      // A reload still shows it: the state comes from GET /api/system/restore.
      await page.reload();
      await page.getByTestId('restore-pending').waitFor();
      await page.getByTestId('restore-cancel').click();
      await page.getByRole('button', { name: 'Cancel the restore' }).click();
      await waitFor(async () => (await page.getByTestId('restore-pending').count()) === 0, { timeout: 8000, what: 'the pending restore to go' });
      const after = await (await sessionApi(browser, state, 'owner')).json('/api/system/restore');
      if (after.pending !== null) throw new Error('the restore is still staged on the server');
      await done(ctx, problems);
      return `${plain.suggestedFilename()}: ${bytes.length} bytes, ${basic.length} entries (database + config); with master key and metrics: ${all.length} entries; restore staged (${staged}; left alone: ${skipped}), survived a reload, cancelled`;
    }],

    ['settings: the downloads page lists a published file and has an empty state', async () => {
      const dir = join(home, 'downloads');
      const name = 'Moon-Pie-0.1.0-linux-x64.AppImage';
      const file = join(dir, name);
      mkdirSync(dir, { recursive: true });
      const body = Buffer.from(`fake desktop build for the end-to-end run ${'x'.repeat(4000)}`);
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      try {
        if (existsSync(file)) rmSync(file);
        await page.goto(`${BASE}/downloads`);
        await page.getByTestId('downloads-empty').waitFor();
        await page.getByText('No desktop builds are published on this server yet').waitFor();
        await shot(page, 'downloads-empty-dark', { full: true });
        await light(page);
        await shot(page, 'downloads-empty-light', { full: true });

        writeFileSync(file, body);
        const sha = createHash('sha256').update(body).digest('hex');
        await page.reload();
        const card = page.locator(`[data-testid="download-artifact"][data-name="${name}"]`);
        await card.waitFor();
        const text = (await card.innerText()).replace(/\s+/g, ' ');
        for (const want of ['AppImage', 'Linux', '0.1.0', '3.9 KiB', sha.slice(0, 16)]) if (!text.includes(want)) throw new Error(`the card lacks "${want}": ${text}`);
        if ((await card.locator('code[title]').getAttribute('title')) !== sha) throw new Error('the full sha256 on the card is not the file\'s');
        const href = await card.locator('a[download]').getAttribute('href');
        const got = await ctx.request.get(`${BASE}${href}`);
        const served = await got.body();
        if (got.status() !== 200 || !served.equals(body)) throw new Error(`the download link answered ${got.status()} with ${served.length} bytes`);
        await shot(page, 'downloads-with-file-dark', { full: true });
        await light(page);
        await shot(page, 'downloads-with-file-light', { full: true });

        rmSync(file);
        await page.reload();
        await page.getByTestId('downloads-empty').waitFor();
        await done(ctx, problems);
        return `empty state shown; ${name} listed with size 3.9 KiB, version 0.1.0, sha256 ${sha.slice(0, 12)}…; ${href} returned the ${body.length} bytes; empty again after removal`;
      } finally {
        if (existsSync(file)) rmSync(file);
      }
    }],

    ['settings: a palette applies at once, survives a reload before first paint, and is stored with the account', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const api = await sessionApi(browser, state, 'owner');
      const page = await ctx.newPage();
      const palette = () => page.evaluate(() => document.documentElement.dataset.palette);
      const pick = async (label) => page.getByRole('radiogroup', { name: 'Palette' }).getByRole('radio', { name: new RegExp(label, 'i') }).first().click();
      await page.goto(`${BASE}/settings/appearance`);
      await page.getByRole('radiogroup', { name: 'Palette' }).waitFor();
      const before = await palette();
      try {
        await pick('Aurora');
        await waitFor(async () => (await palette()) === 'aurora', { timeout: 3000, every: 100, what: 'data-palette to change at once' });
        await shot(page, 'settings-appearance-aurora');
        await waitFor(async () => JSON.stringify(await api.json('/api/auth/preferences')).includes('aurora'), { timeout: 10000, what: 'the palette in /api/auth/preferences' });
        // Reload: the attribute must be there when the document has parsed, before the app's script draws anything.
        await page.addInitScript(() => {
          document.addEventListener('DOMContentLoaded', () => { window.__paletteAtParse = document.documentElement.dataset.palette ?? null; });
        });
        await page.reload();
        await page.getByRole('radiogroup', { name: 'Palette' }).waitFor();
        const atParse = await page.evaluate(() => window.__paletteAtParse);
        if (atParse !== 'aurora') throw new Error(`data-palette at DOMContentLoaded was ${atParse}`);
        if ((await palette()) !== 'aurora') throw new Error('the palette did not stay after the reload');
      } finally {
        await pick('Moon-Pie');
        await waitFor(async () => (await palette()) === 'moonpie', { timeout: 3000, every: 100, what: 'the default palette back' });
        await waitFor(async () => !JSON.stringify(await api.json('/api/auth/preferences')).includes('aurora'), { timeout: 10000, what: 'the default palette stored' });
      }
      await done(ctx, problems);
      return `data-palette ${before} -> aurora at once, "aurora" at DOMContentLoaded after reload, stored in /api/auth/preferences, set back to moonpie`;
    }],

    ['settings: every section renders for the owner (screenshots, dark, light and phone)', async () => {
      const notes = [];
      for (const [label, options] of [['', {}], ['phone-', { viewport: { width: 390, height: 844 } }]]) {
        const { ctx, problems } = await sessionContext(browser, state, 'owner', options);
        const page = await ctx.newPage();
        for (const section of SECTIONS) {
          await page.goto(`${BASE}/settings/${section}`);
          await page.getByTestId(`settings-section-${section}`).waitFor();
          // Loaded: no skeleton left in the section.
          await waitFor(async () => (await page.locator(`[data-testid="settings-section-${section}"] .mp-skeleton`).count()) === 0, { timeout: 15000, every: 200, what: `${section} to finish loading` });
          await settled(page);
          await shot(page, `settings-${section}-${label}dark`, { full: true });
          if (!label || section === 'pool' || section === 'account') {
            await light(page);
            await shot(page, `settings-${section}-${label}light`, { full: true });
          }
        }
        if (await page.locator('html').evaluate((el) => el.scrollWidth > el.clientWidth + 1)) notes.push(`${label || 'desktop '}last page scrolls sideways`);
        await done(ctx, problems);
      }
      return `${SECTIONS.length} sections at 1440 (dark, light) and 390 (dark)${notes.length ? `; ${notes.join('; ')}` : ''}`;
    }],
  ];
}
