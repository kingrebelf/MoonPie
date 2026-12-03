import { describe, expect, it } from 'vitest';
import { fitWithin, toImage, toScreen } from '@moonpie/harness';
import { KeyComboError, parseCombo } from '../src/main/computer/keys';
import { chooseLinuxBackend, xdotool, xdotoolKeysym, ydotool } from '../src/main/computer/linux';
import { parseCursor, parseMarker, utf16Base64, virtualKeys, WINDOWS_HELPER_CSHARP, windowsCommands, wrapStatement } from '../src/main/computer/windows';
import { captureSize, clampToScreen, DesktopComputerController, inputSpace, type ExecFn, type ScreenProvider } from '../src/main/computer/controller';

describe('parseCombo', () => {
  it('parses keys, aliases and modifiers', () => {
    expect(parseCombo('Enter')).toEqual({ modifiers: [], key: 'enter' });
    expect(parseCombo('Return')).toEqual({ modifiers: [], key: 'enter' });
    expect(parseCombo('ctrl+c')).toEqual({ modifiers: ['ctrl'], key: 'c' });
    expect(parseCombo('Cmd+Shift+P')).toEqual({ modifiers: ['meta', 'shift'], key: 'p' });
    expect(parseCombo('Alt+F4')).toEqual({ modifiers: ['alt'], key: 'f4' });
    expect(parseCombo('control + alt + Delete')).toEqual({ modifiers: ['ctrl', 'alt'], key: 'delete' });
    expect(parseCombo('super+PgDn')).toEqual({ modifiers: ['meta'], key: 'pagedown' });
    expect(parseCombo('ctrl+ctrl+a')).toEqual({ modifiers: ['ctrl'], key: 'a' });
  });
  it('keeps the case of a lone character, lowers it under a modifier', () => {
    expect(parseCombo('A')).toEqual({ modifiers: [], key: 'A' });
    expect(parseCombo('shift+A')).toEqual({ modifiers: ['shift'], key: 'a' });
    expect(parseCombo('?')).toEqual({ modifiers: [], key: '?' });
  });
  it('handles the plus key and bare modifiers', () => {
    expect(parseCombo('ctrl++')).toEqual({ modifiers: ['ctrl'], key: '+' });
    expect(parseCombo('+')).toEqual({ modifiers: [], key: '+' });
    expect(parseCombo('ctrl+plus')).toEqual({ modifiers: ['ctrl'], key: '+' });
    expect(parseCombo('shift')).toEqual({ modifiers: ['shift'], key: null });
    expect(parseCombo('ctrl+alt')).toEqual({ modifiers: ['ctrl', 'alt'], key: null });
  });
  it('rejects nonsense', () => {
    for (const bad of ['', '   ', 'a+b', 'ctrl+banana', 'enter+a', 'x'.repeat(65), 'f25']) expect(() => parseCombo(bad)).toThrow(KeyComboError);
  });
});

