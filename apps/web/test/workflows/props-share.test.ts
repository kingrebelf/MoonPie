import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PropPack, PublicShare, ShareCreated } from '@moonpie/shared';
import { installMock } from '../../src/api/mock';
import { propShopMock } from '../../src/api/mock/routes-prop-shop';
import { MOCK_SHARE_SET, MOCK_SHARE_SONG, sharesMock } from '../../src/api/mock/routes-shares';
import { mockState } from '../../src/api/mock/state';
import { stopWorld } from '../../src/api/mock/world';
import { ACTIVE_STATES, packFraction, packProgress, propPicture, propShopApi, referencePicture } from '../../src/pages/workflows/prop-shop/api';
import propShop from '../../src/pages/workflows/prop-shop/workflow';
import { expiryChoices, expiryText, openedText, shareAddress, shareStateWords, sharesApi } from '../../src/pages/workflows/share-slices/api';
import shareSlices from '../../src/pages/workflows/share-slices/workflow';
import { ShareError, clock, endsText, lineAt, lyricLines, shareClient, tokenFromLocation } from '../../src/share/client';

const web = resolve(import.meta.dirname, '../..');

describe('workflow entries', () => {
  it('register in the right group with their scope and explainer', () => {
    expect(propShop).toMatchObject({ slug: 'prop-shop', group: 'Make', scope: '3d', explainer: '/explainers/prop-shop.mp4', poster: '/explainers/prop-shop.jpg' });
    expect(shareSlices).toMatchObject({ slug: 'share-slices', group: 'Share', scope: null, explainer: '/explainers/share-slices.mp4', poster: '/explainers/share-slices.jpg' });
  });

  it('ship their explainer videos and posters, each under 6 MB', () => {
    for (const entry of [propShop, shareSlices]) {
      for (const file of [entry.explainer, entry.poster]) {
        const path = resolve(web, 'public', (file as string).slice(1));
        expect(existsSync(path), path).toBe(true);
        expect(statSync(path).size).toBeGreaterThan(10_000);
        expect(statSync(path).size).toBeLessThan(6 * 1024 * 1024);
      }
    }
  });

  it('the visitor page is its own entry and never imports the signed-in API layer', async () => {
    expect(existsSync(resolve(web, 'share.html'))).toBe(true);
    const { readFileSync } = await import('node:fs');
    for (const file of ['src/share/SharePage.tsx', 'src/share/client.ts']) {
      const source = readFileSync(resolve(web, file), 'utf8');
      expect(source, file).not.toMatch(/from '\.\.\/api|from '\.\.\/app|from '\.\.\/pages/);
    }
    // The mock is only reachable behind the build-time flag.
    expect(readFileSync(resolve(web, 'src/share-main.tsx'), 'utf8')).toMatch(/import\.meta\.env\.VITE_MOCK === '1'\) await \(await import\('\.\/api\/mock'\)\)/);
  });
});

describe('share slices: words and choices', () => {
  it('offers the expiries the server allows', () => {
    expect(expiryChoices({ max_expiry_days: 90, allow_never: true, default_expiry_days: 7 }).map((c) => c.value)).toEqual(['1', '7', '30', 'never']);
    expect(expiryChoices({ max_expiry_days: 14, allow_never: false, default_expiry_days: 7 }).map((c) => c.label)).toEqual(['1 day', '7 days']);
    expect(expiryChoices({ max_expiry_days: 90, allow_never: false, default_expiry_days: 3 }).map((c) => c.days)).toEqual([1, 3, 7, 30]);
  });

  it('says how often a link was opened and when it ends', () => {
    const ago = (): string => '2 h ago';
    expect(openedText({ views: 0, last_viewed_at: null }, ago)).toBe('Not opened yet');
    expect(openedText({ views: 1, last_viewed_at: 5 }, ago)).toBe('Opened once · last 2 h ago');
    expect(openedText({ views: 12, last_viewed_at: 5 }, ago)).toBe('Opened 12 times · last 2 h ago');
    const now = 1_800_000_000_000;
    expect(expiryText({ expires_at: null, state: 'active' }, now)).toBe('No end date');
    expect(expiryText({ expires_at: now / 1000 + 6 * 86400, state: 'active' }, now)).toBe('Ends in 6 days');
    expect(expiryText({ expires_at: now / 1000 + 3 * 3600, state: 'active' }, now)).toBe('Ends in 3 h');
    expect(expiryText({ expires_at: now / 1000 - 2 * 86400, state: 'expired' }, now)).toBe('Ended 2 days ago');
    expect(shareStateWords('revoked').label).toBe('Switched off');
    expect(shareAddress({ url: 'https://pie.example/s/abc', path: '/s/abc' })).toBe('https://pie.example/s/abc');
  });
});

