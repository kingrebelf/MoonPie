/**
 * "Waiting for you" beyond the page (UI-F01): while something needs the person (an agent waiting for an approval or
 * an answer) or finished while they looked elsewhere (a studio job), the browser tab says so even in the background:
 *
 * - the title gets a count in front, `(2) Session · Moon-Pie`;
 * - the favicon (the logo) gets a small dot;
 * - when the person turned it on (Settings → Your account → "Browser notifications"), one system notification per
 *   new item while the tab is hidden.
 *
 * Sources register with `useAttention(id, items)` (things waiting now) or call `flashAttention()` (something that
 * happened while the tab was hidden; it counts until the tab is looked at again). Everything here is per tab.
 */
import { useEffect } from 'react';
import { browserAlertPermission, isDesktopApp } from '../pages/incidents/logic';

export interface AttentionItem {
  /** Stable id: a notification is shown once per id. */
  id: string;
  /** One line: what waits ("Allow: rm -rf build/"). */
  text: string;
}

export interface AttentionSource {
  /** The notification title ("Agent session waits for you"). */
  label: string;
  /** Where clicking the notification goes (an app path); the tab is focused either way. */
  link?: string;
  items: readonly AttentionItem[];
}

/* ---------------- pure helpers (tested) ---------------- */

const COUNT_PREFIX = /^\(\d+\+?\) /;

/** The title with the count in front (`(3) …`), or without one for 0. An existing count is replaced, never doubled. */
export function attentionTitle(title: string, count: number): string {
  const bare = title.replace(COUNT_PREFIX, '');
  if (count <= 0) return bare;
  return `(${count > 99 ? '99+' : count}) ${bare}`;
}

/** Items of `next` whose id was not in `seen`: each gets one notification. */
export function newItems(seen: ReadonlySet<string>, next: readonly AttentionItem[]): AttentionItem[] {
  return next.filter((item) => !seen.has(item.id));
}

/** Total of all sources, each item counted once even when two sources name it. */
export function attentionCount(sources: Iterable<AttentionSource>, flashed: number): number {
  const ids = new Set<string>();
  for (const source of sources) for (const item of source.items) ids.add(item.id);
  return ids.size + flashed;
}

/* ---------------- the opt-in (per browser) ---------------- */

export const ATTENTION_NOTIFY_KEY = 'moonpie.attention.notify';

export function readAttentionNotify(): boolean {
  try {
    return globalThis.localStorage?.getItem(ATTENTION_NOTIFY_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeAttentionNotify(on: boolean): void {
  try {
    if (on) globalThis.localStorage?.setItem(ATTENTION_NOTIFY_KEY, '1');
    else globalThis.localStorage?.removeItem(ATTENTION_NOTIFY_KEY);
  } catch {
    /* storage blocked: the switch just does not stick */
  }
}

/** Show a system notification now? Opted in, allowed, a browser (the desktop app has its own), and the tab hidden. */
export function shouldNotify(env: { optedIn: boolean; permission: NotificationPermission | 'unsupported'; hidden: boolean }): boolean {
  return env.optedIn && env.permission === 'granted' && env.hidden;
}

/* ---------------- the registry (one per tab) ---------------- */

const sources = new Map<string, AttentionSource>();
/** Ids already notified (or present when the source registered): never notified again in this tab. */
const notified = new Set<string>();
/** Events while the tab was hidden; cleared when it is looked at again. */
let flashed = 0;
let navigateTo: ((path: string) => void) | null = null;
let titleObserver: MutationObserver | null = null;
let originalIcons: { el: HTMLLinkElement; href: string }[] | null = null;
let dottedHref: string | null = null;
let dotting = false;
let listening = false;

const hasDom = (): boolean => typeof document !== 'undefined' && typeof window !== 'undefined';

/** The app's router, so a click on a notification can open the right page. */
export function setAttentionNavigator(fn: ((path: string) => void) | null): void {
  navigateTo = fn;
}

function notify(label: string, item: AttentionItem, link: string | undefined): void {
  if (!hasDom() || isDesktopApp()) return;
  if (!shouldNotify({ optedIn: readAttentionNotify(), permission: browserAlertPermission(), hidden: document.hidden })) return;
  try {
    const n = new Notification(label, { body: item.text, tag: `moonpie-attention-${item.id}` });
    n.onclick = () => {
      window.focus();
      if (link) navigateTo?.(link);
      n.close();
    };
  } catch {
    /* a browser that only allows notifications from a service worker */
  }
}

/** Apply the count to the title (and keep it there when a page sets a new title). */
function applyTitle(count: number): void {
  const want = attentionTitle(document.title, count);
  if (document.title !== want) document.title = want;
  if (count > 0 && !titleObserver && typeof MutationObserver !== 'undefined') {
    const head = document.querySelector('head');
    if (head) {
      titleObserver = new MutationObserver(() => {
        const n = currentCount();
        const again = attentionTitle(document.title, n);
        if (document.title !== again) document.title = again;
      });
      titleObserver.observe(head, { subtree: true, childList: true, characterData: true });
    }
  } else if (count === 0 && titleObserver) {
    titleObserver.disconnect();
    titleObserver = null;
  }
}

/** The logo with a dot in its top-right corner, drawn once from the PNG favicon. */
function makeDotted(): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const size = 64;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const g = canvas.getContext('2d');
        if (!g) return resolve(null);
        g.drawImage(img, 0, 0, size, size);
        const r = size * 0.2;
        const cx = size - r - 1;
        const cy = r + 1;
        g.beginPath();
        g.arc(cx, cy, r + 3, 0, Math.PI * 2);
        g.fillStyle = '#040306'; // colour-ok: the logo tile's own night colour (favicon.svg), the same in every theme
        g.fill();
        g.beginPath();
        g.arc(cx, cy, r, 0, Math.PI * 2);
        g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--mp-danger').trim() || 'red'; // colour-ok: fallback when the tokens are not loaded
        g.fill();
        resolve(canvas.toDataURL('image/png'));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = '/favicon-48.png';
  });
}

