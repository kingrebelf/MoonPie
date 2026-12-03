/**
 * Windows input backend: one long-lived PowerShell process with a small C# class compiled through `Add-Type`
 * that calls `SendInput`. No native add-on and nothing to install; PowerShell ships with Windows.
 *
 * The functions here only build PowerShell source. Text never appears in that source as text: it is carried as
 * base64, so nothing the model types can break out of the command.
 */
import { parseCombo, type Modifier } from './keys.js';

/** C# helper. Mouse positions are absolute physical pixels of the primary display; the process is made DPI aware. */
export const WINDOWS_HELPER_CSHARP = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Threading;
namespace MoonPie {
  public static class Input {
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    const uint MOUSE = 0, KEYBOARD = 1;
    const uint LEFTDOWN = 0x2, LEFTUP = 0x4, RIGHTDOWN = 0x8, RIGHTUP = 0x10, MIDDLEDOWN = 0x20, MIDDLEUP = 0x40, WHEEL = 0x800, HWHEEL = 0x1000;
    const uint KEYUP = 0x2, UNICODE = 0x4;
    static bool aware = false;
    static void Aware() { if (!aware) { SetProcessDPIAware(); aware = true; } }
    static void Send(INPUT[] inputs) { if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length) throw new Exception("SendInput was blocked (error " + Marshal.GetLastWin32Error() + "). An elevated window may have the focus."); }
    static INPUT Mouse(uint flags, uint data) { var i = new INPUT(); i.type = MOUSE; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i; }
    static INPUT Key(ushort vk, ushort scan, uint flags) { var i = new INPUT(); i.type = KEYBOARD; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i; }
    public static void Move(int x, int y) { Aware(); if (!SetCursorPos(x, y)) throw new Exception("SetCursorPos failed."); }
    public static string Cursor() { Aware(); POINT p; GetCursorPos(out p); return p.X + "," + p.Y; }
    public static void Button(string button, bool down) {
      uint f = button == "right" ? (down ? RIGHTDOWN : RIGHTUP) : button == "middle" ? (down ? MIDDLEDOWN : MIDDLEUP) : (down ? LEFTDOWN : LEFTUP);
      Send(new INPUT[] { Mouse(f, 0) });
    }
    public static void Click(int x, int y, string button, int count) {
      Move(x, y); Thread.Sleep(30);
      for (int i = 0; i < count; i++) { Button(button, true); Thread.Sleep(20); Button(button, false); if (i + 1 < count) Thread.Sleep(80); }
    }
    public static void Drag(int x1, int y1, int x2, int y2) {
      Move(x1, y1); Thread.Sleep(60); Button("left", true); Thread.Sleep(120);
      Move((x1 + x2) / 2, (y1 + y2) / 2); Thread.Sleep(60); Move(x2, y2); Thread.Sleep(120); Button("left", false);
    }
    public static void Scroll(int x, int y, int dx, int dy) {
      Move(x, y); Thread.Sleep(30);
      if (dy != 0) Send(new INPUT[] { Mouse(WHEEL, unchecked((uint)(-dy * 120))) });
      if (dx != 0) Send(new INPUT[] { Mouse(HWHEEL, unchecked((uint)(dx * 120))) });
    }
    public static void TypeText(string text) {
      foreach (char c in text) {
        if (c == '\r') continue;
        if (c == '\n') { Send(new INPUT[] { Key(0x0D, 0, 0), Key(0x0D, 0, KEYUP) }); }
        else { Send(new INPUT[] { Key(0, c, UNICODE), Key(0, c, UNICODE | KEYUP) }); }
        Thread.Sleep(8);
      }
    }
    public static void Chord(int[] vks) {
      for (int i = 0; i < vks.Length; i++) { Send(new INPUT[] { Key((ushort)vks[i], 0, 0) }); Thread.Sleep(15); }
      for (int i = vks.Length - 1; i >= 0; i--) { Send(new INPUT[] { Key((ushort)vks[i], 0, KEYUP) }); Thread.Sleep(15); }
    }
  }
}`;

const VK_MOD: Record<Modifier, number> = { ctrl: 0x11, alt: 0x12, shift: 0x10, meta: 0x5b };
const VK: Record<string, number> = {
  enter: 0x0d, escape: 0x1b, tab: 0x09, space: 0x20, backspace: 0x08, delete: 0x2e, insert: 0x2d,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  capslock: 0x14, printscreen: 0x2c, menu: 0x5d,
  ';': 0xba, '=': 0xbb, '+': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
};

export function virtualKeys(combo: string): number[] {
  const { modifiers, key } = parseCombo(combo);
  const out = modifiers.map((m) => VK_MOD[m]);
  if (key === null) return out;
  let vk: number | undefined = VK[key];
  if (vk === undefined && /^f\d+$/.test(key)) vk = 0x70 + Number(key.slice(1)) - 1;
  if (vk === undefined && /^[a-z]$/i.test(key)) vk = key.toUpperCase().charCodeAt(0);
  if (vk === undefined && /^[0-9]$/.test(key)) vk = key.charCodeAt(0);
  if (vk === undefined) throw new Error(`The key "${key}" cannot be sent as a key press on Windows. Use the type action for text.`);
  if (key === '+' && !out.includes(0x10)) out.push(0x10);
  out.push(vk);
  return out;
}

const int = (n: number) => String(Math.round(Number.isFinite(n) ? n : 0));
const psString = (s: 'left' | 'right' | 'middle') => `'${s}'`;

/** UTF-16LE base64, the encoding PowerShell's `-EncodedCommand` and `[Text.Encoding]::Unicode` use. */
export function utf16Base64(text: string): string {
  return Buffer.from(text, 'utf16le').toString('base64');
}

/** One PowerShell statement per action. */
export const windowsCommands = {
  bootstrap(): string {
    return `Add-Type -TypeDefinition ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${utf16Base64(WINDOWS_HELPER_CSHARP)}'))) -Language CSharp`;
  },
  move: (x: number, y: number) => `[MoonPie.Input]::Move(${int(x)}, ${int(y)})`,
  click: (x: number, y: number, button: 'left' | 'right' | 'middle', count: 1 | 2) => `[MoonPie.Input]::Click(${int(x)}, ${int(y)}, ${psString(button)}, ${count === 2 ? 2 : 1})`,
  drag: (x1: number, y1: number, x2: number, y2: number) => `[MoonPie.Input]::Drag(${int(x1)}, ${int(y1)}, ${int(x2)}, ${int(y2)})`,
  scroll: (x: number, y: number, dx: number, dy: number) => `[MoonPie.Input]::Scroll(${int(x)}, ${int(y)}, ${int(Math.max(-50, Math.min(50, dx)))}, ${int(Math.max(-50, Math.min(50, dy)))})`,
  type: (text: string) => `[MoonPie.Input]::TypeText([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${utf16Base64(text)}')))`,
  key: (combo: string) => `[MoonPie.Input]::Chord(@(${virtualKeys(combo).join(', ')}))`,
  cursor: () => `[MoonPie.Input]::Cursor()`,
};

