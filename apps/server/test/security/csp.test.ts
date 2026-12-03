import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from '../helpers.js';

/** The exact policies. A change here is a decision: say in `src/http/security.ts` what needs the new source. */
const UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; " +
  "font-src 'self' data:; connect-src 'self' blob:; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

describe('content security policy', () => {
  let server: TestServer;
  let webDir: string;
  beforeAll(async () => {
    webDir = mkdtempSync(join(tmpdir(), 'moonpie-web-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>Moon-Pie</title><div id="root"></div>');
    writeFileSync(join(webDir, 'app.js'), 'console.log("app")');
    server = await startTestServer({ config: { web: { dir: webDir } } });
  });
  afterAll(async () => {
    await server.close();
    rmSync(webDir, { recursive: true, force: true });
  });
  const csp = async (path: string, port = server.port): Promise<unknown> => (await server.call(path, { port })).headers['content-security-policy'];

  it('sends the web UI its exact policy: blob: for the viewers, no eval, no wasm, no remote origin', async () => {
    for (const path of ['/', '/studio/images', '/setup', '/app.js']) {
      const page = await server.call(path);
      expect(page.status, path).toBe(200);
      expect(page.headers['content-security-policy'], path).toBe(UI_CSP);
    }
    expect(UI_CSP).not.toMatch(/unsafe-eval|wasm|https?:|\*/);
    // `data:` may be an image or a font, never something to connect to or run.
    expect(UI_CSP).toContain("connect-src 'self' blob:;");
    expect(UI_CSP).toContain("script-src 'self';");
  });

  it('keeps the strict policy on API paths, errors included', async () => {
    for (const path of ['/api/keys', '/api/setup/status', '/api/nope', '/v1/models', '/v1/nope', '/health', '/metrics']) expect(await csp(path), path).toBe(API_CSP);
  });

  it('keeps the strict policy on everything a public-api listener answers', async () => {
    for (const path of ['/', '/setup', '/app.js', '/v1/models', '/health', '/api/auth/whoami']) expect(await csp(path, server.publicPort), path).toBe(API_CSP);
  });
});
