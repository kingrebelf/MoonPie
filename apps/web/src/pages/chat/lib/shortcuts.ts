/** Keyboard shortcuts of the chat page: one table for the handler and for the dialog that lists them. Pure. */

export type ShortcutId = 'new' | 'incognito' | 'focus' | 'search' | 'find' | 'stop' | 'sidebar' | 'info' | 'instructions' | 'help';

export interface Shortcut {
  id: ShortcutId;
  label: string;
  /** Keys as shown (Mod is Ctrl, or ⌘ on a Mac). Alternatives are separate entries of the outer list. */
  keys: string[][];
}

export const SHORTCUTS: readonly Shortcut[] = [
  { id: 'new', label: 'New chat', keys: [['Mod', 'Shift', 'O']] },
  { id: 'incognito', label: 'New incognito chat (nothing is kept)', keys: [['Mod', 'Shift', 'L']] },
  { id: 'focus', label: 'Write a message', keys: [['/'], ['Shift', 'Esc']] },
  { id: 'search', label: 'Search chats', keys: [['Mod', 'Shift', 'F']] },
  { id: 'find', label: 'Find in this chat (press again in the find field for the browser\'s find)', keys: [['Mod', 'F']] },
  { id: 'stop', label: 'Stop the answer', keys: [['Esc']] },
  { id: 'sidebar', label: 'Show or hide the chat list', keys: [['Mod', 'Shift', 'S']] },
  { id: 'info', label: 'Show or hide the chat info (context, model, outputs)', keys: [['Mod', '.']] },
  { id: 'instructions', label: 'Instructions for this chat', keys: [['Mod', 'Shift', 'I']] },
  { id: 'help', label: 'This list', keys: [['?'], ['Mod', '/']] },
];

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface KeyContext {
  /** The event started in a text field (input, textarea, select, contenteditable). */
  typing: boolean;
  /** An answer is streaming in the conversation on screen. */
  running: boolean;
  /** A dialog, drawer or menu is open: only it should react to keys. */
  overlay: boolean;
}

/**
 * Which shortcut a key press is, if any. Single keys (`/`, `?`) only count outside text fields; `Esc` stops an
 * answer only when nothing else on the page wants the key (no overlay open).
 */
export function matchShortcut(e: KeyLike, ctx: KeyContext): ShortcutId | null {
  if (ctx.overlay || e.altKey) return null;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (mod && e.shiftKey) {
    if (k === 'o') return 'new';
    if (k === 'l') return 'incognito';
    if (k === 'f') return 'search';
    if (k === 's') return 'sidebar';
    if (k === 'i') return 'instructions';
    return null;
  }
  if (mod) return k === '/' ? 'help' : k === '.' ? 'info' : k === 'f' ? 'find' : null;
  if (e.key === 'Escape') return e.shiftKey ? 'focus' : ctx.running ? 'stop' : null;
  if (ctx.typing) return null;
  if (k === '/') return 'focus';
  if (k === '?') return 'help';
  return null;
}

/** `Mod` as this platform writes it (shared with the app shell: @moonpie/ui lib/platform.ts). */
export { keyLabel } from '@moonpie/ui';
