/** Moonlight Shift (`/v1/moonlight*`, docs/MOONLIGHT.md): one function per route. */
import { MOONLIGHT_ROUTES } from '@moonpie/shared';
import type { MoonlightConfig, MoonlightStatus, TrayNight, Wish, WishCreate, WishEstimate } from '@moonpie/shared';
import { del, get, patch, path, post, put } from '../../../api/endpoints/core';
import type { CallOptions } from '../../../api/endpoints/core';

export const moonlightApi = {
  status: (o?: CallOptions) => get<MoonlightStatus>(MOONLIGHT_ROUTES.status, o),
  addWish: (wish: WishCreate) => post<Wish>(MOONLIGHT_ROUTES.wishes, wish),
  removeWish: (id: string) => del<{ id: string; deleted: true }>(path(MOONLIGHT_ROUTES.wish, { id })),
  estimate: (wish: WishCreate, o?: CallOptions) => post<WishEstimate>(MOONLIGHT_ROUTES.estimate, wish, o),
  tray: (o?: CallOptions) => get<{ nights: TrayNight[] }>(MOONLIGHT_ROUTES.tray, o),
  verdict: (items: { job_id: string; verdict: 'keep' | 'toss' | 'clear' }[]) => post<{ kept: number; tossed: number }>(MOONLIGHT_ROUTES.trayVerdict, { items }),
  /** "Keep picks, toss rest" for one night. */
  finish: (night: string) => post<{ kept: number; tossed: number }>(MOONLIGHT_ROUTES.trayFinish, { night }),
  setSurprise: (on: boolean) => put<{ surprise_me: boolean }>(MOONLIGHT_ROUTES.prefs, { surprise_me: on }),
  settings: (o?: CallOptions) => get<MoonlightConfig>(MOONLIGHT_ROUTES.settings, o),
  saveSettings: (body: Partial<MoonlightConfig>) => patch<MoonlightConfig>(MOONLIGHT_ROUTES.settings, body),
  runNow: () => post<MoonlightStatus['shift']>(MOONLIGHT_ROUTES.runNow, {}),
  stop: () => post<{ ok: true }>(MOONLIGHT_ROUTES.stop, {}),
};

/**
 * "Do it tonight" from a studio form: the moon button beside Create arms this, and the form's own submit then leaves
 * the request as a wish instead of running it (StudioView's `submit`). One flag for the page: a form submits once.
 */
export const tonight = {
  at: 0,
  arm(): void {
    this.at = Date.now();
  },
  disarm(): void {
    this.at = 0;
  },
  /** True once, and only for the submit that follows the click at once (a form that did not submit forgets it). */
  take(): boolean {
    const armed = Date.now() - this.at < 10_000;
    this.at = 0;
    return armed;
  },
};

/** A studio request in a few words, for the wish list. */
export function wishLabel(kind: string, body: Record<string, unknown>): string {
  const what: Record<string, string> = { image: 'Picture', cutout: 'Cut-out', '3d': '3D model', sound: 'Sound', music: 'Song', video: 'Video' };
  const text = [body.name, body.prompt, body.lyrics].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const n = typeof body.variations === 'number' && body.variations > 1 ? `${body.variations} × ` : '';
  return `${n}${what[kind] ?? kind}${text ? `: ${text.replace(/\s+/g, ' ').trim()}` : ''}`.slice(0, 200);
}
