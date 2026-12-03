import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { feedFiles, feedYml, parseReleasePath, releasesIndex } from '../../src/admin/desktop-releases.js';
import { isFeedFile } from '../../src/admin/downloads.js';
import { publishKind } from '../../src/admin/publish.js';
import { startTestServer, type TestServer } from '../helpers.js';

const sha512 = (data: string): string => createHash('sha512').update(data).digest('base64');

describe('desktop releases: pure helpers', () => {
  const names = [
    'Moon-Pie-0.4.1-linux-x64.AppImage',
    'Moon-Pie-0.4.1-linux-arm64.AppImage',
    'Moon-Pie-0.4.1-win-x64-setup.exe',
    'Moon-Pie-0.4.1-win-x64-setup.exe.blockmap',
    'Moon-Pie-0.4.0-linux-x64.AppImage',
    'Moon-Pie-0.4.0-win-x64-setup.exe',
    'Moon-Pie-0.4.0-win-arm64-setup.exe',
    'Moon-Pie-0.4.0-win-x64-portable.exe',
    'Moon-Pie-0.4.0-linux-amd64.deb',
    'latest.yml',
    'SHA256SUMS',
    'notes.txt',
  ];

  it('lists versions newest first, without blockmaps or feed files', () => {
    const index = releasesIndex(names);
    expect(index.versions.map((v) => v.version)).toEqual(['0.4.1', '0.4.0']);
    expect(index.versions[0]!.files).not.toContain('Moon-Pie-0.4.1-win-x64-setup.exe.blockmap');
    expect(index.versions[1]!.files).toContain('Moon-Pie-0.4.0-linux-amd64.deb');
  });

  it('picks the files each feed lists', () => {
    expect(feedFiles('latest.yml', '0.4.0', names)).toEqual(['Moon-Pie-0.4.0-win-arm64-setup.exe', 'Moon-Pie-0.4.0-win-x64-setup.exe']);
    expect(feedFiles('latest-linux.yml', '0.4.1', names)).toEqual(['Moon-Pie-0.4.1-linux-x64.AppImage']);
    expect(feedFiles('latest-linux-arm64.yml', '0.4.1', names)).toEqual(['Moon-Pie-0.4.1-linux-arm64.AppImage']);
    expect(feedFiles('latest-linux-arm64.yml', '0.4.0', names)).toEqual([]);
    // No Mac feed (no Mac to test a rollback on), nothing for odd names or versions.
    expect(feedFiles('latest-mac.yml', '0.4.0', names)).toBeNull();
    expect(feedFiles('constructor', '0.4.0', names)).toBeNull();
    expect(feedFiles('latest.yml', '0.4', names)).toBeNull();
    expect(feedFiles('latest.yml', '0.4.0.*', names)).toBeNull();
  });

  it('writes the feed the way electron-builder does', () => {
    const yml = feedYml('0.4.0', [{ name: 'Moon-Pie-0.4.0-linux-x64.AppImage', size: 12, sha512: 'abc==', mtimeMs: Date.UTC(2026, 0, 2) }]);
    expect(yml).toBe("version: 0.4.0\nfiles:\n  - url: Moon-Pie-0.4.0-linux-x64.AppImage\n    sha512: abc==\n    size: 12\npath: Moon-Pie-0.4.0-linux-x64.AppImage\nsha512: abc==\nreleaseDate: '2026-01-02T00:00:00.000Z'\n");
  });

  it('parses only safe release paths', () => {
    expect(parseReleasePath('releases.json')).toEqual({ kind: 'index' });
    expect(parseReleasePath('releases/0.4.0/latest-linux.yml')).toEqual({ kind: 'feed', version: '0.4.0', name: 'latest-linux.yml' });
    expect(parseReleasePath('releases/0.4.0/Moon-Pie-0.4.0-linux-x64.AppImage')).toEqual({ kind: 'file', version: '0.4.0', name: 'Moon-Pie-0.4.0-linux-x64.AppImage' });
    for (const bad of ['releases/0.4.0/Moon-Pie-0.4.1-linux-x64.AppImage', 'releases/../latest.yml', 'releases/0.4.0/../../etc/passwd', 'releases/0.4.0/SHA256SUMS', 'releases/0.4.0/notes.txt', 'releases/x/latest.yml', 'releases/0.4.0/a/latest.yml', 'releases/0.4.0/latest-mac.yml']) {
      expect(parseReleasePath(bad), bad).toBeNull();
    }
  });

  it('accepts the ARM64 Linux feed file everywhere a feed is accepted', () => {
    expect(isFeedFile('latest-linux-arm64.yml')).toBe(true);
    expect(publishKind('latest-linux-arm64.yml')).toBe('feed');
    expect(publishKind('Moon-Pie-0.4.0-linux-arm64.AppImage')).toBe('artifact');
    expect(publishKind('Moon-Pie-0.4.0-win-arm64-setup.exe')).toBe('artifact');
  });
});

