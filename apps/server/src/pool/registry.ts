import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapterFilesFor, GpuSupportSchema, llmCanUse, ninferProblems, workerVerdict, type Config, type HardwareState, type PoolModelKind } from '@moonpie/shared';
import { ninferGpus } from './hardware.js';
import { OpGpuSchema, type OpGpu, type PoolConfig, type PoolModelConfig, type WorkerManifest } from './config.js';
import type { ModelSpec } from './types.js';
import { expandWorkerPaths, readWorkerPathsOverlay, resolveWorkerPaths } from './worker-paths.js';

/** Everything needed to start one worker process and talk to it. */
export interface WorkerDef {
  id: string;
  manifest: WorkerManifest;
  manifestPath: string;
  cmd: string;
  args: string[];
  env: Record<string, string>;
  cwd: string | undefined;
  loadTimeoutS: number;
  shutdownGraceS: number;
  /** Keep the process parked in host RAM when it leaves the GPU. */
  park: boolean;
  unloadExits: boolean;
  /** Workers started with this one on the same GPU, sharing its VRAM reservation (avatar -> voice). */
  companions: string[];
  loadOptions: Record<string, unknown>;
  devSpec: Record<string, unknown> | null;
  /** Per-op GPU constraints: `config.pool.models.<id>.ops.<op>.gpu`, else the manifest's `ops.<op>.gpu`. */
  opGpu: Record<string, OpGpu>;
  /** Use the CUDA MPS daemon of its GPU when one runs (`pool.models.<id>.mps`, pool/mps.ts). */
  mps: boolean;
}

/** The per-op GPU constraints of a worker: config wins over the manifest, op by op. A malformed manifest entry is ignored. */
export function opGpuRules(manifest: WorkerManifest, entry: PoolModelConfig | undefined): Record<string, OpGpu> {
  const rules: Record<string, OpGpu> = {};
  for (const [op, def] of Object.entries(manifest.ops ?? {})) {
    if (def.gpu === undefined) continue;
    const parsed = OpGpuSchema.safeParse(def.gpu);
    if (parsed.success) rules[op] = parsed.data;
  }
  // The 3D worker's manifest states the legacy rule in its own words (the legacy 3D studio: a PBR bake may use GPU 3,
  // where OpenJEV stays resident, only while faces x (texture_size / 4096)^2 <= 125000).
  const budget = manifest.scheduler_rules?.gpu3_pbr_budget;
  if (typeof budget === 'number' && budget > 0 && manifest.ops?.bake && !rules.bake) rules.bake = { rules: [{ over: budget, exclude_gpus: [3] }] };
  for (const [op, def] of Object.entries(entry?.ops ?? {})) if (def.gpu) rules[op] = def.gpu;
  return rules;
}

export interface Registry {
  models: Record<string, ModelSpec>;
  workers: Record<string, WorkerDef>;
  /** Ids of models run by the LLM replica manager. */
  llm: Set<string>;
  /** Models that could not be registered, with the reason (shown in the snapshot). */
  problems: { model: string; reason: string }[];
  /** Models left out because no card here can run them (`state/hardware.json`), with the reason. */
  autoDisabled: Record<string, string>;
}

/** `<repo>/workers`, from this file's place in `apps/server/{src,dist}/pool/`. */
export function defaultWorkersDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../../workers');
}

