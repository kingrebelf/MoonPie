/**
 * The `browser` tool of desktop sessions: a real Chromium page (the app's own) for sites that need JavaScript,
 * where `web_fetch` only sees the raw HTML.
 *
 * Permissions (docs in apps/desktop/README.md, "Agent browser"):
 * - `open` is a network call with the URL, like `web_fetch`: it asks in Ask mode, `browser(domain:example.com)`
 *   allows a site, and "Auto mode: fetch pages without asking" covers it in Auto mode (main/browser/policy.ts).
 * - Reading, screenshots, scrolling and history do not ask.
 * - Clicking, filling, typing and key presses do not ask, unless they would submit a form: then the call is a
 *   network call with the key `submit:<host>`, which asks in Ask and Auto mode (rule `browser(submit:<host>)`).
 *   A submit the check did not foresee is stopped in the page and reported, so the agent can ask properly.
 */
import { z } from 'zod';
import { defineTool, truncateMiddle, type Tool, type ToolResult } from '@moonpie/harness';
import { BrowserActionError, type AgentBrowser, type InteractOutcome } from './agent-browser.js';
import type { ElementTarget, ReadResult } from './page-scripts.js';
import { normalizeUrl } from './url-guard.js';

export const BROWSER_TOOL_NAME = 'browser';

export const BROWSER_ACTIONS = ['open', 'read', 'links', 'screenshot', 'click', 'fill', 'type', 'press', 'scroll', 'back', 'forward', 'wait', 'close'] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];
const INTERACT = new Set<BrowserAction>(['click', 'fill', 'type', 'press']);

/** Where the tool gets its browser: `get` opens one when needed, `peek` only returns an open one. */
export interface BrowserProvider {
  get(): AgentBrowser;
  peek(): AgentBrowser | null;
}

export interface BrowserToolOptions {
  /** Width screenshots are scaled down to. Default 1280. */
  maxScreenshotWidth?: number;
}

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

function targetOf(a: { ref?: number; selector?: string; text?: string }): ElementTarget | null {
  if (a.ref !== undefined) return { ref: a.ref };
  if (a.selector) return { selector: a.selector };
  if (a.text) return { text: a.text };
  return null;
}

function describeTarget(a: { ref?: number; selector?: string; text?: string }): string {
  if (a.ref !== undefined) return `#${a.ref}`;
  if (a.selector) return clip(a.selector, 80);
  if (a.text) return `"${clip(a.text, 80)}"`;
  return 'the focused element';
}

/** Format `read` for the model: address, title, page text, then the numbered links and controls. */
export function formatRead(r: ReadResult, maxChars: number): { text: string; truncated: boolean } {
  const head = `URL: ${r.url}\nTitle: ${r.title || '(none)'}\n\n`;
  const lines = r.elements.map((e) => `[${e.ref}] ${e.kind} "${clip(e.label, 100)}"${e.href ? ` -> ${clip(e.href, 160)}` : ''}`);
  let list = lines.length ? `\n\nLinks and controls (pass "ref" to click or fill one):\n${lines.join('\n')}${r.moreElements ? '\n(more on the page; scroll or read a part with "selector")' : ''}` : '';
  const listBudget = Math.floor(maxChars * 0.3);
  if (list.length > listBudget) list = `${list.slice(0, listBudget)}\n(list cut)`;
  const textBudget = Math.max(500, maxChars - head.length - list.length);
  const cut = truncateMiddle(r.text || '(the page has no visible text)', textBudget, { headRatio: 0.8, hint: 'The page is longer than the limit; read a part with "selector" or scroll.' });
  return { text: head + cut.text + list, truncated: cut.truncated };
}

/**
 * Tool calls whose permission check decided "this submits a form". The agent passes the same argument object to
 * the check and to `execute`, so a call that was approved as a submit may submit, and no other.
 */
const approvedSubmits = new WeakSet<object>();

