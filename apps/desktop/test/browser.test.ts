import { describe, expect, it, vi } from 'vitest';
import { PermissionEngine, toolRisk, type PermissionMode, type ToolContext } from '@moonpie/harness';
import { normalizeUrl, UrlGuard, type LookupFn } from '../src/main/browser/url-guard';
import { AgentBrowser, parseKey, BrowserActionError, type BrowserPage, type PageEvents } from '../src/main/browser/agent-browser';
import { createBrowserTool, formatRead, type BrowserProvider } from '../src/main/browser/tool';
import { BROWSER_OPEN_RULE, BROWSER_SUBMIT_RULE, withBrowserPolicy } from '../src/main/browser/policy';
import { BrowserService, blockedHostsFromRules } from '../src/main/browser/service';
import { PAGE_LIBRARY, pageCall } from '../src/main/browser/page-scripts';
import { browserApi, browserCallLabel } from '../src/shared/browser';
import { defaultSettings, migrateSettings, applySettingsPatch } from '../src/shared/settings';
import { SettingsPatchSchema } from '../src/shared/api';

/* ------------------------------------------------------------------ fakes */

const publicLookup: LookupFn = async (host) => (host.startsWith('internal') ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);

/** A fake page: `run` dispatches on the library function the script calls. */
class FakePage implements BrowserPage {
  current = 'about:blank';
  history: string[] = [];
  pos = -1;
  destroyed = false;
  visible = false;
  loading = false;
  clicks: [number, number][] = [];
  typed: string[] = [];
  keys: string[] = [];
  calls: { fn: string; args: unknown[] }[] = [];
  armed: boolean | null = null;
  /** What `describe` answers. */
  target = { found: true, kind: 'button', label: 'Go', submits: false, x: 10, y: 20, hittable: true, editable: false } as Record<string, unknown>;
  /** A click on a submitting element triggers a submit the guard sees. */
  submitOnClick = false;
  navigateOnClick: string | null = null;
  blockedByGuard: string | null = null;

  async load(url: string) {
    this.history = this.history.slice(0, this.pos + 1);
    this.history.push(url);
    this.pos = this.history.length - 1;
    this.current = url;
  }
  async run<T>(code: string): Promise<T> {
    const m = /window\.__mp\.(\w+)\((.*)\);$/s.exec(code);
    if (!m) throw new Error('bad script');
    const fn = m[1]!;
    const args = JSON.parse(`[${m[2]}]`) as unknown[];
    this.calls.push({ fn, args });
    switch (fn) {
      case 'read':
        return { url: this.current, title: 'Example', text: 'Hello world', elements: [{ ref: 1, kind: 'link', label: 'More', href: 'https://example.com/more' }, { ref: 2, kind: 'button', label: 'Sign in' }], moreElements: false } as T;
      case 'links':
        return [{ text: 'More', href: 'https://example.com/more' }] as T;
      case 'describe':
        return this.target as T;
      case 'arm':
        this.armed = args[0] as boolean;
        return true as T;
      case 'disarm': {
        const b = this.blockedByGuard;
        this.blockedByGuard = null;
        return b as T;
      }
      case 'fill':
      case 'click':
      case 'focus':
      case 'scroll':
        return null as T;
      case 'position':
        return { y: 400, height: 2000, view: 800 } as T;
      case 'exists':
        return true as T;
      case 'hasText':
        return false as T;
    }
    throw new Error(`unknown ${fn}`);
  }
  async capture(maxWidth: number) {
    return { data: Buffer.from('jpeg'), width: Math.min(maxWidth, 1280), height: 720, mimeType: 'image/jpeg' };
  }
  url = () => this.current;
  title = () => 'Example';
  isLoading = () => this.loading;
  async waitForStop() {}
  canGoBack = () => this.pos > 0;
  canGoForward = () => this.pos < this.history.length - 1;
  goBack = () => {
    this.pos--;
    this.current = this.history[this.pos]!;
  };
  goForward = () => {
    this.pos++;
    this.current = this.history[this.pos]!;
  };
  async mouseClick(x: number, y: number) {
    this.clicks.push([x, y]);
    this.afterInput();
  }
  async insertText(t: string) {
    this.typed.push(t);
  }
  async pressKey(key: string) {
    this.keys.push(key);
    this.afterInput();
  }
  private afterInput() {
    if (this.submitOnClick) {
      if (this.armed) void this.load('https://example.com/after-submit');
      else this.blockedByGuard = 'https://example.com/login';
    } else if (this.navigateOnClick) void this.load(this.navigateOnClick);
  }
  show = () => {
    this.visible = true;
  };
  isVisible = () => this.visible;
  isDestroyed = () => this.destroyed;
  destroy = () => {
    this.destroyed = true;
  };
}

