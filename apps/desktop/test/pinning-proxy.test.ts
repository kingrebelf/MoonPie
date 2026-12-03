/** SEC-34 item 1: the agent browser's proxy connects only to the address it vetted (no DNS rebinding). */
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PinningProxy } from '../src/main/browser/pinning-proxy';
import { UrlGuard, type LookupFn } from '../src/main/browser/url-guard';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function localSite(): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits++;
    res.end('secret router page');
  });
  server.on('connection', () => hits++);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  closers.push(() => new Promise((r) => server.close(() => r())));
  return { port: (server.address() as net.AddressInfo).port, hits: () => hits };
}

async function startProxy(guard: UrlGuard): Promise<{ port: number; proxy: PinningProxy }> {
  const proxy = new PinningProxy((url) => guard.vet(url));
  const port = await proxy.start();
  closers.push(() => proxy.close());
  return { port, proxy };
}

function viaProxy(proxyPort: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: url, headers: { host: url.startsWith('http') ? new URL(url).host : 'x' } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function connectVia(proxyPort: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let data = '';
    s.on('data', (c) => {
      data += c;
      if (data.includes('\r\n\r\n')) {
        s.destroy();
        resolve(data.split('\r\n')[0]!);
      }
    });
    s.on('error', reject);
    s.on('close', () => resolve(data.split('\r\n')[0] ?? ''));
  });
}

describe('PinningProxy', () => {
  it('a name that flips from public to 127.0.0.1 never reaches the local listener', async () => {
    const site = await localSite();
    let calls = 0;
    // First answer public (what a pre-check would have seen), then loopback (what a second lookup would get).
    const flip: LookupFn = async () => (calls++ === 0 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
    const guard = new UrlGuard({ lookup: flip });
    expect((await guard.check(`http://rebind.example:${site.port}/`)).ok).toBe(true); // the old pre-check
    const { port, proxy } = await startProxy(guard);
    expect((await viaProxy(port, `http://rebind.example:${site.port}/`)).status).toBe(403);
    expect(await connectVia(port, `rebind.example:${site.port}`)).toMatch(/403/);
    expect(await connectVia(port, `127.0.0.1:${site.port}`)).toMatch(/403/);
    expect(site.hits()).toBe(0);
    expect(proxy.refused).toBe(3);
  });

  it('connects to exactly the vetted address (allowed host), for http and CONNECT', async () => {
    const site = await localSite();
    const guard = new UrlGuard({ lookup: async () => [{ address: '127.0.0.1', family: 4 }], policy: { allowedHosts: ['intranet.test'] } });
    const { port } = await startProxy(guard);
    expect(await viaProxy(port, `http://intranet.test:${site.port}/x`)).toEqual({ status: 200, body: 'secret router page' });
    expect(await connectVia(port, `intranet.test:${site.port}`)).toMatch(/200 Connection Established/);
  });

  it('refuses anything but a host:port tunnel or an absolute http URL', async () => {
    const { port } = await startProxy(new UrlGuard({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }));
    expect(await connectVia(port, 'no-port')).toMatch(/400/);
    expect((await viaProxy(port, '/relative')).status).toBe(400);
  });
});
