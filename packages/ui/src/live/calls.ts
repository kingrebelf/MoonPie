/**
 * Live calls kept like chats: each call's transcript, character and attitude, so the list shows past calls and any of
 * them can be read again or carried on. Where they are kept is the app's choice (`LiveBackend.calls`): the web app
 * keeps them with the user's chat history on the server, the desktop app on the computer (`localCallStore`).
 */
import type { Meeting } from './meeting';
import type { Attitude } from './personas';

export interface CallLine {
  who: 'you' | 'them';
  text: string;
  cut?: boolean;
  /** Full answer from the working agent, shown as Markdown. */
  agent?: boolean;
  role?: string;
  conclusion?: boolean;
  /** Which character said it (they can be switched mid-call). */
  persona?: string;
}

export interface SavedCall {
  id: string;
  title: string;
  persona: string;
  attitude?: Attitude;
  createdAt: number;
  updatedAt: number;
  lines: CallLine[];
  sessionId?: string;
  meeting?: Meeting;
}

export interface CallSummary {
  id: string;
  title: string;
  persona: string;
  createdAt: number;
  updatedAt: number;
  lines: number;
}

export interface CallStore {
  list(): Promise<CallSummary[]>;
  load(id: string): Promise<SavedCall | null>;
  save(call: SavedCall): Promise<void>;
  remove(id: string): Promise<void>;
}

/** Call ids: also the chat-history ids on the server, where this prefix distinguishes them from ordinary chats. */
export const CALL_ID_PREFIX = 'live_';

/** A new call id. It names the character it started with, so a list of bare ids can show who it was with. */
export function newCallId(persona?: string): string {
  const who = persona && /^[a-z0-9]{1,20}$/.test(persona) ? `${persona}-` : '';
  return `${CALL_ID_PREFIX}${who}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** The character a call id names (`newCallId`), if any. */
export function callPersona(id: string): string | null {
  return new RegExp(`^${CALL_ID_PREFIX}([a-z0-9]{1,20})-`).exec(id)?.[1] ?? null;
}

/** A title from what the user first asked for, or the character's name. */
export function callTitle(lines: readonly CallLine[], personaName: string): string {
  const first = lines.find((l) => l.who === 'you' && l.text.trim());
  if (!first) return `Call with ${personaName}`;
  const t = first.text.trim().replace(/\s+/g, ' ');
  return t.length > 70 ? `${t.slice(0, 67).trimEnd()}...` : t;
}

export function summarize(call: SavedCall): CallSummary {
  return { id: call.id, title: call.title, persona: call.meeting ? 'meeting' : call.persona, createdAt: call.createdAt, updatedAt: call.updatedAt, lines: call.lines.length };
}

/** Calls kept in this browser's / app's storage (the desktop app, and the web app's fallback). */
export function localCallStore(key = 'moonpie.live.calls', storage: Storage | null = typeof localStorage === 'undefined' ? null : localStorage): CallStore {
  const read = (): SavedCall[] => {
    try {
      const v = JSON.parse(storage?.getItem(key) ?? '[]') as unknown;
      return Array.isArray(v) ? (v as SavedCall[]) : [];
    } catch {
      return [];
    }
  };
  const write = (calls: SavedCall[]): void => {
    try {
      // Newest 200 calls.
      storage?.setItem(key, JSON.stringify(calls.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200)));
    } catch {
      /* storage full: the call is still on screen */
    }
  };
  return {
    list: async () => read().sort((a, b) => b.updatedAt - a.updatedAt).map(summarize),
    load: async (id) => read().find((c) => c.id === id) ?? null,
    save: async (call) => write([call, ...read().filter((c) => c.id !== call.id)]),
    remove: async (id) => write(read().filter((c) => c.id !== id)),
  };
}
