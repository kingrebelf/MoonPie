import { describe, expect, it } from 'vitest';
import {
  artifactFor,
  capability,
  checkUpdateUrl,
  derivedFeedUrl,
  describeFeedError,
  downloadUrl,
  firstWorking,
  installKind,
  isLocalHost,
  latestYmlName,
  parseGitHubRepo,
  parseLatestYml,
  releaseNotesText,
  sameFeed,
  feedAllowsAutoUpdate,
  serverFeedProblem,
  updateSources,
  type Feed,
} from '../src/shared/updates';
import { defaultSettings, migrateSettings } from '../src/shared/settings';
import { checkFeeds, compareVersions, feedYmlUrl, NO_FEED, type FetchText } from '../src/shared/updates';
import { SETTINGS_VERSION } from '../src/shared/types';

const GH = { owner: 'acme', repo: 'Moon-pie' };

describe('install kind and capability matrix', () => {
  const base = { arch: 'x64', packaged: true };
  it('tells installs apart', () => {
    expect(installKind({ ...base, platform: 'win32' })).toBe('nsis');
    expect(installKind({ ...base, platform: 'win32', portableFile: 'D:\\Moon-Pie.exe' })).toBe('portable');
    expect(installKind({ ...base, platform: 'linux', appImage: '/home/me/Moon-Pie.AppImage' })).toBe('appimage');
    expect(installKind({ ...base, platform: 'linux', packageType: 'deb\n' })).toBe('deb');
    expect(installKind({ ...base, platform: 'linux', packageType: 'rpm' })).toBe('rpm');
    expect(installKind({ ...base, platform: 'linux', appImage: '/x.AppImage', packageType: 'deb' })).toBe('appimage');
    expect(installKind({ ...base, platform: 'linux' })).toBe('other');
    expect(installKind({ ...base, platform: 'darwin', signed: true })).toBe('mac-signed');
    expect(installKind({ ...base, platform: 'darwin' })).toBe('mac-unsigned');
    expect(installKind({ ...base, packaged: false, platform: 'win32' })).toBe('dev');
  });
  it('self-updates only where the platform allows it', () => {
    const self = ['nsis', 'appimage', 'mac-signed'] as const;
    for (const kind of ['nsis', 'portable', 'appimage', 'deb', 'rpm', 'mac-signed', 'mac-unsigned', 'other', 'dev'] as const) {
      const c = capability(kind, '0.2.0', 'arm64');
      expect(c.selfUpdate, kind).toBe((self as readonly string[]).includes(kind));
      if (!c.selfUpdate && kind !== 'dev') expect(c.manual, kind).not.toBeNull();
    }
    expect(capability('deb', '0.2.0', 'x64').manual).toMatchObject({ file: 'Moon-Pie-0.2.0-linux-amd64.deb', command: 'sudo apt install ./Moon-Pie-0.2.0-linux-amd64.deb' });
    expect(capability('portable', '0.2.0', 'x64').manual?.file).toBe('Moon-Pie-0.2.0-win-x64-portable.exe');
    expect(capability('mac-unsigned', '0.2.0', 'arm64').manual?.file).toBe('Moon-Pie-0.2.0-mac-arm64.dmg');
    expect(capability('mac-unsigned', '0.2.0', 'x64').manual?.file).toBe('Moon-Pie-0.2.0-mac-x64.dmg');
    expect(artifactFor('nsis', '1.0.0', 'x64')).toBe('Moon-Pie-1.0.0-win-x64-setup.exe');
    expect(artifactFor('appimage', '1.0.0', 'x64')).toBe('Moon-Pie-1.0.0-linux-x64.AppImage');
    expect(artifactFor('rpm', '1.0.0', 'x64')).toBe('Moon-Pie-1.0.0-linux-x86_64.rpm');
  });
});

