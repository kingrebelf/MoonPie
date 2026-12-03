import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Answers, Layout } from '../answers.js';
import { readSecretInput } from '../answers.js';
import type { Ui } from '../apply.js';
import { DownloadError, downloadFile, sha256File, type DownloadProgress } from '../download.js';
import { errorMessage, formatBytes, run, type Runner, writeFileAtomic } from '../util.js';

/**
 * The "Desktop app" step: put the desktop app's installers for every platform into `<home>/downloads/desktop`, which
 * the server publishes at `/downloads/*` (`web.downloads_dir`), so people download the app from their own server.
 *
 * 1. `release`: the GitHub Release `v<version>` of the repository this checkout was cloned from. Every file is checked
 *    against the release's `SHA256SUMS`. A private repository needs a token (MOONPIE_GITHUB_TOKEN, desktop.token_file,
 *    or asked by the wizard); it is kept only in `secrets/github-token` and never printed or logged.
 * 2. `build`: the Linux packages built from this checkout (`npm run dist:linux -w @moonpie/desktop`).
 * 3. `skip`.
 */

export const GITHUB_TOKEN_SECRET = 'github-token';

/** Release files that belong on the server: the installers, the update feed of the app, and the checksum list. */
export function isReleaseFile(name: string, version: string): boolean {
  if (name === 'SHA256SUMS') return true;
  if (/^latest(-(mac|linux|linux-arm64))?\.yml$/.test(name)) return true;
  return name.startsWith(`Moon-Pie-${version}-`) && /\.(exe|dmg|zip|AppImage|deb|rpm|blockmap)$/.test(name);
}

/** `owner/name` from a git remote URL (ssh, https, with or without `.git`), or null for anything not on GitHub. */
export function githubRepoOf(remote: string): string | null {
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/]+@)?github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

export async function detectGithubRepo(repoDir: string, runner: Runner = run): Promise<string | null> {
  const remote = await runner('git', ['-C', repoDir, 'remote', 'get-url', 'origin']);
  return remote.ok ? githubRepoOf(remote.stdout) : null;
}

/** The version of this checkout (the root package.json; the desktop app has the same). */
export function checkoutVersion(repoDir: string): string {
  for (const file of [join(repoDir, 'apps', 'desktop', 'package.json'), join(repoDir, 'package.json')]) {
    try {
      const version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version;
      if (version) return version;
    } catch {
      // next
    }
  }
  return '0.0.0';
}

/** `<sha256>  <name>` lines (sha256sum's format, with `*` for binary mode). */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (match?.[1] && match[2]) sums.set(basename(match[2]), match[1].toLowerCase());
  }
  return sums;
}

export function formatSha256Sums(sums: Map<string, string>): string {
  return `${[...sums.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, hash]) => `${hash}  ${name}`).join('\n')}\n`;
}

export interface ReleaseAsset {
  name: string;
  size: number;
  /** The API URL of the asset; with `Accept: application/octet-stream` it serves the file (works for private repositories). */
  url: string;
}

export class ReleaseError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    /** True when a token would probably help (404/401/403 without one). */
    readonly needsToken = false,
  ) {
    super(message);
  }
}

export interface FetchReleaseOptions {
  repo: string;
  version: string;
  dest: string;
  apiUrl?: string;
  token?: string | null;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: DownloadProgress) => void;
}

export interface FetchReleaseResult {
  tag: string;
  files: { name: string; size: number; result: 'downloaded' | 'present' }[];
}

