import { describe, expect, it } from 'vitest';
import { SettingsSchema } from '@moonpie/shared';
import { TunnelService, localTargetPort } from '../../src/supervisor/tunnel.js';
import type { Secrets } from '../../src/config/secrets.js';
import type { Supervisor } from '../../src/supervisor/supervisor.js';

function service(quickPort: number | null = null): TunnelService {
  const settings = SettingsSchema.parse({ tunnel: { quick_metrics_port: quickPort } });
  return new TunnelService({ get: () => undefined } as unknown as Supervisor, { has: () => false } as unknown as Secrets, () => settings);
}

/** A fake cloudflared metrics server: answers per port. */
function fake(answers: Record<number, { host: string; service: string; ready?: number }>) {
  const asked: string[] = [];
  const getter = async (url: string): Promise<unknown | null> => {
    asked.push(url);
    const { port, pathname } = new URL(url);
    const a = answers[Number(port)];
    if (!a) return null;
    if (pathname === '/quicktunnel') return { hostname: a.host };
    if (pathname === '/config') return { version: -1, config: { ingress: [{ hostname: '', path: null, service: a.service }] } };
    if (pathname === '/ready') return a.ready === undefined ? null : { status: 200, readyConnections: a.ready };
    return null;
  };
  return { getter, asked };
}

describe('quick tunnel', () => {
  it('finds the trycloudflare address on cloudflared\'s usual ports', async () => {
    const { getter } = fake({ 20242: { host: 'aaa-trinity-privilege-hills.trycloudflare.com', service: 'http://127.0.0.1:7700', ready: 1 } });
    expect(await service().quick([7700], getter)).toEqual({ url: 'https://aaa-trinity-privilege-hills.trycloudflare.com', target: 'http://127.0.0.1:7700', metrics_port: 20242, connections: 1 });
  });

  it('ignores a quick tunnel that forwards somewhere else', async () => {
    const { getter } = fake({ 20241: { host: 'other-app.trycloudflare.com', service: 'http://localhost:3000' } });
    expect(await service().quick([7700], getter)).toBeNull();
  });

  it('ignores a named tunnel (empty quicktunnel host)', async () => {
    const { getter } = fake({ 20241: { host: '', service: 'http://127.0.0.1:7700' } });
    expect(await service().quick([7700], getter)).toBeNull();
  });

  it('asks only the configured port when one is set', async () => {
    const { getter, asked } = fake({ 30000: { host: 'x-y.trycloudflare.com', service: 'http://127.0.0.1:7700' }, 20241: { host: 'z.trycloudflare.com', service: 'http://127.0.0.1:7700' } });
    const quick = await service(30000).quick([7700], getter);
    expect(quick?.url).toBe('https://x-y.trycloudflare.com');
    expect(quick?.connections).toBeNull();
    expect(asked.every((url) => url.startsWith('http://127.0.0.1:30000/'))).toBe(true);
  });

  it('reads local target ports', () => {
    expect(localTargetPort('http://127.0.0.1:7700')).toBe(7700);
    expect(localTargetPort('http://localhost')).toBe(80);
    expect(localTargetPort('https://example.com:7700')).toBeNull();
    expect(localTargetPort('http_status:404')).toBeNull();
  });
});
