/**
 * Desktop extras (docs/DESKTOP.md "Desktop extras"), the Electron side:
 *
 *   start at login    app.setLoginItemSettings on Windows and macOS; an XDG autostart entry on Linux
 *   keep awake        a powerSaveBlocker while agents, fleets or scheduled runs work (and before a schedule is due)
 *   quick ask         a global shortcut that opens a small prompt window; a question there starts a new session
 *   tray items        New session, Ask about the clipboard, Ask about a screenshot, recent sessions
 *   moonpie://new     a link that starts a session, always after a native confirmation in this process
 *
 * The quick-ask window is a sandboxed page with its own one-channel bridge (preload/quickask.ts); only that window
 * may use the channel, and every message is checked against a schema here.
 */
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, powerSaveBlocker, screen, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  clipboardForAsk,
  deepLinkButtons,
  deepLinkConfirmText,
  isAbsoluteFolder,
  linkSessionMode,
  HIDDEN_ARG,
  linuxAutostartEntry,
  linuxAutostartFile,
  nextScheduleFire,
  QuickAskMessageSchema,
  quickAskDefaultQuestion,
  quickAskPlaceholder,
  quickAskTitle,
  recentSessionsForTray,
  safeOutsideMode,
  sameAccelerator,
  shouldKeepAwake,
  buildNewSessionLink,
  type ExtrasStatus,
  type QuickAskSource,
  type QuickAskState,
} from '../shared/desktop-extras.js';
import type { Attachment, AppEvent, PermissionMode, SessionInfo } from '../shared/types.js';
import type { AppContext } from './context.js';
import { AppError } from './context.js';
import type { ComputerService } from './computer/service.js';
import { APP_ORIGIN, lockDown } from './shell.js';

export const IPC_QUICKASK = 'mp:quickask';

export interface ExtrasDeps {
  ctx: AppContext;
  quickAskPreload: string;
  computer: ComputerService;
  sessions: {
    list(): SessionInfo[];
    runningCount(): number;
    create(input: { env: { kind: 'local'; cwd: string }; permissionMode?: PermissionMode; title?: string }): Promise<SessionInfo>;
    send(id: string, text: string, attachments?: Attachment[]): Promise<unknown>;
  };
  fleetsRunning(): number;
  schedules(): { enabled: boolean; next_fire_at: number | null; active_runs?: number }[];
  /** Bring the main window to the front, and send it an event. */
  showMain(): void;
  send(event: AppEvent): void;
  /** The tray menu changed (recent sessions, hotkey). */
  onTrayChange(): void;
  /** Page colour of the current theme, for the window before the page paints. */
  background?(): string;
  /** Register the panic hotkey again (after the quick-ask shortcut let go of the same keys). */
  reregisterPanic?(): void;
}

interface Pending {
  source: QuickAskSource;
  clipboard: { text: string; truncated: boolean } | null;
  screenshot: { data: string; width: number; height: number } | null;
  error: string | null;
}

export class DesktopExtras {
  private blockerId: number | null = null;
  private awakeTimer: NodeJS.Timeout | null = null;
  private hotkey: string | null = null;
  private hotkeyOk = false;
  private loginDetail = '';
  private win: BrowserWindow | null = null;
  private pending: Pending | null = null;
  private ipcRegistered = false;

  constructor(private readonly deps: ExtrasDeps) {}

  private get settings() {
    return this.deps.ctx.settings.value;
  }

  /** Apply everything once at start-up; `settingsChanged` re-applies what a settings change touches. */
  start(): void {
    this.registerIpc();
    void this.syncLoginItem();
    this.registerHotkey();
    this.refreshKeepAwake();
    // Schedules come due without any event: look again every minute.
    this.awakeTimer = setInterval(() => this.refreshKeepAwake(), 60_000);
    this.awakeTimer.unref?.();
  }

  settingsChanged(): void {
    void this.syncLoginItem();
    this.registerHotkey();
    this.refreshKeepAwake();
  }

  /* ------------------------------------------------------------ start at login */

  /** True when this copy of the app can register itself (the installed app, not a dev run or a test). */
  private loginSupported(): boolean {
    if (process.env.MOONPIE_DESKTOP_HOME || !app.isPackaged) {
      this.loginDetail = 'Works in the installed app only (not in a development run).';
      return false;
    }
    return true;
  }

