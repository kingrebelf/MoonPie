import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pinnedFetch, SsrfError } from '../../src/util/ssrf.js';

let server: Server;
let port: number;
const seen: { host: string | undefined; method: string | undefined; body: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      seen.push({ host: req.headers.host, method: req.method, body });
      if (req.url === '/redirect') return res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
      if (req.url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        setTimeout(() => res.end('data: two\n\n'), 20);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-test': 'yes' }).end(JSON.stringify({ ok: true, echo: body }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('pinned fetch (MCP over http, DNS rebinding)', () => {
  it('sends every request to the checked address with the original Host, and streams the answer', async () => {
    // "mcp.example" would resolve anywhere at request time; the pinned fetch never asks DNS again.
    const fetch = pinnedFetch(new URL(`http://mcp.example:${port}/mcp`), '127.0.0.1');
    const response = await fetch(`http://mcp.example:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0"}' });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-test')).toBe('yes');
    expect(await response.json()).toEqual({ ok: true, echo: '{"jsonrpc":"2.0"}' });
    expect(seen.at(-1)).toMatchObject({ host: `mcp.example:${port}`, method: 'POST' });
    const events = await fetch(`http://mcp.example:${port}/events`);
    expect(await events.text()).toBe('data: one\n\ndata: two\n\n');
  });

  it('refuses other origins and redirects', async () => {
    const fetch = pinnedFetch(new URL(`http://mcp.example:${port}/mcp`), '127.0.0.1');
    await expect(fetch(`http://other.example:${port}/mcp`)).rejects.toBeInstanceOf(SsrfError);
    await expect(fetch(`https://mcp.example:${port}/mcp`)).rejects.toBeInstanceOf(SsrfError);
    await expect(fetch(`http://mcp.example:${port}/redirect`)).rejects.toThrow(/redirects are not followed/);
  });
});
