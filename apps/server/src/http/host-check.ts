import type { Config, Profile } from '@moonpie/shared';
import { sessionProfile } from './registry.js';

/**
 * SEC-F01: the `Host` allow-list of the listeners that serve the web UI (`full` and `public-ui`).
 *
 * A page on another site can make a browser on this machine send requests to 127.0.0.1 under a host name the page's
 * owner controls (DNS rebinding): the browser then treats the answers as same-origin with that page and lets it read
 * them. Answering only to the host names this server is known by closes that, and makes the WebSocket rule "Origin
 * equals Host" mean something. `settings.network.host_check` decides: `off` (default, today's behaviour), `report`
 * (log each unknown name once, answer as before) or `enforce` (421 Misdirected Request).
 */

/** Names that always mean this machine. */
const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];

/** The host name of a `Host` header or URL authority, lower case, without port or trailing dot. */
export function hostNameOf(value: string): string {
  let host = value.trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end > 0 ? host.slice(0, end + 1) : host;
  }
  host = host.replace(/:\d*$/, '');
  return host.replace(/\.+$/, '');
}

export interface HostAllowList {
  exact: Set<string>;
  /** `*.example.com` entries, stored as `.example.com`. */
  suffixes: string[];
}

/** Every name the server answers to: loopback, the public URLs, the `hosts` map, the bind addresses and `allowed_hosts`. */
export function buildHostAllowList(config: Pick<Config, 'hosts' | 'listeners' | 'settings'>): HostAllowList {
  const exact = new Set<string>(LOOPBACK_NAMES);
  const suffixes: string[] = [];
  const add = (entry: string): void => {
    const raw = entry.trim().toLowerCase();
    if (!raw) return;
    if (raw.startsWith('*.')) {
      suffixes.push(raw.slice(1).replace(/\.+$/, ''));
      return;
    }
    exact.add(hostNameOf(raw));
  };
  for (const url of config.settings.network.public_urls) {
    try {
      add(new URL(url).host);
    } catch {
      // Not a URL: the setting's own check reports it.
    }
  }
  for (const host of Object.keys(config.hosts)) add(host);
  for (const listener of config.listeners) {
    if (listener.host !== '0.0.0.0' && listener.host !== '::') add(listener.host.includes(':') && !listener.host.startsWith('[') ? `[${listener.host}]` : listener.host);
  }
  for (const host of config.settings.network.allowed_hosts) add(host);
  return { exact, suffixes };
}

export function hostAllowed(list: HostAllowList, hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const name = hostNameOf(hostHeader);
  if (!name) return false;
  if (list.exact.has(name)) return true;
  // `foo.localhost` resolves to loopback in every current browser and cannot be rebound.
  if (name.endsWith('.localhost')) return true;
  return list.suffixes.some((suffix) => name.endsWith(suffix) && name.length > suffix.length);
}

/** Profiles whose listeners the check applies to: the ones that serve the web UI and take the session cookie. */
export function hostCheckApplies(profile: Profile): boolean {
  return sessionProfile(profile);
}

/**
 * The live check: rebuilds the list when the config object changes (settings apply without a restart) and remembers
 * which unknown names it has reported, so `report` mode logs each one once.
 */
export class HostGuard {
  private builtFor: unknown = null;
  private list: HostAllowList = { exact: new Set(), suffixes: [] };
  private readonly reported = new Set<string>();

  constructor(
    private readonly config: () => Pick<Config, 'hosts' | 'listeners' | 'settings'>,
    private readonly report: (host: string, mode: 'report' | 'enforce') => void,
  ) {}

  /** True when the request may go on. */
  check(listenerProfile: Profile, hostHeader: string | undefined): boolean {
    const config = this.config();
    const mode = config.settings.network.host_check;
    if (mode === 'off' || !hostCheckApplies(listenerProfile)) return true;
    if (this.builtFor !== config) {
      this.list = buildHostAllowList(config);
      this.builtFor = config;
    }
    if (hostAllowed(this.list, hostHeader)) return true;
    const name = hostHeader ? hostNameOf(hostHeader).slice(0, 255) : '';
    if (!this.reported.has(`${mode}:${name}`) && this.reported.size < 200) {
      this.reported.add(`${mode}:${name}`);
      this.report(name || '(none)', mode);
    }
    return mode === 'report';
  }
}
