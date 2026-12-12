import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { GpuSupportSchema, llmCanUse, NINFER_FLAVORS, workerVerdict, type GpuSupport } from '@moonpie/shared';
import type { Machine } from './hardware.js';
import { expandHome, fill, globSimple, repoRoot } from './util.js';
import { existingInstallRoots, expandWorkerPaths, installerRoots } from './worker-paths.js';

/**
 * The model catalogue (`installer/catalog/*.json`). The files are data: adding a model is a JSON entry, no code.
 * `installer/README.md` documents every field. Generator entries name a worker; sizes, VRAM, RAM, the pinned
 * download list and the environment notes come from that worker's `manifest.json`, so they cannot drift.
 */

const LicenseSchema = z.object({
  name: z.string(),
  /** `yes`, `restricted` (conditions apply), `check` (read the licence of a dependency first) or `no`. */
  commercial_use: z.enum(['yes', 'restricted', 'check', 'no']),
  note: z.string().default(''),
});

const HfFileSchema = z.object({
  repo: z.string(),
  revision: z.string().nullable().default(null),
  path: z.string(),
  size_bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().default(null),
});
export type HfFile = z.infer<typeof HfFileSchema>;

const ChoiceSchema = z.enum(['install', 'skip']);

const LlmEntrySchema = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  license: LicenseSchema,
  default_choice: ChoiceSchema,
  llm: z.object({
    aliases: z.array(z.string()).default([]),
    default: z.boolean().default(false),
    ctx_train: z.number().int().default(32768),
    /** Estimated VRAM for 1000 tokens of context (KV cache). An estimate: the wizard says so. */
    vram_per_1k_ctx_mb: z.number().default(80),
    vram_overhead_mb: z.number().default(1200),
    extra_args: z.array(z.string()).default([]),
    /**
     * Split mode for a mixture-of-experts model (docs/OFFLOAD.md): copied to the model's `offload` setting. The wizard
     * then plans `split_vram_mb` of VRAM for the weights instead of the whole file; the rest goes to RAM or the disk.
     */
    offload: z.record(z.string(), z.unknown()).optional(),
    split_vram_mb: z.number().int().positive().optional(),
    /**
     * `ninfer`: the model runs on NInfer (docs/NINFER.md) from a `.ninfer` artifact, on a whole card of a kind one of
     * `ninfer_flavors` builds for (packages/shared/src/gpu-support.ts). Offered only on such a machine.
     */
    engine: z.enum(['llama.cpp', 'ninfer']).default('llama.cpp'),
    ninfer_flavors: z.array(z.enum(['volta', 'ampere', 'blackwell'])).default([]),
    /** The model's `ninfer` settings. */
    ninfer: z.record(z.string(), z.unknown()).optional(),
    /** NInfer: chats at once and the most context one chat may use. */
    parallel: z.number().int().min(1).optional(),
    ctx_per_slot: z.number().int().min(1024).optional(),
    /** NInfer: host RAM the pool reserves (the n-gram table plus any context kept in RAM). Unset: 12 GiB. */
    host_ram_mb: z.number().int().min(0).optional(),
    /** Copied to the model's `upstream_idle_timeout_s`: a long-context entry is silent while it reads a long prompt. */
    upstream_idle_timeout_s: z.number().int().min(5).optional(),
  }),
  variants: z.array(z.object({
    id: z.string(), label: z.string(), recommended: z.boolean().default(false), min_gpu_vram_mb: z.number().int(), file: HfFileSchema,
    /** The other parts of a split GGUF (`-00002-of-00002.gguf`, ...), downloaded beside `file`. */
    parts: z.array(HfFileSchema).default([]),
  })).min(1),
  extras: z.array(z.object({ id: z.enum(['mmproj', 'mtp']), title: z.string(), summary: z.string(), default_choice: ChoiceSchema, vram_mb: z.number().int().default(0), file: HfFileSchema })).default([]),
  detect: z.array(z.object({ variant: z.string().optional(), extra: z.string().optional(), paths: z.array(z.string()) })).default([]),
});
export type LlmEntry = z.infer<typeof LlmEntrySchema>;

