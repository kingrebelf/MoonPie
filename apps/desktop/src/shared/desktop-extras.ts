/**
 * Desktop extras (docs/DESKTOP.md "Desktop extras"): start at login, keep the computer awake, the quick-ask hotkey and
 * window, the extra tray items, `moonpie://new` links and the display computer control uses.
 *
 * Pure functions and the IPC channels of the feature (no Electron, no Node), shared by main and the renderer and
 * unit-tested in test/desktop-extras.test.ts. The Electron side is main/desktop-extras.ts.
 */
import { z } from 'zod';
import { cleanServerAddress, DEEP_LINK_SCHEME } from './deeplink.js';

/* ------------------------------------------------------------------ settings */

/** `runs`: while an agent, fleet or scheduled run works. `runs-and-schedules`: also shortly before a schedule is due. */
export type KeepAwakeMode = 'off' | 'runs' | 'runs-and-schedules';
export const KEEP_AWAKE_MODES: { id: KeepAwakeMode; label: string; hint: string }[] = [
  { id: 'off', label: 'Off', hint: 'The computer sleeps as it normally would, even in the middle of a run.' },
  { id: 'runs', label: 'During runs', hint: 'Stays awake while an agent, fleet or scheduled run is working. The screen may still turn off.' },
  { id: 'runs-and-schedules', label: 'Runs and schedules', hint: 'Also stays awake in the 20 minutes before a local schedule is due, so it can start on time.' },
];

