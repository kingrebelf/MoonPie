import { describe, expect, it } from 'vitest';
import { cliclick, JXA, jxa, macKey, MAC_FLAG, MAC_GUIDANCE, macInput, toPoints, utf8Base64 } from '../src/main/computer/mac';
import { DesktopComputerController, detectCapabilities, type ExecFn, type ScreenProvider } from '../src/main/computer/controller';
import { buildConnectLink, cleanServerAddress, connectLinkFromArgv, parseConnectLink, sendsKeyInClearText, serverFromClipboard } from '../src/shared/deeplink';
import { acceleratorParts, prettyAccelerator, primaryModifier } from '../src/shared/accelerator';
import { defaultPanicHotkey, DEFAULT_PANIC_HOTKEY, MAC_PANIC_HOTKEY } from '../src/shared/settings';
import { macMenuTemplate } from '../src/main/menu';

describe('server addresses that would send the API key in plain text', () => {
  it('warns for http:// across the internet only', () => {
    for (const address of ['http://ai.example.com', 'http://203.0.113.7:7700', 'http://[2001:db8::1]:7700', 'http://8.8.8.8']) expect(sendsKeyInClearText(address), address).toBe(true);
    for (const address of [
      'https://ai.example.com', 'http://localhost:7700', 'http://127.0.0.1:7700', 'http://192.168.1.20:7700', 'http://10.0.0.5', 'http://172.20.1.1',
      'http://100.101.102.103:7700', 'http://box.tail1234.ts.net:7700', 'http://studio.local:7700', 'http://[::1]:7700', 'http://[fd12::1]:7700', 'not a url', '',
    ]) expect(sendsKeyInClearText(address), address).toBe(false);
  });
});

const OSA = ['-l', 'JavaScript', '-e'];

describe('macOS coordinates', () => {
  it('turns physical pixels into points', () => {
    expect(toPoints(2880, 1800, 2)).toEqual([1440, 900]);
    expect(toPoints(101, 51, 2)).toEqual([51, 26]);
    expect(toPoints(1920, 1080, 1)).toEqual([1920, 1080]);
    expect(toPoints(-5, Number.NaN, 2)).toEqual([0, 0]);
    expect(toPoints(100, 100, 0)).toEqual([100, 100]);
    expect(toPoints(100, 100, Number.NaN)).toEqual([100, 100]);
  });
});

describe('JXA programs', () => {
  it('are valid JavaScript with a run(argv) entry and no data in them', () => {
    for (const [name, src] of Object.entries(JXA)) {
      expect(src.startsWith('function run(argv){'), name).toBe(true);
      // Parses as JavaScript (osascript -l JavaScript is JavaScriptCore).
      expect(() => new Function(`${src}; return run;`), name).not.toThrow();
    }
    expect(JXA.scroll).toContain('CGEventCreateScrollWheelEvent2');
    expect(JXA.type).toContain('CGEventKeyboardSetUnicodeString');
    expect(JXA.cursor).toContain('CGEventGetLocation');
  });
});

describe('jxa argv', () => {
  it('builds mouse actions with integer points', () => {
    expect(jxa.move(10.4, 20.6)).toEqual([{ file: 'osascript', args: [...OSA, JXA.move, '10', '21'] }]);
    expect(jxa.click(5, 6, 'left', 1)[0]!.args.slice(4)).toEqual(['5', '6', 'left', '1']);
    expect(jxa.click(5, 6, 'right', 2)[0]!.args.slice(4)).toEqual(['5', '6', 'right', '2']);
    expect(jxa.click(5, 6, 'middle', 1)[0]!.args.slice(4)).toEqual(['5', '6', 'middle', '1']);
    expect(jxa.drag(0, 0, 100, 50)[0]!.args.slice(4)).toEqual(['0', '0', '100', '50']);
    expect(jxa.move(-3, Number.NaN)[0]!.args.slice(4)).toEqual(['0', '0']);
  });
  it('flips the scroll direction for CoreGraphics and clamps', () => {
    // Harness: dy > 0 = down. CoreGraphics: positive wheel1 = up.
    expect(jxa.scroll(1, 2, 0, 3)[0]!.args.slice(4)).toEqual(['1', '2', '-3', '0']);
    expect(jxa.scroll(1, 2, 0, -2)[0]!.args.slice(4)).toEqual(['1', '2', '2', '0']);
    expect(jxa.scroll(1, 2, 4, 0)[0]!.args.slice(4)).toEqual(['1', '2', '0', '-4']);
    expect(jxa.scroll(1, 2, 0, 9999)[0]!.args.slice(4)).toEqual(['1', '2', '-50', '0']);
  });
  it('carries typed text as base64, never inside the script', () => {
    for (const text of [`it's "quoted"`, 'back\\slash', 'line1\nline2', 'é 日本 🙂', "'); do shell script \"rm -rf ~\" --", '-e evil']) {
      const [cmd] = jxa.type(text);
      expect(cmd!.args.slice(0, 4)).toEqual([...OSA, JXA.type]);
      expect(cmd!.args).toHaveLength(5);
      expect(Buffer.from(cmd!.args[4]!, 'base64').toString('utf8')).toBe(text);
      expect(cmd!.args[4]).toMatch(/^[A-Za-z0-9+/=]*$/);
    }
    expect(utf8Base64('A')).toBe('QQ==');
  });
  it('reads the cursor', () => {
    expect(jxa.cursor()).toEqual({ file: 'osascript', args: [...OSA, JXA.cursor] });
    expect(jxa.parseCursor('640,400\n')).toEqual({ x: 640, y: 400 });
    expect(() => jxa.parseCursor('nope')).toThrow();
  });
});