  async syncLoginItem(): Promise<void> {
    if (!this.loginSupported()) return;
    const { openAtLogin, startHidden } = this.settings.desktop;
    try {
      if (process.platform === 'linux') {
        const file = linuxAutostartFile(process.env, os.homedir());
        if (openAtLogin) {
          // An AppImage runs from a temporary mount: the entry must start the AppImage file itself.
          const exe = process.env.APPIMAGE || process.execPath;
          const content = linuxAutostartEntry(exe, startHidden ? [HIDDEN_ARG] : []);
          const current = await fs.readFile(file, 'utf8').catch(() => null);
          if (current !== content) {
            await fs.mkdir(nodePath.dirname(file), { recursive: true });
            await fs.writeFile(file, content, { mode: 0o644 });
          }
          this.loginDetail = `Started by your desktop at login (${file.replace(os.homedir(), '~')}).`;
        } else {
          // Only remove an entry this app wrote.
          const current = await fs.readFile(file, 'utf8').catch(() => null);
          if (current?.includes('X-Moonpie-Autostart=1')) await fs.rm(file, { force: true });
          this.loginDetail = 'Off.';
        }
        return;
      }
      if (process.platform === 'win32' || process.platform === 'darwin') {
        app.setLoginItemSettings({ openAtLogin, args: openAtLogin && startHidden ? [HIDDEN_ARG] : [] });
        this.loginDetail = openAtLogin ? (process.platform === 'darwin' ? 'Listed under System Settings → General → Login Items.' : 'Listed under Settings → Apps → Startup.') : 'Off.';
        return;
      }
      this.loginDetail = 'Not supported on this system.';
    } catch (err) {
      this.loginDetail = `Could not be changed: ${(err as Error).message}`;
      this.deps.ctx.log('warn', 'extras: start at login', err);
    }
  }

  private loginEnabled(): boolean {
    if (process.platform === 'linux') return this.settings.desktop.openAtLogin;
    try {
      return app.getLoginItemSettings().openAtLogin;
    } catch {
      return false;
    }
  }

  /**
   * The app was started at login and should stay in the tray. Windows and Linux pass `--hidden`; macOS login items
   * take no arguments, so there the system says whether this start came from the login item.
   */
  static startedHidden(argv: readonly string[]): boolean {
    if (argv.includes(HIDDEN_ARG)) return true;
    if (process.platform !== 'darwin') return false;
    try {
      return app.getLoginItemSettings().wasOpenedAtLogin === true;
    } catch {
      return false;
    }
  }

  /* --------------------------------------------------------------- keep awake */

  private awakeReason = 'Off.';

  refreshKeepAwake(): void {
    const mode = this.settings.desktop.keepAwake;
    const next = nextScheduleFire(this.safeSchedules());
    const running = this.deps.sessions.runningCount() + this.deps.fleetsRunning() + next.active;
    const want = shouldKeepAwake(mode, { running, nextScheduleAt: next.at, now: Date.now() });
    this.awakeReason = !want ? (mode === 'off' ? 'Off.' : 'Nothing is running.') : running > 0 ? `${running} run${running === 1 ? '' : 's'} working.` : 'A schedule is due soon.';
    if (want && this.blockerId === null) {
      try {
        this.blockerId = powerSaveBlocker.start('prevent-app-suspension');
        this.deps.ctx.log('info', `extras: keeping the computer awake (${this.awakeReason})`);
      } catch (err) {
        this.deps.ctx.log('warn', 'extras: keep awake', err);
      }
    } else if (!want && this.blockerId !== null) {
      try {
        if (powerSaveBlocker.isStarted(this.blockerId)) powerSaveBlocker.stop(this.blockerId);
      } catch {
        /* gone already */
      }
      this.blockerId = null;
      this.deps.ctx.log('info', 'extras: the computer may sleep again');
    }
  }

  private safeSchedules() {
    try {
      return this.deps.schedules();
    } catch {
      return [];
    }
  }

  /* ---------------------------------------------------------- quick-ask hotkey */

