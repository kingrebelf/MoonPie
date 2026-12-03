// scripts/rehash-desktop-feed.mjs: after an installer is signed outside electron-builder (SignPath), latest.yml and the
// blockmap must describe the signed bytes, or electron-updater rejects the download.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script without types
import { rehashFolder, rewriteFeed } from '../../../scripts/rehash-desktop-feed.mjs';
import { feedFiles } from '../src/main/feed-signature';

const b64sha512 = (buf: Buffer) => createHash('sha512').update(buf).digest('base64');
const quiet = { log: () => {} };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rehash-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function release() {
  const x64 = Buffer.alloc(200_000, 1);
  const arm = Buffer.alloc(150_000, 2);
  writeFileSync(join(dir, 'Moon-Pie-1.2.3-win-x64-setup.exe'), x64);
  writeFileSync(join(dir, 'Moon-Pie-1.2.3-win-arm64-setup.exe'), arm);
  const feed = [
    'version: 1.2.3',
    'files:',
    '  - url: Moon-Pie-1.2.3-win-x64-setup.exe',
    `    sha512: ${b64sha512(x64)}`,
    `    size: ${x64.length}`,
    '  - url: Moon-Pie-1.2.3-win-arm64-setup.exe',
    `    sha512: ${b64sha512(arm)}`,
    `    size: ${arm.length}`,
    'path: Moon-Pie-1.2.3-win-x64-setup.exe',
    `sha512: ${b64sha512(x64)}`,
    "releaseDate: '2026-12-01T10:00:00.000Z'",
    '',
  ].join('\n');
  writeFileSync(join(dir, 'latest.yml'), feed);
  return feed;
}

describe('rehash-desktop-feed', () => {
  it('leaves a matching feed alone and reports it as current', async () => {
    const feed = release();
    expect((await rehashFolder(dir, { check: true, ...quiet })).stale).toEqual([]);
    await rehashFolder(dir, quiet);
    expect(readFileSync(join(dir, 'latest.yml'), 'utf8')).toBe(feed);
  });

  it('rewrites sha512 and size of every file and the top-level path after the files were signed', async () => {
    const feed = release();
    // "Signing": a signature appended to both installers.
    appendFileSync(join(dir, 'Moon-Pie-1.2.3-win-x64-setup.exe'), Buffer.alloc(9000, 7));
    appendFileSync(join(dir, 'Moon-Pie-1.2.3-win-arm64-setup.exe'), Buffer.alloc(9000, 8));
    expect((await rehashFolder(dir, { check: true, ...quiet })).stale).toEqual(['latest.yml']);
    await rehashFolder(dir, quiet);
    const after = readFileSync(join(dir, 'latest.yml'), 'utf8');
    const x64 = readFileSync(join(dir, 'Moon-Pie-1.2.3-win-x64-setup.exe'));
    const arm = readFileSync(join(dir, 'Moon-Pie-1.2.3-win-arm64-setup.exe'));
    const parsed = feedFiles(after);
    expect(parsed.version).toBe('1.2.3');
    expect(parsed.files).toEqual([
      { url: 'Moon-Pie-1.2.3-win-x64-setup.exe', sha512: b64sha512(x64) },
      { url: 'Moon-Pie-1.2.3-win-arm64-setup.exe', sha512: b64sha512(arm) },
    ]);
    expect(parsed.sha512).toBe(b64sha512(x64));
    expect(after).toContain(`    size: ${x64.length}\n`);
    expect(after).toContain(`    size: ${arm.length}\n`);
    // Only the hash and size lines changed.
    expect(after.split('\n').length).toBe(feed.split('\n').length);
    expect(after).toContain("releaseDate: '2026-12-01T10:00:00.000Z'");
    expect((await rehashFolder(dir, { check: true, ...quiet })).stale).toEqual([]);
  });

  it('rebuilds the blockmap of a changed installer with electron-builder\'s own writer', async () => {
    release();
    writeFileSync(join(dir, 'Moon-Pie-1.2.3-win-x64-setup.exe.blockmap'), 'stale');
    appendFileSync(join(dir, 'Moon-Pie-1.2.3-win-x64-setup.exe'), Buffer.alloc(9000, 7));
    await rehashFolder(dir, quiet);
    const map = readFileSync(join(dir, 'Moon-Pie-1.2.3-win-x64-setup.exe.blockmap'));
    expect(map.toString()).not.toBe('stale');
    expect(map[0]).toBe(0x1f); // gzip, as electron-builder writes it
    expect(existsSync(join(dir, 'Moon-Pie-1.2.3-win-arm64-setup.exe.blockmap'))).toBe(false);
  });

  it('refuses to leave a feed signature that no longer matches', async () => {
    release();
    writeFileSync(join(dir, 'latest.yml.sig'), 'old\n');
    appendFileSync(join(dir, 'Moon-Pie-1.2.3-win-x64-setup.exe'), Buffer.alloc(10, 7));
    await expect(rehashFolder(dir, quiet)).rejects.toThrow(/latest\.yml\.sig/);
  });

  it('fails when the feed names a file that is missing', async () => {
    release();
    rmSync(join(dir, 'Moon-Pie-1.2.3-win-arm64-setup.exe'));
    await expect(rehashFolder(dir, quiet)).rejects.toThrow(/arm64-setup\.exe/);
  });

  it('only touches hash and size lines', () => {
    const facts = new Map([['a.exe', { sha512: 'NEW', size: 5 }]]);
    const out = rewriteFeed('version: 1\nfiles:\n  - url: a.exe\n    sha512: OLD\n    size: 1\npath: a.exe\nsha512: OLD\n', facts);
    expect(out.text).toBe('version: 1\nfiles:\n  - url: a.exe\n    sha512: NEW\n    size: 5\npath: a.exe\nsha512: NEW\n');
    expect(out.named).toEqual(['a.exe']);
  });
});
