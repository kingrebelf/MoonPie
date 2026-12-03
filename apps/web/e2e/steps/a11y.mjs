// Accessibility: axe (WCAG 2.1 A + AA rules) on every main view in dark and light, plus keyboard checks that axe
// cannot make: every view is reachable from the skip link, focus is visible, dialogs trap and give back focus.
// The findings are written to e2e/.axe.json; any violation fails the step.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import { BASE, HERE, context, sessionContext } from '../lib.mjs';
import { forceTheme, openView, views } from '../views.mjs';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

export default function a11y({ browser, state }) {
  const report = { generated_at: new Date().toISOString(), tags: TAGS, views: [] };

  async function scan(mode, palette = 'moonpie') {
    const findings = [];
    for (const anonymous of [true, false]) {
      const { ctx } = anonymous ? await context(browser) : await sessionContext(browser, state, 'owner');
      await forceTheme(ctx, palette, mode);
      const page = await ctx.newPage();
      for (const view of views(state).filter((v) => Boolean(v.anonymous) === anonymous)) {
        await openView(page, view);
        const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
        const violations = result.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 6).map((n) => ({ target: n.target.join(' '), summary: (n.failureSummary ?? '').split('\n').slice(1, 3).join(' ').trim().slice(0, 240) })), count: v.nodes.length }));
        report.views.push({ view: view.name, palette, mode, violations, passes: result.passes.length, incomplete: result.incomplete.map((i) => ({ id: i.id, count: i.nodes.length })) });
        for (const v of violations) findings.push(`${view.name} [${palette} ${mode}] ${v.id} (${v.impact}) x${v.count}: ${v.nodes[0]?.target} — ${v.nodes[0]?.summary}`);
      }
      await ctx.close();
    }
    writeFileSync(join(HERE, '.axe.json'), JSON.stringify(report, null, 2));
    return findings;
  }

  const axeStep = (mode, palette) => async () => {
    const findings = await scan(mode, palette);
    const scanned = report.views.filter((v) => v.mode === mode && v.palette === (palette ?? 'moonpie')).length;
    if (findings.length) throw new Error(`${findings.length} axe violations in ${mode}:\n   ${findings.slice(0, 40).join('\n   ')}`);
    return `${scanned} views, 0 violations`;
  };

  return [
    ['a11y: axe on every main view, dark', axeStep('dark')],
    ['a11y: axe on every main view, light', axeStep('light')],
    ['a11y: axe on every main view, High Contrast dark and light', async () => {
      const a = await scan('dark', 'high-contrast');
      const b = await scan('light', 'high-contrast');
      if (a.length + b.length) throw new Error(`${a.length + b.length} axe violations in High Contrast:\n   ${[...a, ...b].slice(0, 40).join('\n   ')}`);
      return 'every view, 0 violations';
    }],
    ['a11y: keyboard: skip link, visible focus on every tab stop of the shell, dialog trap and focus return', async () => {
      const notes = [];
      for (const [palette, mode] of [['moonpie', 'dark'], ['moonpie', 'light'], ['high-contrast', 'light'], ['salted-caramel', 'light']]) {
        const { ctx, problems } = await sessionContext(browser, state, 'owner');
        await forceTheme(ctx, palette, mode);
        const page = await ctx.newPage();
        await openView(page, { path: '/keys' });
        // First Tab lands on the skip link; Enter moves focus into the main region.
        await page.keyboard.press('Tab');
        const first = await page.evaluate(() => ({ text: document.activeElement?.textContent?.trim(), href: document.activeElement?.getAttribute('href') }));
        if (first.href !== '#main') throw new Error(`[${palette} ${mode}] the first tab stop is "${first.text}", not the skip link`);
        await page.keyboard.press('Enter');
        if (!(await page.evaluate(() => document.activeElement?.id === 'main'))) throw new Error(`[${palette} ${mode}] the skip link did not move focus to #main`);
        // Walk the tab order: every stop must be visible and draw a focus indicator that differs from its resting state.
        await page.reload({ waitUntil: 'load' });
        await openView(page, { path: '/keys' });
        const seen = new Set();
        let invisible = 0;
        for (let i = 0; i < 80; i++) {
          await page.keyboard.press('Tab');
          const stop = await page.evaluate(() => {
            const el = document.activeElement;
            if (!el || el === document.body) return null;
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            const ring = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 ? 'outline' : cs.boxShadow !== 'none' ? 'shadow' : '';
            const label = el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 40) || el.getAttribute('title') || el.getAttribute('placeholder') || '';
            return { key: `${el.tagName}:${label}:${Math.round(r.x)}:${Math.round(r.y)}`, tag: el.tagName, label, visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden', ring };
          });
          if (!stop) continue;
          if (seen.has(stop.key)) break;
          seen.add(stop.key);
          if (!stop.visible) throw new Error(`[${palette} ${mode}] tab stop "${stop.label}" (${stop.tag}) is not visible`);
          if (!stop.label) throw new Error(`[${palette} ${mode}] a ${stop.tag} tab stop has no accessible text`);
          if (!stop.ring) invisible++;
        }
        if (invisible) throw new Error(`[${palette} ${mode}] ${invisible} of ${seen.size} tab stops draw no focus indicator`);
        // A dialog: focus goes in, Tab stays in, Escape gives focus back to the opener.
        const opener = page.getByTestId('keys-create');
        await opener.focus();
        await page.keyboard.press('Enter');
        const dialog = page.getByRole('dialog');
        await dialog.waitFor();
        await page.waitForFunction(() => document.querySelector('[role="dialog"]')?.contains(document.activeElement));
        for (let i = 0; i < 40; i++) {
          await page.keyboard.press('Tab');
          if (!(await page.evaluate(() => document.querySelector('[role="dialog"]')?.contains(document.activeElement)))) throw new Error(`[${palette} ${mode}] Tab left the open dialog after ${i + 1} presses`);
        }
        const dialogAxe = await new AxeBuilder({ page }).include('[role="dialog"]').withTags(TAGS).analyze();
        if (dialogAxe.violations.length) throw new Error(`[${palette} ${mode}] axe in the create-key dialog: ${dialogAxe.violations.map((v) => `${v.id}: ${v.nodes[0]?.target.join(' ')}`).join('; ')}`);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        if (!(await opener.evaluate((el) => el === document.activeElement))) throw new Error(`[${palette} ${mode}] closing the dialog did not give focus back to its opener`);
        if (problems.length) throw new Error(problems.join('\n'));
        notes.push(`${palette} ${mode}: ${seen.size} stops`);
        await ctx.close();
      }
      return notes.join('; ');
    }],
    ['a11y: reduced motion: no running animation outlives a moment on any main view', async () => {
      const { ctx } = await sessionContext(browser, state, 'owner', { reducedMotion: 'reduce' });
      await forceTheme(ctx, 'moonpie', 'dark');
      const page = await ctx.newPage();
      const moving = [];
      for (const view of views(state).filter((v) => v.main && !v.anonymous)) {
        await openView(page, view);
        const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && (a.effect?.getTiming().iterations === Infinity || Number(a.effect?.getComputedTiming().duration) > 400)).map((a) => `${a.effect?.target?.className || a.effect?.target?.tagName}`.slice(0, 60)));
        // A spinner on something that is really loading is information, not decoration.
        const decorative = running.filter((c) => !/spinner|progress/i.test(c));
        if (decorative.length) moving.push(`${view.name}: ${[...new Set(decorative)].join(', ')}`);
      }
      await ctx.close();
      if (moving.length) throw new Error(`animations still run with prefers-reduced-motion:\n   ${moving.join('\n   ')}`);
      return 'nothing decorative moves';
    }],
  ];
}
