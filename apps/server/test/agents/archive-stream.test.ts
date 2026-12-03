import { execFileSync } from 'node:child_process';
import { closeSync, createWriteStream, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { get } from 'node:http';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Project } from '@moonpie/shared';
import { startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm } from './helpers.js';

const MB = 1024 * 1024;

/** SEC-10: the project archive is streamed, deflated off the event loop and one per caller at a time. */
describe('project archive (streaming)', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;
  let tmp: string;

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, agents: { projects: { max_bytes: 512 * MB, max_file_bytes: 400 * MB, quota_check_interval_s: 60 } } });
    key = server.createKey({ name: 'archiver', scopes: ['projects'] }).key;
    tmp = mkdtempSync(join(tmpdir(), 'moonpie-archive-'));
  });
  afterAll(async () => {
    await server?.close();
    await llm?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('300 MB of incompressible files: /health stays fast, memory stays flat, unzip -t passes, a second archive gets 429', async () => {
    const project = (await server.call('/api/projects', { key, body: { name: 'Big' } })).json as Project;
    // 300 MB of random bytes: 200 MB in a video (stored as is) and 100 MB in a .bin (deflated on the thread pool).
    for (const [name, size] of [['big.mp4', 200], ['big.bin', 100]] as const) {
      const fd = openSync(join(server.home, 'projects', project.id, name), 'w');
      for (let i = 0; i < size; i += 1) writeSync(fd, randomBytes(MB));
      closeSync(fd);
    }
    global.gc?.();
    const rssBefore = process.memoryUsage().rss;
    let rssPeak = rssBefore;
    const sampler = setInterval(() => (rssPeak = Math.max(rssPeak, process.memoryUsage().rss)), 50);

    const file = join(tmp, 'big.zip');
    const download = new Promise<number>((resolve, reject) => {
      get(`${server.base}/api/projects/${project.id}/archive`, { headers: { authorization: `Bearer ${key}` } }, (res) => {
        const out = createWriteStream(file);
        res.pipe(out);
        out.on('finish', () => resolve(res.statusCode ?? 0));
        out.on('error', reject);
      }).on('error', reject);
    });
    // While it streams: the same key cannot start a second one; the server keeps answering.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await server.call(`/api/projects/${project.id}/archive`, { key });
    expect(second.status).toBe(429);
    expect(second.headers['retry-after']).toBeDefined();
    let slowest = 0;
    for (let i = 0; i < 5; i += 1) {
      const started = Date.now();
      expect((await server.call('/health')).status).toBe(200);
      slowest = Math.max(slowest, Date.now() - started);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await download).toBe(200);
    clearInterval(sampler);
    expect(slowest).toBeLessThan(1000);
    expect(rssPeak - rssBefore).toBeLessThan(100 * MB);
    expect(execFileSync('unzip', ['-t', file]).toString()).toMatch(/No errors detected/);
    // Released at the end: the next one is allowed.
    const small = (await server.call('/api/projects', { key, body: { name: 'Small' } })).json as Project;
    await waitFor(async () => (await server.call(`/api/projects/${small.id}/archive`, { key })).status === 200, 5000, 'the slot to be released');
  }, 180_000);
});
