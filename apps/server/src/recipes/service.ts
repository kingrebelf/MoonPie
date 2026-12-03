import { readFileSync } from 'node:fs';
import {
  RECIPE_KIND_LABEL, RECIPE_LIMITS, RECIPE_UNATTENDED, RecipeSchema, fillRecipeSettings, llmFields, recipeResultRef, recipeStepDeps, resolveRecipeInputs,
  type JobKind, type PriorityClass, type Recipe, type RecipeDoc, type RecipeFromJob, type RecipeRun, type RecipeRunStep, type RecipeScope, type RecipeStep, type RecipeStepKind,
  type RecipeTrigger, type Scope,
} from '@moonpie/shared';
import { isAdmin, principalActor, principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import type { JobRecord } from '../generators/jobs.js';
import { MUSIC_ENGINES, SOUND_ENGINES, type Caller } from '../generators/kinds.js';
import { ApiError, toApiError } from '../http/errors.js';
import type { QueueTicket } from '../queue/manager.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import { BUILTIN_RECIPES } from './builtin.js';
import { identityOf, ownerName, principalFor, type WorkIdentity } from './identity.js';
import { draftFromLineage, lineageOf } from './lineage.js';
import type { RecipeRow, RecipeStore, RunRow } from './store.js';

/**
 * Recipes (docs/RECIPES.md): saved chains of whole studio jobs, and the runner that works through one.
 *
 * The runner creates each step's jobs in process, as the person who started the run: the same scope checks, daily
 * quota, queue limits and accounting as the create routes (`Generators`), like cover art and the agents' media tools.
 * A step starts as soon as the steps it names are done, so steps that do not depend on each other run side by side on
 * different cards. While a step runs, the model of the step that comes after it is warmed with a queue ticket of the
 * `batch` class (given back the moment a slot is bound), so there is no cold start between steps. A queue that is
 * full is waited for politely (the step says why); a failed step can be run again without redoing the ones before it.
 */

const JOB_SCOPE: Record<Exclude<RecipeStepKind, 'llm' | 'assemble'>, Scope> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video', speech: 'voice' };
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const RETRY_MS = 5000;
const WARM_GIVE_UP_MS = 10 * 60_000;
const MIB = 1024 * 1024;
const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});

export interface StartOptions {
  trigger: RecipeTrigger;
  /** Asked-for queue class; never above the starter's own. Unattended triggers default to `batch`. */
  priority?: PriorityClass | undefined;
  /** Extra `meta` on every job of the run (Moonlight tags its wish). */
  meta?: Record<string, unknown>;
}

export interface RecipeServiceOptions {
  ctx: AppContext;
  store: RecipeStore;
  generators: () => GeneratorsExtension | null;
  /** Test hook: milliseconds between tries of a step whose queue is full. */
  retryMs?: number;
}

interface LiveRun {
  row: RunRow;
  /** Aborts the language-model calls of the run. */
  abort: AbortController;
  timers: Set<NodeJS.Timeout>;
  /** Warm-up tickets by model. */
  warm: Map<string, QueueTicket>;
  meta: Record<string, unknown>;
  /** Steps being started right now (creating a job is not instant). */
  starting: Set<string>;
  /** Steps that found their queue full and wait a moment before trying again. */
  backoff: Set<string>;
}

/** The recipe a JSON file or a request body holds, checked; throws a 422 that says what is wrong in words. */
export function parseRecipe(input: unknown): RecipeDoc {
  let value = input;
  if (typeof value === 'string') {
    if (value.length > RECIPE_LIMITS.maxBytes) throw unprocessable('A recipe file is at most 64 KB');
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      throw unprocessable('That is not a recipe file: it is not JSON');
    }
  }
  if (!isRecord(value)) throw unprocessable('A recipe is a JSON object with a name and steps');
  // An exported file may be wrapped (`{ recipe: {...} }`).
  if (isRecord(value.recipe) && value.steps === undefined) value = value.recipe;
  if (JSON.stringify(value).length > RECIPE_LIMITS.maxBytes) throw unprocessable('A recipe is at most 64 KB');
  const parsed = RecipeSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues.slice(0, 4).map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message));
    throw unprocessable(`This recipe cannot be used: ${first.join('; ')}`, 'recipe');
  }
  return parsed.data;
}

const emptyStep = (step: RecipeStep): RecipeRunStep => ({
  id: step.id, kind: step.kind, title: step.title || RECIPE_KIND_LABEL[step.kind], state: 'waiting', job_ids: [], result: null, fields: null, waiting_reason: null, error: null, started_at: null, finished_at: null,
});

export class RecipeService {
  private readonly ctx: AppContext;
  private readonly store: RecipeStore;
  private readonly live = new Map<string, LiveRun>();
  /** Job id → the run and step it belongs to. */
  private readonly byJob = new Map<string, { run: string; step: string }>();
  private readonly listeners = new Set<(run: RecipeRun) => void>();
  private detach: (() => void) | null = null;
  private stopping = false;

  constructor(private readonly options: RecipeServiceOptions) {
    this.ctx = options.ctx;
    this.store = options.store;
  }