describe('share slices: the visitor page client', () => {
  it('reads the token from the address and refuses anything that is not one', () => {
    const token = 'A'.repeat(43);
    expect(tokenFromLocation({ pathname: `/s/${token}`, search: '' })).toBe(token);
    expect(tokenFromLocation({ pathname: `/s/${token}/`, search: '' })).toBe(token);
    expect(tokenFromLocation({ pathname: '/share.html', search: `?t=${token}` })).toBe(token);
    expect(tokenFromLocation({ pathname: '/s/short', search: '' })).toBeNull();
    expect(tokenFromLocation({ pathname: `/s/${'A'.repeat(42)}<`, search: '' })).toBeNull();
    expect(tokenFromLocation({ pathname: '/library', search: '' })).toBeNull();
  });

  it('splits lyrics into lines and follows the song', () => {
    const lines = lyricLines('[verse]\n\nsugar on the counter top\n  the night shift never stops  \n[pre-chorus]\nrise');
    expect(lines).toEqual([{ text: 'verse', tag: true }, { text: 'sugar on the counter top', tag: false }, { text: 'the night shift never stops', tag: false }, { text: 'pre chorus', tag: true }, { text: 'rise', tag: false }]);
    expect(lineAt(lines, 0, 100)).toBe(-1);
    expect(lineAt(lines, 10, 100)).toBe(1);
    expect(lineAt(lines, 50, 100)).toBe(2);
    expect(lineAt(lines, 99, 100)).toBe(4);
    expect(lineAt(lines, 10, 0)).toBe(-1);
    expect(lineAt([{ tag: true }], 10, 100)).toBe(-1);
    expect(clock(160)).toBe('2:40');
    expect(clock(null)).toBe('');
    expect(endsText(null)).toBe('');
    expect(endsText(1_800_000_000 + 30 * 86400, 1_800_000_000_000)).toMatch(/^link ends \d|^link ends \w/);
  });
});

