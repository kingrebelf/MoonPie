/**
 * macOS input backends. Like the Linux ones they only build argument vectors for `execFile` (never a shell).
 *
 *   jxa       `osascript -l JavaScript` with CoreGraphics events (CGEventPost). Ships with every Mac; nothing to
 *             install. The script is a constant per action and every value (coordinates, text, key codes) is
 *             passed as an argument (`run(argv)`), typed text as base64: nothing the model sends becomes code.
 *   cliclick  `cliclick` (Homebrew) when it is installed: mouse moves, clicks, drags and typing. Scrolling, the
 *             middle button and key combinations always go through jxa.
 *
 * Coordinates: CoreGraphics and cliclick work in points (logical pixels of the main display, origin top left),
 * while the controller works in the physical pixels the screenshot is measured in. `toPoints` divides by the
 * display's scale factor (2 on a Retina screen).
 *
 * Permissions: posting events needs Accessibility (System Settings → Privacy & Security → Accessibility) for
 * Moon-Pie; screenshots need Screen Recording. macOS asks the first time; see `MAC_GUIDANCE`.
 */
import { parseCombo, type Modifier } from './keys.js';
import type { Command } from './linux.js';

export type MacBackend = 'jxa' | 'cliclick';

/** Physical pixels -> points. Never negative, never NaN. */
export function toPoints(x: number, y: number, scaleFactor: number): [number, number] {
  const s = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const f = (n: number) => Math.round(Number.isFinite(n) ? Math.max(0, n) / s : 0);
  return [f(x), f(y)];
}

const int = (n: number) => String(Math.round(Number.isFinite(n) ? Math.max(0, n) : 0));
const sint = (n: number) => String(Math.round(Number.isFinite(n) ? n : 0));

/* ------------------------------------------------------------- key codes */

/** macOS virtual key codes (ANSI layout, Events.h kVK_*). */
export const MAC_KEYCODE: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '=': 24, '9': 25, '7': 26, '-': 27, '8': 28, '0': 29, ']': 30,
  o: 31, u: 32, '[': 33, i: 34, p: 35, enter: 36, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44,
  n: 45, m: 46, '.': 47, tab: 48, space: 49, '`': 50, backspace: 51, escape: 53, capslock: 57,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  f13: 105, f14: 107, f15: 113, f16: 106, f17: 64, f18: 79, f19: 80, f20: 90,
  insert: 114, home: 115, pageup: 116, delete: 117, end: 119, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
};

/** CGEventFlags for each modifier. `meta` (cmd, command, super, win) is the Command key; `alt` is Option. */
export const MAC_FLAG: Record<Modifier, number> = { shift: 0x20000, ctrl: 0x40000, alt: 0x80000, meta: 0x100000 };
/** Key codes of the modifier keys themselves, for a bare modifier press. */
const MAC_MOD_KEY: Record<Modifier, number> = { shift: 56, ctrl: 59, alt: 58, meta: 55 };