  registerHotkey(): boolean {
    const wanted = this.settings.desktop.quickAskHotkey;
    const clash = !!wanted && sameAccelerator(wanted, this.settings.computer.panicHotkey);
    if (this.hotkey === wanted && (this.hotkeyOk || wanted === null) && !clash) return this.hotkeyOk;
    const heldPanicKeys = clash && this.hotkeyOk;
    if (this.hotkey && this.hotkeyOk) {
      try {
        globalShortcut.unregister(this.hotkey);
      } catch {
        /* was not registered */
      }
    }
    this.hotkey = wanted;
    this.hotkeyOk = false;
    if (!wanted) {
      this.deps.onTrayChange();
      return false;
    }
    // The panic hotkey wins: the same keys must never open a window instead of stopping the agents.
    if (clash) {
      this.deps.ctx.log('warn', 'extras: the quick-ask shortcut is the same as the panic hotkey; not registered');
      // The panic hotkey was just moved onto keys this window held: register it now that they are free.
      if (heldPanicKeys) this.deps.reregisterPanic?.();
      this.deps.onTrayChange();
      return false;
    }
    try {
      this.hotkeyOk = globalShortcut.register(wanted, () => void this.openQuickAsk('hotkey'));
    } catch {
      this.hotkeyOk = false;
    }
    if (!this.hotkeyOk) this.deps.ctx.log('warn', `extras: could not register the quick-ask shortcut ${wanted}`);
    this.deps.onTrayChange();
    return this.hotkeyOk;
  }

  /* -------------------------------------------------------------- quick ask */

  private async folder(): Promise<string> {
    const s = this.settings;
    for (const candidate of [s.desktop.quickAskFolder, s.recentFolders[0], os.homedir()]) {
      if (!candidate) continue;
      const st = await fs.stat(candidate).catch(() => null);
      if (st?.isDirectory()) return candidate;
    }
    return os.homedir();
  }

  private ready(): string | null {
    const s = this.settings;
    if (!s.onboarded || !s.activeServerId) return 'Connect Moon-Pie to a server first: open the main window to set one up.';
    return null;
  }

  /** Open the quick-ask window. `clipboard` and `screenshot` attach that first. */
  async openQuickAsk(source: QuickAskSource): Promise<boolean> {
    const pending: Pending = { source, clipboard: null, screenshot: null, error: this.ready() };
    if (!pending.error && source === 'clipboard') {
      pending.clipboard = clipboardForAsk(String(clipboard.readText() ?? ''));
      if (!pending.clipboard) pending.error = 'The clipboard has no text to ask about.';
    }
    if (!pending.error && source === 'screenshot') {
      // Taken before the window opens, so the window is not in it.
      if (this.win && !this.win.isDestroyed()) this.win.hide();
      try {
        pending.screenshot = await this.deps.computer.captureForAsk();
      } catch (err) {
        pending.error = (err as Error).message || 'The screen could not be captured.';
      }
    }
    this.pending = pending;
    return this.showWindow();
  }

  private showWindow(): boolean {
    const existing = this.win;
    if (existing && !existing.isDestroyed()) {
      // A fresh state for the page: it asks again on reload.
      existing.webContents.reload();
      existing.show();
      existing.focus();
      return true;
    }
    try {
      // On the display the pointer is on, a third of the way down.
      const point = screen.getCursorScreenPoint();
      const area = screen.getDisplayNearestPoint(point).workArea;
      const width = Math.min(640, area.width - 40);
      const height = 360;
      const win = new BrowserWindow({
        x: Math.round(area.x + (area.width - width) / 2),
        y: Math.round(area.y + area.height / 4),
        width,
        height,
        frame: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        title: 'Ask Moon-Pie',
        backgroundColor: this.deps.background?.() ?? '#0a0920',
        webPreferences: { preload: this.deps.quickAskPreload, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: true, devTools: !app.isPackaged },
      });
      this.win = win;
      lockDown(win.webContents);
      win.once('ready-to-show', () => {
        win.show();
        win.focus();
      });
      // Like a launcher: clicking elsewhere closes it.
      win.on('blur', () => {
        if (!win.isDestroyed() && !win.webContents.isDevToolsOpened()) win.close();
      });
      win.on('closed', () => {
        if (this.win === win) this.win = null;
        this.pending = null;
      });
      void win.loadURL(`${APP_ORIGIN}/quickask.html`);
      return true;
    } catch (err) {
      this.deps.ctx.log('warn', 'extras: quick-ask window', err);
      return false;
    }
  }

