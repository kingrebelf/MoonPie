/**
 * The app's implementation of the harness `ComputerController`.
 *
 *   screenshots  Electron `desktopCapturer` (X11, Windows; on Wayland through the desktop portal)
 *   input        Linux: xdotool or ydotool. Windows: a PowerShell session calling SendInput. macOS: CoreGraphics
 *                events through `osascript -l JavaScript`, or cliclick when it is installed (see mac.ts).
 *
 * Coordinates given to the input methods are physical pixels of the chosen display (Settings → Computer control;
 * the primary display by default), which is what xdotool and SendInput (in a DPI-aware process) use; the display's
 * origin is added just before a tool runs (`DisplayInfo.x/y`). The harness scales between those and the screenshot the model sees.
 * macOS posts events in points, so the darwin path divides by the display's scale factor just before it acts.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, constants as fsConstants } from 'node:fs/promises';
import nodePath from 'node:path';
import { fitWithin, type ComputerController, type MouseButton, type Screenshot } from '@moonpie/harness';
import type { ComputerCapabilities } from '../../shared/types.js';
import { chooseLinuxBackend, xdotool, ydotool, type Command, type LinuxBackend } from './linux.js';
import { MAC_GUIDANCE, macInput, toPoints, type MacBackend } from './mac.js';
import { parseCursor, parseMarker, windowsCommands, wrapStatement } from './windows.js';
import { choosePointerBackend, parsePointer, pointerCommand, type PointerBackend } from './pointer.js';

export interface DisplayInfo {
  /** Size in device-independent pixels, as Electron reports it. */
  width: number;
  height: number;
  scaleFactor: number;
  id: string;
  /** Top-left corner of the display on the desktop, in device-independent pixels. 0, 0 when left out. */
  x?: number;
  y?: number;
}

/** A point on a display (physical pixels from its top-left corner) as a desktop-wide position for the input tools. */
export function toDesktop(x: number, y: number, display: DisplayInfo): [number, number] {
  const s = display.scaleFactor || 1;
  return [x + Math.round((display.x ?? 0) * s), y + Math.round((display.y ?? 0) * s)];
}

/**
 * A desktop-wide pointer position back to physical pixels of the display. `logical`: the position is in
 * device-independent pixels (Wayland compositors, Electron); otherwise in physical pixels (xdotool, Windows).
 */
export function fromDesktop(x: number, y: number, display: DisplayInfo, logical: boolean): { x: number; y: number } {
  const s = display.scaleFactor || 1;
  if (logical) return { x: Math.round((x - (display.x ?? 0)) * s), y: Math.round((y - (display.y ?? 0)) * s) };
  return { x: x - Math.round((display.x ?? 0) * s), y: y - Math.round((display.y ?? 0) * s) };
}

/** Size of the display in the pixels the input tools use. */
export function inputSpace(display: DisplayInfo): { width: number; height: number } {
  return { width: Math.round(display.width * display.scaleFactor), height: Math.round(display.height * display.scaleFactor) };
}

/** Thumbnail size to ask the capturer for: the screen scaled to fit the model's budget, never upscaled. */
export function captureSize(display: DisplayInfo, maxWidth: number, maxHeight: number): { width: number; height: number } {
  const real = inputSpace(display);
  const fit = fitWithin(real.width, real.height, maxWidth, maxHeight);
  return { width: Math.max(1, fit.width), height: Math.max(1, fit.height) };
}

/** Keep a point inside the screen; a model that is off by a few pixels should not click another display. */
export function clampToScreen(x: number, y: number, screen: { width: number; height: number }): [number, number] {
  return [Math.min(Math.max(0, Math.round(x)), Math.max(0, screen.width - 1)), Math.min(Math.max(0, Math.round(y)), Math.max(0, screen.height - 1))];
}

export interface ScreenProvider {
  /** The display computer control uses (the chosen one, else the primary one). */
  primaryDisplay(): DisplayInfo;
  /** Where Electron last saw the pointer, in device-independent pixels (a Wayland fallback). */
  cursor?(): { x: number; y: number };
  /** PNG bytes of the primary display at the given size. */
  capture(size: { width: number; height: number }, displayId: string): Promise<{ png: Buffer; width: number; height: number }>;
}