describe('desktop releases: GET /downloads/releases*', () => {
  let server: TestServer;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'moonpie-releases-'));
    writeFileSync(join(dir, 'Moon-Pie-0.4.1-linux-x64.AppImage'), 'new appimage');
    writeFileSync(join(dir, 'Moon-Pie-0.4.0-linux-x64.AppImage'), 'old appimage');
    writeFileSync(join(dir, 'Moon-Pie-0.4.0-win-x64-setup.exe'), 'old setup');
    writeFileSync(join(dir, 'Moon-Pie-0.4.0-win-arm64-setup.exe'), 'old arm setup');
    writeFileSync(join(dir, 'Moon-Pie-0.4.0-linux-arm64.AppImage'), 'old arm appimage');
    writeFileSync(join(dir, 'latest-linux.yml'), 'version: 0.4.1\n');
    server = await startTestServer({ config: { web: { downloads_dir: dir } } });
  });
  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists the published versions without signing in', async () => {
    const res = await server.call('/downloads/releases.json');
    expect(res.status).toBe(200);
    expect(res.json.versions.map((v: { version: string }) => v.version)).toEqual(['0.4.1', '0.4.0']);
  });

  it('serves a feed for the previous version, with the real sha512 and size', async () => {
    const res = await server.call('/downloads/releases/0.4.0/latest-linux.yml');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('version: 0.4.0\n');
    expect(res.text).toContain(`sha512: ${sha512('old appimage')}`);
    expect(res.text).toContain('size: 12');
    expect(res.text).toContain('path: Moon-Pie-0.4.0-linux-x64.AppImage');
    // Both Windows installers in one feed (the updater picks the one for its CPU), and the ARM64 Linux feed.
    const win = await server.call('/downloads/releases/0.4.0/latest.yml');
    expect(win.text).toContain('url: Moon-Pie-0.4.0-win-x64-setup.exe');
    expect(win.text).toContain('url: Moon-Pie-0.4.0-win-arm64-setup.exe');
    expect((await server.call('/downloads/releases/0.4.0/latest-linux-arm64.yml')).text).toContain('Moon-Pie-0.4.0-linux-arm64.AppImage');
  });

  it('serves the version files under the feed path, and nothing else', async () => {
    const file = await server.call('/downloads/releases/0.4.0/Moon-Pie-0.4.0-linux-x64.AppImage');
    expect(file.status).toBe(200);
    expect(file.text).toBe('old appimage');
    expect(file.headers['content-disposition']).toContain('attachment');
    for (const path of [
      '/downloads/releases/0.4.1/latest.yml',
      '/downloads/releases/0.3.0/latest-linux.yml',
      '/downloads/releases/0.4.0/latest-mac.yml',
      '/downloads/releases/0.4.0/Moon-Pie-0.4.1-linux-x64.AppImage',
      '/downloads/releases/0.4.0/..%2F..%2Fetc%2Fpasswd',
      '/downloads/releases/0.4.0/latest-linux.yml/x',
    ]) {
      expect((await server.call(path)).status, path).toBe(404);
    }
    // Not on the public-api listener.
    expect((await server.call('/downloads/releases.json', { port: server.publicPort })).status).toBe(404);
  });
});