/**
 * Wrap a statement so the session prints exactly one marker line when it is done:
 * `MPOK <id> <base64 output>` or `MPERR <id> <base64 message>`.
 */
export function wrapStatement(id: string, statement: string): string {
  if (!/^[A-Za-z0-9]+$/.test(id)) throw new Error('bad id');
  return (
    `try { $r = (${statement}); [Console]::Out.WriteLine('MPOK ${id} ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$r))) } ` +
    `catch { [Console]::Out.WriteLine('MPERR ${id} ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.Exception.Message))) }`
  );
}

export function parseMarker(line: string): { kind: 'ok' | 'err'; id: string; text: string } | null {
  const m = /^(MPOK|MPERR) ([A-Za-z0-9]+) ?([A-Za-z0-9+/=]*)\s*$/.exec(line);
  if (!m) return null;
  return { kind: m[1] === 'MPOK' ? 'ok' : 'err', id: m[2]!, text: Buffer.from(m[3] ?? '', 'base64').toString('utf8') };
}

export function parseCursor(text: string): { x: number; y: number } {
  const m = /^(-?\d+),(-?\d+)$/.exec(text.trim());
  if (!m) throw new Error('Windows did not report the pointer position.');
  return { x: Number(m[1]), y: Number(m[2]) };
}
