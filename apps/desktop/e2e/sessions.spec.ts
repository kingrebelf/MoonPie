import { expect, test } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chooseFolder, dir, gateway, noRendererErrors, send, shot, start, startReady, untilIdle } from './helpers';

test('onboarding, then Ask mode: prompt appears, approve, deny, edit, run', async () => {
  const gw = gateway();
  const work = dir('work-ask');
  const { app, win, errors } = await start('ask');
  try {
    await shot(win, 'onboarding-welcome');
    await win.click('[data-testid=onb-start]');

    // A wrong key is reported as such and blocks the next step.
    await win.fill('[data-testid=onb-url]', gw.url);
    await win.fill('[data-testid=onb-key]', 'mp_wrongkey_0000000000000000000000000000000000000000000');
    await win.click('[data-testid=onb-test]');
    await expect(win.locator('[data-testid=connection-checks]')).toHaveAttribute('data-ok', 'false');
    await expect(win.locator('[data-testid=connection-checks]')).toContainText('does not know this key');
    await expect(win.locator('[data-testid=onb-next]')).toBeDisabled();

    await win.fill('[data-testid=onb-key]', gw.keys.full);
    await win.fill('[data-testid=onb-name]', 'Studio server');
    await win.click('[data-testid=onb-test]');
    const checks = win.locator('[data-testid=connection-checks][data-ok=true]');
    await expect(checks).toBeVisible();
    await expect(checks).toContainText('qwen3.8-27b');
    await expect(checks).toContainText('running');
    await shot(win, 'onboarding-connect');
    await win.click('[data-testid=onb-next]');
    await win.click('[data-testid="onb-model-qwen3.8-27b"]');
    await shot(win, 'onboarding-model');
    await win.click('[data-testid=onb-next]');
    await win.click('[data-testid=onb-mode-ask]');
    await shot(win, 'onboarding-mode');
    await win.click('[data-testid=onb-next]');
    await shot(win, 'onboarding-done');
    await win.click('[data-testid=onb-finish]');
    await win.waitForSelector('[data-testid=app-shell]');
    // The key is nowhere in what the renderer can see.
    const settings = JSON.stringify(await win.evaluate(() => window.moonpie.invoke('settings.get')));
    expect(settings).not.toContain(gw.keys.full);
    expect(settings).toContain(gw.keys.full.slice(-4));

    // The small test model is quicker without its thinking phase, and its real context is 16k.
    await win.evaluate(() => window.moonpie.invoke('settings.update', { sampling: { thinking: 'off', temperature: 0.2 }, models: { 'qwen3.8-27b': { contextWindow: 16384 } }, notifications: { approval: false, finished: false } }));
    await shot(win, 'session-new');
    await chooseFolder(win, work);

    // Create: the write needs approval in Ask mode.
    await send(win, 'Use the write tool to create a file named hello.txt with the content: hello moon');
    const prompt = win.locator('[data-testid=permission-prompt]').first();
    await expect(prompt).toBeVisible({ timeout: 90_000 });
    expect(existsSync(join(work, 'hello.txt'))).toBe(false);
    await shot(win, 'session-permission-prompt');
    const approved = await untilIdle(win, 'approve');
    expect(approved).toBeGreaterThanOrEqual(1);
    expect(readFileSync(join(work, 'hello.txt'), 'utf8')).toContain('hello moon');
    await expect(win.locator('[data-testid=permission-resolved][data-decision=allow_once]').first()).toBeVisible();

    // Deny: nothing is written and the denial shows in the transcript.
    await send(win, 'Use the write tool to create a file named denied.txt with the content: nope');
    await expect(win.locator('[data-testid=permission-prompt]').first()).toBeVisible({ timeout: 90_000 });
    await win.locator('[data-testid=permission-deny]').first().click();
    await win.fill('[data-testid=permission-feedback]', 'Do not create that file. Just say OK.');
    await shot(win, 'session-permission-deny');
    await win.click('[data-testid=permission-deny-send]');
    await untilIdle(win, 'deny');
    expect(existsSync(join(work, 'denied.txt'))).toBe(false);
    await expect(win.locator('[data-testid=permission-resolved][data-decision=deny]').first()).toBeVisible();

    // Edit with a diff card.
    await send(win, 'Use the edit tool on hello.txt: replace the text "moon" with "pie".');
    await untilIdle(win, 'approve');
    expect(readFileSync(join(work, 'hello.txt'), 'utf8')).toContain('hello pie');

    // Run: a read-only command inside the workspace needs no approval in Ask mode.
    await send(win, 'Run this exact command with the bash tool: cat hello.txt');
    await untilIdle(win, 'approve');
    await expect(win.locator('[data-testid=bash-output]').last()).toContainText('hello pie');
    await expect(win.locator('[data-testid=bash-exit]').last()).toHaveText('exit 0');
    await expect(win.locator('[data-testid=context-meter]')).toBeVisible();
    await shot(win, 'session-transcript');
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});

test('Auto mode runs workspace edits without asking; Don\'t ask needs a confirmation and shows a warning', async () => {
  const work = dir('work-auto');
  const { app, win, errors } = await startReady('auto', { mode: 'auto' });
  try {
    await chooseFolder(win, work);
    await send(win, 'Use the write tool to create a file named run.sh with the content: echo moonpie-ok');
    const prompts = await untilIdle(win, 'approve');
    expect(prompts).toBe(0);
    expect(readFileSync(join(work, 'run.sh'), 'utf8')).toContain('echo moonpie-ok');
    await send(win, 'Run this exact command with the bash tool: bash run.sh');
    await untilIdle(win, 'approve');
    await expect(win.locator('[data-testid=bash-output]').last()).toContainText('moonpie-ok');

    // A delete is risky: Auto asks.
    writeFileSync(join(work, 'old.txt'), 'old');
    await send(win, 'Run this exact command with the bash tool: rm old.txt');
    await expect(win.locator('[data-testid=permission-prompt]').first()).toBeVisible({ timeout: 90_000 });
    await untilIdle(win, 'deny');
    expect(existsSync(join(work, 'old.txt'))).toBe(true);

    // Switch this session to Don't ask: the button in the dialog is dead until the box is ticked.
    await win.click('[data-testid=composer-mode]');
    await win.click('[data-testid=mode-bypass]');
    const confirm = win.locator('[data-testid=bypass-confirm]');
    await expect(confirm).toBeDisabled();
    await shot(win, 'bypass-confirm');
    await win.getByText('I understand that nothing will be asked.').click();
    await confirm.click();
    await expect(win.locator('[data-testid=chip-bypass]')).toBeVisible();
    await expect(win.locator('[data-testid=session-bypass-badge]')).toBeVisible();
    await send(win, 'Run this exact command with the bash tool: rm old.txt');
    expect(await untilIdle(win, 'approve')).toBe(0);
    expect(existsSync(join(work, 'old.txt'))).toBe(false);
    await shot(win, 'session-bypass');
    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});

test('interrupt with Esc, resume after a restart, and survive a hard kill mid-run', async () => {
  const work = dir('work-resume');
  let r = await startReady('resume', { mode: 'auto' });
  try {
    await chooseFolder(r.win, work);
    await send(r.win, 'Run this exact command with the bash tool: sleep 90');
    await expect(r.win.locator('[data-testid=tool-card][data-tool=bash][data-state=running]')).toBeVisible({ timeout: 90_000 });
    await shot(r.win, 'session-running');
    await r.win.locator('[data-testid=chat-scroll]').click({ position: { x: 5, y: 5 } });
    await r.win.keyboard.press('Escape');
    await expect(r.win.locator('[data-testid=session-running]')).toHaveCount(0, { timeout: 20_000 });
    await expect(r.win.locator('[data-testid=tool-card][data-tool=bash]').last()).not.toHaveAttribute('data-state', 'running');

    await send(r.win, 'Remember this word for later: pineapple. Reply with the single word OK.');
    await untilIdle(r.win, 'approve');
    const title = await r.win.locator('[data-testid=session-title]').innerText();
    await r.app.close();

    // Restart: the session is listed, its transcript is back, and the agent still knows the conversation.
    r = await startReady('resume', { mode: 'auto' });
    await expect(r.win.locator('[data-testid=session-row]')).toHaveCount(1);
    await r.win.locator('[data-testid=session-row] button').first().click();
    await expect(r.win.locator('[data-testid=user-message]').last()).toContainText('pineapple');
    await expect(r.win.locator('[data-testid=tool-card][data-tool=bash]').first()).toBeVisible();
    expect((await r.win.locator('[data-testid=session-title]').innerText()).length).toBeGreaterThan(0);
    expect(title.length).toBeGreaterThan(0);
    await send(r.win, 'Which word did I ask you to remember? Answer with that one word.');
    await untilIdle(r.win, 'approve');
    await expect(r.win.locator('[data-testid=assistant-message]').last()).toContainText(/pineapple/i);
    await shot(r.win, 'session-resumed');

    // Hard kill while a command runs: nothing is lost, the open tool call is shown as interrupted.
    await send(r.win, 'Run this exact command with the bash tool: sleep 90');
    await expect(r.win.locator('[data-testid=tool-card][data-tool=bash][data-state=running]')).toBeVisible({ timeout: 90_000 });
    r.app.process().kill('SIGKILL');
    await new Promise((res) => setTimeout(res, 1500));
    r = await startReady('resume', { mode: 'auto' });
    await r.win.locator('[data-testid=session-row] button').first().click();
    await expect(r.win.locator('[data-testid=tool-card][data-tool=bash][data-state=interrupted]')).toBeVisible();
    await expect(r.win.locator('[data-testid=session-running]')).toHaveCount(0);
    await send(r.win, 'Reply with the single word: back');
    await untilIdle(r.win, 'approve');
    await expect(r.win.locator('[data-testid=assistant-message]').last()).toContainText(/back/i);
    expect(noRendererErrors(r.errors)).toEqual([]);
  } finally {
    await r.app.close().catch(() => {});
  }
});
