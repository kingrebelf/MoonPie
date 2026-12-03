/**
 * Automatic updates (electron-updater). On by default: a check a few seconds after start-up and every six hours.
 *
 * Feeds, in the order the "Updates" setting picks (`src/shared/updates.ts`):
 *   1. the connected server: `<server>/downloads/` (generic provider; the server's installer publishes the
 *      release files there with their latest*.yml), or the address set in Settings;
 *   2. GitHub Releases of the repository the app was built from (github provider; public repositories only, the app
 *      never carries a token).
 * A feed that answers 404 or cannot be reached is skipped and the next one tried.
 *
 * What happens with a new version depends on how the app was installed: the Windows installer (NSIS), an AppImage
 * and a signed Mac app download it in the background and install it on restart (never while it would interrupt an
 * agent without asking) or when the app quits. The portable Windows exe, .deb/.rpm installs and unsigned Mac apps
 * cannot replace themselves: they say a new version is out and offer the right file (and, for a .deb, the apt line).
 *
 * "Reinstall the previous version" (src/shared/rollback.ts): `previous()` finds the version before this one on the
 * feeds; `rollback()` downloads it with `allowDowngrade` (only for that one explicit, confirmed request) and it
 * installs on restart. The version left behind is then held back from automatic updates (`updates.skipVersion`).
 *
 * Signed feeds (SEC-16, src/main/feed-signature.ts): when the build carries an update key, an update (and a rollback)
 * is downloaded only after its latest*.yml.sig checks out and electron-updater's version and checksums match the
 * signed feed; otherwise the status is an error and nothing is downloaded, not even by a click. Without a key the
 * server feed is trusted only as far as its own sha512, so an update from it is never downloaded or installed
 * without a click (GitHub releases still update by themselves).
 */
import { app } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import nodePath from 'node:path';
import type { PreviousVersion, UpdateStatus } from '../shared/types.js';
import { findPrevious, isHeld, rollbackManual, rollbackMode, rollbackUnsupportedReason, versionFeedUrl, versionFileUrl } from '../shared/rollback.js';
import {
  capability,
  checkFeeds,
  derivedFeedUrl,
  isDerivedFeed,
  NO_FEED,
  describeFeedError,
  compareVersions,
  downloadUrl,
  feedAllowsAutoUpdate,
  feedLabel,
  firstWorking,
  installKind,
  latestYmlName,
  parseGitHubRepo,
  parseLatestYml,
  releaseNotesText,
  serverFeedProblem,
  UPDATE_FIRST_CHECK_MS,
  UPDATE_INTERVAL_MS,
  updateSources,
  type Capability,
  type Feed,
  type InstallProbe,
} from '../shared/updates.js';
import { BUILD_INFO } from './build-info.js';
import { parseUpdateKeys, verifyOfferedUpdate, type FetchFeedText } from './feed-signature.js';
import type { AppContext } from './context.js';
import type { Servers } from './servers.js';

type AppUpdater = import('electron-updater').AppUpdater;
type UpdateCheckResult = import('electron-updater').UpdateCheckResult;

export interface UpdaterHooks {
  /** Agents running now (sessions and fleets). */
  runningAgents(): number;
  /** Stop agents, save state, close windows: everything the app does before it quits. */
  prepareQuit(): Promise<void>;
}

export class Updater {
  private status: UpdateStatus = { state: 'idle', url: null };
  private updater: AppUpdater | null = null;
  private feed: Feed | null = null;
  private version: string | null = null;
  private checking: Promise<UpdateStatus> | null = null;
  private timers: NodeJS.Timeout[] = [];
  private installing = false;
  /** The last "previous version" lookup, so a rollback installs only what the window was shown. */
  private previousFound: { version: string; feed: Feed } | null = null;
  /** The download in progress (or done) is a rollback. */
  private downgrading = false;
  readonly cap: Capability;
  /** Public keys of the update feeds (empty: this build does not verify feeds). */
  private readonly keys: ReturnType<typeof parseUpdateKeys>;
  /** The available update was checked against a signed feed. */
  private verified = false;
  private readonly fetchFeed: FetchFeedText;