describe('xdotool argv', () => {
  it('builds every action', () => {
    expect(xdotool.move(10.4, 20.6)).toEqual([{ file: 'xdotool', args: ['mousemove', '--sync', '10', '21'] }]);
    expect(xdotool.click(5, 6, 'left', 1)[0]!.args).toEqual(['mousemove', '--sync', '5', '6', 'click', '--repeat', '1', '--delay', '90', '1']);
    expect(xdotool.click(5, 6, 'right', 1)[0]!.args.at(-1)).toBe('3');
    expect(xdotool.click(5, 6, 'middle', 2)[0]!.args.slice(-5)).toEqual(['--repeat', '2', '--delay', '90', '2']);
    const drag = xdotool.drag(0, 0, 100, 50);
    expect(drag.map((c) => c.args)).toEqual([
      ['mousemove', '--sync', '0', '0', 'mousedown', '1'],
      ['mousemove', '--sync', '50', '25'],
      ['mousemove', '--sync', '100', '50'],
      ['mouseup', '1'],
    ]);
    expect(xdotool.cursor()).toEqual({ file: 'xdotool', args: ['getmouselocation', '--shell'] });
  });
  it('scrolls with wheel buttons and clamps', () => {
    expect(xdotool.scroll(1, 2, 0, 3).map((c) => c.args)).toEqual([['mousemove', '--sync', '1', '2'], ['click', '--repeat', '3', '--delay', '25', '5']]);
    expect(xdotool.scroll(1, 2, 0, -2)[1]!.args.at(-1)).toBe('4');
    expect(xdotool.scroll(1, 2, -1, 0)[1]!.args.at(-1)).toBe('6');
    expect(xdotool.scroll(1, 2, 4, 0)[1]!.args.at(-1)).toBe('7');
    expect(xdotool.scroll(1, 2, 0, 9999)[1]!.args[2]).toBe('50');
    expect(xdotool.scroll(1, 2, 0, 0)).toHaveLength(1);
    expect(xdotool.scroll(1, 2, 2, 2)).toHaveLength(3);
  });
  it('never lets text become an option or a shell fragment', () => {
    for (const text of ['--help', '-x; rm -rf ~', '$(reboot)', '`id`', "it's \"quoted\"", 'a\nb']) {
      const [cmd] = xdotool.type(text);
      expect(cmd!.args).toEqual(['type', '--clearmodifiers', '--delay', '12', '--', text]);
      expect(cmd!.args.indexOf('--')).toBe(cmd!.args.length - 2);
    }
  });
  it('maps keys to keysyms', () => {
    expect(xdotool.key('ctrl+c')[0]!.args).toEqual(['key', '--clearmodifiers', '--', 'ctrl+c']);
    expect(xdotool.key('cmd+shift+Enter')[0]!.args.at(-1)).toBe('super+shift+Return');
    expect(xdotool.key('PageUp')[0]!.args.at(-1)).toBe('Page_Up');
    expect(xdotool.key('ctrl++')[0]!.args.at(-1)).toBe('ctrl+plus');
    expect(xdotool.key('shift')[0]!.args.at(-1)).toBe('shift');
    expect(xdotoolKeysym('f12')).toBe('F12');
    expect(xdotoolKeysym('é')).toBe('U00E9');
    expect(xdotoolKeysym('-')).toBe('minus');
  });
  it('parses the pointer position', () => {
    expect(xdotool.parseCursor('X=120\nY=45\nSCREEN=0\nWINDOW=123\n')).toEqual({ x: 120, y: 45 });
    expect(() => xdotool.parseCursor('nothing')).toThrow();
  });
  it('never emits negative or NaN coordinates', () => {
    expect(xdotool.move(-5, Number.NaN)[0]!.args.slice(-2)).toEqual(['0', '0']);
  });
});

