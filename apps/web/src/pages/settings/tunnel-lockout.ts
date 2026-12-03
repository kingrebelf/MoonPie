/**
 * Stopping the tunnel (or turning off "start with the server") while this page is reached through it locks the admin
 * out: the page stops answering and the tunnel can only be started again from the local network.
 */
import type { HelpContent, RiskConfirmItem } from '@moonpie/ui';
import { api, type Config } from '../../api';

type Ingress = readonly { hostname: string | null }[];

/** Whether `host` (default: this page's) is one of the tunnel's public hostnames. */
export function viaTunnel(ingress: Ingress, host: string = typeof location === 'undefined' ? '' : location.hostname): boolean {
  const h = host.toLowerCase();
  return h !== '' && ingress.some((i) => !!i.hostname && i.hostname.toLowerCase() === h);
}

export const LOCKOUT_TEXT =
  'You are connected through this tunnel. After stopping it this page stops working, and the tunnel can only be started again from the local network.';

const LOCKOUT_HELP: HelpContent = {
  title: 'Tunnel off at start-up',
  summary: 'After the next restart the tunnel stays down.',
  details: `${LOCKOUT_TEXT} With this off, a restart of the server is enough to cut you off.`,
  when: 'Only when you can reach the server on the local network (or through another way in).',
  risk: 'danger',
  recommended: 'On, while you manage this server through the tunnel.',
};

const tunnelEnabled = (c: Config | undefined): boolean | undefined => {
  const t = (c as { settings?: { tunnel?: { enabled?: unknown } } } | undefined)?.settings?.tunnel?.enabled;
  return typeof t === 'boolean' ? t : undefined;
};

/** Whether saving `draft` over `server` turns "start the tunnel with the server" off. */
export const turnsTunnelOff = (server: Config | undefined, draft: Config | undefined): boolean => tunnelEnabled(server) !== false && tunnelEnabled(draft) === false;

/**
 * The extra "are you sure" for a save that turns `settings.tunnel.enabled` off while this page comes through the
 * tunnel; null otherwise (also when the routes cannot be read: the tunnel is then not what serves this page).
 */
export async function tunnelLockoutItem(server: Config | undefined, draft: Config | undefined, routes: () => Promise<{ ingress: Ingress }> = () => api.tunnel.routes()): Promise<RiskConfirmItem | null> {
  if (!turnsTunnelOff(server, draft)) return null;
  try {
    const r = await routes();
    if (!viaTunnel(r.ingress)) return null;
  } catch {
    return null;
  }
  return { id: 'settings.tunnel.enabled', label: 'Tunnel, start with the server: off', help: LOCKOUT_HELP };
}