  private parts() {
    const ext = this.options.generators();
    if (!ext?.api || !ext.jobs) throw new ApiError(503, 'model_unavailable', 'The generators are not running on this server');
    return { api: ext.api, jobs: ext.jobs, library: ext.library };
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------

  /** Pick up the runs of the previous process: finished jobs are noticed, lost steps start again. */
  start(): void {
    const jobs = this.options.generators()?.jobs;
    if (jobs) {
      const onEvent = (id: string, event: { type: string }): void => {
        if (event.type !== 'done') return;
        const where = this.byJob.get(id);
        if (where) this.jobEnded(where.run, where.step);
      };
      jobs.on('event', onEvent);
      this.detach = () => jobs.off('event', onEvent);
    }
    for (const row of this.store.unfinished()) {
      const run = this.adopt(row, {});
      for (const step of row.steps) {
        // A step that was being started or was writing when the server stopped has nothing to wait for: start it again.
        if (step.state === 'running' && step.job_ids.length === 0) Object.assign(step, { state: 'waiting', started_at: null });
        for (const id of step.job_ids) this.byJob.set(id, { run: row.id, step: step.id });
      }
      for (const step of row.steps) if (step.state === 'running') this.jobEnded(row.id, step.id);
      this.advance(run);
    }
  }

  stop(): void {
    this.stopping = true;
    this.detach?.();
    for (const run of this.live.values()) this.release(run);
    this.live.clear();
  }

  private adopt(row: RunRow, meta: Record<string, unknown>): LiveRun {
    const run: LiveRun = { row, abort: new AbortController(), timers: new Set(), warm: new Map(), meta, starting: new Set(), backoff: new Set() };
    this.live.set(row.id, run);
    return run;
  }

  private release(run: LiveRun): void {
    run.abort.abort();
    for (const timer of run.timers) clearTimeout(timer);
    run.timers.clear();
    for (const ticket of run.warm.values()) ticket.cancel('the recipe run ended');
    run.warm.clear();
  }

  /** Called with every change of a run (Moonlight follows its wishes' runs this way). */
  onChange(listener: (run: RecipeRun) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private save(run: LiveRun): void {
    try {
      this.store.saveRun(run.row);
    } catch (error) {
      if (!this.stopping) throw error;
    }
    const view = this.runView(run.row);
    for (const listener of this.listeners) {
      try {
        listener(view);
      } catch (error) {
        this.ctx.log.warn({ err: error }, 'recipes: a run listener failed');
      }
    }
  }

  // ---- recipes --------------------------------------------------------------------------------------------

  private view(row: RecipeRow, principal: Principal, stats: Map<string, { runs: number; last: number | null }>): Recipe {
    const stat = stats.get(row.id);
    return {
      id: row.id, owner: row.owner, owner_name: ownerName(this.ctx, row.owner), shared: row.shared, mine: row.owner === principalActor(principal),
      runs: stat?.runs ?? 0, last_run_at: stat?.last ?? null, created_at: row.created_at, updated_at: row.updated_at, recipe: row.doc,
    };
  }

  private builtinView(entry: (typeof BUILTIN_RECIPES)[number], stats: Map<string, { runs: number; last: number | null }>): Recipe {
    const stat = stats.get(entry.id);
    return { id: entry.id, owner: 'system', owner_name: 'Moon-Pie', shared: true, mine: false, runs: stat?.runs ?? 0, last_run_at: stat?.last ?? null, created_at: 0, updated_at: 0, builtin: true, recipe: entry.recipe };
  }

  list(principal: Principal): Recipe[] {
    const stats = this.store.runStats();
    const rows = this.store.recipes(isAdmin(principal) ? null : principalActor(principal));
    return [...rows.map((row) => this.view(row, principal, stats)), ...BUILTIN_RECIPES.map((entry) => this.builtinView(entry, stats))];
  }

  /** A recipe the caller may see: their own, a shared one, a built-in (admins: any). */
  private visible(principal: Principal, id: string): { id: string; doc: RecipeDoc; row: RecipeRow | null } {
    const builtin = BUILTIN_RECIPES.find((entry) => entry.id === id);
    if (builtin) return { id, doc: builtin.recipe, row: null };
    const row = /^rcp_[A-Za-z0-9]{8,40}$/.test(id) ? this.store.recipe(id) : null;
    if (!row || !(row.shared || row.owner === principalActor(principal) || isAdmin(principal))) throw new ApiError(404, 'not_found', 'Unknown recipe');
    return { id, doc: row.doc, row };
  }

  /** Find a recipe by id, or by name (as a chat command or an agent names it): exact first, then the start of the name. */
  find(principal: Principal, idOrName: string): { id: string; doc: RecipeDoc } {
    const wanted = idOrName.trim();
    const all = this.list(principal);
    const norm = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const key = norm(wanted);
    const found = all.find((r) => r.id === wanted) ?? all.find((r) => norm(r.recipe.name) === key) ?? (key ? all.find((r) => norm(r.recipe.name).startsWith(key)) : undefined);
    if (!found) throw new ApiError(404, 'not_found', `No recipe called "${wanted.slice(0, 60)}". Yours: ${all.slice(0, 12).map((r) => norm(r.recipe.name)).join(', ') || 'none yet'}`);
    return { id: found.id, doc: found.recipe };
  }

  get(principal: Principal, id: string): Recipe {
    const found = this.visible(principal, id);
    const stats = this.store.runStats();
    return found.row ? this.view(found.row, principal, stats) : this.builtinView(BUILTIN_RECIPES.find((entry) => entry.id === id) as (typeof BUILTIN_RECIPES)[number], stats);
  }

  create(principal: Principal, input: { recipe: unknown; shared?: boolean | undefined }): Recipe {
    const doc = parseRecipe(input.recipe);
    const identity = identityOf(principal);
    if (this.store.countOf(identity.owner) >= RECIPE_LIMITS.maxPerOwner) throw new ApiError(409, 'conflict', `You have ${RECIPE_LIMITS.maxPerOwner} recipes, the most one account may keep. Delete one first.`);
    if (input.shared && !isAdmin(principal)) throw new ApiError(403, 'forbidden', 'Only an owner or an admin key can share a recipe with everyone on this server');
    const now = nowS();
    const row: RecipeRow = { id: `rcp_${randomId(16)}`, ...identity, name: doc.name, shared: input.shared === true, doc, created_at: now, updated_at: now };
    this.store.insertRecipe(row);
    return this.view(row, principal, new Map());
  }

  /** A recipe the caller may change: their own (admins: any). Built-ins never. */
  private editable(principal: Principal, id: string): RecipeRow {
    const found = this.visible(principal, id);
    if (!found.row) throw new ApiError(409, 'conflict', 'This is a built-in example: save a copy of it to change it');
    if (found.row.owner !== principalActor(principal) && !isAdmin(principal)) throw new ApiError(403, 'forbidden', 'This recipe belongs to someone else: save a copy of it to change it');
    return found.row;
  }

  update(principal: Principal, id: string, input: { recipe?: unknown; shared?: boolean | undefined }): Recipe {
    const row = this.editable(principal, id);
    if (input.recipe !== undefined) {
      row.doc = parseRecipe(input.recipe);
      row.name = row.doc.name;
    }
    if (input.shared !== undefined && input.shared !== row.shared) {
      if (!isAdmin(principal)) throw new ApiError(403, 'forbidden', 'Only an owner or an admin key can share a recipe with everyone on this server');
      row.shared = input.shared;
    }
    row.updated_at = nowS();
    this.store.updateRecipe(row);
    return this.view(row, principal, this.store.runStats());
  }

  remove(principal: Principal, id: string): void {
    const row = this.editable(principal, id);
    this.store.orphanRuns(row.id);
    this.store.deleteRecipe(row.id);
  }

  /** The recipe as a file: the JSON document alone, so it works on any Moon-Pie. */
  exportDoc(principal: Principal, id: string): { filename: string; doc: RecipeDoc } {
    const found = this.visible(principal, id);
    const stem = found.doc.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'recipe';
    return { filename: `${stem}.recipe.json`, doc: found.doc };
  }

  // ---- how this was made ----------------------------------------------------------------------------------

  fromJob(principal: Principal, jobId: string): RecipeFromJob {
    const { api, jobs } = this.parts();
    const record = api.job(principal, jobId);
    const lookup = {
      job: (id: string): JobRecord | null => {
        const found = jobs.get(id);
        return found && jobs.visible(principal, found) && found.params.meta.hidden !== true ? found : null;
      },
      dirOf: (job: JobRecord): string => jobs.dirOf(job),
      outputs: this.ctx.paths.outputs,
    };
    const chain = lineageOf(record, lookup);
    const last = chain[chain.length - 1];
    return draftFromLineage(chain, last ? `${last.title} recipe` : 'New recipe');
  }

  // ---- runs -----------------------------------------------------------------------------------------------

  runView(row: RunRow): RecipeRun {
    return {
      id: row.id, recipe_id: row.recipe_id, recipe_name: row.doc.name, state: row.state, trigger: row.trigger, inputs: row.inputs, steps: row.steps, priority: row.priority, error: row.error,
      created_at: row.created_at, finished_at: row.finished_at, recipe: row.doc,
    };
  }

  private runRow(principal: Principal, id: string): RunRow {
    const row = this.live.get(id)?.row ?? (/^run_[A-Za-z0-9]{8,40}$/.test(id) ? this.store.run(id) : null);
    if (!row || (row.owner !== principalActor(principal) && !isAdmin(principal))) throw new ApiError(404, 'not_found', 'Unknown recipe run');
    return row;
  }

  getRun(principal: Principal, id: string): RecipeRun {
    return this.runView(this.runRow(principal, id));
  }

  /** A run by id, whoever asks (for modules that started it themselves). */
  peekRun(id: string): RecipeRun | null {
    const row = this.live.get(id)?.row ?? this.store.run(id);
    return row ? this.runView(row) : null;
  }

  listRuns(principal: Principal, filter: { recipeId?: string | undefined; limit?: number | undefined; all?: boolean | undefined } = {}): RecipeRun[] {
    if (filter.recipeId) this.visible(principal, filter.recipeId);
    const rows = this.store.runs({ owner: filter.all && isAdmin(principal) ? null : principalActor(principal), ...(filter.recipeId ? { recipeId: filter.recipeId } : {}), limit: Math.max(1, Math.min(filter.limit ?? 30, 200)) });
    return rows.map((row) => this.runView(this.live.get(row.id)?.row ?? row));
  }

  activeOf(owner: string): number {
    let count = 0;
    for (const run of this.live.values()) if (run.row.owner === owner && run.row.state === 'running') count += 1;
    return count;
  }

  /** Start a run of a saved recipe (by id) as `principal`. */
  startById(principal: Principal, id: string, inputs: Record<string, unknown> | string | undefined, options: StartOptions): RecipeRun {
    const found = this.visible(principal, id);
    return this.startRun(principal, found.id, found.doc, inputs, options);
  }

  startRun(principal: Principal, recipeId: string | null, doc: RecipeDoc, given: Record<string, unknown> | string | undefined, options: StartOptions): RecipeRun {
    const { jobs } = this.parts();
    let inputs: Record<string, string>;
    try {
      inputs = resolveRecipeInputs(doc, given);
    } catch (error) {
      throw unprocessable(`To run "${doc.name}", ${errorMessage(error)}`, 'inputs');
    }
    const identity = identityOf(principal);
    if (this.activeOf(identity.owner) >= RECIPE_LIMITS.maxActiveRuns) throw new ApiError(429, 'rate_limited', `You already have ${RECIPE_LIMITS.maxActiveRuns} recipes running: wait for one to finish`, { retryAfterS: 30 });
    // Every kind the recipe uses must be one this credential may make at all: say so now, not at step four.
    for (const step of doc.steps) {
      if (step.kind === 'assemble') continue;
      const scope: Scope = step.kind === 'llm' ? 'llm' : JOB_SCOPE[step.kind];
      if (!principalAllows(principal, scope)) throw new ApiError(403, 'scope_denied', `The step "${step.title || RECIPE_KIND_LABEL[step.kind]}" needs the ${scope} scope, which this credential does not have`);
    }
    const unattended = RECIPE_UNATTENDED.includes(options.trigger);
    const priority = jobs.classFor(principal, options.priority ?? (unattended ? 'batch' : undefined));
    const row: RunRow = {
      id: `run_${randomId(16)}`, recipe_id: recipeId, ...identity, state: 'running', trigger: options.trigger, priority, inputs, steps: doc.steps.map(emptyStep), doc, error: null, created_at: nowS(), finished_at: null,
    };
    this.store.insertRun(row);
    if (recipeId) this.store.pruneRuns(recipeId, RECIPE_LIMITS.keepRuns);
    const run = this.adopt(row, { ...options.meta });
    this.ctx.audit.record({ action: 'recipe.run', actor: principal, target: row.id, detail: { recipe: recipeId, name: doc.name, trigger: options.trigger } });
    this.advance(run);
    return this.runView(row);
  }

  async cancel(principal: Principal, id: string): Promise<RecipeRun> {
    const row = this.runRow(principal, id);
    const run = this.live.get(row.id);
    if (!run) return this.runView(row);
    await this.cancelRun(run, 'cancelled');
    return this.runView(run.row);
  }

  /** Stop a run by id whoever asks (Moonlight at the end of its window). */
  async cancelById(id: string): Promise<void> {
    const run = this.live.get(id);
    if (run) await this.cancelRun(run, 'cancelled');
  }

  private async cancelRun(run: LiveRun, _why: string): Promise<void> {
    const jobs = this.options.generators()?.jobs;
    this.release(run);
    for (const step of run.row.steps) {
      if (step.state === 'done') continue;
      if (step.state === 'running' && jobs) for (const jobId of step.job_ids) if (jobs.isActive(jobId)) await jobs.cancel(jobId).catch(() => undefined);
      if (step.state !== 'failed') Object.assign(step, { state: 'cancelled', waiting_reason: null, finished_at: nowS() });
    }
    run.row.state = 'cancelled';
    run.row.finished_at = nowS();
    this.live.delete(run.row.id);
    this.save(run);
  }

  /** A finished run back in memory, to run some of its steps again. */
  private revive(principal: Principal, id: string): LiveRun {
    const row = this.runRow(principal, id);
    const live = this.live.get(row.id);
    if (live) return live;
    if (this.activeOf(row.owner) >= RECIPE_LIMITS.maxActiveRuns) throw new ApiError(429, 'rate_limited', `You already have ${RECIPE_LIMITS.maxActiveRuns} recipes running: wait for one to finish`, { retryAfterS: 30 });
    this.parts();
    return this.adopt(row, {});
  }

  /** The steps that use `stepId`, directly or through another step. */
  private dependents(doc: RecipeDoc, stepId: string): Set<string> {
    const out = new Set<string>();
    for (const step of doc.steps) {
      const deps = recipeStepDeps(step);
      // `assemble` packs everything: it follows every step.
      if (deps.some((dep) => dep === stepId || out.has(dep)) || (step.kind === 'assemble' && step.id !== stepId)) out.add(step.id);
    }
    return out;
  }

  private reset(run: LiveRun, ids: Iterable<string>): void {
    for (const id of ids) {
      const step = run.row.steps.find((s) => s.id === id);
      const doc = run.row.doc.steps.find((s) => s.id === id);
      if (step && doc) Object.assign(step, { ...emptyStep(doc), id: step.id });
    }
  }

  private restart(run: LiveRun): RecipeRun {
    run.row.state = 'running';
    run.row.error = null;
    run.row.finished_at = null;
    this.save(run);
    this.advance(run);
    return this.runView(run.row);
  }

  /** Run a failed or cancelled run again from where it stopped: finished steps keep their results. */
  resume(principal: Principal, id: string): RecipeRun {
    const row = this.runRow(principal, id);
    if (row.state !== 'failed' && row.state !== 'cancelled') throw new ApiError(409, 'conflict', 'Only a run that failed or was cancelled can be picked up again');
    const run = this.revive(principal, id);
    this.reset(run, run.row.steps.filter((step) => step.state === 'failed' || step.state === 'cancelled').map((step) => step.id));
    return this.restart(run);
  }

  /** Choose one of a step's results. The steps after it run (again) with it. */
  pick(principal: Principal, id: string, stepId: string, jobId: string): RecipeRun {
    const row = this.runRow(principal, id);
    const step = row.steps.find((s) => s.id === stepId);
    if (!step) throw new ApiError(404, 'not_found', 'Unknown step');
    if (step.state !== 'awaiting_pick' && step.state !== 'done') throw new ApiError(409, 'conflict', 'This step has no results to choose from yet');
    if (!step.job_ids.includes(jobId)) throw unprocessable('That is not one of this step\'s results', 'job_id');
    const job = this.options.generators()?.jobs?.get(jobId);
    if (!job || job.state !== 'succeeded') throw new ApiError(409, 'conflict', 'That result did not finish, or was deleted');
    if (step.state === 'done' && step.result === jobId) return this.runView(row);
    const run = this.revive(principal, id);
    const live = run.row.steps.find((s) => s.id === stepId) as RecipeRunStep;
    Object.assign(live, { state: 'done', result: jobId, finished_at: live.finished_at ?? nowS() });
    this.reset(run, this.dependents(run.row.doc, stepId));
    return this.restart(run);
  }

  /** Run one step again, and the steps that use it. */
  redo(principal: Principal, id: string, stepId: string): RecipeRun {
    const row = this.runRow(principal, id);
    if (!row.steps.some((s) => s.id === stepId)) throw new ApiError(404, 'not_found', 'Unknown step');
    if (row.steps.some((s) => s.state === 'running')) throw new ApiError(409, 'conflict', 'Wait for the steps that are running, or cancel the run first');
    const run = this.revive(principal, id);
    this.reset(run, [stepId, ...this.dependents(run.row.doc, stepId)]);
    return this.restart(run);
  }

  // ---- the runner -----------------------------------------------------------------------------------------

  private scope(run: LiveRun): RecipeScope {
    return { inputs: run.row.inputs, steps: Object.fromEntries(run.row.steps.filter((s) => s.state === 'done').map((s) => [s.id, { fields: s.fields ?? {}, result: s.result }])) };
  }

  private later(run: LiveRun, ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      run.timers.delete(timer);
      if (this.live.get(run.row.id) === run && !this.stopping) fn();
    }, ms);
    timer.unref();
    run.timers.add(timer);
  }