describe('macOS key combos', () => {
  it('maps keys to virtual key codes and flags', () => {
    expect(macKey('cmd+c')).toEqual({ keyCode: 8, flags: MAC_FLAG.meta });
    expect(macKey('Command+Shift+P')).toEqual({ keyCode: 35, flags: MAC_FLAG.meta | MAC_FLAG.shift });
    expect(macKey('option+left')).toEqual({ keyCode: 123, flags: MAC_FLAG.alt });
    expect(macKey('ctrl+a')).toEqual({ keyCode: 0, flags: MAC_FLAG.ctrl });
    expect(macKey('Enter')).toEqual({ keyCode: 36, flags: 0 });
    expect(macKey('Escape')).toEqual({ keyCode: 53, flags: 0 });
    expect(macKey('tab')).toEqual({ keyCode: 48, flags: 0 });
    expect(macKey('space')).toEqual({ keyCode: 49, flags: 0 });
    expect(macKey('backspace')).toEqual({ keyCode: 51, flags: 0 });
    expect(macKey('delete')).toEqual({ keyCode: 117, flags: 0 });
    expect(macKey('F5')).toEqual({ keyCode: 96, flags: 0 });
    expect(macKey('f12')).toEqual({ keyCode: 111, flags: 0 });
    expect(macKey('up')).toEqual({ keyCode: 126, flags: 0 });
    expect(macKey('5')).toEqual({ keyCode: 23, flags: 0 });
    expect(macKey('win+space')).toEqual({ keyCode: 49, flags: MAC_FLAG.meta });
  });
  it('adds shift for capitals and shifted characters; bare modifiers press their own key', () => {
    expect(macKey('A')).toEqual({ keyCode: 0, flags: MAC_FLAG.shift });
    expect(macKey('?')).toEqual({ keyCode: 44, flags: MAC_FLAG.shift });
    expect(macKey('cmd++')).toEqual({ keyCode: 24, flags: MAC_FLAG.meta | MAC_FLAG.shift });
    expect(macKey('shift')).toEqual({ keyCode: 56, flags: 0 });
    expect(macKey('cmd+shift')).toEqual({ keyCode: 56, flags: MAC_FLAG.meta });
  });
  it('builds the key command and refuses unknown keys', () => {
    expect(jxa.key('cmd+v')).toEqual([{ file: 'osascript', args: [...OSA, JXA.key, '9', String(0x100000)] }]);
    expect(() => macKey('é')).toThrow(/cannot be sent on macOS/);
  });
});

