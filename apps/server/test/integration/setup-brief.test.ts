import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, startTestServer, type TestServer } from '../helpers.js';

/** `GET /api/system/setup-brief`: the owner's session only, and never a secret in the answer. */
describe('GET /api/system/setup-brief', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startTestServer();
    await server.app.ctx.users.create('owner', 'a-long-password', 'owner');
    await server.app.ctx.users.create('operator', 'a-long-password', 'operator');
    writeFileSync(join(server.home, 'secrets', 'tunnel-token'), 'eyJtunnel-token-that-must-never-appear-0123456789');
  });
  afterAll(async () => {
    await server.close();
  });

  it('answers the owner with the brief of this install, probed live', async () => {
    const session = await login(server, 'owner', 'a-long-password');
    const response = await server.call('/api/system/setup-brief', { session });
    expect(response.status).toBe(200);
    expect(response.json.markdown).toContain('# Moon-Pie: AI setup brief');
    expect(response.json.markdown).toContain(`127.0.0.1:${server.port} | full | yes`);
    expect(response.json.markdown).toContain(`127.0.0.1:${server.publicPort} | public-api | yes | no UI (good)`);
    expect(response.json.next_step).toMatchObject({ id: expect.any(String) });
    expect(response.text).not.toContain('tunnel-token-that-must-never-appear');
    const full = await server.call('/api/system/setup-brief?full=1', { session });
    expect(full.status).toBe(200);
    expect(full.json.markdown.length).toBeGreaterThan(response.json.markdown.length);
    const audit = server.app.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action = 'system.setup_brief'");
    expect(audit.length).toBeGreaterThanOrEqual(2);
  });

  it('refuses everyone else: no credential, an operator, any API key (even admin), the public-api listener', async () => {
    expect((await server.call('/api/system/setup-brief')).status).toBe(401);
    const operator = await login(server, 'operator', 'a-long-password');
    expect((await server.call('/api/system/setup-brief', { session: operator })).status).toBe(403);
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    expect((await server.call('/api/system/setup-brief', { key: admin })).status).toBe(403);
    expect((await server.call('/api/system/setup-brief', { key: admin, port: server.publicPort })).status).toBe(404);
  });
});