function setup() {
  const page = new FakePage();
  const events: PageEvents = { lastBlocked: null, lastPopup: null, lastDownload: null };
  const guard = new UrlGuard({ lookup: publicLookup });
  const browser = new AgentBrowser(page, guard, events, { settleMs: 0 });
  let opened = false;
  const provider: BrowserProvider = {
    get: () => {
      opened = true;
      return browser;
    },
    peek: () => (opened ? browser : null),
  };
  const tool = createBrowserTool(provider, { maxScreenshotWidth: 1024 });
  const ctx = { maxOutputChars: 20_000, signal: new AbortController().signal } as unknown as ToolContext;
  return { page, events, guard, browser, tool, ctx };
}

function engine(mode: PermissionMode, rules: { allow: string[]; ask: string[]; deny: string[] }) {
  return new PermissionEngine({ mode, workspaceRoots: ['/work'], cwd: '/work', home: '/home/u', os: 'linux', rules });
}

/** The verdict the agent would get for a call: risk from the tool, then the tool's own permission facts. */
async function verdict(t: ReturnType<typeof setup>, mode: PermissionMode, args: Record<string, unknown>, rules = { allow: [] as string[], ask: [] as string[], deny: [] as string[] }, autoOpen = false, autoSubmit = false) {
  const policy = withBrowserPolicy(rules, { mode, autoApproveOpen: autoOpen, autoSubmit, browserEnabled: true });
  const extra = await t.tool.permission!(args as never, { env: {} as never, cwd: '/work' });
  return engine(mode, policy).check({ tool: 'browser', risk: toolRisk(t.tool, args), cwd: '/work', ...extra });
}

/* ------------------------------------------------------------------ address rules */