describe('ydotool argv', () => {
  it('builds mouse actions', () => {
    expect(ydotool.move(3, 4)).toEqual([{ file: 'ydotool', args: ['mousemove', '--absolute', '-x', '3', '-y', '4'] }]);
    expect(ydotool.click(3, 4, 'left', 2).map((c) => c.args)).toEqual([['mousemove', '--absolute', '-x', '3', '-y', '4'], ['click', '--repeat', '2', '--next-delay', '90', '0xC0']]);
    expect(ydotool.click(3, 4, 'right', 1)[1]!.args.at(-1)).toBe('0xC1');
    expect(ydotool.click(3, 4, 'middle', 1)[1]!.args.at(-1)).toBe('0xC2');
    const drag = ydotool.drag(0, 0, 10, 10).map((c) => c.args);
    expect(drag[1]).toEqual(['click', '0x40']);
    expect(drag.at(-1)).toEqual(['click', '0x80']);
  });
  it('flips the wheel sign and clamps', () => {
    expect(ydotool.scroll(1, 1, 0, 3)[1]!.args).toEqual(['mousemove', '--wheel', '-x', '0', '-y', '-3']);
    expect(ydotool.scroll(1, 1, 2, -3)[1]!.args).toEqual(['mousemove', '--wheel', '-x', '2', '-y', '3']);
    expect(ydotool.scroll(1, 1, 0, 500)[1]!.args.at(-1)).toBe('-50');
  });
  it('types text after --', () => {
    expect(ydotool.type('-n $(x)')[0]!.args).toEqual(['type', '--key-delay', '12', '--', '-n $(x)']);
  });
  it('builds key sequences with modifiers released in reverse', () => {
    expect(ydotool.key('ctrl+c')[0]!.args).toEqual(['key', '29:1', '46:1', '46:0', '29:0']);
    expect(ydotool.key('ctrl+shift+t')[0]!.args).toEqual(['key', '29:1', '42:1', '20:1', '20:0', '42:0', '29:0']);
    expect(ydotool.key('Enter')[0]!.args).toEqual(['key', '28:1', '28:0']);
    expect(ydotool.key('shift')[0]!.args).toEqual(['key', '42:1', '42:0']);
  });
  it('adds shift for shifted characters and capitals', () => {
    expect(ydotool.key('?')[0]!.args).toEqual(['key', '42:1', '53:1', '53:0', '42:0']);
    expect(ydotool.key('A')[0]!.args).toEqual(['key', '42:1', '30:1', '30:0', '42:0']);
    expect(ydotool.key('ctrl++')[0]!.args).toEqual(['key', '29:1', '42:1', '13:1', '13:0', '42:0', '29:0']);
  });
  it('refuses keys it has no code for', () => {
    expect(() => ydotool.key('é')).toThrow(/cannot be sent/);
  });
});

describe('chooseLinuxBackend', () => {
  const base = { sessionType: undefined, waylandDisplay: undefined, display: undefined, hasXdotool: false, hasYdotool: false, ydotoolSocket: false } as const;
  it('headless', () => {
    const r = chooseLinuxBackend({ ...base, hasXdotool: true });
    expect(r).toMatchObject({ session: 'headless', backend: null });
    expect(r.guidance.length).toBeGreaterThan(0);
  });
  it('x11', () => {
    expect(chooseLinuxBackend({ ...base, display: ':0', hasXdotool: true })).toMatchObject({ session: 'x11', backend: 'xdotool', guidance: [] });
    expect(chooseLinuxBackend({ ...base, sessionType: 'x11', display: ':0', waylandDisplay: 'wayland-0', hasXdotool: true }).backend).toBe('xdotool');
    expect(chooseLinuxBackend({ ...base, display: ':0', hasYdotool: true, ydotoolSocket: true })).toMatchObject({ session: 'x11', backend: 'ydotool' });
    const none = chooseLinuxBackend({ ...base, display: ':0', hasYdotool: true });
    expect(none.backend).toBeNull();
    expect(none.guidance.join(' ')).toMatch(/xdotool/);
  });
  it('wayland', () => {
    expect(chooseLinuxBackend({ ...base, sessionType: 'wayland', hasYdotool: true, ydotoolSocket: true })).toMatchObject({ session: 'wayland', backend: 'ydotool' });
    expect(chooseLinuxBackend({ ...base, waylandDisplay: 'wayland-0', display: ':0', hasXdotool: true }).session).toBe('wayland');
    // xdotool cannot drive native Wayland windows, so it is not chosen there.
    expect(chooseLinuxBackend({ ...base, sessionType: 'wayland', hasXdotool: true }).backend).toBeNull();
    const noDaemon = chooseLinuxBackend({ ...base, sessionType: 'wayland', hasYdotool: true });
    expect(noDaemon.backend).toBeNull();
    expect(noDaemon.detail).toMatch(/ydotoold/);
    expect(chooseLinuxBackend({ ...base, sessionType: 'wayland' }).detail).toMatch(/not installed/);
  });
});

