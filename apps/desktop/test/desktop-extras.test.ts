import { describe, expect, it } from 'vitest';
import {
  acceleratorProblem,
  buildNewSessionLink,
  cleanLinkText,
  clipboardForAsk,
  deepLinkButtons,
  deepLinkConfirmText,
  isAbsoluteFolder,
  linkSessionMode,
  deepLinkFromArgv,
  displayLabel,
  launchedHidden,
  linuxAutostartEntry,
  linuxAutostartFile,
  MAX_CLIPBOARD_CHARS,
  nextScheduleFire,
  parseDeepLink,
  pickDisplay,
  quickAskDefaultQuestion,
  quickAskTitle,
  QuickAskMessageSchema,
  quoteExecArg,
  recentSessionsForTray,
  safeOutsideMode,
  sameAccelerator,
  SCHEDULE_WAKE_WINDOW_MS,
  shouldKeepAwake,
} from '../src/shared/desktop-extras';
import { parseConnectLink } from '../src/shared/deeplink';
import { applySettingsPatch, defaultSettings, migrateSettings } from '../src/shared/settings';
import { SettingsPatchSchema } from '../src/shared/api';
import { choosePointerBackend, parsePointer, pointerCommand } from '../src/main/computer/pointer';
import { DesktopComputerController, fromDesktop, toDesktop, type ExecFn, type ScreenProvider } from '../src/main/computer/controller';

describe('keep awake', () => {
  const now = 1_000_000_000_000;
  it('follows the mode', () => {
    expect(shouldKeepAwake('off', { running: 3, nextScheduleAt: now, now })).toBe(false);
    expect(shouldKeepAwake('runs', { running: 1, nextScheduleAt: null, now })).toBe(true);
    expect(shouldKeepAwake('runs', { running: 0, nextScheduleAt: now + 1000, now })).toBe(false);
    expect(shouldKeepAwake('runs-and-schedules', { running: 0, nextScheduleAt: now + 1000, now })).toBe(true);
    expect(shouldKeepAwake('runs-and-schedules', { running: 0, nextScheduleAt: now + SCHEDULE_WAKE_WINDOW_MS + 1, now })).toBe(false);
    expect(shouldKeepAwake('runs-and-schedules', { running: 0, nextScheduleAt: null, now })).toBe(false);
  });
  it('finds the next schedule in seconds and counts active runs', () => {
    expect(nextScheduleFire([])).toEqual({ at: null, active: 0 });
    expect(
      nextScheduleFire([
        { enabled: true, next_fire_at: 200, active_runs: 1 },
        { enabled: false, next_fire_at: 100 },
        { enabled: true, next_fire_at: 150 },
        { enabled: true, next_fire_at: null, active_runs: 2 },
      ]),
    ).toEqual({ at: 150_000, active: 3 });
  });
});

describe('start at login on Linux', () => {
  it('uses XDG_CONFIG_HOME when absolute', () => {
    expect(linuxAutostartFile({}, '/home/me/')).toBe('/home/me/.config/autostart/moonpie-desktop.desktop');
    expect(linuxAutostartFile({ XDG_CONFIG_HOME: '/cfg' }, '/home/me')).toBe('/cfg/autostart/moonpie-desktop.desktop');
    expect(linuxAutostartFile({ XDG_CONFIG_HOME: 'relative' }, '/home/me')).toBe('/home/me/.config/autostart/moonpie-desktop.desktop');
  });
  it('quotes the Exec line', () => {
    expect(quoteExecArg('/opt/Moon-Pie/moonpie')).toBe('/opt/Moon-Pie/moonpie');
    expect(quoteExecArg('/home/me/My Apps/Moon-Pie.AppImage')).toBe('"/home/me/My Apps/Moon-Pie.AppImage"');
    expect(quoteExecArg('/a/$b"c')).toBe('"/a/\\$b\\"c"');
    expect(quoteExecArg('/a/100%')).toBe('/a/100%%');
    const entry = linuxAutostartEntry('/home/me/Apps/Moon Pie.AppImage', ['--hidden']);
    expect(entry).toContain('Exec="/home/me/Apps/Moon Pie.AppImage" --hidden\n');
    expect(entry).toContain('X-Moonpie-Autostart=1');
    expect(entry.startsWith('[Desktop Entry]\n')).toBe(true);
  });
  it('refuses unusable paths', () => {
    expect(() => linuxAutostartEntry('relative/app', [])).toThrow();
    expect(() => linuxAutostartEntry('/a\nExec=evil', [])).toThrow();
  });
  it('notices a hidden start', () => {
    expect(launchedHidden(['/opt/moonpie', '--hidden'])).toBe(true);
    expect(launchedHidden(['/opt/moonpie'])).toBe(false);
  });
});