describe('UrlGuard', () => {
  it('allows public pages and inert schemes', async () => {
    const g = new UrlGuard({ lookup: publicLookup });
    expect(await g.check('https://example.com/a')).toEqual({ ok: true });
    expect(await g.check('data:text/html,hi')).toEqual({ ok: true });
    expect(await g.check('blob:https://example.com/123')).toEqual({ ok: true });
    expect(await g.check('about:blank')).toEqual({ ok: true });
    expect(await g.check('wss://example.com/socket')).toEqual({ ok: true });
  });
  it('refuses local, private and odd addresses like web_fetch', async () => {
    const g = new UrlGuard({ lookup: publicLookup });
    for (const bad of ['http://localhost:8080/', 'http://127.0.0.1/', 'http://10.1.2.3/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://printer.local/', 'http://intranet/', 'https://user:pw@example.com/', 'file:///etc/passwd', 'chrome://settings', 'ws://192.168.1.2/x', 'about:config', 'javascript:alert(1)', 'not a url']) {
      const v = await g.check(bad);
      expect(v.ok, bad).toBe(false);
    }
  });
  it('refuses a host that resolves to a private address, and looks it up again every time (no cache)', async () => {
    const lookup = vi.fn(publicLookup);
    const g = new UrlGuard({ lookup });
    const v = await g.check('https://internal.example.com/');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(/10\.0\.0\.5/);
    await g.check('https://internal.example.com/other');
    expect(lookup).toHaveBeenCalledTimes(2);
  });
  it('catches DNS rebinding: a host that answers public, then private', async () => {
    let answer = '93.184.216.34';
    const g = new UrlGuard({ lookup: async () => [{ address: answer, family: 4 }] });
    expect((await g.check('https://rebind.example.com/')).ok).toBe(true);
    answer = '127.0.0.1';
    expect((await g.check('https://rebind.example.com/')).ok).toBe(false);
  });
  it('checks the address the browser actually connected to', () => {
    const g = new UrlGuard({ lookup: publicLookup });
    expect(g.checkConnected('https://example.com/', '93.184.216.34')).toEqual({ ok: true });
    expect(g.checkConnected('https://example.com/', undefined)).toEqual({ ok: true });
    for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '::1', '[::1]', 'fe80::1', 'fd00::2', '::ffff:127.0.0.1']) {
      const v = g.checkConnected('https://rebind.example.com/', ip);
      expect(v.ok, ip).toBe(false);
      if (!v.ok) expect(v.reason).toContain('rebind.example.com');
    }
    expect(new UrlGuard({ policy: { allowPrivateNetwork: true } }).checkConnected('https://x.example.com/', '10.0.0.1').ok).toBe(true);
    expect(new UrlGuard({ policy: { allowedHosts: ['*.corp.example'] } }).checkConnected('https://wiki.corp.example/', '10.0.0.1').ok).toBe(true);
  });
  it('applies blocked hosts from deny rules', async () => {
    const g = new UrlGuard({ lookup: publicLookup, policy: { blockedHosts: blockedHostsFromRules(['web_fetch(domain:evil.com)', 'bash(rm:*)']) } });
    expect((await g.check('https://evil.com/')).ok).toBe(false);
    expect((await g.check('https://www.evil.com/')).ok).toBe(false);
    expect((await g.check('https://good.com/')).ok).toBe(true);
  });
  it('normalizes bare addresses', () => {
    expect(normalizeUrl('example.com/docs')).toBe('https://example.com/docs');
    expect(normalizeUrl('  http://x.org ')).toBe('http://x.org');
    expect(normalizeUrl('localhost:8080/x')).toBe('https://localhost:8080/x');
    expect(normalizeUrl('file:///etc/passwd')).toBe('file:///etc/passwd');
  });
});

describe('blockedHostsFromRules', () => {
  it('reads domain deny rules of web_fetch and browser', () => {
    expect(blockedHostsFromRules(['web_fetch(domain:a.com)', 'browser(b.org)', 'browser(submit:*)', 'bash(x)'])).toEqual(['a.com', '*.a.com', 'b.org', '*.b.org']);
  });
});

/* ------------------------------------------------------------------ keys */

