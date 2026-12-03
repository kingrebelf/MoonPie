import { describe, expect, it } from 'vitest';
import {
  findPrevious,
  isHeld,
  parseGitHubReleases,
  parseReleasesIndex,
  pickPrevious,
  releasesIndexUrl,
  rollbackManual,
  rollbackMode,
  versionFeedUrl,
  versionFileUrl,
} from '../src/shared/rollback';
import { artifactFor, feedYmlUrl, latestYmlName, type Feed, type FetchText } from '../src/shared/updates';
import { applySettingsPatch, defaultSettings, migrateSettings } from '../src/shared/settings';
import { api } from '../src/shared/api';

const SERVER: Feed = { kind: 'server', url: 'https://ai.example.com/downloads/' };
const GH: Feed = { kind: 'github', owner: 'acme', repo: 'Moon-pie' };

describe('ARM64 builds: file and feed names', () => {
  it('names the ARM64 files the way electron-builder does', () => {
    expect(artifactFor('nsis', '0.5.0', 'arm64')).toBe('Moon-Pie-0.5.0-win-arm64-setup.exe');
    expect(artifactFor('portable', '0.5.0', 'arm64')).toBe('Moon-Pie-0.5.0-win-arm64-portable.exe');
    expect(artifactFor('appimage', '0.5.0', 'arm64')).toBe('Moon-Pie-0.5.0-linux-arm64.AppImage');
    expect(artifactFor('deb', '0.5.0', 'arm64')).toBe('Moon-Pie-0.5.0-linux-arm64.deb');
    expect(artifactFor('rpm', '0.5.0', 'arm64')).toBe('Moon-Pie-0.5.0-linux-aarch64.rpm');
    // x86-64 is unchanged.
    expect(artifactFor('nsis', '0.5.0', 'x64')).toBe('Moon-Pie-0.5.0-win-x64-setup.exe');
    expect(artifactFor('appimage', '0.5.0', 'x64')).toBe('Moon-Pie-0.5.0-linux-x64.AppImage');
    expect(artifactFor('deb', '0.5.0', 'x64')).toBe('Moon-Pie-0.5.0-linux-amd64.deb');
  });

  it('reads latest-linux-arm64.yml on ARM64 Linux, one latest.yml on Windows', () => {
    expect(latestYmlName('linux', 'arm64')).toBe('latest-linux-arm64.yml');
    expect(latestYmlName('linux', 'x64')).toBe('latest-linux.yml');
    expect(latestYmlName('linux')).toBe('latest-linux.yml');
    expect(latestYmlName('win32', 'arm64')).toBe('latest.yml');
    expect(feedYmlUrl(SERVER, 'linux', 'arm64')).toBe('https://ai.example.com/downloads/latest-linux-arm64.yml');
  });
});

describe('reinstall the previous version: what each install can do', () => {
  it('installer and AppImage reinstall themselves; portable, deb and rpm by hand; macOS and dev not at all', () => {
    expect(rollbackMode('nsis')).toBe('install');
    expect(rollbackMode('appimage')).toBe('install');
    expect(rollbackMode('portable')).toBe('manual');
    expect(rollbackMode('deb')).toBe('manual');
    expect(rollbackMode('rpm')).toBe('manual');
    expect(rollbackMode('mac-signed')).toBe('unsupported');
    expect(rollbackMode('mac-unsigned')).toBe('unsupported');
    expect(rollbackMode('dev')).toBe('unsupported');
  });

  it('gives the downgrade commands', () => {
    expect(rollbackManual('deb', '0.4.0', 'x64')?.command).toBe('sudo apt install --allow-downgrades ./Moon-Pie-0.4.0-linux-amd64.deb');
    expect(rollbackManual('rpm', '0.4.0', 'arm64')?.command).toBe('sudo dnf downgrade ./Moon-Pie-0.4.0-linux-aarch64.rpm');
    expect(rollbackManual('portable', '0.4.0', 'x64')).toMatchObject({ file: 'Moon-Pie-0.4.0-win-x64-portable.exe', command: null });
    expect(rollbackManual('nsis', '0.4.0', 'x64')).toBeNull();
  });
});

