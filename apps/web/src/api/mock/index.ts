/**
 * The in-app mock server: a `fetch` interceptor. Requests to `/api/`, `/v1/`, `/health` and `/metrics` on this origin
 * are answered by an in-memory router with real `Response` objects, so http.ts, sse.ts and client.ts run unchanged.
 */
import { setUploadsViaFetch } from '../http';
import { Router, err, errAnthropic, errOpenAI } from './router';
import type { MockFlags } from './router';
import { mockState, readFlags } from './state';
import { registerAdmin } from './routes-admin';
import { registerAgents } from './routes-agents';
import { authMock, registerAuth } from './routes-auth';
import { registerJobs } from './routes-jobs';
import { registerSweeps } from './routes-sweeps';
import { registerAvatar } from './routes-avatar';
import { registerKeys } from './routes-keys';
import { registerLlm } from './routes-llm';
import { registerMonitor } from './routes-monitor';
import { registerPool } from './routes-pool';
import { registerOven } from './routes-oven';
import { registerPoolScenes } from './routes-pool-scenes';
import { registerPreload } from './routes-preload';
import { registerPreferences } from './routes-preferences';
import { registerChatHistory } from './routes-chat-history';
import { registerMemory } from './routes-memory';
import { registerSchedules } from './routes-schedules';
import { registerThermal } from './routes-thermal';
import { registerWatchdog } from './routes-watchdog';
import { registerInstallHealth } from './routes-install-health';
import { registerBackups } from './routes-backups';
import { registerVoices } from './routes-voices';
import { registerCapabilities } from './routes-capabilities';
import { registerDecisions } from './routes-decisions';
import { registerTraining } from './routes-training';
import { registerDatasetLibrary } from './routes-dataset-library';
import { registerAdminQueue } from './routes-admin-queue';
import { registerLogs } from './routes-logs';
import { registerOpenApi } from './routes-openapi';
import { registerTaste } from './routes-taste';
import { registerBrain } from './routes-brain';
import { registerCastAndFilms } from './routes-cast-films';
import { registerWorkflowsMedia } from './routes-workflows-media';
import { registerRadio } from './routes-radio';
import { registerDailySlice } from './routes-daily-slice';
import { registerShares } from './routes-shares';
import { registerPropShop } from './routes-prop-shop';
// Recipes and Moonlight Shift (pages/workflows/recipes, pages/workflows/moonlight-shift).
import { registerRecipes } from './routes-recipes';
import { registerMoonlight } from './routes-moonlight';
import { registerFrontier } from './routes-frontier';
import { World, startWorld } from './world';
import { scopesAllow, userScopes } from '../types';
import type { Scope } from '../types';

export type { MockFlags } from './router';
export { World } from './world';

export function isMockPath(pathname: string): boolean {
  return pathname.startsWith('/api/') || pathname.startsWith('/v1/') || pathname === '/health' || pathname === '/metrics';
}

/** Every mock route on one router. Exported so tests can drive the server without touching `fetch`. */
export function buildRouter(world: World, flags: MockFlags): Router {
  const router = new Router();
  mockState.flags = flags;
  registerAuth(router, world, flags);
  registerKeys(router, world, flags);
  registerLlm(router, world, flags);
  registerPool(router, world);
  registerOven(router, world);
  registerPoolScenes(router, world);
  registerPreload(router, world, flags);
  registerThermal(router, world, flags);
  registerWatchdog(router, world);
  registerInstallHealth(router);
  registerMonitor(router, world, flags);
  registerJobs(router, world, flags);
  registerWorkflowsMedia(flags);
  registerSweeps(router, world);
  registerAvatar(router);
  registerVoices(router);
  registerCapabilities(router);
  registerDecisions(router);
  // Before the training routes: its fixed paths (/datasets/tags, /datasets/new...) must win over /datasets/:id.
  registerDatasetLibrary(router);
  registerTraining(router);
  registerLogs(router);
  registerOpenApi(router);
  registerAgents(router, world, flags);
  registerAdmin(router, world, flags);
  registerPreferences(router);
  registerChatHistory(router);
  registerMemory(router);
  registerSchedules(router, world, flags);
  registerAdminQueue(router, world);
  registerBackups(router, world);
  // The Explore workflows: Taste Test and Library Brain (which reads the mock Library of registerJobs).
  registerTaste(router, flags);
  registerBrain(router, flags);
  // Cast and Showrunner (pages/workflows/cast, pages/workflows/showrunner).
  registerCastAndFilms(router, world);
  // Pie Radio and Daily Slice (the Workflows hub).
  registerRadio(router, world);
  registerDailySlice(router, world);
  registerShares(router);
  registerPropShop(router);
  // After the job routes: their steps and wishes make jobs through those routes.
  registerRecipes(router);
  registerMoonlight(router);
  registerFrontier(router);
  return router;
}

const OPENAI = /^\/v1\/(chat|completions|embeddings|responses|models|batches|decide|systemone|decisions)/;
const GENERATOR_SCOPES: Scope[] = ['images', '3d', 'sound', 'video', 'avatar', 'voice', 'render'];
const CAPABILITY_SCOPES: Scope[] = [...GENERATOR_SCOPES, 'decisions'];