const EnvSchema = z.object({
  name: z.string(),
  tool: z.enum(['uv', 'micromamba']),
  python: z.string(),
  requirements: z.array(z.string()).default([]),
  environment_yml: z.string().optional(),
  torch_index: z.string().optional(),
  extra_envs: z.array(z.object({ name: z.string(), tool: z.enum(['uv', 'micromamba']), python: z.string(), requirements: z.array(z.string()).default([]), environment_yml: z.string().optional() })).default([]),
  sources: z.array(z.object({ name: z.string(), git: z.string(), dest: z.string(), commit: z.string().nullable().default(null), editable: z.string().optional(), note: z.string().default('') })).default([]),
  special: z.array(z.string()).default([]),
});
export type EnvRecipe = z.infer<typeof EnvSchema>;

const GeneratorEntrySchema = z.object({
  id: z.string(),
  worker: z.string(),
  /**
   * The pool model id the worker is registered as, when it is not the worker's own name: `image-sdcpp` serves as
   * `image`, so every image route uses it. Default: `worker`.
   */
  pool_id: z.string().optional(),
  /** Another engine for the same job (`image-vulkan` for `image`): the two are never installed together. */
  alternative_of: z.string().optional(),
  group: z.enum(['image', '3d', 'sound', 'video', 'avatar']),
  title: z.string(),
  summary: z.string(),
  license: LicenseSchema,
  default_choice: ChoiceSchema,
  /** Smallest GPU the model runs on. The manifest's `vram_mb` is the comfortable figure. */
  min_gpu_vram_mb: z.number().int(),
  min_host_ram_mb: z.number().int().optional(),
  gpus: z.union([z.literal(1), z.literal(2)]).default(1),
  gated_repos: z.array(z.string()).default([]),
  optional_downloads: z.array(z.string()).default([]),
  also_needs: z.array(z.string()).default([]),
  /**
   * Pool models that come with this one and are never chosen on their own (the 3D worker's CPU companion `3d-post`:
   * exports, previews, parts). Registered whenever this model is; their host RAM is added to this model's.
   */
  includes: z.array(z.object({ id: z.string(), manifest: z.string(), summary: z.string().default('') })).default([]),
  env: EnvSchema,
  env_set: z.record(z.string(), z.string()).default({}),
  env_set_unless_gpu_name: z.object({ match: z.string(), set: z.record(z.string(), z.string()) }).optional(),
  path_env: z.record(z.string(), z.string()).default({}),
  built_artifacts: z.array(z.object({ name: z.string(), paths: z.array(z.string()), expect: z.number().int().default(1) })).default([]),
  detect_env: z.array(z.string()).default([]),
  detect_tools: z.array(z.object({ name: z.string(), paths: z.array(z.string()) })).default([]),
});
export type GeneratorEntry = z.infer<typeof GeneratorEntrySchema>;

const LlmFileSchema = z.object({ schema: z.literal(1), kind: z.literal('llm'), models: z.array(LlmEntrySchema) });
const GeneratorsFileSchema = z.object({
  schema: z.literal(1),
  kind: z.literal('generators'),
  /** Path prefixes the worker manifests were written with; the installer rewrites them for other machines. */
  legacy_root: z.string(),
  legacy_hf_home: z.string(),
  models: z.array(GeneratorEntrySchema),
});

/** The part of a worker `manifest.json` the installer reads. */
export interface ManifestDownload {
  repo: string;
  files?: string[];
  revision?: string | null;
  size_bytes?: number | null;
  sha256?: Record<string, string>;
  dest?: string;
  note?: string;
}
export interface WorkerManifestLite {
  id: string;
  kind: string;
  title?: string;
  license?: string;
  python_env?: string;
  python_version?: string;
  vram_mb?: number;
  vram_mb_by_gpu?: Record<string, number> | null;
  host_ram_mb?: number;
  gpus_per_replica?: number;
  idle_ttl_s?: number | null;
  startup_timeout_s?: number;
  spawn?: { cwd?: string | null; env?: Record<string, string>; args?: string[] };
  model_paths?: (string | { path: string; required?: boolean; note?: string })[];
  downloads?: ManifestDownload[];
  installer_notes?: string[];
  companions?: { worker: string }[];
  gpu_support?: unknown;
}

