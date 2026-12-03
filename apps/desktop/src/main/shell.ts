/**
 * The window and everything around it: the app:// protocol with its CSP, navigation lock-down, window state,
 * tray icon and native notifications.
 */
import { app, BrowserWindow, Menu, nativeImage, Notification, protocol, screen, session, shell, Tray, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { AppEvent } from '../shared/types.js';
import { IPC_EVENT } from '../shared/api.js';
import { AppError } from './context.js';
import { readJson, writeJson } from './files.js';
import { macMenuTemplate } from './menu.js';

export const APP_SCHEME = 'moonpie-app';
export const APP_ORIGIN = `${APP_SCHEME}://app`;

/** Schemes that may be handed to the operating system. Everything else is refused. */
const EXTERNAL_SCHEMES = new Set(['https:', 'http:', 'mailto:']);

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  // blob: only: the media cards and the Studio load files the main process read (fetch for waveforms and GLB models).
  "connect-src blob:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

/** Must run before `app.whenReady()`. */
export function registerScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, stream: false } }]);
}

/** Map a request URL to a file inside the renderer folder, or null when it points anywhere else. */
export function resolveAppFile(rendererDir: string, requestUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== 'app') return null;
  let rel: string;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.includes('\0')) return null;
  const root = nodePath.resolve(rendererDir);
  const file = nodePath.resolve(root, `.${rel}`);
  return file === root || !file.startsWith(root + nodePath.sep) ? null : file;
}

export function serveApp(rendererDir: string): void {
  protocol.handle(APP_SCHEME, async (request) => {
    const file = request.method === 'GET' ? resolveAppFile(rendererDir, request.url) : null;
    const headers: Record<string, string> = {
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-opener-policy': 'same-origin',
      'cache-control': 'no-cache',
    };
    if (!file) return new Response('Not found', { status: 404, headers });
    try {
      const data = await fs.readFile(file);
      headers['content-type'] = MIME[nodePath.extname(file).toLowerCase()] ?? 'application/octet-stream';
      return new Response(new Uint8Array(data), { status: 200, headers });
    } catch {
      return new Response('Not found', { status: 404, headers });
    }
  });
}

export function isAllowedExternal(url: string): boolean {
  try {
    const u = new URL(url);
    return EXTERNAL_SCHEMES.has(u.protocol) && !u.username && !u.password;
  } catch {
    return false;
  }
}

export async function openExternal(url: string): Promise<boolean> {
  if (!isAllowedExternal(url)) return false;
  await shell.openExternal(url);
  return true;
}

/** The app's own pages a window may navigate to; any other path under the app origin is refused. Pure, for tests. */
const APP_PAGES = new Set(['/index.html', '/overlay.html', '/quickask.html']);
export function isAppPage(url: string): boolean {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}` === APP_ORIGIN && APP_PAGES.has(u.pathname);
  } catch {
    return false;
  }
}

/** No navigation away from the app, no new windows, no webviews (permissions: `hardenSession`). */
export function lockDown(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    void openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (isAppPage(url)) return;
    event.preventDefault();
    // A relative link (`[report](report.html)` in model text) would load a 404 in the app's window (SEC-34): only
    // links that leave the app are handed to the system browser.
    if (!url.startsWith(`${APP_ORIGIN}/`)) void openExternal(url);
  });
  contents.on('will-redirect', (event, url) => {
    if (!url.startsWith(`${APP_ORIGIN}/`)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

/** The app's own page (`moonpie-app://app/...`), and nothing else, by origin or URL. */
function isAppOrigin(urlOrOrigin: string | undefined): boolean {
  if (!urlOrOrigin) return false;
  return urlOrOrigin === APP_ORIGIN || urlOrOrigin.startsWith(`${APP_ORIGIN}/`);
}

/**
 * Permission requests: only the microphone, only audio (never the camera or the screen), and only for the app's own
 * page (the Studio's Voice tab records a sample to clone; the dictation mic records speech to type). Everything else is refused, as before. Pure, for tests.
 */
export function allowPermissionRequest(permission: string, details: { requestingUrl?: string; mediaTypes?: readonly string[]; securityOrigin?: string }): boolean {
  if (permission !== 'media') return false;
  const types = details.mediaTypes ?? [];
  if (types.length === 0 || types.some((t) => t !== 'audio')) return false;
  return isAppOrigin(details.requestingUrl) && (details.securityOrigin === undefined || isAppOrigin(details.securityOrigin));
}

