// The list of main views of the app, with how to tell that each has rendered its data. Shared by the accessibility
// step (axe on every view) and the visual-review step (every view in several palettes and on a phone).
import { BASE, opacityStill } from './lib.mjs';

export const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
export const SETTINGS_SECTIONS = ['account', 'appearance', 'models', 'pool', 'generators', 'agents', 'requests', 'security', 'tunnel', 'listeners', 'services', 'logging', 'backup', 'audit', 'about'];

/** Every main view an owner can open. `main: true` marks the ones that are also shot at phone width and in the extra palettes. */
export function views(state) {
  const text = (t) => (page) => page.getByText(t).first().waitFor();
  const list = [
    { name: 'login', path: '/login', anonymous: true, main: true, ready: (page) => page.getByTestId('login-username').waitFor() },
    { name: 'monitor', path: '/monitor', main: true, ready: (page) => page.getByTestId('monitor-gpu').first().waitFor() },
    { name: 'chat', path: '/chat', main: true, ready: (page) => page.locator('textarea').first().waitFor() },
    { name: 'agents-projects', path: '/agents', main: true, ready: state.agentsProject ? (page) => page.getByRole('link', { name: state.agentsProject.name }).first().waitFor() : undefined },
    ...(state.agentsProject ? [{ name: 'agents-project', path: `/agents/projects/${state.agentsProject.id}?file=index.mjs`, main: true, ready: text('export function greet') }] : []),
    ...(state.agentsSession ? [{ name: 'agents-session', path: `/agents/sessions/${state.agentsSession}`, main: true, ready: (page) => page.getByTestId('agents-endnote').waitFor() }] : []),
    ...(state.agentsFleet ? [{ name: 'agents-fleet', path: `/agents/fleets/${state.agentsFleet}`, main: true, ready: (page) => page.getByTestId('agents-task').first().waitFor() }] : []),
    { name: 'agents-fleets', path: '/agents/fleets' },
    ...['images', '3d', 'sound', 'video', 'voice', 'decisions'].map((kind) => ({ name: `studio-${kind}`, path: `/studio/${kind}`, main: kind === 'images' || kind === '3d' })),
    { name: 'avatar', path: '/avatar', main: true, ready: (page) => page.getByTestId('avatar-root').waitFor() },
    { name: 'keys', path: '/keys', main: true },
    ...SETTINGS_SECTIONS.map((id) => ({ name: `settings-${id}`, path: `/settings/${id}`, main: ['appearance', 'models', 'pool', 'security'].includes(id), ready: (page) => page.getByTestId(`settings-section-${id}`).waitFor() })),
    { name: 'models', path: '/models?tab=discover', main: true, ready: (page) => page.getByTestId('recommended').waitFor() },
    { name: 'models-installed', path: '/models?tab=installed', ready: (page) => page.getByTestId('model-library').waitFor() },
    { name: 'models-add', path: '/models?tab=add', ready: (page) => page.getByTestId('upload-drop').waitFor() },
    { name: 'docs', path: '/docs', main: true },
    { name: 'api-explorer', path: '/api-explorer', ready: (page) => page.getByTestId('explorer-op-getHealth').waitFor() },
    { name: 'downloads', path: '/downloads' },
    { name: 'gallery', path: '/gallery' },
  ];
  return list;
}

/** Start every page of the context in this palette and mode, without the choice following the account around. */
export async function forceTheme(ctx, palette, mode) {
  await ctx.addInitScript(([p, m]) => {
    try { localStorage.setItem('moonpie.ui.theme', JSON.stringify({ v: 1, mode: m, palette: p, updated_at: Date.now() })); } catch { /* storage is off */ }
  }, [palette, mode]);
  await ctx.route('**/api/auth/preferences', (route) => (route.request().method() === 'GET' ? route.fulfill({ json: { preferences: {} } }) : route.fulfill({ json: { preferences: {} } })));
}

/** Open a view and wait until it shows its data: its own marker, then no spinner or busy region left in the page. */
export async function openView(page, view) {
  await page.goto(`${BASE}${view.path}`, { waitUntil: 'load' });
  await page.locator(view.anonymous ? '#root > *' : '#main').first().waitFor({ timeout: 20000 });
  if (view.ready) await view.ready(page);
  await page.waitForFunction(() => !document.querySelector('#root [aria-busy="true"], #root .mp-spinner, #root .mp-skeleton'), null, { timeout: 20000 }).catch(() => {});
  // Web fonts and entry animations change both pixels and computed contrast: wait for them rather than for a clock.
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {})));
  });
  // The view's own heading comes with its data (a lazy chunk can paint a frame before it).
  await page.locator('h1').first().waitFor({ timeout: 5000 }).catch(() => {});
  await opacityStill(page);
}