export interface GeneratorModel extends GeneratorEntry {
  manifest: WorkerManifestLite;
  vram_mb: number;
  host_ram_mb: number;
  /** Bytes of the required downloads (optional ones excluded). */
  download_bytes: number;
  optional_bytes: number;
  /** True when the worker has an idle TTL: it never owns a home GPU and always borrows. */
  borrows: boolean;
  /** What its engine needs from a GPU (manifest `gpu_support`; packages/shared/src/gpu-support.ts). */
  gpu_support: GpuSupport;
}

export interface Catalog {
  llm: LlmEntry[];
  generators: GeneratorModel[];
  /**
   * The prefixes the (expanded) manifests use for worker environments and the Hugging Face cache. The placeholders
   * `${MOONPIE_RUNTIME}` / `${MOONPIE_HF_HOME}` on a fresh machine; the existing install's directories when one is
   * known (worker-paths.ts), so the wizard can offer to reuse them.
   */
  legacy_root: string;
  legacy_hf_home: string;
  /** True when legacy_root is a real directory of an existing install rather than a placeholder. */
  existing_install: boolean;
  /** Values the manifests were expanded with (worker-paths.ts); use them for any other manifest file read later. */
  roots: Record<string, string>;
  workers_dir: string;
}

export function loadCatalog(options: { catalogDir?: string; workersDir?: string; existing?: Record<string, string> } = {}): Catalog {
  const catalogDir = options.catalogDir ?? join(repoRoot(), 'installer', 'catalog');
  const workersDir = options.workersDir ?? join(repoRoot(), 'workers');
  const llm = LlmFileSchema.parse(JSON.parse(readFileSync(join(catalogDir, 'llm.json'), 'utf8')));
  const generators = GeneratorsFileSchema.parse(JSON.parse(readFileSync(join(catalogDir, 'generators.json'), 'utf8')));
  const existing = options.existing ?? existingInstallRoots(workersDir);
  const roots = installerRoots(existing);
  const legacyRoot = existing.MOONPIE_RUNTIME ? expandHome(existing.MOONPIE_RUNTIME).replace(/(.)\/+$/, '$1') : generators.legacy_root;
  const legacyHf = existing.MOONPIE_HF_HOME ? expandHome(existing.MOONPIE_HF_HOME).replace(/(.)\/+$/, '$1') : generators.legacy_hf_home;
  const models: GeneratorModel[] = generators.models.map((entry) => {
    const manifestFile = join(workersDir, entry.worker, 'manifest.json');
    if (!existsSync(manifestFile)) throw new Error(`catalogue entry "${entry.id}" names worker "${entry.worker}", but ${manifestFile} does not exist`);
    const manifest = expandWorkerPaths(JSON.parse(readFileSync(manifestFile, 'utf8')) as WorkerManifestLite, roots);
    let required = 0;
    let optional = 0;
    for (const download of manifest.downloads ?? []) {
      if (download.repo.startsWith('git:')) continue;
      const bytes = download.size_bytes ?? 0;
      if (isOptionalDownload(entry, download)) optional += bytes;
      else required += bytes;
    }
    let includedRam = 0;
    for (const extra of entry.includes) {
      const file = join(workersDir, entry.worker, extra.manifest);
      if (!existsSync(file)) throw new Error(`catalogue entry "${entry.id}" includes "${extra.id}", but ${file} does not exist`);
      includedRam += (JSON.parse(readFileSync(file, 'utf8')) as WorkerManifestLite).host_ram_mb ?? 0;
    }
    return {
      ...entry,
      manifest,
      vram_mb: manifest.vram_mb ?? entry.min_gpu_vram_mb,
      host_ram_mb: Math.max(manifest.host_ram_mb ?? 0, entry.min_host_ram_mb ?? 0) + includedRam,
      download_bytes: required,
      optional_bytes: optional,
      borrows: typeof manifest.idle_ttl_s === 'number' && manifest.idle_ttl_s > 0,
      gpu_support: GpuSupportSchema.parse(manifest.gpu_support ?? {}),
    };
  });
  return { llm: llm.models, generators: models, legacy_root: legacyRoot, legacy_hf_home: legacyHf, existing_install: Boolean(existing.MOONPIE_RUNTIME), roots, workers_dir: workersDir };
}

export function isOptionalDownload(entry: GeneratorEntry, download: ManifestDownload): boolean {
  if (entry.optional_downloads.includes(download.repo)) return true;
  return /^optional\b/i.test(download.note ?? '') || /\bOptional:/i.test(download.note ?? '');
}

