/**
 * Computer control in the app: capability detection, the controller handed to agents that opted in, the
 * "an agent is controlling this computer" overlay, and the global panic hotkey.
 */
import { BrowserWindow, desktopCapturer, globalShortcut, screen, systemPreferences } from 'electron';
import type { ComputerController } from '@moonpie/harness';
import type { ComputerCapabilities, ComputerState } from '../../shared/types.js';
import type { AppContext } from '../context.js';
import { APP_ORIGIN, lockDown } from '../shell.js';
import { DesktopComputerController, detectCapabilities, type Detection, type ScreenProvider } from './controller.js';
import { displayLabel, pickDisplay, type DisplayPreview, type DisplaySummary } from '../../shared/desktop-extras.js';

export const IPC_OVERLAY = 'mp:overlay';

export class ComputerService {
  private detection: Detection | null = null;
  private overlay: BrowserWindow | null = null;
  private readonly active = new Set<string>();
  private lastAction: string | null = null;
  private hotkey: string | null = null;
  private hotkeyOk = false;
  onPanic: (() => void) | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly overlayPreload: string,
  ) {}

  /** The display computer control uses: the one chosen in Settings while it is connected, else the primary one. */
  private chosenDisplay(): Electron.Display {
    const primary = screen.getPrimaryDisplay();
    let all: Electron.Display[] = [primary];
    try {
      all = screen.getAllDisplays();
    } catch {
      /* keep the primary one */
    }
    const byId = all.map((d) => ({ ...d, id: String(d.id) }));
    const pick = pickDisplay(byId, String(primary.id), this.ctx.settings.value.computer.displayId ?? null);
    return all.find((d) => String(d.id) === pick?.id) ?? primary;
  }

  /** Every connected display, for the picker in Computer control. */
  displays(): DisplaySummary[] {
    try {
      const primaryId = screen.getPrimaryDisplay().id;
      return screen.getAllDisplays().map((d, i) => ({
        id: String(d.id),
        label: displayLabel({ label: d.label, width: d.size.width, height: d.size.height, scaleFactor: d.scaleFactor }, i, d.id === primaryId),
        width: d.size.width,
        height: d.size.height,
        scaleFactor: d.scaleFactor,
        x: d.bounds.x,
        y: d.bounds.y,
        primary: d.id === primaryId,
      }));
    } catch {
      return [];
    }
  }

  /** On Wayland every capture goes through the desktop's sharing prompt, so previews are not taken unasked. */
  previewsAsk(): boolean {
    if (process.platform !== 'linux') return false;
    const type = (process.env.XDG_SESSION_TYPE ?? '').toLowerCase();
    return type === 'wayland' || (!!process.env.WAYLAND_DISPLAY && type !== 'x11');
  }

  /** A small JPEG of each display for the picker. Never throws: a display that cannot be captured is left out. */
  async displayPreviews(): Promise<DisplayPreview[]> {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 480, height: 300 } });
      const ids = new Set(this.displays().map((d) => d.id));
      return sources
        .filter((s) => s.display_id && ids.has(s.display_id) && !s.thumbnail.isEmpty())
        .map((s) => ({ id: s.display_id, image: `data:image/jpeg;base64,${s.thumbnail.toJPEG(72).toString('base64')}` }));
    } catch {
      return [];
    }
  }

  /** How the pointer position is read here (Linux), for the status line in Settings. */
  pointerStatus(): { ok: boolean; detail: string } {
    const p = this.detection?.capabilities.pointer;
    if (p) return { ok: p.ok, detail: p.detail };
    if (process.platform === 'win32' || process.platform === 'darwin') return { ok: true, detail: 'Read from the system.' };
    return { ok: false, detail: 'Not checked yet.' };
  }

  private readonly screenProvider: ScreenProvider = {
    primaryDisplay: () => {
      const d = this.chosenDisplay();
      return { width: d.size.width, height: d.size.height, scaleFactor: d.scaleFactor, id: String(d.id), x: d.bounds.x, y: d.bounds.y };
    },
    cursor: () => screen.getCursorScreenPoint(),
    capture: async (size, displayId) => {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
      const source = sources.find((s) => s.display_id === displayId) ?? sources[0];
      if (!source || source.thumbnail.isEmpty()) throw new Error('The screen could not be captured. On Wayland, allow screen sharing when the system asks; on a machine without a desktop there is nothing to capture.');
      const actual = source.thumbnail.getSize();
      return { png: source.thumbnail.toPNG(), width: actual.width, height: actual.height };
    },
  };

  async detect(force = false): Promise<Detection> {
    if (!this.detection || force) this.detection = await detectCapabilities(process.platform);
    return this.detection;
  }

  async capabilities(): Promise<ComputerCapabilities> {
    const d = await this.detect(true);
    const caps: ComputerCapabilities = { ...d.capabilities, panicHotkey: this.ctx.settings.value.computer.panicHotkey, panicHotkeyRegistered: this.hotkeyOk };
    if (process.platform === 'darwin') caps.macPermissions = macPermissions();
    return caps;
  }

  state(): ComputerState {
    return { active: this.active.size > 0, sessionIds: [...this.active], lastAction: this.lastAction };
  }

  /** Register (or move) the global hotkey that stops every agent. Works whether or not the app has focus. */
  /**
   * `force`: register again even when the keys look registered already. The quick-ask shortcut uses this after it let
   * go of the same keys, because unregistering them there may also have dropped the panic hotkey.
   */
  registerPanicHotkey(force = false): boolean {
    const wanted = this.ctx.settings.value.computer.panicHotkey;
    if (!force && this.hotkey === wanted && this.hotkeyOk) return true;
    if (this.hotkey) {
      try {
        globalShortcut.unregister(this.hotkey);
      } catch {
        /* was not registered */
      }
    }
    this.hotkey = wanted;
    try {
      this.hotkeyOk = globalShortcut.register(wanted, () => this.onPanic?.());
    } catch {
      this.hotkeyOk = false;
    }
    if (!this.hotkeyOk) this.ctx.log('warn', `computer: could not register the panic hotkey ${wanted}`);
    return this.hotkeyOk;
  }

  create(sessionId: string): ComputerController & { dispose(): void } {
    const linuxBackend = this.detection?.linuxBackend ?? null;
    const macBackend = this.detection?.macBackend ?? null;
    const pointerBackend = this.detection?.pointerBackend ?? null;
    void this.detect();
    return new DesktopComputerController({
      platform: process.platform,
      screen: this.screenProvider,
      linuxBackend,
      macBackend,
      pointerBackend,
      hooks: {
        onAction: (text) => {
          this.lastAction = text;
          if (this.active.has(sessionId)) {
            this.pushOverlay();
            this.ctx.emit({ type: 'computer.state', state: this.state() });
          }
        },
        aroundCapture: async (fn) => {
          // Keep the app's own overlay out of what the model sees.
          const overlay = this.overlay;
          if (!overlay || overlay.isDestroyed() || !overlay.isVisible()) return fn();
          overlay.setOpacity(0);
          await new Promise((r) => setTimeout(r, 90));
          try {
            return await fn();
          } finally {
            if (!overlay.isDestroyed()) overlay.setOpacity(1);
          }
        },
      },
    });
  }

  setActive(sessionId: string, active: boolean): void {
    const had = this.active.has(sessionId);
    if (active === had) return;
    if (active) this.active.add(sessionId);
    else this.active.delete(sessionId);
    if (this.active.size === 0) this.lastAction = null;
    this.ctx.emit({ type: 'computer.state', state: this.state() });
    if (this.active.size > 0) this.showOverlay();
    else this.hideOverlay();
  }

  private pushOverlay(): void {
    const overlay = this.overlay;
    if (!overlay || overlay.isDestroyed()) return;
    overlay.webContents.send(IPC_OVERLAY, { hotkey: this.ctx.settings.value.computer.panicHotkey, hotkeyOk: this.hotkeyOk, action: this.lastAction, agents: this.active.size });
  }

  private showOverlay(): void {
    if (this.overlay && !this.overlay.isDestroyed()) {
      // The display may have been changed in Settings since the overlay was made.
      this.overlay.setBounds(this.chosenDisplay().bounds);
      this.overlay.showInactive();
      this.pushOverlay();
      return;
    }
    try {
      const d = this.chosenDisplay();
      const overlay = new BrowserWindow({
        x: d.bounds.x,
        y: d.bounds.y,
        width: d.bounds.width,
        height: d.bounds.height,
        transparent: true,
        frame: false,
        show: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        resizable: false,
        movable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        webPreferences: { preload: this.overlayPreload, contextIsolation: true, sandbox: true, nodeIntegration: false },
      });
      this.overlay = overlay;
      overlay.setIgnoreMouseEvents(true);
      overlay.setAlwaysOnTop(true, 'screen-saver');
      overlay.setVisibleOnAllWorkspaces(true);
      // Windows can leave a window out of screen captures; other systems hide it for the shot instead.
      if (process.platform === 'win32') overlay.setContentProtection(true);
      lockDown(overlay.webContents);
      overlay.webContents.on('did-finish-load', () => this.pushOverlay());
      overlay.once('ready-to-show', () => overlay.showInactive());
      overlay.on('closed', () => {
        if (this.overlay === overlay) this.overlay = null;
      });
      void overlay.loadURL(`${APP_ORIGIN}/overlay.html`);
    } catch (err) {
      this.ctx.log('warn', `computer: overlay unavailable: ${(err as Error).message}`);
    }
  }

  private hideOverlay(): void {
    if (this.overlay && !this.overlay.isDestroyed()) this.overlay.hide();
  }

  async testScreenshot(): Promise<{ ok: boolean; dataUrl?: string; width?: number; height?: number; error?: string }> {
    try {
      const s = this.ctx.settings.value.computer;
      const controller = new DesktopComputerController({ platform: process.platform, screen: this.screenProvider, linuxBackend: null });
      const shot = await controller.screenshot({ maxWidth: Math.min(960, s.maxWidth), maxHeight: Math.min(600, s.maxHeight) });
      return { ok: true, dataUrl: `data:${shot.mimeType};base64,${shot.data}`, width: shot.screenWidth, height: shot.screenHeight };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** A screenshot of the display computer control uses, for "Ask about a screenshot" (base64 PNG). */
  async captureForAsk(): Promise<{ data: string; width: number; height: number }> {
    const controller = new DesktopComputerController({ platform: process.platform, screen: this.screenProvider, linuxBackend: null });
    const shot = await controller.screenshot({ maxWidth: 1920, maxHeight: 1200 });
    return { data: shot.data, width: shot.width, height: shot.height };
  }

  dispose(): void {
    try {
      globalShortcut.unregisterAll();
    } catch {
      /* app is quitting */
    }
    if (this.overlay && !this.overlay.isDestroyed()) this.overlay.destroy();
    this.overlay = null;
  }
}

/** macOS: read (never request) the two privacy permissions computer control needs. */
function macPermissions(): NonNullable<ComputerCapabilities['macPermissions']> {
  let accessibility: boolean | null = null;
  let screenRecording: NonNullable<ComputerCapabilities['macPermissions']>['screenRecording'] = 'unknown';
  try {
    accessibility = systemPreferences.isTrustedAccessibilityClient(false);
  } catch {
    /* older macOS */
  }
  try {
    screenRecording = systemPreferences.getMediaAccessStatus('screen') as typeof screenRecording;
  } catch {
    /* not available */
  }
  return { accessibility, screenRecording };
}
