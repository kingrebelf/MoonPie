import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { ProjectEgress } from '@moonpie/shared';
import { resolvePublicTarget, SsrfError, type Resolver } from '../util/ssrf.js';

/** Where the proxy socket and the relay script appear inside a sandbox. */
export const EGRESS_MOUNT = '/run/moonpie';
export const EGRESS_RELAY_PORT = 3128;

/**
 * A sandbox with network `egress` has its own network namespace: no interfaces but its private loopback. This
 * relay runs inside it, listens on 127.0.0.1 and pipes every connection to the server's proxy over a unix socket
 * that is bind-mounted into the sandbox. It forks into the background once it is listening, so the command that
 * follows can use the proxy at once.
 */
const RELAY_PY = `import os, socket, sys, threading
SOCK = '${EGRESS_MOUNT}/proxy.sock'
def pump(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d:
                break
            b.sendall(d)
    except OSError:
        pass
    finally:
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                s.close()
            except OSError:
                pass
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    srv.bind(('127.0.0.1', ${EGRESS_RELAY_PORT}))
except OSError:
    sys.exit(0)
srv.listen(128)
if os.fork():
    os._exit(0)
os.setsid()
nul = os.open(os.devnull, os.O_RDWR)
for fd in (0, 1, 2):
    os.dup2(nul, fd)
while True:
    try:
        c, _ = srv.accept()
    except OSError:
        continue
    try:
        u = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        u.connect(SOCK)
    except OSError:
        c.close()
        continue
    threading.Thread(target=pump, args=(c, u), daemon=True).start()
    threading.Thread(target=pump, args=(u, c), daemon=True).start()
`;

/** A host the allow-list (`agents.sandbox.egress_hosts`) does not name. */
export class EgressHostRefused extends SsrfError {
  constructor(host: string) {
    super(`${host} is not on the egress allow-list (agents.sandbox.egress_hosts)`);
  }
}

/** Ports sandboxes reach through the proxy by default: plain HTTP and HTTPS, not SSH, SMTP or databases. */
export const EGRESS_PORTS: readonly number[] = [80, 443];

export interface EgressProxyOptions {
  /** Directory that holds `proxy.sock` and `relay.py`; mounted read-only into sandboxes. */
  dir: string;
  /** Test hooks, never set from request data. */
  resolver?: Resolver;
  allowAddresses?: readonly string[];
  /** Destination ports the proxy connects to. Default {@link EGRESS_PORTS} (80 and 443); `'any'` is for tests. */
  allowPorts?: readonly number[] | 'any';
  /**
   * `agents.sandbox.egress_hosts`, read on every request: null = any public host (the SSRF guard still applies); a
   * list = only these host names (`*.example.com` for its subdomains). Checked on the name the sandbox asked for,
   * before it is resolved.
   */
  allowHosts?: () => readonly string[] | null;
  onRequest?: (info: { host: string; port: number; allowed: boolean; reason?: string; project: string | null }) => void;
}

/** Traffic of one project through the egress proxy since the server started (in memory only). */
export type EgressStats = Omit<ProjectEgress, 'project_id' | 'allow_list'>;

/** Lower-case, no trailing dot, no brackets. */
function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/**
 * Does `host` match the allow-list? An entry is a host name (exact match, any case, trailing dot ignored), an IP
 * address written exactly as the sandbox writes it, or `*.example.com` for every subdomain of example.com (not
 * example.com itself: list both). A null list allows everything.
 */
export function egressHostAllowed(host: string, list: readonly string[] | null | undefined): boolean {
  if (!list) return true;
  const name = normalizeHost(host);
  if (!name) return false;
  for (const raw of list) {
    const entry = normalizeHost(raw);
    if (!entry) continue;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1);
      if (name.endsWith(suffix) && name.length > suffix.length) return true;
    } else if (entry === name) return true;
  }
  return false;
}

/** Projects with a socket of their own at most; beyond this a sandbox uses the shared (unattributed) socket. */
export const EGRESS_MAX_PROJECT_SOCKETS = 2000;
/** Name of the per-project socket folders under the proxy directory. */
const PROJECT_SUBDIR = 'p';

/**
 * The only way out of a sandbox with network `egress`: an HTTP proxy (CONNECT for TLS, absolute-URI for plain
 * HTTP) that connects to public addresses only. The name is resolved here, every address must be public, and the
 * connection goes to exactly the address that was checked, so DNS rebinding cannot reach loopback or the LAN.
 */
/** Open client connections the egress proxy accepts at once; Node closes any connection beyond this at once. */
export const EGRESS_MAX_CONNECTIONS = 512;
/** Time a client has to send its request line and headers (CONNECT included). */
export const EGRESS_HEADERS_TIMEOUT_MS = 15_000;

