/**
 * A loopback-only proxy for the agent browser's partitions that connects only to the address it vetted (SEC-34).
 *
 * Without it, the request filter looks a host name up and Chromium looks it up again to connect: a host that answers
 * a public address to the first lookup and 127.0.0.1 or a LAN address to the second (DNS rebinding) gets a request
 * delivered to this computer or the local network before `onHeadersReceived` can refuse the response. Here the
 * proxy resolves the name once, checks every address with the URL guard's rules, and opens the connection to that
 * same address, so nothing is ever sent anywhere else.
 *
 * HTTPS and WebSockets arrive as `CONNECT host:port` tunnels (the TLS stays end to end); plain http arrives as an
 * absolute-URI request and is forwarded. It listens on 127.0.0.1 only and reaches only addresses the guard allows,
 * so it is no use as a way into the local network for anything else on this computer.
 */
import http from 'node:http';
import net from 'node:net';

export type Vet = (url: string) => Promise<{ ok: true; address: string } | { ok: false; reason: string }>;

const HOP_HEADERS = ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade'];

export class PinningProxy {
  private server: http.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  /** Connections refused by the guard (for tests and the log). */
  refused = 0;

  constructor(private readonly vet: Vet) {}

  /** Start on 127.0.0.1 and an unused port; resolves to the port. */
  async start(): Promise<number> {
    if (this.server) return (this.server.address() as net.AddressInfo).port;
    const server = http.createServer((req, res) => void this.forward(req, res));
    server.on('connect', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void this.tunnel(req, socket, head));
    // Plain ws:// through a proxy comes as CONNECT too; an Upgrade on a proxied request is not expected.
    server.on('upgrade', (_req, socket: net.Socket) => socket.destroy());
    server.on('connection', (s: net.Socket) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    return (server.address() as net.AddressInfo).port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async tunnel(req: http.IncomingMessage, client: net.Socket, head: Buffer): Promise<void> {
    client.on('error', () => client.destroy());
    const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(req.url ?? '');
    const port = m ? Number(m[2]) : 0;
    if (!m || port < 1 || port > 65535) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const host = m[1]!;
    const v = await this.vet(`https://${host.includes(':') ? `[${host}]` : host}:${port}/`);
    if (!v.ok) {
      this.refused++;
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: v.address, port });
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => {
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    client.on('close', () => upstream.destroy());
  }

  private async forward(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400).end();
      return;
    }
    const v = await this.vet(url.href);
    if (!v.ok) {
      this.refused++;
      res.writeHead(403, { 'content-type': 'text/plain' }).end(v.reason);
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
    for (const h of HOP_HEADERS) delete headers[h];
    const upstream = http.request({ host: v.address, port: Number(url.port) || 80, method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.pipe(upstream);
  }
}