describe('cliclick argv', () => {
  it('uses cliclick for the pointer and typing, jxa for the rest', () => {
    expect(cliclick.move(10, 20)).toEqual([{ file: 'cliclick', args: ['m:10,20'] }]);
    expect(cliclick.click(1, 2, 'left', 1)[0]!.args).toEqual(['c:1,2']);
    expect(cliclick.click(1, 2, 'left', 2)[0]!.args).toEqual(['dc:1,2']);
    expect(cliclick.click(1, 2, 'right', 1)[0]!.args).toEqual(['rc:1,2']);
    expect(cliclick.click(1, 2, 'middle', 1)[0]!.file).toBe('osascript');
    expect(cliclick.drag(0, 0, 10, 20)[0]!.args).toEqual(['-w', '60', 'dd:0,0', 'dm:5,10', 'dm:10,20', 'du:10,20']);
    expect(cliclick.scroll(1, 1, 0, 1)[0]!.file).toBe('osascript');
    expect(cliclick.key('cmd+c')[0]!.file).toBe('osascript');
    expect(cliclick.cursor()).toEqual({ file: 'cliclick', args: ['p'] });
    expect(cliclick.parseCursor('12,34')).toEqual({ x: 12, y: 34 });
  });
  it('types text literally, newlines as Return', () => {
    expect(cliclick.type('-w 9 $(x)')[0]!.args).toEqual(['t:-w 9 $(x)']);
    expect(cliclick.type('a\nb\r\n')[0]!.args).toEqual(['t:a', 'kp:return', 't:b', 'kp:return']);
    expect(cliclick.type('')).toEqual([]);
    expect(macInput('cliclick')).toBe(cliclick);
    expect(macInput('jxa')).toBe(jxa);
  });
});

describe('DesktopComputerController on macOS', () => {
  const screen = (scaleFactor = 2): ScreenProvider => ({
    primaryDisplay: () => ({ width: 1440, height: 900, scaleFactor, id: '1' }),
    capture: async (size) => ({ png: Buffer.from('x'), width: size.width, height: size.height }),
  });
  const recorder = (stdout = '') => {
    const calls: { file: string; args: string[] }[] = [];
    const exec: ExecFn = async (file, args) => (calls.push({ file, args }), { stdout, stderr: '' });
    return { calls, exec };
  };

  it('converts screenshot pixels to points before acting', async () => {
    const { calls, exec } = recorder('720,450');
    const c = new DesktopComputerController({ platform: 'darwin', screen: screen(2), macBackend: 'jxa', exec });
    expect(await c.screenSize()).toEqual({ width: 2880, height: 1800 });
    await c.click(2000, 1000, 'left', 1);
    await c.drag(0, 0, 2880, 1800);
    await c.scroll(100, 100, 0, 2);
    await c.type('hi');
    await c.key('cmd+s');
    expect(calls[0]!.args.slice(4)).toEqual(['1000', '500', 'left', '1']);
    // Clamped to the last pixel (2879, 1799), then halved.
    expect(calls[1]!.args.slice(4)).toEqual(['0', '0', '1440', '900']);
    expect(calls[2]!.args.slice(4)).toEqual(['50', '50', '-2', '0']);
    expect(calls.every((x) => x.file === 'osascript')).toBe(true);
    // The cursor comes back in points and is reported in pixels.
    expect(await c.cursorPosition()).toEqual({ x: 1440, y: 900 });
  });

  it('uses cliclick when it is installed', async () => {
    const { calls, exec } = recorder('10,20');
    const c = new DesktopComputerController({ platform: 'darwin', screen: screen(1), macBackend: 'cliclick', exec });
    await c.move(30, 40);
    await c.type('x');
    expect(calls.map((x) => x.file)).toEqual(['cliclick', 'cliclick']);
    expect(calls[0]!.args).toEqual(['m:30,40']);
    expect(await c.cursorPosition()).toEqual({ x: 10, y: 20 });
  });

  it('detects capabilities on darwin with permission guidance', async () => {
    const d = await detectCapabilities('darwin', { PATH: '/nonexistent' });
    expect(d.capabilities.platform).toBe('darwin');
    expect(d.capabilities.session).toBe('macos');
    expect(d.capabilities.screenshot.ok).toBe(true);
    expect(d.capabilities.input.ok).toBe(true);
    expect(['applescript', 'cliclick']).toContain(d.capabilities.input.backend);
    expect(d.capabilities.guidance).toBe(MAC_GUIDANCE);
    expect(d.capabilities.guidance.join(' ')).toMatch(/Screen Recording/);
    expect(d.capabilities.guidance.join(' ')).toMatch(/Accessibility/);
  });
});