/** Permission checks (no prompt): clipboard writes, and the microphone for the app's own page. Pure, for tests. */
export function allowPermissionCheck(permission: string, requestingOrigin: string, details: { mediaType?: string; securityOrigin?: string } = {}): boolean {
  if (permission === 'clipboard-sanitized-write') return true;
  if (permission !== 'media') return false;
  return details.mediaType === 'audio' && isAppOrigin(requestingOrigin) && (details.securityOrigin === undefined || isAppOrigin(details.securityOrigin));
}

export function hardenSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const d = details as { requestingUrl?: string; mediaTypes?: string[]; securityOrigin?: string };
    callback(allowPermissionRequest(permission, { ...(d.requestingUrl !== undefined ? { requestingUrl: d.requestingUrl } : {}), ...(d.mediaTypes ? { mediaTypes: d.mediaTypes } : {}), ...(d.securityOrigin !== undefined ? { securityOrigin: d.securityOrigin } : {}) }));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const d = details as { mediaType?: string; securityOrigin?: string };
    return allowPermissionCheck(permission, requestingOrigin, { ...(d.mediaType !== undefined ? { mediaType: d.mediaType } : {}), ...(d.securityOrigin !== undefined ? { securityOrigin: d.securityOrigin } : {}) });
  });
  // The renderer never talks to the network; refuse anything that is not the app's own scheme or devtools.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const ok = details.url.startsWith(`${APP_ORIGIN}/`) || details.url.startsWith('devtools://') || details.url.startsWith('data:') || details.url.startsWith('blob:');
    callback({ cancel: !ok });
  });
}

interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
  fullscreen: boolean;
}

export interface ShellOptions {
  dataDir: string;
  rendererDir: string;
  preload: string;
  iconDir: string;
  /** Page colour of the current theme, for the window before the page paints. */
  background(): string;
  onCloseRequest(): 'quit' | 'hide';
  /**
   * The window is about to close (not on quit): false keeps it open. Used to warn before incognito sessions are
   * discarded with the window.
   */
  onBeforeClose?(win: BrowserWindow): boolean;
  onTrayStopAll(): void;
  onCheckUpdates(): void;
  /** Extra tray menu items (main/desktop-extras.ts: new session, quick ask, recent sessions). */
  trayExtras?(): MenuItemConstructorOptions[];
}

export class Shell {
  window: BrowserWindow | null = null;
  private tray: Tray | null = null;
  private state: WindowState = { width: 1360, height: 860, maximized: false, fullscreen: false };
  private readonly stateFile: string;
  private saveTimer: NodeJS.Timeout | null = null;
  private quitting = false;
  private trayInfo = { running: 0, approvals: 0 };
  /** Open watchdog incidents on the servers (main/server-alerts.ts): a tooltip line and a menu item that opens them. */
  private trayIncidents: { line: string; open(): void } | null = null;

  constructor(private readonly options: ShellOptions) {
    this.stateFile = nodePath.join(options.dataDir, 'window-state.json');
  }

  get hasTray(): boolean {
    return this.tray !== null;
  }

  setQuitting(): void {
    this.quitting = true;
  }

  private icon(name: string) {
    const img = nativeImage.createFromPath(nodePath.join(this.options.iconDir, name));
    return img.isEmpty() ? undefined : img;
  }

