import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DownloadPublisher, publishKind } from '../../src/admin/publish.js';
import { keptFeed, parseReleasePath } from '../../src/admin/desktop-releases.js';

/** SEC-16: the publisher stores latest*.yml.sig (made on the build machine) and keeps each version's signed feed. */
describe('signed update feeds in the downloads folder', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'mp-sig-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const file = (dir: string, name: string, text: string) => {
    const p = join(dir, name);
    writeFileSync(p, text);
    return p;
  };
  const yml = (v: string) => `version: ${v}\nfiles:\n  - url: Moon-Pie-${v}-linux-x64.AppImage\n    sha512: abc\n    size: 3\npath: Moon-Pie-${v}-linux-x64.AppImage\nsha512: abc\n`;

  it('knows the signature names', () => {
    expect(publishKind('latest.yml.sig')).toBe('feedsig');
    expect(publishKind('latest-linux-arm64.yml.sig')).toBe('feedsig');
    expect(publishKind('latest-windows.yml.sig')).toBeNull();
    expect(publishKind('notes.sig')).toBeNull();
    expect(parseReleasePath('releases/0.6.0/latest-linux.yml.sig')).toEqual({ kind: 'feedsig', version: '0.6.0', name: 'latest-linux.yml.sig' });
  });

  it('takes a signature only after its feed, keeps both per version, and drops a stale one', async () => {
    const src = tmp();
    const out = tmp();
    const pub = new DownloadPublisher(out);
    await expect(pub.publishFile(file(src, 'a', 'sig0'), 'latest-linux.yml.sig')).rejects.toThrow(/before its signature/);
    await pub.publishFile(file(src, 'b', 'x'), 'Moon-Pie-0.6.0-linux-x64.AppImage');
    await pub.publishFile(file(src, 'c', yml('0.6.0')), 'latest-linux.yml');
    await pub.publishFile(file(src, 'd', 'sig1'), 'latest-linux.yml.sig');
    expect(readFileSync(join(out, 'latest-linux.yml.sig'), 'utf8')).toBe('sig1');
    expect(keptFeed(out, '0.6.0', 'latest-linux.yml')).toBe(yml('0.6.0'));
    expect(keptFeed(out, '0.6.0', 'latest-linux.yml.sig')).toBe('sig1');

    // A new version: its yml replaces the old signature at the top, the old version's signed feed stays.
    await pub.publishFile(file(src, 'e', 'y'), 'Moon-Pie-0.7.0-linux-x64.AppImage');
    await pub.publishFile(file(src, 'f', yml('0.7.0')), 'latest-linux.yml');
    expect(existsSync(join(out, 'latest-linux.yml.sig'))).toBe(false);
    expect(keptFeed(out, '0.6.0', 'latest-linux.yml.sig')).toBe('sig1');

    // keep = 2: a third version prunes 0.6.0 and its kept feeds.
    await pub.publishFile(file(src, 'g', 'z'), 'Moon-Pie-0.8.0-linux-x64.AppImage');
    expect(keptFeed(out, '0.6.0', 'latest-linux.yml')).toBeNull();
    expect(keptFeed(out, '../x', 'latest-linux.yml')).toBeNull();
  });
});
