// Visual review material, from the server as the run left it: every view in dark and light (default palette), the
// main views in Aurora, Salted Caramel and High Contrast (dark and light), and the main views at phone width.
// Files: screenshots-real/views/<view>.<palette>.<mode>.png and <view>.phone.<mode>.png.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SHOTS, context, sessionContext } from '../lib.mjs';
import { PHONE, forceTheme, openView, views } from '../views.mjs';

const OUT = join(SHOTS, 'views');
const EXTRA_PALETTES = ['aurora', 'salted-caramel', 'high-contrast'];

export default function shots({ browser, state }) {
  mkdirSync(OUT, { recursive: true });

  async function shoot(palette, mode, { phone = false, onlyMain = false } = {}) {
    let count = 0;
    const bad = [];
    for (const anonymous of [true, false]) {
      const options = phone ? PHONE : {};
      const { ctx, problems } = anonymous ? await context(browser, options) : await sessionContext(browser, state, 'owner', options);
      await forceTheme(ctx, palette, mode);
      const page = await ctx.newPage();
      for (const view of views(state).filter((v) => Boolean(v.anonymous) === anonymous && (!onlyMain || v.main))) {
        await openView(page, view);
        // Nothing may be wider than the window: a horizontal scrollbar on the page is always a layout bug.
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (overflow > 1) bad.push(`${view.name} [${palette} ${mode}${phone ? ' phone' : ''}] is ${overflow}px wider than the window`);
        await page.screenshot({ path: join(OUT, `${view.name}.${phone ? 'phone' : palette}.${mode}.png`) });
        count++;
      }
      if (problems.length) bad.push(...problems.map((p) => `[${palette} ${mode}] ${p}`));
      await ctx.close();
    }
    if (bad.length) throw new Error(bad.join('\n   '));
    return count;
  }

  return [
    ['shots: every view, default palette, dark and light', async () => `${(await shoot('moonpie', 'dark')) + (await shoot('moonpie', 'light'))} screenshots`],
    ...EXTRA_PALETTES.map((palette) => [`shots: main views in ${palette}, dark and light`, async () => `${(await shoot(palette, 'dark', { onlyMain: true })) + (await shoot(palette, 'light', { onlyMain: true }))} screenshots`]),
    ['shots: main views at phone width, dark and light', async () => `${(await shoot('moonpie', 'dark', { phone: true, onlyMain: true })) + (await shoot('moonpie', 'light', { phone: true, onlyMain: true }))} screenshots`],
  ];
}
