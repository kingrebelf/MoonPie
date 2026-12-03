import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DownloadsResponseSchema, USER_PREFERENCES_MAX_BYTES } from '@moonpie/shared';
import { describeArtifact } from '../../src/admin/downloads.js';
import { startGenServer, type GenServer } from '../generators/helpers.js';
import { CHAT, login, startTestServer, type TestServer } from '../helpers.js';

describe('what the web UI needs beyond the API: preferences, downloads, key-limit records', () => {
  let server: TestServer;
  let downloads: string;
  let owner: { cookie: string; csrf: string };
  let viewer: { cookie: string; csrf: string };

  beforeAll(async () => {
    downloads = mkdtempSync(join(tmpdir(), 'moonpie-downloads-'));
    writeFileSync(join(downloads, 'Moon-Pie-1.4.0-linux-x64.AppImage'), 'appimage bytes');
    writeFileSync(join(downloads, 'Moon-Pie-Setup-1.4.0-arm64.exe'), 'exe bytes');
    writeFileSync(join(downloads, 'notes.txt'), 'not an installer');
    writeFileSync(join(downloads, '.hidden.zip'), 'hidden');
    mkdirSync(join(downloads, 'nested.zip'));
    server = await startTestServer({ config: { web: { downloads_dir: downloads } } });
    await server.app.ctx.users.create('owner', 'owner-password-1', 'owner');
    await server.app.ctx.users.create('viewer', 'viewer-password-1', 'viewer');
    owner = await login(server, 'owner', 'owner-password-1');
    viewer = await login(server, 'viewer', 'viewer-password-1');
  });
  afterAll(async () => {
    await server.close();
    rmSync(downloads, { recursive: true, force: true });
  });

  it('stores preferences per user, for every role, and nothing without a session', async () => {
    expect((await server.call('/api/auth/preferences', { session: viewer })).json).toEqual({ preferences: {} });
    const theme = { theme: { palette: 'aurora', mode: 'dark', updated_at: 1 } };
    const put = await server.call('/api/auth/preferences', { method: 'PUT', session: viewer, body: { preferences: theme } });
    expect(put.status).toBe(200);
    expect(put.json).toEqual({ preferences: theme });
    expect((await server.call('/api/auth/preferences', { session: viewer })).json).toEqual({ preferences: theme });
    // Another user has their own.
    expect((await server.call('/api/auth/preferences', { session: owner })).json).toEqual({ preferences: {} });
    // A replace, not a merge: the client decides what to keep.
    await server.call('/api/auth/preferences', { method: 'PUT', session: viewer, body: { preferences: { other: 1 } } });
    expect((await server.call('/api/auth/preferences', { session: viewer })).json).toEqual({ preferences: { other: 1 } });

    expect((await server.call('/api/auth/preferences')).status).toBe(401);
    expect((await server.call('/api/auth/preferences', { key: server.createKey({ scopes: ['admin'] }).key })).status).toBe(403);
    expect((await server.call('/api/auth/preferences', { method: 'PUT', session: { cookie: viewer.cookie }, body: { preferences: {} } })).json.error.code).toBe('csrf_failed');
    expect((await server.call('/api/auth/preferences', { method: 'PUT', session: viewer, body: { preferences: [1] } })).status).toBe(400);
    expect((await server.call('/api/auth/preferences', { method: 'PUT', session: viewer, body: {} })).status).toBe(400);
    const big = await server.call('/api/auth/preferences', { method: 'PUT', session: viewer, body: { preferences: { blob: 'x'.repeat(USER_PREFERENCES_MAX_BYTES) } } });
    expect(big.status).toBe(413);
    expect((await server.call('/api/auth/preferences', { session: viewer })).json).toEqual({ preferences: { other: 1 } });
  });

  it('drops the preferences with the user', async () => {
    const temp = await server.app.ctx.users.create('temp', 'temp-password-1', 'viewer');
    const session = await login(server, 'temp', 'temp-password-1');
    await server.call('/api/auth/preferences', { method: 'PUT', session, body: { preferences: { a: 1 } } });
    server.app.ctx.users.delete(temp.id);
    expect(server.app.ctx.db.get('SELECT 1 FROM user_preferences WHERE user_id = ?', temp.id)).toBeUndefined();
  });

  it('lists published installers with size and sha256, to any signed-in user', async () => {
    const listing = await server.call('/api/system/downloads', { session: viewer });
    expect(listing.status).toBe(200);
    const parsed = DownloadsResponseSchema.parse(listing.json);
    expect(parsed.configured).toBe(true);
    expect(parsed.artifacts.map((artifact) => artifact.name)).toEqual(['Moon-Pie-1.4.0-linux-x64.AppImage', 'Moon-Pie-Setup-1.4.0-arm64.exe']);
    const [linux, windows] = parsed.artifacts;
    expect(linux).toMatchObject({ platform: 'linux', arch: 'x64', format: 'AppImage', version: '1.4.0', size_bytes: 14, url: '/downloads/Moon-Pie-1.4.0-linux-x64.AppImage' });
    expect(linux?.sha256).toBe(createHash('sha256').update('appimage bytes').digest('hex'));
    expect(windows).toMatchObject({ platform: 'windows', arch: 'arm64', format: 'exe', version: '1.4.0' });
    expect((await server.call('/api/system/downloads')).status).toBe(401);
  });

  it('serves the files as attachments, with ranges, and nothing else from the directory', async () => {
    const file = await server.call('/downloads/Moon-Pie-1.4.0-linux-x64.AppImage');
    expect(file.status).toBe(200);
    expect(file.text).toBe('appimage bytes');
    expect(file.headers['content-disposition']).toContain('attachment');
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    const range = await server.call('/downloads/Moon-Pie-1.4.0-linux-x64.AppImage', { headers: { range: 'bytes=0-7' } });
    expect(range.status).toBe(206);
    expect(range.text).toBe('appimage');
    for (const path of ['/downloads/notes.txt', '/downloads/.hidden.zip', '/downloads/nested.zip', '/downloads/missing.zip', '/downloads/..%2Fconfig.json', '/downloads/%2e%2e%2f%2e%2e%2fetc%2fpasswd', '/downloads/a/b.zip']) {
      expect((await server.call(path)).status, path).toBe(404);
    }
    // Not on the public-api listener.
    expect((await server.call('/downloads/Moon-Pie-1.4.0-linux-x64.AppImage', { port: server.publicPort })).status).toBe(404);
    expect((await server.call('/api/system/downloads', { port: server.publicPort, session: viewer })).status).toBe(404);
  });

  it('serves the old portable name, the desktop/ alias and the update feed, and never lets a 404 be cached', async () => {
    writeFileSync(join(downloads, 'Moon-Pie-0.1.0-x64-portable.exe'), 'portable bytes');
    writeFileSync(join(downloads, 'latest.yml'), 'version: 0.1.0');
    writeFileSync(join(downloads, 'Moon-Pie-0.1.0-x64-portable.exe.blockmap'), 'map');
    writeFileSync(join(downloads, 'SHA256SUMS'), 'sums');
    const exe = await server.call('/downloads/Moon-Pie-0.1.0-x64-portable.exe');
    expect(exe.status).toBe(200);
    expect(exe.text).toBe('portable bytes');
    expect((await server.call('/downloads/desktop/Moon-Pie-0.1.0-x64-portable.exe')).text).toBe('portable bytes');
    const feed = await server.call('/downloads/desktop/latest.yml');
    expect(feed.status).toBe(200);
    expect(feed.text).toBe('version: 0.1.0');
    expect(feed.headers['content-disposition']).toBeUndefined();
    expect((await server.call('/downloads/desktop/Moon-Pie-0.1.0-x64-portable.exe.blockmap')).status).toBe(200);
    // The scenario a portable exe hit: the app reads <server>/downloads/latest.yml, next to the installers. A server
    // that only knew installer extensions answered 404 there ("Cannot find channel latest.yml"). All feed files, at
    // the same path as the installers:
    writeFileSync(join(downloads, 'latest-mac.yml'), 'version: 0.1.0');
    writeFileSync(join(downloads, 'latest-linux.yml'), 'version: 0.1.0');
    for (const name of ['latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'Moon-Pie-0.1.0-x64-portable.exe.blockmap']) {
      const answer = await server.call(`/downloads/${name}`);
      expect(answer.status, name).toBe(200);
      expect(answer.headers['cache-control'], name).toContain('no-store');
    }
    expect(describeArtifact('latest.yml')).toBeNull(); // not an installer: never listed, only served
    expect((await server.call('/downloads/SHA256SUMS')).status).toBe(200);
    // Feed files are served, not listed.
    const names = DownloadsResponseSchema.parse((await server.call('/api/system/downloads', { session: viewer })).json).artifacts.map((a) => a.name);
    expect(names).toContain('Moon-Pie-0.1.0-x64-portable.exe');
    expect(names.some((name) => name.endsWith('.yml') || name.endsWith('.blockmap') || name === 'SHA256SUMS')).toBe(false);
    // The cause of the 404 seen behind Cloudflare: a 404 without Cache-Control was kept by the CDN and the browser.
    const missing = await server.call('/downloads/Moon-Pie-9.9.9-win-x64-setup.exe');
    expect(missing.status).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    expect(exe.headers['cache-control']).toContain('no-store');
    // Several ranges (electron-updater's differential download): multipart/byteranges, each part with its range.
    const multi = await server.call('/downloads/desktop/Moon-Pie-0.1.0-x64-portable.exe', { headers: { range: 'bytes=0-3, 9-13' } });
    expect(multi.status).toBe(206);
    const boundary = /boundary=(\S+)/.exec(String(multi.headers['content-type']))?.[1];
    expect(boundary).toBeTruthy();
    expect(multi.text).toContain('Content-Range: bytes 0-3/14');
    expect(multi.text).toContain('Content-Range: bytes 9-13/14');
    const parts = multi.text.split(`--${boundary}`).slice(1, -1).map((part) => part.split('\r\n\r\n')[1]?.replace(/\r\n$/, ''));
    expect(parts).toEqual(['port', 'bytes']);
    expect(Number(multi.headers['content-length'])).toBe(Buffer.byteLength(multi.text));
    expect((await server.call('/downloads/desktop/Moon-Pie-0.1.0-x64-portable.exe', { headers: { range: 'bytes=0-3, 99-120' } })).status).toBe(200);
    // Overlapping parts would send the file many times over in one answer: the whole file instead, once.
    for (const range of ['bytes=0-, 0-, 0-', 'bytes=0-5, 3-8', 'bytes=9-13, 0-3, 2-4']) {
      const whole = await server.call('/downloads/desktop/Moon-Pie-0.1.0-x64-portable.exe', { headers: { range } });
      expect(whole.status, range).toBe(200);
      expect(Number(whole.headers['content-length']), range).toBe(14);
    }
    for (const path of ['/downloads/desktop/../config.json', '/downloads/desktop/a/b.zip', '/downloads/latest.yml.bak', '/downloads/desktop/']) expect((await server.call(path)).status, path).toBe(404);
  });

  it('says so when nothing is published', async () => {
    const bare = await startTestServer();
    try {
      await bare.app.ctx.users.create('owner', 'owner-password-1', 'owner');
      const session = await login(bare, 'owner', 'owner-password-1');
      expect((await bare.call('/api/system/downloads', { session })).json).toEqual({ configured: false, artifacts: [] });
      expect((await bare.call('/downloads/x.zip')).status).toBe(404);
    } finally {
      await bare.close();
    }
  });

  it('reads platform, architecture and version from file names', () => {
    expect(describeArtifact('moonpie_2.0.1_amd64.deb')).toEqual({ platform: 'linux', arch: 'x64', format: 'deb', version: '2.0.1', variant: null });
    expect(describeArtifact('Moon-Pie-0.9.0-beta.2-mac-arm64.dmg')).toEqual({ platform: 'macos', arch: 'arm64', format: 'dmg', version: '0.9.0-beta.2', variant: null });
    expect(describeArtifact('moonpie-win.zip')).toEqual({ platform: 'windows', arch: null, format: 'zip', version: null, variant: null });
    expect(describeArtifact('moonpie-linux-aarch64.tar.gz')).toEqual({ platform: 'linux', arch: 'arm64', format: 'tar.gz', version: null, variant: null });
    expect(describeArtifact('readme.md')).toBeNull();
    // The release names (apps/desktop/electron-builder.config.cjs).
    const release: Record<string, unknown> = {
      'Moon-Pie-0.1.0-win-x64-setup.exe': { platform: 'windows', arch: 'x64', format: 'exe', version: '0.1.0', variant: 'installer' },
      'Moon-Pie-0.1.0-win-x64-portable.exe': { platform: 'windows', arch: 'x64', format: 'exe', version: '0.1.0', variant: 'portable' },
      'Moon-Pie-0.1.0-mac-arm64.dmg': { platform: 'macos', arch: 'arm64', format: 'dmg', version: '0.1.0', variant: null },
      'Moon-Pie-0.1.0-mac-x64.dmg': { platform: 'macos', arch: 'x64', format: 'dmg', version: '0.1.0', variant: null },
      'Moon-Pie-0.1.0-mac-arm64.zip': { platform: 'macos', arch: 'arm64', format: 'zip', version: '0.1.0', variant: null },
      'Moon-Pie-0.1.0-mac-universal.dmg': { platform: 'macos', arch: 'universal', format: 'dmg', version: '0.1.0', variant: null },
      'Moon-Pie-0.1.0-linux-x64.AppImage': { platform: 'linux', arch: 'x64', format: 'AppImage', version: '0.1.0', variant: null },
      'Moon-Pie-0.1.0-linux-amd64.deb': { platform: 'linux', arch: 'x64', format: 'deb', version: '0.1.0', variant: null },
      'Moon-Pie-0.1.0-linux-x86_64.rpm': { platform: 'linux', arch: 'x64', format: 'rpm', version: '0.1.0', variant: null },
      'Moon-Pie-0.2.0-ci.3-win-x64-setup.exe': { platform: 'windows', arch: 'x64', format: 'exe', version: '0.2.0-ci.3', variant: 'installer' },
      // Older electron-builder default names.
      'Moon-Pie-0.1.0-x64-portable.exe': { platform: 'windows', arch: 'x64', format: 'exe', version: '0.1.0', variant: 'portable' },
      'Moon-Pie-Setup-0.1.0-x64.exe': { platform: 'windows', arch: 'x64', format: 'exe', version: '0.1.0', variant: 'installer' },
      'Moon-Pie-0.1.0-x86_64.AppImage': { platform: 'linux', arch: 'x64', format: 'AppImage', version: '0.1.0', variant: null },
      // "darwin" contains "win": it must not be read as Windows.
      'Moon-Pie-0.1.0-darwin-arm64.zip': { platform: 'macos', arch: 'arm64', format: 'zip', version: '0.1.0', variant: null },
    };
    for (const [name, expected] of Object.entries(release)) expect(describeArtifact(name), name).toEqual(expected);
  });

  it('records a request refused by the key\'s rpm, so the limit shows in the key\'s usage', async () => {
    const made = server.createKey({ name: 'tight', rpm: 2 });
    expect((await server.call('/v1/chat/completions', { key: made.key, body: CHAT })).status).toBe(200);
    expect((await server.call('/v1/chat/completions', { key: made.key, body: CHAT })).status).toBe(200);
    const refused = await server.call('/v1/chat/completions', { key: made.key, body: CHAT });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    const usage = await server.call(`/api/keys/${made.api_key.id}/usage?range=1h`, { session: owner });
    expect(usage.json.totals).toMatchObject({ requests: 3, failed_requests: 1 });
    const rows = server.app.ctx.usage.listRequests({ keyId: made.api_key.id, limit: 10 }).filter((row) => row.status === 429);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ error: 'rate_limited', route: '/v1/chat/completions', output_tokens: 0, id: refused.headers['x-moonpie-request-id'] });
  });

  it('names the field in a Moon-Pie error when one is known (sign-in without the second factor)', async () => {
    const user = await server.app.ctx.users.create('twofactor', 'twofactor-password-1', 'viewer');
    const session = await login(server, 'twofactor', 'twofactor-password-1');
    const setup = await server.call('/api/auth/totp/setup', { body: { current_password: 'twofactor-password-1' }, session });
    const { totp: totpCode } = await import('../../src/util/totp.js');
    expect((await server.call('/api/auth/totp/enable', { session, body: { code: totpCode(setup.json.secret as string) } })).status).toBe(200);
    const answer = await server.call('/api/auth/login', { body: { username: user.username, password: 'twofactor-password-1' } });
    expect(answer.status).toBe(401);
    expect(answer.json.error).toMatchObject({ code: 'unauthorized', param: 'totp' });
    // No field to name: the body is `{code, message}` as before.
    expect((await server.call('/api/auth/login', { body: { username: 'owner', password: 'wrong-password-1' } })).json.error).toEqual({ code: 'unauthorized', message: 'wrong username, password or code' });
  });
});

