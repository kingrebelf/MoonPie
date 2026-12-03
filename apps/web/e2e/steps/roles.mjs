// What a viewer and an operator see and may do: the nav and the pages by scope, no failed request from any page,
// every admin control off with a reason, and the server refusing (403) exactly what the UI turns off.
import { BASE, PORTS, sessionApi, sessionContext, shot, waitFor, settled } from '../lib.mjs';

const ADMIN_SECTIONS = ['models', 'generators', 'agents', 'requests', 'security', 'tunnel', 'listeners', 'logging', 'backup', 'audit'];
const READ_SECTIONS = ['pool', 'services', 'about'];

export default function steps({ browser, state }) {
  const nav = (page) => page.locator('aside [data-testid^="nav-"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid').slice(4)));
  const settingsNav = (page) => page.locator('[data-testid^="settings-nav-"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid').slice(13)));
  /** Open a route and wait until the app has settled on a page (the shell is drawn and the URL stopped changing). */
  const open = async (page, route) => {
    await page.goto(`${BASE}${route}`);
    // A rebuild of the web app by someone else changes the chunk names under an open page: load once more then.
    await page.locator('#main').waitFor({ timeout: 12000 }).catch(async () => {
      await page.goto(`${BASE}${route}`);
      await page.locator('#main').waitFor({ timeout: 20000 });
    });
    await page.waitForFunction(() => !document.querySelector('.boot'), null, { timeout: 15000 });
    await settled(page);
    return new URL(page.url()).pathname;
  };
  const done = async (ctx, problems) => {
    await ctx.close();
    if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 5).join(' | ')}`);
  };

  return [
    ['roles: a viewer sees the Monitor and their own account, and nothing else asks the server', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'viewer');
      const page = await ctx.newPage();
      await open(page, '/monitor');
      const items = await nav(page);
      if (items.join(',') !== 'monitor,settings') throw new Error(`viewer nav is ${items.join(', ')}`);
      const label = (await page.getByTestId('nav-settings').innerText()).trim();
      if (label !== 'Account') throw new Error(`the viewer's settings item is labelled ${label}`);
      await shot(page, 'roles-viewer-monitor');
      const blocked = [];
      for (const route of ['/chat', '/agents', '/agents/fleets', '/studio/images', '/keys', '/docs', '/downloads', '/gallery']) {
        await open(page, route);
        await page.getByTestId('no-access').waitFor({ timeout: 8000 });
        blocked.push(route);
        if (route === '/chat') {
          await shot(page, 'roles-no-access-dark');
          await page.evaluate(() => { const d = document.documentElement; d.dataset.theme = 'light'; d.dataset.mode = 'light'; d.style.backgroundColor = ''; });
          await shot(page, 'roles-no-access-light');
        }
      }
      const redirected = [];
      for (const section of [...ADMIN_SECTIONS, ...READ_SECTIONS]) {
        const at = await open(page, `/settings/${section}`);
        if (at !== '/settings/account') throw new Error(`/settings/${section} opened ${at} for a viewer`);
        redirected.push(section);
      }
      await page.getByTestId('settings-nav-account').waitFor();
      const sections = await settingsNav(page);
      if (sections.join(',') !== 'account,appearance') throw new Error(`viewer settings sections: ${sections.join(', ')}`);
      await page.getByTestId('password-form').waitFor();
      await shot(page, 'roles-viewer-account', { full: true });
      if ((await open(page, '/settings/appearance')) !== '/settings/appearance') throw new Error('appearance is not open to a viewer');
      await done(ctx, problems);
      return `nav: Monitor + Account; ${blocked.length} pages show "not available for your role"; ${redirected.length} settings sections redirect to the account; settings shows account, appearance; no failed request`;
    }],

    ['roles: an operator gets the tools and read-only server views, every admin control off with a reason', async () => {
      const { ctx, problems } = await sessionContext(browser, state, 'operator');
      const page = await ctx.newPage();
      await open(page, '/monitor');
      const items = await nav(page);
      if (items.join(',') !== 'monitor,chat,agents,studio,keys,settings,docs,downloads') throw new Error(`operator nav is ${items.join(', ')}`);
      for (const route of ['/chat', '/agents', '/studio/images', '/keys', '/docs', '/downloads']) {
        await open(page, route);
        if (await page.getByTestId('no-access').count()) throw new Error(`${route} is closed to an operator`);
      }
      await open(page, '/gallery');
      await page.getByTestId('no-access').waitFor();

      for (const section of ADMIN_SECTIONS) {
        const at = await open(page, `/settings/${section}`);
        if (at !== '/settings/pool') throw new Error(`/settings/${section} opened ${at} for an operator`);
      }
      await page.getByTestId('settings-nav-account').waitFor();
      const sections = await settingsNav(page);
      if (sections.join(',') !== 'account,appearance,pool,services,about') throw new Error(`operator settings sections: ${sections.join(', ')}`);

      // Pool: the live state is there, every write control is disabled and says why.
      await open(page, '/settings/pool');
      await page.getByTestId('read-only-note').waitFor();
      await page.getByTestId('pool-tunables').waitFor();
      const controls = page.locator('[data-testid^="gpu-drain-"], [data-testid^="gpu-resume-"], [data-testid^="pool-load-"], [data-testid^="pool-unload-"], [data-testid^="pool-edit-"]');
      await controls.first().waitFor();
      const pool = await controls.evaluateAll((els) => els.map((el) => ({ id: el.getAttribute('data-testid'), disabled: el.disabled, title: el.getAttribute('title') ?? '' })));
      const loose = pool.filter((c) => !c.disabled || !/Only the owner/.test(c.title));
      if (loose.length) throw new Error(`pool controls an operator could use, or with no reason: ${JSON.stringify(loose.slice(0, 4))}`);
      if (await page.locator('[data-testid="settings-save"], [data-testid^="json-"], [data-testid^="field-"]').count()) throw new Error('an operator sees settings fields on the pool page');
      await shot(page, 'roles-operator-pool', { full: true });

      await open(page, '/settings/services');
      await page.getByTestId('read-only-note').waitFor();
      const restarts = await page.locator('[data-testid^="service-restart-"]').evaluateAll((els) => els.map((el) => ({ id: el.getAttribute('data-testid'), disabled: el.disabled, title: el.getAttribute('title') ?? '' })));
      const looseRestarts = restarts.filter((c) => !c.disabled || !/Only the owner/.test(c.title));
      if (looseRestarts.length) throw new Error(`restart buttons an operator could use: ${JSON.stringify(looseRestarts.slice(0, 3))}`);
      await shot(page, 'roles-operator-services', { full: true });

      await open(page, '/settings/about');
      await page.getByTestId('about-version').waitFor();
      const update = (await page.getByTestId('update-state').innerText()).trim();
      if (!/for the owner/.test(update)) throw new Error(`the update card says: ${update}`);
      // Owner-only controls do not exist anywhere an operator can go.
      for (const id of ['user-add', 'tunnel-start', 'tunnel-stop', 'backup-download', 'restore-pick', 'model-add', 'audit-table', 'settings-save']) {
        if (await page.getByTestId(id).count()) throw new Error(`${id} is on a page an operator can open`);
      }
      await open(page, '/settings/account');
      await page.getByTestId('password-form').waitFor();
      await shot(page, 'roles-operator-account', { full: true });
      await done(ctx, problems);
      return `nav: ${items.join(', ')}; settings: ${sections.join(', ')}; ${pool.length} pool controls and ${restarts.length} restart buttons disabled with "Only the owner can change this"; ${ADMIN_SECTIONS.length} admin sections redirect; no failed request`;
    }],

    ['roles: the server refuses an operator what the UI turns off, and shows them only their own keys', async () => {
      const operator = await sessionApi(browser, state, 'operator');
      const owner = await sessionApi(browser, state, 'owner');
      const snapshot = await operator.json('/api/pool');
      const model = snapshot.models?.find((m) => !m.external)?.id ?? 'image';
      const service = (await operator.json('/api/services')).services[0]?.id ?? 'none';
      // One route per control the operator's pages disable or hide. All must answer 403 scope_denied.
      const denied = [
        ['GET', '/api/settings'], ['PATCH', '/api/settings', { settings: { queue: { heartbeat_s: 11 } } }], ['GET', '/api/auth/users'],
        ['POST', '/api/auth/users', { username: 'nope-user', password: 'a-long-password', role: 'viewer' }], ['GET', '/api/audit'], ['GET', '/api/tunnel'], ['POST', '/api/tunnel/start'],
        ['POST', '/api/system/backup'], ['PUT', '/api/models/nope', { id: 'nope', type: 'external', url: 'http://127.0.0.1:1' }], ['POST', '/api/pool/gpus/0/drain'],
        ['POST', `/api/pool/models/${model}/load`], ['PATCH', `/api/pool/models/${model}`, { priority: 1 }], ['POST', `/api/services/${service}/restart`],
      ];
      for (const [method, path, body] of denied) {
        const res = await operator.call(path, { method, ...(body ? { body } : {}) });
        const answer = await res.json().catch(() => ({}));
        if (res.status !== 403 || answer.error?.code !== 'scope_denied') throw new Error(`${method} ${path} answered ${res.status} ${JSON.stringify(answer).slice(0, 120)} to an operator`);
      }
      // And the reads behind the operator's read-only views work.
      for (const path of ['/api/pool', '/api/llm', '/api/system', '/api/services', '/api/system/downloads']) {
        const res = await operator.call(path);
        if (res.status !== 200) throw new Error(`GET ${path} answered ${res.status} to an operator`);
      }

      // Keys: the operator's list holds only keys they created; the owner sees more.
      const me = (await operator.json('/api/auth/me')).user;
      const mine = (await operator.json('/api/keys')).keys;
      const all = (await owner.json('/api/keys')).keys;
      const foreign = mine.filter((k) => k.created_by !== me.id && k.created_by !== `user:${me.id}`);
      if (foreign.length) throw new Error(`the operator is shown keys of others: ${foreign.map((k) => k.name).join(', ')}`);
      if (all.length <= mine.length) throw new Error(`the owner sees ${all.length} keys, the operator ${mine.length}: expected the owner to see more`);
      const others = all.filter((k) => !mine.some((m) => m.id === k.id));
      const { ctx, problems } = await sessionContext(browser, state, 'operator');
      const page = await ctx.newPage();
      await page.goto(`${BASE}/keys`);
      await page.locator('#main').waitFor();
      await waitFor(async () => (await page.locator('#main .mp-skeleton').count()) === 0, { timeout: 15000, every: 200, what: 'the keys page to load' });
      await settled(page);
      const text = await page.locator('#main').innerText();
      const leaked = others.filter((k) => text.includes(k.prefix));
      if (leaked.length) throw new Error(`the operator's keys page shows keys of others: ${leaked.map((k) => k.prefix).join(', ')}`);
      await shot(page, 'roles-operator-keys');
      await ctx.close();
      if (problems.length) throw new Error(`unexpected: ${problems.slice(0, 4).join(' | ')}`);
      return `${denied.length} admin routes answer 403 scope_denied to the operator session; 5 read routes answer 200; operator sees ${mine.length} of ${all.length} keys (none created by someone else)`;
    }],
  ];
}
