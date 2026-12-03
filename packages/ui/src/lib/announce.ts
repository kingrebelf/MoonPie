/**
 * One page-wide live region for things that happen without the focus moving: a job that finished, a route that
 * changed, an answer that completed. Screen readers only announce changes to a live region that was in the page
 * BEFORE the change, so the two regions (polite and assertive) are created once, empty, and reused.
 *
 *   announce('Image finished');                 // read after what is being read now
 *   announce('The upload failed', 'assertive'); // interrupts
 *
 * Do not use it for content the user is already focused on or that a role announces by itself (toasts, alerts).
 */
export type Politeness = 'polite' | 'assertive';

const REGION_ID = { polite: 'mp-live-polite', assertive: 'mp-live-assertive' } as const;
const lastSaid: Record<Politeness, { text: string; at: number }> = { polite: { text: '', at: 0 }, assertive: { text: '', at: 0 } };

/** The message to put in the region: the same text twice in a row needs a change to be read again. */
export function nextAnnouncement(previous: string, message: string): string {
  const text = message.replace(/\s+/g, ' ').trim();
  // A trailing no-break space makes the string differ without being spoken.
  return text !== '' && text === previous ? `${text} ` : text;
}

function region(politeness: Politeness): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const id = REGION_ID[politeness];
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.className = 'mp-sr-only';
    el.setAttribute('aria-live', politeness);
    el.setAttribute('aria-atomic', 'true');
    el.setAttribute('role', politeness === 'assertive' ? 'alert' : 'status');
    document.body.appendChild(el);
  }
  return el;
}

/** Create the regions ahead of the first announcement (call once at start-up). */
export function initAnnouncer(): void {
  region('polite');
  region('assertive');
}

/** Say `message` to assistive technology. The same polite message within `dedupeMs` is said once. */
export function announce(message: string, politeness: Politeness = 'polite', dedupeMs = 1000): void {
  const el = region(politeness);
  if (!el) return;
  const last = lastSaid[politeness];
  const now = Date.now();
  const text = message.replace(/\s+/g, ' ').trim();
  if (!text || (text === last.text.trim() && now - last.at < dedupeMs)) return;
  const next = nextAnnouncement(el.textContent ?? '', text);
  lastSaid[politeness] = { text: next, at: now };
  el.textContent = next;
}