export type ExecFn = (file: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;

export const defaultExec: ExecFn = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        reject(new Error(code === 'ENOENT' ? `${file} is not installed.` : `${file} failed: ${String(stderr || err.message).trim().slice(0, 400)}`));
      } else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Long-lived PowerShell process that runs one statement at a time and reports through marker lines. */
export class PowerShellSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private readonly waiters = new Map<string, { resolve: (text: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private seq = 0;
  private boot: Promise<void> | null = null;

  constructor(private readonly exe = 'powershell.exe') {}

  private start(): Promise<void> {
    if (this.boot) return this.boot;
    const child = spawn(this.exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], { windowsHide: true });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        const marker = parseMarker(line);
        if (!marker) continue;
        const w = this.waiters.get(marker.id);
        if (!w) continue;
        this.waiters.delete(marker.id);
        clearTimeout(w.timer);
        if (marker.kind === 'ok') w.resolve(marker.text);
        else w.reject(new Error(marker.text || 'The input helper failed.'));
      }
    });
    const fail = (why: string) => {
      this.child = null;
      this.boot = null;
      for (const w of this.waiters.values()) {
        clearTimeout(w.timer);
        w.reject(new Error(why));
      }
      this.waiters.clear();
    };
    child.on('error', (err) => fail(`PowerShell could not be started: ${err.message}`));
    child.on('exit', () => fail('The input helper stopped.'));
    child.stderr.on('data', () => {});
    this.boot = this.run(windowsCommands.bootstrap(), 30_000).then(() => undefined);
    this.boot.catch(() => {
      this.boot = null;
    });
    return this.boot;
  }

  private run(statement: string, timeoutMs: number): Promise<string> {
    const child = this.child;
    if (!child) return Promise.reject(new Error('The input helper is not running.'));
    const id = `c${(++this.seq).toString(36)}`;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error('The input helper did not answer in time.'));
      }, timeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      child.stdin.write(`${wrapStatement(id, statement)}\n`);
    });
  }

  async exec(statement: string, timeoutMs = 15_000): Promise<string> {
    await this.start();
    return this.run(statement, timeoutMs);
  }

  dispose(): void {
    this.child?.kill();
    this.child = null;
    this.boot = null;
  }
}

export interface ControllerHooks {
  /** Called before every action (also screenshots) so the app can show the overlay and log what happens. */
  onAction?(description: string): void;
  /** Wrap a capture so the app can hide its own overlay for the shot. */
  aroundCapture?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface ControllerOptions {
  platform: NodeJS.Platform;
  screen: ScreenProvider;
  linuxBackend?: LinuxBackend | null;
  /** macOS: `cliclick` when it is installed, else `jxa` (osascript, always there). Default `jxa`. */
  macBackend?: MacBackend | null;
  /** Linux: how the pointer position is read (pointer.ts). Default: xdotool on X11, nothing on Wayland. */
  pointerBackend?: PointerBackend | null;
  exec?: ExecFn;
  powershell?: PowerShellSession;
  hooks?: ControllerHooks;
}

export class DesktopComputerController implements ComputerController {
  private readonly exec: ExecFn;
  private ps: PowerShellSession | null;

  constructor(private readonly options: ControllerOptions) {
    this.exec = options.exec ?? defaultExec;
    this.ps = options.powershell ?? null;
  }

  private note(text: string): void {
    this.options.hooks?.onAction?.(text);
  }

  private space(): { width: number; height: number } {
    return inputSpace(this.options.screen.primaryDisplay());
  }

  /** A model's point, kept on the display, as the desktop-wide position the tools take. */
  private point(x: number, y: number): [number, number] {
    const display = this.options.screen.primaryDisplay();
    const [cx, cy] = clampToScreen(x, y, inputSpace(display));
    return toDesktop(cx, cy, display);
  }