  private async state(): Promise<QuickAskState> {
    const p = this.pending ?? { source: 'hotkey' as const, clipboard: null, screenshot: null, error: this.ready() };
    const folder = await this.folder();
    let screenshotPreview: string | null = null;
    if (p.screenshot) {
      try {
        const { nativeImage } = await import('electron');
        const img = nativeImage.createFromBuffer(Buffer.from(p.screenshot.data, 'base64'));
        screenshotPreview = img.resize({ width: 280 }).toDataURL();
      } catch {
        screenshotPreview = null;
      }
    }
    return {
      source: p.source,
      clipboardPreview: p.clipboard ? p.clipboard.text.slice(0, 400) : null,
      clipboardChars: p.clipboard?.text.length ?? 0,
      screenshotPreview,
      folderLabel: folder.startsWith(os.homedir()) ? `~${folder.slice(os.homedir().length)}` || '~' : folder,
      hotkey: this.hotkeyOk ? this.hotkey : null,
      error: p.error,
      placeholder: quickAskPlaceholder(p.source),
    };
  }

  private isQuickAskSender(event: IpcMainInvokeEvent): boolean {
    const win = this.win;
    const frame = event.senderFrame;
    return !!win && !win.isDestroyed() && !!frame && event.sender === win.webContents && frame === win.webContents.mainFrame && frame.url.startsWith(`${APP_ORIGIN}/quickask.html`);
  }

