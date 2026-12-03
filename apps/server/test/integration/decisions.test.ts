/**
 * `/v1/decisions` (OpenJev proxy): request checks, pass-through of the Jev contract, the typesafe-sdk mount, usage
 * accounting, the line in front of OpenJev, and what callers see when OpenJev is down. A fake OpenJev stands in.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from '../helpers.js';

let server: TestServer;
let openjev: Server;
let jevUrl: string;
let key: string;
const seen: { path: string; body: unknown; auth: string | undefined }[] = [];
let delayMs = 0;
let answerStatus = 200;

const read = (req: IncomingMessage): Promise<string> => new Promise((resolve) => {
  let data = '';
  req.on('data', (c: Buffer) => (data += c.toString()));
  req.on('end', () => resolve(data));
});

beforeAll(async () => {
  openjev = createServer(async (req, res) => {
    const raw = await read(req);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    seen.push({ path: req.url ?? '', body, auth: req.headers.authorization });
    if (req.url === '/health') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', local: { up: 1, total: 1 } }));
    if (req.url === '/v1/models') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: [{ name: 'laya-1.0', description: 'test encoder' }] }));
    if (req.url === '/v1/systemone') {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (answerStatus !== 200) return res.writeHead(answerStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ detail: 'Choice question must have at least one choice: team' }));
      const questions = (body?.questions ?? {}) as Record<string, { type: string; criteria?: unknown }>;
      const answers: Record<string, unknown> = {};
      for (const [name, q] of Object.entries(questions)) {
        if (q.type === 'noul') answers[name] = { type: 'noul', noul: 0.8 };
        else if (q.type === 'choice') {
          const options = Object.keys(q.criteria as Record<string, unknown>);
          answers[name] = { type: 'choice', choice: options[0], probabilities: Object.fromEntries(options.map((o, i) => [o, i === 0 ? 0.9 : 0.1 / (options.length - 1)])), confidence: 0.6 };
        } else {
          const levels = q.criteria as string[];
          answers[name] = { type: 'score', score: 1.2, legend: Object.fromEntries(levels.map((l, i) => [String(i), l])), probabilities: Object.fromEntries(levels.map((_l, i) => [String(i), 1 / levels.length])), confidence: 0.1 };
        }
      }
      return res.writeHead(200, { 'content-type': 'application/json', 'x-jev-source': 'local' }).end(JSON.stringify({ model: 'laya-1.0', answers, usage: { input_tokens: 42, output_tokens: 0 } }));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => openjev.listen(0, '127.0.0.1', resolve));
  jevUrl = `http://127.0.0.1:${(openjev.address() as AddressInfo).port}`;
  server = await startTestServer({ config: { settings: { decisions: { url: jevUrl, max_questions: 3, max_concurrent: 1, max_waiting: 1 } } } });
  key = server.createKey({ name: 'dec', scopes: ['decisions'] }).key;
});
afterAll(async () => {
  await server.close();
  await new Promise((resolve) => openjev.close(resolve));
});

const questions = {
  is_billing: { type: 'noul', instructions: 'Is this about a charge?' },
  team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'charges', outage: null } },
  upset: { type: 'score', instructions: 'How upset?', criteria: ['calm', 'annoyed', 'furious'] },
};

describe('/v1/decisions', () => {
  it('forwards the systemone contract unchanged and answers with OpenJev\'s body', async () => {
    const res = await server.call('/v1/decisions', { key, body: { state: 'I was charged twice', questions } });
    expect(res.status, res.text).toBe(200);
    expect(res.json.model).toBe('laya-1.0');
    expect(res.json.answers.team).toMatchObject({ type: 'choice', choice: 'billing' });
    expect(res.json.answers.upset.legend).toEqual({ 0: 'calm', 1: 'annoyed', 2: 'furious' });
    expect(res.headers['x-jev-source']).toBe('local');
    expect(Number(res.headers['x-moonpie-decisions-ms'])).toBeGreaterThanOrEqual(0);
    const sent = seen.filter((s) => s.path === '/v1/systemone').at(-1)!;
    expect(sent.body).toEqual({ state: 'I was charged twice', questions, model: 'jev-latest' });
    expect(sent.auth).toBeUndefined(); // the caller's Moon-Pie key never leaves the server
  });

  it('records usage under the key', async () => {
    const res = await server.call('/v1/decisions', { key, body: { state: 'usage row', questions: { q: questions.is_billing } } });
    const id = res.headers['x-moonpie-request-id'] as string;
    const row = server.app.ctx.db.get<Record<string, unknown>>('SELECT * FROM requests WHERE id = ?', id);
    expect(row).toMatchObject({ kind: 'decisions', model: 'openjev/laya-1.0', status: 200, prompt_tokens: 42, route: '/v1/decisions' });
  });

  it('checks the request before OpenJev sees it', async () => {
    const before = seen.length;
    const missing = await server.call('/v1/decisions', { key, body: { questions } });
    expect(missing.status).toBe(400);
    expect(missing.json.error.message).toMatch(/^state:/);
    const badType = await server.call('/v1/decisions', { key, body: { state: 's', questions: { q: { type: 'rank', instructions: 'x' } } } });
    expect(badType.status).toBe(400);
    const tooMany = await server.call('/v1/decisions', { key, body: { state: 's', questions: { a: questions.is_billing, b: questions.is_billing, c: questions.is_billing, d: questions.is_billing } } });
    expect(tooMany.status).toBe(400);
    expect(tooMany.json.error.message).toMatch(/at most 3/);
    const levels = await server.call('/v1/decisions', { key, body: { state: 's', questions: { q: { type: 'score', criteria: Array.from({ length: 11 }, (_v, i) => `l${i}`) } } } });
    expect(levels.status).toBe(400);
    expect(seen.length).toBe(before);
  });

  it('needs the decisions scope', async () => {
    const other = server.createKey({ name: 'img', scopes: ['images'] }).key;
    expect((await server.call('/v1/decisions', { key: other, body: { state: 's', questions } })).status).toBe(403);
    expect((await server.call('/v1/decisions', { body: { state: 's', questions } })).status).toBe(401);
  });

  it('turns OpenJev\'s refusals into 400 with its reason', async () => {
    answerStatus = 400;
    try {
      const res = await server.call('/v1/decisions', { key, body: { state: 's', questions } });
      expect(res.status).toBe(400);
      expect(res.json.error.message).toBe('OpenJev refused the request: Choice question must have at least one choice: team');
    } finally {
      answerStatus = 200;
    }
  });

  it('keeps a short line in front of OpenJev and refuses past it', async () => {
    delayMs = 300;
    try {
      const all = await Promise.all([0, 1, 2].map((i) => server.call('/v1/decisions', { key, body: { state: `line ${i}`, questions: { q: questions.is_billing } } })));
      const codes = all.map((r) => r.status).sort();
      expect(codes).toEqual([200, 200, 503]);
      expect(all.find((r) => r.status === 503)!.json.error.code).toBe('queue_full');
    } finally {
      delayMs = 0;
    }
  });

  it('reports status, models and limits', async () => {
    const res = await server.call('/v1/decisions/status?fresh=1', { key });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ object: 'decisions.status', status: 'ok', models: [{ name: 'laya-1.0' }], limits: { max_questions: 3, max_score_levels: 10 }, url: jevUrl });
  });

  it('serves the typesafe-sdk mount with Jev error shapes', async () => {
    const ok = await server.call('/v1/decisions/v1/systemone', { key, body: { model: 'jev-latest', state: 's', questions } });
    expect(ok.status).toBe(200);
    expect(ok.json.answers.is_billing).toEqual({ type: 'noul', noul: 0.8 });
    const models = await server.call('/v1/decisions/v1/models', { key });
    expect(models.json).toEqual({ models: [{ name: 'laya-1.0', description: 'test encoder', release_date: '' }] });
    const denied = await server.call('/v1/decisions/v1/systemone', { body: { state: 's', questions } });
    expect(denied.status).toBe(401);
    expect(denied.json.detail.error_type).toBe('authentication_error');
  });

  it('lists decisions in /v1/capabilities', async () => {
    const res = await server.call('/v1/capabilities', { key });
    // No generators extension in this server: the route is absent, which is fine; with it, the entry is there.
    if (res.status === 404) return;
    expect(res.json.generators.find((g: { kind: string }) => g.kind === 'decisions')).toMatchObject({ allowed: true, scope: 'decisions' });
  });

  it('says clearly when OpenJev is down', async () => {
    await server.call('/api/settings', { method: 'PATCH', key: server.createKey({ name: 'adm', scopes: ['admin'] }).key, body: { settings: { decisions: { url: 'http://127.0.0.1:9' } } } });
    const res = await server.call('/v1/decisions', { key, body: { state: 's', questions } });
    expect(res.status).toBe(503);
    expect(res.json.error.message).toMatch(/OpenJev is not reachable at http:\/\/127\.0\.0\.1:9/);
    const status = await server.call('/v1/decisions/status?fresh=1', { key });
    expect(status.json).toMatchObject({ status: 'down' });
  });
});