describe('moonpie:// links', () => {
  it('still parses connect links', () => {
    expect(parseDeepLink('moonpie://connect?server=https://ai.example.com/v1')).toEqual({ action: 'connect', server: 'https://ai.example.com' });
    expect(parseConnectLink('moonpie://new?prompt=x')).toBeNull();
  });
  it('parses new-session links', () => {
    expect(parseDeepLink('moonpie://new?prompt=Summarise%20the%20README&cwd=%2Fhome%2Fme%2Fproj')).toEqual({ action: 'new', prompt: 'Summarise the README', cwd: '/home/me/proj' });
    expect(parseDeepLink('moonpie:new?prompt=hi')).toEqual({ action: 'new', prompt: 'hi', cwd: null });
    expect(parseDeepLink('moonpie://new')).toEqual({ action: 'new', prompt: '', cwd: null });
    expect(parseDeepLink('MOONPIE://NEW/?cwd=C:%5CUsers%5Cme')).toEqual({ action: 'new', prompt: '', cwd: 'C:\\Users\\me' });
  });
  it('refuses bad values', () => {
    expect(parseDeepLink('moonpie://new?cwd=relative/path')).toBeNull();
    expect(parseDeepLink('moonpie://new?cwd=%2Fa%0Ab')).toBeNull();
    expect(parseDeepLink(`moonpie://new?prompt=${'a'.repeat(9000)}`)).toBeNull();
    expect(parseDeepLink('moonpie://run?prompt=x')).toBeNull();
    expect(parseDeepLink('https://new?prompt=x')).toBeNull();
    expect(parseDeepLink('not a url')).toBeNull();
  });
  it('removes hidden characters from the prompt', () => {
    expect(cleanLinkText('a\u202eb\u200bc\u0007d\r\ne\tf')).toBe('abcd\ne\tf');
    expect(parseDeepLink('moonpie://new?prompt=rm%E2%80%AE%20-rf')).toEqual({ action: 'new', prompt: 'rm -rf', cwd: null });
  });
  it('finds a link among arguments and round-trips', () => {
    const link = buildNewSessionLink('Fix the build & tests', '/srv/app');
    expect(deepLinkFromArgv(['/opt/moonpie', '--no-sandbox', link])).toEqual({ action: 'new', prompt: 'Fix the build & tests', cwd: '/srv/app' });
    expect(deepLinkFromArgv(['/opt/moonpie'])).toBeNull();
    expect(buildNewSessionLink('')).toBe('moonpie://new');
  });
  it('never runs a link in bypass mode, and says what it would run', () => {
    expect(safeOutsideMode('bypass')).toBe('ask');
    expect(safeOutsideMode('auto')).toBe('auto');
    const t = deepLinkConfirmText({ prompt: 'x'.repeat(700), cwd: '/srv' }, 'ask');
    expect(t.detail).toContain('Folder: /srv');
    expect(t.detail).toContain('…');
    expect(t.detail).toContain('approval');
    expect(deepLinkConfirmText({ prompt: '', cwd: '/srv' }, 'auto').detail).toContain('No prompt');
  });
  it('starts link sessions in Ask (or Plan), never Auto or Don\'t ask', () => {
    expect(linkSessionMode('bypass')).toBe('ask');
    expect(linkSessionMode('auto')).toBe('ask');
    expect(linkSessionMode('ask')).toBe('ask');
    expect(linkSessionMode('plan')).toBe('plan');
  });
  it('offers only "Open without running" for a prompt longer than the dialog shows', () => {
    expect(deepLinkButtons('')).toEqual(['Open session', 'Cancel']);
    expect(deepLinkButtons('x'.repeat(600))).toEqual(['Start session', 'Open without running', 'Cancel']);
    expect(deepLinkButtons('x'.repeat(601))).toEqual(['Open without running', 'Cancel']);
    expect(deepLinkConfirmText({ prompt: 'x'.repeat(8000), cwd: '/srv' }, 'ask').detail).toContain('8,000 characters');
    expect(deepLinkConfirmText({ prompt: 'x'.repeat(600), cwd: '/srv' }, 'ask').detail).not.toContain('characters, more than');
  });
  it('refuses network (UNC) folders', () => {
    for (const p of ['\\\\host\\share', '//host/share', '/\\host\\share', '\\/host/share', '\\\\?\\UNC\\host\\share', '\\\\?\\C:\\x']) {
      expect(isAbsoluteFolder(p), p).toBe(false);
      expect(parseDeepLink(`moonpie://new?cwd=${encodeURIComponent(p)}`), p).toBeNull();
    }
    expect(isAbsoluteFolder('/home/me')).toBe(true);
    expect(isAbsoluteFolder('C:\\Users\\me')).toBe(true);
    expect(isAbsoluteFolder('C:/Users/me')).toBe(true);
  });
});

