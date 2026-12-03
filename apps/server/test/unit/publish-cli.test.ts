import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { publishDesktop } from '../../src/admin/publish-cli.js';
import { parseSums } from '../../src/admin/publish.js';

const sha = (data: string): string => createHash('sha256').update(data).digest('hex');

describe('moonpie-server publish-desktop --dir', () => {
  const home = mkdtempSync(join(tmpdir(), 'moonpie-pubcli-'));
  const downloads = join(home, 'downloads', 'desktop');
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('publishes the release files of a folder, merges SHA256SUMS, keeps the previous version', async () => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ web: { downloads_dir: downloads } }));
    const build = (version: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'moonpie-build-'));
      writeFileSync(join(dir, `Moon-Pie-${version}-linux-x64.AppImage`), `appimage ${version}`);
      writeFileSync(join(dir, `Moon-Pie-${version}-linux-amd64.deb`), `deb ${version}`);
      writeFileSync(join(dir, 'latest-linux.yml'), `version: ${version}\n`);
      writeFileSync(join(dir, 'builder-debug.yml'), 'not a release file');
      mkdirSync(join(dir, 'linux-unpacked'));
      return dir;
    };
    // A Windows build of 0.2.0 is already there (uploaded from a PC).
    mkdirSync(downloads, { recursive: true });
    writeFileSync(join(downloads, 'Moon-Pie-0.2.0-win-x64-setup.exe'), 'win');
    writeFileSync(join(downloads, 'SHA256SUMS'), `${sha('win')}  Moon-Pie-0.2.0-win-x64-setup.exe\n`);
    const lines: string[] = [];
    expect(await publishDesktop(home, build('0.1.0'), undefined, (l) => lines.push(l))).toBe(0);
    expect(await publishDesktop(home, build('0.2.0'), undefined, (l) => lines.push(l))).toBe(0);
    expect(lines.join('\n')).toMatch(/not release files, left out: builder-debug\.yml/);
    let sums = parseSums(readFileSync(join(downloads, 'SHA256SUMS'), 'utf8'));
    expect(sums.get('Moon-Pie-0.2.0-win-x64-setup.exe')).toBe(sha('win'));
    expect(sums.get('Moon-Pie-0.2.0-linux-amd64.deb')).toBe(sha('deb 0.2.0'));
    expect(sums.get('Moon-Pie-0.1.0-linux-amd64.deb')).toBe(sha('deb 0.1.0'));
    expect(readFileSync(join(downloads, 'latest-linux.yml'), 'utf8')).toBe('version: 0.2.0\n');
    expect(existsSync(join(downloads, 'builder-debug.yml'))).toBe(false);
    // A third version: 0.1.0 goes.
    expect(await publishDesktop(home, build('0.3.0'), undefined, () => undefined)).toBe(0);
    sums = parseSums(readFileSync(join(downloads, 'SHA256SUMS'), 'utf8'));
    expect(existsSync(join(downloads, 'Moon-Pie-0.1.0-linux-x64.AppImage'))).toBe(false);
    expect(sums.has('Moon-Pie-0.1.0-linux-x64.AppImage')).toBe(false);
    expect(existsSync(join(downloads, 'Moon-Pie-0.2.0-win-x64-setup.exe'))).toBe(true);
  });

  it('refuses without a folder or a downloads_dir', async () => {
    await expect(publishDesktop(home, undefined, undefined)).rejects.toThrow(/--dir/);
    const bare = mkdtempSync(join(tmpdir(), 'moonpie-pubcli-bare-'));
    writeFileSync(join(bare, 'config.json'), '{}');
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-build-'));
    writeFileSync(join(dir, 'latest.yml'), 'version: 1.0.0\n');
    await expect(publishDesktop(bare, dir, undefined)).rejects.toThrow(/web\.downloads_dir/);
    rmSync(bare, { recursive: true, force: true });
  });
});