/** `no-support`: no card here can run its engine (an AMD card for a CUDA-only worker). */
export type Fit = 'fits' | 'tight' | 'no-gpu' | 'too-small' | 'low-ram' | 'no-support';

export interface FitResult {
  fit: Fit;
  /** One plain sentence for the wizard. */
  reason: string;
  /** GPUs (indices) large enough for the model. */
  gpus: number[];
}

/** Does a generator model fit this machine? */
export function fitGenerator(model: Pick<GeneratorModel, 'title' | 'min_gpu_vram_mb' | 'vram_mb' | 'host_ram_mb' | 'gpus'> & { gpu_support?: GpuSupport }, whole: Pick<Machine, 'gpus' | 'ram_mb'> & { detected?: Machine['detected'] }): FitResult {
  if (whole.gpus.length === 0) return { fit: 'no-gpu', reason: 'needs a GPU; none was found', gpus: [] };
  // Cards its engine can use at all (only known after a real scan; a synthetic machine has none listed).
  let machine = whole;
  if (whole.detected?.length) {
    const verdict = workerVerdict(model.gpu_support, whole.detected);
    if (!verdict.ok) return { fit: 'no-support', reason: verdict.reason, gpus: [] };
    machine = { ...whole, gpus: whole.gpus.filter((gpu) => verdict.gpus.includes(gpu.index)) };
  }
  const able = machine.gpus.filter((gpu) => gpu.vram_mb >= model.min_gpu_vram_mb).map((gpu) => gpu.index);
  const biggest = Math.max(...machine.gpus.map((gpu) => gpu.vram_mb));
  if (able.length === 0) return { fit: 'too-small', reason: `needs a GPU with ${gb(model.min_gpu_vram_mb)} of VRAM; the largest here has ${gb(biggest)}`, gpus: [] };
  const lowRam = model.host_ram_mb > 0 && machine.ram_mb < model.host_ram_mb + 4096;
  if (model.gpus === 2 && able.length < 2) {
    const solo = machine.gpus.some((gpu) => gpu.vram_mb >= model.vram_mb);
    if (!solo) return { fit: 'too-small', reason: `needs two GPUs with ${gb(model.min_gpu_vram_mb)} each, or one with ${gb(model.vram_mb)}`, gpus: able };
    if (!lowRam) return { fit: 'tight', reason: 'runs on one GPU here (slower than on a pair)', gpus: able };
  }
  if (lowRam) return { fit: 'low-ram', reason: `needs about ${gb(model.host_ram_mb)} of free RAM; this machine has ${gb(machine.ram_mb)} in total`, gpus: able };
  const comfortable = machine.gpus.some((gpu) => gpu.vram_mb >= model.vram_mb);
  if (!comfortable) return { fit: 'tight', reason: `fits, with less headroom than the ${gb(model.vram_mb)} it was tuned for`, gpus: able };
  return { fit: 'fits', reason: able.length === machine.gpus.length ? 'fits on every GPU' : `fits on GPU ${able.join(', ')}`, gpus: able };
}

/** Largest variant of an LLM that fits a GPU of this size; null when even the smallest does not. */
export function pickVariant(entry: LlmEntry, gpuVramMb: number): LlmEntry['variants'][number] | null {
  const bySize = [...entry.variants].sort((a, b) => b.file.size_bytes - a.file.size_bytes);
  const recommended = bySize.find((variant) => variant.recommended && variant.min_gpu_vram_mb <= gpuVramMb);
  return recommended ?? bySize.find((variant) => variant.min_gpu_vram_mb <= gpuVramMb) ?? null;
}