describe('Windows statements', () => {
  it('builds every action with integers only', () => {
    expect(windowsCommands.move(10.6, 20.2)).toBe('[MoonPie.Input]::Move(11, 20)');
    expect(windowsCommands.click(1, 2, 'right', 2)).toBe("[MoonPie.Input]::Click(1, 2, 'right', 2)");
    expect(windowsCommands.click(1, 2, 'left', 1)).toBe("[MoonPie.Input]::Click(1, 2, 'left', 1)");
    expect(windowsCommands.drag(1, 2, 3, 4)).toBe('[MoonPie.Input]::Drag(1, 2, 3, 4)');
    expect(windowsCommands.scroll(1, 2, 0, 3)).toBe('[MoonPie.Input]::Scroll(1, 2, 0, 3)');
    expect(windowsCommands.scroll(1, 2, -999, 999)).toBe('[MoonPie.Input]::Scroll(1, 2, -50, 50)');
    expect(windowsCommands.cursor()).toBe('[MoonPie.Input]::Cursor()');
    expect(windowsCommands.move(Number.NaN, Infinity)).toBe('[MoonPie.Input]::Move(0, 0)');
  });
  it('carries typed text as base64 so nothing can break out', () => {
    const evil = `'); Remove-Item -Recurse C:\\ ; $(calc) "x" \`n é 日本`;
    const stmt = windowsCommands.type(evil);
    const m = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(stmt)!;
    expect(Buffer.from(m[1]!, 'base64').toString('utf16le')).toBe(evil);
    expect(stmt.replace(m[1]!, '')).toBe("[MoonPie.Input]::TypeText([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('')))");
    expect(stmt).not.toContain('Remove-Item');
    expect(stmt).not.toContain('$(');
    expect(utf16Base64('A')).toBe('QQA=');
  });
  it('bootstrap embeds the helper as base64', () => {
    const boot = windowsCommands.bootstrap();
    const m = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(boot)!;
    expect(Buffer.from(m[1]!, 'base64').toString('utf16le')).toBe(WINDOWS_HELPER_CSHARP);
    expect(WINDOWS_HELPER_CSHARP).toContain('SendInput');
    expect(boot.startsWith('Add-Type -TypeDefinition')).toBe(true);
  });
  it('maps combos to virtual keys', () => {
    expect(virtualKeys('ctrl+c')).toEqual([0x11, 0x43]);
    expect(virtualKeys('alt+F4')).toEqual([0x12, 0x73]);
    expect(virtualKeys('win+shift+s')).toEqual([0x5b, 0x10, 0x53]);
    expect(virtualKeys('Enter')).toEqual([0x0d]);
    expect(virtualKeys('5')).toEqual([0x35]);
    expect(virtualKeys('ctrl++')).toEqual([0x11, 0x10, 0xbb]);
    expect(virtualKeys('shift')).toEqual([0x10]);
    expect(windowsCommands.key('ctrl+v')).toBe('[MoonPie.Input]::Chord(@(17, 86))');
    expect(() => virtualKeys('é')).toThrow(/cannot be sent/);
  });
  it('wraps statements and parses the markers back', () => {
    const w = wrapStatement('c1', windowsCommands.cursor());
    expect(w).toContain("'MPOK c1 '");
    expect(w).toContain("'MPERR c1 '");
    expect(w).not.toContain('\n');
    expect(() => wrapStatement("x'; evil", 'x')).toThrow();
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    expect(parseMarker(`MPOK c1 ${b64('120,45')}\r`)).toEqual({ kind: 'ok', id: 'c1', text: '120,45' });
    expect(parseMarker(`MPERR c2 ${b64('SendInput was blocked')}`)).toEqual({ kind: 'err', id: 'c2', text: 'SendInput was blocked' });
    expect(parseMarker('MPOK c3 ')).toEqual({ kind: 'ok', id: 'c3', text: '' });
    expect(parseMarker('MPOK c3')).toEqual({ kind: 'ok', id: 'c3', text: '' });
    expect(parseMarker('PS C:\\> hello')).toBeNull();
    expect(parseMarker('MPOK  x')).toBeNull();
  });
  it('parses the cursor', () => {
    expect(parseCursor('120,45')).toEqual({ x: 120, y: 45 });
    expect(parseCursor(' -5,0 \n')).toEqual({ x: -5, y: 0 });
    expect(() => parseCursor('nope')).toThrow();
  });
});