describe('quick ask', () => {
  it('limits clipboard text', () => {
    expect(clipboardForAsk('   ')).toBeNull();
    expect(clipboardForAsk('hello')).toEqual({ text: 'hello', truncated: false });
    const big = clipboardForAsk('x'.repeat(MAX_CLIPBOARD_CHARS + 5))!;
    expect(big.truncated).toBe(true);
    expect(big.text.length).toBe(MAX_CLIPBOARD_CHARS);
  });
  it('has default questions only with something attached', () => {
    expect(quickAskDefaultQuestion('hotkey')).toBeNull();
    expect(quickAskDefaultQuestion('clipboard')).toMatch(/clipboard/);
    expect(quickAskDefaultQuestion('screenshot')).toMatch(/screen/);
  });
  it('makes short titles', () => {
    expect(quickAskTitle('  what   is\nthis ')).toBe('what is this');
    expect(quickAskTitle('a'.repeat(100))).toHaveLength(60);
    expect(quickAskTitle('')).toBe('Quick question');
  });
  it('checks window messages', () => {
    expect(QuickAskMessageSchema.safeParse({ action: 'submit', text: 'hi', keepAttachment: true }).success).toBe(true);
    expect(QuickAskMessageSchema.safeParse({ action: 'submit', text: 'x'.repeat(20_001), keepAttachment: true }).success).toBe(false);
    expect(QuickAskMessageSchema.safeParse({ action: 'run', text: 'hi' }).success).toBe(false);
  });
  it('checks shortcuts and spots the panic hotkey', () => {
    expect(acceleratorProblem('Control+Alt+Space')).toBeNull();
    expect(acceleratorProblem('Space')).not.toBeNull();
    expect(acceleratorProblem('Hyper+A')).not.toBeNull();
    expect(sameAccelerator('Ctrl+Alt+Esc', 'Alt+Control+Escape')).toBe(true);
    expect(sameAccelerator('Control+Alt+Space', 'Control+Alt+Escape')).toBe(false);
  });
});

