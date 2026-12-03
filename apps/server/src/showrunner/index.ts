import type { Principal } from '../auth/principal.js';
import type { CastExtension } from '../cast/index.js';
import { bodyOf } from '../cast/owner.js';
import type { ServerExtension } from '../context.js';
import { sendFile } from '../generators/files.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import { ShowrunnerConfigSchema, type ShowrunnerConfig } from './config.js';
import { Showrunner } from './service.js';

export { Showrunner } from './service.js';
export { ShowrunnerConfigSchema } from './config.js';

export interface ShowrunnerExtension extends ServerExtension {
  service: Showrunner | null;
}

const param = (rc: RouteContext, name: string): string => (rc.req.params as Record<string, string | undefined>)[name] ?? '';

/** `/v1/films*` (scope `video`). A film's narration and score also need `voice` and `sound`; without them it is silent. */
export function showrunnerRoutes(films: Showrunner): RouteDef[] {
  const routes: RouteDef[] = [];
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, principal: Principal) => unknown, generation = false): void => {
    routes.push({
      method, path, profiles: API_PROFILES, auth: { scope: 'video' }, dialect: 'moonpie', generation,
      handler: (rc) => {
        // A film and everything made for it is stored by design: nothing of it is started from an incognito tab.
        if (method !== 'GET') refuseInIncognito(rc, 'A film');
        return handler(rc, rc.principal as Principal);
      },
    });
  };
  const view = async (who: Principal, row: ReturnType<Showrunner['get']> | Promise<ReturnType<Showrunner['get']>>) => {
    const done = await row;
    // The row as it is now: a change may have started work that moved it on already.
    return films.view(who, films.raw(done.id) ?? done);
  };
  add('GET', '/v1/films', (_rc, who) => ({ object: 'list', data: films.list(who).map((row) => films.summary(row)), limit: films.limit() }));
  add('POST', '/v1/films', (rc, who) => {
    const row = films.create(who, bodyOf(rc.req.body));
    void rc.reply.code(201);
    return films.view(who, row);
  }, true);
  add('GET', '/v1/films/:id', (rc, who) => films.view(who, films.get(who, param(rc, 'id'))));
  add('PATCH', '/v1/films/:id', (rc, who) => view(who, films.update(who, param(rc, 'id'), bodyOf(rc.req.body))));
  add('DELETE', '/v1/films/:id', async (rc, who) => {
    await films.remove(who, param(rc, 'id'));
    return { id: param(rc, 'id'), deleted: true };
  });
  add('POST', '/v1/films/:id/storyboard', (rc, who) => view(who, films.rewrite(who, param(rc, 'id'), bodyOf(rc.req.body))), true);
  add('POST', '/v1/films/:id/roll', (rc, who) => {
    void rc.reply.code(202);
    return view(who, films.roll(who, param(rc, 'id'), bodyOf(rc.req.body)));
  }, true);
  add('POST', '/v1/films/:id/cancel', (rc, who) => view(who, films.cancel(who, param(rc, 'id'))));
  add('POST', '/v1/films/:id/assemble', (rc, who) => {
    void rc.reply.code(202);
    return view(who, films.export(who, param(rc, 'id')));
  }, true);
  add('POST', '/v1/films/:id/shots/:shot/picture', (rc, who) => {
    void rc.reply.code(202);
    return view(who, films.redraw(who, param(rc, 'id'), param(rc, 'shot')));
  }, true);
  add('POST', '/v1/films/:id/shots/:shot/retake', (rc, who) => {
    void rc.reply.code(202);
    return view(who, films.retake(who, param(rc, 'id'), param(rc, 'shot')));
  }, true);
  const media = { picture: 'image/png', voice: 'audio/wav', sound: 'audio/wav' } as const;
  for (const what of ['picture', 'voice', 'sound'] as const) {
    add('GET', `/v1/films/:id/shots/:shot/${what}`, (rc, who) => sendFile(rc, films.file(who, param(rc, 'id'), what, param(rc, 'shot')), { mime: media[what], inline: true, cacheControl: 'private, max-age=3600' }));
  }
  add('GET', '/v1/films/:id/shots/:shot/takes/:n', (rc, who) => {
    const n = Number(param(rc, 'n'));
    if (!Number.isInteger(n) || n < 1) throw new ApiError(404, 'not_found', 'Unknown take');
    sendFile(rc, films.file(who, param(rc, 'id'), 'take', param(rc, 'shot'), n), { mime: 'video/mp4', inline: true, cacheControl: 'private, max-age=3600' });
  });
  add('GET', '/v1/films/:id/music', (rc, who) => sendFile(rc, films.file(who, param(rc, 'id'), 'music'), { mime: 'audio/wav', inline: true, cacheControl: 'private, max-age=3600' }));
  add('GET', '/v1/films/:id/subtitles', (rc, who) => sendFile(rc, films.file(who, param(rc, 'id'), 'subtitles'), { mime: 'application/x-subrip; charset=utf-8', filename: 'subtitles.srt' }));
  return routes;
}

/**
 * The Showrunner workflow (docs/SHOWRUNNER.md). Needs the generators (every part of a film is one of their jobs) and
 * uses Cast when it is there: register it after both.
 */
export function showrunnerExtension(deps: { generators: GeneratorsExtension; cast?: CastExtension | null }): ShowrunnerExtension {
  let unlisten: (() => void) | null = null;
  const extension: ShowrunnerExtension = {
    name: 'showrunner',
    service: null,
    register(ctx) {
      const api = deps.generators.api;
      if (!api) throw new Error('the showrunner extension needs the generators extension registered before it');
      const config = (): ShowrunnerConfig => {
        const parsed = ShowrunnerConfigSchema.safeParse((ctx.config.value.generators as Record<string, unknown> | undefined)?.showrunner ?? {});
        return parsed.success ? parsed.data : ShowrunnerConfigSchema.parse({});
      };
      const service = new Showrunner(api, () => deps.cast?.service ?? null, config);
      extension.service = service;
      const onEvent = (_id: string, event: { type: string; job?: { id: string } }): void => {
        if (event.type !== 'done' || !event.job) return;
        const job = api.jobs.get(event.job.id);
        if (job?.params.meta.film) service.onJob(job);
      };
      api.jobs.on('event', onEvent);
      unlisten = () => api.jobs.off('event', onEvent);
      ctx.routes.addAll(showrunnerRoutes(service));
    },
    start() {
      extension.service?.start();
    },
    stop() {
      unlisten?.();
      extension.service?.stop();
    },
  };
  return extension;
}
