/**
 * Moon-Pie desktop, main process. The agent harness runs here; the window is a sandboxed page that talks to it
 * through the validated IPC contract in ../shared/api.ts.
 */
import { app, clipboard, dialog, nativeTheme, safeStorage, shell as electronShell, type BrowserWindow } from 'electron';
import { newIncognitoSessionId } from '@moonpie/shared';
import { IncognitoArea, incognitoAuth } from './incognito.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { AppEvent, AppInfo, Bootstrap, EnvSpec } from '../shared/types.js';
import { noteServerContext, serverContextChanged } from '../shared/model-context.js';
import { ApprovalsHub } from './approvals.js';
import { ComputerService } from './computer/service.js';
import { BrowserService } from './browser/service.js';
import { createElectronPage, watchAgentBrowserWindows } from './browser/electron-page.js';
import { AppError, type AppContext, type AppPaths } from './context.js';
import { copyDataFolder, DataMoveError } from './data-move.js';
import { buildDiagnostics } from './diagnostics.js';
import { EnvManager } from './env-manager.js';
import { readJson, writeFileAtomic, writeJson } from './files.js';
import { FleetManager } from './fleets.js';
import { registerIpc, type Handlers } from './ipc.js';
import { McpService } from './mcp.js';
import { MemoryService } from './memory.js';
import { MemorySyncService } from './memory-sync.js';
import { checkRule, RulesService } from './rules.js';
import { HooksService } from './hooks.js';
import { Runtime } from './runtime.js';
import { SecretStore, type SecretBackend } from './secrets.js';
import { admin, listModels, projects, serverOverview, serverSessions, testConnection, testVision } from './server-api.js';
import { serverCapacity } from './teams.js';
import { frontierAnswer, frontierApprovals } from './frontier.js';
import { pcModels } from './frontier-local.js';
import { MediaService, setModelLoadingReporter } from './media.js';
import { VoiceIoService } from './voice-io.js';
import { LiveService } from './live.js';
import { StudioService } from './studio.js';
import { ModelService } from './models.js';
import { FileLinkService } from './file-links.js';
import { isExecutableName } from '../shared/file-links.js';
import { Servers, serverSecret } from './servers.js';
import { SessionManager } from './sessions.js';
import { desktopScheduler, forwardToChats } from './agent-notify.js';
import { serverSchedules } from './server-schedules.js';
import { incidentLine, ServerAlerts } from './server-alerts.js';
import { LocalSchedules } from './schedules.js';
import { sessionExecutor } from './schedules-exec.js';
import { scheduleHandlers } from './schedules-ipc.js';
import { webhookHandlers } from './webhooks-ipc.js';
import { trainingHandlers } from './training.js';
import { avatarStudioHandlers } from './avatar-studio.js';
import { serverProjectHandlers } from './server-projects-ipc.js';
import { serverProjects } from './server-projects.js';
import { SettingsStore } from './settings-store.js';
import { hardenSession, openExternal, registerScheme, serveApp, Shell } from './shell.js';
import { SkillsService } from './skills.js';
import { Updater } from './updater.js';
import { redactString } from '../shared/redact.js';
import { normalizeServerUrl } from '../shared/settings.js';
import { DEEP_LINK_SCHEME, serverFromClipboard } from '../shared/deeplink.js';
import { deepLinkFromArgv, parseDeepLink, type DeepLink } from '../shared/desktop-extras.js';
import { DesktopExtras } from './desktop-extras.js';
import { MAC_SETTINGS_URL } from './computer/mac.js';

const here = __dirname;

/* ------------------------------------------------------------------ start-up */

// Tests and portable installs can move everything the app stores.
if (process.env.MOONPIE_DESKTOP_HOME) app.setPath('userData', nodePath.resolve(process.env.MOONPIE_DESKTOP_HOME));
app.setName('Moon-Pie');
if (process.platform === 'win32') app.setAppUserModelId('ai.moonpie.desktop');

registerScheme();

/*
 * `moonpie://connect?server=...` (a server's Downloads page links to it): fill in that server's address. macOS
 * delivers the link through `open-url` (which can fire before the app is ready); Windows and Linux start the app,
 * or a second instance, with the link as an argument. Only the address is used, and nothing is saved until the
 * person confirms it in onboarding or the add-server form.
 */
const startLink = deepLinkFromArgv(process.argv);
let pendingServer: string | null = startLink?.action === 'connect' ? startLink.server : null;
let deliverServer: ((server: string) => void) | null = null;
function receiveLink(server: string): void {
  pendingServer = server;
  deliverServer?.(server);
}
/*
 * `moonpie://new?prompt=...&cwd=...` (main/desktop-extras.ts): nothing runs until the person confirms it in a native
 * dialog. A link that arrives before the window is up waits for it.
 */