describe('parseKey', () => {
  it('accepts named keys, aliases and modifiers', () => {
    expect(parseKey('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(parseKey('return')).toEqual({ key: 'Enter', modifiers: [] });
    expect(parseKey('ctrl+a')).toEqual({ key: 'a', modifiers: ['control'] });
    expect(parseKey('Cmd+Shift+ArrowDown')).toEqual({ key: 'ArrowDown', modifiers: ['meta', 'shift'] });
  });
  it('refuses unknown keys', () => {
    expect(() => parseKey('F13')).toThrow(BrowserActionError);
    expect(() => parseKey('hyper+a')).toThrow(BrowserActionError);
    expect(() => parseKey('')).toThrow(BrowserActionError);
  });
});

/* ------------------------------------------------------------------ page scripts */

describe('page scripts', () => {
  it('are valid JavaScript', () => {
    expect(() => new Function(PAGE_LIBRARY)).not.toThrow();
    expect(() => new Function(pageCall('describe', { text: 'a "quoted" </script> value' }))).not.toThrow();
  });
  it('pass arguments as JSON', () => {
    expect(pageCall('fill', { selector: '#q', value: "it's" })).toMatch(/window\.__mp\.fill\(\{"selector":"#q","value":"it's"\}\);$/);
  });
});

/* ------------------------------------------------------------------ the tool */

describe('browser tool', () => {
  it('opens a page and returns its text and numbered controls', async () => {
    const t = setup();
    const res = await t.tool.execute({ action: 'open', url: 'example.com' }, t.ctx);
    expect(res.isError).toBeFalsy();
    expect(t.page.current).toBe('https://example.com');
    expect(res.content).toContain('Hello world');
    expect(res.content).toContain('[2] button "Sign in"');
    expect(res.meta?.url).toBe('https://example.com');
  });
  it('refuses private addresses before loading anything', async () => {
    const t = setup();
    const res = await t.tool.execute({ action: 'open', url: 'http://192.168.1.1/admin' }, t.ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/^Blocked:/);
    expect(t.page.history).toEqual([]);
  });
  it('says to open a page first', async () => {
    const t = setup();
    const res = await t.tool.execute({ action: 'read' }, t.ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/No page is open/);
  });
  it('clicks with a real mouse event when the element is not covered', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    t.page.navigateOnClick = 'https://example.com/more';
    const res = await t.tool.execute({ action: 'click', ref: 1 }, t.ctx);
    expect(t.page.clicks).toEqual([[10, 20]]);
    expect(res.content).toContain('The page is now https://example.com/more');
    expect(t.page.armed).toBe(false);
  });
  it('stops a form submit that was not approved', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    t.page.submitOnClick = true;
    // The page says the button does not submit (e.g. a script submits on click), so the check did not ask.
    const res = await t.tool.execute({ action: 'click', text: 'Go' }, t.ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/submit was stopped/);
    expect(res.meta?.blockedSubmit).toBe('https://example.com/login');
    expect(t.page.current).toBe('https://example.com');
  });
  it('disarms the submit guard when the action fails', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    t.page.target = { ...t.page.target, submits: true };
    t.page.mouseClick = async () => {
      throw new Error('input failed');
    };
    const res = await t.tool.execute({ action: 'click', text: 'Sign in', submit: true }, t.ctx);
    expect(res.isError).toBe(true);
    expect(t.page.calls.map((c) => c.fn).slice(-2)).toEqual(['arm', 'disarm']);
  });
  it('lets an approved submit through', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    t.page.submitOnClick = true;
    t.page.target = { ...t.page.target, submits: true, formAction: 'https://example.com/login' };
    const args = { action: 'click' as const, text: 'Sign in' };
    const facts = await t.tool.permission!(args, { env: {} as never, cwd: '/work' });
    expect(facts).toEqual({ risk: 'network', key: 'submit:example.com' });
    const res = await t.tool.execute(args, t.ctx);
    expect(res.isError).toBeFalsy();
    expect(t.page.current).toBe('https://example.com/after-submit');
  });
  it('fills a field and presses Enter when asked to submit', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    t.page.target = { ...t.page.target, kind: 'input:search', editable: true };
    const res = await t.tool.execute({ action: 'fill', selector: '#q', value: 'moon pie', submit: true }, t.ctx);
    expect(res.isError).toBeFalsy();
    expect(t.page.calls.find((c) => c.fn === 'fill')?.args[0]).toEqual({ selector: '#q', value: 'moon pie' });
    expect(t.page.keys).toEqual(['Enter']);
    expect(t.page.armed).toBe(true);
  });
  it('refuses to type into a button', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    const res = await t.tool.execute({ action: 'type', text: 'Go', value: 'x' }, t.ctx);
    expect(res.isError).toBe(true);
    expect(t.page.clicks).toEqual([]);
  });
  it('takes screenshots, scrolls and goes back', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    await t.tool.execute({ action: 'open', url: 'https://example.com/two' }, t.ctx);
    const shot = await t.tool.execute({ action: 'screenshot' }, t.ctx);
    expect(shot.images?.[0]).toEqual({ mimeType: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') });
    const sc = await t.tool.execute({ action: 'scroll', direction: 'down' }, t.ctx);
    expect(sc.content).toContain('33% down');
    const back = await t.tool.execute({ action: 'back' }, t.ctx);
    expect(back.content).toContain('https://example.com ');
    expect((await t.tool.execute({ action: 'back' }, t.ctx)).isError).toBe(true);
  });
  it('reports popups the page tried to open', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    t.page.mouseClick = async () => {
      t.events.lastPopup = { url: 'https://ads.example.net/', at: Date.now() };
    };
    const res = await t.tool.execute({ action: 'click', ref: 1 }, t.ctx);
    expect(res.content).toContain('popups are not opened');
  });
  it('closes the browser', async () => {
    const t = setup();
    expect((await t.tool.execute({ action: 'close' }, t.ctx)).content).toMatch(/was not open/);
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    expect((await t.tool.execute({ action: 'close' }, t.ctx)).content).toBe('Closed the browser.');
    expect(t.page.destroyed).toBe(true);
  });
  it('formats long pages within the limit', () => {
    const r = { url: 'https://x.org', title: 'X', text: 'word '.repeat(10_000), elements: [], moreElements: false };
    const f = formatRead(r, 2000);
    expect(f.truncated).toBe(true);
    expect(f.text.length).toBeLessThan(2600);
  });
});