export class EgressProxy {
  readonly dir: string;
  readonly socketPath: string;
  private server: Server | null = null;
  /** Per-project listeners (`<dir>/p/<hash>/proxy.sock`), so traffic can be told apart by project. */
  private readonly projectServers = new Map<string, { dir: string; server: Server }>();
  private readonly sockets = new Set<Duplex>();
  private readonly stats = new Map<string, EgressStats>();
  requests = 0;
  refused = 0;

  constructor(private readonly options: EgressProxyOptions) {
    this.dir = options.dir;
    this.socketPath = join(options.dir, 'proxy.sock');
  }

  private async target(host: string, port: number): Promise<{ address: string; port: number }> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SsrfError('bad port');
    const ports = this.options.allowPorts ?? EGRESS_PORTS;
    if (ports !== 'any' && !ports.includes(port)) throw new SsrfError(`port ${port} is not allowed (only ${ports.join(', ')})`);
    if (!egressHostAllowed(host, this.options.allowHosts?.() ?? null)) throw new EgressHostRefused(host);
    const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const { address } = await resolvePublicTarget(`http://${bracketed}:${port}/`, this.options.resolver, this.options.allowAddresses ?? []);
    return { address, port };
  }

  private statsOf(project: string): EgressStats {
    let entry = this.stats.get(project);
    if (!entry) {
      entry = { connections: 0, refused: 0, bytes_up: 0, bytes_down: 0, last_at: null, refused_hosts: [] };
      this.stats.set(project, entry);
    }
    return entry;
  }

  private note(project: string | null, host: string, port: number, allowed: boolean, reason?: string, byAllowList = false): void {
    this.requests += 1;
    if (!allowed) this.refused += 1;
    if (project) {
      const entry = this.statsOf(project);
      entry.last_at = Math.floor(Date.now() / 1000);
      if (allowed) entry.connections += 1;
      else entry.refused += 1;
      if (byAllowList) {
        entry.refused_hosts = [...entry.refused_hosts.filter((name) => name !== host), host].slice(-10);
      }
    }
    this.options.onRequest?.({ host, port, allowed, project, ...(reason ? { reason } : {}) });
  }

  private count(project: string | null, up: number, down: number): void {
    if (!project || (up <= 0 && down <= 0)) return;
    const entry = this.statsOf(project);
    entry.bytes_up += Math.max(0, up);
    entry.bytes_down += Math.max(0, down);
  }

  /** Traffic counters of one project (zeros when it has sent nothing since the server started). */
  statsFor(project: string): EgressStats {
    const entry = this.stats.get(project);
    return entry ? { ...entry, refused_hosts: [...entry.refused_hosts] } : { connections: 0, refused: 0, bytes_up: 0, bytes_down: 0, last_at: null, refused_hosts: [] };
  }

  /** Every project with traffic, by project id. */
  allStats(): Record<string, EgressStats> {
    return Object.fromEntries([...this.stats.keys()].map((project) => [project, this.statsFor(project)]));
  }

  /**
   * The directory to mount into a sandbox of `project` (a project id): a socket of its own, so its traffic is counted
   * for it. Created on first use (synchronously: the socket exists when this returns). Falls back to the shared
   * directory when the proxy is not running, the path would be too long for a unix socket, or too many exist.
   */
  dirFor(project: string): string {
    if (!this.server) return this.dir;
    const known = this.projectServers.get(project);
    if (known) return known.dir;
    if (this.projectServers.size >= EGRESS_MAX_PROJECT_SOCKETS) return this.dir;
    const dir = join(this.dir, PROJECT_SUBDIR, createHash('sha256').update(project).digest('hex').slice(0, 16));
    const socketPath = join(dir, 'proxy.sock');
    if (Buffer.byteLength(socketPath) > 100) return this.dir;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      rmSync(socketPath, { force: true });
      writeFileSync(join(dir, 'relay.py'), RELAY_PY, { mode: 0o644 });
      const server = this.createListener(project);
      // For a path, Node binds during listen(): the socket file exists when it returns.
      server.listen(socketPath);
      server.once('error', () => this.projectServers.delete(project));
      chmodSync(socketPath, 0o600);
      this.projectServers.set(project, { dir, server });
      return dir;
    } catch {
      return this.dir;
    }
  }

  private onConnect(project: string | null, req: IncomingMessage, client: Duplex, head: Buffer): void {
    const match = /^(\[[0-9a-fA-F:.]+\]|[^:]+):(\d+)$/.exec(req.url ?? '');
    const host = (match?.[1] ?? '').replace(/^\[|\]$/g, '');
    const port = Number(match?.[2] ?? 0);
    const refuse = (status: string, reason: string, byAllowList = false): void => {
      this.note(project, host, port, false, reason, byAllowList);
      client.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${reason}\n`);
    };
    if (!match) return refuse('400 Bad Request', 'malformed CONNECT target');
    client.on('error', () => undefined);
    this.target(host, port).then(
      ({ address }) => {
        const upstream: Socket = connect({ host: address, port });
        this.sockets.add(upstream);
        let counted = false;
        const close = (): void => {
          if (!counted) {
            counted = true;
            this.count(project, upstream.bytesWritten, upstream.bytesRead);
          }
          upstream.destroy();
          client.destroy();
          this.sockets.delete(upstream);
        };
        upstream.setTimeout(300_000, close);
        upstream.once('connect', () => {
          this.note(project, host, port, true);
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.once('error', (error) => {
          if (!upstream.connecting && upstream.bytesRead > 0) return close();
          refuse('502 Bad Gateway', `could not connect: ${error.message}`);
          close();
        });
        upstream.once('close', close);
        client.once('close', close);
      },
      (error: unknown) => refuse('403 Forbidden', `moonpie egress proxy refused ${host}: ${error instanceof Error ? error.message : String(error)}`, error instanceof EgressHostRefused),
    );
  }

  private onHttp(project: string | null, req: IncomingMessage, res: ServerResponse): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('this is a forward proxy: send an absolute URL\n');
      return;
    }
    const port = Number(url.port || 80);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'http:') {
      this.note(project, host, port, false, 'scheme');
      res.writeHead(400, { 'content-type': 'text/plain' }).end('only http:// URLs can be forwarded; use CONNECT for https\n');
      return;
    }
    this.target(host, port).then(
      ({ address }) => {
        const headers = { ...req.headers, host: url.host, connection: 'close' };
        delete (headers as Record<string, unknown>)['proxy-connection'];
        delete (headers as Record<string, unknown>)['proxy-authorization'];
        let up = 0;
        let down = 0;
        req.on('data', (chunk: Buffer) => (up += chunk.length));
        res.once('close', () => this.count(project, up, down));
        const upstream = httpRequest({ host: address, port, method: req.method, path: `${url.pathname}${url.search}`, headers, timeout: 300_000 }, (answer) => {
          this.note(project, host, port, true);
          answer.on('data', (chunk: Buffer) => (down += chunk.length));
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        });
        upstream.on('timeout', () => upstream.destroy(new Error('timed out')));
        upstream.on('error', (error) => {
          if (res.headersSent) return void res.destroy();
          this.note(project, host, port, false, error.message);
          res.writeHead(502, { 'content-type': 'text/plain' }).end(`could not reach ${host}: ${error.message}\n`);
        });
        req.pipe(upstream);
        res.on('close', () => upstream.destroy());
      },
      (error: unknown) => {
        this.note(project, host, port, false, error instanceof Error ? error.message : String(error), error instanceof EgressHostRefused);
        res.writeHead(403, { 'content-type': 'text/plain' }).end(`moonpie egress proxy refused ${host}: ${error instanceof Error ? error.message : String(error)}\n`);
      },
    );
  }

  async start(): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o755 });
    rmSync(this.socketPath, { force: true });
    writeFileSync(join(this.dir, 'relay.py'), RELAY_PY, { mode: 0o644 });
    rmSync(join(this.dir, PROJECT_SUBDIR), { recursive: true, force: true });
    const server = this.createListener(null);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => resolve());
    });
    // The sandbox user is the server user (mapped), so owner-only access is enough.
    chmodSync(this.socketPath, 0o600);
    this.server = server;
  }

  private createListener(project: string | null): Server {
    const server = createServer((req, res) => this.onHttp(project, req, res));
    // A sandboxed command could otherwise hold open_files x processes tunnels, two descriptors each on the server
    // (SEC-35): cap the connections and give a client little time to send its request line and headers.
    server.maxConnections = EGRESS_MAX_CONNECTIONS;
    server.headersTimeout = EGRESS_HEADERS_TIMEOUT_MS;
    server.on('connect', (req, socket, head) => this.onConnect(project, req, socket, head));
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    return server;
  }

  get running(): boolean {
    return this.server !== null;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    for (const socket of this.sockets) socket.destroy();
    const projects = [...this.projectServers.values()];
    this.projectServers.clear();
    await Promise.all(projects.map(({ server: each }) => new Promise<void>((resolve) => each.close(() => resolve()))));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(this.socketPath, { force: true });
    rmSync(join(this.dir, PROJECT_SUBDIR), { recursive: true, force: true });
  }
}
