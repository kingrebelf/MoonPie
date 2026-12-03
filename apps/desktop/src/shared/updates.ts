/**
 * Update policy, kept pure (no Electron, no Node) so it can be unit-tested:
 *
 *   installKind      how this copy of the app was installed (NSIS, portable, AppImage, deb, rpm, signed/unsigned Mac)
 *   capability       whether that kind can replace itself, and if not, which file to offer instead
 *   updateSources    the feeds to try, in order, for the chosen source setting
 *   firstWorking     try the feeds in order, falling back when one is missing (404) or unreachable
 *   downloadUrl      where the person downloads a file by hand (the server's /downloads/, or the GitHub Release)
 */

export type UpdateSource = 'auto' | 'server' | 'github' | 'off';
export type UpdateChannel = 'stable' | 'prerelease';

export type InstallKind = 'nsis' | 'portable' | 'appimage' | 'deb' | 'rpm' | 'mac-signed' | 'mac-unsigned' | 'dev' | 'other';

export interface InstallProbe {
  platform: string;
  arch: string;
  packaged: boolean;
  /** `process.env.APPIMAGE`: set by the AppImage runtime. */
  appImage?: string | undefined;
  /** `process.env.PORTABLE_EXECUTABLE_FILE`: set by electron-builder's portable launcher. */
  portableFile?: string | undefined;
  /** Contents of `<resources>/package-type` (`deb`, `rpm`, ...), written by electron-builder into Linux packages. */
  packageType?: string | null;
  /** macOS: the build was signed with a Developer ID certificate (build-time flag MOONPIE_SIGNED). */
  signed?: boolean;
}

export function installKind(p: InstallProbe): InstallKind {
  if (!p.packaged) return 'dev';
  if (p.platform === 'win32') return p.portableFile ? 'portable' : 'nsis';
  if (p.platform === 'darwin') return p.signed ? 'mac-signed' : 'mac-unsigned';
  if (p.platform === 'linux') {
    if (p.appImage) return 'appimage';
    const type = (p.packageType ?? '').trim();
    if (type === 'deb') return 'deb';
    if (type === 'rpm') return 'rpm';
    return 'other';
  }
  return 'other';
}

export interface Capability {
  kind: InstallKind;
  /** The app can download the update and install it itself. */
  selfUpdate: boolean;
  /** When it cannot: the file to offer for this version, and how to install it. */
  manual: { file: string; instruction: string; command: string | null } | null;
  /** One line for Settings. */
  summary: string;
}

/**
 * Artifact names, as in electron-builder.config.cjs. Windows and Linux are built for x86-64 and ARM64; the .deb and
 * .rpm keep their distributions' arch words (amd64 / arm64, x86_64 / aarch64).
 */
export function artifactFor(kind: InstallKind, version: string, arch: string): string | null {
  const arm = arch === 'arm64';
  const mac = arm ? 'arm64' : 'x64';
  const cpu = arm ? 'arm64' : 'x64';
  switch (kind) {
    case 'nsis':
      return `Moon-Pie-${version}-win-${cpu}-setup.exe`;
    case 'portable':
      return `Moon-Pie-${version}-win-${cpu}-portable.exe`;
    case 'appimage':
    case 'other':
      return `Moon-Pie-${version}-linux-${cpu}.AppImage`;
    case 'deb':
      return `Moon-Pie-${version}-linux-${arm ? 'arm64' : 'amd64'}.deb`;
    case 'rpm':
      return `Moon-Pie-${version}-linux-${arm ? 'aarch64' : 'x86_64'}.rpm`;
    case 'mac-signed':
    case 'mac-unsigned':
      return `Moon-Pie-${version}-mac-${mac}.dmg`;
    default:
      return null;
  }
}