  private registerIpc(): void {
    if (this.ipcRegistered) return;
    this.ipcRegistered = true;
    ipcMain.handle(IPC_QUICKASK, async (event, payload: unknown) => {
      if (!this.isQuickAskSender(event)) return { ok: false, error: 'This page may not call the app.' };
      const parsed = QuickAskMessageSchema.safeParse(payload);
      if (!parsed.success) return { ok: false, error: 'Bad request.' };
      const msg = parsed.data;
      if (msg.action === 'ready') return { ok: true, state: await this.state() };
      if (msg.action === 'cancel') {
        this.closeWindow();
        return { ok: true };
      }
      try {
        const sessionId = await this.submit(msg.text, msg.keepAttachment);
        this.closeWindow();
        this.deps.showMain();
        this.deps.send({ type: 'navigate', to: 'sessions', sessionId });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message || 'That did not work.' };
      }
    });
  }

  private closeWindow(): void {
    const win = this.win;
    if (win && !win.isDestroyed()) win.close();
  }

  /** Start a session with the question (and the attachment). The id of the new session. */
  private async submit(text: string, keepAttachment: boolean): Promise<string> {
    const problem = this.ready();
    if (problem) throw new AppError('not_ready', problem);
    const p = this.pending ?? { source: 'hotkey' as const, clipboard: null, screenshot: null, error: null };
    const attachments: Attachment[] = [];
    if (keepAttachment && p.clipboard) attachments.push({ kind: 'text', name: p.clipboard.truncated ? 'clipboard (first 200,000 characters).txt' : 'clipboard.txt', text: p.clipboard.text });
    if (keepAttachment && p.screenshot) attachments.push({ kind: 'image', name: 'screenshot.png', mimeType: 'image/png', dataBase64: p.screenshot.data });
    const question = text.trim() || (attachments.length ? quickAskDefaultQuestion(p.source) : null);
    if (!question) throw new AppError('invalid_request', 'Type a question first.');
    const session = await this.deps.sessions.create({ env: { kind: 'local', cwd: await this.folder() }, permissionMode: safeOutsideMode(this.settings.defaults.permissionMode), title: quickAskTitle(text.trim() || question) });
    await this.deps.sessions.send(session.id, question, attachments);
    this.pending = null;
    return session.id;
  }

  /* -------------------------------------------------------------- deep links */

  /**
   * `moonpie://new?prompt=...&cwd=...`: ask first, always. "Start" runs the prompt in a new session; "Open without
   * running" makes the session and puts the prompt in its message box; "Cancel" does nothing.
   */
  async handleNewLink(link: { prompt: string; cwd: string | null }): Promise<void> {
    this.deps.showMain();
    const problem = this.ready();
    if (problem) {
      await dialog.showMessageBox({ type: 'info', title: 'Moon-Pie', message: 'This link cannot be opened yet', detail: problem, buttons: ['OK'] });
      return;
    }
    const cwd = link.cwd ?? (await this.folder());
    // Network paths never get this far (isAbsoluteFolder refuses them), and the folder is only looked at once the
    // person has said yes: the link alone touches nothing on disk.
    if (link.cwd !== null && !isAbsoluteFolder(link.cwd)) {
      await dialog.showMessageBox({ type: 'warning', title: 'Moon-Pie', message: 'This link names a folder Moon-Pie does not open', detail: cwd, buttons: ['OK'] });
      return;
    }
    const mode = linkSessionMode(this.settings.defaults.permissionMode);
    const text = deepLinkConfirmText({ prompt: link.prompt, cwd }, mode);
    const buttons = deepLinkButtons(link.prompt);
    const res = await dialog.showMessageBox({ type: 'question', title: 'Open a Moon-Pie link?', message: text.message, detail: text.detail, buttons, defaultId: buttons.includes('Open without running') ? buttons.indexOf('Open without running') : 0, cancelId: buttons.length - 1, noLink: true });
    const choice = buttons[res.response];
    if (!choice || choice === 'Cancel') return;
    const st = await fs.stat(cwd).catch(() => null);
    if (!st?.isDirectory()) {
      await dialog.showMessageBox({ type: 'warning', title: 'Moon-Pie', message: 'The folder in this link does not exist', detail: cwd, buttons: ['OK'] });
      return;
    }
    try {
      const session = await this.deps.sessions.create({ env: { kind: 'local', cwd }, permissionMode: mode, ...(link.prompt ? { title: quickAskTitle(link.prompt) } : {}) });
      if (choice === 'Start session') {
        await this.deps.sessions.send(session.id, link.prompt);
        this.deps.send({ type: 'navigate', to: 'sessions', sessionId: session.id });
      } else {
        this.deps.send({ type: 'deeplink.draft', sessionId: session.id, prompt: link.prompt });
      }
      this.deps.ctx.log('info', `extras: started a session from a moonpie://new link (${choice})`);
    } catch (err) {
      this.deps.send({ type: 'toast', tone: 'danger', title: 'The link could not be opened', body: (err as Error).message });
    }
  }

  /* --------------------------------------------------------------------- tray */

  trayItems(): MenuItemConstructorOptions[] {
    const recent = recentSessionsForTray(this.deps.sessions.list());
    const accel = this.hotkeyOk && this.hotkey ? { accelerator: this.hotkey, registerAccelerator: false } : {};
    return [
      { label: 'New session', click: () => (this.deps.showMain(), this.deps.send({ type: 'navigate', to: 'new-session' })) },
      { label: 'Quick ask…', ...accel, click: () => void this.openQuickAsk('tray') },
      { label: 'Ask about the clipboard…', click: () => void this.openQuickAsk('clipboard') },
      { label: 'Ask about a screenshot…', click: () => void this.openQuickAsk('screenshot') },
      ...(recent.length
        ? [
            {
              label: 'Recent sessions',
              submenu: recent.map((r) => ({ label: r.label, click: () => (this.deps.showMain(), this.deps.send({ type: 'navigate', to: 'sessions', sessionId: r.id })) })),
            },
          ]
        : []),
    ];
  }

  /* ------------------------------------------------------------------- status */

  status(): ExtrasStatus {
    const supported = this.loginSupported();
    if (supported && !this.loginDetail) void this.syncLoginItem();
    return {
      loginItem: { supported, enabled: supported && this.loginEnabled(), detail: this.loginDetail },
      keepAwake: { active: this.blockerId !== null, reason: this.awakeReason },
      quickAsk: { hotkey: this.settings.desktop.quickAskHotkey, registered: this.hotkeyOk },
      displays: this.deps.computer.displays(),
      displayId: this.settings.computer.displayId,
      pointer: this.deps.computer.pointerStatus(),
      previewsAsk: this.deps.computer.previewsAsk(),
      newLinkExample: buildNewSessionLink('Summarise the README', '/path/to/project'),
    };
  }

  handlers() {
    return {
      'extras.status': () => this.status(),
      'extras.displayPreviews': () => this.deps.computer.displayPreviews(),
      'extras.quickAsk': ({ source }: { source: QuickAskSource }) => this.openQuickAsk(source),
    };
  }

  dispose(): void {
    if (this.awakeTimer) clearInterval(this.awakeTimer);
    this.awakeTimer = null;
    if (this.blockerId !== null) {
      try {
        powerSaveBlocker.stop(this.blockerId);
      } catch {
        /* quitting */
      }
      this.blockerId = null;
    }
    if (this.hotkey && this.hotkeyOk) {
      try {
        globalShortcut.unregister(this.hotkey);
      } catch {
        /* quitting */
      }
    }
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}
