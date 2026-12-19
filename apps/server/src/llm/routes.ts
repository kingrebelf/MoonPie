import { ROUTES, llmSeesPictures, type ActiveModel, type Health, type LlmCapacity, type LlmModel, type ModelCapacity } from '@moonpie/shared';
import { refuseInIncognito } from '../incognito.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ALL_PROFILES, API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import {
  StructuredOutputError, buildPrompt, buildSchema, checkBudget, checkRequest, estimateTokens, parseReply, respond, SYSTEM_PROMPT,
  MAX_LONG_QUESTION_TOKENS, type DecisionResponse, type TokenCounter,
} from './decide.js';
import { maxRequestCtx } from './command.js';
import type { GenerationKind } from './dialects.js';
import type { LlmGateway } from './gateway.js';
import type { WebTools } from './web-tools.js';

function modelObject(model: LlmModel): Record<string, unknown> {
  return {
    id: model.id,
    object: 'model',
    created: 0,
    owned_by: 'moonpie',
    aliases: model.aliases,
    label: model.label || model.id,
    // What runs it: `llama.cpp` or `ninfer` (managed), `external` (an upstream Moon-Pie does not run). A LoRA model
    // runs on its base model's llama.cpp replicas.
    engine: model.type === 'llama-server' ? model.engine : model.type === 'external' ? 'external' : 'llama.cpp',
    context_length: model.ctx_per_slot,
    // The most one request may use (a unified KV cache lends it what idle slots are not using).
    max_context_length: maxRequestCtx(model.type === 'llama-server' ? model : { ctx_per_slot: model.ctx_per_slot, parallel: 1 }),
    ...(model.type === 'lora' ? { lora: { base: model.base, scales: model.adapters.map((adapter) => adapter.scale) } } : {}),
    capabilities: {
      chat: !model.embeddings,
      embeddings: model.embeddings,
      vision: llmSeesPictures(model),
    },
  };
}

