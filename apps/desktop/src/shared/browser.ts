/**
 * The agent browser (the `browser` tool of desktop sessions): what the renderer may ask about it, and small pure
 * helpers the transcript uses to label browser tool calls.
 */
import { z } from 'zod';

export interface BrowserTabInfo {
  sessionId: string;
  url: string;
  title: string;
  /** The window is on screen (the user is watching). */
  visible: boolean;
  /** Milliseconds since the agent last used it. */
  idleMs: number;
}

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const sessionId = z.string().min(1).max(200);

export const browserApi = {
  /** The open agent browsers, one per session at most. */
  'browser.list': ch<BrowserTabInfo[]>()(z.undefined().or(z.null()).optional()),
  /** Bring a session's browser window on screen so you can watch it. False when it is not open. */
  'browser.show': ch<boolean>()(z.object({ sessionId })),
  /** Close a session's browser (the agent opens a new one when it needs it again). */
  'browser.close': ch<boolean>()(z.object({ sessionId })),
} as const;

export type BrowserChannel = keyof typeof browserApi;

/** Plain-English label of a `browser` tool call for the transcript. */
export function browserCallLabel(a: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
  const cut = (v: string, n: number) => (v.length > n ? `${v.slice(0, n - 1)}…` : v);
  const target = a.ref !== undefined ? `#${s(a.ref)}` : a.selector ? cut(s(a.selector), 60) : a.text ? `"${cut(s(a.text), 60)}"` : '';
  const submit = a.submit === true ? ' and submit' : '';
  switch (a.action) {
    case 'open':
      return s(a.url);
    case 'read':
      return a.selector ? `Read ${cut(s(a.selector), 60)}` : 'Read the page';
    case 'links':
      return 'List links';
    case 'screenshot':
      return 'Screenshot';
    case 'click':
      return `Click ${target || '?'}${a.submit === true ? ' (submit)' : ''}`;
    case 'fill':
      return `Fill ${target || '?'}${submit}`;
    case 'type':
      return `Type into ${target || 'the focused field'}${submit}`;
    case 'press':
      return `Press ${s(a.key)}${target ? ` in ${target}` : ''}`;
    case 'scroll':
      return target ? `Scroll to ${target}` : `Scroll ${s(a.direction) || 'down'}`;
    case 'back':
      return 'Go back';
    case 'forward':
      return 'Go forward';
    case 'wait':
      return target ? `Wait for ${target}` : `Wait ${s(a.ms) || '1000'} ms`;
    case 'close':
      return 'Close the browser';
    default:
      return s(a.action);
  }
}
