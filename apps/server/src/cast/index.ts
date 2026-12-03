import { CAST_SLOTS, type CastSlot } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { ServerExtension } from '../context.js';
import { sendFile } from '../generators/files.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import { CastConfigSchema, type CastConfig } from './config.js';
import { bodyOf, unprocessable } from './owner.js';
import { CastService } from './service.js';

export { CastService } from './service.js';
export { CastConfigSchema } from './config.js';

export interface CastExtension extends ServerExtension {
  /** Set once registered: Showrunner casts characters through it. */
  service: CastService | null;
}

const param = (rc: RouteContext, name: string): string => (rc.req.params as Record<string, string | undefined>)[name] ?? '';

/** `/v1/cast*` (scope `images`: a character sheet is pictures; an audition also needs `voice`). */
export function castRoutes(cast: CastService, view: (job: import('../generators/jobs.js').JobRecord) => Record<string, unknown>): RouteDef[] {
  const routes: RouteDef[] = [];
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, principal: Principal) => unknown, generation = false): void => {
    routes.push({ method, path, profiles: API_PROFILES, auth: { scope: 'images' }, dialect: 'moonpie', generation, handler: (rc) => handler(rc, rc.principal as Principal) });
  };
  const slotOf = (rc: RouteContext): CastSlot => {
    const slot = param(rc, 'slot');
    if (!(CAST_SLOTS as readonly string[]).includes(slot)) throw new ApiError(404, 'not_found', 'Unknown picture');
    return slot as CastSlot;
  };
  add('GET', '/v1/cast', (_rc, who) => ({ object: 'list', data: cast.list(who).map((row) => cast.view(who, row)), limit: cast.limit() }));
  add('POST', '/v1/cast/draft', (rc, who) => {
    const abort = new AbortController();
    rc.reply.raw.once('close', () => {
      if (!rc.reply.raw.writableFinished) abort.abort();
    });
    return cast.draft(who, bodyOf(rc.req.body), abort.signal);
  }, true);
  add('POST', '/v1/cast', (rc, who) => {
    refuseInIncognito(rc, 'A character');
    const row = cast.create(who, bodyOf(rc.req.body));
    void rc.reply.code(201);
    return cast.view(who, row);
  }, true);
  add('GET', '/v1/cast/:id', (rc, who) => cast.view(who, cast.get(who, param(rc, 'id'))));
  add('PATCH', '/v1/cast/:id', (rc, who) => {
    refuseInIncognito(rc, 'A character');
    return cast.view(who, cast.update(who, param(rc, 'id'), bodyOf(rc.req.body)));
  });
  add('DELETE', '/v1/cast/:id', (rc, who) => {
    cast.remove(who, param(rc, 'id'));
    return { id: param(rc, 'id'), deleted: true };
  });
  add('POST', '/v1/cast/:id/duplicate', (rc, who) => {
    refuseInIncognito(rc, 'A character');
    const row = cast.duplicate(who, param(rc, 'id'));
    void rc.reply.code(201);
    return cast.view(who, row);
  });
  // Draw (or draw again) pictures of the sheet: `slots` (default: the ones that are missing), `sheet` for all four.
  add('POST', '/v1/cast/:id/pictures', (rc, who) => {
    refuseInIncognito(rc, 'A character picture');
    const input = bodyOf(rc.req.body);
    const row = cast.update(who, param(rc, 'id'), {});
    let slots: CastSlot[];
    if (input.slots === undefined || input.slots === null) {
      const view = cast.view(who, row);
      slots = CAST_SLOTS.filter((slot) => view.pictures.find((picture) => picture.slot === slot)?.url === null);
      if (!slots.length) slots = ['portrait'];
    } else {
      if (!Array.isArray(input.slots) || input.slots.some((slot) => !(CAST_SLOTS as readonly unknown[]).includes(slot))) throw unprocessable(`slots must be a list of: ${CAST_SLOTS.join(', ')}`, 'slots');
      slots = [...new Set(input.slots as CastSlot[])];
    }
    // The portrait is the reference of the others: when both are asked for, the others wait for it.
    const withPortrait = slots.includes('portrait');
    const jobs = cast.draw(who, row, withPortrait ? ['portrait'] : slots, withPortrait && (slots.length > 1 || input.sheet === true));
    void rc.reply.code(202);
    return { character: cast.view(who, cast.get(who, row.id)), jobs: jobs.map(view) };
  }, true);
  add('GET', '/v1/cast/:id/pictures/:slot', (rc, who) => {
    const row = cast.get(who, param(rc, 'id'));
    const file = cast.pictureFile(row, slotOf(rc));
    if (!file) throw new ApiError(404, 'not_found', 'This picture has not been drawn');
    sendFile(rc, file, { mime: 'image/png', inline: true, cacheControl: 'private, max-age=3600' });
  });
  add('POST', '/v1/cast/:id/audition', (rc, who) => {
    const job = cast.audition(who, param(rc, 'id'), bodyOf(rc.req.body));
    void rc.reply.code(202);
    return view(job);
  }, true);
  return routes;
}

/**
 * The Cast workflow (docs/CAST.md). Needs the generators (its pictures and auditions are their jobs): register it
 * after them.
 */
export function castExtension(deps: { generators: GeneratorsExtension }): CastExtension {
  const extension: CastExtension = {
    name: 'cast',
    service: null,
    register(ctx) {
      const api = deps.generators.api;
      if (!api) throw new Error('the cast extension needs the generators extension registered before it');
      const config = (): CastConfig => {
        const parsed = CastConfigSchema.safeParse((ctx.config.value.generators as Record<string, unknown> | undefined)?.cast ?? {});
        return parsed.success ? parsed.data : CastConfigSchema.parse({});
      };
      const service = new CastService(api, config);
      extension.service = service;
      api.jobs.on('event', (_id, event) => {
        if (event.type !== 'done' || event.job.kind !== 'image') return;
        const job = api.jobs.get(event.job.id);
        if (job?.params.meta.cast) service.onPicture(job);
      });
      ctx.routes.addAll(castRoutes(service, (job) => api.view(job)));
    },
    start() {
      extension.service?.recover();
    },
  };
  return extension;
}
