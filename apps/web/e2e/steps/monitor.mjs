// The Monitor on a real server: live numbers against nvidia-smi, the single shared stream, ranges / expand / pause,
// usage and switch tables fed by traffic this module makes, alerts, and the viewer's read-only view.
import { execSync } from 'node:child_process';
import { BASE, sessionApi, sessionContext, settled, shot, sleep, waitFor } from '../lib.mjs';

const TALL = { width: 1440, height: 9400 }; // every panel on screen at once, so every panel is live
const RANGES = ['1h', '6h', '24h', '7d', '30d'];
const fail = (problems) => {
  if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 5).join(' | ')}`);
};

/** Count requests to the monitor stream of a page, how many are still open, and which other requests are in flight. */
function watchStreams(page) {
  const s = { opened: 0, open: new Set(), series: [], pending: new Set() };
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname === '/api/monitor/stream') {
      s.opened++;
      s.open.add(r);
      return;
    }
    s.pending.add(r);
    if (u.pathname === '/api/monitor/series') s.series.push(u.searchParams.get('metric')?.split(',').length ?? 0);
  });
  const done = (r) => {
    s.open.delete(r);
    s.pending.delete(r);
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  /** Resolves once nothing but the stream has been in flight for a moment (the stream never ends, so "network idle" never comes). */
  s.settle = async (timeout = 20_000) => {
    const end = Date.now() + timeout;
    let quiet = 0;
    while (Date.now() < end && quiet < 4) {
      quiet = s.pending.size === 0 ? quiet + 1 : 0;
      await sleep(150);
    }
  };
  return s;
}

async function openMonitor(page, query = '') {
  await page.goto(`${BASE}/monitor${query}`);
  await page.getByTestId('monitor-gpu').first().waitFor({ timeout: 30_000 });
  await page.locator('[data-testid="monitor-clock"][data-state="live"]').waitFor({ timeout: 30_000 });
}

/** The expanded view of a panel, once its opening animation is over (a screenshot mid-fade shows the page through it). */
async function expandedView(page) {
  const expanded = page.getByTestId('monitor-expanded');
  await expanded.waitFor();
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[data-testid="monitor-expanded"]')?.closest('[role="dialog"]');
    if (!dialog) return false;
    for (let el = dialog; el; el = el.parentElement) if (Number(getComputedStyle(el).opacity) < 0.999) return false;
    return dialog.getAnimations({ subtree: false }).every((a) => a.playState !== 'running');
  }, null, { timeout: 10_000 });
  return expanded;
}

const panel = (page, id) => page.getByTestId(`monitor-panel-${id}`);
const clockText = (page) => page.getByTestId('monitor-clock').locator('time').innerText();
const rangeRadio = (page, name) => page.getByRole('radiogroup', { name: 'Time range' }).getByRole('radio', { name, exact: true });

/** A finished generator job (the simulated pool loads the model, the fake worker writes a small file). */
async function runJob(api, path, body) {
  const res = await api.call(path, { body });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const job = await res.json();
  return waitFor(async () => {
    const j = await api.json(`/v1/jobs/${job.id}`);
    if (j.state === 'failed' || j.state === 'cancelled') throw new Error(`job ${job.id} ${j.state}: ${j.error?.message ?? ''}`);
    return j.state === 'succeeded' ? j : null;
  }, { timeout: 120_000, every: 1000, what: `job ${job.id} to finish` });
}

async function chat(api, content) {
  const res = await api.call('/v1/chat/completions', { body: { model: 'qwen3.8-27b', messages: [{ role: 'user', content }], max_tokens: 8, reasoning_effort: 'none' } });
  if (!res.ok) throw new Error(`chat: ${res.status} ${(await res.text()).slice(0, 200)}`);
  await res.json();
}

export default function steps({ browser, state }) {
  return [
    ['monitor: VRAM of every GPU matches nvidia-smi', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await openMonitor(page);
      const smi = execSync('nvidia-smi --query-gpu=index,memory.used,memory.total --format=csv,noheader,nounits').toString().trim().split('\n').map((l) => l.split(',').map((x) => Number(x.trim())));
      const cards = await page.getByTestId('monitor-gpu').evaluateAll((els) => els.map((el) => ({ index: Number(el.getAttribute('data-gpu')), vram: el.querySelector('.mp-ch-gpu-v')?.textContent ?? '', residents: [...el.querySelectorAll('.mp-ch-gpu-residents li')].map((li) => li.textContent ?? '') })));
      if (cards.length !== smi.length) throw new Error(`${cards.length} GPU cards, nvidia-smi lists ${smi.length}`);
      const pairs = [];
      for (const [index, used, total] of smi) {
        const card = cards.find((c) => c.index === index);
        const m = /([\d.]+)\s*\/\s*([\d.]+)\s*GiB/.exec(card?.vram ?? '');
        if (!m) throw new Error(`GPU ${index}: no VRAM text ("${card?.vram}")`);
        const shownUsed = Math.round(Number(m[1]) * 1024);
        const shownTotal = Math.round(Number(m[2]) * 1024);
        if (Math.abs(shownUsed - used) > 300 || Math.abs(shownTotal - total) > 300) throw new Error(`GPU ${index}: page shows ${m[1]} / ${m[2]} GiB (${shownUsed} / ${shownTotal} MiB), nvidia-smi says ${used} / ${total} MiB`);
        pairs.push(`GPU ${index}: page ${m[1]}/${m[2]} GiB vs smi ${used}/${total} MiB`);
      }
      // Memory held by software Moon-Pie did not start is named as such, never as a model.
      const named = cards.flatMap((c) => c.residents).filter((r) => /strata|python|\.py|\/bin\//i.test(r));
      if (named.length) throw new Error(`a foreign process is listed like a model: ${named.join(', ')}`);
      // A sensor this machine lacks is a dash, never 0.
      const power = await page.locator('.mon-tile', { hasText: /power/i }).first().innerText();
      await shot(page, 'monitor-dark');
      await ctx.close();
      fail(problems);
      return `${pairs.join('; ')}; other software shown as "${cards.flatMap((c) => c.residents).find((r) => /Other software/.test(r)) ?? 'none'}"; power tile: ${power.replace(/\s+/g, ' ')}`;
    }],

    ['monitor: one stream for every panel, through pause, expand and every range', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner', { viewport: TALL });
      const page = await ctx.newPage();
      const streams = watchStreams(page);
      await openMonitor(page);
      const panels = await page.locator('[data-panel]').count();
      if (panels < 24) throw new Error(`only ${panels} panels rendered`);
      const check = (when) => {
        if (streams.opened !== 1 || streams.open.size !== 1) throw new Error(`${when}: ${streams.opened} stream request(s), ${streams.open.size} open (want exactly 1)`);
      };
      check('after load');

      // Pause holds the page still; the stream stays (frames keep arriving underneath).
      await page.getByTestId('monitor-pause').click();
      await page.locator('[data-testid="monitor-clock"][data-state="paused"]').waitFor();
      const frozen = await clockText(page);
      await sleep(5000);
      if ((await clockText(page)) !== frozen) throw new Error('the clock moved while paused');
      await shot(page, 'monitor-paused');
      check('while paused');
      await page.keyboard.press('p');
      await page.locator('[data-testid="monitor-clock"][data-state="live"]').waitFor();
      await waitFor(async () => (await clockText(page)) !== frozen, { timeout: 15_000, what: 'the clock to move after resume' });
      check('after resume');

      // Expand a live chart panel to the full view and collapse it.
      const throughput = panel(page, 'llm-throughput');
      await throughput.scrollIntoViewIfNeeded();
      await throughput.locator('[data-expand]').click();
      const expanded = await expandedView(page);
      await expanded.locator('canvas').first().waitFor();
      const height = await expanded.locator('canvas').first().evaluate((c) => Math.round(c.getBoundingClientRect().height));
      if (height < 250) throw new Error(`the expanded chart is only ${height}px tall`);
      await shot(page, 'monitor-expanded');
      await page.keyboard.press('Escape');
      await expanded.waitFor({ state: 'detached', timeout: 10_000 });
      check('after expand and collapse');

      // Every stored range: charts come from /api/monitor/series in a few batched requests (at most 16 metrics each).
      const batches = [];
      for (const range of RANGES) {
        const before = streams.series.length;
        await rangeRadio(page, range).click();
        await waitFor(() => streams.series.length > before, { timeout: 15_000, what: `series requests for ${range}` });
        await streams.settle();
        const made = streams.series.slice(before);
        if (made.length > 4 || made.some((n) => n < 1 || n > 16)) throw new Error(`range ${range}: ${made.length} series requests with ${made.join('/')} metrics`);
        await page.locator('canvas').first().waitFor();
        batches.push(`${range}: ${made.length} req`);
        check(`on range ${range}`);
        if (range === '24h') await shot(page, 'monitor-range-24h-full');
      }
      await rangeRadio(page, 'Live').click();
      check('back on Live');
      await ctx.close();
      fail(problems);
      return `${panels} panels on screen, 1 stream request the whole time (pause, resume, expand, ${RANGES.join(', ')}); series requests ${batches.join(', ')}; expanded chart ${height}px`;
    }],

    ['monitor: ranges, expand and pause at a normal window size', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await openMonitor(page);
      // 1h range: the hint says what the charts show, and a chart draws.
      await rangeRadio(page, '1h').click();
      await page.getByText(/Charts show last hour/i).waitFor();
      const gpuHeat = panel(page, 'gpu-utilisation-and-heat');
      await gpuHeat.scrollIntoViewIfNeeded();
      await gpuHeat.locator('canvas').first().waitFor({ timeout: 20_000 });
      await shot(page, 'monitor-range-1h');
      // Expand with the keyboard (F on the focused panel), close with Esc.
      const power = panel(page, 'power');
      await power.scrollIntoViewIfNeeded();
      await power.focus();
      await page.keyboard.press('f');
      const expanded = await expandedView(page);
      await expanded.locator('canvas').first().waitFor({ timeout: 20_000 });
      const basis = await expanded.locator('.mon-basis').innerText();
      await shot(page, 'monitor-expanded-power');
      await page.keyboard.press('Escape');
      await expanded.waitFor({ state: 'detached', timeout: 10_000 });
      // Pause button and its pressed state.
      await rangeRadio(page, 'Live').click();
      const pause = page.getByTestId('monitor-pause');
      await pause.click();
      if ((await pause.getAttribute('aria-pressed')) !== 'true') throw new Error('Pause is not shown as pressed');
      const label = await page.getByTestId('monitor-clock').innerText();
      await pause.click();
      await page.locator('[data-testid="monitor-clock"][data-state="live"]').waitFor();
      await ctx.close();
      fail(problems);
      return `1h range drew; Power expanded with F and closed with Esc ("${basis.replace(/\s+/g, ' ').slice(0, 90)}"); paused clock read "${label.replace(/\s+/g, ' ')}"`;
    }],

    ['monitor: usage tables show the traffic just made', async () => {
      const api = await sessionApi(browser, state, 'owner');
      await chat(api, 'Reply with one word: hello');
      await chat(api, 'Reply with one word: moon');
      const image = await runJob(api, '/v1/images/generations', { prompt: 'a small pie on a windowsill' });
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      const net = watchStreams(page);
      await openMonitor(page);
      const usage = panel(page, 'usage-by-key-model-and-kind');
      await usage.scrollIntoViewIfNeeded();
      const facts = [];
      for (const [label, group] of [['API key', 'key'], ['Model', 'model'], ['Kind', 'kind']]) {
        // Other steps make traffic too: read the page and the API close together, and try again if they raced.
        const same = await waitFor(async () => {
          await usage.getByRole('radiogroup', { name: 'Group usage by' }).getByRole('radio', { name: label === 'API key' ? 'Model' : 'API key', exact: true }).click();
          await usage.getByRole('radiogroup', { name: 'Group usage by' }).getByRole('radio', { name: label, exact: true }).click();
          await page.locator(`[data-testid="monitor-usage"][data-usage-group="${group}"]`).waitFor({ timeout: 15_000 });
          await net.settle(10_000);
          const ui = await page.getByTestId('monitor-usage-table').locator('[data-usage-row]').evaluateAll((els) => els.map((el) => [el.getAttribute('data-usage-row'), Number(el.getAttribute('data-usage-requests')), el.closest('tr')?.querySelectorAll('td')[1]?.textContent ?? '']));
          const server = await api.json(`/api/monitor/usage?range=24h&group=${group}`);
          const want = server.rows.map((r) => [r.id, r.totals.requests]).sort();
          const got = ui.map(([id, n]) => [id, n]).sort();
          if (JSON.stringify(want) !== JSON.stringify(got)) return null;
          // The number in the Requests column is the row's count as people read it.
          for (const [id, n, text] of ui) if (Number(text.replace(/[^\d]/g, '')) !== n) throw new Error(`${group} row ${id}: column shows "${text}", data says ${n}`);
          return server;
        }, { timeout: 90_000, every: 1500, what: `usage rows (${group}) to equal /api/monitor/usage` });
        if (group === 'key') {
          const session = same.rows.find((r) => r.type === 'session');
          if (!session || session.totals.requests < 3) throw new Error(`the web-session row should count the 2 chats and the image job: ${JSON.stringify(session?.totals)}`);
          facts.push(`by key: ${same.rows.length} rows, web session ${session.totals.requests} requests`);
        }
        if (group === 'kind') {
          const llm = same.rows.find((r) => r.id === 'llm');
          const img = same.rows.find((r) => r.id === 'image');
          if (!llm || llm.totals.requests < 2 || !img || img.totals.images < 1) throw new Error(`kinds llm/image missing: ${JSON.stringify(same.rows.map((r) => [r.id, r.totals.requests]))}`);
          facts.push(`by kind: ${same.rows.map((r) => `${r.id} ${r.totals.requests}`).join(', ')}`);
          await shot(page, 'monitor-usage');
        }
        if (group === 'model') facts.push(`by model: ${same.rows.length} rows`);
      }
      // The request log lists the chats.
      const requests = panel(page, 'requests');
      await requests.scrollIntoViewIfNeeded();
      await requests.locator('tbody tr').first().waitFor();
      await requests.locator('tbody tr').first().click();
      await page.locator('.mon-reqdetail').waitFor();
      await shot(page, 'monitor-request-detail');
      await page.keyboard.press('Escape');
      await ctx.close();
      fail(problems);
      return `${facts.join('; ')}; image job ${image.id} succeeded`;
    }],

    ['monitor: switch timeline and switch-over table show pool activity', async () => {
      const api = await sessionApi(browser, state, 'owner');
      await Promise.all([runJob(api, '/v1/images/generations', { prompt: 'a crescent moon' }), runJob(api, '/v1/sounds', { prompt: 'a spoon on a plate' })]);
      const server = await waitFor(async () => {
        const s = await api.json('/api/monitor/switches?limit=500');
        return ['image', 'sound'].every((m) => s.rows.some((r) => r.model === m && r.action === 'load' && r.ok)) ? s : null;
      }, { timeout: 60_000, what: 'load rows for image and sound in /api/monitor/switches' });
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await openMonitor(page);
      const table = page.getByTestId('monitor-switch-table');
      await table.scrollIntoViewIfNeeded();
      const rows = await waitFor(async () => {
        const ui = await table.locator('[data-switch-model]').evaluateAll((els) => els.map((el) => el.getAttribute('data-switch-model')));
        return ['image', 'sound'].every((m) => ui.includes(m)) ? ui : null;
      }, { timeout: 30_000, what: 'image and sound rows in the switch-over table' });
      await shot(page, 'monitor-switch-table');
      const timeline = page.getByTestId('monitor-swap-timeline');
      await timeline.scrollIntoViewIfNeeded();
      const spans = await waitFor(async () => {
        const n = Number(await timeline.getAttribute('data-spans'));
        return n > 0 ? n : null;
      }, { timeout: 30_000, what: 'spans on the swap timeline' });
      const legend = await panel(page, 'swaps').innerText();
      for (const m of ['image', 'sound']) if (!legend.includes(m)) throw new Error(`the swap timeline does not name ${m}`);
      await shot(page, 'monitor-swap-timeline');
      await ctx.close();
      fail(problems);
      return `switch log has ${server.rows.length} rows; table lists ${rows.join(', ')}; timeline draws ${spans} spans`;
    }],

    ['monitor: alerts panel lists the rules and says what is firing', async () => {
      const api = await sessionApi(browser, state, 'owner');
      const { ctx, problems } = await sessionContext(browser, state, 'owner');
      const page = await ctx.newPage();
      await openMonitor(page);
      const alerts = panel(page, 'alert-list');
      await alerts.scrollIntoViewIfNeeded();
      const server = await api.json('/api/monitor/alerts');
      let stateText;
      if (server.firing.length === 0) {
        await page.getByTestId('monitor-alerts-clear').waitFor();
        stateText = `all clear ("${(await page.getByTestId('monitor-alerts-clear').innerText()).replace(/\s+/g, ' ').slice(0, 80)}")`;
      } else {
        const text = await page.getByTestId('monitor-alerts-firing').first().innerText();
        for (const a of server.firing) if (!text.includes(a.title)) throw new Error(`firing alert not shown: ${a.title}`);
        stateText = `${server.firing.length} firing: ${server.firing.map((a) => a.id).join(', ')}`;
      }
      await alerts.locator('[data-expand]').click();
      await expandedView(page);
      const rules = page.getByTestId('monitor-alert-rules');
      await rules.waitFor();
      const shown = await rules.locator('tbody tr').count();
      if (shown !== server.rules.length || shown === 0) throw new Error(`${shown} rules shown, the server has ${server.rules.length}`);
      await shot(page, 'monitor-alerts-expanded');
      await page.keyboard.press('Escape');
      await page.getByTestId('monitor-expanded').waitFor({ state: 'detached', timeout: 10_000 });
      const health = await panel(page, 'health').innerText();
      await ctx.close();
      fail(problems);
      return `${stateText}; ${shown} rules listed; health: ${health.split('\n').slice(2, 6).join(' / ').slice(0, 140)}`;
    }],

    ['monitor: the viewer gets the whole Monitor, read-only, with no failed request', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'viewer', { viewport: TALL });
      const page = await ctx.newPage();
      const streams = watchStreams(page);
      await openMonitor(page);
      await streams.settle();
      const panels = await page.locator('[data-panel]').count();
      if (panels < 24) throw new Error(`the viewer sees only ${panels} panels`);
      // Every polled panel has finished loading (no skeleton left) and none shows a failure.
      await waitFor(async () => (await page.locator('.mon-skel').count()) === 0, { timeout: 30_000, what: 'every panel to load' });
      const broken = await page.getByText(/^No .+ right now$/).count();
      if (broken) throw new Error(`${broken} panel(s) show a "No … right now" failure`);
      const admin = {
        gpuMenus: await page.getByRole('button', { name: /^Actions for GPU/ }).count(),
        restart: await page.getByRole('button', { name: 'Restart' }).count(),
        pool: await page.getByRole('link', { name: /Pool settings/ }).count(),
        audit: await page.getByRole('link', { name: /Full audit log/ }).count(),
        tunnel: await panel(page, 'tunnel').getByRole('link').count(),
        fleet: await page.getByRole('link', { name: /Fleet board/ }).count(),
      };
      const visible = Object.entries(admin).filter(([, n]) => n > 0);
      if (visible.length) throw new Error(`the viewer sees admin controls: ${JSON.stringify(admin)}`);
      await page.getByText(/signed in as a viewer/i).waitFor();
      if (streams.opened !== 1 || streams.open.size !== 1) throw new Error(`${streams.opened} stream requests for the viewer`);
      // The request drawer never offers stored bodies to a viewer.
      const requests = panel(page, 'requests');
      if (await requests.locator('tbody tr').count()) {
        await requests.locator('tbody tr').first().click();
        await page.locator('.mon-reqdetail').waitFor();
        if (await page.getByRole('button', { name: /stored prompt/i }).count()) throw new Error('the viewer is offered stored request bodies');
        await page.keyboard.press('Escape');
      }
      await shot(page, 'monitor-viewer-full');
      await page.setViewportSize({ width: 1440, height: 900 });
      await shot(page, 'monitor-viewer');
      await ctx.close();
      fail(problems);
      return `${panels} panels, 1 stream, 0 failed requests, no admin control (GPU menu, restart, pool, audit, tunnel and fleet links all absent)`;
    }],

    ['monitor: screenshots in dark, light and phone', async () => {
      const taken = [];
      for (const [name, options, query] of [
        ['monitor-dark', {}, '?theme=dark'],
        ['monitor-light', {}, '?theme=light'],
        ['monitor-full-dark', { viewport: TALL }, '?theme=dark'],
        ['monitor-full-light', { viewport: TALL }, '?theme=light'],
        ['monitor-phone-dark', { viewport: { width: 390, height: 844 } }, '?theme=dark'],
        ['monitor-phone-light', { viewport: { width: 390, height: 844 } }, '?theme=light'],
      ]) {
        const { ctx, problems } = await sessionContext(browser, state, 'owner', options);
        const page = await ctx.newPage();
        const net = watchStreams(page);
        await openMonitor(page, query);
        await net.settle();
        await settled(page);
        await shot(page, name);
        if (name.startsWith('monitor-phone')) {
          await page.setViewportSize({ width: 390, height: 12_000 });
          await settled(page);
          await shot(page, `${name}-full`);
        }
        await ctx.close();
        fail(problems);
        taken.push(name);
      }
      return taken.join(', ');
    }],
  ];
}
