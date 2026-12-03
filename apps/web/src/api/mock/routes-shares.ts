/**
 * Mock share links (`/api/shares*`, `/api/share/:token*`), answering as `apps/server/src/shares/` does: links with an
 * expiry, an optional passcode, a view count and a switch; the visitor's read-only view with stand-in media. Two links
 * are seeded so the page has something to show: a song (`MOCK_SHARE_SONG`) and a collection (`MOCK_SHARE_SET`).
 */
import { SHARE_ROUTES, SHARE_JOB_KINDS, shareLicenceNote, shareStateOf } from '../types';
import type { PublicShare, PublicShareItem, Share, ShareCreated, ShareJobKind, ShareMedia, SharesInfo } from '../types';
import { makeGlb, svgArt, synthWav } from './media';
import { binary, err, json, notFound, text } from './router';
import type { Ctx, Router } from './router';
import { mockState, recordAudit } from './state';

export const MOCK_SHARE_SONG = 'FlourDustFlourDustFlourDustFlourDustFlour9t';
export const MOCK_SHARE_SET = 'SubwayPropsSubwayPropsSubwayPropsSubwayPr4Q';

interface Row extends Share {
  token: string;
  passcode: string | null;
  items: PublicShareItem[];
}

const MEDIA: Record<ShareJobKind, ShareMedia> = { image: 'image', cutout: 'image', '3d': 'model', sound: 'audio', music: 'audio', video: 'video' };
const PREFIX: Record<string, ShareJobKind> = { img: 'image', cut: 'cutout', a3d: '3d', snd: 'sound', mus: 'music', vid: 'video' };
const LYRICS = ['[verse]', 'sugar on the counter top', 'the night shift never stops', 'flour dust in the lamp light', 'falling slow like snow tonight', '[chorus]', 'oh, moon pie, rise for me', 'warm and sweet as you can be', 'flour dust and a melody', 'bake the dark away with me', '[verse]', 'ovens hum a lullaby', 'window glowing in the sky', 'every tray a little moon', 'morning will be here too soon'].join('\n');

/** The mock's switch and links. Exported for tests. */
export const sharesMock: { enabled: boolean; rows: Row[]; seq: number } = { enabled: true, rows: [], seq: 0 };

function item(n: number, kind: ShareJobKind, title: string, extra: Partial<PublicShareItem> = {}): PublicShareItem {
  return {
    id: `i_${n.toString(16).padStart(20, '0')}`, media: MEDIA[kind], kind, title, created_at: mockState.now() - 3600 * n, duration_s: MEDIA[kind] === 'audio' ? 160 : null,
    width: MEDIA[kind] === 'image' ? 1024 : null, height: MEDIA[kind] === 'image' ? 1024 : null, has_thumb: kind !== '3d', has_cover: kind === 'music', lyrics: null,
    licence_note: shareLicenceNote(kind, kind === 'music' ? 'ace' : null), ...extra,
  };
}

