import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  SHARE_FILE_KINDS, SHARE_ITEM_RE, SHARE_JOB_KINDS, SHARE_LIMITS, SHARE_PAGE_PREFIX, SHARE_TOKEN_RE, ShareCreateSchema, ShareUnlockSchema, ShareUpdateSchema,
  shareLicenceNote, shareStateOf, type PublicShare, type PublicShareItem, type Share, type ShareCreated, type ShareFileKind, type ShareJobKind, type ShareMedia,
  type SharesInfo, type SharesSettings,
} from '@moonpie/shared';
import { isAdmin, principalActor, principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { KIND_SCOPE, type Api } from '../generators/api.js';
import { sendFile } from '../generators/files.js';
import type { JobRecord } from '../generators/jobs.js';
import { ApiError, notFound } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';
import { SlidingWindowLimiter } from '../ratelimit/limiter.js';
import { rateSubject } from '../util/cidr.js';
import { hashPassword, randomId, randomToken, sha256Hex, verifyPassword } from '../util/crypto.js';
import { nowS } from '../util/misc.js';
import type { ShareRow, ShareStore } from './store.js';

const COLLECTION_ID = /^col_[A-Za-z0-9]{8,40}$/;
const JOB_ID = /^[a-z0-9]{3}_[A-Za-z0-9]{8,40}$/;
const MEDIA: Record<ShareJobKind, ShareMedia> = { image: 'image', cutout: 'image', '3d': 'model', sound: 'audio', music: 'audio', video: 'video' };
const KIND_WORD: Record<ShareJobKind, string> = { image: 'Picture', cutout: 'Cut-out', '3d': '3D model', sound: 'Sound', music: 'Song', video: 'Video' };
const DAY_S = 86400;

/** One answer for every link that does not work, whatever the reason: a visitor learns nothing from it. */
const gone = (): ApiError => new ApiError(404, 'not_found', 'This link does not exist or has ended');

export interface ShareServiceOptions {
  ctx: AppContext;
  store: ShareStore;
  /** The generators' API (job lookups and file answers); null when the generators are not running. */
  api: () => Api | null;
  /** Test hook: the clock, in epoch seconds. */
  now?: () => number;
}

interface Resolved {
  row: ShareRow;
  owner: Principal;
  /** The items a visitor may see, with the job behind each. */
  items: { id: string; record: JobRecord }[];
  truncated: boolean;
}

/**
 * Share Slices (docs/SHARE-SLICES.md): links to one result or one collection for people without an account.
 *
 * Everything a visitor can reach goes through `open` and `file` here, and both go through `resolve`: the feature
 * switch, the per-address rate limit, the token (looked up by its hash), the link's own state, its owner (who must
 * still exist and still be allowed to see the target), and the passcode ticket. A visitor never gets a principal: the
 * files are read as the link's owner, and only the fixed set of files in `file` is ever served.
 */
export class ShareService {
  private readonly opens = new SlidingWindowLimiter(60_000, 50_000);
  private readonly files = new SlidingWindowLimiter(60_000, 50_000);
  /** Wrong passcodes per share (epoch seconds), newest last. */
  private readonly wrong = new Map<string, number[]>();
  /** Signs passcode tickets. Made at start: a restart ends every ticket, and the visitor types the passcode again. */
  private readonly ticketKey = randomBytes(32);
  private pruneTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: ShareServiceOptions) {}

  private get ctx(): AppContext {
    return this.options.ctx;
  }

  private get store(): ShareStore {
    return this.options.store;
  }

  private now(): number {
    return this.options.now?.() ?? nowS();
  }

  settings(): SharesSettings {
    return this.ctx.config.settings.shares;
  }

  start(): void {
    this.pruneTimer = setInterval(() => {
      this.opens.prune();
      this.files.prune();
      const cutoff = this.now() - SHARE_LIMITS.passcodeWindowS;
      for (const [id, times] of this.wrong) if ((times[times.length - 1] ?? 0) < cutoff) this.wrong.delete(id);
    }, 120_000);
    this.pruneTimer.unref();
  }

  stop(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = null;
  }

  // ---- the owner's side -----------------------------------------------------------------------------------

  private api(): Api {
    const api = this.options.api();
    if (!api) throw new ApiError(503, 'model_unavailable', 'The generators are not running on this server');
    return api;
  }

  private baseUrl(): string | null {
    for (const url of this.ctx.config.settings.network.public_urls) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.origin;
      } catch {
        // Not an address: skip it.
      }
    }
    return null;
  }

  info(principal: Principal): SharesInfo {
    const s = this.settings();
    return {
      enabled: s.enabled,
      base_url: this.baseUrl(),
      default_expiry_days: Math.min(s.default_expiry_days, s.max_expiry_days),
      max_expiry_days: s.max_expiry_days,
      allow_never: s.allow_never,
      allow_downloads: s.allow_downloads,
      max_per_owner: s.max_per_owner,
      can_enable: isAdmin(principal),
      kinds: SHARE_JOB_KINDS,
    };
  }

  /** A job its owner may share: theirs (or any, for an admin), finished, a library item of a shareable kind. */
  private shareableJob(principal: Principal, id: string): JobRecord {
    const api = this.api();
    const record = JOB_ID.test(id) ? api.jobs.get(id) : null;
    if (!record || !api.jobs.visible(principal, record) || !principalAllows(principal, KIND_SCOPE[record.kind])) throw notFound('Unknown result');
    if (!this.shareable(record)) throw new ApiError(422, 'invalid_request', 'Only a finished picture, 3D model, sound, song or video can be shared');
    return record;
  }

  private shareable(record: JobRecord): boolean {
    return (SHARE_JOB_KINDS as readonly string[]).includes(record.kind) && record.state === 'succeeded' && record.params.meta.hidden !== true && !record.incognito && !this.api().jobs.isIncognito(record.id);
  }

  private collectionRow(owner: string, id: string): { id: string; name: string } | null {
    if (!COLLECTION_ID.test(id)) return null;
    return this.ctx.db.get<{ id: string; name: string }>('SELECT id, name FROM media_collections WHERE id = ? AND owner = ?', id, owner) ?? null;
  }

  private titleOf(record: JobRecord): string {
    const name = record.params.meta.name;
    return typeof name === 'string' && name.trim() ? name.trim().slice(0, SHARE_LIMITS.titleMax) : KIND_WORD[record.kind as ShareJobKind] ?? 'Result';
  }

  private expiry(days: number | null | undefined): number | null {
    const s = this.settings();
    if (days === null) {
      if (!s.allow_never) throw new ApiError(422, 'invalid_request', `A link needs an end date on this server (at most ${s.max_expiry_days} days)`);
      return null;
    }
    const wanted = days ?? Math.min(s.default_expiry_days, s.max_expiry_days);
    if (wanted > s.max_expiry_days) throw new ApiError(422, 'invalid_request', `A link may last at most ${s.max_expiry_days} days on this server`);
    return this.now() + wanted * DAY_S;
  }

  private requireEnabled(): void {
    if (!this.settings().enabled) throw new ApiError(409, 'conflict', 'Sharing is switched off on this server. An owner can turn it on in Settings → Security (Share links).');
  }

  private newToken(): { token: string; hash: string; hint: string } {
    const token = randomToken(32);
    return { token, hash: sha256Hex(token), hint: token.slice(-4) };
  }

  private created(row: ShareRow, token: string): ShareCreated {
    const path = `${SHARE_PAGE_PREFIX}${token}`;
    const base = this.baseUrl();
    return { share: this.toApi(row), token, url: base ? `${base}${path}` : path, path };
  }

  async create(principal: Principal, input: unknown): Promise<ShareCreated> {
    this.requireEnabled();
    const body = ShareCreateSchema.parse(input ?? {});
    // A key that only works from certain addresses must not hand its results to visitors from anywhere.
    if (principal.kind === 'key' && (principal.key.ip_allow?.length ?? 0) > 0) throw new ApiError(403, 'forbidden', 'This API key only works from certain addresses (ip_allow), so it cannot make share links. Sign in, or use a key without an address list.');
    const s = this.settings();
    const owner = principalActor(principal);
    let title = body.title?.trim() ?? '';
    if (body.target_type === 'job') {
      const record = this.shareableJob(principal, body.target_id);
      title ||= this.titleOf(record);
    } else {
      const collection = this.collectionRow(owner, body.target_id);
      if (!collection) throw notFound('Unknown collection');
      title ||= collection.name;
    }
    const now = this.now();
    if (s.max_per_owner > 0 && this.store.countLive(owner, now) >= s.max_per_owner) {
      throw new ApiError(409, 'conflict', `You have ${s.max_per_owner} share links, the most one account may have here. Switch one off for good first.`);
    }
    if (body.allow_download && !s.allow_downloads) throw new ApiError(422, 'invalid_request', 'Downloads through share links are switched off on this server');
    const made = this.newToken();
    const row: ShareRow = {
      id: `shr_${randomId(16)}`,
      owner,
      key_id: principal.kind === 'key' ? principal.key.id : null,
      user_id: principal.kind === 'session' ? principal.user.id : null,
      target_type: body.target_type,
      target_id: body.target_id,
      title: title.slice(0, SHARE_LIMITS.titleMax),
      token_hash: made.hash,
      token_hint: made.hint,
      passcode_hash: body.passcode ? await hashPassword(body.passcode) : null,
      allow_download: body.allow_download === true,
      enabled: true,
      expires_at: this.expiry(body.expires_in_days),
      revoked_at: null,
      view_count: 0,
      last_viewed_at: null,
      created_at: now,
      updated_at: now,
    };
    this.store.insert(row);
    return this.created(row, made.token);
  }

  /** The caller's share, or a 404 that does not say whether somebody else's has this id. Admins reach every share. */
  require(principal: Principal, id: string): ShareRow {
    const row = this.store.get(id);
    if (!row || (row.owner !== principalActor(principal) && !isAdmin(principal))) throw notFound('Unknown share link');
    return row;
  }

  list(principal: Principal, query: { target_type?: string; target_id?: string; all?: string }): { shares: Share[] } {
    const everyone = isAdmin(principal) && (query.all === '1' || query.all === 'true');
    const target = query.target_type && query.target_id ? { type: query.target_type, id: query.target_id } : undefined;
    const rows = this.store.list(everyone ? null : principalActor(principal), target);
    return { shares: rows.map((row) => this.toApi(row, everyone)) };
  }

  async update(row: ShareRow, input: unknown): Promise<Share> {
    const body = ShareUpdateSchema.parse(input ?? {});
    if (row.revoked_at !== null) throw new ApiError(409, 'conflict', 'This link was switched off for good. Make a new one.');
    const next: ShareRow = { ...row, updated_at: this.now() };
    if (body.title !== undefined) next.title = body.title.trim().slice(0, SHARE_LIMITS.titleMax) || row.title;
    if (body.expires_in_days !== undefined) next.expires_at = this.expiry(body.expires_in_days);
    if (body.passcode !== undefined) next.passcode_hash = body.passcode === null ? null : await hashPassword(body.passcode);
    if (body.allow_download !== undefined) {
      if (body.allow_download && !this.settings().allow_downloads) throw new ApiError(422, 'invalid_request', 'Downloads through share links are switched off on this server');
      next.allow_download = body.allow_download;
    }
    if (body.enabled !== undefined) next.enabled = body.enabled;
    this.store.save(next);
    if (body.passcode !== undefined) this.wrong.delete(row.id);
    return this.toApi(next);
  }

  /** A new link for the same share: the old address stops working at once. */
  rotate(row: ShareRow): ShareCreated {
    this.requireEnabled();
    if (row.revoked_at !== null) throw new ApiError(409, 'conflict', 'This link was switched off for good. Make a new one.');
    const made = this.newToken();
    const next: ShareRow = { ...row, token_hash: made.hash, token_hint: made.hint, updated_at: this.now() };
    this.store.save(next);
    return this.created(next, made.token);
  }

  /** Switch the link off for good. It cannot be switched on again. */
  revoke(row: ShareRow): Share {
    const now = this.now();
    const next: ShareRow = { ...row, enabled: false, revoked_at: row.revoked_at ?? now, updated_at: now };
    this.store.save(next);
    return this.toApi(next);
  }

  remove(row: ShareRow): void {
    this.store.remove(row.id);
    this.wrong.delete(row.id);
  }

  toApi(row: ShareRow, withOwner = false): Share {
    const api = this.options.api();
    let kind: string | null = null;
    let engine: string | null = null;
    let present = true;
    if (row.target_type === 'job') {
      const record = api?.jobs.get(row.target_id) ?? null;
      present = record !== null && record.state === 'succeeded';
      kind = record?.kind ?? null;
      engine = typeof record?.params.public.engine === 'string' ? record.params.public.engine : null;
    } else {
      present = this.ctx.db.get('SELECT 1 AS x FROM media_collections WHERE id = ?', row.target_id) !== undefined;
    }
    const state = shareStateOf(row, this.now());
    let ownerLabel: string | null = null;
    if (withOwner) ownerLabel = row.key_id ? (this.ctx.keys.get(row.key_id)?.name ?? null) : row.user_id ? (this.ctx.users.get(row.user_id)?.username ?? null) : null;
    return {
      id: row.id,
      object: 'share',
      target_type: row.target_type,
      target_id: row.target_id,
      target_kind: kind,
      title: row.title,
      hint: row.token_hint,
      state: state === 'active' && !present ? 'unavailable' : state,
      enabled: row.enabled,
      has_passcode: row.passcode_hash !== null,
      allow_download: row.allow_download,
      created_at: row.created_at,
      updated_at: row.updated_at,
      expires_at: row.expires_at,
      revoked_at: row.revoked_at,
      views: row.view_count,
      last_viewed_at: row.last_viewed_at,
      licence_note: kind ? shareLicenceNote(kind, engine) : null,
      owner: row.owner,
      ...(withOwner ? { owner_label: ownerLabel } : {}),
    };
  }

  // ---- the visitor's side ---------------------------------------------------------------------------------

  private limit(limiter: SlidingWindowLimiter, ip: string, perMin: number): void {
    const decision = limiter.take(rateSubject(ip), perMin);
    if (!decision.allowed) throw new ApiError(429, 'rate_limited', 'Too many requests from this address; try again in a moment', { retryAfterS: decision.retryAfterS });
  }

  /** The principal a link's files are read as: its maker, looked up now. Null when the key or user is gone or off. */
  private ownerOf(row: ShareRow): Principal | null {
    if (row.key_id) {
      const key = this.ctx.keys.get(row.key_id);
      // (A key that was given an address list after it made the link ends the link: see `create`.)
      return key && this.ctx.keys.usable(key) && (key.ip_allow?.length ?? 0) === 0 ? { kind: 'key', key: this.ctx.keys.cap(key) } : null;
    }
    const user = row.user_id ? this.ctx.users.get(row.user_id) : null;
    return user && !user.disabled ? { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 } : null;
  }

  private itemId(row: ShareRow, jobId: string): string {
    return `i_${createHmac('sha256', row.token_hash).update(jobId).digest('hex').slice(0, 20)}`;
  }

  private ticketFor(row: ShareRow, expiresAt: number): string {
    const mac = createHmac('sha256', this.ticketKey).update(`${row.id}\n${row.token_hash}\n${row.passcode_hash ?? ''}\n${expiresAt}`).digest('base64url');
    return `${expiresAt.toString(36)}.${mac}`;
  }

  private ticketValid(row: ShareRow, ticket: string | undefined): boolean {
    if (!ticket || ticket.length > 120) return false;
    const [exp] = ticket.split('.');
    const expiresAt = parseInt(exp ?? '', 36);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) return false;
    const expected = Buffer.from(this.ticketFor(row, expiresAt));
    const given = Buffer.from(ticket);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  /** The row behind a token when the link works right now; throws the one "does not exist" answer otherwise. */
  private live(token: string): ShareRow {
    if (!SHARE_TOKEN_RE.test(token)) throw gone();
    const row = this.store.byTokenHash(sha256Hex(token));
    if (!row || shareStateOf(row, this.now()) !== 'active') throw gone();
    return row;
  }

  private resolve(token: string, ticket: string | undefined, ip: string, what: 'open' | 'file'): Resolved {
    const s = this.settings();
    if (!s.enabled) throw gone();
    this.limit(what === 'open' ? this.opens : this.files, ip, what === 'open' ? s.opens_per_min : s.files_per_min);
    const row = this.live(token);
    const owner = this.ownerOf(row);
    const api = this.options.api();
    if (!owner || !api) throw gone();
    if (row.passcode_hash !== null && !this.ticketValid(row, ticket)) {
      throw new ApiError(401, 'unauthorized', 'This link needs a passcode', { extra: { passcode_required: true } });
    }
    const visible = (record: JobRecord | null): record is JobRecord =>
      record !== null && api.jobs.visible(owner, record) && principalAllows(owner, KIND_SCOPE[record.kind]) && this.shareable(record);
    let records: JobRecord[] = [];
    let truncated = false;
    if (row.target_type === 'job') {
      const record = api.jobs.get(row.target_id);
      if (!visible(record)) throw gone();
      records = [record];
    } else {
      if (!this.collectionRow(row.owner, row.target_id)) throw gone();
      const ids = this.ctx.db.all<{ job_id: string }>('SELECT job_id FROM media_collection_items WHERE collection_id = ? ORDER BY added_at DESC, job_id LIMIT ?', row.target_id, s.max_collection_items + 1);
      truncated = ids.length > s.max_collection_items;
      records = ids.slice(0, s.max_collection_items).map((entry) => api.jobs.get(entry.job_id)).filter(visible);
    }
    return { row, owner, items: records.map((record) => ({ id: this.itemId(row, record.id), record })), truncated };
  }

  private publicItem(id: string, record: JobRecord, api: Api): PublicShareItem {
    const kind = record.kind as ShareJobKind;
    const result = record.params.result;
    const pub = record.params.public;
    const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    return {
      id,
      media: MEDIA[kind],
      kind,
      title: this.titleOf(record),
      created_at: record.createdAt,
      duration_s: number(result.duration) ?? number(pub.seconds),
      width: number(result.width) ?? number(pub.width),
      height: number(result.height) ?? number(pub.height),
      has_thumb: MEDIA[kind] !== 'audio' && api.hasThumb(record),
      has_cover: kind === 'music' && api.covers !== null && api.covers.view(record) !== null,
      lyrics: kind === 'music' && typeof pub.lyrics === 'string' && pub.lyrics.trim() ? pub.lyrics.slice(0, 20_000) : null,
      licence_note: shareLicenceNote(kind, typeof pub.engine === 'string' ? pub.engine : null),
    };
  }

  /** `GET /api/share/:token`: what the page shows. Counts as one view. */
  open(token: string, ticket: string | undefined, ip: string): PublicShare {
    const resolved = this.resolve(token, ticket, ip, 'open');
    const api = this.api();
    const { row } = resolved;
    this.store.viewed(row.id, this.now());
    this.audit('share.open', row, ip, true, { items: resolved.items.length });
    return {
      object: 'shared',
      kind: row.target_type,
      title: row.title,
      expires_at: row.expires_at,
      allow_download: row.allow_download && this.settings().allow_downloads,
      items: resolved.items.map((item) => this.publicItem(item.id, item.record, api)),
      truncated: resolved.truncated,
    };
  }

  /** `POST /api/share/:token/unlock`: the passcode for a ticket the page sends with every later request. */
  async unlock(token: string, input: unknown, ip: string): Promise<{ ticket: string; expires_in: number }> {
    const s = this.settings();
    if (!s.enabled) throw gone();
    this.limit(this.opens, ip, s.opens_per_min);
    const row = this.live(token);
    if (!this.ownerOf(row)) throw gone();
    const body = ShareUnlockSchema.safeParse(input ?? {});
    if (!body.success) throw new ApiError(400, 'invalid_request', 'passcode is required');
    if (row.passcode_hash === null) return { ticket: '', expires_in: 0 };
    const now = this.now();
    const recent = (this.wrong.get(row.id) ?? []).filter((time) => time > now - SHARE_LIMITS.passcodeWindowS);
    if (recent.length >= s.passcode_tries) {
      const wait = Math.max(1, Math.ceil((recent[0] as number) + SHARE_LIMITS.passcodeWindowS - now));
      throw new ApiError(429, 'locked_out', 'Too many wrong passcodes for this link; try again later', { retryAfterS: wait });
    }
    if (!(await verifyPassword(body.data.passcode, row.passcode_hash))) {
      recent.push(now);
      this.wrong.set(row.id, recent);
      this.audit('share.passcode_failed', row, ip, false, { tries: recent.length });
      throw new ApiError(401, 'unauthorized', 'Wrong passcode', { extra: { passcode_required: true } });
    }
    return { ticket: this.ticketFor(row, Math.floor(now) + SHARE_LIMITS.ticketTtlS), expires_in: SHARE_LIMITS.ticketTtlS };
  }

  /**
   * `GET /api/share/:token/items/:item/:what`: one file of one shared item, read as the link's owner by the same
   * handlers the signed-in routes use (so ranges, media types and derived files behave the same). Nothing a visitor
   * sends reaches those handlers but the `Range` header.
   */
  async file(rc: RouteContext, token: string, itemId: string, what: string, ticket: string | undefined): Promise<void> {
    if (!(SHARE_FILE_KINDS as readonly string[]).includes(what) || !SHARE_ITEM_RE.test(itemId)) throw gone();
    const resolved = this.resolve(token, ticket, rc.client.ip, 'file');
    const item = resolved.items.find((entry) => entry.id === itemId);
    if (!item) throw gone();
    const api = this.api();
    const { record } = item;
    const kind = record.kind as ShareJobKind;
    const download = what === 'download';
    if (download) {
      if (!resolved.row.allow_download || !this.settings().allow_downloads) throw gone();
      this.audit('share.download', resolved.row, rc.client.ip, true, { kind });
    }
    const as = (query: Record<string, string>): RouteContext => this.asOwner(rc, resolved.owner, record.id, query);
    const media = MEDIA[kind];
    const original = (): void => {
      const file = api.jobs.file(record, 'image.png');
      if (!file) throw gone();
      sendFile(rc, file, { mime: 'image/png', inline: true, cacheControl: 'private, max-age=3600' });
    };
    switch (what as ShareFileKind) {
      case 'thumb':
        if (media === 'audio' || !api.hasThumb(record)) throw gone();
        // No small copy yet and making one would wake the image model: the picture itself is served instead.
        if (media === 'image' && !this.cheap(api, record, 'image', 'thumb')) return original();
        return api.thumb(as({}), resolved.owner);
      case 'poster':
        if (kind !== 'video') throw gone();
        return api.videoPoster(as({}), resolved.owner);
      case 'cover': {
        if (kind !== 'music' || !api.covers) throw gone();
        const picture = await api.covers.picture(record, null, 768);
        return sendFile(rc, picture.path, { mime: picture.mime, inline: true, cacheControl: 'private, max-age=3600' });
      }
      case 'model':
        if (media !== 'model') throw gone();
        return this.glb(api, as({}), resolved.owner, record);
      case 'media':
      case 'download': {
        if (media === 'image') {
          const small = !download && this.cheap(api, record, 'image', 'convert-webp-90-null-null');
          return api.imageFileRoute(as(small ? { format: 'webp', quality: '90' } : { format: 'png', ...(download ? { download: '1' } : {}) }), resolved.owner);
        }
        if (media === 'audio') {
          // An MP3 when the CPU audio worker can make one; else the WAV master as it is.
          const format = this.cheap(api, record, api.pool.hasGenerator('sound-post') ? 'sound-post' : 'sound') ? 'mp3' : 'wav';
          return api.soundAudio(as({ format, ...(download ? { download: '1' } : {}) }), resolved.owner);
        }
        if (media === 'video') return api.videoFile(as(download ? { download: '1' } : {}), resolved.owner);
        if (download) return this.glb(api, as({}), resolved.owner, record);
        throw gone();
      }
    }
  }

  /**
   * Whether a derived file (a thumbnail, an MP3, a GLB) can be had without waking a GPU model for a visitor: it was
   * made before, its worker runs on the CPU only, or a process of its worker is up already and takes CPU work.
   */
  private cheap(api: Api, record: JobRecord, model: string, cacheKey?: string): boolean {
    if (cacheKey && api.jobs.derived(record.id, cacheKey)?.state === 'succeeded') return true;
    if (!api.pool.hasGenerator(model)) return false;
    return api.pool.model(model)?.gpusPerReplica === 0 || api.pool.cpuWorker(model) !== null;
  }

  /** The model as a GLB, made by the CPU workbench worker (cached after the first time). */
  private glb(api: Api, rc: RouteContext, owner: Principal, record: JobRecord): Promise<void> {
    if (!this.cheap(api, record, '3d-post', 'glb-default')) throw new ApiError(503, 'model_unavailable', 'The 3D viewer is not available on this server right now', { retryAfterS: 60 });
    return api.assetGlb(rc, owner);
  }

  /**
   * The request the generators' handlers see: the job id as the only path parameter, a query made here, the visitor's
   * `Range` header and nothing else of theirs. Derived files (a thumbnail, an MP3) are made in the `batch` class.
   */
  private asOwner(rc: RouteContext, owner: Principal, jobId: string, query: Record<string, string>): RouteContext {
    const headers: Record<string, string> = { 'x-moonpie-priority': 'batch' };
    if (typeof rc.req.headers.range === 'string') headers.range = rc.req.headers.range;
    const req = Object.create(rc.req, { params: { value: { id: jobId } }, query: { value: query }, headers: { value: headers }, body: { value: undefined } }) as FastifyRequest;
    return { ...rc, req, principal: owner, incognito: null };
  }

  private audit(action: string, row: ShareRow, ip: string | null, ok: boolean, detail: Record<string, unknown>): void {
    try {
      this.ctx.audit.record({ action, actor: null, target: row.id, ip, ok, detail: { ...detail, target_type: row.target_type } });
    } catch {
      // The audit log is closed (shutdown); the answer itself went out.
    }
  }
}