describe('prop shop: words and progress', () => {
  const item = (n: number, concept: string, build: string, approved = true) => ({ n, name: `P${n}`, description: '', height_m: 1, approved, concept: { state: concept, job_id: concept === 'ready' ? `img_${n}` : null, attempt: 0, error: null }, build: { state: build, message: null, error: null, cutout_job: build === 'none' ? null : `cut_${n}`, model_job: null, files: [], faces: null } }) as PropPack['items'][number];
  const counts = (total: number, drawn: number, approved: number, built: number, failed = 0) => ({ total, drawn, approved, built, failed });

  it('says where a pack is', () => {
    expect(packProgress({ state: 'planning', counts: counts(0, 0, 0, 0) })).toBe('Writing the list');
    expect(packProgress({ state: 'concepts', counts: counts(12, 9, 9, 0) })).toBe('9 of 12 drawn');
    expect(packProgress({ state: 'review', counts: counts(12, 12, 11, 0) })).toBe('11 of 12 approved');
    expect(packProgress({ state: 'building', counts: counts(12, 12, 12, 7) })).toBe('7 of 12 built');
    expect(packProgress({ state: 'done', counts: counts(12, 12, 12, 11, 1) })).toBe('11 of 12 built · 1 failed');
    expect(ACTIVE_STATES).toEqual(['planning', 'concepts', 'waiting', 'building']);
  });

  it('measures progress and picks the picture of a prop', () => {
    expect(packFraction({ state: 'concepts', counts: counts(4, 1, 1, 0), items: [] })).toBe(0.25);
    expect(packFraction({ state: 'building', counts: counts(2, 2, 2, 1), items: [item(0, 'ready', 'built'), item(1, 'ready', 'model'), item(2, 'ready', 'none', false)] })).toBe(0.75);
    expect(packFraction({ state: 'review', counts: counts(2, 2, 2, 0), items: [] })).toBe(0);
    expect(propPicture('ppk_abcdefgh', item(3, 'ready', 'none'))).toBe('/api/prop-shop/packs/ppk_abcdefgh/items/3/picture?v=img_3');
    expect(propPicture('ppk_abcdefgh', item(3, 'ready', 'built'))).toBe('/api/prop-shop/packs/ppk_abcdefgh/items/3/picture?v=cut_3');
    expect(propPicture('ppk_abcdefgh', item(3, 'drawing', 'none'))).toBeNull();
    expect(referencePicture({ id: 'ppk_abcdefgh', style: { sentence: '', palette: [], reference_job: 'img_r', reference_state: 'ready' } })).toBe('/api/prop-shop/packs/ppk_abcdefgh/reference?v=img_r');
    expect(referencePicture({ id: 'ppk_abcdefgh', style: { sentence: '', palette: [], reference_job: null, reference_state: 'pending' } })).toBeNull();
  });
});

