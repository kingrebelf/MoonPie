import { request } from 'node:http';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import type { Settings, TunnelRoutes, TunnelStatus } from '@moonpie/shared';
import type { Secrets } from '../config/secrets.js';
import { ApiError } from '../http/errors.js';
import { isRecord } from '../util/misc.js';
import type { SupervisedChild } from './child.js';
import type { Supervisor } from './supervisor.js';

export const TUNNEL_TOKEN_SECRET = 'tunnel-token';
const CHILD_ID = 'cloudflared';

function getJson(url: string, timeoutMs = 2000): Promise<unknown | null> {
  return new Promise((resolve) => {
    const req = request(url, { method: 'GET', timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        } catch {
          resolve(null);
        }
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (answer: boolean): void => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * The optional `cloudflared` child. It is a child of the server, never of a model, so a model crash cannot take the
 * tunnel down. The token is read from `secrets/tunnel-token` and handed over in the environment (not on the command
 * line, where `ps` would show it). Ingress is managed remotely: `routes()` only reads what cloudflared reports.
 */
export class TunnelService {
  constructor(
    private readonly supervisor: Supervisor,
    private readonly secrets: Secrets,
    private readonly settings: () => Settings,
  ) {}

  private child(): SupervisedChild | undefined {
    return this.supervisor.get(CHILD_ID);
  }

  private metricsUrl(path: string): string {
    return `http://127.0.0.1:${this.settings().tunnel.metrics_port}${path}`;
  }

  /** Pid of our running `cloudflared`, or null: the one process whose forwarding headers `tunnel` trusts. */
  pid(): number | null {
    const child = this.child();
    if (!child || child.state === 'stopped' || child.state === 'failed') return null;
    return child.pid;
  }

  async status(): Promise<TunnelStatus> {
    const child = this.child();
    let connections: number | null = null;
    if (child && child.state !== 'stopped' && child.state !== 'failed') {
      const ready = await getJson(this.metricsUrl('/ready'));
      if (isRecord(ready) && typeof ready.readyConnections === 'number') connections = ready.readyConnections;
    }
    return {
      enabled: this.settings().tunnel.enabled,
      // A locally managed tunnel needs no token: its credentials file plays that part.
      token_present: this.secrets.has(TUNNEL_TOKEN_SECRET) || Boolean(this.settings().tunnel.config_file),
      service: child?.status() ?? null,
      connections,
    };
  }

  /** A token, or a locally managed tunnel's config.yml (`settings.tunnel.config_file`). */
  canStart(): boolean {
    return Boolean(this.settings().tunnel.config_file) || this.secrets.has(TUNNEL_TOKEN_SECRET);
  }

  async start(): Promise<void> {
    const settings = this.settings().tunnel;
    const configFile = settings.config_file;
    const token = configFile ? null : this.secrets.read(TUNNEL_TOKEN_SECRET);
    if (configFile && !existsSync(configFile)) throw new ApiError(409, 'conflict', `settings.tunnel.config_file names ${configFile}, which does not exist: run moonpie-setup network`);
    if (!configFile && !token) throw new ApiError(409, 'conflict', 'no tunnel token: write it to secrets/tunnel-token first, or set up a locally managed tunnel with moonpie-setup network');
    await this.supervisor.remove(CHILD_ID);
    // Another cloudflared on the metrics port would make ours fail to bind while its `/ready` answers our health
    // check: the tunnel would look healthy and not exist. Refuse instead.
    if (await listening(settings.metrics_port)) {
      throw new ApiError(409, 'conflict', `127.0.0.1:${settings.metrics_port} is already in use (another cloudflared?); set settings.tunnel.metrics_port to a free port`);
    }
    const child = this.supervisor.add({
      id: CHILD_ID,
      kind: 'tunnel',
      cmd: settings.binary,
      // Locally managed: the config names the tunnel and its credentials file. Token: handed over in the environment.
      args: ['tunnel', '--no-autoupdate', '--metrics', `127.0.0.1:${settings.metrics_port}`, ...(configFile ? ['--config', configFile] : []), 'run'],
      env: token ? { TUNNEL_TOKEN: token } : {},
      redact: token ? [token] : [],
      health: { url: this.metricsUrl('/ready'), intervalMs: 10_000, startTimeoutMs: 60_000, failuresBeforeRestart: 12 },
      restart: { enabled: true, minDelayMs: 2000, maxDelayMs: 120_000 },
      stopTimeoutMs: 10_000,
    });
    // The tunnel keeps retrying in the background; a slow first connection is not an error for the caller.
    child.start().catch(() => undefined);
  }

  async stop(): Promise<void> {
    await this.supervisor.remove(CHILD_ID);
  }

  async routes(): Promise<TunnelRoutes> {
    // Only our own child is asked. Without one, whatever answers on the metrics port is somebody else's cloudflared
    // (the old stack's, before cutover), and its routes are not ours to report.
    const child = this.child();
    if (!child || child.state === 'stopped' || child.state === 'failed') return { available: false, ingress: [] };
    const config = await getJson(this.metricsUrl('/config'));
    const inner = isRecord(config) && isRecord(config.config) ? config.config : null;
    if (!inner || !Array.isArray(inner.ingress)) return { available: false, ingress: [] };
    return {
      available: true,
      ingress: inner.ingress.filter(isRecord).map((rule) => ({
        hostname: typeof rule.hostname === 'string' ? rule.hostname : null,
        service: typeof rule.service === 'string' ? rule.service : null,
        path: typeof rule.path === 'string' ? rule.path : null,
      })),
    };
  }
}