  /** Start every step whose inputs are ready, then settle the run's own state. Safe to call any number of times. */
  private advance(run: LiveRun): void {
    if (this.stopping || this.live.get(run.row.id) !== run) return;
    const row = run.row;
    const state = (id: string): string => row.steps.find((s) => s.id === id)?.state ?? 'done';
    let changed = false;
    /** A step that can still start by itself: its inputs are done and it only waits for its turn. */
    let ready = false;
    for (const doc of row.doc.steps) {
      const step = row.steps.find((s) => s.id === doc.id);
      if (!step || step.state !== 'waiting' || run.starting.has(step.id)) continue;
      // `assemble` waits for every other step; the others for the steps they name.
      const deps = doc.kind === 'assemble' ? row.doc.steps.filter((s) => s.id !== doc.id && s.kind !== 'assemble').map((s) => s.id) : recipeStepDeps(doc);
      const pending = deps.filter((dep) => state(dep) !== 'done');
      if (pending.length) {
        // A step behind one that failed stays where it is; the steps that do not need the failed one carry on.
        const names = pending.map((dep) => row.steps.find((s) => s.id === dep)?.title ?? dep);
        const reason = `waiting for ${names.join(' and ')}`;
        const model = this.modelOf(doc);
        // The step is next in line (what it waits for is running): have its model loaded meanwhile.
        const warming = model !== null && pending.every((dep) => state(dep) === 'running') && this.warm(run, model);
        const next = warming ? `${reason} · its model is warming up` : reason;
        if (step.waiting_reason !== next) {
          step.waiting_reason = next;
          changed = true;
        }
        continue;
      }
      ready = true;
      if (run.backoff.has(step.id)) continue;
      run.starting.add(step.id);
      void this.startStep(run, doc, step).finally(() => {
        run.starting.delete(step.id);
        this.advance(run);
      });
    }
    const busy = row.steps.some((s) => s.state === 'running') || run.starting.size > 0 || ready;
    let next = row.state;
    if (row.steps.every((s) => s.state === 'done')) next = 'succeeded';
    else if (busy) next = 'running';
    else if (row.steps.some((s) => s.state === 'awaiting_pick')) next = 'awaiting_pick';
    else if (row.steps.some((s) => s.state === 'failed')) next = 'failed';
    else next = 'running';
    if (next !== row.state || changed) {
      row.state = next;
      if (next === 'failed') row.error = row.steps.find((s) => s.state === 'failed')?.error ?? 'a step failed';
      if (next === 'succeeded' || next === 'failed') {
        row.finished_at = nowS();
        this.release(run);
        this.live.delete(row.id);
      }
      this.save(run);
    }
  }