  /** The same point on the display, for the overlay's action text. */
  private local(x: number, y: number): [number, number] {
    return clampToScreen(x, y, this.space());
  }

  private async runLinux(commands: Command[]): Promise<void> {
    for (const c of commands) {
      await this.exec(c.file, c.args, 15_000);
      if (c.settleMs) await sleep(c.settleMs);
    }
  }

  /**
   * macOS: the backend, and a converter from desktop-wide physical pixels (see `point`) to the points CoreGraphics
   * expects. The display origin is in points already, so it is taken off first and added back after the division.
   */
  private mac() {
    const d = this.options.screen.primaryDisplay();
    const scale = d.scaleFactor;
    return {
      input: macInput(this.options.macBackend ?? 'jxa'),
      p: (x: number, y: number): [number, number] => {
        const [lx, ly] = toPoints(x - Math.round((d.x ?? 0) * scale), y - Math.round((d.y ?? 0) * scale), scale);
        return [lx + (d.x ?? 0), ly + (d.y ?? 0)];
      },
    };
  }

  private linux() {
    const backend = this.options.linuxBackend;
    if (!backend) throw new Error('Mouse and keyboard control is not available on this desktop. Open Computer control in Moon-Pie to see what is missing.');
    return backend === 'xdotool' ? xdotool : ydotool;
  }

  private windows(statement: string): Promise<string> {
    this.ps ??= new PowerShellSession();
    return this.ps.exec(statement);
  }

  private unsupported(): never {
    throw new Error(`Computer control is not implemented for ${this.options.platform}.`);
  }

  async screenSize(): Promise<{ width: number; height: number }> {
    return this.space();
  }

  async screenshot(opts: { maxWidth: number; maxHeight: number }): Promise<Screenshot> {
    this.note('Taking a screenshot');
    const display = this.options.screen.primaryDisplay();
    const size = captureSize(display, opts.maxWidth, opts.maxHeight);
    const run = () => this.options.screen.capture(size, display.id);
    const shot = await (this.options.hooks?.aroundCapture ? this.options.hooks.aroundCapture(run) : run());
    const real = inputSpace(display);
    return { data: shot.png.toString('base64'), mimeType: 'image/png', width: shot.width, height: shot.height, screenWidth: real.width, screenHeight: real.height };
  }

  async click(x: number, y: number, button: MouseButton, count: 1 | 2): Promise<void> {
    const [px, py] = this.point(x, y);
    const [lx, ly] = this.local(x, y);
    this.note(`${count === 2 ? 'Double-click' : button === 'left' ? 'Click' : `${button[0]!.toUpperCase()}${button.slice(1)}-click`} at ${lx}, ${ly}`);
    if (this.options.platform === 'linux') return this.runLinux(this.linux().click(px, py, button, count));
    if (this.options.platform === 'win32') return void (await this.windows(windowsCommands.click(px, py, button, count)));
    if (this.options.platform === 'darwin') {
      const m = this.mac();
      return this.runLinux(m.input.click(...m.p(px, py), button, count));
    }
    this.unsupported();
  }

  async move(x: number, y: number): Promise<void> {
    const [px, py] = this.point(x, y);
    this.note(`Move pointer to ${this.local(x, y).join(', ')}`);
    if (this.options.platform === 'linux') return this.runLinux(this.linux().move(px, py));
    if (this.options.platform === 'win32') return void (await this.windows(windowsCommands.move(px, py)));
    if (this.options.platform === 'darwin') {
      const m = this.mac();
      return this.runLinux(m.input.move(...m.p(px, py)));
    }
    this.unsupported();
  }

  async drag(fromX: number, fromY: number, toX: number, toY: number): Promise<void> {
    const [ax, ay] = this.point(fromX, fromY);
    const [bx, by] = this.point(toX, toY);
    this.note(`Drag from ${this.local(fromX, fromY).join(', ')} to ${this.local(toX, toY).join(', ')}`);
    if (this.options.platform === 'linux') return this.runLinux(this.linux().drag(ax, ay, bx, by));
    if (this.options.platform === 'win32') return void (await this.windows(windowsCommands.drag(ax, ay, bx, by)));
    if (this.options.platform === 'darwin') {
      const m = this.mac();
      return this.runLinux(m.input.drag(...m.p(ax, ay), ...m.p(bx, by)));
    }
    this.unsupported();
  }