describe('feeds', () => {
  it('derives the feed from the server and follows the source setting', () => {
    // One public path: the server serves web.downloads_dir at /downloads/<name>, the feed is <server>/downloads/.
    expect(derivedFeedUrl('https://ai.example.com/')).toBe('https://ai.example.com/downloads/');
    const opts = { serverUrl: 'https://ai.example.com', customUrl: null, github: GH };
    expect(updateSources('auto', opts)).toEqual([{ kind: 'server', url: 'https://ai.example.com/downloads/' }, { kind: 'github', ...GH }]);
    expect(updateSources('server', opts)).toEqual([{ kind: 'server', url: 'https://ai.example.com/downloads/' }]);
    // A "custom" address that is only the server's own feed (or the old /downloads/desktop default) is the derived one.
    for (const same of ['https://ai.example.com/downloads', 'https://ai.example.com/downloads/', 'https://ai.example.com/downloads/desktop', 'https://ai.example.com/downloads/desktop/']) {
      expect(updateSources('server', { ...opts, customUrl: same }), same).toEqual([{ kind: 'server', url: 'https://ai.example.com/downloads/' }]);
    }
    expect(updateSources('github', opts)).toEqual([{ kind: 'github', ...GH }]);
    expect(updateSources('off', opts)).toEqual([]);
    expect(updateSources('auto', { ...opts, customUrl: 'https://cdn.example.com/mp' })[0]).toEqual({ kind: 'server', url: 'https://cdn.example.com/mp/' });
    expect(updateSources('auto', { serverUrl: null, customUrl: null, github: null })).toEqual([]);
    expect(updateSources('auto', { serverUrl: null, customUrl: null, github: GH })).toEqual([{ kind: 'github', ...GH }]);
  });
  it('checks the server-derived feed like a typed one: no plain http to a public host', () => {
    const opts = { customUrl: null, github: GH };
    expect(updateSources('auto', { ...opts, serverUrl: 'http://ai.example.com' })).toEqual([{ kind: 'github', ...GH }]);
    expect(updateSources('server', { ...opts, serverUrl: 'http://ai.example.com' })).toEqual([]);
    expect(serverFeedProblem({ serverUrl: 'http://ai.example.com', customUrl: null })).toMatch(/Plain http/);
    expect(serverFeedProblem({ serverUrl: 'https://ai.example.com', customUrl: null })).toBeNull();
    expect(serverFeedProblem({ serverUrl: 'https://ai.example.com', customUrl: 'http://cdn.example.com/x' })).toMatch(/Plain http/);
    // This computer and the local network may use plain http.
    for (const lan of ['http://127.0.0.1:8080', 'http://192.168.1.20', 'http://10.0.0.2', 'http://moonpie.local']) {
      expect(updateSources('server', { ...opts, serverUrl: lan }), lan).toEqual([{ kind: 'server', url: `${lan}/downloads/` }]);
    }
  });
  it('never downloads or installs from a plain-http feed by itself', () => {
    expect(feedAllowsAutoUpdate({ kind: 'server', url: 'https://ai.example.com/downloads/' })).toBe(true);
    expect(feedAllowsAutoUpdate({ kind: 'github', ...GH })).toBe(true);
    expect(feedAllowsAutoUpdate({ kind: 'server', url: 'http://192.168.1.20/downloads/' })).toBe(false);
    expect(feedAllowsAutoUpdate({ kind: 'server', url: 'not a url' })).toBe(false);
    expect(feedAllowsAutoUpdate(null)).toBe(false);
  });
  it('parses the repository field', () => {
    expect(parseGitHubRepo('https://github.com/acme/Moon-pie.git')).toEqual(GH);
    expect(parseGitHubRepo('git+https://github.com/acme/Moon-pie.git')).toEqual(GH);
    expect(parseGitHubRepo('git@github.com:acme/Moon-pie.git')).toEqual(GH);
    expect(parseGitHubRepo('acme/Moon-pie')).toEqual(GH);
    expect(parseGitHubRepo('https://gitlab.com/acme/x')).toBeNull();
    expect(parseGitHubRepo('')).toBeNull();
  });
  it('falls back to GitHub when the server feed is missing, and reports every failure when none answers', async () => {
    const feeds = updateSources('auto', { serverUrl: 'https://ai.example.com', customUrl: null, github: GH });
    const tried: string[] = [];
    const ok = await firstWorking(feeds, async (f: Feed) => {
      tried.push(f.kind);
      if (f.kind === 'server') throw new Error('HttpError: 404 Not Found\n"method: GET url: https://ai.example.com/downloads/desktop/latest-linux.yml"');
      return '0.2.0';
    });
    expect(tried).toEqual(['server', 'github']);
    expect(ok.feed?.kind).toBe('github');
    expect(ok.skipped[0]!.error).toBe(NO_FEED);
    const none = await firstWorking(feeds, async () => {
      throw new Error('net::ERR_NAME_NOT_RESOLVED');
    });
    expect(none.feed).toBeNull();
    expect(none.skipped.map((s) => s.error.startsWith('not reachable'))).toEqual([true, true]);
    const first = await firstWorking(feeds, async (f) => f.kind);
    expect(first.feed?.kind).toBe('server');
    expect(describeFeedError('plain')).toBe('plain');
  });
  it('points manual downloads at the feed that answered', () => {
    expect(downloadUrl({ kind: 'server', url: 'https://ai.example.com/downloads/desktop/' }, '0.2.0', 'Moon-Pie-0.2.0-linux-amd64.deb')).toBe('https://ai.example.com/downloads/Moon-Pie-0.2.0-linux-amd64.deb');
    expect(downloadUrl({ kind: 'github', ...GH }, '0.2.0', 'Moon-Pie-0.2.0-mac-arm64.dmg')).toBe('https://github.com/acme/Moon-pie/releases/download/v0.2.0/Moon-Pie-0.2.0-mac-arm64.dmg');
  });
});