  /** The pool model a step's job runs on, when it can be told before the job exists. */
  private modelOf(step: RecipeStep): string | null {
    const settings = step.settings;
    switch (step.kind) {
      case 'image': return 'image';
      case 'cutout': return 'cutout';
      case '3d': return '3d';
      case 'video': return 'video';
      case 'sound': return SOUND_ENGINES[settings.engine === 'sa3' ? 'sa3' : 'moss'].model;
      case 'music': {
        const engine = typeof settings.engine === 'string' && settings.engine in MUSIC_ENGINES ? (settings.engine as keyof typeof MUSIC_ENGINES) : (this.options.generators()?.api?.config().music_engine ?? 'ace');
        return MUSIC_ENGINES[engine].model;
      }
      case 'speech': return typeof settings.engine === 'string' ? null : (this.options.generators()?.api?.voiceCompanion() ?? this.options.generators()?.api?.config().voice_model ?? null);
      default: return null;
    }
  }

  /**
   * Ask the pool to load a model before its step is due: a `batch` queue ticket that is given back the moment a slot
   * is bound. Nothing is asked when the model is ready or loading already. Returns whether a ticket is out.
   */
  private warm(run: LiveRun, model: string): boolean {
    if (run.warm.has(model)) return true;
    const pool = this.options.generators()?.api?.pool;
    if (!pool || !pool.hasGenerator(model) || pool.unhealthyReason(model) || pool.freeSlots(model) > 0 || pool.loadingReplica(model)) return false;
    try {
      const ticket = pool.queue.acquire({ requestId: `warm_${run.row.id}_${randomId(6)}`, modelId: model, subject: run.row.owner, cls: 'batch', maxConcurrent: 0, route: 'recipe:warm' });
      run.warm.set(model, ticket);
      const forget = (): void => {
        if (run.warm.get(model) === ticket) run.warm.delete(model);
      };
      ticket.ready.then((lease) => lease.release(), () => undefined).finally(forget);
      this.later(run, WARM_GIVE_UP_MS, () => ticket.cancel('the step it was for did not start in time'));
      return true;
    } catch {
      return false;
    }
  }

