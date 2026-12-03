import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnswersSchema, layoutOf } from '../src/answers.js';
import { plainUi } from '../src/ui.js';
import {
  fetchRelease, formatSha256Sums, githubRepoOf, installDesktopApps, isReleaseFile, parseSha256Sums, ReleaseError, staleFiles,
} from '../src/steps/desktop.js';
import { repo, resolveFor, tempDir } from './helpers.js';

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** A local imitation of the GitHub REST API: a public repo, a private one (404 without the token), a broken one. */
const files: Record<string, string> = {
  'Moon-Pie-0.3.0-win-x64-setup.exe': 'setup exe bytes',
  'Moon-Pie-0.3.0-win-x64-portable.exe': 'portable exe bytes',
  'Moon-Pie-0.3.0-mac-arm64.dmg': 'dmg arm bytes',
  'Moon-Pie-0.3.0-mac-x64.zip': 'zip x64 bytes',
  'Moon-Pie-0.3.0-linux-x64.AppImage': 'appimage bytes',
  'Moon-Pie-0.3.0-linux-amd64.deb': 'deb bytes',
  'Moon-Pie-0.3.0-linux-x64.AppImage.blockmap': 'blockmap',
  'latest-linux.yml': 'version: 0.3.0',
  'notes.txt': 'not part of it',
};
const sums = new Map(Object.entries(files).filter(([name]) => !name.endsWith('.yml') && name !== 'notes.txt').map(([name, body]) => [name, sha(body)]));
const TOKEN = 'ghp_secret_test_token_value';
let server: Server;
let api = '';
const seen: { path: string; auth: string | null; accept: string | null }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push({ path: url.pathname, auth: req.headers.authorization ?? null, accept: req.headers.accept ?? null });
    const release = /^\/repos\/(acme\/(public|private|broken))\/releases\/tags\/(.+)$/.exec(url.pathname);
    if (release) {
      const [, , kind, tag] = release;
      if (kind === 'private' && req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}');
      if (tag !== 'v0.3.0') return void res.writeHead(404).end('{}');
      const all = { ...files, SHA256SUMS: formatSha256Sums(kind === 'broken' ? new Map([...sums].map(([name, hash]) => [name, name.endsWith('.deb') ? '0'.repeat(64) : hash])) : sums) };
      const assets = Object.entries(all).map(([name, body], index) => ({ name, size: Buffer.byteLength(body), url: `${api}/repos/acme/${kind}/releases/assets/${index}` }));
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tag_name: tag, assets }));
    }
    const asset = /^\/repos\/acme\/(public|private|broken)\/releases\/assets\/(\d+)$/.exec(url.pathname);
    if (asset) {
      const [, kind, index] = asset;
      if (kind === 'private' && req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(404).end();
      if (req.headers.accept !== 'application/octet-stream') return void res.writeHead(415).end('asset metadata');
      const all = { ...files, SHA256SUMS: formatSha256Sums(kind === 'broken' ? new Map([...sums].map(([name, hash]) => [name, name.endsWith('.deb') ? '0'.repeat(64) : hash])) : sums) };
      const body = Object.values(all)[Number(index)];
      return void res.writeHead(200, { 'content-length': String(Buffer.byteLength(body ?? '')) }).end(body);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

describe('desktop app step: names, remotes, checksums', () => {
  it('reads owner/name from git remotes', () => {
    expect(githubRepoOf('git@github.com:acme/Moon-pie.git')).toBe('acme/Moon-pie');
    expect(githubRepoOf('https://github.com/acme/Moon-pie')).toBe('acme/Moon-pie');
    expect(githubRepoOf('https://token@github.com/acme/moon.pie.git\n')).toBe('acme/moon.pie');
    expect(githubRepoOf('ssh://git@github.com/acme/x.git')).toBe('acme/x');
    expect(githubRepoOf('git@gitlab.com:acme/x.git')).toBeNull();
  });
  it('takes only this version\'s installers, the feed and the sums', () => {
    expect(isReleaseFile('Moon-Pie-0.3.0-mac-arm64.dmg', '0.3.0')).toBe(true);
    expect(isReleaseFile('Moon-Pie-0.3.0-linux-x64.AppImage.blockmap', '0.3.0')).toBe(true);
    expect(isReleaseFile('latest-mac.yml', '0.3.0')).toBe(true);
    expect(isReleaseFile('latest-linux-arm64.yml', '0.3.0')).toBe(true);
    expect(isReleaseFile('Moon-Pie-0.3.0-win-arm64-setup.exe', '0.3.0')).toBe(true);
    expect(isReleaseFile('Moon-Pie-0.2.0-mac-arm64.dmg', '0.3.0')).toBe(false);
    expect(isReleaseFile('builder-debug.yml', '0.3.0')).toBe(false);
    expect(isReleaseFile('Moon-Pie-0.3.0-linux-x64.sh', '0.3.0')).toBe(false);
  });
  it('parses sha256sum output, with and without the binary marker', () => {
    const text = `${'a'.repeat(64)}  Moon-Pie-1.dmg\n${'B'.repeat(64)} *dist/Moon-Pie-1.exe\nnonsense\n`;
    expect([...parseSha256Sums(text)]).toEqual([['Moon-Pie-1.dmg', 'a'.repeat(64)], ['Moon-Pie-1.exe', 'b'.repeat(64)]]);
  });
});

describe('fetching a GitHub release (local fixture of the API)', () => {
  it('downloads every installer of a public release, verified, without a token', async () => {
    const dest = tempDir('release-public');
    const result = await fetchRelease({ repo: 'acme/public', version: '0.3.0', dest, apiUrl: api });
    expect(result.tag).toBe('v0.3.0');
    expect(result.files.map((file) => file.name).sort()).toEqual([...Object.keys(files).filter((name) => name !== 'notes.txt')].sort());
    for (const [name, body] of Object.entries(files)) if (name !== 'notes.txt') expect(readFileSync(join(dest, name), 'utf8')).toBe(body);
    expect(existsSync(join(dest, 'notes.txt'))).toBe(false);
    expect(parseSha256Sums(readFileSync(join(dest, 'SHA256SUMS'), 'utf8')).get('Moon-Pie-0.3.0-linux-amd64.deb')).toBe(sha('deb bytes'));
    expect(seen.filter((request) => request.path.includes('/acme/public/')).every((request) => request.auth === null)).toBe(true);
    // A second run keeps what is already right.
    const again = await fetchRelease({ repo: 'acme/public', version: '0.3.0', dest, apiUrl: api });
    expect(again.files.every((file) => file.result === 'present')).toBe(true);
  });

  it('says a private repository needs a token, and works with one', async () => {
    const dest = tempDir('release-private');
    const refused = await fetchRelease({ repo: 'acme/private', version: '0.3.0', dest, apiUrl: api }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ReleaseError);
    expect((refused as ReleaseError).needsToken).toBe(true);
    expect((refused as Error).message).toMatch(/private/);
    const result = await fetchRelease({ repo: 'acme/private', version: '0.3.0', dest, apiUrl: api, token: TOKEN });
    expect(result.files.length).toBe(8);
    expect(seen.filter((request) => request.path.includes('/acme/private/assets') || request.path.includes('/acme/private/releases/assets')).every((request) => request.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('refuses a file whose checksum does not match, and leaves nothing half-done in its place', async () => {
    const dest = tempDir('release-broken');
    const failed = await fetchRelease({ repo: 'acme/broken', version: '0.3.0', dest, apiUrl: api }).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ReleaseError);
    expect((failed as Error).message).toMatch(/does not match SHA256SUMS/);
    expect(existsSync(join(dest, 'Moon-Pie-0.3.0-linux-amd64.deb'))).toBe(false);
    expect(existsSync(join(dest, 'Moon-Pie-0.3.0-linux-amd64.deb.part'))).toBe(false);
  });

  it('reports a missing release', async () => {
    await expect(fetchRelease({ repo: 'acme/public', version: '9.9.9', dest: tempDir('release-none'), apiUrl: api })).rejects.toThrow(/no release v9\.9\.9/i);
  });
});

describe('the install step', () => {
  it('asks for a token for a private repository, stores it only in secrets/github-token, never prints it', async () => {
    const home = tempDir('desktop-home');
    const answers = AnswersSchema.parse({ home, repo, desktop: { source: 'release', repo: 'acme/private', version: '0.3.0', api_url: api, fallback_build: false } });
    const layout = layoutOf(answers, repo);
    mkdirSync(join(layout.home, 'downloads', 'desktop'), { recursive: true });
    writeFileSync(join(layout.home, 'downloads', 'desktop', 'Moon-Pie-0.2.0-linux-x64.AppImage'), 'previous');
    writeFileSync(join(layout.home, 'downloads', 'desktop', 'Moon-Pie-0.1.0-linux-x64.AppImage'), 'old');
    const lines: string[] = [];
    let asked = 0;
    const result = await installDesktopApps(answers, layout, plainUi({ assumeYes: true, write: (line) => lines.push(line) }), { dryRun: false, askToken: async () => ((asked += 1), TOKEN) });
    expect(asked).toBe(1);
    expect(result.source).toBe('release');
    expect(result.files).toContain('Moon-Pie-0.3.0-mac-arm64.dmg');
    const stored = join(layout.secrets, 'github-token');
    expect(readFileSync(stored, 'utf8').trim()).toBe(TOKEN);
    expect(statSync(stored).mode & 0o777).toBe(0o600);
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(lines.join('\n')).toContain('checked against SHA256SUMS');
    // The previous version stays (a rollback); the one before it is gone once the new one is in place.
    expect(staleFiles(result.dir, '0.3.0')).toEqual([]);
    expect(existsSync(join(result.dir, 'Moon-Pie-0.2.0-linux-x64.AppImage'))).toBe(true);
    expect(existsSync(join(result.dir, 'Moon-Pie-0.1.0-linux-x64.AppImage'))).toBe(false);
  });

  it('falls back to a local build when the release cannot be had (runner faked)', async () => {
    const home = tempDir('desktop-build');
    const fakeRepo = tempDir('desktop-repo');
    mkdirSync(join(fakeRepo, 'apps', 'desktop', 'release'), { recursive: true });
    writeFileSync(join(fakeRepo, 'apps', 'desktop', 'package.json'), JSON.stringify({ version: '0.4.0' }));
    const answers = AnswersSchema.parse({ home, repo: fakeRepo, desktop: { source: 'release', repo: 'acme/public', api_url: api } });
    const layout = layoutOf(answers, fakeRepo);
    const commands: string[] = [];
    const runner = async (cmd: string, args: string[]) => {
      commands.push(`${cmd} ${args.join(' ')}`);
      if (args.includes('dist:linux')) {
        writeFileSync(join(fakeRepo, 'apps', 'desktop', 'release', 'Moon-Pie-0.4.0-linux-x64.AppImage'), 'built appimage');
        writeFileSync(join(fakeRepo, 'apps', 'desktop', 'release', 'Moon-Pie-0.4.0-linux-amd64.deb'), 'built deb');
        writeFileSync(join(fakeRepo, 'apps', 'desktop', 'release', 'latest-linux.yml'), 'version: 0.4.0');
        writeFileSync(join(fakeRepo, 'apps', 'desktop', 'release', 'builder-debug.yml'), 'x');
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    };
    const result = await installDesktopApps(answers, layout, plainUi({ assumeYes: true, write: () => undefined }), { dryRun: false, runner });
    expect(result.source).toBe('build');
    expect(result.problems[0]).toMatch(/no release v0\.4\.0/i);
    expect(commands.at(-1)).toBe('npm run dist:linux -w @moonpie/desktop');
    expect(result.files.sort()).toEqual(['Moon-Pie-0.4.0-linux-amd64.deb', 'Moon-Pie-0.4.0-linux-x64.AppImage', 'latest-linux.yml']);
    expect(parseSha256Sums(readFileSync(join(result.dir, 'SHA256SUMS'), 'utf8')).get('Moon-Pie-0.4.0-linux-amd64.deb')).toBe(sha('built deb'));
  });

  it('points web.downloads_dir at the folder in the generated config, and not when skipped', () => {
    const home = tempDir('desktop-config');
    const on = resolveFor('none', { home, repo });
    expect(on.resolved.config.web.downloads_dir).toBe(join(on.layout.home, 'downloads', 'desktop'));
    const off = resolveFor('none', { home, repo, desktop: { source: 'skip' } });
    expect(off.resolved.config.web.downloads_dir).toBeNull();
  });
});
