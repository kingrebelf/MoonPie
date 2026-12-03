/** The visitor page's client: three routes, plain `fetch`, no credentials beyond the token in the address. */
import { SHARE_TOKEN_RE, shareFilePath, type PublicShare, type ShareFileKind } from '@moonpie/shared';

export type ShareProblem = 'not_found' | 'passcode' | 'wrong_passcode' | 'locked' | 'busy' | 'offline';

export class ShareError extends Error {
  constructor(readonly problem: ShareProblem, readonly retryAfterS: number | null = null) {
    super(problem);
  }
}

/** The token of `/s/<token>` (or `?t=<token>` on `share.html`, for development); null when the address has none. */
export function tokenFromLocation(location: Pick<Location, 'pathname' | 'search'>): string | null {
  const fromPath = /^\/s\/([^/?#]+)\/?$/.exec(location.pathname)?.[1];
  const token = fromPath ?? new URLSearchParams(location.search).get('t');
  return token && SHARE_TOKEN_RE.test(token) ? token : null;
}

function problemOf(status: number, body: unknown, unlocking: boolean): ShareProblem {
  if (status === 401) return unlocking ? 'wrong_passcode' : 'passcode';
  if (status === 429) return (body as { error?: { code?: string } } | null)?.error?.code === 'locked_out' ? 'locked' : 'busy';
  if (status >= 500) return 'offline';
  return 'not_found';
}

async function call<T>(url: string, init: RequestInit, unlocking = false): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
  } catch {
    throw new ShareError('offline');
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const retry = Number(res.headers.get('Retry-After'));
    throw new ShareError(problemOf(res.status, body, unlocking), Number.isFinite(retry) && retry > 0 ? retry : null);
  }
  return body as T;
}

export const shareClient = {
  open: (token: string, ticket: string | null, signal?: AbortSignal) =>
    call<PublicShare>(`/api/share/${encodeURIComponent(token)}${ticket ? `?k=${encodeURIComponent(ticket)}` : ''}`, { signal }),
  unlock: (token: string, passcode: string) =>
    call<{ ticket: string; expires_in: number }>(`/api/share/${encodeURIComponent(token)}/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode }) }, true),
  file: (token: string, item: string, what: ShareFileKind, ticket: string | null) => shareFilePath(token, item, what, ticket),
};

/** Lyrics as lines for the scrolling view: section tags (`[verse]`) become quiet headings, blank runs collapse. */
export function lyricLines(lyrics: string): { text: string; tag: boolean }[] {
  const out: { text: string; tag: boolean }[] = [];
  for (const raw of lyrics.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const tag = /^\[(.+)\]$/.exec(line);
    out.push(tag ? { text: (tag[1] as string).replace(/[-_]/g, ' '), tag: true } : { text: line, tag: false });
  }
  return out;
}

/** Which line is being sung at `time`, spreading the sung lines evenly over the song (the lyrics carry no times). */
export function lineAt(lines: readonly { tag: boolean }[], time: number, duration: number): number {
  const sung = lines.map((line, index) => (line.tag ? -1 : index)).filter((index) => index >= 0);
  if (sung.length === 0 || !(duration > 0)) return -1;
  // A short lead-in and tail: songs rarely start singing at 0:00.
  const lead = Math.min(8, duration * 0.06);
  const progress = Math.min(0.9999, Math.max(0, (time - lead) / Math.max(1, duration - lead * 2)));
  return time < lead ? -1 : (sung[Math.floor(progress * sung.length)] as number);
}

export function clock(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '';
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** "link ends 9 Dec" / "link ends today". */
export function endsText(expiresAt: number | null, now = Date.now()): string {
  if (expiresAt === null) return '';
  const end = new Date(expiresAt * 1000);
  if (end.getTime() - now < 86_400_000 && end.getDate() === new Date(now).getDate()) return 'link ends today';
  return `link ends ${end.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
}
