/**
 * `moonpie://connect?server=<url>`: a server's Downloads page links here so the app opens with that server's
 * address filled in. Only the address travels; never a key, and nothing is saved or contacted until the person
 * clicks through onboarding (or the add-server form) themselves.
 *
 * Pure functions (no Electron), shared by the main process and the renderer, and unit-tested.
 */

export const DEEP_LINK_SCHEME = 'moonpie';
const MAX_LINK = 2048;
const MAX_SERVER = 512;

/**
 * Validate a server address: http or https only, no user name or password, no query or fragment. The path is
 * dropped (a Moon-Pie server lives at the root of its host; `/v1`, `/downloads` and the like are pages on it).
 * Returns the origin (`https://ai.example.com`, `http://192.168.1.20:7700`) or null.
 */
export function cleanServerAddress(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw.length > MAX_SERVER || /[\s\u0000-\u001f]/.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (!u.hostname) return null;
  return `${u.protocol}//${u.host}`;
}

/** Parse a `moonpie://connect?server=...` link. Anything else (another action, a bad address) gives null. */
export function parseConnectLink(link: string): { server: string } | null {
  if (typeof link !== 'string' || link.length > MAX_LINK) return null;
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return null;
  }
  if (u.protocol !== `${DEEP_LINK_SCHEME}:`) return null;
  // `moonpie://connect?...` parses with host "connect"; `moonpie:connect?...` with pathname "connect".
  const action = (u.host || u.pathname).replace(/^\/+|\/+$/g, '').toLowerCase();
  if (action !== 'connect') return null;
  const server = u.searchParams.get('server');
  if (!server) return null;
  const clean = cleanServerAddress(server);
  return clean ? { server: clean } : null;
}

/** The deep link among command-line arguments (Windows and Linux pass it as an argument), if any. */
export function connectLinkFromArgv(argv: readonly string[]): { server: string } | null {
  for (const arg of argv) {
    if (typeof arg === 'string' && arg.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}:`)) {
      const parsed = parseConnectLink(arg);
      if (parsed) return parsed;
    }
  }
  return null;
}

/** Build the link a Downloads page offers. */
export function buildConnectLink(server: string): string {
  return `${DEEP_LINK_SCHEME}://connect?server=${encodeURIComponent(server)}`;
}

/**
 * Clipboard text that looks like a server address: one http(s) URL, or a Moon-Pie connect link. Used only to offer
 * a one-click suggestion on the onboarding screen.
 */
export function serverFromClipboard(text: string): string | null {
  const t = (text ?? '').trim();
  if (!t || t.length > MAX_LINK || /\s/.test(t)) return null;
  if (t.toLowerCase().startsWith(`${DEEP_LINK_SCHEME}:`)) return parseConnectLink(t)?.server ?? null;
  if (!/^https?:\/\//i.test(t)) return null;
  return cleanServerAddress(t);
}

/**
 * Whether an API key sent to this server address would cross a network in plain text: `http://` to a host that is not
 * this computer, the local network (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7, fe80::/10, `*.local`) or a
 * Tailscale address (100.64/10, `*.ts.net`, whose traffic WireGuard already encrypts). Used to warn, never to refuse.
 */
export function sendsKeyInClearText(address: string): boolean {
  let u: URL;
  try {
    u = new URL(address.trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'http:') return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.ts.net') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return false;
  if (h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return false;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return true;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return !(a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127));
}