/* ------------------------------------------------------------------ permissions */

describe('browser permissions', () => {
  it('asks before opening a page in Ask mode and suggests a domain rule', async () => {
    const t = setup();
    const v = await verdict(t, 'ask', { action: 'open', url: 'https://example.com/x' });
    expect(v.behavior).toBe('ask');
    expect(v.suggestedRule).toBe('browser(domain:example.com)');
  });
  it('does not ask to read, scroll or click a plain link', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    for (const args of [{ action: 'read' }, { action: 'scroll' }, { action: 'screenshot' }, { action: 'click', ref: 1 }, { action: 'fill', ref: 2, value: 'x' }]) {
      expect((await verdict(t, 'ask', args)).behavior, JSON.stringify(args)).toBe('allow');
    }
  });
  it('asks before a form submit in Ask mode, and in Auto mode unless allowed', async () => {
    const t = setup();
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    t.page.target = { ...t.page.target, submits: true };
    const ask = await verdict(t, 'ask', { action: 'click', text: 'Sign in' });
    expect(ask.behavior).toBe('ask');
    expect(ask.suggestedRule).toBe('browser(submit:example.com)');
    expect((await verdict(t, 'auto', { action: 'click', text: 'Sign in' })).behavior).toBe('ask');
    expect((await verdict(t, 'auto', { action: 'click', text: 'Sign in' }, undefined, false, true)).behavior).toBe('allow');
    // The Auto-mode switch never applies in Ask mode.
    expect((await verdict(t, 'ask', { action: 'click', text: 'Sign in' }, undefined, false, true)).behavior).toBe('ask');
    // Explicit submit on fill and Enter in a form field count too.
    expect((await verdict(t, 'ask', { action: 'fill', ref: 2, value: 'x', submit: true })).behavior).toBe('ask');
    expect((await verdict(t, 'ask', { action: 'press', key: 'Enter' })).behavior).toBe('ask');
    expect((await verdict(t, 'ask', { action: 'press', key: 'Tab' })).behavior).toBe('allow');
  });
  it('follows the web_fetch host rules and the Auto-mode fetch switch', async () => {
    const t = setup();
    const rules = { allow: ['web_fetch(domain:docs.python.org)'], ask: [], deny: ['web_fetch(domain:evil.com)'] };
    expect((await verdict(t, 'ask', { action: 'open', url: 'https://docs.python.org/3/' }, rules)).behavior).toBe('allow');
    expect((await verdict(t, 'auto', { action: 'open', url: 'https://evil.com/' }, rules, true)).behavior).toBe('deny');
    expect((await verdict(t, 'auto', { action: 'open', url: 'https://example.com/' })).behavior).toBe('ask');
    expect((await verdict(t, 'auto', { action: 'open', url: 'https://example.com/' }, undefined, true)).behavior).toBe('allow');
    // The open-everything rule never covers a submit.
    await t.tool.execute({ action: 'open', url: 'https://example.com' }, t.ctx);
    t.page.target = { ...t.page.target, submits: true };
    expect((await verdict(t, 'auto', { action: 'click', text: 'Sign in' }, undefined, true)).behavior).toBe('ask');
  });
  it('leaves rules alone when the browser is off', () => {
    const rules = { allow: ['web_fetch'], ask: [], deny: [] };
    expect(withBrowserPolicy(rules, { mode: 'auto', autoApproveOpen: true, autoSubmit: true, browserEnabled: false })).toBe(rules);
    const on = withBrowserPolicy(rules, { mode: 'auto', autoApproveOpen: true, autoSubmit: true, browserEnabled: true });
    expect(on.allow).toEqual(['web_fetch', BROWSER_OPEN_RULE, BROWSER_SUBMIT_RULE]);
  });
});

