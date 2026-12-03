// SEC-27: chat attachments are read with a hard cap, and a platform token never follows a redirect to another host.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { downloadCapped } from '../../src/channels/connector.js';
import { MatrixConnector } from '../../src/channels/matrix.js';

const seen: { host: string; path: string; headers: IncomingHttpHeaders }[] = [];
let home: Server;
let other: Server;
let homeUrl = '';
let otherUrl = '';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  const handler = (name: string) => createServer((req, res) => {
    seen.push({ host: name, path: req.url ?? '', headers: req.headers });
    if (req.url === '/endless') {
      // No Content-Length: 64 KiB chunks until the client goes away.
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(65_536, 1);
      const timer = setInterval(() => res.write(chunk), 1);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/declared') {
      res.writeHead(200, { 'content-length': String(10 * 1024 * 1024) });
      res.end();
      return;
    }
    if (req.url === '/away') {
      res.writeHead(302, { location: `${otherUrl}/file` });
      res.end();
      return;
    }
    if (req.url?.startsWith('/_matrix/client/v1/media/download/')) {
      res.writeHead(307, { location: `${otherUrl}/file` });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('small file');
  });
  home = handler('home');
  other = handler('other');
  homeUrl = await listen(home);
  otherUrl = await listen(other);
});

afterAll(async () => {
  for (const server of [home, other]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const tokenOnlyHome = (url: URL): Record<string, string> => (url.origin === homeUrl ? { authorization: 'Bearer secret-token' } : {});

describe('downloadCapped (SEC-27)', () => {
  it('aborts a body without Content-Length at the cap', async () => {
    await expect(downloadCapped(new URL(`${homeUrl}/endless`), { maxBytes: 1024 * 1024, label: 'test', headersFor: tokenOnlyHome })).rejects.toThrow(/too large/);
  });

  it('refuses early on a declared size above the cap', async () => {
    await expect(downloadCapped(new URL(`${homeUrl}/declared`), { maxBytes: 1024 * 1024, label: 'test', headersFor: tokenOnlyHome })).rejects.toThrow(/too large/);
  });

  it('follows a redirect only where allowed, and the token stays with its host', async () => {
    await expect(downloadCapped(new URL(`${homeUrl}/away`), { maxBytes: 1024, label: 'test', headersFor: tokenOnlyHome })).rejects.toThrow(/redirect .*refused/);
    seen.length = 0;
    const data = await downloadCapped(new URL(`${homeUrl}/away`), { maxBytes: 1024, label: 'test', headersFor: tokenOnlyHome, follow: () => true, maxRedirects: 2 });
    expect(data.toString()).toBe('small file');
    expect(seen.map((hit) => [hit.host, hit.headers.authorization])).toEqual([['home', 'Bearer secret-token'], ['other', undefined]]);
  });

  it('Matrix media: a redirect off the homeserver to plain http is refused, and never carries the token', async () => {
    seen.length = 0;
    const matrix = new MatrixConnector({ token: 'syt_secret', apiBase: homeUrl, state: () => ({}), saveState: () => undefined, joinable: () => false });
    const download = (matrix as unknown as { download(mxc: string, max: number): Promise<Buffer> }).download.bind(matrix);
    await expect(download('mxc://test/abc', 1024)).rejects.toThrow(/refused/);
    expect(seen.filter((hit) => hit.host === 'other')).toEqual([]);
  });
});