describe('custom update address', () => {
  it('accepts https anywhere and http only on this computer or the LAN', () => {
    for (const ok of ['https://cdn.example.com/moonpie/', 'http://127.0.0.1:7700/downloads/desktop', 'http://localhost:7700/x', 'http://[::1]:7700/', 'http://10.1.2.3/', 'http://172.16.0.9/', 'http://172.31.255.1/', 'http://192.168.1.20:7700/', 'http://nas.local/']) expect(checkUpdateUrl(ok), ok).toBeNull();
    for (const bad of ['http://example.com/', 'http://172.32.0.1/', 'http://8.8.8.8/', 'ftp://x.local/', 'https://u:p@example.com/', 'https://example.com/?a=1', 'nonsense', '']) expect(checkUpdateUrl(bad), bad).not.toBeNull();
    expect(isLocalHost('192.168.300.1')).toBe(false);
    expect(sameFeed('https://a.example.com/downloads/desktop', 'https://a.example.com/downloads/desktop/')).toBe(true);
  });
});

describe('latest*.yml', () => {
  it('names the file per system and reads it', () => {
    expect(latestYmlName('win32')).toBe('latest.yml');
    expect(latestYmlName('darwin')).toBe('latest-mac.yml');
    expect(latestYmlName('linux')).toBe('latest-linux.yml');
    const yml = `version: 0.1.1
files:
  - url: Moon-Pie-0.1.1-linux-x64.AppImage
    sha512: abc==
    size: 1
  - url: Moon-Pie-0.1.1-linux-amd64.deb
    sha512: def==
    size: 2
path: Moon-Pie-0.1.1-linux-x64.AppImage
sha512: abc==
releaseDate: '2026-11-24T06:03:40.711Z'
`;
    expect(parseLatestYml(yml)).toEqual({ version: '0.1.1', files: ['Moon-Pie-0.1.1-linux-x64.AppImage', 'Moon-Pie-0.1.1-linux-amd64.deb'], releaseDate: '2026-11-24T06:03:40.711Z' });
    expect(parseLatestYml("version: '1.2.3-beta.1'\npath: a.exe\n")).toEqual({ version: '1.2.3-beta.1', files: ['a.exe'], releaseDate: null });
    expect(parseLatestYml('<html>404</html>')).toBeNull();
  });
  it('turns release notes into text', () => {
    expect(releaseNotesText('<p>Fixes</p><ul><li>one &amp; two</li></ul>')).toBe('Fixes\n• one & two');
    expect(releaseNotesText([{ version: '0.2.0', note: 'New' }])).toBe('0.2.0\nNew');
    expect(releaseNotesText(null)).toBeNull();
  });
});

describe('settings version 4', () => {
  const v3 = (updates: unknown, url = 'https://ai.example.com') => ({
    version: 3,
    onboarded: true,
    activeServerId: 's1',
    servers: [{ id: 's1', name: 'Home', url, keyTail: 'abcd', hasKey: true, scopes: [], lastOkAt: null }],
    updates,
  });
  it('turns updates on and drops an address that only repeats the derived one', () => {
    const r = migrateSettings(v3({ enabled: false, url: null }));
    expect(r.settings.version).toBe(SETTINGS_VERSION);
    expect(SETTINGS_VERSION).toBe(4);
    expect(r.settings.updates).toEqual({ source: 'auto', channel: 'stable', autoDownload: true });
    expect(r.settings.servers[0]!.updateUrl).toBeNull();
    expect(migrateSettings(v3({ enabled: true, url: 'https://ai.example.com/downloads/desktop' })).settings.servers[0]!.updateUrl).toBeNull();
  });
  it('keeps a different address as the active profile custom address', () => {
    const r = migrateSettings(v3({ enabled: true, url: 'https://cdn.example.com/moonpie' }));
    expect(r.settings.servers[0]!.updateUrl).toBe('https://cdn.example.com/moonpie');
    expect(r.migrated).toBe(true);
    // An address the new check refuses (public plain http) is not carried over.
    expect(migrateSettings(v3({ enabled: true, url: 'http://cdn.example.com/moonpie' })).settings.servers[0]!.updateUrl).toBeNull();
  });
  it('defaults and bad values', () => {
    expect(defaultSettings().updates).toEqual({ source: 'auto', channel: 'stable', autoDownload: true });
    const r = migrateSettings({ ...defaultSettings(), updates: { source: 'nope', channel: 1, autoDownload: 'x' } });
    expect(r.settings.updates).toEqual({ source: 'auto', channel: 'stable', autoDownload: true });
  });
});

