/**
 * File links end to end: a scripted model (e2e/lib/files-llm.mjs, no GPU) writes radon.html and run.sh and answers
 * "Done. Created `radon.html` ... To view it, open the file in a browser." The names become links, a "Files" row
 * lists what the turn made, HTML goes to the browser, a script is only revealed, and a right-click on a tool card
 * shows the file's menu. Opening is recorded (MOONPIE_E2E_OPEN_LOG) instead of handed to the system, and the native
 * menu picks a fixed item (MOONPIE_E2E_MENU_PICK).
 */
import { expect, test } from '@playwright/test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT_DIR, TMP, chooseFolder, dir, noRendererErrors, send, untilIdle } from './helpers';
// @ts-expect-error plain .mjs helper
import { startFilesLlm } from './lib/files-llm.mjs';
// @ts-expect-error plain .mjs helper
import { launchApp, quickSetup } from './lib/launch.mjs';

let llm: { url: string; close(): Promise<void> };
let gw: { url: string; keys: { full: string }; stop(): void };

test.beforeAll(async () => {
  llm = await startFilesLlm(Number(process.env.MOONPIE_E2E_FILES_LLM_PORT ?? 7796));
  process.env.MOONPIE_E2E_UPSTREAM = llm.url;
  // @ts-expect-error plain .mjs helper (reads the upstream when it is loaded)
  const { startGateway } = await import('./lib/gateway.mjs');
  gw = await startGateway(join(TMP, 'files-gateway'), Number(process.env.MOONPIE_E2E_FILES_PORT ?? 7795));
});
test.afterAll(async () => {
  gw?.stop();
  await llm?.close();
});

test('file names in the answer open the file; scripts are only revealed; tool cards have a file menu', async () => {
  const name = 'file-links';
  rmSync(join(TMP, 'homes', name), { recursive: true, force: true });
  rmSync(join(TMP, 'files-work'), { recursive: true, force: true });
  const work = dir('files-work');
  const log = join(dir('files-log'), 'open.jsonl');
  writeFileSync(log, '');
  const r = await launchApp({ home: join(TMP, 'homes', name), outDir: OUT_DIR, env: { MOONPIE_E2E_OPEN_LOG: log, MOONPIE_E2E_MENU_PICK: 'copy-rel' } });
  const { app, win, errors } = r as { app: any; win: import('@playwright/test').Page; errors: string[] };
  const opened = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { action: string; target: string });
  try {
    await quickSetup(r.call, win, { url: gw.url, apiKey: gw.keys.full, mode: 'auto' });
    await chooseFolder(win, work);
    await send(win, 'Make a radon chart page');
    await untilIdle(win, 'approve', 120_000);
    expect(readFileSync(join(work, 'radon.html'), 'utf8')).toContain('Radon levels');

    const answer = win.locator('[data-testid=assistant-message]').last();
    await expect(answer).toContainText('To view it, open the file in a browser.');
    // Both files are links (one in code, one in prose); a name that does not exist stays text.
    const radon = answer.locator('[data-testid=file-link][data-path="radon.html"]');
    const script = answer.locator('[data-testid=file-link][data-path="run.sh"]');
    await expect(radon).toBeVisible();
    await expect(script).toBeVisible();
    await expect(answer.locator('[data-testid=file-link]')).toHaveCount(2);
    await expect(answer.getByText('missing.html')).toBeVisible();

    // The "Files" row under the answer.
    const row = win.locator('[data-testid=files-row]');
    await expect(row.locator('[data-testid=file-chip]')).toHaveCount(2);
    await expect(row.locator('[data-testid=file-chip][data-path="radon.html"] [data-testid=file-chip-open]')).toContainText('Open in browser');
    await expect(row.locator('[data-testid=file-chip][data-path="run.sh"] [data-testid=file-chip-open]')).toHaveCount(0);
    await win.waitForTimeout(400);
    await win.screenshot({ path: join(TMP, 'file-links.png') });

    // A click opens HTML in the browser; a double-click opens it once.
    await radon.click();
    await expect.poll(() => opened().filter((o) => o.action === 'browser').length).toBe(1);
    expect(opened()[0]!.target).toBe(join(work, 'radon.html'));
    await win.waitForTimeout(900);
    await radon.dblclick();
    await expect.poll(() => opened().filter((o) => o.action === 'browser').length).toBe(2);
    await win.waitForTimeout(500);
    expect(opened().filter((o) => o.action === 'browser').length).toBe(2);

    // The script is shown in its folder, never opened.
    await script.click();
    await expect.poll(() => opened().some((o) => o.action === 'reveal' && o.target === join(work, 'run.sh'))).toBe(true);
    expect(opened().some((o) => o.action === 'open' && o.target.endsWith('run.sh'))).toBe(false);

    // "Show in folder" on the chip.
    await row.locator('[data-testid=file-chip][data-path="radon.html"] [data-testid=file-chip-reveal]').click();
    await expect.poll(() => opened().filter((o) => o.action === 'reveal' && o.target.endsWith('radon.html')).length).toBe(1);

    // Right-click on the Write card: the native menu (its items are recorded), "Copy relative path" picked.
    const card = win.locator('[data-testid=tool-card][data-tool=write]').first();
    await card.click({ button: 'right' });
    await expect.poll(() => opened().find((o) => o.action === 'menu')?.target ?? '').toBe('open,browser,reveal,copy-path,copy-rel');
    await expect.poll(() => app.evaluate(({ clipboard }: { clipboard: { readText(): string } }) => clipboard.readText())).toBe('radon.html');

    // The main process refuses paths outside the working folder that no tool touched.
    const sessions = (await r.call('sessions.list')) as { id: string }[];
    const sid = sessions[0]!.id;
    const resolved = (await r.call('files.resolve', { sessionId: sid, candidates: ['radon.html', 'missing.html', '../files-log/open.jsonl', '/etc/passwd'] })) as Record<string, unknown>;
    expect(Object.keys(resolved)).toEqual(['radon.html']);
    await expect(r.call('files.open', { sessionId: sid, path: '/etc/passwd', mode: 'reveal' })).rejects.toThrow(/not_found/);
    await expect(r.call('files.open', { sessionId: sid, path: '../../../../etc/passwd', mode: 'open' })).rejects.toThrow(/not_found/);

    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});
