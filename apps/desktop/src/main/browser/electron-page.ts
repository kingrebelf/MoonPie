/**
 * The agent browser's page in Electron: a BrowserWindow (hidden unless the user wants to watch) with its own
 * in-memory session partition, so it shares no cookies, storage or cache with the app or other sessions.
 *
 * Locked down: sandboxed renderer, no Node, no preload, no webviews, no popups, no downloads, no permission prompts
 * (camera, location, notifications, ...), and every request goes through the address rules (url-guard.ts).
 */
import { app, BrowserWindow, session as electronSession, type Session, type WebContents } from 'electron';
import type { BrowserPage, PageEvents } from './agent-browser.js';
import type { UrlGuard } from './url-guard.js';
import { PinningProxy } from './pinning-proxy.js';

/** The isolated JavaScript world the page scripts run in (any id above 0 that the app does not use elsewhere). */
const WORLD_ID = 1207;

const KEY_CODES: Record<string, string> = { Enter: 'Return', Space: 'Space', Escape: 'Escape' };

export interface ElectronPageOptions {
  partition: string;
  guard: UrlGuard;
  events: PageEvents;
  visible: boolean;
  title: string;
  width?: number;
  height?: number;
  onClosed?: () => void;
}

/** The browser's user agent without the Electron and app tokens, which some sites refuse. */
export function cleanUserAgent(ua: string): string {
  return ua.replace(/\s(Electron|moonpie[\w-]*|Moon-Pie)\/\S+/gi, '').replace(/\s{2,}/g, ' ').trim();
}

/** What the partition's handlers use; replaced when a new page opens in a partition that was used before. */
interface PartitionState {
  guard: UrlGuard;
  events: PageEvents;
}
const partitions = new Map<string, PartitionState & { ready: Promise<void> }>();

/** One pinning proxy for every agent-browser partition; it asks the guard of the partition that is current. */
let proxy: { port: Promise<number>; guards: Map<string, () => UrlGuard> } | null = null;

/**
 * Send the partition's traffic through the pinning proxy (SEC-34), unless the system has a proxy of its own (the
 * partition must keep using it; the response check in onHeadersReceived then stays the guard against rebinding).
 */
async function pinPartition(ses: Session, name: string, guard: () => UrlGuard): Promise<void> {
  try {
    const system = await ses.resolveProxy('https://example.com/');
    if (system.trim().toUpperCase() !== 'DIRECT') return;
    if (!proxy) {
      const guards = new Map<string, () => UrlGuard>();
      // A partition name is not in a CONNECT request: any registered guard has the same rules but the deny list, so
      // a request must pass every partition's guard (the deny lists of all open sessions).
      const pp = new PinningProxy(async (url) => {
        let last: Awaited<ReturnType<UrlGuard['vet']>> = { ok: false, reason: 'no agent browser is open' };
        for (const g of guards.values()) {
          last = await g().vet(url);
          if (!last.ok) return last;
        }
        return last;
      });
      proxy = { port: pp.start(), guards };
    }
    proxy.guards.set(name, guard);
    const port = await proxy.port;
    await ses.setProxy({ proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '' });
  } catch {
    /* the request and response checks still apply */
  }
}

/** Install the handlers once per partition (Electron keeps a partition for the life of the app). */
function hardenPartition(ses: Session, name: string, guard: UrlGuard, events: PageEvents): void {
  const known = partitions.get(name);
  if (known) {
    known.guard = guard;
    known.events = events;
    return;
  }
  const state: PartitionState & { ready: Promise<void> } = { guard, events, ready: Promise.resolve() };
  state.ready = pinPartition(ses, name, () => state.guard);
  partitions.set(name, state);
  ses.setUserAgent(cleanUserAgent(ses.getUserAgent()));
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event, item) => {
    state.events.lastDownload = { url: item.getURL(), at: Date.now() };
    event.preventDefault();
  });
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    // Nothing leaves before the partition is on the pinning proxy.
    void state.ready.then(() => state.guard.check(details.url)).then(
      (v) => {
        if (!v.ok && (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame')) state.events.lastBlocked = { url: details.url, reason: v.reason, at: Date.now() };
        callback({ cancel: !v.ok });
      },
      () => callback({ cancel: true }),
    );
  });
  // DNS rebinding: the check above looked the host up, but Chromium resolves it again to connect. Check the address
  // it really connected to before the response is used. Behind a proxy that address is the proxy's, so a request
  // that goes through one is left to the proxy (the host was checked above, and the proxy resolves it itself).
  ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, (details, callback) => {
    const ip = (details as { ip?: string }).ip;
    const v = state.guard.checkConnected(details.url, ip);
    if (v.ok) {
      callback({});
      return;
    }
    void ses.resolveProxy(details.url).then(
      (proxy) => {
        if (proxy.trim().toUpperCase() !== 'DIRECT') return callback({});
        if (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame') state.events.lastBlocked = { url: details.url, reason: v.reason, at: Date.now() };
        callback({ cancel: true });
      },
      () => callback({ cancel: true }),
    );
  });
}

