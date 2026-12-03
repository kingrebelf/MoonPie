/**
 * "Reinstall the previous version" (Settings → Updates), kept pure so it can be unit-tested.
 *
 * Where older versions come from:
 *   - a Moon-Pie server keeps the newest two desktop versions in its downloads folder and lists them at
 *     `<feed>/releases.json`; each version is its own update feed at `<feed>/releases/<version>/` (apps/server
 *     src/admin/desktop-releases.ts);
 *   - GitHub: the repository's releases (`api.github.com/repos/<owner>/<repo>/releases`, public repositories only);
 *     each release's assets hold that version's own latest*.yml, so `releases/download/v<version>/` is a feed.
 *
 * The previous version is the newest one below the running version that has the file this install needs. The
 * Windows installer and the AppImage reinstall it themselves (electron-updater with `allowDowngrade`, after the person
 * confirms); the portable exe, .deb and .rpm get the file and the command; macOS is not offered (no Mac to test on).
 */
import { artifactFor, compareVersions, feedLabel, describeFeedError, type Feed, type FetchText, type InstallKind } from './updates.js';

export type RollbackMode = 'install' | 'manual' | 'unsupported';

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

export const isVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && VERSION.test(v);

/** How this kind of install goes back: by itself, by hand, or not at all. */
export function rollbackMode(kind: InstallKind): RollbackMode {
  if (kind === 'nsis' || kind === 'appimage') return 'install';
  if (kind === 'portable' || kind === 'deb' || kind === 'rpm') return 'manual';
  return 'unsupported';
}

/** Why a kind cannot go back from the app, in a sentence. */
export function rollbackUnsupportedReason(kind: InstallKind): string {
  if (kind === 'dev') return 'Development build: going back works in the installed app only.';
  if (kind === 'mac-signed' || kind === 'mac-unsigned') return 'Not offered on macOS yet. Download the older disk image from your server or the GitHub Release and drag it to Applications.';
  return 'This copy was not installed in a way the app recognises. Download the older version from your server instead.';
}

/** The file and the instructions for an install that cannot reinstall itself. */
export function rollbackManual(kind: InstallKind, version: string, arch: string): { file: string; instruction: string; command: string | null } | null {
  const file = artifactFor(kind, version, arch);
  if (!file) return null;
  if (kind === 'deb') return { file, instruction: 'Download the older .deb, then install it over this one with apt. apt asks before it goes down a version.', command: `sudo apt install --allow-downgrades ./${file}` };
  if (kind === 'rpm') return { file, instruction: 'Download the older .rpm, then go back with dnf.', command: `sudo dnf downgrade ./${file}` };
  if (kind === 'portable') return { file, instruction: 'Download the older portable app and use it instead of this one. Your settings and sessions are shared.', command: null };
  return null;
}

/** A version and the names of its files, from a server's releases.json or GitHub's release list. */
export interface ReleaseEntry {
  version: string;
  files: string[];
}

/** `releases.json` of a Moon-Pie server: `{ versions: [{ version, files }] }`. Anything else gives an empty list. */
export function parseReleasesIndex(json: unknown): ReleaseEntry[] {
  const list = json && typeof json === 'object' ? (json as { versions?: unknown }).versions : null;
  if (!Array.isArray(list)) return [];
  const out: ReleaseEntry[] = [];
  for (const item of list.slice(0, 100)) {
    const v = item && typeof item === 'object' ? (item as { version?: unknown; files?: unknown }) : null;
    if (!v || !isVersion(v.version)) continue;
    const files = Array.isArray(v.files) ? v.files.filter((f): f is string => typeof f === 'string').slice(0, 200) : [];
    out.push({ version: v.version, files });
  }
  return out;
}

/** GitHub's `GET /repos/{owner}/{repo}/releases`: published releases tagged v<version>, with their asset names. */
export function parseGitHubReleases(json: unknown): (ReleaseEntry & { prerelease: boolean })[] {
  if (!Array.isArray(json)) return [];
  const out: (ReleaseEntry & { prerelease: boolean })[] = [];
  for (const item of json.slice(0, 100)) {
    if (!item || typeof item !== 'object') continue;
    const r = item as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown };
    if (r.draft === true || typeof r.tag_name !== 'string') continue;
    const version = r.tag_name.replace(/^v/, '');
    if (!isVersion(version)) continue;
    const files = Array.isArray(r.assets) ? r.assets.map((a) => (a && typeof a === 'object' ? (a as { name?: unknown }).name : null)).filter((n): n is string => typeof n === 'string') : [];
    out.push({ version, files, prerelease: r.prerelease === true || version.includes('-') });
  }
  return out;
}

