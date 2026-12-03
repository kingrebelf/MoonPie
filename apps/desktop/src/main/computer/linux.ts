/**
 * Linux input backends. Both build argument vectors that are passed to `execFile` (never through a shell), so
 * text typed by the model cannot be interpreted as a command.
 *
 *   xdotool  X11 (and XWayland windows). Needs the `xdotool` package.
 *   ydotool  Wayland and X11 through /dev/uinput. Needs `ydotool` and a running `ydotoold`.
 */
import { parseCombo, type Modifier } from './keys.js';

export interface Command {
  file: string;
  args: string[];
  /** Milliseconds to wait after the command. */
  settleMs?: number;
}

const int = (n: number) => String(Math.round(Number.isFinite(n) ? Math.max(0, n) : 0));

/* ------------------------------------------------------------------ xdotool */

const X_BUTTON = { left: '1', middle: '2', right: '3' } as const;
const X_MOD: Record<Modifier, string> = { ctrl: 'ctrl', alt: 'alt', shift: 'shift', meta: 'super' };
const X_KEY: Record<string, string> = {
  enter: 'Return', escape: 'Escape', tab: 'Tab', space: 'space', backspace: 'BackSpace', delete: 'Delete', insert: 'Insert',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'Page_Up', pagedown: 'Page_Down',
  capslock: 'Caps_Lock', printscreen: 'Print', menu: 'Menu',
  '+': 'plus', '-': 'minus', ',': 'comma', '.': 'period', '/': 'slash', '\\': 'backslash', ';': 'semicolon', '=': 'equal',
  "'": 'apostrophe', '`': 'grave', '[': 'bracketleft', ']': 'bracketright', '*': 'asterisk', '#': 'numbersign', '@': 'at',
  '!': 'exclam', '?': 'question', ':': 'colon', '"': 'quotedbl', '<': 'less', '>': 'greater', '(': 'parenleft', ')': 'parenright',
  '{': 'braceleft', '}': 'braceright', '|': 'bar', '&': 'ampersand', '%': 'percent', '$': 'dollar', '^': 'asciicircum', '~': 'asciitilde', '_': 'underscore',
};