describe('coordinate maths', () => {
  it('input space is physical pixels', () => {
    expect(inputSpace({ width: 1920, height: 1080, scaleFactor: 1, id: '1' })).toEqual({ width: 1920, height: 1080 });
    expect(inputSpace({ width: 1536, height: 864, scaleFactor: 1.25, id: '1' })).toEqual({ width: 1920, height: 1080 });
    expect(inputSpace({ width: 1440, height: 900, scaleFactor: 2, id: '1' })).toEqual({ width: 2880, height: 1800 });
  });
  it('capture size fits the budget and never upscales', () => {
    expect(captureSize({ width: 1920, height: 1080, scaleFactor: 1, id: '1' }, 1280, 800)).toEqual({ width: 1280, height: 720 });
    expect(captureSize({ width: 1440, height: 900, scaleFactor: 2, id: '1' }, 1280, 800)).toEqual({ width: 1280, height: 800 });
    expect(captureSize({ width: 1536, height: 864, scaleFactor: 1.25, id: '1' }, 1280, 800)).toEqual({ width: 1280, height: 720 });
    expect(captureSize({ width: 800, height: 600, scaleFactor: 1, id: '1' }, 1280, 800)).toEqual({ width: 800, height: 600 });
    expect(captureSize({ width: 1, height: 1, scaleFactor: 1, id: '1' }, 1280, 800)).toEqual({ width: 1, height: 1 });
  });
  it('clamps points to the screen', () => {
    const s = { width: 1920, height: 1080 };
    expect(clampToScreen(-10, 5000, s)).toEqual([0, 1079]);
    expect(clampToScreen(1919.6, 10.4, s)).toEqual([1919, 10]);
    expect(clampToScreen(5, 5, { width: 0, height: 0 })).toEqual([0, 0]);
  });
  it('agrees with the harness scaling in both directions', () => {
    const real = inputSpace({ width: 1440, height: 900, scaleFactor: 2, id: '1' });
    const img = fitWithin(real.width, real.height, 1280, 800);
    const scale = { imageWidth: img.width, imageHeight: img.height, screenWidth: real.width, screenHeight: real.height };
    expect(toScreen([640, 400], scale)).toEqual([1440, 900]);
    expect(toImage([2880, 1800], scale)).toEqual([1280, 800]);
    const [bx, by] = toImage(toScreen([333, 77], scale), scale);
    expect(Math.abs(bx - 333)).toBeLessThanOrEqual(1);
    expect(Math.abs(by - 77)).toBeLessThanOrEqual(1);
  });
});

