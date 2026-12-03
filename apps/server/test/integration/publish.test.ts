import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DownloadPublisher, compareVersions, parseSums, publishKind } from '../../src/admin/publish.js';
import { startTestServer, type TestServer } from '../helpers.js';

const sha = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const OCTET = { 'content-type': 'application/octet-stream' };

describe('publishing desktop builds without GitHub: PUT /api/system/downloads/{name}', () => {
  let server: TestServer;
  let dir: string;
  let publishKey: string;
  let adminKey: string;
  let llmKey: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'moonpie-publish-'));
    server = await startTestServer({ config: { web: { downloads_dir: dir } } });
    publishKey = server.createKey({ name: 'pc', scopes: ['downloads:publish'] }).key;
    adminKey = server.createKey({ name: 'adm', scopes: ['admin'] }).key;
    llmKey = server.createKey({ name: 'llm', scopes: ['llm'] }).key;
  });
  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Upload in chunks the way the build scripts do. */
  async function upload(name: string, data: Buffer, opts: { chunk?: number; key?: string; keep?: number; sha?: string } = {}) {
    const chunk = opts.chunk ?? 64;
    const hash = opts.sha ?? sha(data);
    let last;
    for (let offset = 0; offset === 0 || offset < data.length; offset += chunk) {
      last = await server.call(`/api/system/downloads/${name}?offset=${offset}&size=${data.length}&sha256=${hash}${opts.keep ? `&keep=${opts.keep}` : ''}`, { method: 'PUT', key: opts.key ?? publishKey, headers: OCTET, body: data.subarray(offset, offset + chunk) });
      if (last.status !== 200) return last;
      if (data.length === 0) break;
    }
    return last!;
  }

  it('needs downloads:publish or admin', async () => {
    const body = Buffer.from('x');
    const path = `/api/system/downloads/Moon-Pie-0.1.0-win-x64-portable.exe?offset=0&size=1&sha256=${sha(body)}`;
    expect((await server.call(path, { method: 'PUT', headers: OCTET, body })).status).toBe(401);
    expect((await server.call(path, { method: 'PUT', key: llmKey, headers: OCTET, body })).status).toBe(403);
    expect((await server.call(path, { method: 'PUT', key: adminKey, headers: OCTET, body })).status).toBe(200);
    expect((await server.call(path, { method: 'PUT', key: publishKey, headers: OCTET, body, port: server.publicPort })).status).toBe(404);
  });

  it('takes only release names', async () => {
    for (const name of ['notes.txt', 'Moon-Pie-0.1.0-x64-portable.exe', 'config.json', '..%2Fconfig.json', 'latest-windows.yml', 'Moon-Pie-0.1.0-win-x64-portable.exe.sh']) {
      const r = await server.call(`/api/system/downloads/${name}?offset=0&size=1&sha256=${sha('x')}`, { method: 'PUT', key: publishKey, headers: OCTET, body: Buffer.from('x') });
      expect([400, 404], name).toContain(r.status);
    }
    expect(publishKind('Moon-Pie-0.2.0-beta.1-mac-arm64.dmg')).toBe('artifact');
    expect(publishKind('Moon-Pie-0.2.0-win-x64-setup.exe.blockmap')).toBe('artifact');
    expect(publishKind('latest-linux.yml')).toBe('feed');
  });

  it('uploads in chunks, resumes from what arrived, checks the sha256 and renames into place', async () => {
    const data = Buffer.from('setup-exe-bytes-'.repeat(20));
    const name = 'Moon-Pie-0.2.0-win-x64-setup.exe';
    const hash = sha(data);
    // First half, then "the connection drops".
    expect((await server.call(`/api/system/downloads/${name}?offset=0&size=${data.length}&sha256=${hash}`, { method: 'PUT', key: publishKey, headers: OCTET, body: data.subarray(0, 100) })).json).toMatchObject({ received: 100, complete: false });
    expect(existsSync(join(dir, name))).toBe(false);
    const state = await server.call(`/api/system/downloads/${name}`, { key: publishKey });
    expect(state.json).toMatchObject({ name, file: null, upload: { received: 100, size: data.length, sha256: hash }, chunk_bytes: 64 * 1024 * 1024 });
    // A wrong offset says where to go on.
    const wrong = await server.call(`/api/system/downloads/${name}?offset=50&size=${data.length}&sha256=${hash}`, { method: 'PUT', key: publishKey, headers: OCTET, body: data.subarray(50, 100) });
    expect(wrong.status).toBe(409);
    expect(wrong.json.error.message).toMatch(/go on from 100/);
    const done = await server.call(`/api/system/downloads/${name}?offset=100&size=${data.length}&sha256=${hash}`, { method: 'PUT', key: publishKey, headers: OCTET, body: data.subarray(100) });
    expect(done.json).toMatchObject({ complete: true, sha256: hash, received: data.length });
    expect(readFileSync(join(dir, name))).toEqual(data);
    expect(parseSums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8')).get(name)).toBe(hash);
    // Served right away, and listed.
    expect((await server.call(`/downloads/${name}`)).text).toBe(data.toString());
    expect(readdirSync(join(dir, '.publish')).filter((n) => n.startsWith(name))).toEqual([]);
  });

  it('discards a file whose bytes do not match the sha256 it was announced with', async () => {
    const name = 'Moon-Pie-0.2.0-win-x64-portable.exe';
    const r = await upload(name, Buffer.from('real bytes'), { sha: sha('other bytes') });
    expect(r.status).toBe(422);
    expect(r.json.error.message).toMatch(/sha256/);
    expect(existsSync(join(dir, name))).toBe(false);
  });

  it('merges SHA256SUMS: a Windows upload and a Linux build of the same version end up in one list', async () => {
    const win = Buffer.from('win portable');
    await upload('Moon-Pie-0.2.0-win-x64-portable.exe', win);
    // The Linux build was published on the server itself (CLI path).
    const linux = Buffer.from('linux appimage');
    const src = join(mkdtempSync(join(tmpdir(), 'moonpie-src-')), 'Moon-Pie-0.2.0-linux-x64.AppImage');
    writeFileSync(src, linux);
    await new DownloadPublisher(dir).publishFile(src, 'Moon-Pie-0.2.0-linux-x64.AppImage');
    // The PC uploads its own SHA256SUMS last: it names only its files, and must not drop the Linux line.
    const pcSums = Buffer.from(`${sha(win)}  Moon-Pie-0.2.0-win-x64-portable.exe\n${'a'.repeat(64)}  Moon-Pie-0.2.0-mac-arm64.dmg\n`);
    expect((await upload('SHA256SUMS', pcSums)).json).toMatchObject({ complete: true });
    const sums = parseSums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8'));
    expect(sums.get('Moon-Pie-0.2.0-win-x64-portable.exe')).toBe(sha(win));
    expect(sums.get('Moon-Pie-0.2.0-linux-x64.AppImage')).toBe(sha(linux));
    expect(sums.has('Moon-Pie-0.2.0-mac-arm64.dmg')).toBe(false); // not here: not listed
    // A list that contradicts a published file is refused.
    const lie = Buffer.from(`${'b'.repeat(64)}  Moon-Pie-0.2.0-win-x64-portable.exe\n`);
    expect((await upload('SHA256SUMS', lie)).status).toBe(422);
  });

  it('serves the feed it was given next to the installers', async () => {
    const yml = Buffer.from('version: 0.2.0\nfiles:\n  - url: Moon-Pie-0.2.0-win-x64-setup.exe\npath: Moon-Pie-0.2.0-win-x64-setup.exe\n');
    expect((await upload('latest.yml', yml)).json).toMatchObject({ complete: true });
    expect((await server.call('/downloads/latest.yml')).text).toBe(yml.toString());
  });

  it('keeps the newest versions (default 2) and removes older ones with their checksum lines', async () => {
    await upload('Moon-Pie-0.1.0-win-x64-setup.exe', Buffer.from('old'), { keep: 5 });
    await upload('Moon-Pie-0.1.0-win-x64-setup.exe.blockmap', Buffer.from('oldmap'), { keep: 5 });
    expect(existsSync(join(dir, 'Moon-Pie-0.1.0-win-x64-setup.exe'))).toBe(true);
    const r = await upload('Moon-Pie-0.3.0-win-x64-setup.exe', Buffer.from('new'));
    expect(r.json.removed.sort()).toEqual(['Moon-Pie-0.1.0-win-x64-portable.exe', 'Moon-Pie-0.1.0-win-x64-setup.exe', 'Moon-Pie-0.1.0-win-x64-setup.exe.blockmap']);
    expect(existsSync(join(dir, 'Moon-Pie-0.2.0-win-x64-setup.exe'))).toBe(true); // the previous version, for a rollback
    const sums = parseSums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8'));
    expect(sums.has('Moon-Pie-0.1.0-win-x64-setup.exe')).toBe(false);
    expect([...sums.keys()].every((n) => existsSync(join(dir, n)))).toBe(true);
    expect(compareVersions('0.3.0', '0.3.0-rc.1')).toBeGreaterThan(0);
  });

  it('replaces a file atomically and removes one on request', async () => {
    const name = 'Moon-Pie-0.3.0-win-x64-setup.exe';
    await upload(name, Buffer.from('newer build of the same version'));
    expect(readFileSync(join(dir, name), 'utf8')).toBe('newer build of the same version');
    const gone = await server.call(`/api/system/downloads/${name}`, { method: 'DELETE', key: publishKey });
    expect(gone.json).toEqual({ removed: true });
    expect(existsSync(join(dir, name))).toBe(false);
    expect(parseSums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8')).has(name)).toBe(false);
    const audit = server.app.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'downloads.%'");
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['downloads.publish', 'downloads.remove']));
  });

  it('says what to do when no downloads folder is set', async () => {
    const bare = await startTestServer();
    try {
      const key = bare.createKey({ scopes: ['downloads:publish'] }).key;
      const r = await bare.call(`/api/system/downloads/latest.yml?offset=0&size=1&sha256=${sha('x')}`, { method: 'PUT', key, headers: OCTET, body: Buffer.from('x') });
      expect(r.status).toBe(409);
      expect(r.json.error.message).toMatch(/web\.downloads_dir/);
    } finally {
      await bare.close();
    }
  });
});
