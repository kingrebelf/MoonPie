import { ROUTES, type SetupBriefResponse } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { audit, query } from './helpers.js';
import { buildSetupBrief, gatherSetupFacts, guardKnownSecrets, readGuide, type IngressFact } from './setup-brief.js';

/**
 * `GET /api/system/setup-brief`: the sanitised "AI setup brief" of this install (Settings → Network, "Copy brief
 * for your AI assistant"). Owner session only: not an admin key, not an operator. Even sanitised, the brief maps the
 * install (ports, host names, what is missing), and it is meant to be handed to an assistant by the owner, so no
 * credential a script or an agent holds can fetch it. `?full=1` appends docs/AI-SETUP-BRIEF.md.
 */
export function setupBriefRoutes(ctx: AppContext): RouteDef[] {
  return [
    {
      method: 'GET',
      path: ROUTES.systemSetupBrief,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: async (rc): Promise<SetupBriefResponse> => {
        const principal = rc.principal;
        if (!principal || principal.kind !== 'session' || principal.user.role !== 'owner') throw new ApiError(403, 'forbidden', 'only the owner may make the setup brief');
        const status = await ctx.tunnel.status().catch(() => null);
        const running = status?.service ? status.service.state !== 'stopped' && status.service.state !== 'failed' : false;
        let ingress: IngressFact[] | null = null;
        if (running) {
          const routes = await ctx.tunnel.routes().catch(() => null);
          if (routes?.available) ingress = routes.ingress.map((row) => ({ hostname: row.hostname, path: row.path, service: row.service ?? '' }));
        }
        const facts = await gatherSetupFacts({ home: ctx.paths.home, version: ctx.version, live: { tunnel: { running, connections: status?.connections ?? null }, ingress } });
        const full = ['1', 'true'].includes(query(rc, 'full') ?? '');
        const brief = buildSetupBrief(facts, { guide: full ? readGuide() : null });
        audit(ctx, rc, 'system.setup_brief', null, { full });
        return { ...brief, markdown: guardKnownSecrets(brief.markdown, ctx.paths.home) };
      },
    },
  ];
}
