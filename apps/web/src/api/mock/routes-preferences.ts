/**
 * Mock of the per-account preferences routes (the real ones live in the server's auth module):
 *   GET /api/auth/preferences  -> { preferences: { … } }
 *   PUT /api/auth/preferences  body { preferences: { … } } -> { preferences: { … } }
 * Any signed-in role; the object is opaque JSON for the server, capped at 16 KB; 401 when signed out.
 * Register with `registerPreferences(router)` in mock/index.ts.
 */
import { err, json } from './router';
import type { Router } from './router';
import { mockState } from './state';

const LIMIT_BYTES = 16 * 1024;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function registerPreferences(router: Router): void {
  const byUser = new Map<string, Record<string, unknown>>();
  const signedOut = () => err(401, 'unauthorized', 'your session has expired; sign in again');

  router.get('/api/auth/preferences', () => {
    const user = mockState.user;
    if (!user) return signedOut();
    return json({ preferences: byUser.get(user.id) ?? {} });
  });

  router.put('/api/auth/preferences', (ctx) => {
    const user = mockState.user;
    if (!user) return signedOut();
    const preferences = ctx.body.preferences;
    if (!isRecord(preferences)) return err(400, 'invalid_request', 'preferences must be a JSON object');
    if (new TextEncoder().encode(JSON.stringify(preferences)).length > LIMIT_BYTES) return err(413, 'payload_too_large', 'preferences are limited to 16 KB');
    byUser.set(user.id, preferences);
    return json({ preferences });
  });
}