  private async loadState(): Promise<void> {
    const saved = await readJson<Partial<WindowState>>(this.stateFile).catch(() => null);
    if (!saved || typeof saved.width !== 'number' || typeof saved.height !== 'number') return;
    const state: WindowState = {
      width: Math.max(980, Math.round(saved.width)),
      height: Math.max(640, Math.round(saved.height)),
      maximized: saved.maximized === true,
      fullscreen: saved.fullscreen === true,
    };
    // Only restore a position that is still on a connected display.
    if (typeof saved.x === 'number' && typeof saved.y === 'number') {
      const visible = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return saved.x! + 80 < a.x + a.width && saved.x! + state.width - 80 > a.x && saved.y! >= a.y - 10 && saved.y! + 40 < a.y + a.height;
      });
      if (visible) {
        state.x = Math.round(saved.x);
        state.y = Math.round(saved.y);
      }
    }
    this.state = state;
  }

  private rememberState(): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    const normal = win.getNormalBounds();
    this.state = { x: normal.x, y: normal.y, width: normal.width, height: normal.height, maximized: win.isMaximized(), fullscreen: win.isFullScreen() };
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void writeJson(this.stateFile, this.state).catch(() => {}), 400);
  }

  async flushState(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    await writeJson(this.stateFile, this.state).catch(() => {});
  }

  /** `hidden`: started at login to the tray; the window is made but stays hidden until the tray icon is used. */
  async createWindow(opts: { hidden?: boolean } = {}): Promise<BrowserWindow> {
    await this.loadState();
    const win = new BrowserWindow({
      x: this.state.x,
      y: this.state.y,
      width: this.state.width,
      height: this.state.height,
      minWidth: 980,
      minHeight: 640,
      show: false,
      // macOS keeps its traffic lights over the app's own title bar; elsewhere the app draws every control.
      ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 14 } } : { frame: false }),
      backgroundColor: this.options.background(),
      title: 'Moon-Pie',
      icon: this.icon('icon-256.png'),
      autoHideMenuBar: true,
      webPreferences: {
        preload: this.options.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: true,
        navigateOnDragDrop: false,
        // The inspector can run any code with the window's bridge (and the keys it reaches): development builds only.
        devTools: !app.isPackaged,
      },
    });
    this.window = win;
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(
        Menu.buildFromTemplate(
          macMenuTemplate(app.getName(), {
            openSettings: () => (this.show(), this.send({ type: 'navigate', to: 'settings' })),
            openPalette: () => (this.show(), this.send({ type: 'navigate', to: 'palette' })),
            openSessions: () => (this.show(), this.send({ type: 'navigate', to: 'sessions' })),
            stopAll: () => this.options.onTrayStopAll(),
            checkUpdates: () => (this.show(), this.send({ type: 'navigate', to: 'settings', section: 'updates' }), this.options.onCheckUpdates()),
          }),
        ),
      );
    } else Menu.setApplicationMenu(null);
    lockDown(win.webContents);

    const sendState = () => this.send({ type: 'window.state', maximized: win.isMaximized(), focused: win.isFocused(), fullscreen: win.isFullScreen() });
    for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'focus', 'blur'] as const) win.on(ev as 'focus', sendState);
    for (const ev of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'] as const) win.on(ev as 'resize', () => this.rememberState());
    win.on('close', (event) => {
      this.rememberState();
      if (this.quitting) return;
      if (this.options.onBeforeClose && !this.options.onBeforeClose(win)) {
        event.preventDefault();
        return;
      }
      if (this.options.onCloseRequest() === 'hide' && this.tray) {
        event.preventDefault();
        win.hide();
      }
    });
    win.on('closed', () => {
      this.window = null;
    });
    win.once('ready-to-show', () => {
      if (this.state.maximized) win.maximize();
      if (this.state.fullscreen) win.setFullScreen(true);
      if (opts.hidden && this.tray) return;
      win.show();
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      // The agents live in the main process and keep running; bring the UI back.
      if (details.reason !== 'clean-exit' && !win.isDestroyed()) setTimeout(() => !win.isDestroyed() && win.reload(), 500);
    });
    await win.loadURL(`${APP_ORIGIN}/index.html`);
    return win;
  }

  /** True when an IPC call comes from the top frame of the app's own page in the main window. */
  isTrustedSender = (event: IpcMainInvokeEvent): boolean => {
    const win = this.window;
    const frame = event.senderFrame;
    if (!win || win.isDestroyed() || !frame) return false;
    return event.sender === win.webContents && frame === win.webContents.mainFrame && frame.url.startsWith(`${APP_ORIGIN}/`);
  };

  send(event: AppEvent): void {
    const win = this.window;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(IPC_EVENT, event);
  }

  setBackground(color: string): void {
    const win = this.window;
    if (win && !win.isDestroyed()) win.setBackgroundColor(color);
  }

  show(): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  isFocused(): boolean {
    return !!this.window && !this.window.isDestroyed() && this.window.isFocused() && this.window.isVisible();
  }

  windowAction(action: 'minimize' | 'maximize' | 'close' | 'fullscreen' | 'devtools'): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
    else if (action === 'devtools') {
      // Refused in the installed app, whatever the renderer asks (see devTools above).
      if (app.isPackaged) throw new AppError('forbidden', 'Developer tools are only available in a development build.');
      win.webContents.toggleDevTools();
    }
    else win.close();
  }

  /* ----------------------------------------------------------------- tray */

  createTray(): void {
    // Chromium's headless platform (tests, CI, the packaged smoke test) has no status-icon host: creating a tray
    // there takes the whole process down a moment later, where no try/catch can help. MOONPIE_DESKTOP_NO_TRAY=1
    // is the manual switch for desktops whose tray implementation misbehaves.
    if (app.commandLine.getSwitchValue('ozone-platform') === 'headless' || process.env.MOONPIE_DESKTOP_NO_TRAY === '1') return;
    try {
      const icon = this.icon(process.platform === 'win32' ? 'tray-32.png' : 'tray-24.png') ?? this.icon('icon-32.png');
      if (!icon) return;
      this.tray = new Tray(icon);
      this.tray.on('click', () => this.show());
      this.refreshTray();
    } catch {
      this.tray = null;
    }
  }

  setTrayInfo(running: number, approvals: number): void {
    if (this.trayInfo.running === running && this.trayInfo.approvals === approvals) return;
    this.trayInfo = { running, approvals };
    this.refreshTray();
    if (process.platform === 'linux' || process.platform === 'darwin') {
      try {
        app.setBadgeCount(approvals);
      } catch {
        /* not supported by this desktop */
      }
    }
  }

  /** Open incidents on the servers for the tray (null: none). */
  setTrayIncidents(info: { line: string; open(): void } | null): void {
    if (this.trayIncidents?.line === info?.line) {
      this.trayIncidents = info;
      return;
    }
    this.trayIncidents = info;
    this.refreshTray();
  }

  /** Rebuild the tray menu (recent sessions or the quick-ask shortcut changed). */
  refreshTrayMenu(): void {
    this.refreshTray();
  }

  private refreshTray(): void {
    if (!this.tray) return;
    let extras: MenuItemConstructorOptions[] = [];
    try {
      extras = this.options.trayExtras?.() ?? [];
    } catch {
      extras = [];
    }
    const { running, approvals } = this.trayInfo;
    const line = running === 0 ? 'No agents running' : `${running} agent${running === 1 ? '' : 's'} running`;
    const incidents = this.trayIncidents;
    this.tray.setToolTip(`Moon-Pie · ${line}${approvals ? ` · ${approvals} waiting for approval` : ''}${incidents ? ` · ${incidents.line}` : ''}`);
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: line, enabled: false },
        ...(approvals ? [{ label: `${approvals} approval${approvals === 1 ? '' : 's'} waiting`, click: () => (this.show(), this.send({ type: 'navigate', to: 'approvals' })) }] : []),
        ...(incidents ? [{ label: incidents.line, click: () => incidents.open() }] : []),
        { type: 'separator' as const },
        { label: 'Open Moon-Pie', click: () => this.show() },
        ...extras,
        ...(extras.length ? [{ type: 'separator' as const }] : []),
        { label: 'Stop all agents', enabled: running > 0, click: () => this.options.onTrayStopAll() },
        { label: 'Check for updates', click: () => (this.show(), this.send({ type: 'navigate', to: 'settings', section: 'updates' }), this.options.onCheckUpdates()) },
        { type: 'separator' as const },
        { label: 'Quit', click: () => app.quit() },
      ]),
    );
  }

  /* -------------------------------------------------------- notifications */

  /**
   * A native notification. A click brings the window up (and `navigate`s it), or runs `onClick` instead (server
   * health alerts open the incident in the browser). `critical` asks Linux desktops to keep it on screen.
   */
  notify(input: { title: string; body: string; navigate?: Extract<AppEvent, { type: 'navigate' }>; force?: boolean; silent?: boolean; critical?: boolean; onClick?: () => void }): boolean {
    if (!input.force && this.isFocused()) return false;
    try {
      if (!Notification.isSupported()) return false;
      const n = new Notification({
        title: input.title,
        body: input.body.slice(0, 240),
        icon: this.icon('icon-128.png'),
        silent: input.silent ?? false,
        ...(input.critical && process.platform === 'linux' ? { urgency: 'critical' as const } : {}),
      });
      n.on('click', () => {
        if (input.onClick) {
          input.onClick();
          return;
        }
        this.show();
        if (input.navigate) this.send(input.navigate);
      });
      n.show();
      return true;
    } catch {
      return false;
    }
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}