describe('reinstall the previous version: finding it', () => {
  const index = { versions: [{ version: '0.4.1', files: ['Moon-Pie-0.4.1-linux-x64.AppImage', 'Moon-Pie-0.4.1-win-x64-setup.exe'] }, { version: '0.4.0', files: ['Moon-Pie-0.4.0-linux-x64.AppImage'] }] };

  it('reads the server list and GitHub releases, and ignores junk', () => {
    expect(parseReleasesIndex(index).map((e) => e.version)).toEqual(['0.4.1', '0.4.0']);
    expect(parseReleasesIndex({ versions: [{ version: '../x' }, { version: '1.0.0', files: [1, 'a'] }] })).toEqual([{ version: '1.0.0', files: ['a'] }]);
    expect(parseReleasesIndex('nope')).toEqual([]);
    const gh = parseGitHubReleases([
      { tag_name: 'v0.4.1', assets: [{ name: 'Moon-Pie-0.4.1-win-x64-setup.exe' }] },
      { tag_name: 'v0.4.1-beta.1', prerelease: true, assets: [] },
      { tag_name: 'v0.4.0', draft: true, assets: [] },
      { tag_name: 'nightly', assets: [] },
    ]);
    expect(gh.map((r) => [r.version, r.prerelease])).toEqual([['0.4.1', false], ['0.4.1-beta.1', true]]);
  });

  it('picks the newest older version that has this computer’s file', () => {
    const entries = [
      { version: '0.5.0', files: ['a'] },
      { version: '0.4.1', files: ['Moon-Pie-0.4.1-linux-arm64.AppImage'] },
      { version: '0.4.0', files: ['Moon-Pie-0.4.0-linux-x64.AppImage'] },
      { version: '0.4.2-beta.1', files: ['Moon-Pie-0.4.2-beta.1-linux-x64.AppImage'] },
    ];
    const file = (v: string) => artifactFor('appimage', v, 'x64');
    expect(pickPrevious(entries, '0.5.0', { prerelease: false, file })).toBe('0.4.0');
    expect(pickPrevious(entries, '0.5.0', { prerelease: true, file })).toBe('0.4.2-beta.1');
    expect(pickPrevious(entries, '0.4.0', { prerelease: false, file })).toBeNull();
    expect(pickPrevious(entries, '0.5.0', { prerelease: false })).toBe('0.4.1');
  });

  it('feed and file addresses', () => {
    expect(releasesIndexUrl(SERVER)).toBe('https://ai.example.com/downloads/releases.json');
    expect(releasesIndexUrl({ kind: 'server', url: 'https://ai.example.com/downloads/desktop' })).toBe('https://ai.example.com/downloads/releases.json');
    expect(releasesIndexUrl(GH)).toBe('https://api.github.com/repos/acme/Moon-pie/releases?per_page=30');
    expect(versionFeedUrl(SERVER, '0.4.0')).toBe('https://ai.example.com/downloads/releases/0.4.0/');
    expect(versionFeedUrl(GH, '0.4.0')).toBe('https://github.com/acme/Moon-pie/releases/download/v0.4.0/');
    expect(versionFileUrl(SERVER, '0.4.0', 'Moon-Pie-0.4.0-linux-amd64.deb')).toBe('https://ai.example.com/downloads/releases/0.4.0/Moon-Pie-0.4.0-linux-amd64.deb');
  });

  it('falls back from a server without a version list to GitHub', async () => {
    const fetchText: FetchText = async (url) => {
      if (url.endsWith('/releases.json')) return { status: 404, text: '' };
      return { status: 200, text: JSON.stringify([{ tag_name: 'v0.4.1', assets: [{ name: 'Moon-Pie-0.4.1-win-x64-setup.exe' }] }, { tag_name: 'v0.4.0', assets: [{ name: 'Moon-Pie-0.4.0-win-x64-setup.exe' }] }]) };
    };
    const found = await findPrevious([SERVER, GH], { current: '0.4.1', prerelease: false, kind: 'nsis', arch: 'x64' }, fetchText);
    expect(found).toMatchObject({ found: true, version: '0.4.0', feed: GH });
    expect(found.skipped).toHaveLength(1);
  });

  it('says why when nothing older is there', async () => {
    const fetchText: FetchText = async () => ({ status: 200, text: JSON.stringify(index) });
    const found = await findPrevious([SERVER], { current: '0.4.1', prerelease: false, kind: 'nsis', arch: 'x64' }, fetchText);
    expect(found.found).toBe(false);
    if (!found.found) expect(found.message).toMatch(/no version older than 0\.4\.1/);
    const off = await findPrevious([], { current: '0.4.1', prerelease: false, kind: 'nsis', arch: 'x64' }, fetchText);
    expect(off).toMatchObject({ found: false });
  });

  it('a server feed finds the previous AppImage', async () => {
    const fetchText: FetchText = async () => ({ status: 200, text: JSON.stringify(index) });
    expect(await findPrevious([SERVER], { current: '0.4.1', prerelease: false, kind: 'appimage', arch: 'x64' }, fetchText)).toMatchObject({ found: true, version: '0.4.0' });
  });
});

describe('after going back: skipVersion holds the version left behind', () => {
  it('holds that version and older, not newer ones', () => {
    expect(isHeld('0.4.1', '0.4.1')).toBe(true);
    expect(isHeld('0.4.0', '0.4.1')).toBe(true);
    expect(isHeld('0.4.2', '0.4.1')).toBe(false);
    expect(isHeld('0.4.1', null)).toBe(false);
    expect(isHeld('0.4.1', 'junk')).toBe(false);
  });

  it('is kept in settings, dropped when invalid, and only cleared from the window', () => {
    const s = applySettingsPatch(defaultSettings(), { updates: { skipVersion: '0.4.1' } });
    expect(s.updates.skipVersion).toBe('0.4.1');
    expect(applySettingsPatch(s, { updates: { skipVersion: null } }).updates.skipVersion).toBeNull();
    expect(migrateSettings({ ...defaultSettings(), updates: { source: 'auto', channel: 'stable', autoDownload: true, skipVersion: '../../x' } }).settings.updates.skipVersion).toBeUndefined();
    const patch = api['settings.update'];
    expect(patch.schema.safeParse({ updates: { skipVersion: null } }).success).toBe(true);
    expect(patch.schema.safeParse({ updates: { skipVersion: '9.9.9' } }).success).toBe(false);
  });

  it('a rollback has to be confirmed', () => {
    const ch = api['updates.rollback'];
    expect(ch.schema.safeParse({ version: '0.4.0', confirm: true }).success).toBe(true);
    expect(ch.schema.safeParse({ version: '0.4.0' }).success).toBe(false);
    expect(ch.schema.safeParse({ version: '0.4.0', confirm: false }).success).toBe(false);
    expect(ch.schema.safeParse({ version: '../0.4.0', confirm: true }).success).toBe(false);
  });
});