const schema = z.object({
  action: z.enum(BROWSER_ACTIONS),
  url: z.string().min(1).max(4000).optional().describe('Address to open (action "open")'),
  ref: z.number().int().min(1).optional().describe('Number of a link or control from the last "read"'),
  selector: z.string().min(1).max(500).optional().describe('CSS selector of the element (or, for "read", of the part to read)'),
  text: z.string().min(1).max(500).optional().describe('Visible text or label of the element (or, for "wait", text to wait for)'),
  value: z.string().max(20_000).optional().describe('Text for "fill" and "type"'),
  key: z.string().min(1).max(40).optional().describe('Key for "press": Enter, Tab, Escape, ArrowDown, ... or ctrl+a'),
  submit: z.boolean().optional().describe('Set true when the action submits a form (sign in, send, buy, post). "fill"/"type" then press Enter.'),
  direction: z.enum(['up', 'down', 'left', 'right', 'top', 'bottom']).optional().describe('Scroll direction (default down)'),
  amount: z.number().min(0.1).max(20).optional().describe('Screens to scroll (default 1)'),
  ms: z.number().int().min(0).max(30_000).optional().describe('How long to wait at most (action "wait", default 1000; 10000 when waiting for something)'),
  screenshot: z.boolean().optional().describe('Attach a screenshot of the page after the action'),
  max_chars: z.number().int().min(500).optional().describe('Max characters to return'),
});

type Args = z.infer<typeof schema>;