/**
 * The version to go back to: the newest one below `current` that has `file(version)` (when given). Pre-releases only
 * when the channel takes them.
 */
export function pickPrevious(entries: (ReleaseEntry & { prerelease?: boolean })[], current: string, opts: { prerelease: boolean; file?: (version: string) => string | null }): string | null {
  const ok = entries.filter((e) => {
    if (compareVersions(e.version, current) >= 0) return false;
    if (!opts.prerelease && (e.prerelease || e.version.includes('-'))) return false;
    const want = opts.file?.(e.version);
    return want ? e.files.includes(want) : true;
  });
  ok.sort((a, b) => compareVersions(b.version, a.version));
  return ok[0]?.version ?? null;
}

const serverBase = (url: string): string => url.trim().replace(/\/+$/, '').replace(/\/desktop$/, '');

/** Where the list of versions is. */
export function releasesIndexUrl(feed: Feed): string {
  if (feed.kind === 'server') return `${serverBase(feed.url)}/releases.json`;
  return `https://api.github.com/repos/${encodeURIComponent(feed.owner)}/${encodeURIComponent(feed.repo)}/releases?per_page=30`;
}

/** The update feed of one version (a generic electron-updater feed: it holds latest*.yml and the files). */
export function versionFeedUrl(feed: Feed, version: string): string {
  if (feed.kind === 'server') return `${serverBase(feed.url)}/releases/${encodeURIComponent(version)}/`;
  return `https://github.com/${feed.owner}/${feed.repo}/releases/download/v${encodeURIComponent(version)}/`;
}

/** Where a person downloads one of that version's files by hand. */
export function versionFileUrl(feed: Feed, version: string, file: string): string {
  return `${versionFeedUrl(feed, version)}${encodeURIComponent(file)}`;
}

export type PreviousLookup =
  | { found: true; feed: Feed; version: string; skipped: { feed: Feed; error: string }[] }
  | { found: false; message: string; skipped: { feed: Feed; error: string }[] };

/**
 * Ask each feed, in order, for its versions and pick the previous one for this install. A feed that does not list
 * versions (404: an older server, or a plain web folder as the custom address) or has none older is skipped.
 */
export async function findPrevious(feeds: Feed[], opts: { current: string; prerelease: boolean; kind: InstallKind; arch: string }, fetchText: FetchText): Promise<PreviousLookup> {
  const skipped: { feed: Feed; error: string }[] = [];
  const file = (version: string) => artifactFor(opts.kind, version, opts.arch);
  for (const feed of feeds) {
    const url = releasesIndexUrl(feed);
    try {
      const res = await fetchText(url);
      if (res.status === 404) {
        skipped.push({ feed, error: feed.kind === 'server' ? 'this address does not list older versions (the server may need an update)' : 'no releases found' });
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        skipped.push({ feed, error: `${url} answered HTTP ${res.status}` });
        continue;
      }
      let json: unknown;
      try {
        json = JSON.parse(res.text);
      } catch {
        skipped.push({ feed, error: `${url} did not answer with a version list` });
        continue;
      }
      const entries = feed.kind === 'server' ? parseReleasesIndex(json) : parseGitHubReleases(json);
      const version = pickPrevious(entries, opts.current, { prerelease: opts.prerelease, file });
      if (version) return { found: true, feed, version, skipped };
      skipped.push({ feed, error: `no version older than ${opts.current} with a file for this computer` });
    } catch (err) {
      skipped.push({ feed, error: describeFeedError(err) });
    }
  }
  const message = feeds.length === 0 ? 'Updates are off or no server is set up, so there is nowhere to look.' : `No older version was found. ${skipped.map((s) => `${feedLabel(s.feed)}: ${s.error}`).join('; ')}`;
  return { found: false, message, skipped };
}

/** A version that came out after a rollback is held back from automatic updates while it is not newer than `skip`. */
export function isHeld(version: string, skipVersion: string | null | undefined): boolean {
  return !!skipVersion && isVersion(skipVersion) && compareVersions(version, skipVersion) <= 0;
}
