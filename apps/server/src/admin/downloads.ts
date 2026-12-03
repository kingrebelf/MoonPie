import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { ROUTES, type DownloadArtifact, type DownloadsResponse } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { sendFile } from '../generators/files.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { audit, param, query } from './helpers.js';
import { ReleaseHasher, keptFeed, parseReleasePath, releasesIndex, versionFeed } from './desktop-releases.js';
import { DownloadPublisher, PUBLISH_CHUNK_BYTES } from './publish.js';

/** Extensions listed, longest first so `.tar.gz` wins over `.gz`. Anything else in the directory is ignored. */
const FORMATS: [suffix: string, format: string, platform: DownloadArtifact['platform']][] = [
  ['.appimage', 'AppImage', 'linux'],
  ['.tar.gz', 'tar.gz', null],
  ['.tar.xz', 'tar.xz', null],
  ['.deb', 'deb', 'linux'],
  ['.rpm', 'rpm', 'linux'],
  ['.exe', 'exe', 'windows'],
  ['.msi', 'msi', 'windows'],
  ['.dmg', 'dmg', 'macos'],
  ['.pkg', 'pkg', 'macos'],
  ['.zip', 'zip', null],
];

/** Split a file name into lower-case words: `Moon-Pie-1.2.3-mac-arm64.dmg` -> moon, pie, 1, 2, 3, mac, arm64, dmg. */
const words = (lower: string): string[] => lower.split(/[^a-z0-9]+/).filter(Boolean);

/**
 * What a file name says about the build: `Moon-Pie-1.2.3-linux-x64.AppImage` is linux, x64, AppImage, 1.2.3.
 * Platform and architecture are read from whole words (`win`, `mac`, `darwin`, ...), never from substrings, so
 * `darwin` is not taken for Windows. The release names are `Moon-Pie-<version>-<win|mac|linux>-<arch>[-setup|-portable].<ext>`
 * (apps/desktop/electron-builder.config.cjs); older names (`Moon-Pie-0.1.0-x64-portable.exe`,
 * `Moon-Pie-0.1.0-x86_64.AppImage`, `Moon-Pie-Setup-0.1.0-x64.exe`) are still understood.
 */
export function describeArtifact(name: string): Pick<DownloadArtifact, 'platform' | 'arch' | 'format' | 'version' | 'variant'> | null {
  const lower = name.toLowerCase();
  const match = FORMATS.find(([suffix]) => lower.endsWith(suffix));
  if (!match) return null;
  const parts = words(lower.slice(0, lower.length - match[0].length));
  const has = (...options: string[]): boolean => options.some((option) => parts.includes(option));
  const platform: DownloadArtifact['platform'] =
    match[2] ?? (has('win', 'windows', 'win32', 'win64') ? 'windows' : has('mac', 'macos', 'darwin', 'osx') ? 'macos' : has('linux') ? 'linux' : null);
  const arch: DownloadArtifact['arch'] = has('universal') ? 'universal' : has('arm64', 'aarch64') ? 'arm64' : has('x64', 'amd64') || /x86[-_]64/.test(lower) ? 'x64' : null;
  const version = /(?:^|[-_ v])(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|pre|dev|nightly|ci)(?:\.\d+)?)?)(?=[-_ .]|$)/i.exec(name)?.[1] ?? null;
  const variant: DownloadArtifact['variant'] =
    platform !== 'windows' ? null : has('portable') ? 'portable' : has('setup', 'installer') || match[1] === 'msi' ? 'installer' : null;
  return { platform, arch, format: match[1], version, variant };
}

/**
 * Files that are served but not listed: the auto-update feed of electron-updater (`latest.yml`, `latest-mac.yml`,
 * `latest-linux.yml`, `latest-linux-arm64.yml`, `*.blockmap`) and the release checksum list. The desktop app's
 * updater reads `<server>/downloads/latest*.yml`.
 */
export function isFeedFile(name: string): boolean {
  return /^latest(-[a-z0-9]+){0,2}\.yml(\.sig)?$/i.test(name) || /\.blockmap$/i.test(name) || name === 'SHA256SUMS';
}

function sha256(file: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', fail).on('end', () => done(hash.digest('hex')));
  });
}

/**
 * Desktop app installers an admin puts in `web.downloads_dir`: `GET /api/system/downloads` lists them (any signed-in
 * user) and `GET /downloads/<name>` serves them (public, like the web UI's own files: they are published on
 * purpose and carry no secret). Only regular files directly in the directory with a known package extension are
 * listed or served; checksums are cached by size and modification time.
 */