function lock(contents: WebContents, events: PageEvents): void {
  contents.setWindowOpenHandler(({ url }) => {
    events.lastPopup = { url, at: Date.now() };
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  // Navigations to schemes the request filter never sees (file:, chrome:, custom app schemes).
  const check = (event: { preventDefault(): void }, url: string) => {
    if (!/^(https?|data|blob|about):/i.test(url)) {
      event.preventDefault();
      events.lastBlocked = { url, reason: 'only http and https pages can be opened', at: Date.now() };
    }
  };
  contents.on('will-navigate', check);
  contents.on('will-redirect', check);
  contents.on('will-frame-navigate', (details) => check(details, details.url));
  // Dialogs would block the page (and every script call) until someone answers them: answer them at once.
  contents.on('dom-ready', () => {
    void contents.executeJavaScript('window.alert=function(){};window.confirm=function(){return false};window.prompt=function(){return null};window.print=function(){};', false).catch(() => {});
  });
}

/** Windows of agent browsers: they must not keep the app running once the user closed every window of their own. */
const agentWindows = new WeakSet<BrowserWindow>();

/**
 * On Linux and Windows the app quits when its last window closes. Hidden agent browsers are windows too, so when the
 * last window that is not an agent browser closes, the agent browsers are closed as well and the quit goes on.
 */
export function watchAgentBrowserWindows(service: { closeAll(): void }): void {
  app.on('browser-window-created', (_e, created) => {
    created.once('closed', () => {
      if (agentWindows.has(created)) return;
      const others = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w !== created && !agentWindows.has(w));
      if (others.length === 0) service.closeAll();
    });
  });
}

export function createElectronPage(opts: ElectronPageOptions): BrowserPage {
  const ses = electronSession.fromPartition(opts.partition, { cache: true });
  hardenPartition(ses, opts.partition, opts.guard, opts.events);
  const win = new BrowserWindow({
    show: false,
    width: opts.width ?? 1280,
    height: opts.height ?? 900,
    title: opts.title,
    autoHideMenuBar: true,
    webPreferences: {
      partition: opts.partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: false,
      safeDialogs: true,
      navigateOnDragDrop: false,
      autoplayPolicy: 'user-gesture-required',
    },
  });
  agentWindows.add(win);
  win.setMenu(null);
  const wc = win.webContents;
  wc.setAudioMuted(true);
  // WebRTC talks UDP outside the request filter; without a proxy that would reach local addresses unchecked.
  wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  lock(wc, opts.events);
  // Keep the window's title ours: it says whose browser this is.
  win.on('page-title-updated', (event, t) => {
    event.preventDefault();
    win.setTitle(`${opts.title} - ${t}`);
  });
  win.on('closed', () => {
    void ses.clearStorageData().catch(() => {});
    opts.onClosed?.();
  });
  if (opts.visible) win.showInactive();

  const page: BrowserPage = {
    async load(url) {
      await wc.loadURL(url);
    },
    async run<T>(code: string): Promise<T> {
      return (await wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }], false)) as T;
    },
    async capture(maxWidth) {
      let img = await wc.capturePage();
      const size = img.getSize();
      if (size.width > maxWidth) img = img.resize({ width: maxWidth, quality: 'good' });
      const s = img.getSize();
      return { data: img.toJPEG(80), width: s.width, height: s.height, mimeType: 'image/jpeg' };
    },
    url: () => (win.isDestroyed() ? '' : wc.getURL()),
    title: () => (win.isDestroyed() ? '' : wc.getTitle()),
    isLoading: () => !win.isDestroyed() && wc.isLoading(),
    waitForStop(timeoutMs) {
      if (win.isDestroyed() || !wc.isLoading()) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          wc.removeListener('did-stop-loading', done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        wc.once('did-stop-loading', done);
      });
    },
    canGoBack: () => wc.navigationHistory.canGoBack(),
    canGoForward: () => wc.navigationHistory.canGoForward(),
    goBack: () => wc.navigationHistory.goBack(),
    goForward: () => wc.navigationHistory.goForward(),
    async mouseClick(x, y) {
      wc.sendInputEvent({ type: 'mouseMove', x, y });
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    },
    async insertText(text) {
      await wc.insertText(text);
    },
    async pressKey(key, modifiers) {
      const keyCode = KEY_CODES[key] ?? key;
      const mods = modifiers as ('shift' | 'control' | 'alt' | 'meta')[];
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers: mods });
      if (key.length === 1 && mods.length === 0) wc.sendInputEvent({ type: 'char', keyCode, modifiers: mods });
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers: mods });
    },
    show() {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
    isVisible: () => !win.isDestroyed() && win.isVisible(),
    isDestroyed: () => win.isDestroyed(),
    destroy() {
      if (!win.isDestroyed()) win.destroy();
    },
  };
  return page;
}