  async scroll(x: number, y: number, dx: number, dy: number): Promise<void> {
    const [px, py] = this.point(x, y);
    this.note(`Scroll ${dy ? (dy > 0 ? 'down' : 'up') : dx > 0 ? 'right' : 'left'} at ${this.local(x, y).join(', ')}`);
    if (this.options.platform === 'linux') return this.runLinux(this.linux().scroll(px, py, dx, dy));
    if (this.options.platform === 'win32') return void (await this.windows(windowsCommands.scroll(px, py, dx, dy)));
    if (this.options.platform === 'darwin') {
      const m = this.mac();
      return this.runLinux(m.input.scroll(...m.p(px, py), dx, dy));
    }
    this.unsupported();
  }

  async type(text: string): Promise<void> {
    this.note(`Type ${text.length} character${text.length === 1 ? '' : 's'}`);
    if (text.length > 20_000) throw new Error('Text is too long to type at once (limit 20,000 characters).');
    if (this.options.platform === 'linux') return this.runLinux(this.linux().type(text));
    if (this.options.platform === 'win32') return void (await this.windows(windowsCommands.type(text)));
    if (this.options.platform === 'darwin') return this.runLinux(this.mac().input.type(text));
    this.unsupported();
  }

  async key(combo: string): Promise<void> {
    this.note(`Press ${combo}`);
    if (this.options.platform === 'linux') return this.runLinux(this.linux().key(combo));
    if (this.options.platform === 'win32') return void (await this.windows(windowsCommands.key(combo)));
    if (this.options.platform === 'darwin') return this.runLinux(this.mac().input.key(combo));
    this.unsupported();
  }

  /** Pointer position in physical pixels of the display computer control uses (it can be off the display: negative). */
  async cursorPosition(): Promise<{ x: number; y: number }> {
    const display = this.options.screen.primaryDisplay();
    if (this.options.platform === 'linux') {
      const pointer = this.options.pointerBackend ?? (this.options.linuxBackend === 'xdotool' ? 'xdotool' : null);
      if (pointer === 'xdotool' || (pointer === null && this.options.linuxBackend === 'xdotool')) {
        const c = xdotool.cursor();
        const pos = xdotool.parseCursor((await this.exec(c.file, c.args, 5000)).stdout);
        return fromDesktop(pos.x, pos.y, display, false);
      }
      const cmd = pointer ? pointerCommand(pointer) : null;
      if (cmd) return fromDesktop(...xy(parsePointer((await this.exec(cmd.file, cmd.args, 5000)).stdout)), display, true);
      if (pointer === 'electron' && this.options.screen.cursor) return fromDesktop(...xy(this.options.screen.cursor()), display, true);
      throw new Error('The pointer position cannot be read on this desktop (Wayland).');
    }
    if (this.options.platform === 'win32') {
      const pos = parseCursor(await this.windows(windowsCommands.cursor()));
      return fromDesktop(pos.x, pos.y, display, false);
    }
    if (this.options.platform === 'darwin') {
      // Points back to physical pixels of the display, the space every other coordinate here is in.
      const input = macInput(this.options.macBackend ?? 'jxa');
      const c = input.cursor();
      const pos = input.parseCursor((await this.exec(c.file, c.args, 5000)).stdout);
      return fromDesktop(pos.x, pos.y, display, true);
    }
    this.unsupported();
  }