export function capability(kind: InstallKind, version: string, arch: string): Capability {
  const file = artifactFor(kind, version, arch);
  switch (kind) {
    case 'nsis':
      return { kind, selfUpdate: true, manual: null, summary: 'Installed with the Windows installer: updates download and install themselves.' };
    case 'appimage':
      return { kind, selfUpdate: true, manual: null, summary: 'AppImage: updates download and replace the AppImage file.' };
    case 'mac-signed':
      return { kind, selfUpdate: true, manual: null, summary: 'Signed Mac app: updates download and install themselves.' };
    case 'portable':
      return { kind, selfUpdate: false, manual: { file: file!, instruction: 'The portable app cannot replace itself. Download the new file and use it instead of this one.', command: null }, summary: 'Portable Windows app: you are told about updates and download them yourself.' };
    case 'deb':
      return { kind, selfUpdate: false, manual: { file: file!, instruction: 'Installed from a .deb package: download it, then install it with apt.', command: `sudo apt install ./${file}` }, summary: 'Debian package: you are told about updates and install the new .deb with apt.' };
    case 'rpm':
      return { kind, selfUpdate: false, manual: { file: file!, instruction: 'Installed from an .rpm package: download it, then install it with dnf.', command: `sudo dnf install ./${file}` }, summary: 'RPM package: you are told about updates and install the new .rpm yourself.' };
    case 'mac-unsigned':
      return { kind, selfUpdate: false, manual: { file: file!, instruction: 'macOS installs updates by itself only for signed apps. Download the disk image and drag Moon-Pie to Applications again.', command: null }, summary: 'Unsigned Mac app: you are told about updates and install the new disk image yourself.' };
    case 'other':
      return { kind, selfUpdate: false, manual: file ? { file, instruction: 'Download the new version.', command: null } : null, summary: 'You are told about updates and download them yourself.' };
    default:
      return { kind, selfUpdate: false, manual: null, summary: 'Development build: updates only work in the installed app.' };
  }
}

export interface GitHubRepo {
  owner: string;
  repo: string;
}

/** `owner/repo`, `https://github.com/owner/repo(.git)` or `git@github.com:owner/repo.git`. */
export function parseGitHubRepo(input: string | null | undefined): GitHubRepo | null {
  if (!input) return null;
  const m = /^(?:(?:git\+)?https?:\/\/github\.com\/|git@github\.com:|github:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(input.trim());
  if (!m || m[1] === '.' || m[2] === '.') return null;
  return { owner: m[1]!, repo: m[2]! };
}

export type Feed = { kind: 'server'; url: string } | { kind: 'github'; owner: string; repo: string };

/**
 * The update address that goes with a server: `<server base URL>/downloads/`. That is where the server publishes the
 * files of `web.downloads_dir` (`GET /downloads/<name>`), the installers and their `latest*.yml` side by side, so the
 * feed and the download links are one path. (Servers also answer `/downloads/desktop/<name>`, the address older
 * builds of the app derived; both serve the same folder.)
 */
export function derivedFeedUrl(serverUrl: string): string {
  return `${serverUrl.trim().replace(/\/+$/, '')}/downloads/`;
}

/** Addresses that are only the server's own feed: `<server>/downloads` and the older `<server>/downloads/desktop`. */
export function isDerivedFeed(url: string, serverUrl: string): boolean {
  const base = serverUrl.trim().replace(/\/+$/, '');
  return sameFeed(url, `${base}/downloads`) || sameFeed(url, `${base}/downloads/desktop`);
}

/** Feed URLs compare without their trailing slash. */
export const sameFeed = (a: string, b: string): boolean => a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');

/** Hosts on this computer or the local network, where plain http is acceptable. */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((x) => Number(x) > 255)) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Check a custom update address: https anywhere, http only for this computer and the local network (127/8, ::1,
 * localhost, 10/8, 172.16/12, 192.168/16, *.local). No user name or password, no query. Returns an error or null.
 */
export function checkUpdateUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return 'Enter an address.';
  if (raw.length > 1000) return 'That address is too long.';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'That is not a web address.';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'Use an https:// address.';
  if (u.username || u.password) return 'Leave the user name and password out of the address.';
  if (u.search || u.hash) return 'Leave out ? and # parts.';
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) return 'Plain http is only allowed for this computer and the local network; use https://.';
  return null;
}

/**
 * The feeds to try. The server feed follows the active server profile: its custom update address when the person
 * ticked "Use a custom update address", otherwise `<server>/downloads/`, where the server's installer
 * publishes the release files with their `latest*.yml`.
 */
