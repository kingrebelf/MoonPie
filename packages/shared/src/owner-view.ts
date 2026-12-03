/**
 * "Only mine" or "Everyone" on the pages that list generations (docs/API.md, "Whose jobs a list shows").
 *
 * The list routes (`GET /v1/jobs`, `/v1/images`, `/v1/library`, `/v1/library/summary`, `/v1/avatars/videos` and
 * the admin job queue) take `owner=me|all`. `me` is the caller's own account: what it made signed in, with the API
 * keys it made, and, for the owner account, the work no account stands behind (imports, the server's own jobs).
 * `all` is every account's work, and only the owner and admins get it; for anyone else it reads as `me`. A signed-in
 * browser or desktop session that names neither gets `me`; an API key that names neither keeps the old answer (an
 * admin key: everyone; any other key: its own jobs).
 */
export const OWNER_VIEWS = ['me', 'all'] as const;
export type OwnerView = (typeof OWNER_VIEWS)[number];

export function isOwnerView(value: unknown): value is OwnerView {
  return value === 'me' || value === 'all';
}

/** What a list answer says about the filter it used (extra fields; older clients ignore them). */
export interface OwnerViewInfo {
  /** The filter the server applied. */
  owner: OwnerView;
  /** Whether the caller may ask for `owner=all` (the owner and admins). */
  can_see_all: boolean;
}

/** The pages that keep their own choice (the web and desktop remember one per page, per account). */
export const OWNER_VIEW_PAGES = ['images', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'library', 'queue'] as const;
export type OwnerViewPage = (typeof OWNER_VIEW_PAGES)[number] | (string & {});

/** The key of the per-account preferences (`/api/auth/preferences`) that holds each page's choice. */
export const OWNER_VIEW_PREFERENCE = 'owner_view';

/** One page's remembered choice from the preferences object; `me` when nothing (valid) is stored. */
export function ownerViewFromPreferences(preferences: unknown, page: string): OwnerView {
  if (!preferences || typeof preferences !== 'object') return 'me';
  const map = (preferences as Record<string, unknown>)[OWNER_VIEW_PREFERENCE];
  if (!map || typeof map !== 'object') return 'me';
  const value = (map as Record<string, unknown>)[page];
  return isOwnerView(value) ? value : 'me';
}

/** The preferences object with one page's choice changed (other keys and pages are kept). */
export function withOwnerView(preferences: Record<string, unknown>, page: string, view: OwnerView): Record<string, unknown> {
  const current = preferences[OWNER_VIEW_PREFERENCE];
  const map = current && typeof current === 'object' && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
  return { ...preferences, [OWNER_VIEW_PREFERENCE]: { ...map, [page]: view } };
}
