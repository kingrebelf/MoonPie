import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NetworkReportSchema } from '@moonpie/shared';
import { networkReport } from '../../src/admin/network-routes.js';
import { login, startTestServer, type TestServer } from '../helpers.js';

describe('Settings → Network: GET /api/system/network', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startTestServer({ config: { settings: { network: { mode: 'reverse-proxy', public_urls: ['https://ai.example.com'] } } } });
    await server.app.ctx.users.create('owner', 'owner-password-1', 'owner');
    await server.app.ctx.users.create('viewer', 'viewer-password-1', 'viewer');
  });
  afterAll(async () => server.close());

  it('is for admins only, and only on full listeners', async () => {
    expect((await server.call('/api/system/network')).status).toBe(401);
    const viewer = await login(server, 'viewer', 'viewer-password-1');
    expect((await server.call('/api/system/network', { session: viewer })).status).toBe(403);
    expect((await server.call('/api/system/network', { port: server.publicPort })).status).toBe(404);
  });

  it('runs the rules against fake DNS and HTTP and says what is wrong', async () => {
    const report = await networkReport(server.app.ctx, {
      resolve: async () => ({ addresses: ['203.0.113.9'], error: null }),
      publicIp: async () => '198.51.100.7',
      http: async (url) => (url.startsWith('http://127.0.0.1') ? { status: 200, body: '{"status":"ok","service":"moonpie"}' } : { error: 'connect ETIMEDOUT', code: 'ETIMEDOUT' }),
    });
    NetworkReportSchema.parse(report);
    expect(report.ok).toBe(false);
    const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]));
    expect(byId.local?.status).toBe('ok');
    expect(byId.dns?.status).toBe('warn');
    expect(byId.dns?.fix).toContain('198.51.100.7');
    expect(byId.https?.status).toBe('fail');
    expect(byId.https?.fix).toMatch(/forward ports 80\/443/);
  });

  it('answers the owner with a report (the real probes; the example host does not resolve to Moon-Pie)', async () => {
    const owner = await login(server, 'owner', 'owner-password-1');
    const answer = await server.call('/api/system/network', { session: owner });
    expect(answer.status).toBe(200);
    const report = NetworkReportSchema.parse(answer.json);
    expect(report.mode).toBe('reverse-proxy');
    expect(report.checks.find((check) => check.id === 'local')?.status).toBe('ok');
  }, 40_000);
});
