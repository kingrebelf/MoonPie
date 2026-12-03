import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobCallbackPayload, JobCallbackView } from '@moonpie/shared';
import { REDELIVER_PER_HOUR } from '../../src/generators/callbacks.js';
import { startGenServer, waitJob, type GenServer } from './helpers.js';

interface Hook {
  server: Server;
  port: number;
  received: { path: string; headers: IncomingMessage['headers']; body: string }[];
  /** Status to answer per request path, in order; 204 once the list is used up. */
  plan: Map<string, number[]>;
}

async function startHook(): Promise<Hook> {
  const received: Hook['received'] = [];
  const plan = new Map<string, number[]>();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      const path = req.url ?? '/';
      received.push({ path, headers: req.headers, body });
      const status = plan.get(path)?.shift() ?? 204;
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port, received, plan };
}

/**
 * Job webhooks: `callback_url` / `callback_secret` on a create request, a signed `job.finished` POST when the job
 * ends, retries with backoff, the delivery status on the job, the SSRF guard and `POST /v1/jobs/{id}/callback/redeliver`.
 * The receiver is a local HTTP server reached through a test resolver (`hooks.test` → 127.0.0.1).
 */
describe('generators: job webhooks', () => {
  let server: GenServer;
  let hook: Hook;
  let key: string;
  let other: string;
  const url = (path: string): string => `http://hooks.test:${hook.port}${path}`;
  const callbackOf = async (id: string, until: (callback: JobCallbackView) => boolean): Promise<JobCallbackView> => {
    const job = await waitJob(server, key, id, { timeoutMs: 30000, until: (current) => !!current.callback && until(current.callback as JobCallbackView) });
    return job.callback as JobCallbackView;
  };
  const deliveriesTo = (path: string) => hook.received.filter((entry) => entry.path === path);
  const setHooks = (): void => {
    const callbacks = server.generators.callbacks;
    if (!callbacks) throw new Error('the generators extension has no callbacks');
    callbacks.test = {
      allowAddresses: ['127.0.0.1'],
      random: () => 0,
      resolver: async (name) => (name === 'hooks.test' ? ['127.0.0.1'] : name === 'intranet.test' ? ['10.1.2.3'] : []),
    };
  };

  beforeAll(async () => {
    hook = await startHook();
    server = await startGenServer({ workerPortBase: 9700, generators: { callbacks: { retry_base_s: 1, max_attempts: 3 } } });
    setHooks();
    key = server.createKey({ name: 'hooks' }).key;
    other = server.createKey({ name: 'other' }).key;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    await new Promise<void>((resolve) => hook?.server.close(() => resolve()));
  });

  it('signs and delivers a job.finished summary, and records the delivery on the job', async () => {
    const created = await server.call('/v1/images/generations', { key, body: { prompt: 'a lighthouse', callback_url: url('/ok?token=abc'), callback_secret: 'a-very-secret-value-123' } });
    expect(created.status).toBe(202);
    expect(created.json.callback).toMatchObject({ url: `http://hooks.test:${hook.port}/ok?…`, has_secret: true, attempts: 0, max_attempts: 3 });
    expect(['pending', 'delivering', 'delivered']).toContain(created.json.callback.status);
    // The callback fields are not part of the echoed request.
    expect(created.json.params).not.toHaveProperty('callback_url');
    expect(created.json.params).not.toHaveProperty('callback_secret');
    const id = created.json.id as string;
    const callback = await callbackOf(id, (current) => current.status === 'delivered');
    expect(callback).toMatchObject({ attempts: 1, last_status: 204, last_error: null });
    expect(callback.delivered_at).toBeGreaterThan(0);
    expect(JSON.stringify(callback)).not.toContain('a-very-secret-value-123');

    const [delivery] = deliveriesTo('/ok?token=abc');
    expect(delivery).toBeDefined();
    const payload = JSON.parse(delivery!.body) as JobCallbackPayload;
    expect(payload).toMatchObject({ event: 'job.finished', delivery_id: `${id}.0`, attempt: 1, job: { id, kind: 'image', state: 'succeeded', params: { prompt: 'a lighthouse' } } });
    expect(payload.job.links.status_url).toBe(`/v1/jobs/${id}`);
    expect(payload.job.links.result_url).toBe(`/v1/jobs/${id}/result`);
    expect(delivery!.headers['x-moonpie-event']).toBe('job.finished');
    expect(delivery!.headers['x-moonpie-delivery']).toBe(`${id}.0`);
    const timestamp = delivery!.headers['x-moonpie-timestamp'] as string;
    const expected = `sha256=${createHmac('sha256', 'a-very-secret-value-123').update(`${timestamp}.${delivery!.body}`).digest('hex')}`;
    expect(delivery!.headers['x-moonpie-signature']).toBe(expected);

    // Jobs without a callback have no `callback` field.
    const plain = await server.call('/v1/images/generations', { key, body: { prompt: 'no hook' } });
    expect(plain.json).not.toHaveProperty('callback');
  });

  it('retries 5xx answers with backoff, and gives up at once on other 4xx answers', async () => {
    hook.plan.set('/flaky', [503]);
    const flaky = (await server.call('/v1/images/generations', { key, body: { prompt: 'flaky', callback_url: url('/flaky') } })).json.id as string;
    const retried = await callbackOf(flaky, (current) => current.status === 'delivered');
    expect(retried).toMatchObject({ attempts: 2, last_status: 204, has_secret: false });
    const flakyDeliveries = deliveriesTo('/flaky');
    expect(flakyDeliveries.map((entry) => entry.headers['x-moonpie-attempt'])).toEqual(['1', '2']);
    expect(new Set(flakyDeliveries.map((entry) => entry.headers['x-moonpie-delivery']))).toEqual(new Set([`${flaky}.0`]));
    expect(flakyDeliveries[1]!.headers['x-moonpie-signature']).toBeUndefined();

    hook.plan.set('/gone', [404]);
    const gone = (await server.call('/v1/images/generations', { key, body: { prompt: 'gone', callback_url: url('/gone') } })).json.id as string;
    const failed = await callbackOf(gone, (current) => current.status === 'failed');
    expect(failed).toMatchObject({ attempts: 1, last_status: 404, next_attempt_at: null });
    expect(failed.last_error).toContain('HTTP 404');
  });

  it('stops after max_attempts and can be delivered again on request, by its owner only', async () => {
    hook.plan.set('/down', [500, 502, 503]);
    const id = (await server.call('/v1/images/generations', { key, body: { prompt: 'down', callback_url: url('/down') } })).json.id as string;
    const failed = await callbackOf(id, (current) => current.status === 'failed');
    expect(failed).toMatchObject({ attempts: 3, max_attempts: 3, last_status: 503 });

    expect((await server.call(`/v1/jobs/${id}/callback/redeliver`, { key: other, method: 'POST', body: {} })).status).toBe(404);
    const again = await server.call(`/v1/jobs/${id}/callback/redeliver`, { key, method: 'POST', body: {} });
    expect(again.status).toBe(200);
    expect(again.json.callback).toMatchObject({ status: 'pending', attempts: 0 });
    const delivered = await callbackOf(id, (current) => current.status === 'delivered');
    expect(delivered.attempts).toBe(1);
    expect(deliveriesTo('/down').at(-1)!.headers['x-moonpie-delivery']).toBe(`${id}.1`);

    // SEC-35: at most REDELIVER_PER_HOUR redeliveries per job per hour (one is used above).
    for (let round = 2; round <= REDELIVER_PER_HOUR; round += 1) {
      expect((await server.call(`/v1/jobs/${id}/callback/redeliver`, { key, method: 'POST', body: {} })).status).toBe(200);
      await callbackOf(id, (current) => current.status === 'delivered');
      expect(deliveriesTo('/down').at(-1)!.headers['x-moonpie-delivery']).toBe(`${id}.${round}`);
    }
    const limited = await server.call(`/v1/jobs/${id}/callback/redeliver`, { key, method: 'POST', body: {} });
    expect([limited.status, limited.json.error.code]).toEqual([429, 'rate_limited']);

    const plain = (await server.call('/v1/images/generations', { key, body: { prompt: 'no hook either' } })).json.id as string;
    await waitJob(server, key, plain);
    const conflict = await server.call(`/v1/jobs/${plain}/callback/redeliver`, { key, method: 'POST', body: {} });
    expect([conflict.status, conflict.json.error.code]).toEqual([409, 'conflict']);
  });

  it('refuses bad callback fields before any job is made, and private targets unless an admin allows them', async () => {
    const refuse = async (body: Record<string, unknown>, text: string): Promise<void> => {
      const response = await server.call('/v1/images/generations', { key, body: { prompt: 'x', ...body } });
      expect(response.status, JSON.stringify(response.json)).toBe(422);
      expect(response.json.error.message).toContain(text);
    };
    await refuse({ callback_url: 'ftp://example.com/hook' }, 'http:// or https://');
    await refuse({ callback_url: 'https://user:pw@example.com/hook' }, 'user name or password');
    await refuse({ callback_url: 'http://127.0.0.1:9/hook' }, 'private or loopback');
    await refuse({ callback_url: 'http://localhost/hook' }, 'this machine');
    await refuse({ callback_url: 'https://example.com/hook', callback_secret: 'short' }, 'callback_secret must be');
    await refuse({ callback_secret: 'a-very-secret-value-123' }, 'needs a callback_url');

    // A name that resolves to a private address is refused at delivery time, and not retried.
    const id = (await server.call('/v1/images/generations', { key, body: { prompt: 'intranet', callback_url: 'http://intranet.test/hook' } })).json.id as string;
    const failed = await callbackOf(id, (current) => current.status === 'failed');
    expect(failed.attempts).toBe(1);
    expect(failed.last_error).toContain('private');

    // With the admin setting on, a private address is accepted (link-local never is).
    server.app.ctx.config.patch({ generators: { callbacks: { allow_private: true } } });
    const allowed = await server.call('/v1/images/generations', { key, body: { prompt: 'lan', callback_url: `http://127.0.0.1:${hook.port}/lan` } });
    expect(allowed.status).toBe(202);
    await callbackOf(allowed.json.id as string, (current) => current.status === 'delivered');
    expect(deliveriesTo('/lan')).toHaveLength(1);
    await refuse({ callback_url: 'http://169.254.169.254/latest' }, 'link-local');
    server.app.ctx.config.patch({ generators: { callbacks: { allow_private: false } } });
  });

  it('takes the callback fields from multipart bodies too', async () => {
    const boundary = 'mp-boundary-1234';
    const part = (name: string, value: string): string => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const body = Buffer.from(`${part('prompt', 'multipart')}${part('callback_url', url('/multi'))}--${boundary}--\r\n`);
    const created = await server.call('/v1/images/generations', { key, body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(created.status, created.text).toBe(202);
    await callbackOf(created.json.id as string, (current) => current.status === 'delivered');
    expect(deliveriesTo('/multi')).toHaveLength(1);
  });

  it('works on the single-studio page too, which can send it again for its own kinds only', async () => {
    const created = await server.call('/api/studio/v1/images/generations', { port: server.studio.images, key, body: { prompt: 'studio page', callback_url: url('/page') } });
    expect(created.status, created.text).toBe(202);
    const id = created.json.id as string;
    await callbackOf(id, (current) => current.status === 'delivered');
    expect(deliveriesTo('/page')).toHaveLength(1);
    expect((await server.call(`/api/studio/v1/jobs/${id}/callback/redeliver`, { port: server.studio.sound, key, method: 'POST', body: {} })).status).toBe(404);
    const again = await server.call(`/api/studio/v1/jobs/${id}/callback/redeliver`, { port: server.studio.images, key, method: 'POST', body: {} });
    expect(again.status, again.text).toBe(200);
    await callbackOf(id, (current) => current.status === 'delivered' && current.attempts === 1);
    await expect.poll(() => deliveriesTo('/page').length).toBe(2);
  });

  it('picks up a delivery that was waiting for a retry when the server stopped', async () => {
    hook.plan.set('/restart', [503]);
    const id = (await server.call('/v1/images/generations', { key, body: { prompt: 'restart', callback_url: url('/restart') } })).json.id as string;
    await callbackOf(id, (current) => current.status === 'retrying');
    await server.stopApp();
    await server.restartApp();
    setHooks();
    const delivered = await callbackOf(id, (current) => current.status === 'delivered');
    expect(delivered.attempts).toBe(2);
    expect(deliveriesTo('/restart')).toHaveLength(2);
  }, 60_000);
});