export function updateSources(source: UpdateSource, opts: { serverUrl: string | null; customUrl: string | null; github: GitHubRepo | null }): Feed[] {
  if (source === 'off') return [];
  const feeds: Feed[] = [];
  // A "custom" address that is only the server's own feed (typed by hand, or the old /downloads/desktop default) is
  // the derived one: one public path for the feed and the downloads.
  const custom = opts.customUrl && !(opts.serverUrl && isDerivedFeed(opts.customUrl, opts.serverUrl)) ? opts.customUrl : null;
  const server = custom ? `${custom.trim().replace(/\/+$/, '')}/` : opts.serverUrl ? derivedFeedUrl(opts.serverUrl) : null;
  // The server-derived address gets the same check as a typed one: a server reached over plain http on the public
  // internet is not an update feed (anyone on the path could swap the installer).
  if ((source === 'auto' || source === 'server') && server && checkUpdateUrl(server) === null) feeds.push({ kind: 'server', url: server });
  if ((source === 'auto' || source === 'github') && opts.github) feeds.push({ kind: 'github', owner: opts.github.owner, repo: opts.github.repo });
  return feeds;
}

/**
 * Why the server feed was left out of `updateSources` (plain http to a public host, a bad address), or null when it
 * is used or there is none.
 */
export function serverFeedProblem(opts: { serverUrl: string | null; customUrl: string | null }): string | null {
  const custom = opts.customUrl && !(opts.serverUrl && isDerivedFeed(opts.customUrl, opts.serverUrl)) ? opts.customUrl : null;
  const server = custom ? `${custom.trim().replace(/\/+$/, '')}/` : opts.serverUrl ? derivedFeedUrl(opts.serverUrl) : null;
  return server ? checkUpdateUrl(server) : null;
}

/**
 * May an update from this feed be downloaded in the background and installed on quit without a click? Not from a
 * plain-http feed (allowed only on this computer and the local network): there the person clicks Download and
 * then Restart now. GitHub and https feeds: yes.
 */
export function feedAllowsAutoUpdate(feed: Feed | null): boolean {
  if (!feed) return false;
  if (feed.kind === 'github') return true;
  try {
    return new URL(feed.url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The feed file electron-updater reads on each system. Linux ARM64 has its own (`latest-linux-arm64.yml`, as
 * electron-updater names it); Windows lists both CPUs in one `latest.yml` and the updater picks the file whose name
 * carries its own.
 */
export function latestYmlName(platform: string, arch?: string): string {
  if (platform === 'win32') return 'latest.yml';
  if (platform === 'darwin') return 'latest-mac.yml';
  return arch && arch !== 'x64' ? `latest-linux-${arch}.yml` : 'latest-linux.yml';
}

/**
 * Read the parts of a latest*.yml that matter for the "Test" button: the version and the file names. A tiny reader
 * for the flat YAML electron-builder writes (no YAML library in the app).
 */
export function parseLatestYml(text: string): { version: string; files: string[]; releaseDate: string | null } | null {
  if (typeof text !== 'string' || text.length > 200_000) return null;
  const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
  const version = /^version:\s*(.+)$/m.exec(text)?.[1];
  if (!version || !/^\d+\.\d+\.\d+/.test(unquote(version))) return null;
  const files = [...text.matchAll(/^\s*-\s*url:\s*(.+)$/gm)].map((m) => unquote(m[1]!));
  const path = /^path:\s*(.+)$/m.exec(text)?.[1];
  if (files.length === 0 && path) files.push(unquote(path));
  const date = /^releaseDate:\s*(.+)$/m.exec(text)?.[1];
  return { version: unquote(version), files, releaseDate: date ? unquote(date) : null };
}

export function feedLabel(feed: Feed): string {
  return feed.kind === 'server' ? feed.url : `github.com/${feed.owner}/${feed.repo}`;
}

/**
 * Try each feed in order until one answers. A feed that fails (404 for a server without published files, no network,
 * a private GitHub repository) is skipped; the errors of all feeds are returned when none answered.
 */
export async function firstWorking<T>(feeds: Feed[], attempt: (feed: Feed) => Promise<T>): Promise<{ feed: Feed; result: T; skipped: { feed: Feed; error: string }[] } | { feed: null; skipped: { feed: Feed; error: string }[] }> {
  const skipped: { feed: Feed; error: string }[] = [];
  for (const feed of feeds) {
    try {
      return { feed, result: await attempt(feed), skipped };
    } catch (err) {
      skipped.push({ feed, error: describeFeedError(err) });
    }
  }
  return { feed: null, skipped };
}

/** What a person reads when a server (or a release) has no update feed yet, instead of electron-updater's HttpError. */
export const NO_FEED = 'No update feed published on this server yet.';

/** electron-updater errors are long; keep the part a person can act on. */
export function describeFeedError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const first = text.split('\n')[0]!.slice(0, 240);
  if (/\b404\b|HttpError: 404|Cannot find .*latest/i.test(text)) return NO_FEED;
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|net::ERR_/i.test(text)) return `not reachable: ${first}`;
  return first;
}

/** Where to download a file by hand: the feed it came from. */
export function downloadUrl(feed: Feed, version: string, file: string): string {
  if (feed.kind === 'server') return `${feed.url.replace(/\/+$/, '').replace(/\/desktop$/, '')}/${encodeURIComponent(file)}`;
  return `https://github.com/${feed.owner}/${feed.repo}/releases/download/v${encodeURIComponent(version)}/${encodeURIComponent(file)}`;
}

/** Plain text from electron-updater's releaseNotes (string with HTML, or a list per version). */
export function releaseNotesText(notes: unknown, max = 4000): string | null {
  let text: string;
  if (typeof notes === 'string') text = notes;
  else if (Array.isArray(notes)) text = notes.map((n) => (n && typeof n === 'object' && 'note' in n ? `${(n as { version?: string }).version ?? ''}\n${String((n as { note?: unknown }).note ?? '')}` : '')).join('\n\n');
  else return null;
  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|h\d)>/gi, '\n')
    .replace(/<li>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text ? text.slice(0, max) : null;
}