function requirePrincipal(rc: RouteContext): NonNullable<RouteContext['principal']> {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

function disconnectSignal(rc: RouteContext): AbortSignal {
  const abort = new AbortController();
  rc.reply.raw.once('close', () => {
    if (!rc.reply.raw.writableFinished) abort.abort();
  });
  return abort.signal;
}

/** Routes of ARCHITECTURE section 6. */
export function llmRoutes(ctx: AppContext, webTools: WebTools): RouteDef[] {
  const gateway: LlmGateway = ctx.llm;
  const generation = (path: string, kind: GenerationKind): RouteDef => ({
    method: 'POST',
    path,
    profiles: API_PROFILES,
    auth: { scope: 'llm' },
    dialect: kind === 'messages' ? 'anthropic' : 'openai',
    bodyLimit: 'llm',
    generation: true,
    handler: (rc) => gateway.handleHttp(rc, kind),
  });

  const visibleModels = (rc: RouteContext): LlmModel[] => {
    const principal = requirePrincipal(rc);
    const models = ctx.models.list();
    return models.filter((model) => ctx.models.allowedFor(ctx.accounts.models(principal), model));
  };

  /** The model the legacy single-model routes describe: the default model. */
  const primary = (): { model: LlmModel | undefined; healthy: boolean; since: number | null } => {
    const model = ctx.models.defaultModel();
    const replica = ctx.replicas.listReplicas().find((entry) => entry.model === model?.id && entry.state === 'ready');
    return { model, healthy: Boolean(replica?.healthy), since: replica?.started_at ?? null };
  };

  const health = (): Health => {
    const { model, healthy } = primary();
    return {
      status: healthy ? 'ok' : 'loading',
      service: 'moonpie',
      model: model?.id ?? null,
      loaded: healthy,
      max_context: model?.ctx_per_slot ?? null,
      images: model ? llmSeesPictures(model) : false,
      api_key: true,
    };
  };

  const decide = async (rc: RouteContext): Promise<DecisionResponse> => {
    const principal = requirePrincipal(rc);
    const body: unknown = rc.req.body;
    const { state, questions } = checkRequest(body);
    const request = body as Record<string, unknown>;
    // `model` is accepted and ignored, as before: decisions always run on the default model.
    const admission = gateway.admit(principal, undefined, rc.req.headers['x-moonpie-priority'] as string | undefined);
    const signal = disconnectSignal(rc);

    // The character estimate settles most requests; the real tokenizer is asked only when the estimate is close.
    const exact: TokenCounter = async (text) => {
      const estimate = await estimateTokens(text);
      if (estimate < MAX_LONG_QUESTION_TOKENS / 4) return estimate;
      const counted = await gateway.direct(admission.model.id, '/tokenize', { content: text }, signal).catch(() => null);
      return isRecord(counted) && Array.isArray(counted.tokens) ? counted.tokens.length : estimate;
    };
    await checkBudget(state, questions, exact);

    const chat: Record<string, unknown> = {
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildPrompt(state, questions) },
      ],
      max_tokens: 4096,
      reasoning_effort: 'none',
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: 'json_schema', json_schema: { name: 'decisions', strict: true, schema: buildSchema(questions) } },
    };
    for (const field of ['temperature', 'top_p', 'seed'] as const) {
      if (typeof request[field] === 'number') chat[field] = request[field];
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let lastProblem = 'no answer';
    // One retry on an unusable answer, then give up.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await gateway.runJson({
        admission,
        requestId: attempt === 0 ? rc.requestId : `${rc.requestId}_retry`,
        route: rc.req.routeOptions.url ?? ROUTES.decide,
        kind: 'chat',
        body: chat,
        clientIp: rc.client.ip,
        incognito: !!rc.incognito,
        signal,
      });
      inputTokens += result.usage.promptTokens + result.usage.cachedTokens;
      outputTokens += result.usage.outputTokens;
      try {
        const choices = isRecord(result.body) && Array.isArray(result.body.choices) ? result.body.choices : [];
        const message = isRecord(choices[0]) && isRecord(choices[0].message) ? choices[0].message : {};
        return respond(parseReply(message.content), questions, admission.model.id, inputTokens, outputTokens);
      } catch (error) {
        if (!(error instanceof StructuredOutputError)) throw error;
        lastProblem = error.message;
      }
    }
    throw new ApiError(502, 'structured_output_failed', `the model did not produce usable answers: ${lastProblem}`);
  };

  /** `GET /api/llm/capacity`: what a client may size a swarm by (docs/SWARM.md). */
  const capacity = (rc: RouteContext): LlmCapacity => {
    const principal = requirePrincipal(rc);
    const swarms = gateway.swarms.settings();
    const keyId = principal.kind === 'key' ? principal.key.id : null;
    const replicas = ctx.replicas.listReplicas();
    const models: ModelCapacity[] = visibleModels(rc).map((entry) => {
      // A LoRA entry runs on its base's replicas: report those (with the entry's id and type).
      const baseEntry = entry.type === 'lora' ? ctx.models.get(entry.base) : undefined;
      const model = baseEntry ?? entry;
      const own = replicas.filter((replica) => replica.model === model.id && (replica.state === 'ready' || replica.state === 'starting' || replica.state === 'draining'));
      const ready = own.filter((replica) => replica.state === 'ready');
      const perReplica = model.type === 'llama-server' ? model.parallel : model.type === 'external' ? model.slots : 1;
      const slotsTotal = ready.reduce((sum, replica) => sum + replica.capacity, 0);
      const slotsBusy = own.reduce((sum, replica) => sum + replica.busy, 0);
      const view = model.type === 'llama-server' ? gateway.swarms.capacityProvider?.(model.id, swarms.gpus) ?? null : null;
      const starting = own.filter((replica) => replica.state === 'starting').length;
      const live = ready.length + starting;
      return {
        id: entry.id,
        type: entry.type,
        replicas: live,
        replicas_starting: starting,
        slots_per_replica: perReplica,
        slots_total: slotsTotal,
        slots_busy: slotsBusy,
        slots_free: Math.max(0, slotsTotal - slotsBusy),
        queued: ctx.queue.demand(model.id).waiting,
        can_add_now: view?.canAddNow ?? 0,
        can_add_max: view?.canAddMax ?? 0,
        max_replicas: model.type === 'llama-server' ? (view?.maxReplicas ?? model.max_replicas) : 1,
        parallel_now: live * perReplica,
        parallel_max: (live + (view?.canAddMax ?? 0)) * perReplica,
        ctx_per_slot: model.ctx_per_slot,
        max_request_ctx: model.type === 'llama-server' ? maxRequestCtx(model) : model.ctx_per_slot,
        kv_cache_type: model.type === 'llama-server' ? model.kv_cache_type : 'unknown',
        kv_unified: model.type === 'llama-server' ? model.kv_unified : false,
        cache_ram_mb: model.type === 'llama-server' ? (model.engine === 'ninfer' ? (model.ninfer?.host_cache_mb ?? 0) : model.cache_ram_mb) : 0,
        gpus: view?.gpus ?? [],
      };
    });
    return {
      time: Math.floor(Date.now() / 1000),
      default_model: ctx.models.defaultModel()?.id ?? null,
      swarm: { enabled: swarms.enabled, max_sessions: gateway.swarms.capFor(keyId), gpus: swarms.gpus },
      models,
    };
  };

  return [
    { method: 'GET', path: ROUTES.llmCapacity, profiles: API_PROFILES, auth: { scope: 'llm' }, handler: capacity },
    {
      method: 'GET',
      path: ROUTES.llmSwarms,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      handler: (rc) => {
        const principal = requirePrincipal(rc);
        const subject = principal.kind === 'key' ? `key:${principal.key.id}` : `user:${principal.user.id}`;
        return { swarms: gateway.swarms.list({ subject }, (model) => {
          const entry = ctx.models.get(model);
          return entry?.type === 'llama-server' ? entry.parallel : 1;
        }) };
      },
    },
    { method: 'GET', path: ROUTES.health, profiles: ALL_PROFILES, auth: 'public', handler: health },
    { method: 'GET', path: ROUTES.apiHealth, profiles: ['full'], auth: 'public', handler: health },
    {
      method: 'GET',
      path: ROUTES.activeModel,
      profiles: API_PROFILES,
      auth: 'public',
      dialect: 'openai',
      handler: (): ActiveModel => {
        const { model, healthy, since } = primary();
        if (!model) return { name: null, label: 'no model running', backend: null, since: null, healthy: false };
        return { name: model.id, label: model.label || model.id, backend: model.type, since, healthy };
      },
    },
    {
      method: 'GET',
      path: ROUTES.models,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      dialect: 'openai',
      // Frontier CLIs (src/frontier/) follow the pool's models.
      handler: (rc) => ({ object: 'list', data: [...visibleModels(rc).map(modelObject), ...(gateway.virtual?.models(requirePrincipal(rc)) ?? [])] }),
    },
    {
      method: 'GET',
      path: ROUTES.model,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      dialect: 'openai',
      handler: (rc) => {
        const { id } = rc.req.params as { id: string };
        const model = ctx.models.resolve(id);
        const virtual = !model ? gateway.virtual?.models(requirePrincipal(rc)).find((entry) => entry.id === id) : undefined;
        if (virtual) return virtual;
        if (!model || !visibleModels(rc).some((entry) => entry.id === model.id)) {
          throw new ApiError(404, 'model_not_found', `no model named "${id}"`, { param: 'model' });
        }
        return modelObject(model);
      },
    },
    generation(ROUTES.chatCompletions, 'chat'),
    generation(ROUTES.completions, 'completions'),
    generation(ROUTES.embeddings, 'embeddings'),
    generation(ROUTES.responses, 'responses'),
    generation(ROUTES.messages, 'messages'),
    {
      method: 'POST',
      path: ROUTES.messagesCountTokens,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      dialect: 'anthropic',
      bodyLimit: 'llm',
      handler: async (rc) => {
        const principal = requirePrincipal(rc);
        const body: unknown = rc.req.body;
        if (!isRecord(body)) throw new ApiError(400, 'invalid_request', 'send a JSON object');
        const admission = gateway.admit(principal, body.model);
        const signal = disconnectSignal(rc);
        // llama-server converts the body as for a generation, media downloads included: the same media check first.
        const checked = await gateway.prepareMedia('count_tokens', body, admission.model, signal);
        // Counting does not occupy a slot. Only when no replica is up does it queue, which makes one load.
        const direct = await gateway.direct(admission.model.id, ROUTES.messagesCountTokens, checked, signal);
        if (direct !== null) return direct;
        const queued = await gateway.runJson({
          admission, requestId: rc.requestId, route: ROUTES.messagesCountTokens, kind: 'count_tokens', body: checked, clientIp: rc.client.ip, incognito: !!rc.incognito, signal,
        });
        return queued.body;
      },
    },
    { method: 'POST', path: ROUTES.decide, profiles: API_PROFILES, auth: { scope: 'decisions' }, dialect: 'openai', bodyLimit: 'llm', generation: true, handler: decide },
    { method: 'POST', path: ROUTES.systemone, profiles: API_PROFILES, auth: { scope: 'decisions' }, dialect: 'openai', bodyLimit: 'llm', generation: true, handler: decide },

    {
      method: 'POST',
      path: ROUTES.batches,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      dialect: 'openai',
      bodyLimit: 'llm',
      handler: (rc) => {
        refuseInIncognito(rc, 'A batch');
        return ctx.batches.create(requirePrincipal(rc), rc.req.body);
      },
    },
    {
      method: 'GET',
      path: ROUTES.batches,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      dialect: 'openai',
      handler: (rc) => ({ object: 'list', data: ctx.batches.list(requirePrincipal(rc)) }),
    },
    {
      method: 'GET',
      path: ROUTES.batch,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      dialect: 'openai',
      handler: (rc) => ctx.batches.get(requirePrincipal(rc), (rc.req.params as { id: string }).id),
    },
    {
      method: 'GET',
      path: ROUTES.batchResults,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      dialect: 'openai',
      handler: (rc) => ({ object: 'list', data: ctx.batches.results(requirePrincipal(rc), (rc.req.params as { id: string }).id) }),
    },
    {
      method: 'POST',
      path: ROUTES.batchCancel,
      profiles: API_PROFILES,
      auth: { scope: 'llm' },
      dialect: 'openai',
      handler: (rc) => ctx.batches.cancel(requirePrincipal(rc), (rc.req.params as { id: string }).id),
    },

    { method: 'POST', path: ROUTES.webSearch, profiles: API_PROFILES, auth: { scope: 'agents' }, handler: (rc) => webTools.search(rc.req.body) },
    { method: 'POST', path: ROUTES.webFetch, profiles: API_PROFILES, auth: { scope: 'agents' }, handler: (rc) => webTools.fetchPage(rc.req.body) },
  ];
}