export function downloadRoutes(ctx: AppContext): RouteDef[] {
  const hashes = new Map<string, { key: string; sha256: string }>();
  const dir = (): string | null => {
    const configured = ctx.config.value.web.downloads_dir;
    return configured && existsSync(configured) ? resolve(configured) : null;
  };

  const list = async (): Promise<DownloadsResponse> => {
    const root = dir();
    if (!root) return { configured: false, artifacts: [] };
    const artifacts: DownloadArtifact[] = [];
    for (const name of readdirSync(root).sort()) {
      const described = name.startsWith('.') ? null : describeArtifact(name);
      if (!described) continue;
      const file = join(root, name);
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const key = `${stat.size}:${stat.mtimeMs}`;
      let cached = hashes.get(file);
      if (!cached || cached.key !== key) {
        cached = { key, sha256: await sha256(file) };
        hashes.set(file, cached);
      }
      artifacts.push({ name, url: `/downloads/${encodeURIComponent(name)}`, size_bytes: stat.size, sha256: cached.sha256, modified_at: stat.mtimeMs / 1000, ...described });
    }
    return { configured: true, artifacts };
  };

  // Older versions as their own update feeds (desktop-releases.ts): "Reinstall the previous version" in the app.
  const hasher = new ReleaseHasher();
  const serveRelease = async (rc: Parameters<RouteDef['handler']>[0], root: string, release: NonNullable<ReturnType<typeof parseReleasePath>>, missing: ApiError): Promise<unknown> => {
    if (release.kind === 'index') return releasesIndex(readdirSync(root).filter((n) => !n.startsWith('.')));
    const plain = { mime: 'text/plain; charset=utf-8' } as const;
    if (release.kind === 'feed' || release.kind === 'feedsig') {
      // The signed feed published with that version wins over one made here (which carries no signature).
      const kept = keptFeed(root, release.version, release.name);
      const yml = kept ?? (release.kind === 'feed' ? await versionFeed(root, release.name, release.version, hasher) : null);
      if (!yml) throw missing;
      void rc.reply.header('Content-Type', plain.mime).header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
      return yml;
    }
    const file = resolve(join(root, release.name));
    if (!file.startsWith(root + sep)) throw missing;
    try {
      sendFile(rc, file, isFeedFile(release.name) ? plain : { mime: 'application/octet-stream', filename: release.name, multiRange: true });
    } catch {
      throw missing;
    }
    return undefined;
  };

  const publishers = new Map<string, DownloadPublisher>();
  const publisher = (): DownloadPublisher => {
    const configured = ctx.config.value.web.downloads_dir;
    if (!configured) throw new ApiError(409, 'conflict', 'web.downloads_dir is not set: set it (Settings → Listeners → web) to the folder the desktop builds go in, then restart');
    const root = resolve(configured);
    mkdirSync(root, { recursive: true });
    let found = publishers.get(root);
    if (!found) publishers.set(root, (found = new DownloadPublisher(root)));
    return found;
  };
  const publish = { anyScope: ['downloads:publish', 'admin'] } as const;
  const intQuery = (rc: Parameters<RouteDef['handler']>[0], name: string, fallback?: number): number => {
    const raw = query(rc, name);
    if (raw === undefined && fallback !== undefined) return fallback;
    const value = Number(raw);
    if (raw === undefined || !Number.isInteger(value) || value < 0) throw new ApiError(400, 'invalid_request', `${name}: a whole number (?${name}=)`, { param: name });
    return value;
  };

  return [
    { method: 'GET', path: ROUTES.systemDownloads, profiles: ADMIN_PROFILES, auth: 'session', handler: () => list() },
    // Publishing without GitHub (scripts/build-desktop-*.{ps1,sh}): chunks of at most 64 MiB, under Cloudflare's
    // 100 MB request limit; resumable: GET says how much arrived.
    { method: 'GET', path: ROUTES.systemDownload, profiles: ADMIN_PROFILES, auth: publish, handler: (rc) => ({ ...publisher().status(param(rc, 'name')), chunk_bytes: PUBLISH_CHUNK_BYTES }) },
    {
      method: 'PUT',
      path: ROUTES.systemDownload,
      profiles: ADMIN_PROFILES,
      auth: publish,
      bodyLimit: PUBLISH_CHUNK_BYTES + 1024 * 1024,
      handler: async (rc) => {
        const name = param(rc, 'name');
        const body = rc.req.body;
        const chunk = Buffer.isBuffer(body) ? body : body === undefined || body === null ? Buffer.alloc(0) : null;
        if (!chunk) throw new ApiError(400, 'invalid_request', 'send the chunk as the raw body with Content-Type: application/octet-stream');
        const result = await publisher().put(name, { offset: intQuery(rc, 'offset'), size: intQuery(rc, 'size'), sha256: query(rc, 'sha256') ?? '', keep: intQuery(rc, 'keep', 2) }, chunk);
        if (result.complete) audit(ctx, rc, 'downloads.publish', name, { size: result.size, sha256: result.sha256, removed: result.removed });
        return result;
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.systemDownload,
      profiles: ADMIN_PROFILES,
      auth: publish,
      handler: (rc) => {
        const name = param(rc, 'name');
        const result = publisher().remove(name);
        audit(ctx, rc, 'downloads.remove', name, result);
        return result;
      },
    },
    {
      method: 'GET',
      path: ROUTES.downloads,
      profiles: ADMIN_PROFILES,
      auth: 'public',
      handler: (rc) => {
        const root = dir();
        // `/downloads/desktop/<name>` is the same file as `/downloads/<name>`: the desktop app's update feed lives there.
        const name = ((rc.req.params as Record<string, string>)['*'] ?? '').replace(/^desktop\//, '');
        const missing = new ApiError(404, 'not_found', 'no such download');
        const release = root ? parseReleasePath(name) : null;
        if (root && release) return serveRelease(rc, root, release, missing);
        if (!root || !name || name.includes('/') || name.includes('\\') || name.includes('\0') || name.startsWith('.') || !(describeArtifact(name) || isFeedFile(name))) throw missing;
        const file = resolve(join(root, name));
        if (!file.startsWith(root + sep)) throw missing;
        try {
          sendFile(rc, file, isFeedFile(name) ? { mime: 'text/plain; charset=utf-8' } : { mime: 'application/octet-stream', filename: name, multiRange: true });
        } catch {
          throw missing;
        }
      },
    },
  ];
}