export interface DesktopSettings {
  /** Start Moon-Pie when you log in to this computer. */
  openAtLogin: boolean;
  /** When started at login: only the tray icon, no window. */
  startHidden: boolean;
  keepAwake: KeepAwakeMode;
  /** Global shortcut that opens the quick-ask window; null = off. */
  quickAskHotkey: string | null;
  /** Folder a quick question works in; null = the most recent folder, else the home folder. */
  quickAskFolder: string | null;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = { openAtLogin: false, startHidden: true, keepAwake: 'runs', quickAskHotkey: null, quickAskFolder: null };

/** Suggested quick-ask shortcut (offered in Settings, never registered unasked). */
export function suggestedQuickAskHotkey(platform: string): string {
  return platform === 'darwin' ? 'Command+Shift+Space' : 'Control+Alt+Space';
}

const ACCEL_MODS = new Set(['Control', 'Ctrl', 'CommandOrControl', 'CmdOrCtrl', 'Alt', 'AltGr', 'Shift', 'Super', 'Meta', 'Command', 'Cmd', 'Option']);
const ACCEL_KEY = /^([A-Z0-9]|F([1-9]|1[0-9]|2[0-4])|Escape|Esc|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Pause|PrintScreen|Plus|[`\-=[\];',./\\])$/;

/** An Electron accelerator with at least one modifier and exactly one key; the problem in plain English, or null. */
export function acceleratorProblem(text: string): string | null {
  const parts = text.split('+').map((p) => p.trim());
  if (parts.length < 2 || parts.some((p) => !p)) return 'Use at least one modifier and a key, for example Control+Alt+Space.';
  const key = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1);
  const bad = mods.find((m) => !ACCEL_MODS.has(m));
  if (bad) return `"${bad}" is not a modifier. Use Control, Alt, Shift, Super or (on a Mac) Command and Option.`;
  if (new Set(mods).size !== mods.length) return 'A modifier is listed twice.';
  if (!ACCEL_KEY.test(key)) return `"${key}" is not a key name. Use a letter, a digit, F1 to F24, or a name such as Space or Pause.`;
  return null;
}

/** Two accelerators name the same keys (modifier order and Ctrl/Control spelling do not matter). */
export function sameAccelerator(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .split('+')
      .map((p) => p.trim().toLowerCase())
      .map((p) => (p === 'ctrl' ? 'control' : p === 'cmd' ? 'command' : p === 'cmdorctrl' ? 'commandorcontrol' : p === 'esc' ? 'escape' : p))
      .sort()
      .join('+');
  return norm(a) === norm(b);
}

/* ---------------------------------------------------------------- keep awake */

/** How long before a schedule is due the computer is kept awake (runs-and-schedules). */
export const SCHEDULE_WAKE_WINDOW_MS = 20 * 60_000;

/**
 * Whether the computer should be kept awake now. `running`: agents, fleets and scheduled runs working;
 * `nextScheduleAt`: epoch ms of the next local schedule fire time (null = none).
 */
export function shouldKeepAwake(mode: KeepAwakeMode, state: { running: number; nextScheduleAt: number | null; now: number }): boolean {
  if (mode === 'off') return false;
  if (state.running > 0) return true;
  if (mode !== 'runs-and-schedules' || state.nextScheduleAt === null) return false;
  return state.nextScheduleAt - state.now <= SCHEDULE_WAKE_WINDOW_MS;
}

/** The earliest fire time (epoch ms) among schedules (`next_fire_at` in seconds, as the schedule view has it). */
export function nextScheduleFire(schedules: readonly { enabled: boolean; next_fire_at: number | null; active_runs?: number }[]): { at: number | null; active: number } {
  let at: number | null = null;
  let active = 0;
  for (const s of schedules) {
    active += s.active_runs ?? 0;
    if (!s.enabled || s.next_fire_at === null) continue;
    const ms = s.next_fire_at * 1000;
    if (at === null || ms < at) at = ms;
  }
  return { at, active };
}

/* ------------------------------------------------------------ start at login */

/** Where a Linux desktop looks for programs to start at login (XDG autostart). */
export function linuxAutostartFile(env: Record<string, string | undefined>, home: string): string {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith('/') ? env.XDG_CONFIG_HOME : `${home.replace(/\/+$/, '')}/.config`;
  return `${base}/autostart/moonpie-desktop.desktop`;
}

/** Quote one argument of a desktop entry's Exec line (freedesktop Desktop Entry spec, "The Exec key"). */
export function quoteExecArg(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg.replace(/%/g, '%%');
  return `"${arg.replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%')}"`;
}

/** The desktop entry that starts Moon-Pie at login. `exe` is the AppImage or the installed binary. */
export function linuxAutostartEntry(exe: string, args: readonly string[]): string {
  if (!exe.startsWith('/') || /[\n\r\0]/.test(exe) || args.some((a) => /[\n\r\0]/.test(a))) throw new Error('The program path is not usable in a desktop entry.');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Moon-Pie',
    'Comment=Start Moon-Pie when you log in',
    `Exec=${[exe, ...args].map(quoteExecArg).join(' ')}`,
    'Icon=moonpie',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    'X-Moonpie-Autostart=1',
    '',
  ].join('\n');
}

/** Arguments a login start passes, so the app knows to start in the tray. */
export const HIDDEN_ARG = '--hidden';
export function launchedHidden(argv: readonly string[]): boolean {
  return argv.includes(HIDDEN_ARG);
}

/* ----------------------------------------------------------------- deep links */

export const MAX_LINK_PROMPT = 8000;
export const MAX_LINK_CWD = 1024;

export type DeepLink = { action: 'connect'; server: string } | { action: 'new'; prompt: string; cwd: string | null };

/**
 * An absolute folder path on this computer (`/home/me/x`, `C:\\Users\\me`). Network paths are refused: a UNC
 * path (`\\\\host\\share`, `//host/share`, `\\\\?\\UNC\\...`, and any mix of the two slashes) would make Windows
 * connect to that host and send the person's NTLM credentials just by looking the folder up.
 */
export function isAbsoluteFolder(p: string): boolean {
  if (/^[\\/]{2}/.test(p)) return false;
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

/** Strip control characters a link could use to hide text (keeps new lines and tabs). */
export function cleanLinkText(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

/**
 * Parse a Moon-Pie link: `moonpie://connect?server=...` or `moonpie://new?prompt=...&cwd=...`. Anything else, or a
 * link with bad values, gives null. Nothing here runs anything: the app asks the person before it starts a session.
 */
export function parseDeepLink(link: string): DeepLink | null {
  if (typeof link !== 'string' || link.length > 4 * MAX_LINK_PROMPT) return null;
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  if (u.protocol !== `${DEEP_LINK_SCHEME}:`) return null;
  const action = (u.host || u.pathname).replace(/^\/+|\/+$/g, '').toLowerCase();
  if (action === 'connect') {
    const server = u.searchParams.get('server');
    const clean = server ? cleanServerAddress(server) : null;
    return clean ? { action: 'connect', server: clean } : null;
  }
  if (action !== 'new') return null;
  const prompt = cleanLinkText(u.searchParams.get('prompt') ?? '').trim();
  if (prompt.length > MAX_LINK_PROMPT) return null;
  const rawCwd = u.searchParams.get('cwd');
  let cwd: string | null = null;
  if (rawCwd !== null && rawCwd.trim() !== '') {
    const c = rawCwd.trim();
    if (c.length > MAX_LINK_CWD || /[\u0000-\u001f\u007f]/.test(c) || !isAbsoluteFolder(c)) return null;
    cwd = c;
  }
  return { action: 'new', prompt, cwd };
}

/** The first Moon-Pie link among command-line arguments (Windows and Linux pass it as an argument). */
export function deepLinkFromArgv(argv: readonly string[]): DeepLink | null {
  for (const arg of argv) {
    if (typeof arg === 'string' && arg.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}:`)) {
      const parsed = parseDeepLink(arg);
      if (parsed) return parsed;
    }
  }
  return null;
}

/** Build a `moonpie://new` link (docs and the "copy link" button). */
export function buildNewSessionLink(prompt: string, cwd?: string | null): string {
  const q = new URLSearchParams();
  if (prompt) q.set('prompt', prompt);
  if (cwd) q.set('cwd', cwd);
  const s = q.toString();
  return `${DEEP_LINK_SCHEME}://new${s ? `?${s}` : ''}`;
}

/** Permission mode a session started from outside the window gets: never "don't ask", whatever the default. */
export function safeOutsideMode<M extends string>(defaultMode: M): M | 'ask' {
  return defaultMode === 'bypass' ? 'ask' : defaultMode;
}

/**
 * Permission mode of a session a `moonpie://new` link starts: Plan when that is the default, otherwise Ask. A link
 * comes from outside (a web page, a note), so it never gets Auto or Don't ask, whatever the default.
 */
export function linkSessionMode(defaultMode: string): 'plan' | 'ask' {
  return defaultMode === 'plan' ? 'plan' : 'ask';
}

/** How much of a link's prompt the native dialog shows. A longer prompt cannot be started from the dialog. */
export const LINK_PROMPT_SHOWN = 600;

/** The dialog's buttons: a prompt longer than the dialog shows can only be opened (to read in full), not started. */
export function deepLinkButtons(prompt: string): string[] {
  if (!prompt) return ['Open session', 'Cancel'];
  if (prompt.length > LINK_PROMPT_SHOWN) return ['Open without running', 'Cancel'];
  return ['Start session', 'Open without running', 'Cancel'];
}

/** Text of the confirmation shown before a `moonpie://new` link starts anything. */
export function deepLinkConfirmText(link: { prompt: string; cwd: string }, mode: string): { message: string; detail: string } {
  const long = link.prompt.length > LINK_PROMPT_SHOWN;
  const shown = long ? `${link.prompt.slice(0, LINK_PROMPT_SHOWN)}…` : link.prompt;
  return {
    message: link.prompt ? 'A link wants to start a Moon-Pie session' : 'A link wants to open a new Moon-Pie session',
    detail: [
      link.prompt ? `Prompt:\n${shown}` : 'No prompt: the session opens empty.',
      ...(long ? ['', `The prompt is ${link.prompt.length.toLocaleString('en-US')} characters, more than shown here. It can only be opened in the message box, where you read all of it before you send it.`] : []),
      `Folder: ${link.cwd}`,
      `Permission mode: ${mode}${mode === 'ask' ? ' (every change waits for your approval)' : ''}`,
      '',
      'Only start it if you clicked this link yourself and trust where it came from.',
    ].join('\n'),
  };
}

/* ---------------------------------------------------------------- quick ask */

export type QuickAskSource = 'hotkey' | 'tray' | 'clipboard' | 'screenshot';

/** What the quick-ask window shows above the question box. */
export interface QuickAskState {
  source: QuickAskSource;
  /** Text attached from the clipboard (a preview of at most 400 characters), or null. */
  clipboardPreview: string | null;
  clipboardChars: number;
  /** Data URL of a small preview of the attached screenshot, or null. */
  screenshotPreview: string | null;
  /** Where the session will work. */
  folderLabel: string;
  hotkey: string | null;
  /** A problem to show instead (no server yet, capture failed). */
  error: string | null;
  placeholder: string;
}

export function quickAskPlaceholder(source: QuickAskSource): string {
  if (source === 'clipboard') return 'What should I do with your clipboard? (Enter with nothing typed: explain it)';
  if (source === 'screenshot') return 'What do you want to know about this screenshot? (Enter with nothing typed: describe it)';
  return 'Ask anything. Enter starts a new session, Esc closes.';
}

/** The question a quick ask sends when the person typed nothing (only with something attached). */
export function quickAskDefaultQuestion(source: QuickAskSource): string | null {
  if (source === 'clipboard') return 'Explain what is on my clipboard (attached).';
  if (source === 'screenshot') return 'Describe what is on my screen (screenshot attached) and point out anything that looks wrong.';
  return null;
}

export const MAX_CLIPBOARD_CHARS = 200_000;

/** Clipboard text worth attaching: not empty, not huge. */
export function clipboardForAsk(text: string): { text: string; truncated: boolean } | null {
  const t = (text ?? '').replace(/\u0000/g, '');
  if (!t.trim()) return null;
  return t.length > MAX_CLIPBOARD_CHARS ? { text: t.slice(0, MAX_CLIPBOARD_CHARS), truncated: true } : { text: t, truncated: false };
}

/** A session title from the question. */
export function quickAskTitle(question: string): string {
  const t = question.replace(/\s+/g, ' ').trim();
  return (t.length > 60 ? `${t.slice(0, 59)}…` : t) || 'Quick question';
}

export const QuickAskMessageSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('ready') }),
  z.object({ action: z.literal('cancel') }),
  z.object({ action: z.literal('submit'), text: z.string().max(20_000), keepAttachment: z.boolean() }),
]);
export type QuickAskMessage = z.infer<typeof QuickAskMessageSchema>;

/* ------------------------------------------------------------------- tray */

/** The sessions listed under "Recent sessions" in the tray: newest first, no archived or incognito ones. */
export function recentSessionsForTray(sessions: readonly { id: string; title: string; archived: boolean; incognito?: string | boolean | null; updatedAt: number; running: boolean }[], limit = 6): { id: string; label: string }[] {
  return sessions
    .filter((s) => !s.archived && !s.incognito)
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map((s) => {
      const title = s.title.replace(/\s+/g, ' ').trim() || 'Untitled session';
      const short = title.length > 44 ? `${title.slice(0, 43)}…` : title;
      // Menus treat & as a mnemonic marker on Windows and Linux.
      return { id: s.id, label: `${s.running ? '● ' : ''}${short}`.replace(/&/g, '&&') };
    });
}

/* ---------------------------------------------------------------- displays */

export interface DisplaySummary {
  id: string;
  label: string;
  width: number;
  height: number;
  scaleFactor: number;
  x: number;
  y: number;
  primary: boolean;
}

/** A small live picture of one display, for the picker on the Computer control screen. */
export interface DisplayPreview {
  id: string;
  /** A `data:image/jpeg;base64,…` URL. */
  image: string;
}

/** The display computer control uses: the chosen one while it is connected, else the primary one. */
export function pickDisplay<D extends { id: string }>(displays: readonly D[], primaryId: string, wanted: string | null): D | undefined {
  return (wanted ? displays.find((d) => d.id === wanted) : undefined) ?? displays.find((d) => d.id === primaryId) ?? displays[0];
}

export function displayLabel(d: { label?: string; width: number; height: number; scaleFactor: number }, index: number, primary: boolean): string {
  const name = d.label?.trim() || `Display ${index + 1}`;
  const scale = d.scaleFactor && d.scaleFactor !== 1 ? ` at ${Math.round(d.scaleFactor * 100)}%` : '';
  return `${name}: ${Math.round(d.width * (d.scaleFactor || 1))} × ${Math.round(d.height * (d.scaleFactor || 1))}${scale}${primary ? ' (main)' : ''}`;
}

/* ------------------------------------------------------------------- status */

export interface ExtrasStatus {
  loginItem: { supported: boolean; enabled: boolean; detail: string };
  keepAwake: { active: boolean; reason: string };
  quickAsk: { hotkey: string | null; registered: boolean };
  displays: DisplaySummary[];
  displayId: string | null;
  /** Pointer position reading on this desktop. */
  pointer: { ok: boolean; detail: string };
  /** True where taking a picture of the screen asks first (Wayland's sharing prompt): previews load only on request. */
  previewsAsk: boolean;
  newLinkExample: string;
}

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}
const none = z.undefined().or(z.null()).optional();

export const extrasApi = {
  /** Start at login, keep awake, quick-ask hotkey and displays: what is in effect now. */
  'extras.status': ch<ExtrasStatus>()(none),
  /** Open the quick-ask window (`clipboard` / `screenshot` attach that first). */
  /** A small picture of each display (empty where the screen cannot be captured). */
  'extras.displayPreviews': ch<DisplayPreview[]>()(none),
  'extras.quickAsk': ch<boolean>()(z.object({ source: z.enum(['hotkey', 'tray', 'clipboard', 'screenshot']) })),
} as const;

export type ExtrasChannel = keyof typeof extrasApi;
