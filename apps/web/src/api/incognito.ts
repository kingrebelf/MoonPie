/**
 * Incognito sessions of this tab (docs/INCOGNITO.md). A session id (`inc_...`) is made here, carried on requests as
 * `X-MoonPie-Incognito` (per call with `incognito: id`, or for the page in view with `setActiveIncognito`), and
 * ended with `POST /v1/incognito/end`, which deletes its media on the server. Every session opened in this tab is
 * ended when the tab closes or reloads (`pagehide`), so nothing outlives the visit even if the page forgets to.
 *
 * Nothing in this file touches localStorage, sessionStorage or IndexedDB: the registry lives in memory only.
 */
import { HEADER_INCOGNITO, INCOGNITO_END_PATH, INCOGNITO_INFO_PATH, newIncognitoSessionId } from '@moonpie/shared';
import type { IncognitoInfo } from '@moonpie/shared';
import { ApiError, getActiveIncognito, request, setActiveIncognito, transportTarget } from './http';

export { getActiveIncognito, setActiveIncognito };

const open = new Set<string>();
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const fn of [...listeners]) fn();
};

/** Called when a session opens or ends. */
export function onIncognitoChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** A fresh incognito session, registered so that it is ended when the tab closes. */
export function openIncognitoSession(): string {
  const id = newIncognitoSessionId();
  open.add(id);
  installPageHide();
  emit();
  return id;
}

/** Sessions opened in this tab and not ended yet. */
export function openIncognitoSessions(): string[] {
  return [...open];
}

export function isIncognitoOpen(id: string | null | undefined): boolean {
  return !!id && open.has(id);
}

/**
 * End a session: its media is deleted on the server. The request is sent with `keepalive`, so it still goes out while
 * the page unloads. Resolves once it was sent (and answered, when the page stays); never rejects. An id this tab
 * never opened is ended all the same (the server only lets the owner end it).
 */
export async function endIncognitoSession(id: string): Promise<boolean> {
  open.delete(id);
  if (getActiveIncognito() === id) setActiveIncognito(null);
  emit();
  return sendEnd(id);
}

/**
 * End every session of this tab (tab close, reload, sign-out). With `keepOpen` (the page went into the back/forward
 * cache and may be shown again) their media is deleted all the same, but the sessions stay registered, so whatever
 * they make after the page comes back is ended at the next `pagehide` too.
 */
export function endAllIncognitoSessions(keepOpen = false): void {
  const ids = [...open];
  if (!keepOpen) {
    open.clear();
    setActiveIncognito(null);
    if (ids.length) emit();
  }
  for (const id of ids) void sendEnd(id);
}

async function sendEnd(id: string): Promise<boolean> {
  const target = transportTarget(INCOGNITO_END_PATH, 'POST');
  target.headers.set(HEADER_INCOGNITO, id);
  target.headers.set('Content-Type', 'application/json');
  target.headers.set('Accept', 'application/json');
  try {
    const res = await fetch(target.url, { method: 'POST', headers: target.headers, body: JSON.stringify({ session: id }), credentials: target.credentials, keepalive: true });
    return res.ok;
  } catch {
    // Offline or the page is gone: the server still deletes the media after its time to live, and at its next start.
    return false;
  }
}

/** `GET /v1/incognito`: whether this server offers incognito and how long it keeps incognito media. */
export function incognitoInfo(o?: { signal?: AbortSignal }): Promise<IncognitoInfo> {
  return request<IncognitoInfo>('GET', INCOGNITO_INFO_PATH, { ...(o?.signal ? { signal: o.signal } : {}), incognito: null });
}

// ---------------------------------------------------------------- leaving the page

type Guard = () => boolean;
const guards = new Set<Guard>();

/**
 * Ask before the tab closes or reloads while `guard()` is true (there are incognito results that would be lost).
 * Returns the function that removes the guard.
 */
export function guardUnload(guard: Guard): () => void {
  guards.add(guard);
  installPageHide();
  return () => guards.delete(guard);
}

let installed = false;
function installPageHide(): void {
  if (installed || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  installed = true;
  window.addEventListener('pagehide', (e: PageTransitionEvent) => endAllIncognitoSessions(e.persisted));
  window.addEventListener('beforeunload', (e: BeforeUnloadEvent) => {
    if (![...guards].some((g) => g())) return;
    e.preventDefault();
    // Older browsers show the prompt only when `returnValue` is set.
    e.returnValue = '';
  });
}

// ---------------------------------------------------------------- wording

/** What to tell the person when a request was refused because of incognito, or null for any other error. */
export function incognitoProblem(e: unknown): string | null {
  if (!(e instanceof ApiError)) return null;
  if (e.code === 'incognito_disabled') return 'Incognito is turned off on this server. The owner can turn it on under Settings, Logging. Nothing was done.';
  if (e.code === 'incognito_unavailable') return 'This is stored by design, so it cannot be done in incognito. Leave incognito to do it.';
  return null;
}

/** "in 42 min" / "in 1 h 5 min" until an epoch-seconds time; null when it is unknown or past. */
export function expiresIn(expiresAt: number | null | undefined, now: number = Date.now()): string | null {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
  const min = Math.ceil((expiresAt * 1000 - now) / 60_000);
  if (min <= 0) return null;
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `in ${h} h ${m} min` : `in ${h} h`;
}

/** The incognito fields the server adds to a job view (`incognito: true`, `expires_at` in epoch seconds). */
export function incognitoOf(job: object): { incognito: boolean; expiresAt: number | null } {
  const j = job as { incognito?: unknown; expires_at?: unknown };
  return { incognito: j.incognito === true, expiresAt: typeof j.expires_at === 'number' ? j.expires_at : null };
}
