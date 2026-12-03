import {
  WEBHOOK_ID_RE, WEBHOOK_IDEMPOTENCY_HEADER, WEBHOOK_INBOUND_PREFIX, WEBHOOK_JOB_KINDS, WEBHOOK_SIGNATURE_SCHEMES, WEBHOOK_LIMITS, WEBHOOK_PERMISSION_MODES, WEBHOOK_TOOLS_OFF_BY_DEFAULT, WebhookCreateSchema, WebhookRotateSchema, WebhookTestSchema,
  WebhookUpdateSchema, type ExecutionOutcome, type ScheduleTask, type Scope, type Webhook, type WebhookAccepted, type WebhookAction, type WebhookAgentAction,
  type WebhookDelivery, type WebhookDeliveryList, type WebhookDisableResult, type WebhookInfo, type WebhookJobAction, type WebhookTestResult, type WebhookWithSecrets, type WebhooksConfig,
} from '@moonpie/shared';
import type { AgentsServices } from '../agents/index.js';
import { seesAll } from '../agents/config.js';
import { InProcessMediaProvider } from '../agents/media.js';
import { identityOf, type SessionIdentity } from '../agents/sessions.js';
import { principalActor, principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { recipeHooks } from '../recipes/hooks.js';
import { principalFor } from '../recipes/identity.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { ApiError, badRequest, notFound } from '../http/errors.js';
import { runAgentTask, sessionInput } from '../schedules/executor.js';
import { constantTimeEqual, randomId, randomToken, sha256Hex } from '../util/crypto.js';
import { cidrWithin, ipAllowed, parseCidr } from '../util/cidr.js';
import { errorMessage, nowS } from '../util/misc.js';
import { UNTRUSTED_NOTICE, checkSignature, fillParams, fillPrompt, isJsonType, parseBody, plainValue, type TemplateScope } from './template.js';
import { RefusalBudget, SeenSignatures } from './replay.js';
import type { DeliveryRow, WebhookRow, WebhookStore } from './store.js';

const JOB_SCOPE: Record<WebhookJobAction['kind'], Scope> = { image: 'images', sound: 'sound', music: 'sound', video: 'video' };
/** How long the inbound answer waits for an agent run to have its session, so it can name it. */
const SESSION_WAIT_MS = 1500;

export interface InboundRequest {
  token: string;
  raw: Buffer;
  contentType: string | undefined;
  /** Lower-case header names. */
  headers: Record<string, string | string[] | undefined>;
  ip: string | null;
}

/** What the inbound route answers: a status and a JSON body. */
export interface InboundAnswer {
  status: number;
  body: WebhookAccepted | { error: { code: string; message: string } };
  retryAfterS?: number;
}

export interface WebhookServiceOptions {
  ctx: AppContext;
  store: WebhookStore;
  config: () => WebhooksConfig;
  agents: () => AgentsServices | null;
  generators: () => GeneratorsExtension | null;
  /** Test hook: replaces the agent run. Never derived from request data. */
  runAgent?: (input: { webhook: WebhookRow; task: ScheduleTask; signal: AbortSignal; update: (patch: { session_id?: string | null; project_id?: string | null }) => void }) => Promise<ExecutionOutcome>;
}

interface Waiting {
  webhookId: string;
  start: () => void;
  fail: (reason: string, cancelled?: boolean) => void;
}

const refusal = (status: number, code: string, message: string, retryAfterS?: number): InboundAnswer => ({ status, body: { error: { code, message } }, ...(retryAfterS ? { retryAfterS } : {}) });

/** Incoming webhooks: definitions, the inbound pipeline, the runs they start and the delivery log. Routes are in `routes.ts`. */
export class WebhookService {
  /** Accepted deliveries per webhook in the last minute (epoch ms). */
  private readonly recent = new Map<string, number[]>();
  /** Agent runs going or waiting, per webhook. */
  private readonly active = new Map<string, number>();
  private running = 0;
  private readonly waiting: Waiting[] = [];
  /** Agent runs going, with the webhook and delivery each belongs to (for "Disable now"). */
  private readonly controllers = new Map<AbortController, { webhookId: string; deliveryId: string }>();
  /** Deliveries stopped by "Disable now": they end `cancelled`, not `failed`. */
  private readonly killed = new Set<string>();
  private readonly pending = new Set<Promise<void>>();
  /** Job deliveries still handing their jobs to the generators, per webhook (counted with the active ones). */
  private readonly creatingJobs = new Map<string, number>();
  /** Signed calls already taken, so a captured one cannot be sent again (./replay.ts). */
  private readonly seen = new SeenSignatures();
  /** How many refusals reach the delivery log (./replay.ts). */
  private readonly refusals = new RefusalBudget();
  private stopped = false;

  constructor(private readonly options: WebhookServiceOptions) {}

  private get store(): WebhookStore {
    return this.options.store;
  }

  private config(): WebhooksConfig {
    return this.options.config();
  }

  // ---- lifecycle ----

  start(): void {
    this.stopped = false;
    const failed = this.store.failUnfinished('the server stopped before this run finished', nowS());
    if (failed) this.options.ctx.log.warn({ failed }, 'webhooks: runs left unfinished by the last stop were marked failed');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const waiting of this.waiting.splice(0)) waiting.fail('the server stopped before this run could start');
    for (const controller of this.controllers.keys()) controller.abort();
    await Promise.race([Promise.allSettled([...this.pending]), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  }

  /** Wait for runs in flight (tests). */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  // ---- API shapes ----

  toApi(row: WebhookRow): Webhook {
    const last = this.store.lastDelivery(row.id);
    return {
      id: row.id,
      owner: row.owner,
      name: row.name,
      description: row.description,
      enabled: row.enabled,
      action: row.action,
      token_hint: row.token_hint,
      signature: row.signature_header ? { header: row.signature_header, scheme: row.signature_scheme ?? 'moonpie-v1' } : null,
      ip_allow: row.ip_allow,
      rate_per_min: row.rate_per_min,
      max_active: row.max_active,
      active: this.active.get(row.id) ?? 0,
      delivery_count: row.delivery_count,
      last_delivery: last ? { received_at: last.received_at, status: last.status, http_status: last.http_status } : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  deliveryToApi(row: DeliveryRow): WebhookDelivery {
    const { fresh_project: _fresh, ...rest } = row;
    return rest;
  }

  info(principal: Principal): WebhookInfo {
    const config = this.config();
    return {
      inbound_enabled: config.enabled,
      limits: { max_per_owner: config.max_per_owner, max_concurrent_runs: config.max_concurrent_runs, body_bytes: WEBHOOK_LIMITS.bodyBytes },
      owned: this.store.count(principalActor(principal)),
      job_kinds: WEBHOOK_JOB_KINDS,
      permission_modes: WEBHOOK_PERMISSION_MODES,
      signature_schemes: WEBHOOK_SIGNATURE_SCHEMES,
      signature_tolerance_s: WEBHOOK_LIMITS.signatureToleranceS,
    };
  }

  // ---- access ----

  require(principal: Principal, id: string): WebhookRow {
    const row = WEBHOOK_ID_RE.test(id) ? this.store.get(id) : null;
    if (!row || (row.owner !== principalActor(principal) && !seesAll(principal))) throw notFound('no such webhook');
    return row;
  }

  list(principal: Principal): Webhook[] {
    const rows = seesAll(principal) ? this.store.list() : this.store.list(principalActor(principal));
    return rows.map((row) => this.toApi(row));
  }

  // ---- validation ----

  /**
   * The task an agent action runs, with `prompt` already filled. Never `bypass`, always a new session. Without an
   * allow-list of its own, the run gets every session tool except `WEBHOOK_TOOLS_OFF_BY_DEFAULT` (commands, global
   * memory, chat messages, scheduling) and no MCP tools; a fresh project without a `network` of its own gets `none`.
   */
  private taskOf(action: WebhookAgentAction, prompt: string): ScheduleTask {
    const project = action.project.mode === 'fresh' && action.project.network === undefined ? { ...action.project, network: 'none' as const } : action.project;
    return {
      prompt,
      project,
      permission_mode: action.permission_mode,
      ...(action.model ? { model: action.model } : {}),
      tools: action.tools ?? this.defaultTools(),
      system_prompt: [action.system_prompt?.trim(), UNTRUSTED_NOTICE].filter(Boolean).join('\n\n'),
      ...(action.max_turns ? { max_turns: action.max_turns } : {}),
      ...(action.token_budget ? { token_budget: action.token_budget } : {}),
      session: 'new',
      agent_mode: 'single',
    };
  }

  /** Session tools a webhook run gets when its action names none: no commands, memory, chat messages or MCP. */
  private defaultTools(): string[] {
    const off = new Set<string>(WEBHOOK_TOOLS_OFF_BY_DEFAULT);
    return (this.options.agents()?.sessions.toolNames() ?? []).filter((name) => !off.has(name));
  }

  /** The action must be one this credential could start by hand now. */
  private checkAction(principal: Principal, action: WebhookAction): void {
    if (action.type === 'agent') {
      const services = this.options.agents();
      if (!services) throw new ApiError(503, 'model_unavailable', 'the agents module is turned off on this server');
      services.sessions.resolveOptions(principal, sessionInput(this.taskOf(action, 'check')));
      if (action.project.mode === 'existing') services.projects.require(principal, action.project.project_id);
      return;
    }
    if (action.type === 'recipe') {
      const recipes = recipeHooks(this.options.ctx).get();
      if (!recipes) throw new ApiError(503, 'model_unavailable', 'recipes are not available on this server');
      recipes.get(principal, action.recipe_id);
      return;
    }
    const generators = this.options.generators();
    if (!generators?.api) throw new ApiError(503, 'model_unavailable', 'the generators are not running on this server');
    const scope = JOB_SCOPE[action.kind];
    if (!principalAllows(principal, scope)) throw new ApiError(403, 'scope_denied', `a ${action.kind} job needs the ${scope} scope, which this credential does not have`);
  }

  private checkIpAllow(entries: readonly string[]): string[] {
    for (const entry of entries) if (!parseCidr(entry)) throw badRequest(`ip_allow: "${entry}" is not an IPv4 or IPv6 address or CIDR range`, 'ip_allow');
    return [...new Set(entries)];
  }

  /** The `ip_allow` of the API key a webhook runs as (empty: any address, or no key). */
  private keyIpAllow(keyId: string | null): readonly string[] {
    return keyId ? (this.options.ctx.keys.get(keyId)?.ip_allow ?? []) : [];
  }

  /**
   * A key that may be used only from some addresses cannot get round that through a webhook: the webhook's own
   * allowlist must be set and lie inside the key's. Each call is checked against the key's list too (`inbound`).
   */
  private checkWithinKey(keyId: string | null, entries: readonly string[]): void {
    const keyAllow = this.keyIpAllow(keyId);
    if (keyAllow.length === 0) return;
    if (entries.length === 0) {
      throw badRequest(`ip_allow: the API key this webhook runs as may only be used from ${keyAllow.join(', ')}; list the addresses that will call this webhook (inside those)`, 'ip_allow');
    }
    const outside = entries.filter((entry) => !cidrWithin(entry, keyAllow));
    if (outside.length > 0) {
      throw badRequest(`ip_allow: ${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} outside the addresses the API key this webhook runs as may be used from (${keyAllow.join(', ')})`, 'ip_allow');
    }
  }

  /** 256 bits from the system's random source; only its SHA-256 is stored. */
  private newToken(): { token: string; hash: string; hint: string } {
    const token = randomToken(32);
    return { token, hash: sha256Hex(token), hint: token.slice(-4) };
  }

  // ---- changing ----

  create(principal: Principal, body: unknown): WebhookWithSecrets {
    const input = WebhookCreateSchema.parse(body ?? {});
    const config = this.config();
    const owner = principalActor(principal);
    if (config.max_per_owner > 0 && !seesAll(principal) && this.store.count(owner) >= config.max_per_owner) {
      throw new ApiError(429, 'quota_exceeded', `this credential already has ${config.max_per_owner} webhooks, the most it may have; delete one first`);
    }
    this.checkAction(principal, input.action);
    const ipAllow = this.checkIpAllow(input.ip_allow);
    const identity = identityOf(principal);
    this.checkWithinKey(identity.key_id, ipAllow);
    const token = this.newToken();
    const signingSecret = input.signature ? (input.signature.secret ?? randomToken(24)) : null;
    const now = nowS();
    const row: WebhookRow = {
      id: `whk_${randomId(16)}`,
      owner: identity.owner,
      key_id: identity.key_id,
      user_id: identity.user_id,
      name: input.name,
      description: input.description,
      enabled: input.enabled,
      token_hash: token.hash,
      token_hint: token.hint,
      signature_scheme: input.signature ? input.signature.scheme : null,
      signature_header: input.signature ? input.signature.header : null,
      signature_secret: signingSecret ? this.options.ctx.secrets.seal(signingSecret) : null,
      ip_allow: ipAllow,
      action: input.action,
      rate_per_min: input.rate_per_min,
      max_active: input.max_active,
      delivery_count: 0,
      created_at: now,
      updated_at: now,
    };
    this.store.insert(row);
    return {
      webhook: this.toApi(row),
      path: `${WEBHOOK_INBOUND_PREFIX}${token.token}`,
      token: token.token,
      ...(input.signature && !input.signature.secret && signingSecret ? { signing_secret: signingSecret } : {}),
    };
  }

  update(principal: Principal, row: WebhookRow, body: unknown): WebhookWithSecrets {
    const patch = WebhookUpdateSchema.parse(body ?? {});
    const next: WebhookRow = { ...row };
    let madeSecret: string | undefined;
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (patch.rate_per_min !== undefined) next.rate_per_min = patch.rate_per_min;
    if (patch.max_active !== undefined) next.max_active = patch.max_active;
    if (patch.ip_allow !== undefined) next.ip_allow = this.checkIpAllow(patch.ip_allow);
    if (patch.ip_allow !== undefined || (patch.enabled === true && !row.enabled)) this.checkWithinKey(row.key_id, next.ip_allow);
    if (patch.action) {
      this.checkAction(principal, patch.action);
      next.action = patch.action;
    }
    if (patch.signature === null) {
      next.signature_scheme = null;
      next.signature_header = null;
      next.signature_secret = null;
    } else if (patch.signature) {
      next.signature_scheme = patch.signature.scheme;
      next.signature_header = patch.signature.header;
      if (patch.signature.secret) next.signature_secret = this.options.ctx.secrets.seal(patch.signature.secret);
      else if (!next.signature_secret) {
        madeSecret = randomToken(24);
        next.signature_secret = this.options.ctx.secrets.seal(madeSecret);
      }
    }
    next.updated_at = nowS();
    this.store.save(next);
    return { webhook: this.toApi(next), ...(madeSecret ? { signing_secret: madeSecret } : {}) };
  }

  rotate(row: WebhookRow, body: unknown): WebhookWithSecrets {
    const { which } = WebhookRotateSchema.parse(body ?? {});
    const next: WebhookRow = { ...row, updated_at: nowS() };
    if (which === 'token') {
      const token = this.newToken();
      next.token_hash = token.hash;
      next.token_hint = token.hint;
      this.store.save(next);
      return { webhook: this.toApi(next), path: `${WEBHOOK_INBOUND_PREFIX}${token.token}`, token: token.token };
    }
    if (!row.signature_header) throw new ApiError(409, 'conflict', 'this webhook does not check signatures; turn the check on first');
    const secret = randomToken(24);
    next.signature_secret = this.options.ctx.secrets.seal(secret);
    this.store.save(next);
    return { webhook: this.toApi(next), signing_secret: secret };
  }

  remove(row: WebhookRow): void {
    this.store.delete(row.id);
    this.recent.delete(row.id);
    this.seen.forget(row.id);
    this.refusals.forget(row.id);
  }

  /**
   * The kill switch: switch the webhook off, drop its runs still waiting for a slot, stop its agent runs, and cancel
   * its jobs that are still queued or running. Every one ends `cancelled` in the delivery log.
   */
  async disableNow(row: WebhookRow): Promise<WebhookDisableResult> {
    const next: WebhookRow = { ...row, enabled: false, updated_at: nowS() };
    this.store.save(next);
    const stopped = { runs: 0, waiting: 0, jobs: 0 };
    for (const waiting of this.waiting.filter((entry) => entry.webhookId === row.id)) {
      this.waiting.splice(this.waiting.indexOf(waiting), 1);
      waiting.fail('stopped with Disable now before it started', true);
      stopped.waiting += 1;
    }
    for (const [controller, owner] of this.controllers) {
      if (owner.webhookId !== row.id) continue;
      this.killed.add(owner.deliveryId);
      controller.abort();
      stopped.runs += 1;
    }
    const jobs = this.options.generators()?.jobs ?? null;
    for (const delivery of this.store.startedJobs(row.id)) {
      let cancelled = 0;
      for (const id of delivery.job_ids) {
        if (!jobs?.isActive(id)) continue;
        await jobs.cancel(id).then(() => (cancelled += 1), () => undefined);
      }
      stopped.jobs += cancelled;
      if (cancelled > 0) this.store.updateDelivery(delivery.id, { status: 'cancelled', finished_at: nowS(), error: `stopped with Disable now (${cancelled} job${cancelled === 1 ? '' : 's'} cancelled)` });
    }
    return { webhook: this.toApi(next), stopped };
  }

  deliveries(row: WebhookRow, query: { limit?: string; before?: string }): WebhookDeliveryList {
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    const before = query.before !== undefined && Number.isFinite(Number(query.before)) ? Number(query.before) : undefined;
    const rows = this.store.deliveries(row.id, limit + 1, before);
    const page = rows.slice(0, limit);
    return { deliveries: page.map((delivery) => this.deliveryToApi(delivery)), next_before: rows.length > limit ? (page.at(-1)?.received_at ?? null) : null };
  }

  // ---- filling ----

  private scope(row: WebhookRow, body: unknown, at: number): TemplateScope {
    return { body, webhook: { name: row.name, id: row.id }, received_at: new Date(at * 1000).toISOString() };
  }

  private filled(row: WebhookRow, scope: TemplateScope): string {
    const action = row.action;
    if (action.type === 'recipe') return JSON.stringify(fillParams(action.inputs, scope), null, 2);
    return action.type === 'agent' ? fillPrompt(action.prompt_template, scope) : JSON.stringify(fillParams(action.params, scope), null, 2);
  }

  async test(principal: Principal, row: WebhookRow, body: unknown): Promise<WebhookTestResult> {
    const input = WebhookTestSchema.parse(body ?? {});
    const at = nowS();
    const filled = this.filled(row, this.scope(row, input.body, at));
    if (!input.run) return { filled };
    void principal;
    const answer = await this.deliver(row, input.body, excerpt(input.body), { test: true, ip: null, at, idempotencyKey: null });
    const id = 'delivery_id' in answer.body ? answer.body.delivery_id : null;
    const delivery = id ? this.store.getDelivery(id) : null;
    if (!delivery) {
      const error = 'error' in answer.body ? answer.body.error.message : 'the test could not start';
      throw new ApiError(answer.status === 429 ? 429 : 409, answer.status === 429 ? 'rate_limited' : 'conflict', error);
    }
    return { filled, delivery: this.deliveryToApi(delivery) };
  }

  // ---- inbound ----

  /**
   * `POST /hooks/in/:token`. Every check is here, in the order docs/WEBHOOKS.md gives. Calls refused before they are
   * authenticated (IP, content type, signature) are logged without their body; nothing secret is ever logged.
   */
  async inbound(request: InboundRequest): Promise<InboundAnswer> {
    const notHere = refusal(404, 'not_found', 'not found');
    if (!this.config().enabled || this.stopped) return notHere;
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(request.token)) return notHere;
    const hash = sha256Hex(request.token);
    const row = this.store.byTokenHash(hash);
    // The lookup is by an unguessable hash; the compare is constant time all the same.
    if (!row || !constantTimeEqual(row.token_hash, hash) || !row.enabled) return notHere;
    const at = nowS();
    const header = (name: string): string | undefined => {
      const value = request.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    };
    /** `logged` is what the owner reads in the delivery log, when it says more than the caller is told. */
    const refuse = (status: number, code: string, error: string, logBody: boolean, logged: string = error): InboundAnswer => {
      this.logRefusal(row, at, status, logged, logBody ? request.raw.toString('utf8') : '', request.ip);
      return refusal(status, code, error, status === 429 ? 60 : undefined);
    };

    if (row.ip_allow.length > 0 && (!request.ip || !ipAllowed(row.ip_allow, request.ip))) return refuse(403, 'ip_denied', 'this address may not call this webhook', false);
    // The run acts as the owner's key: a key limited to some addresses is limited through its webhooks too.
    const keyAllow = this.keyIpAllow(row.key_id);
    if (keyAllow.length > 0 && (!request.ip || !ipAllowed(keyAllow, request.ip))) {
      return refuse(403, 'ip_denied', 'this address may not call this webhook', false, 'this address is outside the ip_allow of the API key this webhook runs as');
    }
    if (!isJsonType(request.contentType)) return refuse(415, 'invalid_request', 'send the body as JSON with Content-Type: application/json', false);
    let signature: { fingerprint: string; rememberS: number } | null = null;
    if (row.signature_header) {
      let secret: string | null = null;
      try {
        secret = row.signature_secret ? this.options.ctx.secrets.open(row.signature_secret) : null;
      } catch {
        secret = null;
      }
      const check = secret
        ? checkSignature(row.signature_scheme ?? 'moonpie-v1', secret, request.raw, header(row.signature_header), at, WEBHOOK_LIMITS.signatureToleranceS)
        : { ok: false as const, reason: 'the signing secret could not be read; make a new one' };
      if (!check.ok) return refuse(401, 'unauthorized', check.reason, false);
      signature = { fingerprint: check.fingerprint, rememberS: check.rememberS };
    }

    const idempotencyKey = header(WEBHOOK_IDEMPOTENCY_HEADER)?.trim() || null;
    if (idempotencyKey !== null) {
      if (idempotencyKey.length > WEBHOOK_LIMITS.idempotencyKeyChars || !/^[\x21-\x7e]+$/.test(idempotencyKey)) {
        return refuse(400, 'invalid_request', `${WEBHOOK_IDEMPOTENCY_HEADER} must be 1 to ${WEBHOOK_LIMITS.idempotencyKeyChars} printable characters without spaces`, true);
      }
      const earlier = this.store.byIdempotencyKey(row.id, idempotencyKey);
      if (earlier) return duplicateOf(earlier);
    }

    // A signature proves who signed the call, not that it is new: the same signed call is taken once. The claim is
    // made now, so two copies sent together cannot both start, and given back if this call is not accepted after all.
    if (signature) {
      const earlier = this.seen.claim(row.id, signature.fingerprint, signature.rememberS);
      if (earlier) {
        const delivery = earlier.deliveryId ? this.store.getDelivery(earlier.deliveryId) : null;
        if (delivery) return duplicateOf(delivery);
        return refuse(409, 'conflict', 'this signed call was already received; sign each call anew', false, 'the same signed call was sent again (a replay, or a retry while the first was still being handled)');
      }
    }
    const claimed = signature?.fingerprint ?? null;
    const release = (): void => {
      if (claimed) this.seen.release(row.id, claimed);
    };
    if (!this.takeRate(row)) {
      release();
      return refuse(429, 'rate_limited', `more than ${row.rate_per_min} calls in a minute; try again later`, true);
    }
    let body: unknown;
    try {
      body = parseBody(request.raw);
    } catch {
      release();
      return refuse(400, 'invalid_request', 'the body is not valid JSON', true);
    }
    let answer: InboundAnswer;
    try {
      answer = await this.deliver(row, body, request.raw.toString('utf8'), { test: false, ip: request.ip, at, idempotencyKey });
    } catch (error) {
      release();
      throw error;
    }
    if (claimed) {
      if (answer.status === 202 && 'delivery_id' in answer.body) this.seen.accept(row.id, claimed, answer.body.delivery_id);
      else release();
    }
    return answer;
  }

  private takeRate(row: WebhookRow): boolean {
    const now = Date.now();
    const times = (this.recent.get(row.id) ?? []).filter((time) => time > now - 60_000);
    if (times.length >= row.rate_per_min) {
      this.recent.set(row.id, times);
      return false;
    }
    times.push(now);
    this.recent.set(row.id, times);
    return true;
  }

  /**
   * Log a refused call, within the refusal budget (./replay.ts): a flood of bad calls writes a few entries a minute,
   * and refusals are pruned apart from accepted deliveries (`WebhookStore.prune`).
   */
  private logRefusal(row: WebhookRow, at: number, status: number, error: string, body: string, ip: string | null): void {
    const budget = this.refusals.take(row.id, ip);
    if (!budget.log) return;
    if (budget.skipped > 0) error = `${error} (${budget.skipped} more refused call${budget.skipped === 1 ? ' was' : 's were'} not logged)`;
    this.store.insertDelivery({
      id: `dlv_${randomId(16)}`, webhook_id: row.id, received_at: at, finished_at: at, status: 'refused', http_status: status, test: false, session_id: null,
      project_id: null, fresh_project: false, job_ids: [], body_excerpt: cut(body), error, client_ip: ip, idempotency_key: null,
    });
    this.store.prune(row.id, this.config().log_per_webhook);
  }

  /** Start the action for an accepted delivery (a call or a test). */
  private async deliver(row: WebhookRow, body: unknown, rawText: string, meta: { test: boolean; ip: string | null; at: number; idempotencyKey: string | null }): Promise<InboundAnswer> {
    const delivery: DeliveryRow = {
      id: `dlv_${randomId(16)}`, webhook_id: row.id, received_at: meta.at, finished_at: null, status: 'queued', http_status: 202, test: meta.test, session_id: null,
      project_id: null, fresh_project: false, job_ids: [], body_excerpt: cut(rawText), error: null, client_ip: meta.ip, idempotency_key: meta.idempotencyKey,
    };
    const scope = this.scope(row, body, meta.at);
    const action = row.action;
    const answer = (): InboundAnswer => {
      const saved = this.store.getDelivery(delivery.id) ?? delivery;
      return { status: saved.http_status, body: { accepted: true, delivery_id: saved.id, status: saved.status, session_id: saved.session_id, job_ids: saved.job_ids } };
    };
    const couldNotStart = (error: string): InboundAnswer => {
      // Nothing started, so the key is not kept: the sender's retry with the same key must be able to start it.
      this.store.updateDelivery(delivery.id, { status: 'failed', http_status: 503, finished_at: nowS(), error, idempotency_key: null });
      // The caller learns only that it failed; the reason may name the owner's key or settings.
      return refusal(503, 'model_unavailable', 'the action could not be started; its owner can see why in the delivery log');
    };

    if (action.type === 'recipe') {
      // `max_active`: runs of this webhook's recipe that are still going.
      const recipes = recipeHooks(this.options.ctx).get();
      const going = this.store.startedJobs(row.id).filter((d) => d.job_ids.some((id) => id.startsWith('run_') && recipes?.peekRun(id)?.state === 'running')).length;
      if (!meta.test && going >= row.max_active) {
        this.logRefusal(row, meta.at, 429, `${going} recipe runs of this webhook are still going (at most ${row.max_active})`, rawText, meta.ip);
        return refusal(429, 'rate_limited', 'this webhook is busy; try again later', 60);
      }
      this.store.insertDelivery(delivery);
      this.store.prune(row.id, this.config().log_per_webhook);
      try {
        if (!recipes) throw new Error('recipes are not available on this server');
        const principal = principalFor(this.options.ctx, identityFrom(row));
        const run = recipes.startById(principal, action.recipe_id, fillParams(action.inputs, scope), { trigger: 'webhook', priority: 'batch' });
        // The run id is kept where job ids go: the delivery log links to it.
        this.store.updateDelivery(delivery.id, { status: 'started', finished_at: nowS(), job_ids: [run.id] });
        return answer();
      } catch (error) {
        return couldNotStart(errorMessage(error));
      }
    }

    if (action.type === 'job') {
      // `max_active` holds for jobs too: deliveries whose jobs are still queued or running, and ones being handed over.
      const creating = this.creatingJobs.get(row.id) ?? 0;
      const activeJobs = creating + this.activeJobDeliveries(row.id);
      if (!meta.test && activeJobs >= row.max_active) {
        this.logRefusal(row, meta.at, 429, `${activeJobs} deliveries of this webhook still have jobs queued or running (at most ${row.max_active})`, rawText, meta.ip);
        return refusal(429, 'rate_limited', 'this webhook is busy; try again later', 60);
      }
      this.store.insertDelivery(delivery);
      this.store.prune(row.id, this.config().log_per_webhook);
      this.creatingJobs.set(row.id, creating + 1);
      try {
        const generators = this.options.generators();
        const services = this.options.agents();
        if (!generators?.api || !services) throw new Error(!services ? 'the agents module, which checks the owner\'s credential, is turned off' : 'the generators are not running on this server');
        const principal = services.sessions.principalOf(identityFrom(row));
        const provider = new InProcessMediaProvider(generators, () => principal, 'batch');
        const jobs = await provider.create(action.kind, fillParams(action.params, scope));
        this.store.updateDelivery(delivery.id, { status: 'started', finished_at: nowS(), job_ids: jobs.map((job) => job.id) });
        return answer();
      } catch (error) {
        return couldNotStart(errorMessage(error));
      } finally {
        this.creatingJobs.set(row.id, Math.max(0, (this.creatingJobs.get(row.id) ?? 1) - 1));
      }
    }

    const config = this.config();
    const active = this.active.get(row.id) ?? 0;
    if (!meta.test && active >= row.max_active) {
      this.logRefusal(row, meta.at, 429, `${active} runs of this webhook are already going (at most ${row.max_active})`, rawText, meta.ip);
      return refusal(429, 'rate_limited', 'this webhook is busy; try again later', 60);
    }
    if (this.running >= config.max_concurrent_runs && this.waiting.length >= config.max_waiting) {
      this.logRefusal(row, meta.at, 429, `the server already has ${this.waiting.length} webhook runs waiting`, rawText, meta.ip);
      return refusal(429, 'rate_limited', 'too many runs are waiting; try again later', 60);
    }
    this.store.insertDelivery(delivery);
    this.store.prune(row.id, this.config().log_per_webhook);
    const prompt = fillPrompt(action.prompt_template, scope);
    const task = this.taskOf(action, prompt);
    this.active.set(row.id, active + 1);
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const job = this.runWhenFree(row, action, task, delivery, markStarted).finally(() => {
      this.active.set(row.id, Math.max(0, (this.active.get(row.id) ?? 1) - 1));
      markStarted();
    });
    this.pending.add(job);
    void job.finally(() => this.pending.delete(job));
    await Promise.race([started, new Promise((resolve) => setTimeout(resolve, SESSION_WAIT_MS).unref())]);
    return answer();
  }

  /** Deliveries of this webhook with a job still queued or running. */
  private activeJobDeliveries(webhookId: string): number {
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return 0;
    return this.store.startedJobs(webhookId).filter((delivery) => delivery.job_ids.some((id) => jobs.isActive(id))).length;
  }

  /** Take a run slot (or wait for one), then run the agent and record how it ended. */
  private async runWhenFree(row: WebhookRow, action: WebhookAgentAction, task: ScheduleTask, delivery: DeliveryRow, markStarted: () => void): Promise<void> {
    const proceed = await new Promise<boolean>((resolve) => {
      // The slot is taken here, synchronously, so two deliveries arriving together cannot both take the last one.
      if (this.running < this.config().max_concurrent_runs) {
        this.running += 1;
        resolve(true);
        return;
      }
      this.waiting.push({
        webhookId: row.id,
        start: () => {
          this.running += 1;
          resolve(true);
        },
        fail: (reason, cancelled = false) => {
          this.store.updateDelivery(delivery.id, { status: cancelled ? 'cancelled' : 'failed', finished_at: nowS(), error: reason });
          resolve(false);
        },
      });
    });
    if (!proceed) return;
    const controller = new AbortController();
    this.controllers.set(controller, { webhookId: row.id, deliveryId: delivery.id });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(action.timeout_s * 1000)]);
    this.store.updateDelivery(delivery.id, { status: 'running' });
    const update = (patch: { session_id?: string | null; project_id?: string | null }): void => {
      const changes: Parameters<WebhookStore['updateDelivery']>[1] = {};
      if (patch.session_id !== undefined) changes.session_id = patch.session_id;
      if (patch.project_id !== undefined) changes.project_id = patch.project_id;
      this.store.updateDelivery(delivery.id, changes);
      if (patch.session_id) markStarted();
    };
    let outcome: ExecutionOutcome;
    try {
      outcome = await this.runAgent(row, action, task, signal, update, delivery);
    } catch (error) {
      outcome = { status: 'failed', error: errorMessage(error) };
    } finally {
      this.controllers.delete(controller);
      this.running -= 1;
      this.waiting.shift()?.start();
    }
    const timedOut = signal.aborted && !controller.signal.aborted;
    const killed = this.killed.delete(delivery.id);
    this.store.updateDelivery(delivery.id, {
      status: killed ? 'cancelled' : outcome.status === 'succeeded' ? 'succeeded' : 'failed',
      finished_at: nowS(),
      error: killed ? 'stopped with Disable now' : timedOut ? `the run took longer than ${action.timeout_s} s and was stopped` : outcome.status === 'succeeded' ? null : (outcome.error ?? outcome.status),
      ...(outcome.session_id ? { session_id: outcome.session_id } : {}),
      ...(outcome.project_id ? { project_id: outcome.project_id } : {}),
    });
  }

  private async runAgent(row: WebhookRow, action: WebhookAgentAction, task: ScheduleTask, signal: AbortSignal, update: (patch: { session_id?: string | null; project_id?: string | null }) => void, delivery: DeliveryRow): Promise<ExecutionOutcome> {
    if (this.options.runAgent) return this.options.runAgent({ webhook: row, task, signal, update });
    const services = this.options.agents();
    if (!services) return { status: 'failed', error: 'the agents module is turned off on this server' };
    const label = new Date(delivery.received_at * 1000).toISOString().replace('T', ' ').slice(0, 16);
    return runAgentTask(
      services,
      {
        identity: identityFrom(row),
        task,
        name: row.name,
        title: `${row.name} · webhook ${label}`,
        label,
        madeFor: `Made for a call of the webhook "${row.name}"`,
        priority: action.priority,
        sessionId: null,
      },
      {
        signal,
        update,
        onFreshProject: async () => {
          this.store.updateDelivery(delivery.id, { fresh_project: true });
          await this.pruneProjects(row, services).catch(() => undefined);
        },
      },
    );
  }

  private async pruneProjects(row: WebhookRow, services: AgentsServices): Promise<void> {
    const action = row.action;
    if (action.type !== 'agent' || action.project.mode !== 'fresh' || action.project.keep === 0) return;
    for (const id of this.store.freshProjects(row.id).slice(action.project.keep)) {
      const project = services.projects.get(id);
      if (project && project.deleted_at === null) await services.projects.trash(project).catch(() => undefined);
    }
  }
}

/** The answer to a call that an earlier accepted delivery already took: 200, nothing new started. */
function duplicateOf(earlier: DeliveryRow): InboundAnswer {
  return { status: 200, body: { accepted: true, duplicate: true, delivery_id: earlier.id, status: earlier.status, session_id: earlier.session_id, job_ids: earlier.job_ids } };
}

function identityFrom(row: WebhookRow): SessionIdentity {
  return { owner: row.owner, key_id: row.key_id, user_id: row.user_id };
}

function cut(text: string): string {
  return plainValue(text, WEBHOOK_LIMITS.logBodyChars);
}

function excerpt(body: unknown): string {
  return typeof body === 'string' ? body : (JSON.stringify(body) ?? '');
}