export function xdotoolKeysym(key: string): string {
  if (X_KEY[key]) return X_KEY[key]!;
  if (/^f\d+$/.test(key)) return key.toUpperCase();
  if (/^[A-Za-z0-9]$/.test(key)) return key;
  // Any other single character: xdotool accepts a Unicode keysym.
  return `U${key.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

export const xdotool = {
  move(x: number, y: number): Command[] {
    return [{ file: 'xdotool', args: ['mousemove', '--sync', int(x), int(y)] }];
  },
  click(x: number, y: number, button: 'left' | 'right' | 'middle', count: 1 | 2): Command[] {
    return [{ file: 'xdotool', args: ['mousemove', '--sync', int(x), int(y), 'click', '--repeat', String(count), '--delay', '90', X_BUTTON[button]] }];
  },
  drag(fromX: number, fromY: number, toX: number, toY: number): Command[] {
    return [
      { file: 'xdotool', args: ['mousemove', '--sync', int(fromX), int(fromY), 'mousedown', '1'], settleMs: 120 },
      // Move through the midpoint first: many apps only start a drag after they see motion.
      { file: 'xdotool', args: ['mousemove', '--sync', int((fromX + toX) / 2), int((fromY + toY) / 2)], settleMs: 60 },
      { file: 'xdotool', args: ['mousemove', '--sync', int(toX), int(toY)], settleMs: 120 },
      { file: 'xdotool', args: ['mouseup', '1'] },
    ];
  },
  /** Wheel notches: button 4 up, 5 down, 6 left, 7 right. */
  scroll(x: number, y: number, dx: number, dy: number): Command[] {
    const cmds: Command[] = [{ file: 'xdotool', args: ['mousemove', '--sync', int(x), int(y)] }];
    const notch = (n: number, neg: string, pos: string) => {
      const count = Math.min(50, Math.abs(Math.round(n)));
      if (count > 0) cmds.push({ file: 'xdotool', args: ['click', '--repeat', String(count), '--delay', '25', n < 0 ? neg : pos] });
    };
    notch(dy, '4', '5');
    notch(dx, '6', '7');
    return cmds;
  },
  type(text: string): Command[] {
    // `--` ends option parsing, so text that starts with a dash is typed, not parsed.
    return [{ file: 'xdotool', args: ['type', '--clearmodifiers', '--delay', '12', '--', text] }];
  },
  key(combo: string): Command[] {
    const { modifiers, key } = parseCombo(combo);
    const chord = [...modifiers.map((m) => X_MOD[m]), ...(key ? [xdotoolKeysym(key)] : [])].join('+');
    return [{ file: 'xdotool', args: ['key', '--clearmodifiers', '--', chord] }];
  },
  cursor(): Command {
    return { file: 'xdotool', args: ['getmouselocation', '--shell'] };
  },
  parseCursor(stdout: string): { x: number; y: number } {
    const x = /^X=(-?\d+)/m.exec(stdout);
    const y = /^Y=(-?\d+)/m.exec(stdout);
    if (!x || !y) throw new Error('xdotool did not report the pointer position.');
    return { x: Number(x[1]), y: Number(y[1]) };
  },
};

/* ------------------------------------------------------------------ ydotool */

/** Linux input event codes (input-event-codes.h) for a US layout. */
const Y_CODE: Record<string, number> = {
  escape: 1, '1': 2, '2': 3, '3': 4, '4': 5, '5': 6, '6': 7, '7': 8, '8': 9, '9': 10, '0': 11, '-': 12, '=': 13, backspace: 14, tab: 15,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25, '[': 26, ']': 27, enter: 28,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38, ';': 39, "'": 40, '`': 41, '\\': 43,
  z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50, ',': 51, '.': 52, '/': 53, space: 57, capslock: 58,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66, f9: 67, f10: 68, f11: 87, f12: 88,
  home: 102, up: 103, pageup: 104, left: 105, right: 106, end: 107, down: 108, pagedown: 109, insert: 110, delete: 111,
  printscreen: 99, menu: 127,
};
const Y_MOD: Record<Modifier, number> = { ctrl: 29, shift: 42, alt: 56, meta: 125 };
/** Characters that need Shift on a US layout, mapped to their base key. */
const Y_SHIFTED: Record<string, string> = {
  '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=',
  '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};
const Y_CLICK = { left: '0xC0', right: '0xC1', middle: '0xC2' } as const;

export const ydotool = {
  move(x: number, y: number): Command[] {
    return [{ file: 'ydotool', args: ['mousemove', '--absolute', '-x', int(x), '-y', int(y)] }];
  },
  click(x: number, y: number, button: 'left' | 'right' | 'middle', count: 1 | 2): Command[] {
    return [
      { file: 'ydotool', args: ['mousemove', '--absolute', '-x', int(x), '-y', int(y)], settleMs: 40 },
      { file: 'ydotool', args: ['click', '--repeat', String(count), '--next-delay', '90', Y_CLICK[button]] },
    ];
  },
  drag(fromX: number, fromY: number, toX: number, toY: number): Command[] {
    return [
      { file: 'ydotool', args: ['mousemove', '--absolute', '-x', int(fromX), '-y', int(fromY)], settleMs: 60 },
      { file: 'ydotool', args: ['click', '0x40'], settleMs: 120 },
      { file: 'ydotool', args: ['mousemove', '--absolute', '-x', int((fromX + toX) / 2), '-y', int((fromY + toY) / 2)], settleMs: 60 },
      { file: 'ydotool', args: ['mousemove', '--absolute', '-x', int(toX), '-y', int(toY)], settleMs: 120 },
      { file: 'ydotool', args: ['click', '0x80'] },
    ];
  },
  /** ydotool wheel: positive y scrolls up, so the sign of dy is flipped. */
  scroll(x: number, y: number, dx: number, dy: number): Command[] {
    const clamp = (n: number) => Math.max(-50, Math.min(50, Math.round(n)));
    return [
      { file: 'ydotool', args: ['mousemove', '--absolute', '-x', int(x), '-y', int(y)], settleMs: 40 },
      { file: 'ydotool', args: ['mousemove', '--wheel', '-x', String(clamp(dx)), '-y', String(-clamp(dy))] },
    ];
  },
  type(text: string): Command[] {
    return [{ file: 'ydotool', args: ['type', '--key-delay', '12', '--', text] }];
  },
  key(combo: string): Command[] {
    const { modifiers, key } = parseCombo(combo);
    const mods = [...modifiers];
    let code: number | undefined;
    if (key !== null) {
      let base = key.length === 1 ? key.toLowerCase() : key;
      if (key.length === 1 && Y_SHIFTED[key]) {
        base = Y_SHIFTED[key]!;
        if (!mods.includes('shift')) mods.push('shift');
      } else if (key.length === 1 && key !== key.toLowerCase() && !mods.includes('shift')) mods.push('shift');
      code = Y_CODE[base];
      if (code === undefined) throw new Error(`The key "${key}" cannot be sent with ydotool. Use the type action for text.`);
    }
    const seq = [...mods.map((m) => `${Y_MOD[m]}:1`), ...(code !== undefined ? [`${code}:1`, `${code}:0`] : []), ...mods.reverse().map((m) => `${Y_MOD[m]}:0`)];
    return [{ file: 'ydotool', args: ['key', ...seq] }];
  },
};

export type LinuxBackend = 'xdotool' | 'ydotool';

export interface LinuxProbe {
  sessionType: string | undefined;
  waylandDisplay: string | undefined;
  display: string | undefined;
  hasXdotool: boolean;
  hasYdotool: boolean;
  ydotoolSocket: boolean;
}

/** Decide which backend to use and what to tell the user when none works. Pure, so it can be tested. */
export function chooseLinuxBackend(p: LinuxProbe): { session: 'x11' | 'wayland' | 'headless'; backend: LinuxBackend | null; detail: string; guidance: string[] } {
  const wayland = p.sessionType === 'wayland' || (!!p.waylandDisplay && p.sessionType !== 'x11');
  const x11 = !wayland && !!p.display;
  if (!wayland && !x11) {
    return { session: 'headless', backend: null, detail: 'No graphical session was found (neither DISPLAY nor WAYLAND_DISPLAY is set).', guidance: ['Computer control needs a desktop session. Start Moon-Pie from your desktop, not from a plain SSH shell.'] };
  }
  if (x11) {
    if (p.hasXdotool) return { session: 'x11', backend: 'xdotool', detail: 'Mouse and keyboard through xdotool.', guidance: [] };
    if (p.hasYdotool && p.ydotoolSocket) return { session: 'x11', backend: 'ydotool', detail: 'Mouse and keyboard through ydotool (xdotool is not installed).', guidance: ['Install xdotool for exact pointer positions: sudo apt install xdotool'] };
    return {
      session: 'x11',
      backend: null,
      detail: 'xdotool is not installed.',
      guidance: ['Install xdotool, then reopen this page: sudo apt install xdotool   (Fedora: sudo dnf install xdotool, Arch: sudo pacman -S xdotool)'],
    };
  }
  const guidance = [
    'Wayland does not let one app move the pointer of another. Input goes through ydotool, which talks to the kernel input layer.',
    'Screenshots on Wayland go through the desktop portal: the system asks you once which screen to share.',
    'The agent cannot read the pointer position on Wayland.',
  ];
  if (p.hasYdotool && p.ydotoolSocket) return { session: 'wayland', backend: 'ydotool', detail: 'Mouse and keyboard through ydotool.', guidance };
  if (p.hasYdotool) {
    return {
      session: 'wayland',
      backend: null,
      detail: 'ydotool is installed but its daemon (ydotoold) is not running.',
      guidance: ['Start the daemon: systemctl --user enable --now ydotool   (or run: ydotoold &). Your user needs access to /dev/uinput.', ...guidance],
    };
  }
  return {
    session: 'wayland',
    backend: null,
    detail: 'ydotool is not installed.',
    guidance: ['Install ydotool and start its daemon: sudo apt install ydotool && systemctl --user enable --now ydotool', 'Or log in to an X11 ("Xorg") session and install xdotool, which needs no daemon.', ...guidance],
  };
}