type Need = 'public' | 'session' | Scope | Scope[];

/**
 * The `auth:` of every real route, in the order the first match wins (`apps/server/src/**` route tables). A scope
 * means "a session whose role holds it" (`ROLE_SCOPES`); a list means any one of them (the generator job surface).
 * `/api/setup/owner` and `/complete` are `setup` routes: they check the token themselves in `routes-auth.ts`.
 */
const RULES: [method: string, path: RegExp, need: Need][] = [
  ['*', /^\/(health|api\/health|v1\/active-model|avatar\/health)$/, 'public'],
  ['POST', /^\/api\/auth\/(login|recover|recover\/complete)$/, 'public'],
  ['*', /^\/api\/setup\//, 'public'],
  // A share link's token is its credential (docs/SHARE-SLICES.md).
  ['*', /^\/api\/share\//, 'public'],
  ['*', /^\/api\/prop-shop(\/|$)/, '3d'],
  ['*', /^\/api\/auth\/users(\/|$)/, 'admin'],
  ['*', /^\/api\/auth\//, 'session'],
  ['GET', /^\/api\/system\/downloads$/, 'session'],
  ['*', /^\/api\/keys(\/|$)/, 'keys:manage'],
  ['*', /^\/api\/(settings|models|audit|tunnel|mail|logs|log-errors)(\/|$)/, 'admin'],
  ['*', /^\/api\/admin\/queue(\/|$)/, 'admin'],
  ['*', /^\/api\/system\/(update-check|update|backup|restore|restart)$/, 'admin'],
  ['*', /^\/api\/system\/(backups(\/|$)|backup\/estimate$)/, 'admin'],
  ['GET', /^\/api\/(system|services|llm)$/, 'monitor:read'],
  ['*', /^\/api\/(services|llm)\//, 'admin'],
  ['GET', /^\/api\/pool(\/(switches|events))?$/, 'monitor:read'],
  ['GET', /^\/api\/hardware$/, 'monitor:read'],
  ['*', /^\/api\/hardware(\/|$)/, 'admin'],
  ['GET', /^\/api\/oven(\/events)?$/, 'monitor:read'],
  ['*', /^\/api\/pool(\/|$)/, 'admin'],
  ['GET', /^\/api\/preload$/, 'monitor:read'],
  ['*', /^\/api\/preload(\/|$)/, 'admin'],
  ['GET', /^\/api\/thermal$/, 'monitor:read'],
  ['*', /^\/api\/thermal(\/|$)/, 'admin'],
  ['GET', /^\/api\/watchdog\/(status|incidents(\/[^/]+)?|mutes|events)$/, 'monitor:read'],
  // The push topic is for a signed-in owner; the route checks that itself.
  ['*', /^\/api\/watchdog\/push$/, 'session'],
  ['*', /^\/api\/watchdog(\/|$)/, 'admin'],
  ['POST', /^\/api\/monitor\/storage\/scan$/, 'admin'],
  ['*', /^\/(api\/monitor\/|metrics$)/, 'monitor:read'],
  ['*', /^\/api\/projects\/[^/]+\/sessions$/, 'agents'],
  ['*', /^\/api\/projects(\/|$)/, 'projects'],
  ['*', /^\/api\/(agents|sessions|fleets)(\/|$)/, 'agents'],
  ['*', /^\/api\/schedules(\/|$)/, 'agents'],
  ['*', /^\/v1\/tools\//, 'agents'],
  ['*', /^\/v1\/(decide|systemone)$/, 'decisions'],
  ['*', /^\/v1\/decisions(\/|$)/, 'decisions'],
  ['*', /^\/v1\/training(\/|$)/, 'training'],
  ['*', /^\/v1\/taste(\/|$)/, ['llm', 'voice', 'sound']],
  ['*', /^\/v1\/(models|chat|completions|embeddings|responses|messages|batches)(\/|$)/, 'llm'],
  ['*', /^\/v1\/images(\/|$)/, 'images'],
  ['*', /^\/v1\/cast(\/|$)/, 'images'],
  ['*', /^\/v1\/films(\/|$)/, 'video'],
  ['*', /^\/v1\/(assets|engines)(\/|$)/, '3d'],
  ['*', /^\/v1\/sounds(\/|$)/, 'sound'],
  ['*', /^\/v1\/videos(\/|$)/, 'video'],
  ['*', /^\/v1\/audio\//, 'voice'],
  ['*', /^\/v1\/avatars(\/|$)/, 'avatar'],
  ['*', /^\/v1\/jobs(\/|$)/, GENERATOR_SCOPES],
  ['*', /^\/v1\/sweeps(\/|$)/, ['images', 'sound', 'video']],
  ['*', /^\/v1\/(library|collections)(\/|$)/, GENERATOR_SCOPES],
  ['GET', /^\/v1\/capabilities$/, CAPABILITY_SCOPES],
  ['*', /^\/api\/radio(\/|$)/, 'sound'],
  ['*', /^\/v1\/moonlight\/(settings|run-now|stop)$/, 'admin'],
  ['*', /^\/v1\/(recipes|recipe-runs|moonlight)(\/|$)/, ['images', '3d', 'sound', 'video', 'voice']],
];

/** Routes a session may call while its user must still change the password (`duringPasswordChange` on the server). */
const DURING_PASSWORD_CHANGE: [method: string, path: RegExp][] = [
  ['GET', /^\/api\/auth\/me$/],
  ['POST', /^\/api\/auth\/logout$/],
  ['POST', /^\/api\/auth\/password$/],
  ['POST', /^\/api\/auth\/email(\/(verify|skip))?$/],
  ['DELETE', /^\/api\/auth\/email$/],
];

/** Routes a session may call while `settings.auth.require_totp` waits for its user to enrol (`duringTotpSetup`). */
const DURING_TOTP_SETUP: [method: string, path: RegExp][] = [
  ['GET', /^\/api\/auth\/me$/],
  ['POST', /^\/api\/auth\/logout$/],
  ['POST', /^\/api\/auth\/password$/],
  ['POST', /^\/api\/auth\/totp\/(setup|enable)$/],
];

/** What the route needs; a path no rule names needs a signed-in user (and then gets the router's 404). */
export function routeNeed(method: string, pathname: string): Need {
  for (const [m, path, need] of RULES) if ((m === '*' || m === method) && path.test(pathname)) return need;
  return 'session';
}

/** What the real server's auth layer (`auth/guard.ts`) answers before a route runs: 401 when signed out, 403 `scope_denied` by role. */
export function guard(method: string, pathname: string): Response | null {
  const need = routeNeed(method.toUpperCase(), pathname);
  if (need === 'public') return null;
  const user = mockState.user;
  if (!user) {
    if (pathname.startsWith('/v1/messages')) return errAnthropic(401, 'authentication_error', 'missing or wrong API key');
    if (OPENAI.test(pathname)) return errOpenAI(401, 'unauthorized', 'missing or wrong API key', 'authentication_error');
    return err(401, 'unauthorized', 'missing or wrong API key');
  }
  // A password someone else chose is replaced first: the session may only do the account steps (`guard.ts`).
  if (user.must_change_password && !DURING_PASSWORD_CHANGE.some(([m, path]) => m === method.toUpperCase() && path.test(pathname))) {
    return err(403, 'password_change_required', 'choose your own password first: this account still has the password it was given (POST /api/auth/password)');
  }
  // `settings.auth.require_totp`: an account it covers enrols an authenticator before anything else (`guard.ts`).
  const rule = authMock.requireTotp();
  if (!user.totp_enabled && (rule === 'all' || (rule === 'owners' && user.role === 'owner')) && !DURING_TOTP_SETUP.some(([m, path]) => m === method.toUpperCase() && path.test(pathname))) {
    return err(403, 'totp_setup_required', 'turn on two-factor sign-in first: this server requires it for your account (POST /api/auth/totp/setup, then /api/auth/totp/enable)');
  }
  if (need === 'session') return null;
  const granted = userScopes(user);
  const needs = Array.isArray(need) ? need : [need];
  if (needs.some((scope) => scopesAllow(granted, scope))) return null;
  const message = `your role does not have the ${needs[0]} scope`;
  if (pathname.startsWith('/v1/messages')) return errAnthropic(403, 'permission_error', message);
  if (OPENAI.test(pathname)) return errOpenAI(403, 'scope_denied', message, 'permission_error');
  return err(403, 'scope_denied', message);
}

function abortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('The operation was aborted.', 'AbortError');
  const e = new Error('The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

let installed = false;

/** Wrap `globalThis.fetch`. Safe to call more than once. */
export function installMock(): void {
  if (installed) return;
  installed = true;
  setUploadsViaFetch();
  const flags = readFlags();
  const world = startWorld();
  const router = buildRouter(world, flags);
  const realFetch = globalThis.fetch.bind(globalThis);
  const origin = globalThis.location?.origin ?? 'http://localhost';

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    let url: URL;
    try {
      url = new URL(raw, origin);
    } catch {
      return realFetch(input, init);
    }
    if (url.origin !== origin || !isMockPath(url.pathname)) return realFetch(input, init);

    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    const signal = init?.signal ?? request?.signal ?? null;
    let body: string | null = null;
    if (typeof init?.body === 'string') body = init.body;
    // A binary body (a chunk of a model upload): the mock routes only need its length.
    else if (typeof Blob !== 'undefined' && init?.body instanceof Blob) headers.set('x-mock-body-bytes', String(init.body.size));
    else if (request && method !== 'GET' && method !== 'HEAD' && init?.body === undefined) body = await request.text().catch(() => null);
    if (signal?.aborted) throw abortError();

    // A little latency, so loading states are visible; streams add their own pacing.
    await new Promise<void>((resolve) => setTimeout(resolve, 25 + Math.random() * 70));
    if (signal?.aborted) throw abortError();
    const denied = guard(method, url.pathname);
    const response = denied ?? (await router.handle(method, url, headers, body, signal));
    if (signal?.aborted) throw abortError();
    return response;
  };

  if (typeof console !== 'undefined') {
    console.info('[moonpie] mock server installed', flags);
  }
}