  private fail(step: RecipeRunStep, error: unknown): void {
    Object.assign(step, { state: 'failed', error: toApiError(error).message.slice(0, 600), waiting_reason: null, finished_at: nowS() });
  }

  private async startStep(run: LiveRun, doc: RecipeStep, step: RecipeRunStep): Promise<void> {
    const row = run.row;
    let principal: Principal;
    try {
      principal = principalFor(this.ctx, row);
    } catch (error) {
      this.fail(step, error);
      this.save(run);
      return;
    }
    const filled = fillRecipeSettings(doc.settings, this.scope(run), row.doc.blanks);
    // The step's own warm-up ticket has done its work (or not): the real job takes over.
    const model = this.modelOf(doc);
    if (model) run.warm.get(model)?.cancel('the step is starting');
    try {
      if (doc.kind === 'llm') {
        Object.assign(step, { state: 'running', started_at: nowS(), waiting_reason: null, error: null });
        this.save(run);
        step.fields = await this.write(run, principal, doc, filled);
        Object.assign(step, { state: 'done', finished_at: nowS() });
      } else if (doc.kind === 'assemble') {
        Object.assign(step, { state: 'running', started_at: nowS(), waiting_reason: null, error: null });
        step.collection_id = this.assemble(run, principal, filled);
        Object.assign(step, { state: 'done', finished_at: nowS() });
      } else {
        const records = await this.createJobs(run, principal, doc, filled);
        const { jobs } = this.parts();
        for (const record of records) {
          this.byJob.set(record.id, { run: row.id, step: step.id });
          jobs.patchMeta(record, { recipe: { run: row.id, step: step.id, name: row.doc.name }, ...run.meta });
        }
        Object.assign(step, { state: 'running', job_ids: records.map((r) => r.id), started_at: nowS(), waiting_reason: null, error: null });
        this.save(run);
        // A job that ended before it was noted here (a prepared result, a refusal by the worker at once).
        if (records.every((r) => TERMINAL.has(jobs.get(r.id)?.state ?? 'failed'))) this.jobEnded(row.id, step.id);
        return;
      }
    } catch (error) {
      if (run.abort.signal.aborted || this.live.get(row.id) !== run) return;
      const failure = toApiError(error);
      // A full queue (or a server that is restarting its worker) is waited for; everything else stops the step.
      if (failure.code === 'rate_limited' || (failure.code === 'model_unavailable' && failure.retryAfterS !== null)) {
        Object.assign(step, { state: 'waiting', waiting_reason: `${failure.message} · trying again shortly` });
        this.save(run);
        run.backoff.add(step.id);
        this.later(run, this.options.retryMs ?? RETRY_MS, () => {
          run.backoff.delete(step.id);
          this.advance(run);
        });
        return;
      }
      this.fail(step, error);
    }
    this.save(run);
  }

