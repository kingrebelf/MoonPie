/**
 * One agent's browser: a page (main/browser/electron-page.ts in the app, a fake in tests) plus everything the
 * `browser` tool needs on top of it: address checks, waiting for loads, reading, finding elements, clicking and
 * typing with the form-submit guard, screenshots and history.
 */
import { normalizeUrl, type UrlGuard } from './url-guard.js';
import { pageCall, type ElementTarget, type PageElement, type PageFunctions, type ReadResult, type TargetInfo } from './page-scripts.js';

/** The surface of a browser page the agent browser uses. Implemented over an Electron BrowserWindow. */
export interface BrowserPage {
  /** Load a URL; resolves when the main frame finished loading or failed. */
  load(url: string): Promise<void>;
  /** Run script text in the isolated world of the main frame and return its value. */
  run<T>(code: string): Promise<T>;
  /** Screenshot of the visible part of the page as JPEG, scaled down to at most `maxWidth` pixels wide. */
  capture(maxWidth: number): Promise<{ data: Buffer; width: number; height: number; mimeType: string }>;
  url(): string;
  title(): string;
  isLoading(): boolean;
  /** Resolves when the page stops loading, or after `timeoutMs`. */
  waitForStop(timeoutMs: number): Promise<void>;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  /** A real (trusted) mouse click at viewport coordinates. */
  mouseClick(x: number, y: number): Promise<void>;
  /** Type text into the focused element as if from the keyboard. */
  insertText(text: string): Promise<void>;
  /** Press one key (`Enter`, `Tab`, `Escape`, `ArrowDown`, ...), optionally with modifiers. */
  pressKey(key: string, modifiers: string[]): Promise<void>;
  show(): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
}

export interface PageEvents {
  /** The last request of the main frame the address rules refused, and why. */
  lastBlocked: { url: string; reason: string; at: number } | null;
  /** The last popup the page tried to open (popups are refused; the agent can open the address itself). */
  lastPopup: { url: string; at: number } | null;
  /** The last download the page started (downloads are cancelled). */
  lastDownload: { url: string; at: number } | null;
}

export class BrowserActionError extends Error {}

const LOAD_TIMEOUT_MS = 30_000;
const SETTLE_MS = 350;

/** Keys `press` accepts, and modifiers. Anything else is refused before it reaches the page. */
export const PRESS_KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'] as const;
const MODIFIERS = ['shift', 'control', 'alt', 'meta'] as const;

