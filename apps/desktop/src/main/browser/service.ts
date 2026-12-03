/**
 * Agent browsers: at most one per session, opened the first time the session's agent uses the `browser` tool and
 * closed when the session is deleted, when it has been idle for a while, or when the app quits.
 * Each one has its own in-memory partition (`agent-browser-<session id>`), so sessions never share cookies.
 */
import type { Tool } from '@moonpie/harness';
import type { BrowserTabInfo, BrowserChannel } from '../../shared/browser.js';
import type { AppContext } from '../context.js';
import type { Handlers } from '../ipc.js';
import { AgentBrowser, type BrowserPage, type PageEvents } from './agent-browser.js';
import { createBrowserTool, type BrowserProvider } from './tool.js';
import { UrlGuard } from './url-guard.js';

/** Close a browser nobody is watching after this long without use. */
export const BROWSER_IDLE_MS = 15 * 60_000;

export type PageFactory = (opts: { partition: string; guard: UrlGuard; events: PageEvents; visible: boolean; title: string; onClosed: () => void }) => BrowserPage;

export interface BrowserServiceOptions {
  /** Builds the page; the Electron window in the app (electron-page.ts). */
  createPage: PageFactory;
  idleMs?: number;
  /** Interval of the idle check; 0 turns it off (tests). */
  sweepMs?: number;
}

/** Host names a list of rules refuses outright (`web_fetch(domain:x)` and `browser(domain:x)` deny rules). */
export function blockedHostsFromRules(deny: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of deny) {
    const m = /^(?:web_fetch|browser)\s*\(\s*(?:domain:)?\s*(\*\.)?([a-z0-9.-]+)\s*\)$/i.exec(r.trim());
    if (!m) continue;
    const host = m[2]!.toLowerCase();
    // `domain:x` covers subdomains too.
    for (const h of [host, `*.${host}`]) if (!out.includes(h)) out.push(h);
  }
  return out;
}

export class BrowserService {
  private readonly browsers = new Map<string, AgentBrowser>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly opts: BrowserServiceOptions,
  ) {
    const sweep = opts.sweepMs ?? 60_000;
    if (sweep > 0) {
      this.timer = setInterval(() => this.sweep(), sweep);
      this.timer.unref?.();
    }
  }

  /** The browser of a session, without opening one. */
  peek(sessionId: string): AgentBrowser | null {
    const b = this.browsers.get(sessionId);
    if (b && b.closed) {
      this.browsers.delete(sessionId);
      return null;
    }
    return b ?? null;
  }

  /** The browser of a session, opening one when there is none. */
  open(sessionId: string, blockedHosts: string[] = []): AgentBrowser {
    const known = this.peek(sessionId);
    if (known) {
      // The agent may have been rebuilt with other deny rules since this browser opened.
      known.guard.setBlockedHosts(blockedHosts);
      return known;
    }
    const events: PageEvents = { lastBlocked: null, lastPopup: null, lastDownload: null };
    const guard = new UrlGuard({ policy: { blockedHosts } });
    const page = this.opts.createPage({
      partition: `agent-browser-${sessionId.replace(/[^\w-]/g, '_')}`,
      guard,
      events,
      visible: this.ctx.settings.value.browser.showWindow,
      title: 'Moon-Pie agent browser',
      onClosed: () => {
        if (this.browsers.get(sessionId)?.closed) this.browsers.delete(sessionId);
      },
    });
    const browser = new AgentBrowser(page, guard, events);
    this.browsers.set(sessionId, browser);
    this.ctx.log('info', `browser: opened for session ${sessionId}`);
    return browser;
  }

  provider(sessionId: string, blockedHosts: string[] = []): BrowserProvider {
    return { get: () => this.open(sessionId, blockedHosts), peek: () => this.peek(sessionId) };
  }

  /** The `browser` tool for one session's agent. */
  toolsFor(sessionId: string, denyRules: readonly string[] = []): Tool[] {
    return [createBrowserTool(this.provider(sessionId, blockedHostsFromRules(denyRules)), { maxScreenshotWidth: this.ctx.settings.value.computer.maxWidth })];
  }

  list(): BrowserTabInfo[] {
    const now = Date.now();
    const out: BrowserTabInfo[] = [];
    for (const [sessionId] of this.browsers) {
      const b = this.peek(sessionId);
      if (b) out.push({ sessionId, url: b.url(), title: b.title(), visible: b.isVisible(), idleMs: now - b.lastUsed });
    }
    return out;
  }

  show(sessionId: string): boolean {
    const b = this.peek(sessionId);
    if (!b) return false;
    b.show();
    return true;
  }

  close(sessionId: string): boolean {
    const b = this.browsers.get(sessionId);
    this.browsers.delete(sessionId);
    if (!b || b.closed) return false;
    b.close();
    return true;
  }

  closeAll(): void {
    for (const id of [...this.browsers.keys()]) this.close(id);
  }

  /** Close browsers idle for too long, unless the user is watching them. */
  sweep(now = Date.now()): void {
    const idle = this.opts.idleMs ?? BROWSER_IDLE_MS;
    for (const [id, b] of [...this.browsers]) {
      if (b.closed) this.browsers.delete(id);
      else if (now - b.lastUsed > idle && !b.isVisible()) this.close(id);
    }
  }

  handlers(): Pick<Handlers, BrowserChannel> {
    return {
      'browser.list': () => this.list(),
      'browser.show': ({ sessionId }) => this.show(sessionId),
      'browser.close': ({ sessionId }) => this.close(sessionId),
    };
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.closeAll();
  }
}