describe('the 404 a portable exe saw (feed at /downloads, latest.yml not served)', () => {
  const server = 'https://ai.example.com';
  const feeds = updateSources('auto', { serverUrl: server, customUrl: 'https://ai.example.com/downloads', github: null });
  const yml = 'version: 0.1.1\nfiles:\n  - url: Moon-Pie-0.1.1-win-x64-portable.exe\n    sha512: x\n    size: 1\npath: Moon-Pie-0.1.1-win-x64-portable.exe\n';

  it('asks the server for latest.yml next to the installers, at /downloads/latest.yml', () => {
    expect(feeds).toEqual([{ kind: 'server', url: 'https://ai.example.com/downloads/' }]);
    expect(feedYmlUrl(feeds[0]!, 'win32')).toBe('https://ai.example.com/downloads/latest.yml');
    expect(feedYmlUrl({ kind: 'github', ...GH }, 'darwin')).toBe('https://github.com/acme/Moon-pie/releases/latest/download/latest-mac.yml');
  });

  it('says "no update feed published yet" instead of an HttpError when the server has none (the old server: 404)', async () => {
    const r = await checkFeeds(feeds, 'win32', '0.1.0', async () => ({ status: 404, text: '{"error":{"code":"not_found","message":"no such download"}}' }));
    expect(r.found).toBe(false);
    if (!r.found) {
      expect(r.noFeed).toBe(true);
      expect(r.message).toBe(NO_FEED);
      expect(r.message).not.toMatch(/HttpError/);
    }
  });

  it('reads the feed and offers the portable exe of the new version (the fixed server: 200)', async () => {
    const asked: string[] = [];
    const fetchText: FetchText = async (url) => (asked.push(url), { status: 200, text: yml });
    const r = await checkFeeds(feeds, 'win32', '0.1.0', fetchText);
    expect(asked).toEqual(['https://ai.example.com/downloads/latest.yml']);
    expect(r).toMatchObject({ found: true, version: '0.1.1', newer: true });
    if (r.found) {
      const manual = capability('portable', r.version, 'x64').manual!;
      expect(downloadUrl(r.feed, r.version, manual.file)).toBe('https://ai.example.com/downloads/Moon-Pie-0.1.1-win-x64-portable.exe');
    }
    const same = await checkFeeds(feeds, 'win32', '0.1.1', fetchText);
    expect(same).toMatchObject({ found: true, newer: false });
  });

  it('reports a real failure as one, and goes on to the next feed', async () => {
    const two = updateSources('auto', { serverUrl: server, customUrl: null, github: GH });
    const r = await checkFeeds(two, 'linux', '0.1.0', async (url) => (url.startsWith(server) ? { status: 404, text: '' } : { status: 200, text: yml }));
    expect(r).toMatchObject({ found: true, feed: { kind: 'github' } });
    const down = await checkFeeds(two, 'linux', '0.1.0', async () => {
      throw new Error('getaddrinfo ENOTFOUND ai.example.com');
    });
    expect(down).toMatchObject({ found: false, noFeed: false });
  });

  it('orders versions, pre-releases before their release', () => {
    expect(compareVersions('0.1.1', '0.1.0')).toBeGreaterThan(0);
    expect(compareVersions('0.2.0-beta.1', '0.2.0')).toBeLessThan(0);
    expect(compareVersions('0.2.0-beta.10', '0.2.0-beta.2')).toBeGreaterThan(0);
    expect(compareVersions('v1.0.0', '1.0.0')).toBe(0);
  });

  it('migrates the old free-text address that was only the server feed to "derived" (checkbox off)', () => {
    for (const url of ['https://ai.example.com/downloads', 'https://ai.example.com/downloads/desktop']) {
      const r = migrateSettings({ version: 3, onboarded: true, activeServerId: 'a', servers: [{ id: 'a', name: 'A', url: server }], updates: { enabled: false, url } });
      expect(r.settings.servers[0]!.updateUrl, url).toBeNull();
      expect(r.settings.updates.source).toBe('auto');
    }
  });
});
