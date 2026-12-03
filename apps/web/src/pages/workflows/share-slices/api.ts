/** Share Slices (`/api/shares*`, docs/SHARE-SLICES.md): the signed-in side. The visitor's page has its own tiny client. */
import { SHARE_ROUTES, path, request } from '../../../api';
import type { Share, ShareCreate, ShareCreated, ShareUpdate, SharesInfo } from '../../../api';

export const sharesApi = {
  info: (signal?: AbortSignal) => request<SharesInfo>('GET', SHARE_ROUTES.info, { signal }),
  list: (query: { target_type?: string; target_id?: string; all?: boolean } = {}, signal?: AbortSignal) =>
    request<{ shares: Share[] }>('GET', SHARE_ROUTES.list, { signal, query: { target_type: query.target_type, target_id: query.target_id, all: query.all ? '1' : undefined } }),
  create: (body: ShareCreate) => request<ShareCreated>('POST', SHARE_ROUTES.list, { body }),
  update: (id: string, body: ShareUpdate) => request<Share>('PATCH', path(SHARE_ROUTES.one, { id }), { body }),
  rotate: (id: string) => request<ShareCreated>('POST', path(SHARE_ROUTES.rotate, { id }), { body: {} }),
  revoke: (id: string) => request<Share>('POST', path(SHARE_ROUTES.revoke, { id }), { body: {} }),
  remove: (id: string) => request<{ id: string; deleted: true }>('DELETE', path(SHARE_ROUTES.one, { id })),
};

/** The whole address of a link: the server's public URL when it knows one, else this page's origin. */
export function shareAddress(created: Pick<ShareCreated, 'url' | 'path'>): string {
  return /^https?:\/\//.test(created.url) ? created.url : `${window.location.origin}${created.path}`;
}

export const EXPIRY_CHOICES = [1, 7, 30] as const;

/** The expiry choices a server offers: 1, 7 and 30 days where its maximum allows, and "never" where it is allowed. */
export function expiryChoices(info: Pick<SharesInfo, 'max_expiry_days' | 'allow_never' | 'default_expiry_days'>): { value: string; label: string; days: number | null }[] {
  const days = [...new Set<number>([...EXPIRY_CHOICES.filter((d) => d <= info.max_expiry_days), info.default_expiry_days])].sort((a, b) => a - b);
  const out: { value: string; label: string; days: number | null }[] = days.map((d) => ({ value: String(d), label: d === 1 ? '1 day' : `${d} days`, days: d }));
  if (info.allow_never) out.push({ value: 'never', label: 'Never', days: null });
  return out;
}

const STATE_WORDS: Record<Share['state'], { label: string; tone: 'ok' | 'warn' | 'neutral' | 'danger' }> = {
  active: { label: 'On', tone: 'ok' },
  paused: { label: 'Paused', tone: 'warn' },
  expired: { label: 'Ended', tone: 'neutral' },
  revoked: { label: 'Switched off', tone: 'neutral' },
  unavailable: { label: 'Result is gone', tone: 'danger' },
};
export const shareStateWords = (state: Share['state']): { label: string; tone: 'ok' | 'warn' | 'neutral' | 'danger' } => STATE_WORDS[state];

/** "Opened 12 times · last 2 h ago" (`ago` formats the time). */
export function openedText(share: Pick<Share, 'views' | 'last_viewed_at'>, ago: (ms: number) => string): string {
  if (share.views === 0) return 'Not opened yet';
  return `Opened ${share.views === 1 ? 'once' : `${share.views} times`}${share.last_viewed_at ? ` · last ${ago(share.last_viewed_at * 1000)}` : ''}`;
}

/** "Ends in 6 days", "Ended 2 days ago", "No end date". */
export function expiryText(share: Pick<Share, 'expires_at' | 'state'>, now = Date.now()): string {
  if (share.expires_at === null) return 'No end date';
  const left = share.expires_at * 1000 - now;
  const days = Math.abs(left) / 86_400_000;
  const amount = days >= 1 ? `${Math.round(days)} ${Math.round(days) === 1 ? 'day' : 'days'}` : `${Math.max(1, Math.round(Math.abs(left) / 3_600_000))} h`;
  return left > 0 ? `Ends in ${amount}` : `Ended ${amount} ago`;
}