function token(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_';
  let out = '';
  for (let i = 0; i < 43; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function row(input: { token?: string; target_type: 'job' | 'collection'; target_id: string; title: string; kind: ShareJobKind | null; days: number | null; passcode?: string | null; download?: boolean; views?: number; items: PublicShareItem[] }): Row {
  sharesMock.seq += 1;
  const now = mockState.now();
  const tok = input.token ?? token();
  return {
    id: `shr_mock${String(sharesMock.seq).padStart(6, '0')}`, object: 'share', target_type: input.target_type, target_id: input.target_id, target_kind: input.kind, title: input.title,
    hint: tok.slice(-4), state: 'active', enabled: true, has_passcode: !!input.passcode, allow_download: input.download ?? false, created_at: now - 7200, updated_at: now - 7200,
    expires_at: input.days === null ? null : now + input.days * 86400, revoked_at: null, views: input.views ?? 0, last_viewed_at: input.views ? now - 7200 : null,
    licence_note: input.kind ? shareLicenceNote(input.kind, input.kind === 'music' ? 'ace' : null) : null, owner: 'user:mock', token: tok, passcode: input.passcode ?? null, items: input.items,
  };
}

function seed(): void {
  if (sharesMock.rows.length || mockState.flags.empty) return;
  sharesMock.rows.push(
    row({ token: MOCK_SHARE_SONG, target_type: 'job', target_id: 'mus_mockflourdust01', title: 'Flour Dust', kind: 'music', days: 7, download: true, views: 12, items: [item(1, 'music', 'Flour Dust', { lyrics: LYRICS })] }),
    row({
      token: MOCK_SHARE_SET, target_type: 'collection', target_id: 'col_mocksubwayprops', title: 'Props: Abandoned subway', kind: null, days: 30, views: 3,
      items: [item(2, '3d', 'Crate'), item(3, 'image', 'Station sign'), item(4, 'image', 'Vending machine'), item(5, '3d', 'Barrel'), item(6, 'image', 'Ticket gate'), item(7, 'sound', 'Platform hum')],
    }),
  );
}

const view = (r: Row): Share => {
  const { token: _t, passcode: _p, items: _i, ...share } = r;
  return { ...share, state: shareStateOf(r, mockState.now()) };
};
const created = (r: Row): ShareCreated => ({ share: view(r), token: r.token, url: `https://moonpie.example/s/${r.token}`, path: `/s/${r.token}` });

export function registerShares(router: Router): void {
  const info = (): SharesInfo => ({ enabled: sharesMock.enabled, base_url: 'https://moonpie.example', default_expiry_days: 7, max_expiry_days: 90, allow_never: true, allow_downloads: true, max_per_owner: 200, can_enable: mockState.user?.role === 'owner', kinds: SHARE_JOB_KINDS });
  const find = (ctx: Ctx): Row | Response => sharesMock.rows.find((r) => r.id === ctx.params['id']) ?? notFound('Unknown share link');
  const expires = (days: unknown): number | null | Response => {
    if (days === null) return null;
    const n = days === undefined ? 7 : Number(days);
    if (!Number.isInteger(n) || n < 1) return err(400, 'invalid_request', 'expires_in_days: a whole number of days, or null');
    if (n > 90) return err(422, 'invalid_request', 'A link may last at most 90 days on this server');
    return mockState.now() + n * 86400;
  };

  router.get(SHARE_ROUTES.info, () => json(info()));
  router.get(SHARE_ROUTES.list, ({ query }) => {
    seed();
    const type = query.get('target_type');
    const id = query.get('target_id');
    return json({ shares: sharesMock.rows.filter((r) => (!type || r.target_type === type) && (!id || r.target_id === id)).sort((a, b) => b.created_at - a.created_at).map(view) });
  });
  router.post(SHARE_ROUTES.list, ({ body }) => {
    seed();
    if (!sharesMock.enabled) return err(409, 'conflict', 'Sharing is switched off on this server. An owner can turn it on in Settings → Security (Share links).');
    const type = body['target_type'] === 'collection' ? 'collection' : 'job';
    const id = String(body['target_id'] ?? '');
    if (!id) return err(400, 'invalid_request', 'target_id is required');
    const passcode = typeof body['passcode'] === 'string' ? body['passcode'] : null;
    if (passcode !== null && passcode.length < 4) return err(400, 'invalid_request', 'passcode: at least 4 characters');
    const end = expires(body['expires_in_days']);
    if (end instanceof Response) return end;
    const kind = type === 'job' ? (PREFIX[id.slice(0, 3)] ?? 'image') : null;
    const title = typeof body['title'] === 'string' && body['title'] ? body['title'] : type === 'collection' ? 'Collection' : 'Shared result';
    const items = kind ? [item(100 + sharesMock.seq, kind, title, kind === 'music' ? { lyrics: LYRICS } : {})] : [item(200 + sharesMock.seq, 'image', 'Picture one'), item(300 + sharesMock.seq, 'image', 'Picture two'), item(400 + sharesMock.seq, 'music', 'A song', { lyrics: LYRICS })];
    const made = row({ target_type: type, target_id: id, title, kind, days: 1, passcode, download: body['allow_download'] === true, items });
    made.expires_at = end;
    made.created_at = made.updated_at = mockState.now();
    sharesMock.rows.push(made);
    recordAudit('share.create', made.id, { target_type: type, target: id, has_passcode: !!passcode });
    return json(created(made), 201);
  });
  router.get(SHARE_ROUTES.one, (ctx) => {
    const r = find(ctx);
    return r instanceof Response ? r : json(view(r));
  });
  router.patch(SHARE_ROUTES.one, (ctx) => {
    const r = find(ctx);
    if (r instanceof Response) return r;
    if (r.revoked_at !== null) return err(409, 'conflict', 'This link was switched off for good. Make a new one.');
    const b = ctx.body;
    if ('expires_in_days' in b) {
      const end = expires(b['expires_in_days']);
      if (end instanceof Response) return end;
      r.expires_at = end;
    }
    if ('passcode' in b) {
      r.passcode = typeof b['passcode'] === 'string' ? b['passcode'] : null;
      r.has_passcode = r.passcode !== null;
    }
    if (typeof b['allow_download'] === 'boolean') r.allow_download = b['allow_download'];
    if (typeof b['enabled'] === 'boolean') r.enabled = b['enabled'];
    if (typeof b['title'] === 'string' && b['title']) r.title = b['title'];
    r.updated_at = mockState.now();
    recordAudit('share.update', r.id, { fields: Object.keys(b).filter((k) => k !== 'passcode') });
    return json(view(r));
  });
  router.delete(SHARE_ROUTES.one, (ctx) => {
    const r = find(ctx);
    if (r instanceof Response) return r;
    sharesMock.rows = sharesMock.rows.filter((x) => x !== r);
    recordAudit('share.delete', r.id);
    return json({ id: r.id, deleted: true });
  });
  router.post(SHARE_ROUTES.rotate, (ctx) => {
    const r = find(ctx);
    if (r instanceof Response) return r;
    if (r.revoked_at !== null) return err(409, 'conflict', 'This link was switched off for good. Make a new one.');
    r.token = token();
    r.hint = r.token.slice(-4);
    recordAudit('share.rotate', r.id);
    return json(created(r));
  });
  router.post(SHARE_ROUTES.revoke, (ctx) => {
    const r = find(ctx);
    if (r instanceof Response) return r;
    r.enabled = false;
    r.revoked_at ??= mockState.now();
    recordAudit('share.revoke', r.id, { views: r.views });
    return json(view(r));
  });

  // ---- the visitor's side (no sign-in: see RULES in index.ts) ----
  const gone = (): Response => err(404, 'not_found', 'This link does not exist or has ended');
  const live = (ctx: Ctx): Row | Response => {
    seed();
    const r = sharesMock.rows.find((x) => x.token === ctx.params['token']);
    if (!sharesMock.enabled || !r || shareStateOf(r, mockState.now()) !== 'active') return gone();
    if (r.passcode !== null && ctx.query.get('k') !== `mock.${r.id}`) return json({ error: { code: 'unauthorized', message: 'This link needs a passcode' }, passcode_required: true }, 401);
    return r;
  };
  router.get(SHARE_ROUTES.view, (ctx) => {
    const r = live(ctx);
    if (r instanceof Response) return r;
    r.views += 1;
    r.last_viewed_at = mockState.now();
    recordAudit('share.open', r.id, { items: r.items.length }, true, 'anonymous');
    const out: PublicShare = { object: 'shared', kind: r.target_type, title: r.title, expires_at: r.expires_at, allow_download: r.allow_download, items: r.items, truncated: false };
    return json(out);
  });
  router.post(SHARE_ROUTES.unlock, (ctx) => {
    seed();
    const r = sharesMock.rows.find((x) => x.token === ctx.params['token']);
    if (!sharesMock.enabled || !r || shareStateOf(r, mockState.now()) !== 'active') return gone();
    if (r.passcode !== null && ctx.body['passcode'] !== r.passcode) {
      recordAudit('share.passcode_failed', r.id, {}, false, 'anonymous');
      return json({ error: { code: 'unauthorized', message: 'Wrong passcode' }, passcode_required: true }, 401);
    }
    return json({ ticket: r.passcode === null ? '' : `mock.${r.id}`, expires_in: 21600 });
  });
  router.get(SHARE_ROUTES.file, (ctx) => {
    const r = live(ctx);
    if (r instanceof Response) return r;
    const it = r.items.find((x) => x.id === ctx.params['item']);
    const what = ctx.params['what'];
    if (!it) return gone();
    const seedOf = parseInt(it.id.slice(2), 16) || 1;
    const picture = (w: number, h: number): Response => text(svgArt(it.title, seedOf, w, h, { transparent: it.kind === 'cutout' }), 'image/svg+xml');
    if (what === 'thumb' || what === 'cover' || what === 'poster') return it.has_thumb || it.has_cover ? picture(512, 512) : gone();
    if (what === 'model') return it.media === 'model' ? binary(makeGlb(seedOf).bytes, 'model/gltf-binary') : gone();
    if (what === 'download' && !r.allow_download) return gone();
    if (what === 'media' || what === 'download') {
      if (it.media === 'image') return picture(1024, 1024);
      if (it.media === 'audio') return binary(synthWav(seedOf, 12, 'sfx').bytes, 'audio/wav');
      if (it.media === 'model' && what === 'download') return binary(makeGlb(seedOf).bytes, 'model/gltf-binary');
    }
    return gone();
  });
}
