/**
 * Media end to end: the Studio screen and the media tools in a session, against a private server whose generators
 * are GPU-free fake workers (e2e/lib/media-gateway.mjs, ports 7700-7709) and whose language model is a scripted
 * stand-in that calls the media tools (e2e/lib/media-llm.mjs).
 *
 *   node scripts/build.mjs && npx playwright test -c e2e/media.config.ts
 */
import { expect, test, type Page } from '@playwright/test';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { OUT_DIR, SHOTS, TMP, chooseFolder, dir, noRendererErrors, send, shot, untilIdle } from './helpers';
// @ts-expect-error plain .mjs helper
import { startMediaGateway } from './lib/media-gateway.mjs';
// @ts-expect-error plain .mjs helper
import { launchApp, quickSetup } from './lib/launch.mjs';

interface MediaGateway {
  url: string;
  keys: { media: string; plain: string };
  llm: { state: { calls: { name: string; args: Record<string, unknown> }[] } };
  stop(): Promise<void>;
}
let gw: MediaGateway;

test.beforeAll(async () => {
  gw = (await startMediaGateway(join(TMP, 'media-gateway'))) as MediaGateway;
});
test.afterAll(async () => {
  await gw?.stop();
});

async function launch(name: string, key: 'media' | 'plain', mode: 'ask' | 'auto' | 'bypass' = 'auto') {
  // A fresh data folder each run (this config has no global setup that clears e2e/.tmp).
  rmSync(join(TMP, 'homes', name), { recursive: true, force: true });
  // Software WebGL, so the GLB viewer renders in the headless window.
  const r = await launchApp({ home: join(TMP, 'homes', name), outDir: OUT_DIR, saveDir: dir(`${name}-saved`), args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  await quickSetup(r.call, r.win, { url: gw.url, apiKey: key === 'media' ? gw.keys.media : gw.keys.plain, mode });
  return r as { app: { close(): Promise<void> }; win: Page; errors: string[]; call: <T = unknown>(c: string, p?: unknown) => Promise<T> };
}

function filesUnder(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(root, p).split('\\').join('/'));
    }
  };
  walk(root);
  return out;
}

