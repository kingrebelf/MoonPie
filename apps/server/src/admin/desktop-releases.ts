import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { KEPT_FEEDS_DIR, compareVersions, publishKind, versionOf } from './publish.js';

/**
 * Every desktop version still in `web.downloads_dir`, as its own update feed, so an installed app can go back to the
 * previous version ("Reinstall the previous version" in the app's Settings → Updates).
 *
 * The publisher keeps the newest two versions (`keep`, default 2) but only the newest one's `latest*.yml`. These
 * public routes, under the same `/downloads/` path as the installers, fill the gap:
 *
 *   GET /downloads/releases.json                         {"versions":[{"version":"0.4.1","files":[...]}, ...]} newest first
 *   GET /downloads/releases/<version>/latest.yml          a feed for that version: the Windows installers (x64, arm64)
 *   GET /downloads/releases/<version>/latest-linux.yml    the x86-64 AppImage
 *   GET /downloads/releases/<version>/latest-linux-arm64.yml  the ARM64 AppImage
 *   GET /downloads/releases/<version>/<file>              that version's file (the same bytes as /downloads/<file>)
 *   GET /downloads/releases/<version>/latest*.yml.sig     the feed's signature, when one was published (SEC-16)
 *
 * When a version was published with its own latest*.yml (and .sig), the publisher keeps a copy under
 * `.feeds/<version>/`: that signed feed is served instead of one made here, so a rollback can be verified too.
 *
 * The feeds are written the way electron-builder writes them (sha512 in base64, size, path), so electron-updater reads
 * them as a normal generic feed. There is no Mac feed here: macOS rollback is not offered (no Mac to test it on).
 * Nothing secret is served: the same files are public at `/downloads/<file>` already.
 */

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** The feed file names served per version, and which of a version's files each one lists. */
const FEEDS: Record<string, (version: string) => RegExp> = {
  'latest.yml': (v) => new RegExp(`^Moon-Pie-${escape(v)}-win-(?:x64|arm64)-setup\\.exe$`),
  'latest-linux.yml': (v) => new RegExp(`^Moon-Pie-${escape(v)}-linux-x64\\.AppImage$`),
  'latest-linux-arm64.yml': (v) => new RegExp(`^Moon-Pie-${escape(v)}-linux-arm64\\.AppImage$`),
};

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface ReleaseFile {
  name: string;
  size: number;
  sha512: string;
  mtimeMs: number;
}

export interface ReleasesIndex {
  versions: { version: string; files: string[] }[];
}

/** Release files (installers and their blockmaps) by version, newest version first. */
export function releasesIndex(names: string[]): ReleasesIndex {
  const byVersion = new Map<string, string[]>();
  for (const name of names) {
    if (publishKind(name) !== 'artifact') continue;
    const version = versionOf(name)!;
    const list = byVersion.get(version) ?? [];
    list.push(name);
    byVersion.set(version, list);
  }
  return {
    versions: [...byVersion]
      .sort(([a], [b]) => compareVersions(b, a))
      .map(([version, files]) => ({ version, files: files.filter((f) => !f.endsWith('.blockmap')).sort() })),
  };
}

/** The files a feed of `version` lists, from the names in the folder. Null: no such feed (or a bad version). */
export function feedFiles(feed: string, version: string, names: string[]): string[] | null {
  const pattern = Object.hasOwn(FEEDS, feed) ? FEEDS[feed]! : null;
  if (!pattern || !VERSION.test(version)) return null;
  const re = pattern(version);
  return names.filter((n) => re.test(n)).sort();
}

/** A latest*.yml in electron-builder's layout. */
export function feedYml(version: string, files: ReleaseFile[]): string {
  const quote = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const first = files[0]!;
  const date = new Date(Math.max(...files.map((f) => f.mtimeMs))).toISOString();
  const lines = [`version: ${version}`, 'files:'];
  for (const f of files) lines.push(`  - url: ${f.name}`, `    sha512: ${f.sha512}`, `    size: ${f.size}`);
  lines.push(`path: ${first.name}`, `sha512: ${first.sha512}`, `releaseDate: ${quote(date)}`);
  return `${lines.join('\n')}\n`;
}

/** Parse `releases.json` or `releases/<version>/<name>` (the part of the path after `/downloads/`). */
export function parseReleasePath(rest: string): { kind: 'index' } | { kind: 'feed' | 'feedsig' | 'file'; version: string; name: string } | null {
  if (rest === 'releases.json') return { kind: 'index' };
  const m = /^releases\/([^/]+)\/([^/]+)$/.exec(rest);
  if (!m) return null;
  const [, version, name] = m as unknown as [string, string, string];
  if (!VERSION.test(version) || name.startsWith('.') || name.includes('\\') || name.includes('\0')) return null;
  if (Object.hasOwn(FEEDS, name)) return { kind: 'feed', version, name };
  if (name.endsWith('.sig') && Object.hasOwn(FEEDS, name.slice(0, -4))) return { kind: 'feedsig', version, name };
  if (publishKind(name) === 'artifact' && versionOf(name) === version) return { kind: 'file', version, name };
  return null;
}

/** A feed file (latest*.yml or its .sig) kept from when `version` was published, or null. */
export function keptFeed(root: string, version: string, name: string): string | null {
  if (!VERSION.test(version) || !/^latest(?:-mac|-linux|-linux-arm64)?\.yml(?:\.sig)?$/.test(name)) return null;
  try {
    return readFileSync(join(root, KEPT_FEEDS_DIR, version, name), 'utf8');
  } catch {
    return null;
  }
}

/** sha512 (base64) of the files, cached by size and modification time. One hash at a time per file. */
export class ReleaseHasher {
  private readonly cache = new Map<string, { key: string; sha512: Promise<string> }>();

  hash(file: string, size: number, mtimeMs: number): Promise<string> {
    const key = `${size}:${mtimeMs}`;
    const hit = this.cache.get(file);
    if (hit && hit.key === key) return hit.sha512;
    const hash = createHash('sha512');
    const sha512 = pipeline(createReadStream(file), hash).then(() => hash.digest('base64'));
    sha512.catch(() => this.cache.delete(file));
    this.cache.set(file, { key, sha512 });
    return sha512;
  }
}

/** The feed of one version from the folder `root`, or null when that version has no file for it. */
export async function versionFeed(root: string, feed: string, version: string, hasher: ReleaseHasher): Promise<string | null> {
  const names = feedFiles(feed, version, readdirSync(root));
  if (!names || names.length === 0) return null;
  const files: ReleaseFile[] = [];
  for (const name of names) {
    const file = resolve(join(root, name));
    if (!file.startsWith(root + sep)) continue;
    let stat;
    try {
      stat = statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    files.push({ name, size: stat.size, mtimeMs: stat.mtimeMs, sha512: await hasher.hash(file, stat.size, stat.mtimeMs) });
  }
  return files.length ? feedYml(version, files) : null;
}