  dispose(): void {
    this.ps?.dispose();
    this.ps = null;
  }
}

const xy = (p: { x: number; y: number }): [number, number] => [p.x, p.y];

async function onPath(name: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  for (const dir of (env.PATH ?? '').split(nodePath.delimiter)) {
    if (!dir) continue;
    try {
      await access(nodePath.join(dir, name), fsConstants.X_OK);
      return true;
    } catch {
      /* next */
    }
  }
  return false;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export interface Detection {
  linuxBackend: LinuxBackend | null;
  macBackend?: MacBackend | null;
  pointerBackend?: PointerBackend | null;
  capabilities: Omit<ComputerCapabilities, 'panicHotkey' | 'panicHotkeyRegistered'>;
}

/** Work out what this machine can do. Touches nothing: it only looks at the environment and the PATH. */
export async function detectCapabilities(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): Promise<Detection> {
  if (platform === 'win32') {
    return {
      linuxBackend: null,
      capabilities: {
        platform: 'win32',
        session: 'windows',
        screenshot: { ok: true, detail: 'Screen capture through Windows.' },
        input: { ok: true, backend: 'powershell', detail: 'Mouse and keyboard through SendInput (a PowerShell helper that ships with the app).' },
        guidance: ['Windows blocks synthetic input into windows that run as administrator unless Moon-Pie is elevated too.'],
      },
    };
  }
  if (platform === 'darwin') {
    // GUI apps on macOS start with a short PATH; Homebrew installs cliclick outside it.
    const path = [env.PATH ?? '', '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(nodePath.delimiter);
    const hasCliclick = await onPath('cliclick', { ...env, PATH: path });
    return {
      linuxBackend: null,
      macBackend: hasCliclick ? 'cliclick' : 'jxa',
      capabilities: {
        platform: 'darwin',
        session: 'macos',
        screenshot: { ok: true, detail: 'Screen capture through macOS. Needs the Screen Recording permission.' },
        input: {
          ok: true,
          backend: hasCliclick ? 'cliclick' : 'applescript',
          detail: hasCliclick
            ? 'Mouse and typing through cliclick; scrolling and key combinations through CoreGraphics (osascript). Needs the Accessibility permission.'
            : 'Mouse and keyboard through CoreGraphics events (osascript, part of macOS). Needs the Accessibility permission. Installing cliclick (brew install cliclick) is optional.',
        },
        guidance: MAC_GUIDANCE,
      },
    };
  }
  if (platform !== 'linux') {
    return {
      linuxBackend: null,
      capabilities: {
        platform: 'other',
        session: platform,
        screenshot: { ok: false, detail: 'Not supported on this system.' },
        input: { ok: false, backend: null, detail: 'Not supported on this system.' },
        guidance: ['Computer control is available on Linux, Windows and macOS.'],
      },
    };
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const socket = env.YDOTOOL_SOCKET ?? `/run/user/${uid}/.ydotool_socket`;
  const [hasXdotool, hasYdotool, ydotoolSocket, hasHyprctl, hasKdotool] = await Promise.all([
    onPath('xdotool', env),
    onPath('ydotool', env),
    exists(socket).then(async (ok) => ok || (await exists('/tmp/.ydotool_socket'))),
    onPath('hyprctl', env),
    onPath('kdotool', env),
  ]);
  const choice = chooseLinuxBackend({ sessionType: env.XDG_SESSION_TYPE, waylandDisplay: env.WAYLAND_DISPLAY, display: env.DISPLAY, hasXdotool, hasYdotool, ydotoolSocket });
  const pointer = choosePointerBackend({ session: choice.session, env, hasXdotool, hasHyprctl, hasKdotool });
  return {
    linuxBackend: choice.backend,
    pointerBackend: pointer.backend,
    capabilities: {
      pointer: { ok: pointer.ok, backend: pointer.backend, detail: pointer.detail },
      platform: 'linux',
      session: choice.session,
      screenshot:
        choice.session === 'headless'
          ? { ok: false, detail: 'There is no screen to capture.' }
          : choice.session === 'wayland'
            ? { ok: true, detail: 'Screen capture through the desktop portal (you choose the screen once).' }
            : { ok: true, detail: 'Screen capture through X11.' },
      input: { ok: choice.backend !== null, backend: choice.backend, detail: choice.detail },
      guidance: choice.guidance,
    },
  };
}