  /** Every job of a step reached its end: settle the step. */
  private jobEnded(runId: string, stepId: string): void {
    const run = this.live.get(runId);
    const jobs = this.options.generators()?.jobs;
    const step = run?.row.steps.find((s) => s.id === stepId);
    if (!run || !jobs || !step || step.state !== 'running' || step.job_ids.length === 0) return;
    const records = step.job_ids.map((id) => jobs.get(id));
    if (records.some((record) => record && !TERMINAL.has(record.state))) return;
    for (const id of step.job_ids) this.byJob.delete(id);
    const good = records.filter((record): record is JobRecord => record?.state === 'succeeded');
    const doc = run.row.doc.steps.find((s) => s.id === stepId);
    if (good.length === 0) {
      const first = records.find((record) => record?.error);
      const cancelled = records.some((record) => record?.state === 'cancelled');
      Object.assign(step, { state: 'failed', error: first?.error?.message ?? (cancelled ? 'its job was cancelled' : records.every((r) => !r) ? 'its job was deleted' : 'its job failed'), finished_at: nowS() });
    } else if (doc?.pick && good.length > 1 && !RECIPE_UNATTENDED.includes(run.row.trigger) && run.row.trigger !== 'channel' && run.row.trigger !== 'agent') {
      Object.assign(step, { state: 'awaiting_pick', result: null, waiting_reason: 'choose the one to carry on with' });
    } else {
      Object.assign(step, { state: 'done', result: (good[0] as JobRecord).id, finished_at: nowS() });
    }
    this.save(run);
    this.advance(run);
  }

