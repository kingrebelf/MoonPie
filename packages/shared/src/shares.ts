/**
 * Share Slices (docs/SHARE-SLICES.md): a link to one result or one collection that somebody without an account can
 * open. Read-only, off until an owner turns it on (`settings.shares.enabled`), with an expiry, an optional passcode,
 * a view count and a switch that ends it at once. The link's token is the only credential: 256 random bits, stored
 * as a hash, shown once.
 */
import { z } from 'zod';

/** The page a visitor opens: `/s/<token>`. */
export const SHARE_PAGE_PREFIX = '/s/';
export const SHARE_ID_RE = /^shr_[a-z0-9]{6,40}$/;
/** A link token: 32 random bytes, base64url (43 characters). */
export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** What a visitor's item id looks like (derived from the link and the result; says nothing about either). */
export const SHARE_ITEM_RE = /^i_[a-f0-9]{20}$/;

export const SHARE_ROUTES = {
  /** Whether sharing is on, the address links use, the limits. */
  info: '/api/shares/info',
  list: '/api/shares',
  one: '/api/shares/:id',
  /** A new link for the same share; the old one stops working. */
  rotate: '/api/shares/:id/rotate',
  /** End the link for good. */
  revoke: '/api/shares/:id/revoke',
  /** The visitor's page (the web UI's `share.html`). No credential. */
  page: '/s/:token',
  /** What the page shows, as JSON. No credential but the token (and the passcode ticket). */
  view: '/api/share/:token',
  unlock: '/api/share/:token/unlock',
  /** One file of one shared item: `thumb`, `media`, `poster`, `cover`, `model` or `download`. */
  file: '/api/share/:token/items/:item/:what',
} as const;

/** The files a visitor may ask for. Nothing else of a job is reachable through a link. */
export const SHARE_FILE_KINDS = ['thumb', 'media', 'poster', 'cover', 'model', 'download'] as const;
export type ShareFileKind = (typeof SHARE_FILE_KINDS)[number];

/** Job kinds that can be shared. Voices, training runs and avatar profiles never are. */
export const SHARE_JOB_KINDS = ['image', 'cutout', '3d', 'sound', 'music', 'video'] as const;
export type ShareJobKind = (typeof SHARE_JOB_KINDS)[number];

export const SHARE_LIMITS = {
  passcodeMin: 4,
  passcodeMax: 64,
  titleMax: 120,
  /** A passcode ticket (what the page holds after the right passcode) lasts this long. */
  ticketTtlS: 6 * 3600,
  /** Wrong passcodes are counted over this window, per link. */
  passcodeWindowS: 600,
} as const;

/** `settings.shares`. Everything applies at once. */
export const SharesSettingsSchema = z
  .object({
    enabled: z.boolean().default(false).describe('Share links (`/s/...`): let people without an account open a result or a collection through a secret link. Off: no link can be made and every existing link answers 404.'),
    default_expiry_days: z.number().int().min(1).max(3650).default(7).describe('Days a new share link lasts when its maker does not choose.'),
    max_expiry_days: z.number().int().min(1).max(3650).default(90).describe('Longest life a share link may be given, in days.'),
    allow_never: z.boolean().default(true).describe('Let a share link be made without an end date ("never"). The maker must choose it on purpose; the default stays `default_expiry_days`.'),
    allow_downloads: z.boolean().default(true).describe('Let the maker of a share link offer the original file for download. Off: visitors can only look and listen on the page.'),
    max_per_owner: z.number().int().min(0).max(100_000).default(200).describe('Share links one user or key may have at a time (ended ones do not count). 0 = unlimited.'),
    max_collection_items: z.number().int().min(1).max(500).default(200).describe('Most results a shared collection shows.'),
    opens_per_min: z.number().int().min(1).max(10_000).default(30).describe('Times one address may open share pages per minute (wrong and ended links count too). More are answered 429.'),
    files_per_min: z.number().int().min(1).max(100_000).default(600).describe('Files (pictures, audio, video, models) one address may fetch through share links per minute.'),
    passcode_tries: z.number().int().min(1).max(1000).default(8).describe('Wrong passcodes a share link accepts in 10 minutes, from all addresses together, before it refuses every try until the 10 minutes pass.'),
  })
  .prefault({});
export type SharesSettings = z.infer<typeof SharesSettingsSchema>;

const expiry = z.number().int().min(1).max(3650).nullable().describe('Days from now until the link ends; null = never (when the server allows it).');
const passcode = z.string().min(SHARE_LIMITS.passcodeMin).max(SHARE_LIMITS.passcodeMax);