/** Six hours between background checks. */
export const UPDATE_INTERVAL_MS = 6 * 3600_000;
/** First check after start-up, once the window is up. */
export const UPDATE_FIRST_CHECK_MS = 8_000;

/** Compare `1.2.3`, `1.2.3-beta.1`: negative when a < b. A pre-release sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = '', pre = ''] = v.trim().replace(/^v/, '').split('-', 2) as [string, string?];
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre ?? '' };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

/** The latest*.yml of a feed. For GitHub, the newest release's asset (public repositories only). */
export function feedYmlUrl(feed: Feed, platform: string, arch?: string): string {
  const name = latestYmlName(platform, arch);
  if (feed.kind === 'server') return `${feed.url.replace(/\/+$/, '')}/${name}`;
  return `https://github.com/${feed.owner}/${feed.repo}/releases/latest/download/${name}`;
}

export type FetchText = (url: string) => Promise<{ status: number; text: string }>;

export type FeedCheck =
  | { found: true; feed: Feed; version: string; newer: boolean; skipped: { feed: Feed; error: string }[] }
  | { found: false; noFeed: boolean; message: string; skipped: { feed: Feed; error: string }[] };

/**
 * A check without electron-updater, for installs that cannot replace themselves (the portable exe, .deb, .rpm, an
 * unsigned Mac app): read the feed's latest*.yml and compare versions. Nothing is downloaded. A 404 everywhere is
 * "no update feed published yet", not an error.
 */
export async function checkFeeds(feeds: Feed[], platform: string, current: string, fetchText: FetchText, arch?: string): Promise<FeedCheck> {
  const skipped: { feed: Feed; error: string }[] = [];
  let all404 = feeds.length > 0;
  for (const feed of feeds) {
    const url = feedYmlUrl(feed, platform, arch);
    try {
      const res = await fetchText(url);
      if (res.status === 404) {
        skipped.push({ feed, error: `${NO_FEED} (${url} answered 404)` });
        continue;
      }
      all404 = false;
      if (res.status < 200 || res.status >= 300) {
        skipped.push({ feed, error: `${url} answered HTTP ${res.status}` });
        continue;
      }
      const parsed = parseLatestYml(res.text);
      if (!parsed) {
        skipped.push({ feed, error: `${url} is not an update feed` });
        continue;
      }
      return { found: true, feed, version: parsed.version, newer: compareVersions(parsed.version, current) > 0, skipped };
    } catch (err) {
      all404 = false;
      skipped.push({ feed, error: describeFeedError(err) });
    }
  }
  return { found: false, noFeed: all404, message: all404 ? NO_FEED : `No update feed answered. ${skipped.map((x) => `${feedLabel(x.feed)}: ${x.error}`).join('; ')}`, skipped };
}
