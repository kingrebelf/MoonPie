/** Pure helpers of the passkey steps (sign-in page, Settings → Account), kept apart so they can be tested in node. */
import { ApiError } from '../../api';

/** A passkey challenge the server sent with its 401 once the password was right (SEC-F04). */
export interface PasskeyOffer {
  challenge_id: string;
  options: Record<string, unknown>;
}

export function passkeyOfferOf(e: unknown): PasskeyOffer | null {
  if (!(e instanceof ApiError) || e.status !== 401) return null;
  const offer = e.extra?.['passkey'] as Partial<PasskeyOffer> | undefined;
  return offer && typeof offer.challenge_id === 'string' && offer.options && typeof offer.options === 'object' ? { challenge_id: offer.challenge_id, options: offer.options } : null;
}

/** The browser's own refusal (the person closed the passkey prompt, or it timed out) is not a wrong credential. */
export function passkeyCancelled(e: unknown): boolean {
  return e instanceof Error && (e.name === 'NotAllowedError' || e.name === 'AbortError' || /cancel|not allowed|timed out/i.test(e.message)) && !(e instanceof ApiError);
}

/** A short, readable name for a user agent: "Firefox on Linux". The full string is in the tooltip. */
export function browserName(agent: string | null): string {
  if (!agent) return 'Unknown browser';
  if (/MoonPie-Desktop|Electron/i.test(agent)) return 'Moon-Pie desktop app';
  const browser = /Edg\//.test(agent) ? 'Edge' : /OPR\//.test(agent) ? 'Opera' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : /curl|python|node|axios|go-http/i.test(agent) ? 'A script' : 'A browser';
  const os = /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iOS' : /Windows/.test(agent) ? 'Windows' : /Mac OS X|Macintosh/.test(agent) ? 'macOS' : /Linux/.test(agent) ? 'Linux' : null;
  return os ? `${browser} on ${os}` : browser;
}