export const ShareCreateSchema = z.object({
  target_type: z.enum(['job', 'collection']),
  target_id: z.string().min(1).max(80),
  /** Omitted: `settings.shares.default_expiry_days`. */
  expires_in_days: expiry.optional(),
  passcode: passcode.nullable().optional(),
  allow_download: z.boolean().optional(),
  title: z.string().max(SHARE_LIMITS.titleMax).optional(),
});
export type ShareCreate = z.infer<typeof ShareCreateSchema>;

export const ShareUpdateSchema = z.object({
  expires_in_days: expiry.optional(),
  /** A new passcode, or null to remove it. */
  passcode: passcode.nullable().optional(),
  allow_download: z.boolean().optional(),
  /** Pause (false) or resume (true) a link without ending it. */
  enabled: z.boolean().optional(),
  title: z.string().max(SHARE_LIMITS.titleMax).optional(),
});
export type ShareUpdate = z.infer<typeof ShareUpdateSchema>;

export const ShareUnlockSchema = z.object({ passcode: z.string().min(1).max(200) });

export type ShareState = 'active' | 'paused' | 'expired' | 'revoked' | 'unavailable';

/** A share as its maker sees it. The link itself is not in here: it is shown once, when made or rotated. */
export interface Share {
  id: string;
  object: 'share';
  target_type: 'job' | 'collection';
  target_id: string;
  /** The kind of a shared result (`image`, `music`, ...); null for a collection or when the result is gone. */
  target_kind: string | null;
  title: string;
  /** The last four characters of the link, to tell links apart. */
  hint: string;
  state: ShareState;
  enabled: boolean;
  has_passcode: boolean;
  allow_download: boolean;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  views: number;
  last_viewed_at: number | null;
  /** Shown in the share dialog when the result's licence limits what the visitor may do with it. */
  licence_note: string | null;
  /** `user:<id>` or `key:<id>`; with `owner_label` on an admin's listing of everyone's links. */
  owner: string;
  owner_label?: string | null;
}

/** The answer to making or rotating a link: the only time the link is shown. */
export interface ShareCreated {
  share: Share;
  token: string;
  /** The whole address when the server knows its public URL; otherwise the path (`/s/<token>`). */
  url: string;
  path: string;
}

export interface SharesInfo {
  enabled: boolean;
  /** The public address links are built on (first of `settings.network.public_urls`), or null. */
  base_url: string | null;
  default_expiry_days: number;
  max_expiry_days: number;
  allow_never: boolean;
  allow_downloads: boolean;
  max_per_owner: number;
  /** Whether the caller may turn sharing on (an owner or an admin key). */
  can_enable: boolean;
  kinds: readonly string[];
}

export type ShareMedia = 'image' | 'audio' | 'video' | 'model';

/** One item on the visitor's page. Ids are the page's own; nothing here names a job, a user or a prompt. */
export interface PublicShareItem {
  id: string;
  media: ShareMedia;
  kind: ShareJobKind;
  title: string;
  created_at: number;
  duration_s: number | null;
  width: number | null;
  height: number | null;
  has_thumb: boolean;
  has_cover: boolean;
  /** Songs: the lyrics, for the scrolling text. */
  lyrics: string | null;
  licence_note: string | null;
}

export interface PublicShare {
  object: 'shared';
  kind: 'job' | 'collection';
  title: string;
  expires_at: number | null;
  allow_download: boolean;
  items: PublicShareItem[];
  /** More items exist than the page shows (`settings.shares.max_collection_items`). */
  truncated: boolean;
}

/** The visitor's file address for an item: `shareFilePath(token, item, 'media', ticket)`. */
export function shareFilePath(token: string, item: string, what: ShareFileKind, ticket?: string | null): string {
  const base = `/api/share/${encodeURIComponent(token)}/items/${encodeURIComponent(item)}/${what}`;
  return ticket ? `${base}?k=${encodeURIComponent(ticket)}` : base;
}

/** What a share's state is at `now` (epoch seconds), from its stored fields. */
export function shareStateOf(share: { enabled: boolean; revoked_at: number | null; expires_at: number | null }, now: number): Exclude<ShareState, 'unavailable'> {
  if (share.revoked_at !== null) return 'revoked';
  if (share.expires_at !== null && share.expires_at <= now) return 'expired';
  return share.enabled ? 'active' : 'paused';
}

/** Personal-use notes for results whose model licence limits sharing (docs/MODELS.md). */
export function shareLicenceNote(kind: string, engine: string | null | undefined): string | null {
  if (kind === 'music' && engine === 'levo') return 'Made with LeVo 2: personal, research and education use only. Do not sell or publish it commercially.';
  if (kind === 'music') return 'Made with ACE-Step (MIT): free to share.';
  if (kind === '3d') return 'Made with TRELLIS.2, which depends on DINOv3: check its licence before selling this model.';
  return null;
}
