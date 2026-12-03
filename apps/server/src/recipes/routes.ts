import { RECIPE_ROUTES, RecipeCreateSchema, RecipePickSchema, RecipeRunCreateSchema, RecipeUpdateSchema, type Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import type { RecipeService } from './service.js';

/** Any generator scope opens the recipes; each step still needs the scope of what it makes. */
export const RECIPE_SCOPES: readonly Scope[] = ['images', '3d', 'sound', 'video', 'voice'];

/**
 * `/v1/recipes*` and `/v1/recipe-runs*` (docs/RECIPES.md), wherever the API is served. A credential sees its own
 * recipes, the shared ones and the built-in examples; admins see every recipe and may share one.
 */
export function recipeRoutes(ctx: AppContext, service: () => RecipeService | null): RouteDef[] {
  const auth = { anyScope: RECIPE_SCOPES };
  const profiles = API_PROFILES;
  const svc = (): RecipeService => {
    const current = service();
    if (!current) throw notFound('recipes are not available on this server');
    return current;
  };
  const who = (rc: RouteContext): Principal => {
    if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
    return rc.principal;
  };
  const p = (rc: RouteContext, name: string): string => ((rc.req.params ?? {}) as Record<string, string>)[name] ?? '';
  const q = (rc: RouteContext): Record<string, string | undefined> => (rc.req.query ?? {}) as Record<string, string | undefined>;
  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void => ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });
  const route = (method: RouteDef['method'], path: string, handler: RouteDef['handler'], extra: Partial<RouteDef> = {}): RouteDef => ({ method, path, profiles, auth, handler, ...extra });

  return [
    route('GET', RECIPE_ROUTES.list, (rc) => ({ recipes: svc().list(who(rc)) })),
    route('POST', RECIPE_ROUTES.list, (rc) => {
      refuseInIncognito(rc, 'A recipe');
      const made = svc().create(who(rc), RecipeCreateSchema.parse(rc.req.body ?? {}));
      audit(rc, 'recipe.create', made.id, { name: made.recipe.name, steps: made.recipe.steps.length });
      void rc.reply.code(201);
      return made;
    }),
    // A recipe file as it was exported (the bare document, or `{ recipe }`).
    route('POST', RECIPE_ROUTES.import, (rc) => {
      refuseInIncognito(rc, 'A recipe');
      const body = Buffer.isBuffer(rc.req.body) ? rc.req.body.toString('utf8') : rc.req.body;
      const made = svc().create(who(rc), { recipe: body });
      audit(rc, 'recipe.import', made.id, { name: made.recipe.name });
      void rc.reply.code(201);
      return made;
    }, { bodyLimit: 128 * 1024 }),
    route('GET', RECIPE_ROUTES.fromJob, (rc) => svc().fromJob(who(rc), p(rc, 'job'))),
    route('GET', RECIPE_ROUTES.one, (rc) => svc().get(who(rc), p(rc, 'id'))),
    route('PATCH', RECIPE_ROUTES.one, (rc) => {
      const updated = svc().update(who(rc), p(rc, 'id'), RecipeUpdateSchema.parse(rc.req.body ?? {}));
      audit(rc, 'recipe.update', updated.id, { name: updated.recipe.name, shared: updated.shared });
      return updated;
    }),
    route('DELETE', RECIPE_ROUTES.one, (rc) => {
      const id = p(rc, 'id');
      svc().remove(who(rc), id);
      audit(rc, 'recipe.delete', id);
      return { id, deleted: true };
    }),
    route('GET', RECIPE_ROUTES.export, (rc) => {
      const file = svc().exportDoc(who(rc), p(rc, 'id'));
      void rc.reply.header('Content-Disposition', `attachment; filename="${file.filename}"`);
      return file.doc;
    }),
    route('GET', RECIPE_ROUTES.runs, (rc) => ({ runs: svc().listRuns(who(rc), { recipeId: p(rc, 'id'), limit: Number(q(rc).limit) || undefined }) })),
    route('POST', RECIPE_ROUTES.runs, (rc) => {
      refuseInIncognito(rc, 'A recipe run');
      const body = RecipeRunCreateSchema.parse(rc.req.body ?? {});
      const header = rc.req.headers['x-moonpie-priority'];
      const asked = body.priority ?? (Array.isArray(header) ? header[0] : header);
      const priority = asked === 'interactive' || asked === 'standard' || asked === 'batch' ? asked : undefined;
      const run = svc().startById(who(rc), p(rc, 'id'), body.inputs, { trigger: rc.principal?.kind === 'key' ? 'api' : 'web', priority });
      void rc.reply.code(202);
      return run;
    }, { generation: true }),
    route('GET', RECIPE_ROUTES.allRuns, (rc) => ({ runs: svc().listRuns(who(rc), { limit: Number(q(rc).limit) || undefined, all: q(rc).owner === 'all' }) })),
    route('GET', RECIPE_ROUTES.run, (rc) => svc().getRun(who(rc), p(rc, 'id'))),
    route('POST', RECIPE_ROUTES.runCancel, (rc) => svc().cancel(who(rc), p(rc, 'id'))),
    route('POST', RECIPE_ROUTES.runResume, (rc) => svc().resume(who(rc), p(rc, 'id')), { generation: true }),
    route('POST', RECIPE_ROUTES.runPick, (rc) => svc().pick(who(rc), p(rc, 'id'), p(rc, 'step'), RecipePickSchema.parse(rc.req.body ?? {}).job_id), { generation: true }),
    route('POST', RECIPE_ROUTES.runRedo, (rc) => svc().redo(who(rc), p(rc, 'id'), p(rc, 'step')), { generation: true }),
  ];
}