export function fitLlm(entry: LlmEntry, whole: Pick<Machine, 'gpus' | 'ram_mb'> & Partial<Pick<Machine, 'detected' | 'llama_build'>>): FitResult & { variant: string | null } {
  if (entry.llm.engine === 'ninfer') return fitNinferLlm(entry, whole);
  const machine = { ...whole, gpus: llmGpus(whole) };
  const smallest = [...entry.variants].sort((a, b) => a.file.size_bytes - b.file.size_bytes)[0];
  if (!smallest) return { fit: 'too-small', reason: 'no variant in the catalogue', gpus: [], variant: null };
  if (machine.gpus.length === 0) {
    const ramNeed = Math.ceil(smallest.file.size_bytes / 1048576) + 4096;
    if (machine.ram_mb >= ramNeed) return { fit: 'tight', reason: `no GPU: it would run on the CPU with the ${smallest.id} file, a few tokens per second at best`, gpus: [], variant: smallest.id };
    return { fit: 'no-gpu', reason: 'no GPU, and not enough RAM to run it on the CPU', gpus: [], variant: null };
  }
  const biggest = Math.max(...machine.gpus.map((gpu) => gpu.vram_mb));
  const variant = pickVariant(entry, biggest);
  if (!variant) return { fit: 'too-small', reason: `the smallest file needs ${gb(smallest.min_gpu_vram_mb)} of VRAM; the largest GPU here has ${gb(biggest)}`, gpus: [], variant: null };
  const able = machine.gpus.filter((gpu) => gpu.vram_mb >= variant.min_gpu_vram_mb).map((gpu) => gpu.index);
  if (!variant.recommended) return { fit: 'tight', reason: `fits with the smaller ${variant.id} file (lower quality than the recommended one)`, gpus: able, variant: variant.id };
  return { fit: 'fits', reason: `fits with the recommended ${variant.id} file`, gpus: able, variant: variant.id };
}

const gb = (mb: number): string => `${Math.round(mb / 1024)} GB`;

/** An NInfer model: only on the cards a NInfer build has kernels for, one whole card per replica. */
function fitNinferLlm(entry: LlmEntry, machine: Pick<Machine, 'gpus' | 'ram_mb'> & Partial<Pick<Machine, 'ninfer'>>): FitResult & { variant: string | null } {
  const variant = entry.variants[0]!;
  const ninfer = machine.ninfer ?? null;
  if (!ninfer || !entry.llm.ninfer_flavors.includes(ninfer.flavor.id)) {
    return { fit: 'no-support', reason: `needs a card NInfer builds for this model: ${entry.llm.ninfer_flavors.map((id) => NINFER_FLAVORS[id].title).join(', ')}`, gpus: [], variant: null };
  }
  const able = machine.gpus.filter((gpu) => ninfer.gpus.includes(gpu.index) && gpu.vram_mb >= variant.min_gpu_vram_mb).map((gpu) => gpu.index);
  if (able.length === 0) return { fit: 'too-small', reason: `needs a card with ${gb(variant.min_gpu_vram_mb)} to itself`, gpus: [], variant: null };
  return { fit: 'fits', reason: `${ninfer.flavor.title} on GPU ${able.join(', ')}: about 1.7 times as fast as llama.cpp, several chats in one batch`, gpus: able, variant: variant.id };
}

/** The cards this machine's llama.cpp build reaches (a CUDA build: NVIDIA only). Without scan data: every card. */
export function llmGpus(machine: Pick<Machine, 'gpus'> & Partial<Pick<Machine, 'detected' | 'llama_build'>>): Machine['gpus'] {
  if (!machine.detected?.length || !machine.llama_build) return machine.gpus;
  const backend = machine.llama_build.backend;
  return machine.gpus.filter((gpu) => {
    const card = machine.detected!.find((entry) => entry.index === gpu.index);
    return !card || llmCanUse(backend, card);
  });
}

export interface Detected {
  path: string;
  size_bytes: number;
}

/** Look for weights already on disk at the places the catalogue lists. `vars`: `{models}`. */
export function detectLlmFiles(entry: LlmEntry, vars: Record<string, string>, stat: (path: string) => number | null): { variants: Record<string, Detected>; extras: Record<string, Detected> } {
  const variants: Record<string, Detected> = {};
  const extras: Record<string, Detected> = {};
  for (const rule of entry.detect) {
    for (const raw of rule.paths) {
      const path = expandHome(fill(raw, vars));
      const size = stat(path);
      if (size === null) continue;
      if (rule.variant && !variants[rule.variant]) variants[rule.variant] = { path, size_bytes: size };
      if (rule.extra && !extras[rule.extra]) extras[rule.extra] = { path, size_bytes: size };
      break;
    }
  }
  return { variants, extras };
}

/** First existing path of a list of patterns (with `{root}` etc. filled in). */
export function firstExisting(patterns: string[], vars: Record<string, string>): string | null {
  for (const pattern of patterns) {
    const found = globSimple(fill(pattern, vars));
    if (found[0]) return found[0];
  }
  return null;
}