describe('studio:<kind> listeners serve the single-studio page and its API', () => {
  let server: GenServer;
  let webDir: string;

  beforeAll(async () => {
    webDir = mkdtempSync(join(tmpdir(), 'moonpie-web-'));
    mkdirSync(join(webDir, 'assets'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Moon-Pie</title>');
    writeFileSync(join(webDir, 'studio.html'), '<!doctype html><title>Moon-Pie Studio</title>');
    writeFileSync(join(webDir, 'assets', 'studio.js'), 'console.log("studio")');
    server = await startGenServer({ models: {} });
    server.app.ctx.config.patch({ web: { dir: webDir } });
  });
  afterAll(async () => {
    await server.close();
    rmSync(webDir, { recursive: true, force: true });
  });

  it('serves studio.html at / and for page paths, the assets, and keeps the legacy routes', async () => {
    for (const studio of ['images', '3d', 'sound', 'video'] as const) {
      const port = server.studio[studio];
      for (const path of ['/', '/anything/else']) {
        const page = await server.call(path, { port });
        expect(page.status, `${studio} ${path}`).toBe(200);
        expect(page.text).toContain('Moon-Pie Studio');
        expect(page.headers['content-security-policy']).toContain("script-src 'self'");
      }
      expect((await server.call('/assets/studio.js', { port })).text).toContain('studio');
      expect((await server.call('/assets/missing.js', { port })).status).toBe(404);
      expect((await server.call('/docs', { port })).text).toContain('Studio API');
      expect((await server.call('/health', { port })).status).toBe(200);
      const info = await server.call('/api/studio/info', { port });
      expect(info.json).toEqual({ kind: studio, title: expect.stringMatching(/Studio$/), version: server.app.ctx.version });
    }
    // The full listener still serves the whole app, and has no studio surface.
    expect((await server.call('/')).text).toContain('<title>Moon-Pie</title>');
    expect((await server.call('/api/studio/info')).status).toBe(404);
    expect((await server.call('/', { port: server.publicPort })).status).toBe(404);
  });

  it('mounts the unified routes of that kind below /api/studio, for keys with its scope only', async () => {
    const images = server.createKey({ name: 'images', scopes: ['images'] }).key;
    const sound = server.createKey({ name: 'sound', scopes: ['sound'] }).key;
    const port = server.studio.images;
    const list = await server.call('/api/studio/v1/jobs', { port, key: images });
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ total: 0, jobs: [], owner: 'me', can_see_all: false });
    expect((await server.call('/api/studio/v1/images', { port, key: images })).status).toBe(200);
    // Unified error shape (the legacy routes answer `{detail}`).
    const anonymous = await server.call('/api/studio/v1/jobs', { port });
    expect(anonymous.status).toBe(401);
    expect(anonymous.json.error.code).toBe('unauthorized');
    expect((await server.call('/v1/jobs/img_missing', { port })).json).toEqual({ detail: 'Missing or invalid bearer token' });
    // A key of another studio sees nothing here, and routes of other kinds are not mounted.
    expect((await server.call('/api/studio/v1/images', { port, key: sound })).status).toBe(403);
    expect((await server.call('/api/studio/v1/sounds', { port, key: sound, body: { prompt: 'a door' } })).status).toBe(404);
    expect((await server.call('/api/studio/v1/engines', { port, key: images })).status).toBe(404);
    expect((await server.call('/api/studio/v1/engines', { port: server.studio['3d'], key: server.createKey({ name: '3d', scopes: ['3d'] }).key })).status).toBe(200);
    // Nothing of the admin API leaks onto a studio listener.
    expect((await server.call('/api/keys', { port, key: server.createKey({ name: 'admin', scopes: ['admin'] }).key })).status).toBe(404);
  });
});