describe('DesktopComputerController', () => {
  const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
  const screen = (scaleFactor = 1): ScreenProvider & { asked: unknown[] } => {
    const s = {
      asked: [] as unknown[],
      primaryDisplay: () => ({ width: 1920, height: 1080, scaleFactor, id: '7' }),
      capture: async (size: { width: number; height: number }, displayId: string) => {
        s.asked.push({ size, displayId });
        return { png: PNG, width: size.width, height: size.height };
      },
    };
    return s;
  };
  const recorder = (stdout = '') => {
    const calls: { file: string; args: string[] }[] = [];
    const exec: ExecFn = async (file, args) => {
      calls.push({ file, args });
      return { stdout, stderr: '' };
    };
    return { calls, exec };
  };

  it('takes a scaled screenshot and reports the real screen size', async () => {
    const sp = screen(2);
    const notes: string[] = [];
    let wrapped = 0;
    const c = new DesktopComputerController({ platform: 'linux', screen: sp, linuxBackend: 'xdotool', hooks: { onAction: (t) => notes.push(t), aroundCapture: (fn) => (wrapped++, fn()) } });
    const shot = await c.screenshot({ maxWidth: 1280, maxHeight: 800 });
    expect(sp.asked).toEqual([{ size: { width: 1280, height: 720 }, displayId: '7' }]);
    expect(shot).toEqual({ data: PNG.toString('base64'), mimeType: 'image/png', width: 1280, height: 720, screenWidth: 3840, screenHeight: 2160 });
    expect(await c.screenSize()).toEqual({ width: 3840, height: 2160 });
    expect(wrapped).toBe(1);
    expect(notes).toEqual(['Taking a screenshot']);
  });

  it('drives xdotool on Linux with clamped coordinates', async () => {
    const { calls, exec } = recorder('X=10\nY=20\n');
    const notes: string[] = [];
    const c = new DesktopComputerController({ platform: 'linux', screen: screen(), linuxBackend: 'xdotool', exec, hooks: { onAction: (t) => notes.push(t) } });
    await c.click(99999, -4, 'left', 1);
    await c.type('hello; rm -rf /');
    await c.key('ctrl+s');
    await c.scroll(5, 5, 0, 2);
    expect(await c.cursorPosition()).toEqual({ x: 10, y: 20 });
    expect(calls[0]).toEqual({ file: 'xdotool', args: ['mousemove', '--sync', '1919', '0', 'click', '--repeat', '1', '--delay', '90', '1'] });
    expect(calls[1]!.args.at(-1)).toBe('hello; rm -rf /');
    expect(calls[2]!.args.at(-1)).toBe('ctrl+s');
    expect(calls.every((x) => x.file === 'xdotool')).toBe(true);
    expect(notes).toEqual(['Click at 1919, 0', 'Type 15 characters', 'Press ctrl+s', 'Scroll down at 5, 5']);
  });

  it('uses ydotool on Wayland and cannot read the pointer', async () => {
    const { calls, exec } = recorder();
    const c = new DesktopComputerController({ platform: 'linux', screen: screen(), linuxBackend: 'ydotool', exec });
    await c.move(1, 2);
    await c.drag(0, 0, 10, 10);
    expect(calls.every((x) => x.file === 'ydotool')).toBe(true);
    await expect(c.cursorPosition()).rejects.toThrow(/Wayland/);
  });

  it('explains when no input backend exists, and refuses huge text', async () => {
    const c = new DesktopComputerController({ platform: 'linux', screen: screen(), linuxBackend: null, exec: recorder().exec });
    await expect(c.click(1, 1, 'left', 1)).rejects.toThrow(/not available/);
    const d = new DesktopComputerController({ platform: 'linux', screen: screen(), linuxBackend: 'xdotool', exec: recorder().exec });
    await expect(d.type('x'.repeat(20_001))).rejects.toThrow(/too long/);
  });

  it('sends PowerShell statements on Windows', async () => {
    const sent: string[] = [];
    const ps = { exec: async (s: string) => (sent.push(s), s.includes('Cursor') ? '7,8' : ''), dispose() {} };
    const c = new DesktopComputerController({ platform: 'win32', screen: screen(1.25), powershell: ps as never });
    await c.click(100, 200, 'left', 2);
    await c.key('ctrl+c');
    await c.drag(1, 2, 3, 4);
    expect(await c.cursorPosition()).toEqual({ x: 7, y: 8 });
    expect(sent).toEqual(["[MoonPie.Input]::Click(100, 200, 'left', 2)", '[MoonPie.Input]::Chord(@(17, 67))', '[MoonPie.Input]::Drag(1, 2, 3, 4)', '[MoonPie.Input]::Cursor()']);
  });

  it('refuses other platforms', async () => {
    const c = new DesktopComputerController({ platform: 'freebsd', screen: screen() });
    await expect(c.move(1, 1)).rejects.toThrow(/not implemented for freebsd/);
  });
});
