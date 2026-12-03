/**
 * Key-combination parsing shared by every input backend. The model writes combos such as `Enter`, `ctrl+c`,
 * `cmd+shift+p` or `Alt+F4`; this turns them into a list of modifiers and one key, in canonical names, which each
 * backend then maps to its own vocabulary (X keysyms, Linux input codes, Windows virtual-key codes).
 */

export type Modifier = 'ctrl' | 'alt' | 'shift' | 'meta';

export interface ParsedCombo {
  modifiers: Modifier[];
  /** Canonical key name (`enter`, `a`, `f5`, `pageup`, ...) or a single character. Null for a bare modifier press. */
  key: string | null;
}

const MODIFIERS: Record<string, Modifier> = {
  ctrl: 'ctrl', control: 'ctrl', ctl: 'ctrl',
  alt: 'alt', option: 'alt', opt: 'alt',
  shift: 'shift',
  meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta', win: 'meta', windows: 'meta',
};

const ALIASES: Record<string, string> = {
  return: 'enter', enter: 'enter', kp_enter: 'enter',
  esc: 'escape', escape: 'escape',
  tab: 'tab',
  space: 'space', spacebar: 'space', ' ': 'space',
  backspace: 'backspace', bksp: 'backspace', back: 'backspace',
  delete: 'delete', del: 'delete',
  insert: 'insert', ins: 'insert',
  up: 'up', arrowup: 'up', down: 'down', arrowdown: 'down', left: 'left', arrowleft: 'left', right: 'right', arrowright: 'right',
  home: 'home', end: 'end',
  pageup: 'pageup', page_up: 'pageup', pgup: 'pageup', prior: 'pageup',
  pagedown: 'pagedown', page_down: 'pagedown', pgdn: 'pagedown', pgdown: 'pagedown', next: 'pagedown',
  capslock: 'capslock', caps_lock: 'capslock',
  printscreen: 'printscreen', print: 'printscreen', prtsc: 'printscreen',
  menu: 'menu', apps: 'menu',
  plus: '+', minus: '-', comma: ',', period: '.', dot: '.', slash: '/', backslash: '\\', semicolon: ';', equal: '=', equals: '=',
};

export const NAMED_KEYS = new Set(Object.values(ALIASES).filter((k) => k.length > 1));

export class KeyComboError extends Error {}

/** Parse `ctrl+shift+p`. A trailing `+` means the plus key itself (`ctrl++`). */
export function parseCombo(combo: string): ParsedCombo {
  const raw = combo.trim();
  if (!raw) throw new KeyComboError('Empty key combination.');
  if (raw.length > 64) throw new KeyComboError('Key combination is too long.');
  const parts: string[] = [];
  let rest = raw;
  if (rest.length > 1 && rest.endsWith('++')) {
    rest = rest.slice(0, -2);
    parts.push(...rest.split('+').filter(Boolean), '+');
  } else if (rest === '+') parts.push('+');
  else parts.push(...rest.split(/[+]/).map((p) => p.trim()).filter(Boolean));

  const modifiers: Modifier[] = [];
  let key: string | null = null;
  parts.forEach((part, index) => {
    const lower = part.toLowerCase();
    const mod = MODIFIERS[lower];
    const last = index === parts.length - 1;
    if (!last) {
      if (!mod) throw new KeyComboError(`"${combo}" names more than one key. Send one key with optional modifiers, e.g. ctrl+c.`);
      if (!modifiers.includes(mod)) modifiers.push(mod);
      return;
    }
    if (mod) {
      // A bare modifier press such as "shift" or "ctrl+alt".
      if (!modifiers.includes(mod)) modifiers.push(mod);
    } else if (ALIASES[lower]) key = ALIASES[lower]!;
    else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) key = lower;
    else if ([...part].length === 1) key = modifiers.length ? lower : part;
    else throw new KeyComboError(`Unknown key "${part}".`);
  });
  if (key === null && modifiers.length === 0) throw new KeyComboError(`"${combo}" names no key.`);
  return { modifiers, key };
}
