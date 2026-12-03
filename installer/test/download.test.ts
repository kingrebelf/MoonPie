import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { downloadAll, downloadFile, sha256File } from '../src/download.js';
import { tempDir } from './helpers.js';

/** A local HTTP server with Range support, a gated path, a path that cuts the connection, and request counters. */
const payload = randomBytes(300_000);
const sha = createHash('sha256').update(payload).digest('hex');
const seen: { path: string; range: string | null; auth: string | null }[] = [];
let active = 0;
let peak = 0;
let cutsLeft = 0;
let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push({ path: url.pathname, range: req.headers.range ?? null, auth: req.headers.authorization ?? null });
    if (url.pathname === '/missing') return void res.writeHead(404).end();
    if (url.pathname === '/gated' && req.headers.authorization !== 'Bearer good-token') return void res.writeHead(401).end();
    const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    const start = match && url.pathname !== '/norange' ? Number(match[1]) : 0;
    if (start >= payload.length) return void res.writeHead(416, { 'content-range': `bytes */${payload.length}` }).end();
    const body = payload.subarray(start);
    res.writeHead(start > 0 ? 206 : 200, { 'content-length': String(body.length), ...(start > 0 ? { 'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}` } : {}) });
    active += 1;
    peak = Math.max(peak, active);
    const done = (): void => void (active -= 1);
    if (url.pathname === '/flaky' && cutsLeft > 0) {
      cutsLeft -= 1;
      res.write(body.subarray(0, 100_000), () => {
        done();
        res.destroy();
      });
      return;
    }
    if (url.pathname === '/slow') return void setTimeout(() => res.end(body, done), 150);
    res.end(body, done);
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((closed) => server.close(() => closed())));

describe('downloads', () => {
  it('fetches a file, verifies size and sha256, and leaves no part file', async () => {
    const dest = join(tempDir('dl'), 'sub', 'model.bin');
    const phases: string[] = [];
    expect(await downloadFile({ url: `${base}/file`, dest, size_bytes: payload.length, sha256: sha }, { onProgress: (progress) => phases.push(progress.phase) })).toBe('downloaded');
    expect(readFileSync(dest).equals(payload)).toBe(true);
    expect(existsSync(`${dest}.part`)).toBe(false);
    expect(phases).toContain('verifying');
    expect(phases.at(-1)).toBe('done');
    expect(await sha256File(dest)).toBe(sha);
  });

  it('skips a file that is already complete', async () => {
    const dest = join(tempDir('dl'), 'model.bin');
    writeFileSync(dest, payload);
    const before = seen.length;
    expect(await downloadFile({ url: `${base}/file`, dest, size_bytes: payload.length, sha256: sha })).toBe('present');
    expect(seen.length).toBe(before);
  });

  it('resumes from a partial file with a Range request', async () => {
    const dest = join(tempDir('dl'), 'model.bin');
    writeFileSync(`${dest}.part`, payload.subarray(0, 123_456));
    const before = seen.length;
    expect(await downloadFile({ url: `${base}/file`, dest, size_bytes: payload.length, sha256: sha })).toBe('downloaded');
    expect(seen.slice(before)).toEqual([{ path: '/file', range: 'bytes=123456-', auth: null }]);
    expect(readFileSync(dest).equals(payload)).toBe(true);
  });

  it('finishes a download whose part file is already complete, without fetching', async () => {
    const dest = join(tempDir('dl'), 'model.bin');
    writeFileSync(`${dest}.part`, payload);
    const before = seen.length;
    expect(await downloadFile({ url: `${base}/file`, dest, size_bytes: payload.length, sha256: sha })).toBe('downloaded');
    expect(seen.length).toBe(before);
    expect(statSync(dest).size).toBe(payload.length);
  });

  it('retries a connection that drops and continues where it stopped', async () => {
    const dest = join(tempDir('dl'), 'model.bin');
    cutsLeft = 2;
    const before = seen.length;
    expect(await downloadFile({ url: `${base}/flaky`, dest, size_bytes: payload.length, sha256: sha })).toBe('downloaded');
    const ranges = seen.slice(before).map((request) => request.range);
    expect(ranges[0]).toBeNull();
    expect(ranges.length).toBe(3);
    expect(ranges.slice(1).every((range) => /^bytes=\d+-$/.test(range ?? ''))).toBe(true);
    expect(readFileSync(dest).equals(payload)).toBe(true);
  });

  it('starts over when the server ignores the range', async () => {
    const dest = join(tempDir('dl'), 'model.bin');
    writeFileSync(`${dest}.part`, Buffer.alloc(5000, 1));
    expect(await downloadFile({ url: `${base}/norange`, dest, size_bytes: payload.length, sha256: sha })).toBe('downloaded');
    expect(readFileSync(dest).equals(payload)).toBe(true);
  });

  it('rejects a wrong hash and removes the bad file', async () => {
    const dest = join(tempDir('dl'), 'model.bin');
    await expect(downloadFile({ url: `${base}/file`, dest, size_bytes: payload.length, sha256: 'f'.repeat(64) })).rejects.toThrow(/sha256 mismatch/);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it('rejects a wrong size and keeps the part for a resume', async () => {
    const dest = join(tempDir('dl'), 'model.bin');
    await expect(downloadFile({ url: `${base}/file`, dest, size_bytes: payload.length + 10, sha256: null }, { retries: 0 })).rejects.toThrow();
    expect(existsSync(dest)).toBe(false);
  });

  it('sends the token only to the hosts it is meant for, and explains a gated repository', async () => {
    const dir = tempDir('dl');
    await expect(downloadFile({ url: `${base}/gated`, dest: join(dir, 'a.bin') }, { retries: 0 })).rejects.toThrow(/gated.*licence.*token/);
    const host = new URL(base).host;
    // A token for huggingface.co is not sent to another host.
    await expect(downloadFile({ url: `${base}/gated`, dest: join(dir, 'b.bin') }, { token: 'good-token', retries: 0 })).rejects.toThrow(/access denied/);
    expect(seen.at(-1)!.auth).toBeNull();
    expect(await downloadFile({ url: `${base}/gated`, dest: join(dir, 'c.bin'), sha256: sha }, { token: 'good-token', tokenHosts: [host] })).toBe('downloaded');
    await expect(downloadFile({ url: `${base}/missing`, dest: join(dir, 'd.bin') })).rejects.toThrow(/HTTP 404/);
  });

  it('runs a batch with a concurrency limit and reports each file', async () => {
    const dir = tempDir('dl');
    peak = 0;
    const specs = [0, 1, 2, 3, 4, 5].map((index) => ({ url: `${base}/slow`, dest: join(dir, `f${index}.bin`), size_bytes: payload.length, sha256: sha }));
    specs.push({ url: `${base}/missing`, dest: join(dir, 'gone.bin'), size_bytes: 1, sha256: sha });
    const results = await downloadAll(specs, 2);
    expect(peak).toBeLessThanOrEqual(2);
    expect(results.map((result) => result.ok)).toEqual([true, true, true, true, true, true, false]);
    expect(results[6]!.error).toMatch(/HTTP 404/);
    for (const spec of specs.slice(0, 6)) expect(statSync(spec.dest).size).toBe(payload.length);
  });
});
