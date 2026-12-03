import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, startTestServer, type TestServer } from '../helpers.js';

let server: TestServer;
let admin: string;
let logs: string;

const insertJob = (id: string, state: string, meta: Record<string, unknown>, replica: string | null = 'image@gpu0'): void => {
  server.app.ctx.db.run(
    'INSERT INTO jobs (id, kind, model, state, params, replica, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, 'image', 'image', state, JSON.stringify({ op: 'generate', spec: {}, public: {}, meta }), replica, Date.now() / 1000,
  );
};

beforeAll(async () => {
  server = await startTestServer();
  admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
  await server.app.ctx.users.create('operator1', 'operator-password-123', 'operator');
  logs = server.app.ctx.paths.logs;
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'worker-image-gpu0.log'), [
    '2026-11-28 10:00:00,000 INFO [image] worker image listening',
    '2026-11-28 10:00:01,000 ERROR [image] job img_live1 failed: boom',
    'Traceback (most recent call last):',
    'ValueError: boom',
    'HF_TOKEN=hf_AbCdEfGhIjKlMnOpQrStUvWx',
  ].join('\n') + '\n');
});
afterAll(() => server.close());

describe('log viewer routes', () => {
  it('lists the logs, owner only', async () => {
    const listed = await server.call('/api/logs', { key: admin });
    expect(listed.status).toBe(200);
    expect(listed.json.dir).toBe(logs);
    expect(listed.json.files.map((file: { id: string }) => file.id)).toContain('worker-image-gpu0');

    const operator = await login(server, 'operator1', 'operator-password-123');
    expect((await server.call('/api/logs', { session: operator })).status).toBe(403);
    expect((await server.call('/api/logs/worker-image-gpu0', { session: operator })).status).toBe(403);
    expect((await server.call('/api/logs/jobs/img_live1', { session: operator })).status).toBe(403);
    const llmKey = server.createKey({ name: 'llm', scopes: ['llm', 'images'] }).key;
    expect((await server.call('/api/logs', { key: llmKey })).status).toBe(403);
    expect((await server.call('/api/logs')).status).toBe(401);
    // Not on the public API listener at all.
    expect((await server.call('/api/logs', { key: admin, port: server.publicPort })).status).toBe(404);
  });

  it('tails with levels, redacted, and follows from the offset', async () => {
    const tail = await server.call('/api/logs/worker-image-gpu0?lines=50', { key: admin });
    expect(tail.status).toBe(200);
    expect(tail.json.lines.map((line: { level: string }) => line.level)).toEqual(['info', 'error', 'error', 'error', 'error']); // the last line continues the traceback
    expect(tail.text).not.toContain('hf_AbCdEf');
    expect(tail.text).toContain('[redacted]');

    appendFileSync(join(logs, 'worker-image-gpu0.log'), '2026-11-28 10:00:09,000 WARNING [image] hot\n');
    const follow = await server.call(`/api/logs/worker-image-gpu0?since=${tail.json.offset}`, { key: admin });
    expect(follow.json).toMatchObject({ reset: false, lines: [{ level: 'warn', text: '2026-11-28 10:00:09,000 WARNING [image] hot' }] });
    const errors = await server.call('/api/logs/worker-image-gpu0?level=error', { key: admin });
    expect(errors.json.lines).toHaveLength(4);
  });

  it('searches', async () => {
    const found = await server.call('/api/logs/worker-image-gpu0?q=boom', { key: admin });
    expect(found.status).toBe(200);
    expect(found.json.matches.map((match: { text: string }) => match.text)).toEqual(['2026-11-28 10:00:01,000 ERROR [image] job img_live1 failed: boom', 'ValueError: boom']);
  });

  it('validates input and stays inside the logs directory', async () => {
    expect((await server.call('/api/logs/nope', { key: admin })).status).toBe(404);
    expect((await server.call('/api/logs/..%2F..%2Fconfig', { key: admin })).status).toBeGreaterThanOrEqual(400);
    expect((await server.call('/api/logs/..', { key: admin })).status).toBeGreaterThanOrEqual(400);
    expect((await server.call('/api/logs/server.json', { key: admin })).status).toBe(404);
    expect((await server.call('/api/logs/worker-image-gpu0?level=loud', { key: admin })).status).toBe(400);
    expect((await server.call('/api/logs/worker-image-gpu0?lines=-1', { key: admin })).status).toBe(400);
    expect((await server.call('/api/logs/worker-image-gpu0?rotation=99', { key: admin })).status).toBe(400);
    expect((await server.call(`/api/logs/worker-image-gpu0?q=${'x'.repeat(201)}`, { key: admin })).status).toBe(400);
  });

  it('serves the excerpt kept with a failed job, or reads one now', async () => {
    insertJob('img_stored1', 'failed', { log_excerpt: { log_id: 'worker-image-gpu0', captured_at: 123, lines: [{ text: 'kept line', level: 'error' }, { text: 'token=abcdefghijklmnop1234567890', level: 'bogus' }] } });
    const stored = await server.call('/api/logs/jobs/img_stored1', { key: admin });
    expect(stored.status).toBe(200);
    expect(stored.json).toMatchObject({ job_id: 'img_stored1', source: 'stored', log_id: 'worker-image-gpu0', captured_at: 123, lines: [{ text: 'kept line', level: 'error' }, { text: 'token=[redacted]', level: 'plain' }] });

    insertJob('img_live1', 'failed', {});
    const live = await server.call('/api/logs/jobs/img_live1', { key: admin });
    expect(live.json).toMatchObject({ source: 'live', log_id: 'worker-image-gpu0' });
    expect(live.json.lines.some((line: { text: string }) => line.text.includes('img_live1'))).toBe(true);

    insertJob('img_fine1', 'succeeded', {});
    expect((await server.call('/api/logs/jobs/img_fine1', { key: admin })).json).toMatchObject({ source: 'none', lines: [] });
    expect((await server.call('/api/logs/jobs/img_missing', { key: admin })).status).toBe(404);
  });
});