const SHIFTED: Record<string, string> = {
  '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=',
  '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};

/** A combo as one key code plus CGEventFlags. A bare modifier press is that modifier's own key. */
export function macKey(combo: string): { keyCode: number; flags: number } {
  const { modifiers, key } = parseCombo(combo);
  const mods = new Set(modifiers);
  let keyCode: number | undefined;
  if (key === null) {
    const last = modifiers[modifiers.length - 1]!;
    keyCode = MAC_MOD_KEY[last];
    mods.delete(last);
  } else {
    let base = key.length === 1 ? key.toLowerCase() : key;
    if (key.length === 1 && SHIFTED[key]) {
      base = SHIFTED[key]!;
      mods.add('shift');
    } else if (key.length === 1 && key !== key.toLowerCase()) mods.add('shift');
    keyCode = MAC_KEYCODE[base];
    if (keyCode === undefined) throw new Error(`The key "${key}" cannot be sent on macOS. Use the type action for text.`);
  }
  let flags = 0;
  for (const m of mods) flags |= MAC_FLAG[m];
  return { keyCode, flags };
}

/* ------------------------------------------------------------------- JXA */

/**
 * JXA programs. Each is a constant; values arrive in `argv` (strings). CGEventCreateScrollWheelEvent2 is used
 * instead of the variadic CGEventCreateScrollWheelEvent, which the JavaScript bridge cannot call.
 * Mouse event types: 1/2 left down/up, 3/4 right, 25/26 other (middle), 5 moved, 6 left dragged.
 */
const PRELUDE = "ObjC.import('CoreGraphics');const N=Number;const post=(e)=>$.CGEventPost(0,e);const pause=(ms)=>delay(ms/1000);const pt=(x,y)=>({x:N(x),y:N(y)});";

export const JXA = {
  move: `function run(argv){${PRELUDE}post($.CGEventCreateMouseEvent(null,5,pt(argv[0],argv[1]),0));return ''}`,
  /** argv: x, y, button (left|right|middle), count. */
  click: `function run(argv){${PRELUDE}const p=pt(argv[0],argv[1]);const b=argv[2];const n=N(argv[3]);const down=b==='right'?3:b==='middle'?25:1;const up=b==='right'?4:b==='middle'?26:2;const btn=b==='right'?1:b==='middle'?2:0;post($.CGEventCreateMouseEvent(null,5,p,0));pause(30);for(let i=1;i<=n;i++){const d=$.CGEventCreateMouseEvent(null,down,p,btn);$.CGEventSetIntegerValueField(d,1,i);post(d);pause(20);const u=$.CGEventCreateMouseEvent(null,up,p,btn);$.CGEventSetIntegerValueField(u,1,i);post(u);if(i<n)pause(80)}return ''}`,
  /** argv: x1, y1, x2, y2. */
  drag: `function run(argv){${PRELUDE}const a=pt(argv[0],argv[1]);const b=pt(argv[2],argv[3]);const m=pt((a.x+b.x)/2,(a.y+b.y)/2);post($.CGEventCreateMouseEvent(null,5,a,0));pause(60);post($.CGEventCreateMouseEvent(null,1,a,0));pause(120);post($.CGEventCreateMouseEvent(null,6,m,0));pause(60);post($.CGEventCreateMouseEvent(null,6,b,0));pause(120);post($.CGEventCreateMouseEvent(null,2,b,0));return ''}`,
  /** argv: x, y, vertical, horizontal (line units; positive = up / left, as CoreGraphics counts). */
  scroll: `function run(argv){${PRELUDE}post($.CGEventCreateMouseEvent(null,5,pt(argv[0],argv[1]),0));pause(30);post($.CGEventCreateScrollWheelEvent2(null,1,2,N(argv[2]),N(argv[3]),0));return ''}`,
  /** argv: key code, flags. */
  key: `function run(argv){${PRELUDE}const k=N(argv[0]);const f=N(argv[1]);const d=$.CGEventCreateKeyboardEvent(null,k,true);$.CGEventSetFlags(d,f);post(d);pause(15);const u=$.CGEventCreateKeyboardEvent(null,k,false);$.CGEventSetFlags(u,f);post(u);return ''}`,
  /** argv: the text as base64 of UTF-8. Each UTF-16 unit is posted as a Unicode keyboard event; newline is Return. */
  type: `function run(argv){${PRELUDE}ObjC.import('Foundation');const data=$.NSData.alloc.initWithBase64EncodedStringOptions(argv[0],0);const s=$.NSString.alloc.initWithDataEncoding(data,4);const n=N(s.length);for(let i=0;i<n;i++){const c=N(s.characterAtIndex(i));if(c===13)continue;if(c===10){post($.CGEventCreateKeyboardEvent(null,36,true));post($.CGEventCreateKeyboardEvent(null,36,false));pause(8);continue}const d=$.CGEventCreateKeyboardEvent(null,0,true);$.CGEventKeyboardSetUnicodeString(d,1,[c]);post(d);const u=$.CGEventCreateKeyboardEvent(null,0,false);$.CGEventKeyboardSetUnicodeString(u,1,[c]);post(u);pause(8)}return ''}`,
  cursor: `function run(argv){${PRELUDE}const p=$.CGEventGetLocation($.CGEventCreate(null));return Math.round(p.x)+','+Math.round(p.y)}`,
} as const;

const osa = (script: string, args: string[], settleMs?: number): Command => ({ file: 'osascript', args: ['-l', 'JavaScript', '-e', script, ...args], ...(settleMs ? { settleMs } : {}) });

export function utf8Base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** All coordinates in points (see `toPoints`). */
export const jxa = {
  move(x: number, y: number): Command[] {
    return [osa(JXA.move, [int(x), int(y)])];
  },
  click(x: number, y: number, button: 'left' | 'right' | 'middle', count: 1 | 2): Command[] {
    return [osa(JXA.click, [int(x), int(y), button, String(count)])];
  },
  drag(fromX: number, fromY: number, toX: number, toY: number): Command[] {
    return [osa(JXA.drag, [int(fromX), int(fromY), int(toX), int(toY)])];
  },
  /** dy > 0 scrolls down, dx > 0 right (the harness convention); CoreGraphics counts the other way, so both flip. */
  scroll(x: number, y: number, dx: number, dy: number): Command[] {
    const clamp = (n: number) => Math.max(-50, Math.min(50, Math.round(Number.isFinite(n) ? n : 0)));
    return [osa(JXA.scroll, [int(x), int(y), sint(-clamp(dy)), sint(-clamp(dx))])];
  },
  type(text: string): Command[] {
    return [osa(JXA.type, [utf8Base64(text)])];
  },
  key(combo: string): Command[] {
    const { keyCode, flags } = macKey(combo);
    return [osa(JXA.key, [String(keyCode), String(flags)])];
  },
  cursor(): Command {
    return osa(JXA.cursor, []);
  },
  parseCursor(stdout: string): { x: number; y: number } {
    const m = /(-?\d+)\s*,\s*(-?\d+)/.exec(stdout);
    if (!m) throw new Error('macOS did not report the pointer position.');
    return { x: Number(m[1]), y: Number(m[2]) };
  },
};

/** cliclick for what it does well; everything else falls back to jxa. */
export const cliclick = {
  move(x: number, y: number): Command[] {
    return [{ file: 'cliclick', args: [`m:${int(x)},${int(y)}`] }];
  },
  click(x: number, y: number, button: 'left' | 'right' | 'middle', count: 1 | 2): Command[] {
    if (button === 'middle') return jxa.click(x, y, button, count);
    const verb = button === 'right' ? 'rc' : count === 2 ? 'dc' : 'c';
    return [{ file: 'cliclick', args: [`${verb}:${int(x)},${int(y)}`] }];
  },
  drag(fromX: number, fromY: number, toX: number, toY: number): Command[] {
    return [{ file: 'cliclick', args: ['-w', '60', `dd:${int(fromX)},${int(fromY)}`, `dm:${int((fromX + toX) / 2)},${int((fromY + toY) / 2)}`, `dm:${int(toX)},${int(toY)}`, `du:${int(toX)},${int(toY)}`] }];
  },
  scroll: jxa.scroll,
  /** `t:` takes the rest of the argument literally; an argv entry is never split or interpreted by a shell. */
  type(text: string): Command[] {
    const lines = text.replace(/\r/g, '').split('\n');
    const args: string[] = [];
    lines.forEach((line, i) => {
      if (i > 0) args.push('kp:return');
      if (line) args.push(`t:${line}`);
    });
    return args.length ? [{ file: 'cliclick', args }] : [];
  },
  key: jxa.key,
  cursor(): Command {
    return { file: 'cliclick', args: ['p'] };
  },
  parseCursor: jxa.parseCursor,
};

export function macInput(backend: MacBackend) {
  return backend === 'cliclick' ? cliclick : jxa;
}

/** Plain-words help for the two macOS permission prompts, shown on the Computer screen. */
export const MAC_GUIDANCE = [
  'Screen Recording: the first screenshot makes macOS ask. Allow Moon-Pie in System Settings → Privacy & Security → Screen Recording, then quit and reopen Moon-Pie (macOS applies it at the next start).',
  'Accessibility: mouse and keyboard need Moon-Pie ticked in System Settings → Privacy & Security → Accessibility. macOS asks on the first click or key press; without it the actions do nothing.',
  'Key names: cmd (Command), alt or option, ctrl (Control), shift. Shortcuts on a Mac use cmd, so copy is cmd+c.',
];

export const MAC_SETTINGS_URL = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
} as const;
