import { expect, test } from '@playwright/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dir, noRendererErrors, shot, startReady } from './helpers';

test('a 4-agent fleet runs to completion with the board updating, and exports its results', async () => {
  const work = dir('work-fleet');
  const saveDir = dir('exports');
  const { app, win, errors } = await startReady('fleet', { mode: 'auto', saveDir });
  try {
    await win.click('[data-testid=nav-fleet]');
    await win.click('[data-testid=fleet-new]');
    await win.click('[data-testid=fleet-mode-prompts]');
    const words = ['alpha', 'beta', 'gamma', 'delta'];
    await win.fill('[data-testid=fleet-input]', words.map((w) => `Use the write tool to create a file named ${w}.txt with the content: ${w}`).join('\n'));
    await win.fill('[data-testid=fleet-name]', 'Four little files');
    await win.click('[data-testid=fleet-env]');
    await win.fill('[data-testid=env-local-path]', work);
    await win.click('[data-testid=env-local-use]');
    await win.click('[data-testid=fleet-pmode-auto]');
    await expect(win.locator('[data-testid=fleet-preview-row]')).toHaveCount(4);
    await shot(win, 'fleet-launcher');
    await win.click('[data-testid=fleet-launch]');

    const board = win.locator('[data-testid=fleet-board]');
    await expect(board).toBeVisible();
    await expect(win.locator('[data-testid=fleet-card]')).toHaveCount(4);
    // The board is live: at some point at least one card is running.
    await expect(win.locator('[data-testid=fleet-card][data-state=running]').first()).toBeVisible({ timeout: 60_000 });
    await shot(win, 'fleet-board-running');

    const stats = win.locator('[data-testid=fleet-stats]');
    await expect(stats).toHaveAttribute('data-state', /done|cancelled/, { timeout: 200_000 });
    // A small model occasionally fumbles one task; one retry of the failed ones is part of the feature.
    if ((await stats.getAttribute('data-failed')) !== '0') {
      await win.click('[data-testid=fleet-retry]');
      await expect(stats).toHaveAttribute('data-state', 'running');
      await expect(stats).toHaveAttribute('data-state', 'done', { timeout: 200_000 });
    }
    await expect(stats).toHaveAttribute('data-done', '4');
    await expect(win.locator('[data-testid=fleet-card][data-state=done]')).toHaveCount(4);
    for (const w of words) expect(readFileSync(join(work, `${w}.txt`), 'utf8')).toContain(w);
    await shot(win, 'fleet-board-done');

    // Open one agent and see its transcript.
    await win.locator('[data-testid=fleet-card]').first().click();
    await expect(win.locator('[data-testid=fleet-agent-drawer] [data-testid=tool-card]').first()).toBeVisible();
    await shot(win, 'fleet-agent');
    await win.keyboard.press('Escape');

    await win.click('[data-testid=fleet-export-md]');
    await win.click('[data-testid=fleet-export-json]');
    await expect.poll(() => readdirSync(saveDir).length).toBeGreaterThanOrEqual(2);
    const json = JSON.parse(readFileSync(join(saveDir, readdirSync(saveDir).find((f) => f.endsWith('.json'))!), 'utf8'));
    expect(json.tasks).toHaveLength(4);
    expect(json.tasks.every((t: { state: string }) => t.state === 'done')).toBe(true);
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});

test('approvals from several fleet agents land in one inbox and can be approved together', async () => {
  const work = dir('work-fleet-ask');
  const { app, win, call, errors } = await startReady('fleet-ask', { mode: 'ask' });
  try {
    const env = { kind: 'local', cwd: work };
    await call('fleet.create', {
      name: 'Ask fleet',
      concurrency: 3,
      model: 'qwen3.8-27b',
      permissionMode: 'ask',
      tasks: ['one', 'two', 'three'].map((w) => ({ label: w, env, prompt: `Use the write tool to create a file named ${w}.txt with the content: ${w}` })),
    });
    await win.click('[data-testid=nav-fleet]');
    await win.locator('[data-testid=fleet-list-item]').first().click();
    // All three stop at the same kind of request.
    await expect.poll(async () => (await call('approvals.list')).length, { timeout: 120_000 }).toBeGreaterThanOrEqual(3);
    await win.click('[data-testid=open-approvals]');
    await expect(win.locator('[data-testid=approvals-list]')).toBeVisible();
    await shot(win, 'approvals-inbox');
    // Keep approving until the fleet is through (an agent may ask more than once).
    await expect
      .poll(
        async () => {
          const all = win.locator('[data-testid=approvals-approve-all]');
          const one = win.locator('[data-testid=approvals-group-approve]').first();
          if (await all.count()) await all.click().catch(() => {});
          else if (await one.count()) await one.click().catch(() => {});
          return (await call('fleet.list'))[0].state;
        },
        { timeout: 200_000, intervals: [1000] },
      )
      .toBe('done');
    for (const w of ['one', 'two', 'three']) expect(existsSync(join(work, `${w}.txt`))).toBe(true);
    const log = await call('permissions.log', { limit: 50 });
    expect(log.entries.filter((e: { source: string; decision: string }) => e.source === 'fleet' && e.decision === 'allow_once').length).toBeGreaterThanOrEqual(3);
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});