const apiHeaders = (token: string | null | undefined): Record<string, string> => ({
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'moonpie-installer',
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

/**
 * Download the release `v<version>` (or `<version>`) into `dest`, verified against its SHA256SUMS. Files are written
 * as `<name>.part` and renamed only after the hash matched; a mismatch removes the file and fails the whole step.
 */
export async function fetchRelease(options: FetchReleaseOptions): Promise<FetchReleaseResult> {
  const api = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = options.token ?? null;
  type Release = { tag_name: string; assets: ReleaseAsset[] };
  let release: Release | null = null as Release | null;
  let lastStatus: number | null = null;
  for (const tag of [`v${options.version}`, options.version]) {
    const response = await fetchImpl(`${api}/repos/${options.repo}/releases/tags/${encodeURIComponent(tag)}`, { headers: apiHeaders(token), signal: AbortSignal.timeout(30_000) });
    lastStatus = response.status;
    if (response.ok) {
      release = (await response.json()) as Release;
      break;
    }
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new ReleaseError(token ? `GitHub refused the token (HTTP ${response.status}): it needs read access to ${options.repo} (a fine-grained token with "Contents: read").` : `GitHub answered HTTP ${response.status} (rate limit, or a private repository).`, response.status, !token);
    }
  }
  if (!release) {
    throw new ReleaseError(
      token
        ? `There is no release v${options.version} of ${options.repo} (HTTP ${lastStatus}). Releases are made by pushing a tag v<version> (.github/workflows/desktop.yml).`
        : `No release v${options.version} of ${options.repo} was found (HTTP ${lastStatus}). If the repository is private, GitHub hides it without a token.`,
      lastStatus,
      !token,
    );
  }
  const assets = release.assets.filter((asset) => isReleaseFile(asset.name, options.version));
  const sumsAsset = assets.find((asset) => asset.name === 'SHA256SUMS');
  if (!sumsAsset) throw new ReleaseError(`The release ${release.tag_name} has no SHA256SUMS file, so its files cannot be checked. Nothing was downloaded.`);
  const sumsResponse = await fetchImpl(sumsAsset.url, { headers: { ...apiHeaders(token), accept: 'application/octet-stream' }, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  if (!sumsResponse.ok) throw new ReleaseError(`Could not read SHA256SUMS (HTTP ${sumsResponse.status}).`, sumsResponse.status);
  const sumsText = await sumsResponse.text();
  const sums = parseSha256Sums(sumsText);
  const wanted = assets.filter((asset) => asset.name !== 'SHA256SUMS');
  // A file the checksum list does not name is not taken: it could not be checked.
  const unlisted = wanted.filter((asset) => !sums.has(asset.name) && !/\.yml$/.test(asset.name));
  if (wanted.length === 0) throw new ReleaseError(`The release ${release.tag_name} has no desktop app files for version ${options.version}.`);
  mkdirSync(options.dest, { recursive: true });
  const files: FetchReleaseResult['files'] = [];
  for (const asset of wanted.filter((item) => !unlisted.includes(item))) {
    const dest = join(options.dest, asset.name);
    const expected = sums.get(asset.name) ?? null;
    // A file already in place is trusted only when its hash matches the list.
    if (existsSync(dest) && expected && (await sha256File(dest)) !== expected) rmSync(dest);
    try {
      const result = await downloadFile(
        { url: asset.url, dest, size_bytes: asset.size, sha256: expected },
        { token, tokenHosts: [new URL(asset.url).host], headers: { accept: 'application/octet-stream' }, fetchImpl, retries: 2, ...(options.onProgress ? { onProgress: options.onProgress } : {}) },
      );
      files.push({ name: asset.name, size: asset.size, result });
    } catch (error) {
      if (error instanceof DownloadError && /sha256 mismatch/.test(error.message)) throw new ReleaseError(`${asset.name}: the download does not match SHA256SUMS, so it was removed. Try again; if it repeats, the release is broken.`);
      throw new ReleaseError(`${asset.name}: ${errorMessage(error)}`);
    }
  }
  // The list itself, for people who want to check what they download from this server.
  const kept = new Map([...sums].filter(([name]) => files.some((file) => file.name === name)));
  writeFileAtomic(join(options.dest, 'SHA256SUMS'), formatSha256Sums(kept), 0o644);
  return { tag: release.tag_name, files };
}

/** Build the Linux packages from the checkout and copy them into `dest`, with a SHA256SUMS of their own. */
export async function buildLocal(repoDir: string, dest: string, ui: Pick<Ui, 'info'>, runner: Runner = run, githubRepo: string | null = null): Promise<string[]> {
  const version = checkoutVersion(repoDir);
  const steps: [string, string[]][] = [
    ['npm', ['run', 'build', '-w', '@moonpie/shared', '-w', '@moonpie/harness']],
    ['npm', ['run', 'dist:linux', '-w', '@moonpie/desktop']],
  ];
  for (const [cmd, args] of steps) {
    ui.info(`running: ${cmd} ${args.join(' ')}   (in ${repoDir}; a few minutes)`);
    // The app's GitHub update feed should point at the repository this checkout came from, not the default.
    const env = { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1', ...(githubRepo ? { MOONPIE_GITHUB_REPO: githubRepo } : {}) };
    const done = await runner(cmd, args, { cwd: repoDir, timeoutMs: 1_800_000, env });
    if (!done.ok) throw new Error(`${cmd} ${args.join(' ')} failed: ${(done.stderr || done.stdout).trim().split('\n').slice(-4).join(' | ')}`);
  }
  const release = join(repoDir, 'apps', 'desktop', 'release');
  const names = existsSync(release) ? readdirSync(release).filter((name) => isReleaseFile(name, version) && /linux|latest-linux/.test(name) && statSync(join(release, name)).isFile()) : [];
  if (!names.some((name) => /\.(AppImage|deb)$/.test(name))) throw new Error(`the build finished but ${release} holds no Moon-Pie-${version}-linux-* package`);
  mkdirSync(dest, { recursive: true });
  const sums = existsSync(join(dest, 'SHA256SUMS')) ? parseSha256Sums(readFileSync(join(dest, 'SHA256SUMS'), 'utf8')) : new Map<string, string>();
  for (const name of names) {
    const temp = join(dest, `${name}.part`);
    copyFileSync(join(release, name), temp);
    renameSync(temp, join(dest, name));
    if (!name.endsWith('.yml')) sums.set(name, await sha256File(join(dest, name)));
  }
  writeFileAtomic(join(dest, 'SHA256SUMS'), formatSha256Sums(sums), 0o644);
  return names;
}

/**
 * Files of versions older than this one and the one before it: removed after the new ones are in place (the server's
 * publish route keeps the same two, so a rollback to the previous version stays possible).
 */
export function staleFiles(dest: string, version: string, keep = 2): string[] {
  if (!existsSync(dest)) return [];
  const versionOf = (name: string): string | null => /^Moon-Pie-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-(?:win|mac|linux)-/.exec(name)?.[1] ?? null;
  const names = readdirSync(dest).filter((name) => versionOf(name) !== null);
  const cmp = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });
  const older = [...new Set(names.map((name) => versionOf(name)!))].filter((v) => cmp(v, version) < 0).sort((a, b) => cmp(b, a));
  const kept = new Set([version, ...older.slice(0, Math.max(0, keep - 1))]);
  // Newer versions than this one (someone published ahead) are never removed here.
  return names.filter((name) => cmp(versionOf(name)!, version) < 0 && !kept.has(versionOf(name)!));
}

export const desktopDir = (layout: Layout): string => join(layout.home, 'downloads', 'desktop');

export interface DesktopResult {
  source: 'release' | 'build' | 'skip' | 'failed';
  dir: string;
  files: string[];
  problems: string[];
}

/** The token for a private repository: environment, the answers' file, or what an earlier run stored. Never printed. */
export function githubToken(answers: Answers, layout: Layout): string | null {
  const stored = join(layout.secrets, GITHUB_TOKEN_SECRET);
  return readSecretInput('MOONPIE_GITHUB_TOKEN', answers.desktop.token_file) ?? (existsSync(stored) ? readFileSync(stored, 'utf8').trim() || null : null);
}

export function storeGithubToken(layout: Layout, token: string): void {
  mkdirSync(layout.secrets, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(layout.secrets, GITHUB_TOKEN_SECRET), `${token}\n`, 0o600);
}

export interface DesktopStepOptions {
  dryRun: boolean;
  fetchImpl?: typeof fetch;
  runner?: Runner;
  /** Asked when a private repository needs a token (the wizard and `update-desktop` on a terminal). */
  askToken?: () => Promise<string | null>;
}

/** Fill `<home>/downloads/desktop`. Never fails the install: problems are returned as warnings. */
export async function installDesktopApps(answers: Answers, layout: Layout, ui: Ui, options: DesktopStepOptions): Promise<DesktopResult> {
  const dir = desktopDir(layout);
  const result: DesktopResult = { source: 'skip', dir, files: [], problems: [] };
  const settings = answers.desktop;
  if (settings.source === 'skip') {
    ui.info('Desktop app: skipped. Later: moonpie-setup update-desktop');
    return result;
  }
  const version = settings.version ?? checkoutVersion(layout.repo);
  const repo = settings.repo ?? (await detectGithubRepo(layout.repo, options.runner));
  if (settings.source === 'release') {
    if (!repo) {
      result.problems.push('this checkout has no GitHub remote (git remote get-url origin), so there is no release to fetch; set desktop.repo to owner/name');
      ui.warn(result.problems.at(-1)!);
    }
    else if (options.dryRun) ui.info(`would fetch the release v${version} of ${repo} (every installer for Windows, macOS and Linux, checked against SHA256SUMS) into ${dir}`);
    else {
      let token = githubToken(answers, layout);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          ui.info(`fetching the desktop app v${version} from the GitHub release of ${repo}${token ? ' (with a token)' : ''}`);
          const fetched = await fetchRelease({ repo, version, dest: dir, apiUrl: settings.api_url, token, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), onProgress: (progress) => ui.progress(progress) });
          if (token && !existsSync(join(layout.secrets, GITHUB_TOKEN_SECRET))) storeGithubToken(layout, token);
          result.source = 'release';
          result.files = fetched.files.map((file) => file.name);
          ui.ok(`${fetched.files.length} file(s) of ${fetched.tag}, checked against SHA256SUMS: ${fetched.files.map((file) => `${file.name} (${formatBytes(file.size)})`).join(', ')}`);
          break;
        } catch (error) {
          const needsToken = error instanceof ReleaseError && error.needsToken;
          if (needsToken && !token && options.askToken) {
            ui.warn(errorMessage(error));
            token = await options.askToken();
            if (token) continue;
          }
          result.problems.push(`desktop release: ${errorMessage(error)}`);
          ui.warn(`desktop release: ${errorMessage(error)}`);
          break;
        }
      }
    }
  }
  if (result.source === 'skip' && (settings.source === 'build' || settings.fallback_build) && !options.dryRun) {
    if (settings.source === 'release') ui.info('building the Linux packages here instead (Windows and macOS builds come only from a release)');
    try {
      result.files = await buildLocal(layout.repo, dir, ui, options.runner, repo);
      result.source = 'build';
      ui.ok(`built here: ${result.files.join(', ')}`);
    } catch (error) {
      result.problems.push(`desktop build: ${errorMessage(error)}`);
      ui.warn(`desktop build: ${errorMessage(error)}`);
    }
  } else if (options.dryRun && (settings.source === 'build' || settings.fallback_build)) ui.info(`${settings.source === 'build' ? 'would' : 'if that fails, would'} build the Linux packages here (npm run dist:linux -w @moonpie/desktop) into ${dir}`);
  if (result.source === 'release' || result.source === 'build') {
    const stale = staleFiles(dir, version);
    for (const name of stale) rmSync(join(dir, name), { force: true });
    if (stale.length > 0 && existsSync(join(dir, 'SHA256SUMS'))) {
      const sums = parseSha256Sums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8'));
      for (const name of stale) sums.delete(name);
      writeFileAtomic(join(dir, 'SHA256SUMS'), formatSha256Sums(sums), 0o644);
    }
    ui.info(`published at /downloads by the server (web.downloads_dir = ${dir})`);
  } else if (!options.dryRun) result.source = 'failed';
  return result;
}
