import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ApiError } from '../http/errors.js';
import { writeFileAtomic } from '../util/misc.js';

/**
 * Publishing desktop app builds into `web.downloads_dir` without GitHub: from a build machine over HTTP
 * (`PUT /api/system/downloads/{name}`, chunked and resumable, admin or `downloads:publish`), or on the server itself
 * (`moonpie-server publish-desktop --dir <folder>`). One class does both, so the rules are the same:
 *
 * - Only the release names are accepted: `Moon-Pie-<version>-<win|mac|linux>-<arch>[-setup|-portable].<ext>`, their
 *   `.blockmap`, `latest.yml`, `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml` and `SHA256SUMS`.
 * - A file is written to `.publish/<name>.part`, its sha256 checked against the one the client named, then renamed
 *   into place in one step: a download never sees half a file.
 * - `SHA256SUMS` is kept by the server: publishing an installer adds or replaces its line. An uploaded `SHA256SUMS` is
 *   merged, line by line, and only for files that are here and hash to the value it names; so a Windows build
 *   published from a PC and a Linux build made on the server end up in one list.
 * - `latest*.yml.sig` is the Ed25519 signature of the `latest*.yml` of the same name (made on the build machine,
 *   SEC-16; the server never sees the key). It is accepted only after that yml, and both are also kept under
 *   `.feeds/<version>/` so the per-version feeds (desktop-releases.ts) stay signed for a rollback. Publishing a new
 *   yml drops the old signature.
 * - The newest `keep` versions (default 2: this one and the previous one, for a rollback) stay; older versions'
 *   files and their checksum lines are removed.
 */

export const PUBLISH_CHUNK_BYTES = 64 * 1024 * 1024;
export const PUBLISH_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const PART_DIR = '.publish';
/** Where each version's own latest*.yml and .sig are kept (served by desktop-releases.ts for rollbacks). */
export const KEPT_FEEDS_DIR = '.feeds';

const ARTIFACT = /^Moon-Pie-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-(win|mac|linux)-[a-z0-9_]+(?:-setup|-portable)?\.(?:exe|dmg|zip|AppImage|deb|rpm)(?:\.blockmap)?$/;
const FEED = /^latest(?:-mac|-linux|-linux-arm64)?\.yml$/;
const FEED_SIG = /^latest(?:-mac|-linux|-linux-arm64)?\.yml\.sig$/;

export type PublishKind = 'artifact' | 'feed' | 'feedsig' | 'sums';

export function publishKind(name: string): PublishKind | null {
  if (name === 'SHA256SUMS') return 'sums';
  if (FEED.test(name)) return 'feed';
  if (FEED_SIG.test(name)) return 'feedsig';
  if (ARTIFACT.test(name)) return 'artifact';
  return null;
}

export function versionOf(name: string): string | null {
  return ARTIFACT.exec(name)?.[1] ?? null;
}

/** Newest first; a pre-release sorts below its release. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core = '', pre = ''] = v.split(/-(.*)/s);
    return { nums: core.split('.').map((n) => Number(n) || 0), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i += 1) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(\S.*?)\s*$/i.exec(line.trim());
    if (m?.[1] && m[2]) sums.set(m[2].split('/').pop()!, m[1].toLowerCase());
  }
  return sums;
}

export function formatSums(sums: Map<string, string>): string {
  return `${[...sums].sort(([a], [b]) => a.localeCompare(b)).map(([name, hash]) => `${hash}  ${name}`).join('\n')}\n`;
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

export interface UploadState {
  size: number;
  sha256: string;
  received: number;
}

export interface PublishStatus {
  name: string;
  /** The published file, when there is one. */
  file: { size: number; sha256: string | null } | null;
  /** An upload in progress: where to go on (`received`). */
  upload: UploadState | null;
}

export interface PutResult {
  name: string;
  size: number;
  received: number;
  complete: boolean;
  sha256: string | null;
  /** Files removed by the keep-N rule. */
  removed: string[];
}

const HEX64 = /^[0-9a-f]{64}$/;

export class DownloadPublisher {
  private readonly busy = new Set<string>();

  constructor(private readonly dir: string) {}

  private partDir(): string {
    return join(this.dir, PART_DIR);
  }

  private part(name: string): string {
    return join(this.partDir(), `${name}.part`);
  }

  private record(name: string): string {
    return join(this.partDir(), `${name}.json`);
  }

