import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
// @ts-expect-error plain .mjs helper
import { desktopDir, e2eTmp, launchApp, onboard, quickSetup } from './lib/launch.mjs';

export const TMP = e2eTmp as string;
export const SHOTS = resolve(desktopDir as string, 'screenshots');
export const OUT_DIR = process.env.MOONPIE_E2E_OUT ?? 'out';

export interface Gateway {
  url: string;
  keys: { full: string; plain: string; admin: string };
}
export function gateway(): Gateway {
  return JSON.parse(readFileSync(resolve(TMP, 'gateway.json'), 'utf8')) as Gateway;
}

export interface Running {
  app: ElectronApplication;
  win: Page;
  errors: string[];
  call: <T = any>(channel: string, payload?: unknown) => Promise<T>;
  home: string;
}

export function dir(name: string): string {
  const d = resolve(TMP, name);
  mkdirSync(d, { recursive: true });
  return d;
}

export async function start(name: string, opts: { saveDir?: string; env?: Record<string, string> } = {}): Promise<Running> {
  const home = resolve(TMP, 'homes', name);
  const r = (await launchApp({ home, outDir: OUT_DIR, ...opts })) as Omit<Running, 'home'>;
  return { ...r, home };
}

/** A set-up app (server saved, onboarding done) without clicking through onboarding. */
export async function startReady(name: string, opts: { mode?: 'ask' | 'auto' | 'bypass'; key?: keyof Gateway['keys']; saveDir?: string } = {}): Promise<Running> {
  const r = await start(name, opts);
  const gw = gateway();
  if (await r.win.locator('[data-testid=onboarding]').count()) await quickSetup(r.call, r.win, { url: gw.url, apiKey: gw.keys[opts.key ?? 'full'], mode: opts.mode ?? 'ask' });
  return r;
}

export { onboard };

export async function shot(win: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await win.waitForTimeout(450);
  await win.screenshot({ path: resolve(SHOTS, `${name}.png`) });
}

/** Point the new-session pane at a local folder through the environment picker. */
export async function chooseFolder(win: Page, folder: string): Promise<void> {
  await win.click('[data-testid=composer-env]');
  await win.fill('[data-testid=env-local-path]', folder);
  await win.click('[data-testid=env-local-use]');
}

export async function send(win: Page, text: string): Promise<void> {
  await win.fill('[data-testid=composer-input]', text);
  await win.click('[data-testid=composer-send]');
}

/**
 * Wait until the agent of the session on screen has stopped. While waiting, answer permission prompts with
 * `onPrompt` ('approve' | 'deny' | a function). Returns how many prompts were answered.
 */
export async function untilIdle(win: Page, onPrompt: 'approve' | 'deny' | 'none' | ((n: number) => Promise<void>) = 'none', timeoutMs = 150_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let prompts = 0;
  await win.waitForSelector('[data-testid=session-running]', { timeout: 20_000 }).catch(() => {});
  for (;;) {
    if (Date.now() > deadline) throw new Error('the agent did not finish in time');
    const prompt = win.locator('[data-testid=permission-prompt]').first();
    if ((await prompt.count()) > 0 && onPrompt !== 'none') {
      prompts++;
      if (typeof onPrompt === 'function') await onPrompt(prompts);
      else if (onPrompt === 'approve') await prompt.locator('[data-testid=permission-approve]').click({ timeout: 4000 }).catch(() => {});
      else {
        // The prompt may already be showing its feedback box, or be answered by the time we get here.
        if (await prompt.locator('[data-testid=permission-deny]').count()) await prompt.locator('[data-testid=permission-deny]').click({ timeout: 4000 }).catch(() => {});
        await win.locator('[data-testid=permission-deny-send]').first().click({ timeout: 4000 }).catch(() => {});
      }
      await win.waitForTimeout(300);
      continue;
    }
    if ((await win.locator('[data-testid=session-running]').count()) === 0) {
      await win.waitForTimeout(400);
      if ((await win.locator('[data-testid=session-running]').count()) === 0 && (await win.locator('[data-testid=permission-prompt]').count()) === 0) return prompts;
    }
    await win.waitForTimeout(250);
  }
}

export function noRendererErrors(errors: string[]): string[] {
  return errors.filter((e) => !/ResizeObserver loop|Failed to load resource/.test(e));
}