describe('moonpie:// connect links', () => {
  it('parses a link from a Downloads page', () => {
    expect(parseConnectLink(buildConnectLink('https://ai.example.com'))).toEqual({ server: 'https://ai.example.com' });
    expect(parseConnectLink('moonpie://connect?server=http%3A%2F%2F192.168.1.20%3A7700')).toEqual({ server: 'http://192.168.1.20:7700' });
    expect(parseConnectLink('moonpie://connect/?server=https%3A%2F%2Fai.example.com%2Fdownloads%2F')).toEqual({ server: 'https://ai.example.com' });
    expect(parseConnectLink('MOONPIE://Connect?server=https://ai.example.com')).toEqual({ server: 'https://ai.example.com' });
  });
  it('refuses anything else', () => {
    for (const bad of [
      'moonpie://connect',
      'moonpie://other?server=https://ai.example.com',
      'moonpie://connect?server=file%3A%2F%2F%2Fetc%2Fpasswd',
      'moonpie://connect?server=javascript%3Aalert(1)',
      'moonpie://connect?server=https%3A%2F%2Fuser%3Apass%40ai.example.com',
      'https://ai.example.com',
      'moonpie://connect?server=' + encodeURIComponent('https://' + 'a'.repeat(600) + '.com'),
      'x'.repeat(3000),
    ]) expect(parseConnectLink(bad), bad.slice(0, 60)).toBeNull();
  });
  it('finds the link among arguments', () => {
    expect(connectLinkFromArgv(['/opt/Moon-Pie/moonpie', '--no-sandbox', 'moonpie://connect?server=https%3A%2F%2Fai.example.com'])).toEqual({ server: 'https://ai.example.com' });
    expect(connectLinkFromArgv(['/opt/Moon-Pie/moonpie'])).toBeNull();
  });
  it('cleans server addresses and reads the clipboard carefully', () => {
    expect(cleanServerAddress('https://ai.example.com/v1/')).toBe('https://ai.example.com');
    expect(cleanServerAddress('ftp://ai.example.com')).toBeNull();
    expect(cleanServerAddress('https://ai.example.com/\nx')).toBeNull();
    expect(serverFromClipboard('  https://ai.example.com:8443/downloads  ')).toBe('https://ai.example.com:8443');
    expect(serverFromClipboard('moonpie://connect?server=http%3A%2F%2F127.0.0.1%3A7700')).toBe('http://127.0.0.1:7700');
    expect(serverFromClipboard('some words https://ai.example.com')).toBeNull();
    expect(serverFromClipboard('mp_secretkey')).toBeNull();
    expect(serverFromClipboard('')).toBeNull();
  });
});

describe('shortcuts per platform', () => {
  it('shows accelerators the way each system writes them', () => {
    expect(acceleratorParts('Control+Alt+Escape', 'linux')).toEqual(['Ctrl', 'Alt', 'Esc']);
    expect(prettyAccelerator('Control+Alt+Escape', 'win32')).toBe('Ctrl + Alt + Esc');
    expect(acceleratorParts('Command+Shift+Escape', 'darwin')).toEqual(['⌘', '⇧', 'Esc']);
    expect(prettyAccelerator('CommandOrControl+K', 'darwin')).toBe('⌘K');
    expect(prettyAccelerator('CommandOrControl+K', 'linux')).toBe('Ctrl + K');
    expect(primaryModifier('darwin')).toBe('⌘');
    expect(primaryModifier('win32')).toBe('Ctrl');
  });
  it('picks a panic hotkey that does not clash with Force Quit on a Mac', () => {
    expect(defaultPanicHotkey('darwin')).toBe(MAC_PANIC_HOTKEY);
    expect(defaultPanicHotkey('linux')).toBe(DEFAULT_PANIC_HOTKEY);
    expect(MAC_PANIC_HOTKEY).not.toBe('Command+Alt+Escape');
  });
});

describe('macOS menu', () => {
  it('has the standard roles that make Cmd shortcuts work', () => {
    const called: string[] = [];
    const t = macMenuTemplate('Moon-Pie', { openSettings: () => called.push('settings'), openPalette: () => called.push('palette'), openSessions: () => called.push('sessions'), stopAll: () => called.push('stop'), checkUpdates: () => called.push('updates') });
    const roles = JSON.stringify(t);
    for (const role of ['about', 'hide', 'quit', 'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'windowMenu', 'togglefullscreen']) expect(roles).toContain(`"${role}"`);
    const items = t.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : []));
    const settings = items.find((i) => i.accelerator === 'Command+,')!;
    (settings.click as () => void)();
    expect(called).toEqual(['settings']);
    expect(t[0]!.label).toBe('Moon-Pie');
  });
});