  private check(name: string): PublishKind {
    const kind = publishKind(name);
    if (!kind) throw new ApiError(400, 'invalid_request', `"${name}" is not a desktop release file name (Moon-Pie-<version>-<win|mac|linux>-<arch>[-setup|-portable].<exe|dmg|zip|AppImage|deb|rpm>[.blockmap], latest*.yml[.sig], SHA256SUMS)`);
    return kind;
  }

  private readRecord(name: string): UploadState | null {
    try {
      const state = JSON.parse(readFileSync(this.record(name), 'utf8')) as UploadState;
      const have = existsSync(this.part(name)) ? statSync(this.part(name)).size : 0;
      return { ...state, received: Math.min(state.received, have) };
    } catch {
      return null;
    }
  }

  private sums(): Map<string, string> {
    const file = join(this.dir, 'SHA256SUMS');
    return existsSync(file) ? parseSums(readFileSync(file, 'utf8')) : new Map();
  }

  private writeSums(sums: Map<string, string>): void {
    writeFileAtomic(join(this.dir, 'SHA256SUMS'), formatSums(sums), 0o644);
  }

  status(name: string): PublishStatus {
    this.check(name);
    const path = join(this.dir, name);
    const file = existsSync(path) ? { size: statSync(path).size, sha256: this.sums().get(name) ?? null } : null;
    return { name, file, upload: this.readRecord(name) };
  }