export function parseKey(input: string): { key: string; modifiers: string[] } {
  const parts = input.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new BrowserActionError('Say which key to press, e.g. "Enter".');
  const keyPart = parts.pop()!;
  const modifiers: string[] = [];
  for (const m of parts) {
    const low = m.toLowerCase();
    const name = low === 'ctrl' ? 'control' : low === 'cmd' || low === 'command' || low === 'super' ? 'meta' : low === 'option' ? 'alt' : low;
    if (!(MODIFIERS as readonly string[]).includes(name)) throw new BrowserActionError(`Unknown modifier "${m}".`);
    if (!modifiers.includes(name)) modifiers.push(name);
  }
  const alias: Record<string, string> = { return: 'Enter', esc: 'Escape', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown', ' ': 'Space' };
  const lower = keyPart.toLowerCase();
  const named = alias[lower] ?? PRESS_KEYS.find((k) => k.toLowerCase() === lower);
  if (named) return { key: named, modifiers };
  if (keyPart.length === 1 && /[\x21-\x7e]/.test(keyPart)) return { key: keyPart, modifiers };
  throw new BrowserActionError(`Unsupported key "${keyPart}". Use one of ${PRESS_KEYS.join(', ')}, or a single character.`);
}

export interface InteractOutcome {
  /** The page tried to submit a form that was not approved; the submit was stopped. */
  blockedSubmit: string | null;
  navigated: boolean;
}

export class AgentBrowser {
  lastUsed = Date.now();

  constructor(
    private readonly page: BrowserPage,
    readonly guard: UrlGuard,
    readonly events: PageEvents,
    private readonly opts: { loadTimeoutMs?: number; settleMs?: number } = {},
  ) {}

  get closed(): boolean {
    return this.page.isDestroyed();
  }

  url(): string {
    return this.page.url();
  }

  title(): string {
    return this.page.title();
  }

  /** The host of the current page, for permission keys. Empty before the first page. */
  host(): string {
    try {
      const u = new URL(this.page.url());
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : '';
    } catch {
      return '';
    }
  }

  hasPage(): boolean {
    const u = this.page.url();
    return !!u && u !== 'about:blank';
  }

  private touch(): void {
    this.lastUsed = Date.now();
  }

  private async call<K extends keyof PageFunctions>(fn: K, ...args: unknown[]): Promise<PageFunctions[K]> {
    return this.page.run<PageFunctions[K]>(pageCall(fn, ...args));
  }

  private async settle(before: string): Promise<boolean> {
    await new Promise((r) => setTimeout(r, this.opts.settleMs ?? SETTLE_MS));
    if (this.page.isLoading()) await this.page.waitForStop(this.opts.loadTimeoutMs ?? LOAD_TIMEOUT_MS);
    return this.page.url() !== before;
  }

  /** Open a page. Refuses addresses the rules do not allow, before anything is requested. */
  async open(raw: string): Promise<{ url: string; title: string }> {
    this.touch();
    const url = normalizeUrl(raw);
    const verdict = await this.guard.check(url);
    if (!verdict.ok) throw new BrowserActionError(`Blocked: ${verdict.reason}. The browser only opens public internet addresses.`);
    const since = Date.now();
    try {
      await this.page.load(url);
    } catch (err) {
      const blocked = this.events.lastBlocked;
      if (blocked && blocked.at >= since) throw new BrowserActionError(`Blocked: ${blocked.reason} (${blocked.url}).`);
      throw new BrowserActionError(`Could not open ${url}: ${(err as Error).message}`);
    }
    if (this.page.isLoading()) await this.page.waitForStop(this.opts.loadTimeoutMs ?? LOAD_TIMEOUT_MS);
    return { url: this.page.url(), title: this.page.title() };
  }

  private requirePage(): void {
    if (!this.hasPage()) throw new BrowserActionError('No page is open. Use action "open" with a URL first.');
  }

  async read(opts: { selector?: string; maxElements?: number } = {}): Promise<ReadResult> {
    this.touch();
    this.requirePage();
    const res = await this.call('read', { selector: opts.selector, maxElements: opts.maxElements ?? 150 });
    if ('error' in res) throw new BrowserActionError(res.error);
    return res;
  }

  async links(max = 300): Promise<{ text: string; href: string }[]> {
    this.touch();
    this.requirePage();
    return this.call('links', { max });
  }

  /** Look at an element without changing anything (used by the permission check too). */
  async describe(target: ElementTarget, opts: { enter?: boolean } = {}): Promise<TargetInfo> {
    this.requirePage();
    return this.call('describe', { ...target, enter: opts.enter === true });
  }

  /**
   * Run an interaction with the submit guard armed: a form submit the agent was not allowed to make is stopped
   * and reported. `allowSubmit` is true only when the permission check approved a submit.
   */
  private async guarded(allowSubmit: boolean, act: () => Promise<void>): Promise<InteractOutcome> {
    const before = this.page.url();
    await this.call('arm', allowSubmit);
    try {
      await act();
    } catch (err) {
      // Never leave an approved submit armed after a failed action.
      await this.call('disarm').catch(() => null);
      throw err;
    }
    const navigated = await this.settle(before);
    let blocked: string | null = null;
    if (!navigated) {
      try {
        blocked = await this.call('disarm');
      } catch {
        blocked = null;
      }
    }
    return { blockedSubmit: blocked, navigated };
  }

  async click(target: ElementTarget, allowSubmit: boolean): Promise<InteractOutcome & { info: TargetInfo }> {
    this.touch();
    const info = await this.describe(target);
    if (!info.found) throw new BrowserActionError(info.error ?? 'Element not found.');
    const outcome = await this.guarded(allowSubmit, async () => {
      if (info.hittable && info.x !== undefined && info.y !== undefined) await this.page.mouseClick(info.x, info.y);
      else {
        const err = await this.call('click', target);
        if (err) throw new BrowserActionError(err);
      }
    });
    return { ...outcome, info };
  }

  async fill(target: ElementTarget, value: string, opts: { submit: boolean; allowSubmit: boolean }): Promise<InteractOutcome & { info: TargetInfo }> {
    this.touch();
    const info = await this.describe(target, { enter: opts.submit });
    if (!info.found) throw new BrowserActionError(info.error ?? 'Element not found.');
    if (!info.editable) throw new BrowserActionError(`That element (${info.kind}) does not take text. Use "click" for buttons and links.`);
    const outcome = await this.guarded(opts.allowSubmit, async () => {
      const err = await this.call('fill', { ...target, value });
      if (err) throw new BrowserActionError(err);
      if (opts.submit) await this.page.pressKey('Enter', []);
    });
    return { ...outcome, info };
  }

  /** Type text with the keyboard into an element (or the focused one): for fields that ignore `fill`. */
  async type(target: ElementTarget | null, text: string, allowSubmit: boolean): Promise<InteractOutcome> {
    this.touch();
    this.requirePage();
    if (target) {
      const info = await this.describe(target);
      if (!info.found) throw new BrowserActionError(info.error ?? 'Element not found.');
      // Only fields are clicked into here: a click on a button could submit a form outside the guard.
      if (!info.editable) throw new BrowserActionError(`That element (${info.kind}) does not take text. Use "click" for buttons and links.`);
      if (info.hittable && info.x !== undefined && info.y !== undefined) await this.page.mouseClick(info.x, info.y);
      else {
        const err = await this.call('focus', target);
        if (err) throw new BrowserActionError(err);
      }
    }
    return this.guarded(allowSubmit, () => this.page.insertText(text));
  }

  async press(key: string, target: ElementTarget | null, allowSubmit: boolean): Promise<InteractOutcome> {
    this.touch();
    this.requirePage();
    const parsed = parseKey(key);
    if (target) {
      const err = await this.call('focus', target);
      if (err) throw new BrowserActionError(err);
    }
    return this.guarded(allowSubmit, () => this.page.pressKey(parsed.key, parsed.modifiers));
  }

  async scroll(opts: { direction?: string; amount?: number; target?: ElementTarget }): Promise<{ y: number; height: number; view: number }> {
    this.touch();
    this.requirePage();
    const err = await this.call('scroll', opts);
    if (err) throw new BrowserActionError(err);
    await new Promise((r) => setTimeout(r, 150));
    return this.call('position');
  }

  async back(): Promise<boolean> {
    this.touch();
    if (!this.page.canGoBack()) return false;
    this.page.goBack();
    await this.settle('');
    return true;
  }

  async forward(): Promise<boolean> {
    this.touch();
    if (!this.page.canGoForward()) return false;
    this.page.goForward();
    await this.settle('');
    return true;
  }

  /** Wait until an element or a piece of text appears, or for a fixed time. */
  async waitFor(opts: { target?: ElementTarget; text?: string; ms: number; signal?: AbortSignal }): Promise<boolean> {
    this.touch();
    const until = Date.now() + opts.ms;
    if (!opts.target && !opts.text) {
      await new Promise((r) => setTimeout(r, opts.ms));
      return true;
    }
    this.requirePage();
    for (;;) {
      if (opts.signal?.aborted) return false;
      const ok = opts.target ? await this.call('exists', opts.target) : await this.call('hasText', opts.text);
      if (ok) return true;
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  async screenshot(maxWidth: number): Promise<{ data: string; mimeType: string; width: number; height: number }> {
    this.touch();
    this.requirePage();
    const shot = await this.page.capture(maxWidth);
    return { data: shot.data.toString('base64'), mimeType: shot.mimeType, width: shot.width, height: shot.height };
  }

  show(): void {
    if (!this.page.isDestroyed()) this.page.show();
  }

  isVisible(): boolean {
    return !this.page.isDestroyed() && this.page.isVisible();
  }

  close(): void {
    if (!this.page.isDestroyed()) this.page.destroy();
  }
}

export type { ElementTarget, PageElement, ReadResult, TargetInfo };