describe('the mock server answers both workflows like the real one', () => {
  let offset = 0;
  const realNow = mockState.now;
  beforeAll(() => {
    installMock();
    mockState.now = () => Date.now() / 1000 + offset;
  });
  afterAll(() => {
    mockState.now = realNow;
    stopWorld();
  });

  it('share links: make one, open it as a visitor, switch it off', async () => {
    expect(await sharesApi.info()).toMatchObject({ enabled: true, default_expiry_days: 7 });
    const seeded = (await sharesApi.list()).shares;
    expect(seeded.map((s) => s.title)).toEqual(expect.arrayContaining(['Flour Dust', 'Props: Abandoned subway']));
    expect(JSON.stringify(seeded)).not.toContain(MOCK_SHARE_SONG);

    const made: ShareCreated = await sharesApi.create({ target_type: 'job', target_id: 'img_mockpicture01', expires_in_days: 1, passcode: 'moonlight', title: 'Lighthouse' });
    expect(made.token).toHaveLength(43);
    expect(made.share).toMatchObject({ has_passcode: true, state: 'active', views: 0 });
    expect((await sharesApi.list({ target_type: 'job', target_id: 'img_mockpicture01' })).shares).toHaveLength(1);

    // A visitor needs no session: sign out, the public routes still answer.
    const user = mockState.user;
    mockState.user = null;
    try {
      await expect(sharesApi.list()).rejects.toMatchObject({ status: 401 });
      await expect(shareClient.open(made.token, null)).rejects.toMatchObject({ problem: 'passcode' });
      await expect(shareClient.unlock(made.token, 'sunlight')).rejects.toMatchObject({ problem: 'wrong_passcode' });
      const { ticket } = await shareClient.unlock(made.token, 'moonlight');
      const view: PublicShare = await shareClient.open(made.token, ticket);
      expect(view).toMatchObject({ kind: 'job', title: 'Lighthouse', allow_download: false });
      expect(view.items[0]).toMatchObject({ media: 'image', title: 'Lighthouse' });
      const file = await fetch(shareClient.file(made.token, view.items[0]!.id, 'media', ticket));
      expect(file.status).toBe(200);
      expect((await fetch(shareClient.file(made.token, view.items[0]!.id, 'download', ticket))).status).toBe(404);
      expect((await fetch(shareClient.file(made.token, view.items[0]!.id, 'media', null))).status).toBe(401);
      await expect(shareClient.open('x'.repeat(43), null)).rejects.toBeInstanceOf(ShareError);
      const song = await shareClient.open(MOCK_SHARE_SONG, null);
      expect(song.items[0]).toMatchObject({ media: 'audio', kind: 'music', lyrics: expect.stringContaining('flour dust') });
      expect((await shareClient.open(MOCK_SHARE_SET, null)).items.length).toBeGreaterThan(3);
    } finally {
      mockState.user = user;
    }
    expect((await sharesApi.list({ target_type: 'job', target_id: 'img_mockpicture01' })).shares[0]).toMatchObject({ views: 1 });
    expect(await sharesApi.revoke(made.share.id)).toMatchObject({ state: 'revoked' });
    mockState.user = null;
    await expect(shareClient.open(made.token, null)).rejects.toMatchObject({ problem: 'not_found' });
    mockState.user = user;
    await expect(sharesApi.update(made.share.id, { enabled: true })).rejects.toMatchObject({ status: 409 });

    sharesMock.enabled = false;
    await expect(sharesApi.create({ target_type: 'job', target_id: 'img_mockpicture02' })).rejects.toMatchObject({ status: 409 });
    await expect(shareClient.open(MOCK_SHARE_SONG, null)).rejects.toMatchObject({ problem: 'not_found' });
    sharesMock.enabled = true;
  });

  it('prop shop: a pack goes from a sentence to a built pack', async () => {
    expect(await propShopApi.info()).toMatchObject({ enabled: true, planner: true, problems: [] });
    expect((await propShopApi.list()).packs.map((p) => p.state).sort()).toEqual(['done', 'review']);
    const made = await propShopApi.create({ prompt: 'six props for an abandoned subway station, chunky low-poly' });
    expect(made).toMatchObject({ state: 'planning', items: [] });
    offset += 3;
    expect(await propShopApi.get(made.id)).toMatchObject({ state: 'concepts', counts: { total: 6 } });
    offset += 30;
    let pack = await propShopApi.get(made.id);
    expect(pack).toMatchObject({ state: 'review', counts: { total: 6, drawn: 6, approved: 6 }, style: { reference_state: 'ready' } });
    pack = await propShopApi.updateItem(made.id, 5, { approved: false });
    expect(pack.counts.approved).toBe(5);
    pack = await propShopApi.reroll(made.id, 0, 'a steel crate');
    expect(pack).toMatchObject({ state: 'concepts' });
    expect(pack.items[0]).toMatchObject({ description: 'a steel crate', concept: { state: 'pending', attempt: 1 } });
    await expect(propShopApi.build(made.id, {})).rejects.toMatchObject({ status: 409 });
    offset += 5;
    pack = await propShopApi.build(made.id, { preset: 'game', formats: ['fbx'] });
    expect(pack).toMatchObject({ state: 'building', settings: { formats: ['glb', 'fbx'] } });
    await expect(propShopApi.reroll(made.id, 0)).rejects.toMatchObject({ status: 409 });
    offset += 10;
    pack = await propShopApi.get(made.id);
    expect(pack.state).toBe('building');
    expect(pack.counts.built).toBeGreaterThan(0);
    expect(pack.counts.built).toBeLessThan(5);
    offset += 120;
    pack = await propShopApi.get(made.id);
    expect(pack).toMatchObject({ state: 'done', counts: { built: 5, failed: 0 } });
    expect(pack.items[0]?.build.files.map((f) => f.name)).toEqual(['models/crate.glb', 'models/crate.fbx']);
    expect(pack.items[5]?.build.state).toBe('none');
    expect((await propShopApi.download(made.id)).size).toBeGreaterThan(0);
    const night = await propShopApi.create({ prompt: 'two props', props: [{ name: 'Lamp' }, { name: 'Rug' }] });
    offset += 30;
    const waiting = await propShopApi.build(night.id, { start: 'night' });
    expect(['waiting', 'building']).toContain(waiting.state);
    expect((await propShopApi.cancel(night.id)).state).toBe('review');
    expect(await propShopApi.remove(night.id)).toMatchObject({ deleted: true });
    expect(propShopMock.packs.some((p) => p.id === night.id)).toBe(false);
  });
});