describe('tray recent sessions', () => {
  it('lists the newest, never archived or incognito ones', () => {
    const items = recentSessionsForTray([
      { id: 'a', title: 'Old', archived: false, updatedAt: 1, running: false },
      { id: 'b', title: 'Archived', archived: true, updatedAt: 9, running: false },
      { id: 'c', title: 'Secret', archived: false, incognito: 'inc-1', updatedAt: 8, running: false },
      { id: 'd', title: 'Fix A & B '.repeat(8), archived: false, updatedAt: 5, running: true },
      { id: 'e', title: '', archived: false, updatedAt: 3, running: false },
    ]);
    expect(items.map((i) => i.id)).toEqual(['d', 'e', 'a']);
    expect(items[0]!.label.startsWith('● ')).toBe(true);
    expect(items[0]!.label).toContain('&&');
    expect(items[1]!.label).toBe('Untitled session');
    expect(recentSessionsForTray([{ id: 'x', title: 't', archived: false, updatedAt: 1, running: false }], 0)).toEqual([]);
  });
});

describe('settings', () => {
  it('has desktop defaults and keeps older files working', () => {
    const d = defaultSettings();
    expect(d.desktop).toEqual({ openAtLogin: false, startHidden: true, keepAwake: 'runs', quickAskHotkey: null, quickAskFolder: null });
    expect(d.computer.displayId).toBeNull();
    const old = migrateSettings({ version: 4, computer: { confirmInAsk: true, maxWidth: 1280, maxHeight: 800, panicHotkey: 'Control+Alt+Escape' } }).settings;
    expect(old.desktop.keepAwake).toBe('runs');
    expect(old.computer.displayId).toBeNull();
    expect(migrateSettings({ version: 4, desktop: { keepAwake: 'forever', openAtLogin: true } }).settings.desktop).toMatchObject({ keepAwake: 'runs', openAtLogin: true });
  });
  it('validates patches', () => {
    expect(SettingsPatchSchema.safeParse({ desktop: { quickAskHotkey: 'Control+Alt+Space' } }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ desktop: { quickAskHotkey: null } }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ desktop: { quickAskHotkey: 'Space' } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ desktop: { keepAwake: 'always' } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ desktop: { other: 1 } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ computer: { displayId: '12345' } }).success).toBe(true);
    const next = applySettingsPatch(defaultSettings(), { desktop: { openAtLogin: true } });
    expect(next.desktop).toMatchObject({ openAtLogin: true, startHidden: true });
  });
});

describe('displays', () => {
  const displays = [
    { id: '1', width: 1920, height: 1080 },
    { id: '2', width: 2560, height: 1440 },
  ];
  it('uses the chosen display while it is connected', () => {
    expect(pickDisplay(displays, '1', '2')?.id).toBe('2');
    expect(pickDisplay(displays, '1', 'gone')?.id).toBe('1');
    expect(pickDisplay(displays, '1', null)?.id).toBe('1');
    expect(pickDisplay(displays, 'x', null)?.id).toBe('1');
  });
  it('labels displays in real pixels', () => {
    expect(displayLabel({ label: 'DELL U2720Q', width: 1920, height: 1080, scaleFactor: 2 }, 0, true)).toBe('DELL U2720Q: 3840 × 2160 at 200% (main)');
    expect(displayLabel({ width: 1920, height: 1080, scaleFactor: 1 }, 1, false)).toBe('Display 2: 1920 × 1080');
  });
  it('maps between display and desktop pixels', () => {
    const d = { width: 1280, height: 720, scaleFactor: 1.5, id: '2', x: 1920, y: -100 };
    expect(toDesktop(10, 20, d)).toEqual([2890, -130]);
    expect(fromDesktop(2890, -130, d, false)).toEqual({ x: 10, y: 20 });
    expect(fromDesktop(1930, -90, d, true)).toEqual({ x: 15, y: 15 });
    expect(toDesktop(5, 6, { width: 10, height: 10, scaleFactor: 1, id: '1' })).toEqual([5, 6]);
  });
});