function applyFavicon(on: boolean): void {
  const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')];
  if (links.length === 0) return;
  if (on) {
    originalIcons ??= links.map((el) => ({ el, href: el.getAttribute('href') ?? '' }));
    const set = (href: string) => {
      // Still wanted when the picture is ready?
      if (currentCount() === 0) return;
      for (const { el } of originalIcons ?? []) {
        el.setAttribute('href', href);
        el.setAttribute('type', 'image/png');
      }
    };
    if (dottedHref) set(dottedHref);
    else if (!dotting) {
      dotting = true;
      void makeDotted().then((href) => {
        dotting = false;
        dottedHref = href;
        if (href) set(href);
      });
    }
  } else if (originalIcons) {
    for (const { el, href } of originalIcons) {
      el.setAttribute('href', href);
      el.setAttribute('type', href.endsWith('.svg') ? 'image/svg+xml' : 'image/png');
    }
    originalIcons = null;
  }
}

function currentCount(): number {
  return attentionCount(sources.values(), flashed);
}

function update(): void {
  if (!hasDom()) return;
  const count = currentCount();
  applyTitle(count);
  applyFavicon(count > 0);
}

function listen(): void {
  if (listening || !hasDom()) return;
  listening = true;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && flashed > 0) {
      flashed = 0;
      update();
    }
  });
}

/** Register (or update) what one source waits for. An empty list clears it. */
export function setAttention(id: string, source: AttentionSource | null): void {
  listen();
  if (!source || source.items.length === 0) sources.delete(id);
  else {
    for (const item of newItems(notified, source.items)) {
      notified.add(item.id);
      notify(source.label, item, source.link);
    }
    sources.set(id, source);
  }
  update();
}

/**
 * Something happened while the person may be looking elsewhere (a studio job finished): while the tab is hidden it
 * counts in the title and favicon until the tab is shown again, and (opted in) shows one notification.
 */
export function flashAttention(label: string, item: AttentionItem, link?: string): void {
  if (!hasDom() || !document.hidden) return;
  listen();
  if (notified.has(item.id)) return;
  notified.add(item.id);
  flashed += 1;
  notify(label, item, link);
  update();
}

/** The things a page waits for from the person, while it is mounted. */
export function useAttention(id: string, source: AttentionSource | null): void {
  const key = source ? `${source.label}|${source.link ?? ''}|${source.items.map((i) => `${i.id}:${i.text}`).join('\n')}` : '';
  useEffect(() => {
    setAttention(id, source);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, key]);
  useEffect(() => () => setAttention(id, null), [id]);
}

/** For tests: forget every source and every notified id. */
export function resetAttention(): void {
  sources.clear();
  notified.clear();
  flashed = 0;
  listening = false;
  if (hasDom()) update();
}