const KINDS: readonly PoolModelKind[] = ['llm', 'image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'train', 'render', 'decisions', 'external'];

/** Read a manifest; with `roots`, its `${MOONPIE_RUNTIME}`-style placeholders are filled in (worker-paths.ts). */
export function loadManifest(file: string, roots?: Record<string, string>): WorkerManifest {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as WorkerManifest;
  const manifest = roots ? expandWorkerPaths(parsed, roots) : parsed;
  if (typeof manifest.id !== 'string' || typeof manifest.entry !== 'string') throw new Error(`${file} is not a worker manifest (no id or entry)`);
  return manifest;
}

export function manifestPathFor(id: string, entry: PoolModelConfig | undefined, workersDir: string): string {
  if (entry?.manifest) return isAbsolute(entry.manifest) ? entry.manifest : join(workersDir, entry.manifest);
  const own = join(workersDir, id, 'manifest.json');
  if (existsSync(own)) return own;
  // `3d-post` lives beside `3d` as `manifest.post.json`.
  const [base, variant] = id.split('-');
  return variant ? join(workersDir, base as string, `manifest.${variant}.json`) : own;
}

/** How the pool would start worker `id` (its manifest with the path roots filled in, command, environment, cwd). */
export function workerDef(id: string, entry: PoolModelConfig | undefined, workersDir: string, roots: Record<string, string>): WorkerDef {
  const manifestPath = manifestPathFor(id, entry, workersDir);
  const manifest = loadManifest(manifestPath, roots);
  const repo = dirname(workersDir);
  const env = manifest.python_env ?? '';
  const expand = (value: string): string => value.replaceAll('${REPO}', repo).replaceAll('${ENV}', env);
  const entryFile = isAbsolute(manifest.entry) ? manifest.entry : join(repo, manifest.entry);
  const spawnEnv: Record<string, string> = {};
  // The roots go to the worker too, so a worker that reads its own manifest (self-check) expands the same paths.
  Object.assign(spawnEnv, roots);
  for (const [name, value] of Object.entries(manifest.spawn?.env ?? {})) spawnEnv[name] = expand(String(value));
  for (const [name, value] of Object.entries(entry?.spawn.env ?? {})) spawnEnv[name] = value;
  const copies = copiesOf(manifest, entry);
  if (manifest.copies && copies > 1) spawnEnv[manifest.copies.env] = String(copies);
  const cwd = entry?.spawn.cwd ?? manifest.spawn?.cwd ?? undefined;
  return {
    id,
    manifest,
    manifestPath,
    cmd: entry?.spawn.cmd ?? join(env, 'bin', 'python'),
    args: [entryFile, ...(manifest.spawn?.args ?? []).map(expand), ...(entry?.spawn.args ?? [])],
    env: spawnEnv,
    cwd: cwd ? expand(cwd) : undefined,
    loadTimeoutS: entry?.load_timeout_s ?? manifest.startup_timeout_s ?? 600,
    shutdownGraceS: manifest.shutdown_grace_s ?? 20,
    park: (entry?.park ?? false) && manifest.supports_park === true && manifest.unload_exits !== true,
    unloadExits: manifest.unload_exits === true,
    companions: (manifest.companions ?? []).filter((companion) => companion.same_gpu === true && companion.required !== false).map((companion) => companion.worker),
    loadOptions: entry?.load_options ?? {},
    devSpec: entry?.dev_spec ?? null,
    opGpu: opGpuRules(manifest, entry),
    mps: entry?.mps === true,
  };
}

export interface RegistryOptions {
  /** GPU indexes that exist. */
  gpus: number[];
  /** LLM models that had demand at least once (with `settings.llm.autostart` off the minimum starts on first use). */
  activated: ReadonlySet<string>;
  /** The data directory, for the default worker path roots. Default: $MOONPIE_HOME, then ~/moonpie-data. */
  home?: string;
  /** Environment the path roots may come from. Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** The GPU scan (`state/hardware.json`); null or absent: every card can run everything (the old behaviour). */
  hardware?: HardwareState | null;
}

/** The manifest path roots of this install: config, environment, `paths.local.json`, defaults (worker-paths.ts). */
export function workerPathRoots(pool: PoolConfig, workersDir: string, options: Pick<RegistryOptions, 'home' | 'env'> = {}): Record<string, string> {
  const env = options.env ?? process.env;
  const home = options.home ?? env.MOONPIE_HOME ?? join(env.HOME ?? '', 'moonpie-data');
  return resolveWorkerPaths({ home, config: pool.paths ?? {}, env, overlay: readWorkerPathsOverlay(workersDir) });
}

/**
 * The model registry: `config.models.llm` + `config.pool.models` (each backed by a worker manifest) +
 * `config.pool.externals`. Rebuilt on every config change; a model that cannot be described is skipped and reported.
 */
export function buildRegistry(config: Config, pool: PoolConfig, options: RegistryOptions): Registry {
  const registry: Registry = { models: {}, workers: {}, llm: new Set(), problems: [], autoDisabled: {} };
  const workersDir = pool.workers_dir ?? defaultWorkersDir();
  let roots: Record<string, string>;
  try {
    roots = workerPathRoots(pool, workersDir, options);
  } catch (error) {
    registry.problems.push({ model: 'pool.paths', reason: error instanceof Error ? error.message : String(error) });
    roots = workerPathRoots(pool, join(workersDir, '.no-overlay'), options);
  }
  const known = (gpu: number): boolean => options.gpus.includes(gpu);
  // Which cards each model may use, from the scan. Without one (or with auto_disable off) every card, as before.
  const scan = options.hardware && options.hardware.gpus.length > 0 && pool.hardware.auto_disable ? options.hardware : null;
  const forced = new Set(pool.hardware.force_enabled);
  const scanned = (gpu: number): boolean => !scan || scan.gpus.some((card) => card.index === gpu);
  const llmCards = (engine: string | undefined): number[] | null => {
    if (!scan) return null;
    if (engine === 'ninfer') return ninferGpus(scan);
    return scan.gpus.filter((card) => llmCanUse(scan.llm_backend, card)).map((card) => card.index);
  };
  const enabledLlm = config.models.llm.filter((model) => model.enabled);
  const defaultId = config.models.default_llm ?? enabledLlm[0]?.id ?? null;

  for (const model of enabledLlm) {
    if (model.type !== 'llama-server') continue;
    // A model entry NInfer cannot run (a GGUF path, no GPU, split mode, ...) is reported, not scheduled (docs/NINFER.md).
    const ninferIssues = ninferProblems(model, adapterFilesFor(config.models.llm, model.id).length);
    if (ninferIssues.length) {
      registry.problems.push({ model: model.id, reason: `cannot run on NInfer: ${ninferIssues.join('; ')}` });
      continue;
    }
    const extra = pool.llm[model.id];
    const cards = forced.has(model.id) ? null : llmCards(model.engine);
    const usable = (gpu: number): boolean => known(gpu) && (cards === null || cards.includes(gpu) || !scanned(gpu));
    const home = model.home.filter(usable);
    const cpuOnly = model.home.length === 0;
    if (!cpuOnly && home.length === 0) {
      if (cards !== null && model.home.some(known)) {
        const reason = model.engine === 'ninfer'
          ? 'NInfer has no build for the cards here'
          : `the installed llama.cpp (${scan?.llm_backend ?? 'unknown'}) cannot use GPU ${model.home.join(', ')}`;
        registry.autoDisabled[model.id] = reason;
        registry.problems.push({ model: model.id, reason: `switched off: ${reason} (Settings → Hardware)` });
        continue;
      }
      registry.problems.push({ model: model.id, reason: `home GPU ${model.home.join(', ')} does not exist on this machine` });
      continue;
    }
    // A split model is one replica over all of its home GPUs (a group, like a worker's GPU pair, never solo).
    const split = !cpuOnly && model.split_gpus && home.length > 1;
    const eligible = cpuOnly ? [] : split ? home : uniq([...home, ...(extra?.eligible ?? options.gpus)]).filter(usable);
    const isDefault = model.id === defaultId;
    registry.llm.add(model.id);
    registry.models[model.id] = {
      id: model.id,
      kind: 'llm',
      home,
      eligible,
      vramMb: model.vram_mb,
      vramByGpu: {},
      hostRamMb: model.host_ram_mb,
      // llama.cpp's host prompt cache, or NInfer's pinned host context cache (docs/NINFER.md).
      hostRamGrowMb: model.engine === 'ninfer' ? (model.ninfer?.host_cache_mb ?? 0) : (model.cache_ram_mb ?? 0),
      gpusPerReplica: cpuOnly ? 0 : split ? 2 : 1,
      pairs: split ? [home] : [],
      soloAfterS: -1,
      // The default model keeps its minimum; any other LLM is loaded on demand and leaves after its idle TTL.
      minReplicas: isDefault && (config.settings.llm.autostart || options.activated.has(model.id)) ? model.min_replicas : 0,
      maxReplicas: cpuOnly || split ? 1 : Math.max(1, Math.min(model.max_replicas, eligible.length)),
      idleTtlS: model.idle_ttl_s,
      priority: extra?.priority ?? 60 + model.priority,
      capacity: model.parallel,
      external: false,
      ...(split ? { exclusive: true } : {}),
      ...(model.return_idle_s !== undefined ? { returnIdleS: model.return_idle_s } : {}),
    };
  }

  if (pool.enabled) {
    for (const [id, entry] of Object.entries(pool.models)) {
      if (!entry.enabled) continue;
      if (registry.models[id]) {
        registry.problems.push({ model: id, reason: 'a generator model has the same id as an LLM model' });
        continue;
      }
      let def: WorkerDef;
      try {
        def = workerDef(id, entry, workersDir, roots);
        for (const companion of def.companions) registry.workers[companion] ??= workerDef(companion, pool.models[companion], workersDir, roots);
      } catch (error) {
        registry.problems.push({ model: id, reason: `worker manifest: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
      const manifest = def.manifest;
      // What the worker needs from its card (`gpu_support` in its manifest) against the scan.
      let cardOk = (_gpu: number): boolean => true;
      if (scan && !forced.has(id) && (entry.gpus_per_replica ?? manifest.gpus_per_replica ?? 1) > 0) {
        const support = GpuSupportSchema.safeParse(manifest.gpu_support ?? {});
        const verdict = workerVerdict(support.success ? support.data : GpuSupportSchema.parse({}), scan.gpus);
        if (!verdict.ok) {
          registry.autoDisabled[id] = verdict.reason;
          registry.problems.push({ model: id, reason: `switched off: ${verdict.reason} (Settings → Hardware)` });
          continue;
        }
        cardOk = (gpu) => verdict.gpus.includes(gpu) || !scanned(gpu);
      }
      const perReplica = (entry.gpus_per_replica ?? Math.min(2, Math.max(0, manifest.gpus_per_replica ?? 1))) as 0 | 1 | 2;
      // A manifest's home GPU is a real home only for a model that stays loaded (no idle TTL). On-demand models
      // (video, avatar, voice) have none, as in the legacy pool: they borrow, and their "home" is the first choice.
      const resident = perReplica === 1 && typeof manifest.home_gpu_default === 'number' && (manifest.idle_ttl_s ?? null) === null;
      const home = (entry.home ?? (resident ? [manifest.home_gpu_default as number] : [])).filter((gpu) => known(gpu) && cardOk(gpu));
      const firstChoice = !resident && perReplica === 1 && typeof manifest.home_gpu_default === 'number' ? [manifest.home_gpu_default] : [];
      const eligible = perReplica === 0 ? [] : uniq([...home, ...(entry.eligible ?? [...firstChoice, ...(manifest.eligible_gpus_default ?? options.gpus)])]).filter((gpu) => known(gpu) && cardOk(gpu));
      if (perReplica > 0 && eligible.length === 0) {
        registry.problems.push({ model: id, reason: 'none of its eligible GPUs exists on this machine' });
        continue;
      }
      const kind = (entry.kind ?? (KINDS.includes(manifest.kind as PoolModelKind) ? manifest.kind : 'image')) as PoolModelKind;
      const pairs = (entry.pairs ?? (perReplica === 2 && eligible.length >= 2 ? [[eligible[0], eligible[1]] as [number, number]] : [])).filter((pair) => pair.every(known));
      // Four GPUs at once, for a worker that can (video): the listed groups, else the first four eligible GPUs.
      const canQuad = perReplica === 2 && (manifest.gpus_per_replica_max ?? perReplica) >= 4;
      const quads = (canQuad ? (entry.quads ?? (eligible.length >= 4 ? [eligible.slice(0, 4)] : [])) : [])
        .filter((group) => group.every(known) && new Set(group).size === group.length);
      const byGpu: Record<number, number> = {};
      for (const [gpu, value] of Object.entries(entry.vram_mb_by_gpu ?? manifest.vram_mb_by_gpu ?? {})) byGpu[Number(gpu)] = value;
      const extraCopies = copiesOf(manifest, entry) - 1;
      registry.workers[id] = def;
      registry.models[id] = {
        id,
        kind,
        home,
        eligible,
        vramMb: entry.vram_mb ?? (manifest.vram_mb ?? 0) + extraCopies * (manifest.copies?.vram_mb_each ?? 0),
        vramByGpu: byGpu,
        hostRamMb: entry.host_ram_mb ?? (manifest.host_ram_mb ?? 0) + extraCopies * (manifest.copies?.host_ram_mb_each ?? 0),
        gpusPerReplica: perReplica,
        pairs,
        soloAfterS: entry.solo_after_s ?? ((manifest.gpus_per_replica_min ?? perReplica) < perReplica ? 180 : -1),
        ...(quads.length ? { quads, quadWhen: entry.quad_when ?? 'free' } : {}),
        minReplicas: entry.min_replicas ?? manifest.min_replicas_default ?? 0,
        maxReplicas: perReplica === 0 ? 1 : Math.max(1, Math.min(entry.max_replicas ?? manifest.max_replicas ?? 1, perReplica === 2 ? 1 : eligible.length)),
        idleTtlS: entry.idle_ttl_s ?? manifest.idle_ttl_s ?? 0,
        // Manifests carry the legacy MODEL_PRIORITY, where lower wins.
        priority: entry.priority ?? 100 - 10 * (manifest.priority ?? 5),
        // Fewer slots than copies would leave copies idle, so copies raise an explicit capacity too.
        capacity: Math.max(entry.capacity ?? manifest.pool_capacity ?? manifest.capacity ?? 1, 1 + extraCopies),
        external: false,
        placement: entry.placement ?? manifest.placement_default ?? 'order',
        ...(entry.return_idle_s !== undefined ? { returnIdleS: entry.return_idle_s } : {}),
        ...(entry.warm_start ? { warmStart: true } : {}),
      };
    }
  }

  for (const external of pool.externals) {
    if (!known(external.gpu) || registry.models[external.id]) continue;
    registry.models[external.id] = {
      id: external.id,
      kind: 'external',
      home: [external.gpu],
      eligible: [external.gpu],
      vramMb: external.vram_mb,
      vramByGpu: {},
      hostRamMb: 0,
      gpusPerReplica: 1,
      pairs: [],
      soloAfterS: -1,
      minReplicas: 0,
      maxReplicas: 1,
      idleTtlS: 0,
      priority: 1000,
      capacity: 0,
      external: true,
    };
  }
  return registry;
}

function uniq(list: number[]): number[] {
  return [...new Set(list)];
}

/** Copies of the model one replica runs: `pool.models.<id>.copies`, for a worker whose manifest declares `copies`, capped at its `max`. */
export function copiesOf(manifest: WorkerManifest, entry: PoolModelConfig | undefined): number {
  if (!manifest.copies || !entry?.copies) return 1;
  return Math.max(1, Math.min(entry.copies, manifest.copies.max));
}