describe('controller on a second display', () => {
  function fake(display: { x: number; y: number; scaleFactor: number }) {
    const calls: string[][] = [];
    const exec: ExecFn = async (file, args) => {
      calls.push([file, ...args]);
      if (file === 'hyprctl') return { stdout: '1930, 10\n', stderr: '' };
      if (file === 'xdotool' && args[0] === 'getmouselocation') return { stdout: 'X=1940\nY=30\nSCREEN=0\nWINDOW=1\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const screen: ScreenProvider = {
      primaryDisplay: () => ({ width: 1280, height: 720, scaleFactor: display.scaleFactor, id: '2', x: display.x, y: display.y }),
      capture: async () => ({ png: Buffer.from(''), width: 1, height: 1 }),
      cursor: () => ({ x: 1925, y: 5 }),
    };
    return { calls, exec, screen };
  }
  it('clicks at the display offset with xdotool', async () => {
    const f = fake({ x: 1920, y: 0, scaleFactor: 1 });
    const c = new DesktopComputerController({ platform: 'linux', screen: f.screen, linuxBackend: 'xdotool', exec: f.exec });
    await c.click(10, 20, 'left', 1);
    expect(f.calls[0]).toEqual(expect.arrayContaining(['mousemove', '1930', '20']));
    // Clamped to the display, then moved onto it.
    await c.move(99999, -5);
    expect(f.calls[1]).toEqual(expect.arrayContaining(['3199', '0']));
    expect(await c.cursorPosition()).toEqual({ x: 20, y: 30 });
  });
  it('reads the pointer on Hyprland and through Electron', async () => {
    const f = fake({ x: 1920, y: 0, scaleFactor: 2 });
    const hypr = new DesktopComputerController({ platform: 'linux', screen: f.screen, linuxBackend: 'ydotool', pointerBackend: 'hyprctl', exec: f.exec });
    expect(await hypr.cursorPosition()).toEqual({ x: 20, y: 20 });
    const electron = new DesktopComputerController({ platform: 'linux', screen: f.screen, linuxBackend: 'ydotool', pointerBackend: 'electron', exec: f.exec });
    expect(await electron.cursorPosition()).toEqual({ x: 10, y: 10 });
    const none = new DesktopComputerController({ platform: 'linux', screen: f.screen, linuxBackend: 'ydotool', exec: f.exec });
    await expect(none.cursorPosition()).rejects.toThrow(/Wayland/);
  });
});

describe('pointer on Wayland', () => {
  const base = { hasXdotool: false, hasHyprctl: false, hasKdotool: false };
  it('chooses the best way', () => {
    expect(choosePointerBackend({ ...base, session: 'x11', env: {}, hasXdotool: true }).backend).toBe('xdotool');
    expect(choosePointerBackend({ ...base, session: 'wayland', env: { HYPRLAND_INSTANCE_SIGNATURE: 'abc' }, hasHyprctl: true })).toMatchObject({ backend: 'hyprctl', ok: true });
    expect(choosePointerBackend({ ...base, session: 'wayland', env: { XDG_CURRENT_DESKTOP: 'KDE' }, hasKdotool: true })).toMatchObject({ backend: 'kdotool', ok: true });
    const gnome = choosePointerBackend({ ...base, session: 'wayland', env: { XDG_CURRENT_DESKTOP: 'GNOME' } });
    expect(gnome).toMatchObject({ backend: 'electron', ok: false });
    expect(choosePointerBackend({ ...base, session: 'wayland', env: { XDG_CURRENT_DESKTOP: 'KDE' } }).detail).toMatch(/kdotool/);
    expect(choosePointerBackend({ ...base, session: 'headless', env: {} }).backend).toBeNull();
  });
  it('parses every output', () => {
    expect(parsePointer('812, 441')).toEqual({ x: 812, y: 441 });
    expect(parsePointer('x:812 y:441 screen:0 window:{abc}')).toEqual({ x: 812, y: 441 });
    expect(parsePointer('X=5\nY=6\n')).toEqual({ x: 5, y: 6 });
    expect(parsePointer('812.6, 441.2')).toEqual({ x: 813, y: 441 });
    expect(() => parsePointer('nope')).toThrow();
    expect(pointerCommand('electron')).toBeNull();
    expect(pointerCommand('hyprctl')).toEqual({ file: 'hyprctl', args: ['cursorpos'] });
  });
});