let pendingNew: Extract<DeepLink, { action: 'new' }> | null = startLink?.action === 'new' ? startLink : null;
let deliverNew: ((link: Extract<DeepLink, { action: 'new' }>) => void) | null = null;
function receiveDeepLink(link: DeepLink | null): void {
  if (!link) return;
  if (link.action === 'connect') receiveLink(link.server);
  else if (deliverNew) deliverNew(link);
  else pendingNew = link;
}
app.on('open-url', (event, url) => {
  event.preventDefault();
  receiveDeepLink(parseDeepLink(url));
});
// Registering changes the desktop's handler for the scheme, so it is left to the installed app (not dev runs or tests).
if (app.isPackaged && !process.env.MOONPIE_DESKTOP_HOME) {
  try {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
  } catch {
    /* the installer's registration (deb, NSIS, Info.plist) still applies */
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  void main().catch((err) => {
    console.error('Moon-Pie failed to start:', err);
    dialog.showErrorBox('Moon-Pie could not start', String((err as Error)?.message ?? err));
    app.exit(1);
  });
}

async function resolveDataDir(): Promise<{ dataDir: string; defaultDir: string }> {
  const defaultDir = app.getPath('userData');
  // "Data folder" in Settings writes a pointer next to the default location.
  const pointer = await readJson<{ dataDir?: string }>(nodePath.join(defaultDir, 'location.json')).catch(() => null);
  if (pointer?.dataDir && nodePath.isAbsolute(pointer.dataDir)) {
    try {
      await fs.mkdir(pointer.dataDir, { recursive: true });
      return { dataDir: pointer.dataDir, defaultDir };
    } catch {
      /* fall back to the default */
    }
  }
  return { dataDir: defaultDir, defaultDir };
}

async function main(): Promise<void> {
  await app.whenReady();
  const { dataDir, defaultDir } = await resolveDataDir();
  const resources = app.isPackaged ? process.resourcesPath : nodePath.resolve(here, '../resources');
  const paths: AppPaths = {
    data: dataDir,
    harness: nodePath.join(dataDir, 'harness'),
    sessions: nodePath.join(dataDir, 'sessions'),
    events: nodePath.join(dataDir, 'events'),
    fleets: nodePath.join(dataDir, 'fleets'),
    logs: nodePath.join(dataDir, 'logs'),
    knownHosts: nodePath.join(dataDir, 'known_hosts'),
    resources,
    home: os.homedir(),
  };
  for (const dir of [paths.data, paths.harness, paths.sessions, paths.events, paths.fleets, paths.logs]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  /* ---- logging (redacted, small) ---- */
  const logTail: string[] = [];
  const logFile = nodePath.join(paths.logs, 'app.log');
  const log: AppContext['log'] = (level, message, extra) => {
    const detail = extra instanceof Error ? ` ${extra.message}` : extra !== undefined ? ` ${safeJson(extra)}` : '';
    const line = redactString(`${new Date().toISOString()} ${level.toUpperCase()} ${message}${detail}`, paths.home);
    logTail.push(line);
    if (logTail.length > 400) logTail.splice(0, logTail.length - 400);
    // 0600: the log names folders, servers and models (SEC-34). Applies when the file is created.
    void fs.appendFile(logFile, `${line}\n`, { mode: 0o600 }).catch(() => {});
    if (process.env.MOONPIE_DESKTOP_DEBUG) console.error(line);
  };
  void fs.stat(logFile).then((st) => (st.size > 2_000_000 ? fs.rename(logFile, `${logFile}.1`) : undefined)).catch(() => {});
  if (process.platform !== 'win32') void fs.chmod(logFile, 0o600).catch(() => {});

  /* ---- settings and secrets ---- */
  const settings = new SettingsStore(paths.data);
  await settings.load();
  // Linux without a keyring falls back to "basic_text": a fixed built-in key that only stops casual reading.
  // Secrets are written with it only after the user accepted that in Settings (or a test asked for it).
  const forceWeak = process.env.MOONPIE_DESKTOP_ALLOW_WEAK_SECRETS === '1';
  const backend: SecretBackend = {
    isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: (plain) => safeStorage.encryptStringAsync(plain),
    decrypt: async (cipher) => (await safeStorage.decryptStringAsync(cipher)).result,
    name: () => (process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : process.platform === 'win32' ? 'dpapi' : 'keychain'),
  };
  const secrets = new SecretStore(nodePath.join(paths.data, 'secrets.json'), backend, () => forceWeak || settings.value.security.allowWeakSecretStorage);
  const t0 = Date.now();
  await secrets.load();
  if (Date.now() - t0 > 1500) log('warn', `secrets: the system keychain took ${Date.now() - t0} ms to answer`);
  secrets.onLateAvailable = () => {
    log('info', 'secrets: the system keychain became available after start-up');
    void secrets.applyPolicy();
  };

  // Appearance: the OS-facing side of the theme. `themeSource` makes native menus, dialogs and
  // `prefers-color-scheme` follow the chosen mode (or the OS when it is `system`), and the window is created in the
  // palette's page colour so there is no flash before the page paints.
  const applyNativeTheme = () => {
    const a = settings.value.appearance;
    const mode = themeMode(a.theme);
    if (nativeTheme.themeSource !== mode) nativeTheme.themeSource = mode;
    return windowBackground(a, nativeTheme.shouldUseDarkColors);
  };
  applyNativeTheme();

  const shell = new Shell({
    dataDir: paths.data,
    rendererDir: nodePath.resolve(here, '../renderer'),
    preload: nodePath.resolve(here, '../preload/index.cjs'),
    iconDir: nodePath.join(resources, 'icons'),
    background: () => applyNativeTheme(),
    // Local schedules only run while the app does: with one waiting, closing the window keeps it in the tray.
    onCloseRequest: () => (sessions.runningCount() + fleets.runningCount() > 0 || schedules.keepAlive() ? 'hide' : 'quit'),
    // Incognito ends with the window: warn first when there is something to lose, then discard it.
    onBeforeClose: (win) => {
      if (!confirmIncognitoEnd(win, 'close the window')) return false;
      void endAllIncognito();
      return true;
    },
    onTrayStopAll: () => void panic('Stopped from the tray'),
    onCheckUpdates: () => void updater.check(),
    trayExtras: () => extras?.trayItems() ?? [],
  });
  let extras: DesktopExtras | null = null;
  const emit = (event: AppEvent) => shell.send(event);
  const ctx: AppContext = { paths, settings, secrets, emit, log };

  /* ---- services ---- */
  const servers = new Servers(ctx);
  const envs = new EnvManager(ctx, servers);
  const mcp = new McpService(ctx);
  const skills = new SkillsService(ctx, envs);
  const runtime = new Runtime(ctx, servers, mcp, skills);
  const rules = new RulesService(ctx, runtime.permissionStore);
  const approvals = new ApprovalsHub(ctx);
  const computer = new ComputerService(ctx, nodePath.resolve(here, '../preload/overlay.cjs'));
  // Incognito sessions and the incognito Studio keep their files in one temporary folder per run; folders an earlier
  // run left behind (it crashed or was killed) are deleted now.
  const incognitoArea = new IncognitoArea();
  void incognitoArea.sweep().then((removed) => removed.length && log('info', `incognito: removed ${removed.length} temporary folder(s) of an earlier run`));
  const sessions = new SessionManager(ctx, servers, envs, runtime, approvals, rules, mcp, computer, incognitoArea);
  const fleets = new FleetManager(ctx, envs, runtime, approvals, rules, servers);
  const memory = new MemoryService(ctx, envs);
  // Global memory <-> the server's per-owner memory (docs/MEMORY-SYNC.md); off until a server is chosen.
  const memorySync = new MemorySyncService({ ctx, auth: (serverId) => servers.auth(serverId), serverName: (serverId) => servers.get(serverId)?.name ?? null });
  // Media tools in sessions and the Studio screen (main/media.ts, main/studio.ts).
  const media = new MediaService({ ctx, servers, envs, sessions: () => sessions.list() });
  // Requests waiting for a cold model: the window shows "Loading <model>, ~N s" (renderer ModelLoading).
  setModelLoadingReporter((waits) => emit({ type: 'model.loading', waits }));
  const studio = new StudioService({ ctx, servers, media, window: () => shell.window ?? null, incognito: incognitoArea, sessions: () => sessions.list() });
  runtime.mediaTools = (serverId, incognito) => media.toolsFor(serverId, incognito);
  // Dictation and read-aloud (main/voice-io.ts): a session's server, the Studio's, or the active one.
  // Live mode (main/live.ts): the talker's model calls and its voice, on the active server.
  const live = new LiveService({ auth: () => servers.auth(settings.value.activeServerId), emit });
  const voiceIo = new VoiceIoService({ serverAuth: (id) => servers.auth(id ?? settings.value.activeServerId), sessionAuth: (id) => sessions.serverAuthFor(id), studioAuth: () => studio.serverAuth() });
  // The agent browser: the `browser` tool of desktop sessions, one hidden Chromium window per session (main/browser/).
  const browsers = new BrowserService(ctx, { createPage: (o) => createElectronPage(o) });
  runtime.browserTools = (sessionId, denyRules) => browsers.toolsFor(sessionId, denyRules);
  runtime.closeBrowser = (sessionId) => browsers.close(sessionId);
  watchAgentBrowserWindows(browsers);
  // Agent hooks (docs/HOOKS.md): loaded once here; sessions, fleets and schedules get them through the runtime.
  const hooks = new HooksService(ctx);
  void hooks.load();
  runtime.hooks = (spec) => hooks.forEnv(spec);
  // The Models screen (main/models.ts): the server's model library and uploads of GGUF files from this computer.
  const models = new ModelService({
    auth: (serverId) => servers.auth(serverId),
    pickFiles: async () => {
      const win = shell.window;
      const options = { title: 'Choose GGUF model files', properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[], filters: [{ name: 'GGUF models', extensions: ['gguf'] }] };
      const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      return res.canceled ? null : res.filePaths;
    },
  });

  /** What incognito would lose now: open incognito sessions with content, and the Studio while incognito. */
  const incognitoContent = (): string[] => {
    const parts: string[] = [];
    const n = sessions.incognitoCount(true);
    if (n) parts.push(`${n} incognito session${n === 1 ? '' : 's'}`);
    if (studio.incognitoState().on) parts.push('the incognito Studio');
    return parts;
  };
  /** Ask before incognito content is discarded. True to go on (also when there is nothing to lose). */
  function confirmIncognitoEnd(win: BrowserWindow | null, action: string): boolean {
    const parts = incognitoContent();
    if (!parts.length || process.env.MOONPIE_E2E_SAVE_DIR) return true;
    const options = {
      type: 'warning' as const,
      buttons: ['Discard and continue', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Incognito',
      message: `Discard ${parts.join(' and ')}?`,
      detail: `Incognito keeps nothing: if you ${action}, the conversation${parts.length > 1 ? 's' : ''} and media are deleted from this computer and the server, and cannot be brought back.`,
    };
    return (win && !win.isDestroyed() ? dialog.showMessageBoxSync(win, options) : dialog.showMessageBoxSync(options)) === 0;
  }
  /**
   * A confirmation the renderer cannot answer for itself: a native dialog shown by the main process, for changes
   * that run programs or move the data. True when the person chose the first button. Development builds under the
   * end-to-end tests (MOONPIE_E2E_AUTO_CONFIRM=1, never honoured in the installed app) answer yes at once.
   */
  async function confirmNative(options: { title: string; message: string; detail: string; confirm: string }): Promise<boolean> {
    if (!app.isPackaged && process.env.MOONPIE_E2E_AUTO_CONFIRM === '1') return true;
    const box = { type: 'warning' as const, buttons: [options.confirm, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, title: options.title, message: options.message, detail: options.detail };
    const win = shell.window;
    const res = win && !win.isDestroyed() ? await dialog.showMessageBox(win, box) : await dialog.showMessageBox(box);
    return res.response === 0;
  }
  /** "Don't ask" asked for by the window: the person confirms it in a dialog the page cannot answer itself. */
  async function confirmBypassNative(what: string): Promise<void> {
    const ok = await confirmNative({
      title: "Don't ask",
      message: `Run ${what} in Don't ask mode?`,
      detail: 'The agent will run every command and edit without asking you, with your permissions on this computer (protected paths stay blocked).',
      confirm: "Use Don't ask",
    });
    if (!ok) throw new AppError('cancelled', "Don't ask mode was not turned on.");
  }
  /** End every incognito session and the incognito Studio (window closed, app quitting). */
  let endingIncognito: Promise<void> = Promise.resolve();
  function endAllIncognito(): Promise<void> {
    const ending = Promise.all([sessions.discardIncognito(), studio.dispose()]).then(
      () => {},
      (err) => log('warn', 'incognito: could not end everything', err),
    );
    // A quit right after the window closed waits for this too (see cleanUp).
    endingIncognito = Promise.all([endingIncognito, ending]).then(() => {});
    return ending;
  }
  // File links in the transcript (main/file-links.ts).
  const fileLinks = new FileLinkService({ ctx, envs, sessions, fleets, window: () => shell.window ?? null });
  media.start();
  const updater = new Updater(ctx, servers, {
    runningAgents: () => sessions.runningCount() + fleets.runningCount(),
    prepareQuit: () => cleanUp(),
  });
  await sessions.load();
  await fleets.load();
  /* ---- local schedules (main/schedules.ts): started once the window is up ---- */
  const schedules = await LocalSchedules.open({
    dataDir: paths.data,
    execute: sessionExecutor(sessions),
    envLabel: (env) => envs.label(env),
    log: (level, message, detail) => log(level, `schedules: ${message}`, detail),
    notify: (n) => {
      const navigate = { type: 'navigate' as const, to: 'schedules', section: n.scheduleId };
      // In front of the window a toast says it; otherwise a native notification that opens the schedule.
      if (shell.isFocused()) {
        emit({ type: 'toast', tone: n.level === 'success' ? 'ok' : 'danger', title: n.title, body: n.body });
        return true;
      }
      return shell.notify({ title: n.title, body: n.body, navigate, force: true });
    },
    onChange: (change) => emit({ type: 'schedules.changed', ...change }),
    // Results also go to the chat apps linked to the schedule's server (Settings → Notifications → Chat apps).
    forward: (n) => forwardToChats(runtime.chats, n.serverId, { title: n.title, text: n.body, level: n.level }),
  });
  // Agents in desktop sessions draft schedules here (schedule_task): local ones in this file, server ones over HTTP.
  runtime.scheduler = (req) =>
    desktopScheduler(
      {
        createLocal: (input) => schedules.create(input),
        createServer: (serverId, body) => serverSchedules(servers.auth(serverId)).create(body),
        scopes: (serverId) => servers.get(serverId)?.scopes ?? null,
      },
      req,
    );
  /* ---- desktop extras (main/desktop-extras.ts): login start, keep awake, quick ask, tray items, moonpie://new ---- */
  extras = new DesktopExtras({
    ctx,
    quickAskPreload: nodePath.resolve(here, '../preload/quickask.cjs'),
    computer,
    sessions,
    fleetsRunning: () => fleets.runningCount(),
    schedules: () => schedules.list(),
    showMain: () => {
      if (shell.window && !shell.window.isDestroyed()) shell.show();
      else void shell.createWindow();
    },
    send: (event) => shell.send(event),
    onTrayChange: () => shell.refreshTrayMenu(),
    background: () => applyNativeTheme(),
    reregisterPanic: () => computer.registerPanicHotkey(true),
  });
  const uiFile = nodePath.join(paths.data, 'ui-state.json');
  let uiState = (await readJson<Bootstrap['ui']>(uiFile).catch(() => null)) ?? {};

  // Recent sessions in the tray menu follow activity, at most twice a second.
  let trayMenuTimer: NodeJS.Timeout | null = null;
  const refreshTray = () => {
    shell.setTrayInfo(sessions.runningCount() + fleets.runningCount(), approvals.count());
    extras?.refreshKeepAwake();
    trayMenuTimer ??= setTimeout(() => {
      trayMenuTimer = null;
      shell.refreshTrayMenu();
    }, 500);
  };
  sessions.onActivity = refreshTray;
  fleets.onActivity = refreshTray;
  approvals.onCountChange = refreshTray;
  approvals.onNotify = (a) => {
    if (!settings.value.notifications.approval) return;
    // The system keeps notifications in its own history: those of an incognito session say nothing about its work.
    shell.notify({ title: a.incognito ? 'An incognito session needs approval' : `${a.label} needs approval`, body: a.incognito ? 'Open Moon-Pie to answer it.' : a.request.summary, navigate: { type: 'navigate', to: 'approvals', ...(a.sessionId ? { sessionId: a.sessionId } : {}), ...(a.fleetId ? { fleetId: a.fleetId } : {}) } });
  };
  sessions.onFinished = (session, result) => {
    if (!settings.value.notifications.finished) return;
    // A scheduled run notifies by its schedule's own rule.
    if (schedules.ownsSession(session.id)) return;
    if (session.incognito) {
      shell.notify({ title: result.status === 'completed' ? 'An incognito session finished' : 'An incognito session stopped', body: 'Open Moon-Pie to see it.', navigate: { type: 'navigate', to: 'sessions', sessionId: session.id } });
      return;
    }
    const title = result.status === 'completed' ? `${session.title} finished` : result.status === 'aborted' ? `${session.title} was interrupted` : `${session.title} stopped`;
    shell.notify({ title, body: (result.finalText || result.error?.message || '').replace(/\s+/g, ' ').slice(0, 200), navigate: { type: 'navigate', to: 'sessions', sessionId: session.id } });
  };
  fleets.onFinished = (fleet) => {
    if (!settings.value.notifications.finished) return;
    const s = fleet.stats;
    shell.notify({ title: `Fleet "${fleet.name}" finished`, body: `${s.done} done, ${s.failed} failed, ${s.cancelled} cancelled`, navigate: { type: 'navigate', to: 'fleet', fleetId: fleet.id } });
  };

  async function panic(reason: string): Promise<number> {
    const stopped = sessions.stopAll(reason) + fleets.stopAll(reason);
    log('warn', `panic: ${reason}; stopped ${stopped} agent(s)`);
    emit({ type: 'panic', stopped });
    shell.notify({ title: 'All agents stopped', body: stopped ? `${stopped} agent${stopped === 1 ? '' : 's'} interrupted.` : 'Nothing was running.', force: true });
    return stopped;
  }
  computer.onPanic = () => void panic('Panic hotkey');

  // Health alerts of the connected servers' watchdogs (main/server-alerts.ts): started once the window is up.
  const serverAlerts = new ServerAlerts({
    servers: () => servers.list(),
    auth: (serverId) => servers.auth(serverId),
    enabled: () => settings.value.notifications.serverAlerts,
    notify: (n) => {
      // Shown in front of the window too: the app itself does not show the server's incidents.
      shell.notify({ title: n.title, body: n.body, force: true, silent: n.silent, critical: n.severity === 'critical', onClick: () => void openExternal(n.url) });
    },
    onIncidents: (counts) => {
      const line = incidentLine(counts);
      const first = counts.find((c) => c.count > 0);
      shell.setTrayIncidents(line && first ? { line, open: () => void openExternal(first.url) } : null);
    },
    log: (level, message, extra) => log(level, message, extra),
  });

  // Settings that shape an agent apply to idle sessions at their next message.
  let agentSig = agentSignature(settings.value);
  let weakConsent = settings.value.security.allowWeakSecretStorage;
  settings.onChange((s) => {
    if (s.security.allowWeakSecretStorage !== weakConsent) {
      weakConsent = s.security.allowWeakSecretStorage;
      void secrets.applyPolicy();
    }
    emit({ type: 'settings.changed', settings: s });
    const sig = agentSignature(s);
    if (sig !== agentSig) {
      agentSig = sig;
      void sessions.invalidateIdle();
    }
    computer.registerPanicHotkey();
    extras?.settingsChanged();
    serverAlerts.sync();
    shell.setBackground(applyNativeTheme());
  });
  nativeTheme.on('updated', () => shell.setBackground(applyNativeTheme()));

  const appInfo = (): AppInfo => ({
    version: app.getVersion(),
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    dataDir: paths.data,
    defaultDataDir: defaultDir,
    homeDir: paths.home,
    packaged: app.isPackaged,
    secrets: secrets.status(),
  });

  /** Dialogs are skipped under test: the path comes from the environment instead. */
  const e2eDir = process.env.MOONPIE_E2E_SAVE_DIR ?? null;
  async function saveText(name: string, content: string): Promise<string | null> {
    if (e2eDir) {
      const target = nodePath.join(e2eDir, name);
      await writeFileAtomic(target, content, 0o644);
      return target;
    }
    const win = shell.window;
    const res = win ? await dialog.showSaveDialog(win, { defaultPath: nodePath.join(app.getPath('documents'), name) }) : await dialog.showSaveDialog({ defaultPath: name });
    if (res.canceled || !res.filePath) return null;
    await writeFileAtomic(res.filePath, content, 0o644);
    return res.filePath;
  }

  /** Save bytes through the save dialog (Downloads first), or into the test folder. Null when cancelled. */
  async function saveBytes(name: string, data: Uint8Array): Promise<string | null> {
    let target: string;
    if (e2eDir) target = nodePath.join(e2eDir, name);
    else {
      const win = shell.window;
      const opts = { defaultPath: nodePath.join(app.getPath('downloads'), name) };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) return null;
      target = res.filePath;
    }
    await fs.writeFile(target, data, { mode: 0o644 });
    return target;
  }

  async function pick(kind: 'folder' | 'file', opts: { title?: string; defaultPath?: string; extensions?: string[] }): Promise<string | null> {
    const win = shell.window;
    const options = {
      title: opts.title,
      defaultPath: opts.defaultPath ?? paths.home,
      properties: (kind === 'folder' ? ['openDirectory', 'createDirectory'] : ['openFile', 'showHiddenFiles']) as ('openDirectory' | 'createDirectory' | 'openFile' | 'showHiddenFiles')[],
      ...(kind === 'file' && opts.extensions?.length ? { filters: [{ name: 'Files', extensions: opts.extensions }] } : {}),
    };
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return res.canceled ? null : (res.filePaths[0] ?? null);
  }

  const serverAuth = (serverId: string) => servers.auth(serverId);

  /* ------------------------------------------------------------- handlers */

  const handlers: Handlers = {
    'app.bootstrap': async (): Promise<Bootstrap> => ({
      app: appInfo(),
      settings: settings.value,
      sessions: sessions.list(),
      fleets: fleets.list(),
      approvals: approvals.list(),
      sshStatus: envs.statuses(),
      computer: computer.state(),
      update: updater.current(),
      ui: uiState,
    }),
    'app.window': ({ action }) => shell.windowAction(action),
    'app.openExternal': ({ url }) => openExternal(url),
    'app.pendingConnect': () => {
      const server = pendingServer;
      pendingServer = null;
      return server ? { server } : null;
    },
    'app.clipboardServer': async () => {
      const server = serverFromClipboard(String(await clipboard.readText()).slice(0, 4096));
      return server ? { server } : null;
    },
    'app.pickFolder': (req) => pick('folder', req),
    'app.pickFile': (req) => pick('file', req),
    'app.openFolder': async ({ path }) => {
      const st = await fs.stat(path).catch(() => null);
      // Only folders: opening a file would run whatever program is registered for it.
      if (!st?.isDirectory()) return false;
      // On a Mac an .app (and .pkg, .workflow, .prefpane, ...) is a folder that "opening" runs: refuse those bundles.
      if (process.platform === 'darwin' && isExecutableName(nodePath.resolve(path))) return false;
      return (await electronShell.openPath(path)) === '';
    },
    'app.diagnostics': async () => {
      const list = sessions.list();
      const content = buildDiagnostics({
        app: appInfo(),
        settings: settings.value,
        sessions: { total: list.length, running: list.filter((s) => s.running).length, archived: list.filter((s) => s.archived).length },
        fleets: { total: fleets.list().length, running: fleets.list().filter((f) => f.state === 'running').length },
        ssh: envs.statuses(),
        mcp: mcp.list().map((m) => ({ name: m.name, transport: m.transport, state: m.state, tools: m.toolCount, error: m.error })),
        computer: await computer.capabilities(),
        update: updater.current(),
        secretNames: secrets.names(),
        logTail,
      });
      return { path: await saveText(`moonpie-diagnostics-${new Date().toISOString().slice(0, 10)}.json`, content) };
    },
    'app.setDataDir': async ({ path, mode }) => {
      const pointer = nodePath.join(defaultDir, 'location.json');
      const target = nodePath.resolve(path ?? defaultDir);
      if (target === nodePath.resolve(paths.data)) return { restartRequired: false, copied: null };
      if (path !== null) {
        const st = await fs.stat(target).catch(() => null);
        if (!st?.isDirectory()) throw new AppError('no_folder', 'Choose an existing folder.');
        await fs.access(target, fs.constants.W_OK).catch(() => {
          throw new AppError('no_access', 'That folder is not writable.');
        });
      }
      const ok = await confirmNative({
        title: 'Data folder',
        message: 'Move Moon-Pie\'s data folder?',
        detail: `From the next start Moon-Pie keeps its sessions, settings and logs in:\n${target}\n\n${mode === 'copy' ? 'The current data is copied there first.' : 'The data already in that folder is used as it is; nothing is copied.'}`,
        confirm: mode === 'copy' ? 'Copy and use it' : 'Use this folder',
      });
      if (!ok) throw new AppError('cancelled', 'The data folder was not changed.');
      let copied: { files: number; bytes: number } | null = null;
      if (mode === 'copy') {
        if (sessions.runningCount() + fleets.runningCount() > 0) throw new AppError('busy', 'Stop the running agents first: their sessions would be copied half-written.');
        await Promise.all([sessions.flush(), settings.flush()]);
        try {
          copied = await copyDataFolder(paths.data, target, (p) => emit({ type: 'datadir.progress', ...p }));
        } catch (err) {
          throw err instanceof DataMoveError ? new AppError(err.code, err.message) : err;
        }
        log('info', `data folder: copied ${copied.files} files (${copied.bytes} bytes) to the new location and verified them`);
      }
      // Only now, with the copy verified, does the next start use the new place.
      if (target === nodePath.resolve(defaultDir)) await fs.rm(pointer, { force: true });
      else await writeJson(pointer, { dataDir: target });
      return { restartRequired: true, copied };
    },
    'app.relaunch': () => {
      app.relaunch();
      app.quit();
    },
    'app.panic': async () => ({ stopped: await panic('Stop all') }),
    'app.notifyTest': () => shell.notify({ title: 'Moon-Pie', body: 'Notifications work.', force: true }),
    'app.saveText': async ({ name, content }) => ({ path: await saveText(name, content) }),
    'app.saveUi': async ({ state }) => {
      uiState = { ...uiState, ...state };
      await writeJson(uiFile, uiState).catch(() => {});
    },

    'settings.get': () => settings.value,
    'settings.update': async (patch) => {
      // The shell every agent command runs in is a program choice: confirmed natively, like an MCP command (SEC-34).
      const shellPatch = (patch as { shell?: { path?: unknown } }).shell;
      if (shellPatch && 'path' in shellPatch && shellPatch.path !== settings.value.shell.path && shellPatch.path) {
        const ok = await confirmNative({
          title: 'Shell',
          message: 'Run agent commands with this shell?',
          detail: `Every command an agent runs on this computer will be started by:\n\n${String(shellPatch.path).slice(0, 500)}\n\nOnly choose a program you trust.`,
          confirm: 'Use this shell',
        });
        if (!ok) throw new AppError('cancelled', 'The shell was not changed.');
      }
      return settings.patch(patch as Record<string, unknown>);
    },

    'servers.test': async (req) => {
      if ('serverId' in req) {
        const result = await testConnection(serverAuth(req.serverId));
        if (result.keyValid) servers.noteScopes(req.serverId, result.scopes);
        noteModels(result.models);
        return result;
      }
      const result = await testConnection({ url: normalizeServerUrl(req.url), apiKey: req.apiKey?.trim() || null });
      noteModels(result.models);
      return result;
    },
    'servers.save': (req) => servers.save(req),
    'servers.remove': ({ serverId }) => servers.remove(serverId),
    'servers.models': async ({ serverId }) => {
      const res = await listModels(serverAuth(serverId));
      // Claude Code, Codex and Antigravity installed on this PC (main/frontier-local.ts).
      const pc = await pcModels().catch(() => []);
      const models = [...res.models, ...pc];
      noteModels(models);
      return { ...res, models };
    },
    'servers.testVision': async ({ serverId, model }) => {
      const res = await testVision(serverAuth(serverId), model);
      if (res.vision !== null) settings.update((s) => void (s.models[model] = { ...s.models[model], vision: res.vision }));
      return res;
    },

    'server.overview': async ({ serverId }) => {
      const overview = await serverOverview(serverAuth(serverId), servers.get(serverId)?.scopes ?? []);
      servers.noteScopes(serverId, overview.scopes);
      return overview;
    },
    'server.keys.list': ({ serverId }) => admin.listKeys(serverAuth(serverId)),
    'server.keys.create': ({ serverId, fields }) => admin.createKey(serverAuth(serverId), fields),
    'server.keys.update': ({ serverId, keyId, fields }) => admin.updateKey(serverAuth(serverId), keyId, fields),
    'server.keys.rotate': async ({ serverId, keyId }) => {
      const res = await admin.rotateKey(serverAuth(serverId), keyId);
      // Rotating the key this app itself uses would lock it out: store the new one straight away.
      const own = secrets.get(serverSecret(serverId));
      const profile = servers.get(serverId);
      if (profile && own && own.startsWith(`mp_${keyId}_`)) await servers.save({ id: serverId, name: profile.name, url: profile.url, apiKey: res.key });
      return res;
    },
    'server.keys.remove': ({ serverId, keyId }) => admin.removeKey(serverAuth(serverId), keyId),
    'server.users.list': ({ serverId }) => admin.users.list(serverAuth(serverId)),
    'server.users.create': ({ serverId, body }) => admin.users.create(serverAuth(serverId), body),
    'server.users.update': ({ serverId, userId, body }) => admin.users.update(serverAuth(serverId), userId, body),
    'server.users.impact': ({ serverId, userId }) => admin.users.impact(serverAuth(serverId), userId),
    'server.users.remove': ({ serverId, userId, deleteKeys }) => admin.users.remove(serverAuth(serverId), userId, deleteKeys),
    'server.users.resetPassword': ({ serverId, userId, body }) => admin.users.resetPassword(serverAuth(serverId), userId, body),
    'server.llm.start': ({ serverId, model, gpu }) => admin.startReplica(serverAuth(serverId), model, gpu),
    'server.llm.stop': ({ serverId, replicaId }) => admin.stopReplica(serverAuth(serverId), replicaId),
    'server.pool.action': ({ serverId, action, target }) => admin.poolAction(serverAuth(serverId), action, target),
    'server.pool.scene': ({ serverId, scene }) => admin.applyScene(serverAuth(serverId), scene),

    'projects.list': ({ serverId }) => projects.list(serverAuth(serverId)),
    'projects.create': ({ serverId, name, description, origin }) => projects.create(serverAuth(serverId), { name, description, origin }),
    'projects.remove': ({ serverId, projectId }) => projects.remove(serverAuth(serverId), projectId),
    'projects.startSession': async (req) => {
      // Incognito: the server keeps no event log or transcript of it, and every call of it carries the header.
      const incognito = req.incognito ? newIncognitoSessionId() : null;
      const auth = incognito ? incognitoAuth(serverAuth(req.serverId), incognito) : serverAuth(req.serverId);
      // System prompt, limits, tool allow-list, orchestrator / swarm and images (main/server-projects.ts).
      const started = await serverProjects(auth).startSession(req.projectId, { prompt: req.prompt, model: req.model, permissionMode: req.permissionMode, ...(incognito ? { incognito: true } : {}), ...(req.options ? { options: req.options } : {}) });
      const title = incognito ? '' : req.options?.title?.trim() || req.prompt.replace(/\s+/g, ' ').slice(0, 60);
      return sessions.createRemote({ serverId: req.serverId, projectId: req.projectId, projectName: req.projectName, sessionId: started.id, title, model: req.model, permissionMode: req.permissionMode, ...(incognito ? { incognito } : {}) });
    },

    'env.browse': ({ target, path }) => envs.browse(target, path),
    'env.searchFiles': ({ env, query, limit }) => envs.searchFiles(env as EnvSpec, query, limit),
    'env.addRecent': ({ path }) => envs.addRecentFolder(path),

    'ssh.save': (input) => envs.saveHost(input),
    'ssh.remove': ({ hostId }) => envs.removeHost(hostId),
    'ssh.test': ({ hostId }) => envs.testHost(hostId),
    'ssh.status': () => envs.statuses(),
    'ssh.disconnect': ({ hostId }) => envs.disconnectHost(hostId),
    'ssh.importScan': ({ path }) => envs.importScan(path),
    'ssh.importApply': ({ path, aliases }) => envs.importApply(aliases, path),
    'ssh.hostkeyAnswer': ({ requestId, trust }) => envs.answerHostKey(requestId, trust),
    'ssh.knownHosts': () => envs.knownHosts(),
    'ssh.forgetHostKey': ({ host }) => envs.forgetHostKey(host),

    'sessions.list': () => sessions.list(),
    'sessions.create': async (req) => {
      const input = req as Parameters<SessionManager['create']>[0];
      if (input.permissionMode === 'bypass' && input.confirmBypass) await confirmBypassNative('this session');
      return sessions.create(input);
    },
    'sessions.open': ({ sessionId }) => sessions.open(sessionId),
    'sessions.send': ({ sessionId, text, attachments }) => sessions.send(sessionId, text, attachments ?? []),
    'sessions.interrupt': ({ sessionId }) => sessions.interrupt(sessionId),
    'sessions.rename': ({ sessionId, title }) => sessions.rename(sessionId, title),
    'sessions.pin': ({ sessionId, pinned }) => sessions.pin(sessionId, pinned),
    'sessions.archive': ({ sessionId, archived }) => sessions.archive(sessionId, archived),
    'sessions.delete': ({ sessionId }) => sessions.delete(sessionId),
    'sessions.fork': ({ sessionId, upToMessage, atMessage }) => sessions.fork(sessionId, upToMessage, atMessage),
    'sessions.versions': ({ sessionId }) => sessions.versions(sessionId),
    'sessions.editMessage': ({ sessionId, messageId, text }) => sessions.editMessage(sessionId, messageId, text),
    'sessions.regenerate': ({ sessionId, messageId }) => sessions.regenerate(sessionId, messageId),
    'sessions.switchVersion': ({ sessionId, key, index }) => sessions.switchVersion(sessionId, key, index),
    'sessions.deleteExchange': ({ sessionId, messageId }) => sessions.deleteExchange(sessionId, messageId),
    'sessions.setMode': async ({ sessionId, mode, confirmBypass }) => {
      if (mode === 'bypass' && confirmBypass && sessions.list().find((s) => s.id === sessionId)?.permissionMode !== 'bypass') await confirmBypassNative('this session');
      return sessions.setMode(sessionId, mode, confirmBypass);
    },
    'sessions.setModel': ({ sessionId, model }) => sessions.setModel(sessionId, model),
    'sessions.setEnv': ({ sessionId, env }) => sessions.setEnv(sessionId, env as EnvSpec),
    'sessions.setComputerUse': ({ sessionId, enabled }) => sessions.setComputerUse(sessionId, enabled),
    'sessions.compact': ({ sessionId }) => sessions.compact(sessionId),
    'sessions.context': ({ sessionId }) => sessions.context(sessionId),
    'sessions.setSwarm': ({ sessionId, ...patch }) => sessions.setSwarm(sessionId, patch),
    'sessions.setAgentPrefs': ({ sessionId, ...patch }) => sessions.setAgentPrefs(sessionId, patch),
    'sessions.messageWorker': ({ sessionId, workerId, text }) => sessions.messageWorker(sessionId, workerId, text),
    'sessions.stopTeam': ({ sessionId }) => sessions.stopTeam(sessionId),
    'server.capacity': ({ serverId }) => serverCapacity(servers.auth(serverId ?? settings.value.activeServerId)),
    'frontier.approvals': ({ since, wait }) => frontierApprovals(servers.auth(settings.value.activeServerId), since, wait),
    'frontier.answer': ({ id, decision, feedback }) => frontierAnswer(servers.auth(settings.value.activeServerId), id, decision, feedback),
    'sessions.permission': ({ sessionId, requestId, response }) => {
      approvals.noteScope(`s:${sessionId}:${requestId}`, response.scope);
      return sessions.resolvePermission(sessionId, requestId, response);
    },
    'sessions.answer': ({ sessionId, requestId, answer, cancelled }) => sessions.answer(sessionId, requestId, answer, cancelled),
    'sessions.toolImages': ({ sessionId, toolCallId }) => sessions.toolImages(sessionId, toolCallId),
    'sessions.checkpoints': ({ sessionId }) => sessions.checkpoints(sessionId),
    'sessions.revertCheckpoint': ({ sessionId, turnId, skipConflicts }) => sessions.revertCheckpoint(sessionId, turnId ? { turnId } : { all: true }, skipConflicts === true),
    'sessions.export': async ({ sessionId, format }) => {
      const { name, content } = await sessions.exportText(sessionId, format);
      return { path: await saveText(name, content) };
    },

    'fleet.list': () => fleets.list(),
    'fleet.create': (req) => fleets.create(req as Parameters<FleetManager['create']>[0]),
    'fleet.get': ({ fleetId }) => fleets.get(fleetId),
    'fleet.agentEvents': async ({ fleetId, taskId }) => ({ events: await fleets.agentEvents(fleetId, taskId) }),
    'fleet.steer': ({ fleetId, taskId, text }) => fleets.steer(fleetId, taskId, text),
    'fleet.cancel': ({ fleetId, taskId }) => fleets.cancel(fleetId, taskId),
    'fleet.retry': ({ fleetId, taskIds }) => fleets.retry(fleetId, taskIds),
    'fleet.setConcurrency': ({ fleetId, concurrency }) => fleets.setConcurrency(fleetId, concurrency),
    'fleet.setPermissionMode': ({ fleetId, taskId, mode, confirmBypass }) => fleets.setPermissionMode(fleetId, mode, { taskId, confirmBypass }),
    'fleet.setPriority': ({ fleetId, taskId, priority }) => fleets.setPriority(fleetId, taskId, priority),
    'fleet.remove': ({ fleetId }) => fleets.remove(fleetId),
    'fleet.export': async ({ fleetId, format, save }) => {
      const { name, content } = fleets.exportText(fleetId, format);
      return { path: save === false ? null : await saveText(name, content), content };
    },
    'fleet.answer': ({ fleetId, taskId, requestId, answer, cancelled }) => fleets.answer(fleetId, taskId, requestId, answer, cancelled),

    'approvals.list': () => approvals.list(),
    'approvals.resolve': ({ keys, response }) => approvals.resolve(keys, response),

    'permissions.get': () => rules.get(),
    'permissions.setRules': ({ scope, rules: set }) => rules.setRules(scope, set),
    'permissions.removeWorkspace': ({ scope }) => rules.removeWorkspace(scope),
    'permissions.setAuto': (input) => rules.setAuto(input),
    'permissions.setProtected': ({ enabled, extra, autoApproveWebFetch }) => rules.setProtected(enabled, extra, autoApproveWebFetch),
    'permissions.checkRule': ({ rule }) => checkRule(rule),
    'permissions.log': async ({ limit }) => ({ entries: await approvals.readLog(limit) }),
    'permissions.clearLog': () => approvals.clearLog(),

    'memory.list': (ref) => memory.list(ref as Parameters<MemoryService['list']>[0]),
    'memory.read': ({ ref, name }) => memory.read(ref as Parameters<MemoryService['read']>[0], name),
    'memory.write': ({ ref, ...input }) => memory.write(ref as Parameters<MemoryService['write']>[0], input),
    'memory.delete': ({ ref, name }) => memory.delete(ref as Parameters<MemoryService['delete']>[0], name),
    'memory.deleteMany': ({ ref, names }) => memory.deleteMany(ref as Parameters<MemoryService['deleteMany']>[0], names),
    'memory.search': ({ ref, query, limit }) => memory.search(ref as Parameters<MemoryService['search']>[0], query, limit),
    'memory.export': async ({ ref, format, save }) => {
      const { name, content } = await memory.exportText(ref as Parameters<MemoryService['list']>[0], format);
      return { path: save === false ? null : await saveText(name, content), content };
    },
    'memory.import.preview': ({ ref, input }) => memory.previewImport(ref as Parameters<MemoryService['list']>[0], input),
    'memory.import.commit': ({ ref, items, onConflict }) => memory.commitImport(ref as Parameters<MemoryService['list']>[0], items, onConflict),
    'memory.sync.status': () => memorySync.status(),
    'memory.sync.run': ({ serverId }) => memorySync.run(serverId),
    'memory.instructions.get': ({ env }) => memory.getInstructions(env as EnvSpec),
    'memory.instructions.set': ({ env, content }) => memory.setInstructions(env as EnvSpec, content),

    'skills.list': async ({ env }) => ({ skills: await skills.list(env as EnvSpec | undefined), globalDir: skills.globalDir }),
    'skills.read': ({ name, env }) => skills.read(name, env as EnvSpec | undefined),
    'skills.setEnabled': ({ name, enabled }) => skills.setEnabled(name, enabled),
    'skills.create': ({ name, description, template }) => skills.create(name, description, template),
    'skills.save': ({ name, raw }) => skills.save(name, raw),
    'skills.remove': ({ name }) => skills.remove(name),
    'skills.import': async ({ kind, path, overwrite }) => {
      const source = path ?? (await pick(kind === 'folder' ? 'folder' : 'file', { title: kind === 'folder' ? 'Choose a skill folder' : 'Choose a skill archive', extensions: ['zip'] }));
      if (!source) return { ok: false, name: null, dir: null, files: 0, bytes: 0, errors: [], warnings: [] };
      return kind === 'folder' ? skills.importFolder(source, overwrite) : skills.importZip(source, overwrite);
    },
    'skills.openFolder': async ({ name }) => (await electronShell.openPath(await skills.folderOf(name))) === '',

    'mcp.list': () => ({ servers: mcp.list() }),
    'mcp.save': async (input) => {
      // A stdio server is a program this computer runs: a new one, or a changed command, is confirmed natively.
      if (input.transport === 'stdio') {
        const before = mcp.list().find((m) => m.name === (input.originalName ?? input.name));
        const command = (input.command ?? '').trim();
        const same = before && before.transport === 'stdio' && before.command === command && JSON.stringify(before.args) === JSON.stringify(input.args) && (before.cwd ?? null) === (input.cwd ?? null);
        if (!same) {
          const line = [command, ...input.args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a)))].join(' ');
          const ok = await confirmNative({
            title: 'MCP server',
            message: `Run "${input.name}" as a program on this computer?`,
            detail: `Moon-Pie will start this command whenever the server is enabled, with your permissions:\n\n${line.slice(0, 1500)}${input.cwd ? `\n\nFolder: ${input.cwd}` : ''}\n\nOnly save it if you wrote it yourself or trust where it came from.`,
            confirm: 'Save and run',
          });
          if (!ok) throw new AppError('cancelled', 'Not saved: the command was not confirmed.');
        }
      }
      return mcp.save(input);
    },
    'mcp.remove': ({ name }) => mcp.remove(name),
    'mcp.setEnabled': ({ name, enabled }) => mcp.setEnabled(name, enabled),
    'mcp.reconnect': ({ name }) => mcp.reconnect(name),
    'mcp.setToolEnabled': ({ fullName, enabled }) => mcp.setToolEnabled(fullName, enabled),
    'mcp.logs': ({ name }) => ({ lines: mcp.logs(name) }),

    'computer.capabilities': () => computer.capabilities(),
    'computer.testScreenshot': () => computer.testScreenshot(),
    'computer.openPrivacySettings': async ({ pane }) => {
      if (process.platform !== 'darwin') return false;
      await electronShell.openExternal(pane === 'screen' ? MAC_SETTINGS_URL.screen : MAC_SETTINGS_URL.accessibility);
      return true;
    },

    'updates.check': () => updater.check(),
    'updates.install': (req) => updater.install(req?.force === true),
    'updates.download': () => updater.download(),
    'updates.openDownload': async () => {
      const url = updater.manualUrl();
      return url ? openExternal(url) : false;
    },
    'updates.test': (req) => updater.test(req?.url),
    'updates.previous': () => updater.previous(),
    'updates.rollback': ({ version }) => updater.rollback(version),
    'updates.openPrevious': async () => {
      const url = updater.previousUrl();
      return url ? openExternal(url) : false;
    },
    ...media.handlers(),
    ...studio.handlers(),
    ...models.handlers(),
    ...fileLinks.handlers(),
    ...voiceIo.handlers(),
    ...live.handlers(),
    ...envs.containers.handlers(),
    ...browsers.handlers(),
    ...hooks.handlers(),
    'hooks.set': async ({ scope, hooks: list }) => {
      // Hooks are commands this computer runs around agent actions: new or changed ones are confirmed natively.
      const added = await hooks.newCommands(scope, list);
      if (added.length > 0) {
        const ok = await confirmNative({
          title: 'Hooks',
          message: `Run ${added.length === 1 ? 'this command' : `these ${added.length} commands`} around agent actions?`,
          detail: `${added.map((c) => c.slice(0, 300)).join('\n').slice(0, 1500)}\n\nThey run with your permissions${scope === 'global' ? ' for every agent' : ` for agents in ${scope}`}. Only save commands you wrote yourself or trust.`,
          confirm: 'Save hooks',
        });
        if (!ok) throw new AppError('cancelled', 'Hooks not saved: the commands were not confirmed.');
      }
      return hooks.set(scope, list);
    },
    ...extras.handlers(),
    ...scheduleHandlers({
      local: () => schedules,
      emit,
      auth: (serverId) => serverAuth(serverId),
      followServerSession: async ({ serverId, sessionId, projectId, title }) => {
        const known = sessions.list().find((s) => s.remote?.serverId === serverId && s.remote.sessionId === sessionId);
        if (known) return known.id;
        const created = await sessions.createRemote({ serverId, projectId, projectName: projectId, sessionId, title, model: settings.value.defaults.model, permissionMode: 'auto' });
        return created.id;
      },
    }),
    ...webhookHandlers({ auth: (serverId) => serverAuth(serverId) }),
    ...trainingHandlers({
      auth: () => servers.auth(settings.value.activeServerId),
      saveTarget: async (name) => {
        if (e2eDir) return nodePath.join(e2eDir, name);
        const win = shell.window;
        const opts = { defaultPath: nodePath.join(app.getPath('downloads'), name) };
        const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
        return res.canceled || !res.filePath ? null : res.filePath;
      },
    }),
    ...avatarStudioHandlers({ auth: () => servers.auth(settings.value.activeServerId) }),
    ...serverProjectHandlers({
      auth: (serverId) => serverAuth(serverId),
      pickZip: () => pick('file', { title: 'Choose a zip to upload into the project', extensions: ['zip'] }),
      saveBytes,
      followed: (serverId, sessionId) => sessions.list().find((s) => s.remote?.serverId === serverId && s.remote.sessionId === sessionId)?.id ?? null,
      follow: async (input) => sessions.list().find((s) => s.remote?.serverId === input.serverId && s.remote.sessionId === input.sessionId) ?? sessions.createRemote(input),
      forget: (appSessionId) => sessions.delete(appSessionId),
    }),
    'servers.setUpdateUrl': ({ id, url }) => {
      const saved = servers.setUpdateUrl(id, url);
      emit({ type: 'update.status', status: updater.current() });
      return saved;
    },
  };

  /**
   * Remember what the server said about its models (context size, vision). The context size is kept up to date in
   * `serverContextWindow` (the server's per-slot context changes when the owner reconfigures a model); a value set by
   * hand (`contextWindow`) still wins. Vision is noted once, unless the user set it.
   */
  function noteModels(models: { id: string; vision: boolean | null; contextWindow: number | null }[]): void {
    const cur = settings.value.models;
    const changes = models.filter((m) => serverContextChanged(cur[m.id], m.contextWindow) || (m.vision !== null && cur[m.id]?.vision === undefined));
    if (changes.length === 0) return;
    settings.update((s) => {
      for (const m of changes) {
        const prefs = (s.models[m.id] ??= {});
        if (serverContextChanged(prefs, m.contextWindow)) noteServerContext(prefs, m.contextWindow!);
        if (m.vision !== null && prefs.vision === undefined) prefs.vision = m.vision;
      }
    });
  }

  /* ---------------------------------------------------------------- window */

  hardenSession();
  serveApp(nodePath.resolve(here, '../renderer'));
  registerIpc(handlers, shell.isTrustedSender, (m) => log('warn', m));
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
  app.on('second-instance', (_event, argv) => {
    const link = deepLinkFromArgv(argv);
    shell.show();
    receiveDeepLink(link);
  });
  deliverServer = (server) => {
    shell.show();
    emit({ type: 'connect.link', server });
  };
  // macOS: clicking the Dock icon with no window open brings one back.
  app.on('activate', () => {
    if (shell.window && !shell.window.isDestroyed()) shell.show();
    else void shell.createWindow();
  });
  // The tray first: a start at login with "start hidden" only keeps the window hidden when there is a tray to open it.
  shell.createTray();
  await shell.createWindow({ hidden: settings.value.desktop.startHidden && DesktopExtras.startedHidden(process.argv) });
  extras.start();
  deliverNew = (link) => void extras?.handleNewLink(link);
  if (pendingNew) {
    const link = pendingNew;
    pendingNew = null;
    // Give the page a moment to start listening before the link's session is shown.
    setTimeout(() => deliverNew?.(link), 1500);
  }
  // Missed runs (the app was closed) are handled per policy here, then the timer sleeps until the next one.
  schedules.start();
  computer.registerPanicHotkey();
  void computer.detect();
  void mcp.start();
  // First check a few seconds after the window is up, then every six hours; never blocks the start.
  updater.start();
  // Global memory sync: now and every 15 minutes, only when "Sync automatically" is on.
  memorySync.startAuto();
  serverAlerts.sync();
  log('info', `started ${app.getVersion()} on ${process.platform}/${process.arch}, electron ${process.versions.electron}, secrets: ${secrets.status().backend}`);

  /* ------------------------------------------------------------------ quit */

  let closing = false;
  // macOS keeps an app running in the Dock after its last window closes (Cmd+Q quits); elsewhere closing quits.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  /** Everything the app does before it goes: stop agents, save state, close windows. Runs once. */
  let cleaning: Promise<void> | null = null;
  function cleanUp(): Promise<void> {
    closing = true;
    shell.setQuitting();
    updater.stop();
    memorySync.stop();
    serverAlerts.stop();
    cleaning ??= (async () => {
      const shutdown = Promise.all([schedules.stop().catch((err) => log('error', 'schedules: stop', err)), sessions.dispose(), studio.dispose(), endingIncognito, fleets.dispose(), Promise.resolve(media.dispose()), settings.flush(), shell.flushState()])
        .then(() => Promise.all([mcp.close(), envs.dispose(), incognitoArea.dispose()]))
        .catch((err) => log('error', 'shutdown', err));
      // Never hang on quit: give clean-up a few seconds, then leave.
      await Promise.race([shutdown, new Promise((r) => setTimeout(r, 4000))]);
      extras?.dispose();
      computer.dispose();
      browsers.dispose();
      shell.destroy();
    })();
    return cleaning;
  }
  let signalled = false;
  app.on('before-quit', (event) => {
    // Already cleaned up (a second quit, or the updater restarting into a new version): let the quit go on.
    if (closing) {
      shell.setQuitting();
      return;
    }
    // Quitting discards incognito sessions: ask first (not when the system asked the app to stop).
    if (!signalled && !confirmIncognitoEnd(shell.window ?? null, 'quit Moon-Pie')) {
      event.preventDefault();
      return;
    }
    shell.setQuitting();
    event.preventDefault();
    models.pauseAll();
    void cleanUp().finally(() => {
      // A downloaded update is installed now ("on next launch"); the updater then finishes the quit itself.
      if (updater.finishOnQuit()) setTimeout(() => app.exit(0), 15_000).unref();
      else app.exit(0);
    });
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      signalled = true;
      app.quit();
    });
  process.on('uncaughtException', (err) => log('error', 'uncaught exception', err));
  process.on('unhandledRejection', (err) => log('error', 'unhandled rejection', err instanceof Error ? err : new Error(String(err))));
}

import { themeMode, windowBackground } from '../shared/appearance.js';

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** The parts of settings that an agent is built from. */
function agentSignature(s: import('../shared/types.js').Settings): string {
  return JSON.stringify([s.defaults.contextWindow, s.defaults.maxTurns, s.sampling, s.models, s.instructions, s.tools, s.shell, s.memory, s.skills, s.mcp.disabledTools, s.permissions, s.agentTuning, s.computer.maxWidth, s.computer.maxHeight, s.computer.confirmInAsk, s.notifications.chats, s.browser.autoSubmit]);
}