/* ------------------------------------------------------------------ service */

describe('BrowserService', () => {
  function service() {
    const pages: FakePage[] = [];
    const settings = defaultSettings();
    const ctx = { settings: { value: settings }, log: () => {}, emit: () => {} } as never;
    const svc = new BrowserService(ctx, {
      createPage: () => {
        const p = new FakePage();
        pages.push(p);
        return p;
      },
      sweepMs: 0,
      idleMs: 1000,
    });
    return { svc, pages, settings };
  }
  it('keeps one browser per session and lists, shows and closes it', async () => {
    const { svc, pages } = service();
    const a = svc.open('s1');
    expect(svc.open('s1')).toBe(a);
    svc.open('s2');
    expect(pages).toHaveLength(2);
    await a.open('https://example.com');
    expect(svc.list().map((b) => b.sessionId)).toEqual(['s1', 's2']);
    expect(svc.handlers()['browser.show']({ sessionId: 's1' }, {} as never)).toBe(true);
    expect(pages[0]!.visible).toBe(true);
    expect(svc.close('s2')).toBe(true);
    expect(svc.close('s2')).toBe(false);
    expect(svc.show('nope')).toBe(false);
  });
  it('closes idle hidden browsers', () => {
    const { svc, pages } = service();
    const b = svc.open('s1');
    b.lastUsed = 0;
    svc.open('s2').lastUsed = 0;
    pages[1]!.visible = true;
    svc.sweep(5000);
    expect(pages[0]!.destroyed).toBe(true);
    expect(pages[1]!.destroyed).toBe(false);
  });
  it('gives each session the browser tool', () => {
    const { svc } = service();
    const tools = svc.toolsFor('s1', ['web_fetch(domain:evil.com)']);
    expect(tools.map((t) => t.name)).toEqual(['browser']);
    expect(svc.peek('s1')).toBeNull();
  });
  it('updates the refused hosts of an open browser when the deny rules change', async () => {
    const { svc } = service();
    // Blocked hosts are refused before any DNS lookup, so this test never touches the network.
    const b = svc.open('s1', []);
    expect(svc.open('s1', blockedHostsFromRules(['web_fetch(domain:evil.com)']))).toBe(b);
    expect((await b.guard.check('https://www.evil.com/')).ok).toBe(false);
  });
  it('dispose closes everything', () => {
    const { svc, pages } = service();
    svc.open('a');
    svc.open('b');
    svc.dispose();
    expect(pages.every((p) => p.destroyed)).toBe(true);
  });
});

/* ------------------------------------------------------------------ shared */

describe('browser settings and labels', () => {
  it('defaults to a hidden window and asking before every submit', () => {
    expect(defaultSettings().browser).toEqual({ showWindow: false, autoSubmit: false });
    expect(migrateSettings({ version: 99, browser: { showWindow: 'yes' } }).settings.browser).toEqual({ showWindow: false, autoSubmit: false });
    const patch = SettingsPatchSchema.parse({ browser: { autoSubmit: true } });
    expect(applySettingsPatch(defaultSettings(), patch).browser).toEqual({ showWindow: false, autoSubmit: true });
  });
  it('validates IPC requests', () => {
    expect(browserApi['browser.show'].schema.safeParse({ sessionId: 's1' }).success).toBe(true);
    expect(browserApi['browser.show'].schema.safeParse({}).success).toBe(false);
  });
  it('labels calls in plain English', () => {
    expect(browserCallLabel({ action: 'open', url: 'https://x.org' })).toBe('https://x.org');
    expect(browserCallLabel({ action: 'click', ref: 3, submit: true })).toBe('Click #3 (submit)');
    expect(browserCallLabel({ action: 'fill', text: 'Email', value: 'a' })).toBe('Fill "Email"');
    expect(browserCallLabel({ action: 'scroll' })).toBe('Scroll down');
  });
});