export function createBrowserTool(provider: BrowserProvider, opts: BrowserToolOptions = {}): Tool<Args> {
  const maxWidth = opts.maxScreenshotWidth ?? 1280;

  /** Does this call submit a form? Explicit `submit`, or what the page says about the element. */
  async function submits(a: Args): Promise<boolean> {
    if (a.submit) return true;
    const b = provider.peek();
    if (!b || b.closed || !b.hasPage()) return false;
    try {
      if (a.action === 'click') return (await b.describe(targetOf(a) ?? {})).submits === true;
      if (a.action === 'press') {
        const k = (a.key ?? '').trim().toLowerCase();
        if (k !== 'enter' && k !== 'return' && k !== 'space' && k !== ' ') return false;
        return (await b.describe(targetOf(a) ?? {}, { enter: k === 'enter' || k === 'return' })).submits === true;
      }
    } catch {
      return false;
    }
    return false;
  }

  return defineTool({
    name: BROWSER_TOOL_NAME,
    description:
      'A real web browser (Chromium) for pages that need JavaScript or interaction. Actions: open (url), read (page text plus numbered links and controls), links, screenshot, click / fill / type / press (target by "ref" from read, "selector" or "text"), scroll, back, forward, wait, close. Set submit: true when an action sends a form; that asks the user first. Only public internet addresses. For plain pages, web_fetch is faster.',
    schema,
    aliases: { uri: 'url', href: 'url', link: 'url', element: 'selector', css: 'selector', label: 'text', input: 'value', keys: 'key', timeout_ms: 'ms', duration_ms: 'ms', scroll_direction: 'direction' },
    risk: (a) => (a.action === 'open' || (INTERACT.has(a.action) && a.submit) ? 'network' : 'read'),
    concurrencySafe: false,
    summarize: (a) => {
      const target = describeTarget(a);
      switch (a.action) {
        case 'open': return `Open ${clip(a.url ? normalizeUrl(a.url) : '?', 200)} in the browser`;
        case 'read': return a.selector ? `Read ${clip(a.selector, 80)} on the page` : 'Read the page';
        case 'links': return 'List the links on the page';
        case 'screenshot': return 'Screenshot the page';
        case 'click': return `Click ${target}${a.submit ? ' (submits a form)' : ''}`;
        case 'fill': return `Fill ${target} with "${clip(a.value ?? '', 60)}"${a.submit ? ' and submit' : ''}`;
        case 'type': return `Type "${clip(a.value ?? '', 60)}" into ${target}${a.submit ? ' and submit' : ''}`;
        case 'press': return `Press ${a.key ?? '?'}${a.ref !== undefined || a.selector || a.text ? ` in ${target}` : ''}`;
        case 'scroll': return a.ref !== undefined || a.selector || a.text ? `Scroll to ${target}` : `Scroll ${a.direction ?? 'down'}`;
        case 'back': return 'Go back';
        case 'forward': return 'Go forward';
        case 'wait': return a.ref !== undefined || a.selector ? `Wait for ${target}` : a.text ? `Wait for the text "${clip(a.text, 60)}"` : `Wait ${a.ms ?? 1000} ms`;
        case 'close': return 'Close the browser';
      }
    },
    permission: async (a) => {
      if (a.action === 'open') return { url: normalizeUrl(a.url ?? '') };
      const host = provider.peek()?.host() || 'page';
      if (INTERACT.has(a.action)) {
        if (await submits(a)) {
          approvedSubmits.add(a);
          return { risk: 'network', key: `submit:${host}` };
        }
        return { key: `${a.action}:${host}` };
      }
      return { key: a.action };
    },
    async execute(a, ctx): Promise<ToolResult> {
      const max = Math.min(a.max_chars ?? ctx.maxOutputChars, ctx.maxOutputChars);
      const allowSubmit = a.submit === true || approvedSubmits.has(a);
      try {
        if (a.action === 'close') {
          const open = provider.peek();
          open?.close();
          return { content: open ? 'Closed the browser.' : 'The browser was not open.' };
        }
        const b = provider.get();
        const since = Date.now();
        const withShot = async (res: ToolResult): Promise<ToolResult> => {
          if (!a.screenshot || !b.hasPage()) return res;
          const shot = await b.screenshot(maxWidth);
          return { ...res, images: [{ mimeType: shot.mimeType, data: shot.data }] };
        };
        const notes = (): string => {
          const out: string[] = [];
          const e = b.events;
          if (e.lastPopup && e.lastPopup.at >= since) out.push(`The page tried to open a new window (${e.lastPopup.url}); popups are not opened. Use "open" with that address if you need it.`);
          if (e.lastDownload && e.lastDownload.at >= since) out.push(`The page started a download (${e.lastDownload.url}); downloads are not saved.`);
          if (e.lastBlocked && e.lastBlocked.at >= since) out.push(`A request was blocked: ${e.lastBlocked.reason} (${clip(e.lastBlocked.url, 200)}).`);
          return out.length ? `\n${out.join('\n')}` : '';
        };
        const after = (what: string, o: InteractOutcome): ToolResult => {
          if (o.blockedSubmit) {
            return {
              isError: true,
              content: `${what}, but that would have submitted a form to ${clip(o.blockedSubmit, 200)}, so the submit was stopped. If sending the form is what you want, repeat the call with "submit": true (the user may be asked first).`,
              meta: { url: b.url(), blockedSubmit: o.blockedSubmit },
            };
          }
          return { content: `${what}.${o.navigated ? ` The page is now ${b.url()} (${clip(b.title() || 'no title', 120)}).` : ''}${notes()}`, meta: { url: b.url(), title: b.title(), navigated: o.navigated } };
        };
        const target = targetOf(a);

        switch (a.action) {
          case 'open': {
            if (!a.url) return { isError: true, content: 'Action "open" needs "url".' };
            const page = await b.open(a.url);
            const r = await b.read({ maxElements: 150 });
            const f = formatRead(r, max);
            return withShot({ content: `Opened.${notes()}\n${f.text}`, meta: { url: page.url, title: page.title, truncated: f.truncated } });
          }
          case 'read': {
            const r = await b.read({ selector: a.selector });
            const f = formatRead(r, max);
            return withShot({ content: f.text, meta: { url: r.url, title: r.title, truncated: f.truncated } });
          }
          case 'links': {
            const links = await b.links();
            const body = links.map((l) => `- ${l.text ? `${clip(l.text, 100)}: ` : ''}${l.href}`).join('\n');
            const cut = truncateMiddle(body || '(no links)', max, { headRatio: 0.9 });
            return { content: `Links on ${b.url()} (${links.length}):\n${cut.text}`, meta: { url: b.url(), count: links.length } };
          }
          case 'screenshot': {
            const shot = await b.screenshot(maxWidth);
            return { content: `Screenshot of ${b.url()} (${shot.width}x${shot.height}).`, images: [{ mimeType: shot.mimeType, data: shot.data }], meta: { url: b.url() } };
          }
          case 'click': {
            if (!target) return { isError: true, content: 'Action "click" needs "ref", "selector" or "text".' };
            const o = await b.click(target, allowSubmit);
            return withShot(after(`Clicked ${o.info.kind} "${clip(o.info.label ?? '', 80)}"`, o));
          }
          case 'fill': {
            if (a.value === undefined) return { isError: true, content: 'Action "fill" needs "value".' };
            if (!target) return { isError: true, content: 'Action "fill" needs "ref", "selector" or "text".' };
            const o = await b.fill(target, a.value, { submit: a.submit === true, allowSubmit });
            return withShot(after(`Filled ${o.info.kind} "${clip(o.info.label ?? '', 80)}"${a.submit ? ' and pressed Enter' : ''}`, o));
          }
          case 'type': {
            if (!a.value) return { isError: true, content: 'Action "type" needs "value".' };
            let o = await b.type(target, a.value, allowSubmit);
            if (a.submit && !o.blockedSubmit && !o.navigated) o = await b.press('Enter', null, allowSubmit);
            return withShot(after(`Typed ${a.value.length} characters${a.submit ? ' and pressed Enter' : ''}`, o));
          }
          case 'press': {
            if (!a.key) return { isError: true, content: 'Action "press" needs "key", e.g. "Enter".' };
            const o = await b.press(a.key, target, allowSubmit);
            return withShot(after(`Pressed ${a.key}`, o));
          }
          case 'scroll': {
            const pos = await b.scroll({ direction: a.direction, amount: a.amount, ...(target ? { target } : {}) });
            const pct = pos.height > pos.view ? Math.round((100 * pos.y) / (pos.height - pos.view)) : 100;
            return withShot({ content: `Scrolled. Now ${Math.min(100, pct)}% down the page (${pos.y}px of ${pos.height}px).`, meta: { url: b.url(), ...pos } });
          }
          case 'back':
          case 'forward': {
            const ok = a.action === 'back' ? await b.back() : await b.forward();
            if (!ok) return { isError: true, content: `There is no page to go ${a.action} to.` };
            return withShot({ content: `Went ${a.action}. The page is now ${b.url()} (${clip(b.title() || 'no title', 120)}).`, meta: { url: b.url() } });
          }
          case 'wait': {
            const elementTarget = a.ref !== undefined ? { ref: a.ref } : a.selector ? { selector: a.selector } : undefined;
            const waitingFor = !!elementTarget || !!a.text;
            const ms = a.ms ?? (waitingFor ? 10_000 : 1000);
            const ok = await b.waitFor({ ...(elementTarget ? { target: elementTarget } : {}), ...(!elementTarget && a.text ? { text: a.text } : {}), ms, signal: ctx.signal });
            if (!waitingFor) return withShot({ content: `Waited ${ms} ms.` });
            return withShot({ isError: !ok, content: ok ? 'It is on the page now.' : `Still not on the page after ${ms} ms.` });
          }
        }
        return { isError: true, content: `Unknown action ${String(a.action)}` };
      } catch (err) {
        if (err instanceof BrowserActionError) return { isError: true, content: err.message };
        return { isError: true, content: `Browser error: ${(err as Error).message}` };
      }
    },
  }) as Tool<Args>;
}
