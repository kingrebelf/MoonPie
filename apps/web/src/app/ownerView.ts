/**
 * "Only mine" / "Everyone" per page (docs/API.md "Whose jobs a list shows"). Every account starts on "Only mine";
 * the owner and admins may switch a page to "Everyone". The choice is remembered per page and per account: in this
 * browser at once (localStorage `moonpie.ownerView.<account>`), and in the account's preferences
 * (`owner_view` of `/api/auth/preferences`) so it follows the person to other browsers. A page signed in with a key
 * (the focused studio page) remembers it in this browser only.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { OWNER_VIEW_PREFERENCE, isOwnerView, withOwnerView, type OwnerView } from '../api';
import { api } from '../api';
import { useOptionalAuth } from './auth';

type Choices = Record<string, OwnerView>;

const STORAGE_PREFIX = 'moonpie.ownerView.';
const listeners = new Set<() => void>();
const memory = new Map<string, Choices>();
/** Accounts whose saved preferences were read in this visit. */
const synced = new Set<string>();

function clean(value: unknown): Choices {
  const out: Choices = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [page, view] of Object.entries(value as Record<string, unknown>)) if (isOwnerView(view)) out[page] = view;
  }
  return out;
}

/** The remembered choices of one account (pages without one are "Only mine"). */
export function ownerChoices(account: string): Choices {
  const known = memory.get(account);
  if (known) return known;
  let read: Choices = {};
  try {
    read = clean(JSON.parse(localStorage.getItem(STORAGE_PREFIX + account) ?? '{}'));
  } catch {
    /* storage blocked or junk: start fresh */
  }
  memory.set(account, read);
  return read;
}

function store(account: string, choices: Choices): void {
  memory.set(account, choices);
  try {
    localStorage.setItem(STORAGE_PREFIX + account, JSON.stringify(choices));
  } catch {
    /* storage blocked: this visit only */
  }
  for (const fn of listeners) fn();
}

/** One page's choice for an account. */
export function ownerViewOf(account: string, page: string): OwnerView {
  return ownerChoices(account)[page] ?? 'me';
}

/** Change one page's choice; with `remote`, also save it to the account's preferences (read, merge, write). */
export async function setOwnerView(account: string, page: string, view: OwnerView, remote: boolean): Promise<void> {
  store(account, { ...ownerChoices(account), [page]: view });
  if (!remote) return;
  try {
    const preferences = await api.auth.preferences.get();
    await api.auth.preferences.set(withOwnerView(preferences, page, view));
  } catch {
    /* an older server or offline: this browser still remembers it */
  }
}

/** Take the account's saved choices (once per visit); they win over this browser's. */
export async function syncOwnerViews(account: string): Promise<void> {
  if (synced.has(account)) return;
  synced.add(account);
  try {
    const preferences = await api.auth.preferences.get();
    const saved = clean(preferences[OWNER_VIEW_PREFERENCE]);
    if (Object.keys(saved).length) store(account, { ...ownerChoices(account), ...saved });
  } catch {
    synced.delete(account);
  }
}

/** For tests: forget what this module holds in memory. */
export function resetOwnerViews(): void {
  memory.clear();
  synced.clear();
}

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export interface OwnerViewState {
  /** What the page asks the server for. Always `me` for someone who may not see everyone. */
  view: OwnerView;
  setView(view: OwnerView): void;
  /** Whether "Everyone" is offered (the owner and admins). */
  canSeeAll: boolean;
}

/**
 * One page's choice for whoever is signed in. `canSeeAll`: pass what the server said (`can_see_all` of a list
 * answer) when there is no session (a key); with a session the account's admin scope decides.
 */
export function useOwnerView(page: string, canSeeAllFromServer?: boolean): OwnerViewState {
  const auth = useOptionalAuth();
  const user = auth?.user ?? null;
  const account = user ? `user:${user.id}` : 'key';
  const canSeeAll = auth && user ? auth.has('admin') : canSeeAllFromServer === true;
  const stored = useSyncExternalStore(subscribe, () => ownerViewOf(account, page), () => 'me' as OwnerView);
  useEffect(() => {
    if (user) void syncOwnerViews(account);
  }, [account, user]);
  const setView = useCallback((view: OwnerView) => void setOwnerView(account, page, view, user !== null), [account, page, user]);
  return { view: canSeeAll ? stored : 'me', setView, canSeeAll };
}
