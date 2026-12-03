import { Writable } from 'node:stream';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newIncognitoSessionId } from '@moonpie/shared';
import { CHAT, openStream, startTestServer, waitFor, type TestServer } from '../helpers.js';

/** Incognito LLM requests (docs/INCOGNITO.md): accounting only, whatever `store_bodies` says. */
describe('incognito requests', () => {
  let server: TestServer;
  let key: string;
  let keyId: string;
  const logLines: string[] = [];

  beforeAll(async () => {
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        logLines.push(chunk.toString('utf8'));
        done();
      },
    });
    server = await startTestServer({
      config: { settings: { logging: { store_bodies: true, level: 'debug' } } },
      app: { logger: pino({ level: 'debug' }, sink) },
    });
    const created = server.createKey({ name: 'llm', scopes: ['llm'], monthly_token_quota: 1_000_000 });
    key = created.key;
    keyId = created.api_key.id;
  });
  afterAll(async () => {
    await server.close();
  });

  const row = (id: string): Record<string, unknown> | undefined => server.app.ctx.db.get('SELECT * FROM requests WHERE id = ?', id);
  const SECRET = { messages: [{ role: 'user', content: 'my secret is swordfish' }], max_tokens: 3 };

  it('an ordinary request keeps its bodies and address while store_bodies is on (the baseline)', async () => {
    const response = await server.call('/v1/chat/completions', { key, ip: '203.0.113.9', body: { model: 'test-model', ...SECRET } });
    expect(response.status).toBe(200);
    const record = row(String(response.headers['x-moonpie-request-id']));
    expect(record).toMatchObject({ client_ip: '203.0.113.9', incognito: 0 });
    expect(String(record?.request_body)).toContain('swordfish');
  });

  it('an incognito request keeps no bodies and no address, but its tokens still count against the quota', async () => {
    const before = server.app.ctx.usage.monthTokens(keyId);
    const response = await server.call('/v1/chat/completions', { key, ip: '203.0.113.9', headers: { 'x-moonpie-incognito': newIncognitoSessionId() }, body: { model: 'test-model', ...SECRET } });
    expect(response.status).toBe(200);
    const id = String(response.headers['x-moonpie-request-id']);
    const record = row(id);
    expect(record).toMatchObject({ client_ip: null, request_body: null, response_body: null, incognito: 1, key_id: keyId, model: 'test-model', status: 200 });
    expect(Number(record?.prompt_tokens) + Number(record?.output_tokens)).toBeGreaterThan(0);
    expect(server.app.ctx.usage.monthTokens(keyId)).toBeGreaterThan(before);
    // Nothing of the prompt anywhere in the database file's request and usage tables, nor in the server log.
    const all = JSON.stringify(server.app.ctx.db.all('SELECT * FROM requests WHERE id = ?', id)) + JSON.stringify(server.app.ctx.db.all('SELECT * FROM usage_events WHERE request_id = ?', id));
    expect(all).not.toContain('swordfish');
    await waitFor(() => logLines.some((line) => line.includes(id)), 2000, 'the request log line');
    const lines = logLines.filter((line) => line.includes(id));
    expect(lines.join('')).not.toContain('swordfish');
    expect(lines.join('')).not.toContain('203.0.113.9');
    expect(lines.join('')).toContain('"incognito":true');
    // The Monitor shows it flagged.
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    const monitor = await server.call('/api/monitor/requests?limit=5', { key: admin });
    if (monitor.status === 200) expect(monitor.json.requests.find((r: { id: string }) => r.id === id)).toMatchObject({ incognito: true });
  });

  it('a streamed incognito request is recorded the same way', async () => {
    const stream = openStream(server.port, '/v1/chat/completions', { key, headers: { 'x-moonpie-incognito': '1' }, body: { model: 'test-model', stream: true, ...SECRET } });
    const opened = await stream.headers;
    await stream.done;
    const id = String(opened.headers['x-moonpie-request-id']);
    await waitFor(() => row(id) !== undefined, 3000, 'the stream record');
    expect(row(id)).toMatchObject({ client_ip: null, request_body: null, response_body: null, incognito: 1 });
  });

  it('refuses a malformed header and what is stored by design', async () => {
    expect((await server.call('/v1/chat/completions', { key, headers: { 'x-moonpie-incognito': 'yes please' }, body: { model: 'test-model', ...CHAT } })).status).toBe(400);
    const batch = await server.call('/v1/batches', { key, headers: { 'x-moonpie-incognito': '1' }, body: { requests: [{ body: { model: 'test-model', ...CHAT } }] } });
    expect(batch.status).toBe(409);
    expect(batch.json.error.code).toBe('incognito_unavailable');
  });
});