  /** A `{{steps.<id>.result}}` setting as the finished job it names. */
  private source(run: LiveRun, principal: Principal, value: unknown, kinds: JobKind[], what: string): JobRecord {
    const ref = recipeResultRef(value);
    const id = ref ? run.row.steps.find((s) => s.id === ref)?.result : null;
    if (!id) throw unprocessable(`${what} needs the result of an earlier step`);
    const record = this.parts().api.job(principal, id, undefined, 'The result this step uses was deleted');
    if (!kinds.includes(record.kind)) throw unprocessable(`${what} cannot use a ${record.kind === '3d' ? '3D model' : record.kind} as its input`);
    if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'The result this step uses is not ready');
    return record;
  }

  private async createJobs(run: LiveRun, principal: Principal, doc: RecipeStep, filled: Record<string, unknown>): Promise<JobRecord[]> {
    const { api, jobs } = this.parts();
    const kind = doc.kind as Exclude<RecipeStepKind, 'llm' | 'assemble'>;
    if (!principalAllows(principal, JOB_SCOPE[kind])) throw new ApiError(403, 'scope_denied', `This step needs the ${JOB_SCOPE[kind]} scope, which the credential of this run does not have`);
    const caller: Caller = { principal, cls: run.row.priority };
    const body: Record<string, unknown> = { ...filled };
    if (typeof body.name === 'string') body.name = body.name.replace(/\s+/g, ' ').trim().slice(0, 80) || undefined;
    const clip = (key: string, max: number): void => {
      if (typeof body[key] === 'string') body[key] = (body[key] as string).slice(0, max);
    };
    switch (kind) {
      case 'image': {
        clip('prompt', 8000);
        // A recipe that names no seed gets a new picture every run.
        if (body.seed === undefined) body.seed = null;
        if (Array.isArray(body.references)) {
          body.reference_image_ids = body.references.map((ref) => this.source(run, principal, ref, ['image', 'cutout'], 'A reference picture').id);
          delete body.references;
        }
        return api.gen.images(caller, body);
      }
      case 'cutout': {
        const record = this.source(run, principal, body.image, ['image', 'cutout'], 'Cut out');
        return [api.gen.cutout(caller, { record })];
      }
      case '3d': {
        const record = this.source(run, principal, body.image, ['image', 'cutout'], '3D');
        const file = jobs.file(record, 'image.png');
        if (!file) throw new ApiError(409, 'conflict', 'The picture this step uses has no file any more');
        delete body.image;
        const made = await api.gen.assets(caller, body, [file]);
        for (const job of made) jobs.patchMeta(job, { parent_id: record.id });
        return made;
      }
      case 'sound':
        clip('prompt', 600);
        return api.gen.sounds(caller, body);
      case 'music': {
        clip('prompt', 1000);
        const variations = typeof body.variations === 'number' && Number.isInteger(body.variations) ? Math.max(1, Math.min(body.variations, 4)) : 1;
        const songs = api.gen.music(caller, body, { engine: api.config().music_engine, variations });
        api.covers?.afterSongs(caller, songs, body);
        return songs;
      }
      case 'video': {
        clip('prompt', 2000);
        let parent: string | null = null;
        if (body.image !== undefined && body.image !== null) {
          const record = this.source(run, principal, body.image, ['image', 'cutout'], 'Film');
          const file = jobs.file(record, 'image.png');
          if (!file) throw new ApiError(409, 'conflict', 'The picture this step uses has no file any more');
          const bytes = readFileSync(file);
          if (bytes.length > 12 * MIB) throw unprocessable('The picture this step starts from is larger than 12 MB');
          body.image = bytes.toString('base64');
          parent = record.id;
        }
        const made = api.gen.videos(caller, body);
        if (parent) for (const job of made) jobs.patchMeta(job, { parent_id: parent });
        return made;
      }
      case 'speech': {
        if (typeof body.input === 'string') body.input = body.input.slice(0, 4096);
        const voice = api.voices?.resolve(principal, body.voice) ?? null;
        const config = api.config();
        return [api.gen.speech(caller, { response_format: 'wav', ...body }, config.voice_model, api.voiceCompanion(), voice, { engineModels: config.voice_engines, splitHelpers: config.voice_split_helpers })];
      }
    }
  }

  /** An `llm` step: the fields it was asked for, through the gateway with a JSON schema, as the run's owner. */
  private async write(run: LiveRun, principal: Principal, doc: RecipeStep, filled: Record<string, unknown>): Promise<Record<string, string>> {
    const fields = llmFields(doc);
    const names = Object.keys(fields);
    const admission = this.ctx.llm.admit(principal, typeof filled.model === 'string' && filled.model ? filled.model : undefined, run.row.priority);
    const schema = { type: 'object', properties: Object.fromEntries(names.map((name) => [name, { type: 'string', description: fields[name] }])), required: names, additionalProperties: false };
    const system = [
      'You write short pieces of text for a media pipeline (picture prompts, lines to speak, music styles).',
      'Answer with one JSON object and nothing else. Its fields, all strings:',
      ...names.map((name) => `- ${name}: ${fields[name] || 'text'}`),
    ].join('\n');
    const result = await this.ctx.llm.runJson({
      admission,
      requestId: `req_rcp${randomId(17)}`,
      route: '/v1/recipes',
      kind: 'chat',
      body: {
        model: admission.model.id,
        messages: [{ role: 'system', content: system }, { role: 'user', content: String(filled.instruction ?? '') }],
        max_tokens: 900,
        temperature: typeof filled.temperature === 'number' ? Math.max(0, Math.min(filled.temperature, 1.5)) : 0.8,
        response_format: { type: 'json_schema', json_schema: { name: 'recipe_fields', strict: true, schema } },
        chat_template_kwargs: { enable_thinking: false },
      },
      clientIp: null,
      signal: AbortSignal.any([run.abort.signal, AbortSignal.timeout(180_000)]),
    });
    const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    const text = typeof content === 'string' ? content : '';
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    } catch {
      parsed = null;
    }
    if (!isRecord(parsed)) throw new ApiError(502, 'upstream_error', 'The language model did not answer with the fields it was asked for');
    const out: Record<string, string> = {};
    for (const name of names) {
      const value = parsed[name];
      const written = (typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value)).trim();
      if (!written) throw new ApiError(502, 'upstream_error', `The language model left "${name}" empty`);
      out[name] = written.slice(0, 4000);
    }
    return out;
  }

  /** `assemble`: every result of the run in one library collection (its zip is the library's own bulk download). */
  private assemble(run: LiveRun, principal: Principal, filled: Record<string, unknown>): string | null {
    const { library } = this.parts();
    if (!library) return null;
    const ids = [...new Set(run.row.steps.flatMap((step) => (step.result ? [step.result] : [])))];
    if (ids.length === 0) return null;
    const wanted = (typeof filled.collection === 'string' && filled.collection.trim() ? filled.collection : `${run.row.doc.name}`).replace(/\s+/g, ' ').trim().slice(0, 54);
    const existing = new Set(((library.listCollections(principal).collections as { name: string }[]) ?? []).map((c) => c.name.toLowerCase()));
    let name = wanted;
    for (let n = 2; existing.has(name.toLowerCase()); n += 1) name = `${wanted} (${n})`;
    const made = library.createCollection(principal, { name, color: 'amber', icon: 'sparkles', ids });
    return String(made.id);
  }
}

export type { WorkIdentity };