  /**
   * One chunk of `name`. The first call (offset 0) names the whole file's `size` and `sha256`; a call at another
   * offset must match what the server has (`received`), else 409 with the right offset. The last chunk completes it.
   */
  async put(name: string, opts: { offset: number; size: number; sha256: string; keep?: number }, chunk: Buffer): Promise<PutResult> {
    const kind = this.check(name);
    const sha = opts.sha256.toLowerCase();
    if (!HEX64.test(sha)) throw new ApiError(400, 'invalid_request', 'sha256: the hex sha256 of the whole file (?sha256=)');
    if (!Number.isInteger(opts.size) || opts.size < 0 || opts.size > PUBLISH_MAX_BYTES) throw new ApiError(400, 'invalid_request', `size: the whole file's size in bytes, at most ${PUBLISH_MAX_BYTES}`);
    if (chunk.length > PUBLISH_CHUNK_BYTES) throw new ApiError(413, 'payload_too_large', `send at most ${PUBLISH_CHUNK_BYTES} bytes per chunk`);
    if (this.busy.has(name)) throw new ApiError(409, 'conflict', `${name} is being written by another request; try again`);
    this.busy.add(name);
    try {
      mkdirSync(this.partDir(), { recursive: true });
      let state = this.readRecord(name);
      if (opts.offset === 0 && (!state || state.size !== opts.size || state.sha256 !== sha || state.received > 0)) {
        // A fresh start (or a different file under the same name): drop what was there.
        rmSync(this.part(name), { force: true });
        state = { size: opts.size, sha256: sha, received: 0 };
        writeFileAtomic(this.record(name), JSON.stringify(state), 0o600);
      }
      if (!state) throw new ApiError(409, 'conflict', `no upload of ${name} in progress: start at offset 0`);
      if (state.size !== opts.size || state.sha256 !== sha) throw new ApiError(409, 'conflict', `an upload of ${name} with another size or sha256 is in progress: start again at offset 0`);
      if (opts.offset !== state.received) throw new ApiError(409, 'conflict', `offset ${opts.offset} does not match the ${state.received} bytes received; go on from ${state.received}`);
      if (state.received + chunk.length > state.size) throw new ApiError(400, 'invalid_request', 'the chunk goes past the end of the file');
      if (chunk.length > 0) {
        const fd = openSync(this.part(name), 'a');
        try {
          writeSync(fd, chunk);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        state.received += chunk.length;
        writeFileAtomic(this.record(name), JSON.stringify(state), 0o600);
      }
      if (state.received < state.size) return { name, size: state.size, received: state.received, complete: false, sha256: null, removed: [] };
      if (state.size === 0) writeFileAtomic(this.part(name), Buffer.alloc(0), 0o644);
      const actual = await sha256File(this.part(name));
      if (actual !== state.sha256) {
        rmSync(this.part(name), { force: true });
        rmSync(this.record(name), { force: true });
        throw new ApiError(422, 'invalid_request', `${name}: the received file has sha256 ${actual}, not ${state.sha256}; it was discarded, upload it again`);
      }
      const removed = this.finish(name, kind, this.part(name), actual, opts.keep);
      rmSync(this.record(name), { force: true });
      return { name, size: state.size, received: state.size, complete: true, sha256: actual, removed };
    } finally {
      this.busy.delete(name);
    }
  }

  /** Publish a local file (the CLI on the server). Same checks as an upload. */
  async publishFile(source: string, name: string, keep?: number): Promise<{ sha256: string; removed: string[] }> {
    const kind = this.check(name);
    mkdirSync(this.partDir(), { recursive: true });
    const temp = this.part(name);
    copyFileSync(source, temp);
    const sha = await sha256File(temp);
    const removed = this.finish(name, kind, temp, sha, keep);
    return { sha256: sha, removed };
  }

  private finish(name: string, kind: PublishKind, partFile: string, sha: string, keep = 2): string[] {
    if (kind === 'sums') {
      // Merge: keep the lines that describe files that are here, with the hash they really have.
      const uploaded = parseSums(readFileSync(partFile, 'utf8'));
      rmSync(partFile, { force: true });
      const sums = this.sums();
      for (const [file, hash] of uploaded) {
        if (!publishKind(file) || publishKind(file) === 'sums' || !existsSync(join(this.dir, file))) continue;
        const known = sums.get(file);
        if (known && known !== hash) throw new ApiError(422, 'invalid_request', `SHA256SUMS names ${hash} for ${file}, but the published file has ${known}`);
        sums.set(file, hash);
      }
      this.writeSums(sums);
      return [];
    }
    if (kind === 'feed' || kind === 'feedsig') {
      this.keepFeed(name, kind, partFile);
      return [];
    }
    renameSync(partFile, join(this.dir, name));
    if (kind !== 'artifact') return [];
    const sums = this.sums();
    sums.set(name, sha);
    const removed = this.prune(Math.max(1, Math.min(50, Math.floor(keep))), sums);
    this.writeSums(sums);
    return removed;
  }

  /** Put a latest*.yml or its .sig in place, with a copy under `.feeds/<version>/`. */
  private keepFeed(name: string, kind: 'feed' | 'feedsig', partFile: string): void {
    const ymlName = kind === 'feed' ? name : name.slice(0, -4);
    const ymlText = kind === 'feed' ? readFileSync(partFile, 'utf8') : existsSync(join(this.dir, ymlName)) ? readFileSync(join(this.dir, ymlName), 'utf8') : null;
    if (ymlText === null) {
      rmSync(partFile, { force: true });
      throw new ApiError(409, 'conflict', `publish ${ymlName} before its signature ${name}`);
    }
    const version = /^version:\s*['"]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)['"]?\s*$/m.exec(ymlText)?.[1] ?? null;
    if (kind === 'feed') {
      // A new feed makes the old signature wrong: it goes until the new one is published.
      rmSync(join(this.dir, `${name}.sig`), { force: true });
    }
    renameSync(partFile, join(this.dir, name));
    if (!version) return;
    const kept = join(this.dir, KEPT_FEEDS_DIR, version);
    mkdirSync(kept, { recursive: true });
    if (kind === 'feed') rmSync(join(kept, `${name}.sig`), { force: true });
    copyFileSync(join(this.dir, name), join(kept, name));
  }

  /** Keep the newest `keep` versions; remove older versions' files and their checksum lines. */
  private prune(keep: number, sums: Map<string, string>): string[] {
    const names = readdirSync(this.dir).filter((n) => versionOf(n) !== null);
    const versions = [...new Set(names.map((n) => versionOf(n)!))].sort((a, b) => compareVersions(b, a));
    const old = new Set(versions.slice(keep));
    const removed: string[] = [];
    for (const n of names) {
      if (!old.has(versionOf(n)!)) continue;
      rmSync(join(this.dir, n), { force: true });
      sums.delete(n);
      removed.push(n);
    }
    for (const n of [...sums.keys()]) if (!existsSync(join(this.dir, n))) sums.delete(n);
    for (const v of old) rmSync(join(this.dir, KEPT_FEEDS_DIR, v), { recursive: true, force: true });
    return removed;
  }

  /** Remove a published file (and an upload of it in progress) and its checksum line. */
  remove(name: string): { removed: boolean } {
    this.check(name);
    const had = existsSync(join(this.dir, name));
    rmSync(join(this.dir, name), { force: true });
    rmSync(this.part(name), { force: true });
    rmSync(this.record(name), { force: true });
    if (name !== 'SHA256SUMS') {
      const sums = this.sums();
      if (sums.delete(name)) this.writeSums(sums);
    }
    return { removed: had };
  }
}