test('Studio: a tab per installed kind, generate an image, queue then gallery, lightbox, viewers', async () => {
  const { app, win, errors } = await launch('media-studio', 'media');
  try {
    await win.click('[data-testid=nav-studio]');
    await expect(win.locator('[data-testid=studio]')).toBeVisible({ timeout: 20_000 });
    for (const t of ['images', '3d', 'sound', 'voice']) await expect(win.locator(`[data-testid=studio-tab-${t}]`)).toBeVisible();
    // Not installed on this server.
    await expect(win.locator('[data-testid=studio-tab-video]')).toHaveCount(0);
    await expect(win.locator('[data-testid=studio-tab-avatar]')).toHaveCount(0);
    await shot(win, 'studio-images');

    await win.fill('[data-testid=studio-prompt]', 'A moon pie on a plate, studio light');
    await win.click('[data-testid=studio-generate]');
    const item = win.locator('[data-testid=studio-queue-item]').first();
    await expect(item).toBeVisible({ timeout: 10_000 });
    await shot(win, 'studio-queue');
    const tile = win.locator('[data-testid=studio-tile][data-kind=image][data-state=succeeded]').first();
    await expect(tile).toBeVisible({ timeout: 60_000 });
    await expect(tile.locator('img')).toBeVisible({ timeout: 20_000 });
    await shot(win, 'studio-gallery');

    // Lightbox.
    await tile.locator('[data-testid=studio-tile-open]').click();
    const lbx = win.locator('[data-testid=media-lightbox]');
    await expect(lbx).toBeVisible();
    await expect(lbx.locator('img')).toBeVisible();
    await shot(win, 'studio-lightbox');
    await win.keyboard.press('Escape');
    await expect(lbx).toHaveCount(0);

    // Favourite, and the starred-only filter keeps it.
    await tile.locator('[data-testid=studio-fav]').click();
    await win.click('[data-testid=studio-fav-filter]');
    await expect(win.locator('[data-testid=studio-tile][data-kind=image]').first()).toBeVisible();
    await win.click('[data-testid=studio-fav-filter]');

    // Cut it out from the gallery ("Cut out" hands the picture to the cutout form).
    await tile.locator('[data-testid=studio-tile-menu]').click();
    await win.getByRole('menuitem', { name: 'Cut out' }).click();
    await win.click('[data-testid=studio-generate]');
    await expect(win.locator('[data-testid=studio-tile][data-kind=cutout][data-state=succeeded]').first()).toBeVisible({ timeout: 60_000 });

    // 3D from the cutout: the GLB viewer.
    await win.locator('[data-testid=studio-tile][data-kind=cutout]').first().locator('[data-testid=studio-tile-menu]').click();
    await win.getByRole('menuitem', { name: 'Make 3D' }).click();
    await expect(win.locator('[data-testid=studio-form-3d]')).toBeVisible();
    await expect(win.locator('[data-testid=studio-3d-src] img')).toBeVisible({ timeout: 20_000 });
    await shot(win, 'studio-3d');
    await win.click('[data-testid=studio-generate]');
    const model = win.locator('[data-testid=studio-tile][data-kind="3d"][data-state=succeeded]').first();
    await expect(model).toBeVisible({ timeout: 90_000 });
    await model.locator('[data-testid=studio-tile-open]').click();
    await expect(win.locator('[data-testid=studio-viewer] [data-testid=glb-viewer]')).toBeVisible({ timeout: 30_000 });
    await shot(win, 'studio-3d-viewer');
    await win.keyboard.press('Escape');

    // Sound: engine choice, a take in the gallery with the waveform viewer.
    await win.click('[data-testid=studio-tab-sound]');
    await expect(win.locator('[data-testid=studio-form-sound]')).toBeVisible();
    await win.fill('[data-testid=studio-prompt]', 'A crunchy bite of a moon pie');
    await win.click('[data-testid=studio-generate]');
    const sound = win.locator('[data-testid=studio-tile][data-kind=sound][data-state=succeeded]').first();
    await expect(sound).toBeVisible({ timeout: 60_000 });
    await sound.locator('[data-testid=studio-tile-open]').click();
    await expect(win.locator('[data-testid=studio-viewer] [data-testid=wave-player]')).toBeVisible({ timeout: 20_000 });
    await shot(win, 'studio-sound');
    await win.keyboard.press('Escape');

    // Voice: speech straight back.
    await win.click('[data-testid=studio-tab-voice]');
    await win.fill('[data-testid=studio-prompt]', 'The moon pies are in the galley.');
    await win.click('[data-testid=studio-generate]');
    await expect(win.locator('[data-testid=studio-takes] [data-testid=wave-player]').first()).toBeVisible({ timeout: 60_000 });
    await shot(win, 'studio-voice');

    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});

test('Sessions: one request makes a picture, a cut-out, a 3D model and a sound', async () => {
  rmSync(join(TMP, 'media-work'), { recursive: true, force: true });
  const work = dir('media-work');
  const { app, win, errors } = await launch('media-session', 'media', 'auto');
  try {
    await chooseFolder(win, work);
    const chips = win.locator('[data-testid=media-chips]');
    await expect(chips).toBeVisible({ timeout: 20_000 });
    for (const k of ['image', '3d', 'sound', 'voice']) await expect(chips.locator(`[data-testid=media-chip-${k}]`)).toBeVisible();
    await expect(chips.locator('[data-testid=media-chip-video]')).toHaveCount(0);
    await expect(chips.locator('button')).toHaveText(['Image', '3D', 'Sound', 'Voice']);
    await win.locator('[data-testid=composer]').screenshot({ path: join(SHOTS, 'media-chips.png') });

    await send(win, 'Make an image of a moon pie, cut it out, turn it into a 3D model and add a crunchy bite sound');
    // The first card shows progress while the server works.
    const progress = win.locator('[data-testid=media-progress]').first();
    if (await progress.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true, () => false)) await win.waitForTimeout(400).then(() => progress.screenshot({ path: join(SHOTS, 'media-progress.png') })).catch(() => {});
    await untilIdle(win, 'approve', 200_000);

    expect(gw.llm.state.calls.map((c) => c.name)).toEqual(['generate_image', 'remove_background', 'image_to_3d', 'generate_sound']);
    const cards = win.locator('[data-testid=media-result]');
    await expect(cards).toHaveCount(4, { timeout: 20_000 });
    await expect(cards.nth(0)).toHaveAttribute('data-kind', 'image');
    await expect(cards.nth(1)).toHaveAttribute('data-kind', 'cutout');
    await expect(cards.nth(2)).toHaveAttribute('data-kind', '3d');
    await expect(cards.nth(3)).toHaveAttribute('data-kind', 'sound');
    await expect(cards.nth(0).locator('img').first()).toBeVisible({ timeout: 20_000 });
    await expect(cards.nth(1).locator('img').first()).toBeVisible({ timeout: 20_000 });
    await expect(cards.nth(2).locator('[data-testid=glb-viewer]')).toBeVisible({ timeout: 30_000 });
    await expect(cards.nth(3).locator('[data-testid=wave-player]')).toBeVisible({ timeout: 20_000 });

    const files = filesUnder(join(work, 'media'));
    expect(files.filter((f) => /\.png$/.test(f)).length).toBeGreaterThanOrEqual(2);
    expect(files.some((f) => /\.glb$/.test(f))).toBe(true);
    expect(files.some((f) => /\.(wav|mp3|flac|ogg)$/.test(f))).toBe(true);
    await win.waitForTimeout(1500);
    await shot(win, 'media-session');
    await cards.nth(2).scrollIntoViewIfNeeded();
    await shot(win, 'media-session-3d');

    // A quick-action chip sends a follow-up message.
    await expect(cards.nth(0).locator('.mp-mres__chip[data-action=make_3d]')).toBeVisible();

    // The jobs the agent made are in the Studio's gallery; "Send to session" copies one back into the workspace and
    // names it in the session's message box.
    await win.click('[data-testid=nav-studio]');
    const tile = win.locator('[data-testid=studio-tile][data-kind=image][data-state=succeeded]').first();
    await expect(tile).toBeVisible({ timeout: 20_000 });
    await tile.locator('[data-testid=studio-tile-menu]').click();
    await win.getByRole('menuitem', { name: 'Send to session…' }).click();
    await win.locator('[data-testid=studio-session-option]').first().click();
    await expect(win.locator('[data-testid=composer-input]')).toHaveValue(/Use the picture at media\/image\/.+\.png/, { timeout: 20_000 });
    const sent = /media\/image\/[^ ]+\.png/.exec(await win.locator('[data-testid=composer-input]').inputValue())![0];
    expect(filesUnder(join(work, 'media'))).toContain(sent.slice('media/'.length));
    await shot(win, 'media-send-to-session');

    expect(noRendererErrors(errors)).toEqual([]);
  } finally {
    await app.close();
  }
});

test('Studio without generator scopes explains which scopes the key needs', async () => {
  const { app, win } = await launch('media-plain', 'plain');
  try {
    await win.click('[data-testid=nav-studio]');
    const empty = win.locator('[data-testid=studio-disconnected]');
    await expect(empty).toBeVisible({ timeout: 20_000 });
    await expect(empty).toContainText('images');
    await expect(empty).toContainText('voice');
    await shot(win, 'studio-disconnected');
    // No chip row in a session either.
    await win.click('[data-testid=nav-sessions]');
    await expect(win.locator('[data-testid=composer]')).toBeVisible();
    await expect(win.locator('[data-testid=media-chips]')).toHaveCount(0);
    await win.click('[data-testid=nav-studio]');
    await win.click('[data-testid=studio-open-settings]');
    await expect(win.locator('[data-testid=studio]')).toHaveCount(0);
  } finally {
    await app.close();
  }
});