  constructor(
    private readonly ctx: AppContext,
    private readonly servers: Servers,
    private readonly hooks: UpdaterHooks,
    options: { updatePublicKey?: string; fetchText?: FetchFeedText } = {},
  ) {
    this.cap = capability(installKind(this.probe()), app.getVersion(), process.arch);
    this.keys = parseUpdateKeys(options.updatePublicKey ?? BUILD_INFO.updatePublicKey);
    this.fetchFeed =
      options.fetchText ??
      (async (url) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'follow' });
        return { status: res.status, text: (await res.text()).slice(0, 200_000) };
      });
  }

  /** The latest*.yml of `version` on `feed` (its signature is that address plus `.sig`). */
  private signedYmlUrl(feed: Feed, version: string, rollback = false): string {
    const name = latestYmlName(process.platform, process.arch);
    if (rollback || feed.kind === 'github') return `${versionFeedUrl(feed, version)}${name}`;
    return `${feed.url.replace(/\/+$/, '')}/${name}`;
  }

  private probe(): InstallProbe {
    let packageType: string | null = null;
    try {
      const file = nodePath.join(process.resourcesPath ?? '', 'package-type');
      if (process.resourcesPath && existsSync(file)) packageType = readFileSync(file, 'utf8').trim();
    } catch {
      /* not a Linux package */
    }
    return { platform: process.platform, arch: process.arch, packaged: app.isPackaged, appImage: process.env.APPIMAGE, portableFile: process.env.PORTABLE_EXECUTABLE_FILE, packageType, signed: BUILD_INFO.signed };
  }

  feeds(): Feed[] {
    const u = this.ctx.settings.value.updates;
    const server = this.servers.get(null);
    return updateSources(u.source, { serverUrl: server?.url ?? null, customUrl: server?.updateUrl ?? null, github: parseGitHubRepo(BUILD_INFO.githubRepo) });
  }

  current(): UpdateStatus {
    const feeds = this.feeds();
    const base = { kind: this.cap.kind, selfUpdate: this.cap.selfUpdate };
    if (this.ctx.settings.value.updates.source === 'off') return { ...base, state: 'disabled', url: null };
    return { ...this.status, ...base, url: this.feed ? feedLabel(this.feed) : feeds[0] ? feedLabel(feeds[0]) : null };
  }

  private set(next: Partial<UpdateStatus> & { state: UpdateStatus['state'] }): void {
    this.status = { ...this.status, ...next };
    if (next.state !== 'downloading') delete this.status.percent;
    this.ctx.emit({ type: 'update.status', status: this.current() });
  }

  /** Check after start-up (once the window is up) and every six hours. Never blocks the start. */
  start(): void {
    // Development builds cannot update; tests and the packaged smoke test switch the automatic checks off.
    if (!app.isPackaged || process.env.MOONPIE_DESKTOP_NO_UPDATE_CHECK === '1') return;
    const tick = () => void this.check().catch(() => {});
    this.timers.push(setTimeout(tick, UPDATE_FIRST_CHECK_MS));
    this.timers.push(setInterval(tick, UPDATE_INTERVAL_MS));
    for (const t of this.timers) t.unref?.();
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  private async ensure(): Promise<AppUpdater> {
    if (this.updater) return this.updater;
    const mod = await import('electron-updater');
    const autoUpdater = (mod.autoUpdater ?? (mod as unknown as { default: typeof mod }).default.autoUpdater) as AppUpdater;
    autoUpdater.autoDownload = false;
    // Installing on quit is done by `finishOnQuit`, after the app has saved its state.
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.logger = {
      info: (m: unknown) => this.ctx.log('info', `updater: ${String(m)}`),
      warn: (m: unknown) => this.ctx.log('warn', `updater: ${String(m)}`),
      error: (m: unknown) => this.ctx.log('error', `updater: ${String(m).split('\n')[0]}`),
      debug: () => {},
    };
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (info) => {
      this.ctx.log('info', `updater: ${info.version} downloaded and ready to install`);
      this.set({ state: 'downloaded', version: info.version, notes: releaseNotesText(info.releaseNotes), downgrade: this.downgrading });
    });
    this.updater = autoUpdater;
    return autoUpdater;
  }

  /** Look for a new version. Concurrent calls share one check. */
  check(): Promise<UpdateStatus> {
    this.checking ??= this.doCheck().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async doCheck(): Promise<UpdateStatus> {
    const u = this.ctx.settings.value.updates;
    if (u.source === 'off') return this.current();
    if (this.status.state === 'downloading' || this.status.state === 'downloaded') return this.current();
    // A rollback is checking its own feed: a timed check must not swap the feed under it.
    if (this.downgrading) return this.current();
    if (!app.isPackaged) {
      this.set({ state: 'error', error: 'Updates only work in the installed app, not in a development build.' });
      return this.current();
    }
    // The server's address is checked like a typed one (plain http only on this computer and the local network);
    // updateSources leaves a refused one out, and this says why.
    const server = this.servers.get(null);
    const refused = server && u.source !== 'github' ? serverFeedProblem({ serverUrl: server.url, customUrl: server.updateUrl ?? null }) : null;
    const feeds = this.feeds();
    if (feeds.length === 0) {
      if (refused) {
        this.set({ state: 'error', error: `The server's update address is not used: ${refused}` });
        return this.current();
      }
      this.set({ state: 'error', error: u.source === 'github' ? 'This build does not know its GitHub repository.' : 'No server is set up yet, so there is no update address.' });
      return this.current();
    }
    if (refused) this.ctx.log('warn', `updater: the server's update address is not used: ${refused}`);
    this.set({ state: 'checking', error: undefined, held: false, downgrade: false });
    // An install that cannot replace itself only needs to know the newest version: read the feed directly.
    if (!this.cap.selfUpdate) return this.checkManually(feeds);
    const updater = await this.ensure();
    updater.allowPrerelease = u.channel === 'prerelease';
    updater.allowDowngrade = false;
    const found = await firstWorking<UpdateCheckResult>(feeds, async (feed) => {
      updater.setFeedURL(feed.kind === 'server' ? { provider: 'generic', url: feed.url } : { provider: 'github', owner: feed.owner, repo: feed.repo, private: false, releaseType: u.channel === 'prerelease' ? 'prerelease' : 'release' });
      this.ctx.log('info', `updater: checking ${feedLabel(feed)}`);
      const result = await updater.checkForUpdates();
      if (!result) throw new Error('the updater gave no answer');
      return result;
    });
    const skipped = found.skipped.map((s) => ({ feed: feedLabel(s.feed), error: s.error }));
    for (const s of skipped) this.ctx.log('info', `updater: skipped ${s.feed}: ${s.error}`);
    if (!found.feed) {
      if (skipped.length > 0 && skipped.every((s) => s.error === NO_FEED)) this.set({ state: 'no-feed', error: NO_FEED, skipped, checkedAt: Date.now() });
      else this.set({ state: 'error', error: skipped.length ? `No update feed answered. ${skipped.map((s) => `${s.feed}: ${s.error}`).join('; ')}` : 'No update feed answered.', skipped, checkedAt: Date.now() });
      return this.current();
    }
    this.feed = found.feed;
    const info = found.result.updateInfo;
    // Only newer versions here: a rollback is its own, explicit request (`rollback`).
    const newer = (found.result.isUpdateAvailable ?? info.version !== app.getVersion()) && compareVersions(info.version, app.getVersion()) > 0;
    if (!newer) {
      this.set({ state: 'not-available', version: info.version, skipped, checkedAt: Date.now(), manual: null, notes: null });
      return this.current();
    }
    this.version = info.version;
    this.verified = false;
    if (this.keys.length > 0) {
      const verdict = await verifyOfferedUpdate(this.signedYmlUrl(found.feed, info.version), info, this.keys, this.fetchFeed);
      if (!verdict.ok) {
        this.ctx.log('warn', `updater: ${info.version} from ${feedLabel(found.feed)} is not installed: ${verdict.reason}`);
        this.set({ state: 'error', version: info.version, error: `Moon-Pie ${info.version} was found but not downloaded: ${verdict.reason}.`, skipped, checkedAt: Date.now() });
        return this.current();
      }
      this.verified = true;
      this.ctx.log('info', `updater: ${info.version} matches its signed feed`);
    }
    const notes = releaseNotesText(info.releaseNotes);
    const manual = this.cap.manual ? { ...capability(this.cap.kind, info.version, process.arch).manual!, url: '' } : null;
    if (manual) manual.url = downloadUrl(found.feed, info.version, manual.file);
    this.ctx.log('info', `updater: ${info.version} is available from ${feedLabel(found.feed)}${this.cap.selfUpdate ? '' : ` (this ${this.cap.kind} install cannot update itself)`}`);
    const held = isHeld(info.version, u.skipVersion);
    if (held) this.ctx.log('info', `updater: ${info.version} is held back (you went back from it); it is not downloaded automatically`);
    this.set({ state: 'available', version: info.version, notes, manual, skipped, checkedAt: Date.now(), held });
    // A plain-http feed (only allowed on this computer and the local network) never downloads by itself: the
    // person clicks Download, and later Restart now (no install on quit either, see finishOnQuit).
    const auto = this.unattendedAllowed(found.feed);
    if (!auto) this.ctx.log('info', `updater: ${feedLabel(found.feed)} is ${feedAllowsAutoUpdate(found.feed) ? 'not signed' : 'plain http'}: not downloading in the background`);
    if (this.cap.selfUpdate && u.autoDownload && !held && auto) void this.download();
    return this.current();
  }

  /** For the portable exe, .deb, .rpm and an unsigned Mac app: read latest*.yml, offer the right file. */
  private async checkManually(feeds: Feed[]): Promise<UpdateStatus> {
    const fetchText = async (url: string) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'follow' });
      return { status: res.status, text: (await res.text()).slice(0, 200_000) };
    };
    const result = await checkFeeds(feeds, process.platform, app.getVersion(), fetchText, process.arch);
    const skipped = result.skipped.map((s) => ({ feed: feedLabel(s.feed), error: s.error }));
    for (const s of skipped) this.ctx.log('info', `updater: skipped ${s.feed}: ${s.error}`);
    if (!result.found) {
      this.set({ state: result.noFeed ? 'no-feed' : 'error', error: result.message, skipped, checkedAt: Date.now() });
      return this.current();
    }
    this.feed = result.feed;
    if (!result.newer) {
      this.set({ state: 'not-available', version: result.version, skipped, checkedAt: Date.now(), manual: null, notes: null });
      return this.current();
    }
    this.version = result.version;
    const manual = { ...capability(this.cap.kind, result.version, process.arch).manual!, url: '' };
    manual.url = downloadUrl(result.feed, result.version, manual.file);
    this.ctx.log('info', `updater: ${result.version} is available from ${feedLabel(result.feed)} (this ${this.cap.kind} install cannot update itself: ${manual.url})`);
    this.set({ state: 'available', version: result.version, notes: null, manual, skipped, checkedAt: Date.now(), held: isHeld(result.version, this.ctx.settings.value.updates.skipVersion) });
    return this.current();
  }

  /**
   * May an update from this feed download in the background and install on quit, without a click? Not over plain
   * http, and not from an unsigned server feed (anyone who can publish there, or who controls the server, would
   * choose the program every follower runs). A feed checked against its signature, and GitHub releases, may.
   */
  private unattendedAllowed(feed: Feed | null): boolean {
    if (!feedAllowsAutoUpdate(feed)) return false;
    return this.verified || feed?.kind === 'github';
  }

  /** Download the available update in the background. */
  async download(): Promise<UpdateStatus> {
    if (this.status.state !== 'available' || !this.cap.selfUpdate || !this.updater) return this.current();
    // With a key, only an update that passed the signature check is ever downloaded.
    if (this.keys.length > 0 && !this.verified) return this.current();
    this.set({ state: 'downloading', percent: 0 });
    try {
      await this.updater.downloadUpdate();
    } catch (err) {
      this.set({ state: 'error', error: (err as Error).message.split('\n')[0]!.slice(0, 300) });
    }
    return this.current();
  }

  /** "Restart now". With agents running it does nothing unless `force` (the window asks first). */
  async install(force = false): Promise<{ ok: boolean; running: number }> {
    const running = this.hooks.runningAgents();
    if (this.status.state === 'available' && this.cap.selfUpdate) {
      void this.download();
      return { ok: false, running };
    }
    if (this.status.state !== 'downloaded' || !this.updater) return { ok: false, running };
    if (running > 0 && !force) return { ok: false, running };
    this.installing = true;
    this.ctx.log('info', `updater: restarting into ${this.status.version}`);
    await this.hooks.prepareQuit();
    this.updater.quitAndInstall(false, true);
    return { ok: true, running };
  }

  /**
   * Settings → Updates → "Test": fetch this system's latest*.yml from the server's update address (or the address
   * being typed) and report the version it offers.
   */
  async test(url?: string): Promise<{ ok: boolean; url: string; version: string | null; files: string[]; error: string | null }> {
    const server = this.servers.get(null);
    const custom = server?.updateUrl && !isDerivedFeed(server.updateUrl, server.url) ? server.updateUrl : null;
    const base = url ?? custom ?? (server ? derivedFeedUrl(server.url) : null);
    if (!base) return { ok: false, url: '', version: null, files: [], error: 'No server is set up yet.' };
    const target = `${base.replace(/\/+$/, '')}/${latestYmlName(process.platform, process.arch)}`;
    try {
      const res = await fetch(target, { signal: AbortSignal.timeout(10_000), redirect: 'follow' });
      if (!res.ok) return { ok: false, url: target, version: null, files: [], error: res.status === 404 ? NO_FEED : `HTTP ${res.status}` };
      const parsed = parseLatestYml((await res.text()).slice(0, 200_000));
      if (!parsed) return { ok: false, url: target, version: null, files: [], error: 'The file is not an update feed.' };
      return { ok: true, url: target, version: parsed.version, files: parsed.files, error: null };
    } catch (err) {
      return { ok: false, url: target, version: null, files: [], error: describeFeedError(err) };
    }
  }

  /**
   * Settings → Updates → "Reinstall the previous version": find the newest version below this one that has the file
   * this install needs. Downloads nothing.
   */
  async previous(): Promise<PreviousVersion> {
    const current = app.getVersion();
    const mode = rollbackMode(this.cap.kind);
    const base: PreviousVersion = { current, version: null, mode, feed: null, manual: null, error: null, checkedAt: Date.now() };
    this.previousFound = null;
    if (mode === 'unsupported') return { ...base, error: rollbackUnsupportedReason(this.cap.kind) };
    const u = this.ctx.settings.value.updates;
    const fetchText = async (url: string) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'follow', headers: { accept: 'application/json' } });
      return { status: res.status, text: (await res.text()).slice(0, 2_000_000) };
    };
    const found = await findPrevious(this.feeds(), { current, prerelease: u.channel === 'prerelease', kind: this.cap.kind, arch: process.arch }, fetchText);
    for (const s of found.skipped) this.ctx.log('info', `updater: previous version: skipped ${feedLabel(s.feed)}: ${s.error}`);
    if (!found.found) return { ...base, error: found.message };
    this.previousFound = { version: found.version, feed: found.feed };
    this.ctx.log('info', `updater: previous version ${found.version} found at ${feedLabel(found.feed)}`);
    let manual: PreviousVersion['manual'] = null;
    if (mode === 'manual') {
      const m = rollbackManual(this.cap.kind, found.version, process.arch);
      if (m) manual = { ...m, url: versionFileUrl(found.feed, found.version, m.file) };
    }
    return { ...base, version: found.version, feed: feedLabel(found.feed), manual };
  }

  /** The previous version's file, for an install that cannot reinstall itself. */
  previousUrl(): string | null {
    const prev = this.previousFound;
    if (!prev || rollbackMode(this.cap.kind) !== 'manual') return null;
    const m = rollbackManual(this.cap.kind, prev.version, process.arch);
    return m ? versionFileUrl(prev.feed, prev.version, m.file) : null;
  }

  /**
   * Go back to `version`, the one `previous()` found (the window asked first). Downloads it from that version's own
   * feed with `allowDowngrade` on for this request only; it installs on restart ("Restart now" or quitting).
   */
  async rollback(version: string): Promise<UpdateStatus> {
    if (rollbackMode(this.cap.kind) !== 'install' || !this.cap.selfUpdate) throw new Error('This copy of the app cannot reinstall itself: download the older file instead.');
    if (!app.isPackaged) throw new Error('Going back only works in the installed app, not in a development build.');
    if (this.downgrading) throw new Error('Already going back to an older version. Restart to finish it.');
    if (this.status.state === 'downloading' || this.checking) throw new Error('An update is being checked or downloaded. Try again when it is done.');
    // Claim the updater before the first await: a timed check (or a second click) must not start in between.
    this.downgrading = true;
    let prev: { version: string; feed: Feed } | null;
    let updater: AppUpdater;
    try {
      if (this.previousFound?.version !== version) await this.previous();
      prev = this.previousFound;
      if (!prev || prev.version !== version) throw new Error(`Version ${version} is not the previous version on the update feeds (any more). Look again.`);
      updater = await this.ensure();
    } catch (err) {
      this.downgrading = false;
      throw err;
    }
    const current = app.getVersion();
    const url = versionFeedUrl(prev.feed, version);
    this.set({ state: 'checking', error: undefined, held: false, downgrade: true, notes: null, manual: null });
    try {
      updater.allowPrerelease = true;
      updater.allowDowngrade = true;
      updater.setFeedURL({ provider: 'generic', url });
      this.ctx.log('info', `updater: going back from ${current} to ${version} (${url})`);
      const result = await updater.checkForUpdates();
      const offered = result?.updateInfo.version;
      if (!result || offered !== version || result.isUpdateAvailable === false) throw new Error(`The feed for ${version} offered ${offered ?? 'nothing'}.`);
      // Going back is an explicit request, but with a key it still installs only what the signed feed of that version says.
      if (this.keys.length > 0) {
        const verdict = await verifyOfferedUpdate(this.signedYmlUrl(prev.feed, version, true), result.updateInfo, this.keys, this.fetchFeed);
        if (!verdict.ok) throw new Error(verdict.missing ? `${verdict.reason}; download the older file by hand if you trust it` : verdict.reason);
      }
      this.feed = prev.feed;
      this.version = version;
      this.set({ state: 'downloading', percent: 0, version });
      await updater.downloadUpdate();
      // Keep automatic updates from bringing the version we left straight back.
      this.ctx.settings.update((d) => {
        d.updates.skipVersion = current;
      });
      if (this.status.state !== 'downloaded') this.set({ state: 'downloaded', version, downgrade: true });
    } catch (err) {
      this.downgrading = false;
      this.set({ state: 'error', error: `Could not go back to ${version}: ${describeFeedError(err)}`, downgrade: false });
    } finally {
      updater.allowDowngrade = false;
    }
    return this.current();
  }

  /** The download page or file for an install that cannot update itself. */
  manualUrl(): string | null {
    return this.status.manual?.url ?? null;
  }

  /**
   * Called on quit, after the app has saved its state: installs a downloaded update ("on next launch"). Returns
   * true when the updater takes over the quit.
   */
  finishOnQuit(): boolean {
    if (this.installing || this.status.state !== 'downloaded' || !this.updater || !this.cap.selfUpdate) return false;
    // From a plain-http or unsigned server feed an update installs only by the explicit "Restart now". A rollback
    // was asked for explicitly (and checked like an update when the build has a key).
    if (!feedAllowsAutoUpdate(this.feed) || (!this.downgrading && !this.unattendedAllowed(this.feed))) {
      this.ctx.log('info', `updater: ${this.status.version} came from a plain-http or unsigned feed: not installing on quit (use Restart now)`);
      return false;
    }
    this.installing = true;
    this.ctx.log('info', `updater: installing ${this.status.version} on quit`);
    try {
      this.updater.quitAndInstall(true, false);
      return true;
    } catch (err) {
      this.ctx.log('error', 'updater: install on quit failed', err as Error);
      return false;
    }
  }
}
