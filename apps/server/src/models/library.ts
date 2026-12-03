import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import {
  FitRequestSchema, LoraLlmModelSchema, baseModelsOf, knownMaker, knownMakerLoose, makerOf, ManagedLlmModelSchema, ModelPatchSchema, RegisterAdapterModelRequestSchema, RegisterModelRequestSchema, adapterFilesFor,
  type ApplyAdaptersResponse, type LoraLlmModel, type RegisterAdapterModelResponse,
  type FitResult, type GeneratorModelInfo, type GgufMeta, type HardwareProfile, type HubRepo, type HubSearchItem, type HubSearchResponse, type HubVariant,
  type InstalledModel, type LlmModel, type LocalBrowse, type LocalGroup, type LocalScan, type ManagedLlmModel, type ModelLibrary as ModelLibraryView,
  type ModelPatch, type ModelTest, type RecommendationUse, type RecommendedResponse, type RegisterModelRequest, type RegisterModelResponse, type TemplateInfo,
} from '@moonpie/shared';
import type { ModelDownloads } from '../admin/model-download.js';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { monitorHooks } from '../monitor/hooks.js';
import { defaultWorkersDir, loadManifest, workerPathRoots } from '../pool/registry.js';
import { parsePoolConfig } from '../pool/config.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS, sleep, writeFileAtomic } from '../util/misc.js';
import { vramMbFor } from './fit.js';
import { summarizeGguf, templateHasTools, type GgufSummary } from './gguf.js';
import { hardwareProfile, type HardwareHooks } from './hardware.js';
import { adapterFacts, adapterMismatch, baseFacts, readBaseHeaders } from './lora.js';
import { readGgufFile } from './gguf.js';
import { HubClient, type HubHooks, type HubModelJson } from './hub.js';
import { HubLogos, type LogoHooks } from './logos.js';
import { browse, confine, inside, localRoots, LocalHeaders, scanFiles, stemOf } from './local.js';
import { familyOf, fitFor, fitModelOf, flagsOf, metaOf } from './meta.js';
import { bitsPerWeight, groupRepoFiles, noteForBits, parseQuant, roleOf, splitPart, tierForBits } from './quant.js';
import { generatorMakersOf } from '@moonpie/shared';
import { activeDraft, DRAFT_DIRS, draftNameScore, draftSpecTypeOf, MMPROJ_DIRS, pickDraft, sortDrafts } from '@moonpie/shared';
import { catalogue, rankRecommendations, type LiveRepo } from './recommend.js';
import { CHATML_TOOLS_TEMPLATE, templateFileOf, toolTemplateFrom, withTemplateFile } from './templates.js';
import { ModelUploads, type UploadHooks } from './uploads.js';

/** Hooks for tests. Code only: never request data, never `config.json`. */
export interface LibraryHooks {
  hub?: HubHooks;
  uploads?: UploadHooks;
  hardware?: HardwareHooks;
  /** Home of the service user, for the default `~/models` root. */
  userHome?: string;
  /** Pause between the test load's steps and the VRAM reading after it (the pool's probe cache). */
  measureDelayMs?: number;
  logos?: LogoHooks;
}

const TOOL_WARNING = 'This chat template has no tools: tool calls (agents, function calling) will not work with it.';
const TEST_FILE = 'model-tests.json';

/** A folder that holds a model's drafter or projector (`drafter/`, `MTP/`, `vision/`...). */
function companionDir(path: string): boolean {
  const name = basename(path).toLowerCase();
  return (DRAFT_DIRS as readonly string[]).includes(name) || (MMPROJ_DIRS as readonly string[]).includes(name);
}

/**
 * The model library behind `/api/models/{hardware,fit,library,hub,local,uploads,llm}`: it reads the pool's view of the
 * hardware, judges fits, talks to Hugging Face, reads GGUF headers, takes uploads and registers models in
 * `config.models.llm` through the config store (the pool picks a change up at once).
 */
export class ModelLibrary {
  readonly hub: HubClient;
  readonly logos: HubLogos;
  readonly uploads: ModelUploads;
  readonly headers = new LocalHeaders();
  private readonly tests = new Map<string, ModelTest>();

  constructor(
    private readonly ctx: AppContext,
    private readonly downloads: ModelDownloads,
    private readonly hooks: LibraryHooks = {},
  ) {
    this.hub = new HubClient(() => ctx.config.settings.models, () => downloads.hubToken(), hooks.hub);
    this.logos = new HubLogos(join(ctx.paths.state, 'hub-logos'), this.hub, () => ctx.config.settings.models.logo_cache_days, ctx.log, hooks.logos);
    this.uploads = new ModelUploads(ctx.paths.models, () => ctx.config.settings.models, ctx.log, hooks.uploads);
    this.loadTests();
  }

  private get settings() {
    return this.ctx.config.settings.models;
  }

  private llmDir(): string {
    return join(this.ctx.paths.models, 'llm');
  }

  hardware(): HardwareProfile {
    return hardwareProfile(this.ctx, this.hooks.hardware);
  }

  roots(): string[] {
    mkdirSync(this.llmDir(), { recursive: true });
    const { roots } = localRoots(this.settings.local_roots, this.ctx.paths.models, this.hooks.userHome ?? homedir());
    // Models exported by the Training studio (outputs/train/<job>/...), when there are any.
    const trained = join(this.ctx.paths.outputs, 'train');
    if (existsSync(trained)) {
      try {
        const real = realpathSync(trained);
        if (!roots.includes(real)) roots.push(real);
      } catch {
        // gone meanwhile
      }
    }
    return roots;
  }

  /** Where registered GGUF files live (`models/llm`). */
  llmDirectory(): string {
    return this.llmDir();
  }

  /** Real paths of the files the registry uses -> the model id. */
  registeredPaths(): Map<string, string> {
    const out = new Map<string, string>();
    const add = (path: string | undefined, id: string): void => {
      if (!path) return;
      out.set(path, id);
      try {
        out.set(realpathSync(path), id);
      } catch {
        // a missing file is listed under its configured path only
      }
    };
    for (const model of this.ctx.config.value.models.llm) {
      if (model.type === 'lora') for (const adapter of model.adapters) add(adapter.gguf, model.id);
      if (model.type !== 'llama-server') continue;
      add(model.gguf, model.id);
      add(model.mmproj, model.id);
      add(model.draft?.model, model.id);
    }
    return out;
  }

  // ---- fit --------------------------------------------------------------------------------------------------------

  fit(body: unknown): FitResult {
    const request = FitRequestSchema.safeParse(body ?? {});
    if (!request.success) throw new ApiError(400, 'invalid_request', `${request.error.issues[0]?.path.join('.') ?? ''}: ${request.error.issues[0]?.message ?? 'invalid'}`);
    const { file_bytes, extra_bytes, meta, quant, ctx_per_slot, parallel, kv_type } = request.data;
    return fitFor(fitModelOf(file_bytes, (meta ?? null) as Partial<GgufSummary> | null, { extraBytes: extra_bytes, quant }), this.hardware(), { ctx_per_slot, parallel, kv_type });
  }

  // ---- Hugging Face -----------------------------------------------------------------------------------------------

  async search(params: { q: string; sort: 'downloads' | 'trending' | 'recent' | 'likes'; author: string | null; limit: number }): Promise<HubSearchResponse> {
    const { value, age } = await this.hub.search({ ...params, gguf: true });
    const hardware = this.hardware();
    const results: HubSearchItem[] = value.filter((model) => typeof model.id === 'string' && !model.private && !model.disabled).map((model) => {
      const [author = '', name = model.id] = model.id.split('/');
      const params = typeof model.gguf?.total === 'number' ? model.gguf.total : null;
      const template = typeof model.gguf?.chat_template === 'string' ? model.gguf.chat_template : null;
      const q4 = params ? (params * 4.89) / 8 : null;
      return {
        id: model.id,
        author: model.author ?? author,
        name,
        downloads: model.downloads ?? 0,
        likes: model.likes ?? 0,
        updated_at: model.lastModified ?? null,
        pipeline_tag: model.pipeline_tag ?? null,
        gated: Boolean(model.gated),
        tags: (model.tags ?? []).filter((tag) => !tag.startsWith('region:') && !tag.startsWith('base_model:')).slice(0, 20),
        flags: flagsOf(model.id, model.tags ?? [], model.pipeline_tag ?? null, template === null ? null : templateHasTools(template)),
        family: familyOf(model.id, model.gguf?.architecture ?? null),
        maker: makerOf({ id: model.id, family: familyOf(model.id, model.gguf?.architecture ?? null), baseModels: baseModelsOf(model.cardData?.base_model, model.tags ?? []) }),
        params,
        gguf_bytes: typeof model.gguf?.totalFileSize === 'number' ? model.gguf.totalFileSize : null,
        fit_hint: q4 ? fitFor(fitModelOf(q4, null, { quant: 'Q4_K_M' }), hardware).verdict : null,
      };
    });
    return { results, query: { q: params.q, sort: params.sort, author: params.author, limit: params.limit }, cached_s: Math.round(age / 1000) };
  }

  private templateInfo(template: string | null, source: TemplateInfo['source'], templateRepo: string | null): TemplateInfo {
    const has = template === null ? null : templateHasTools(template);
    const fixes: TemplateInfo['fixes'] = [];
    if (has === false || template === null) {
      if (templateRepo) fixes.push({ id: 'base', label: `Use the template of ${templateRepo}`, detail: 'Fetched from Hugging Face when the model is registered and stored under models/templates/.' });
      fixes.push({ id: 'chatml-tools', label: 'Use a known-good ChatML template with tools', detail: 'The Qwen2.5 / Hermes <tool_call> format. Right for Qwen-family models; check the output of other families.' });
    }
    return {
      chars: template?.length ?? null,
      has_tools: has,
      source: template === null ? 'none' : source,
      warning: has === false ? `${TOOL_WARNING} (${template?.length ?? 0} characters)` : template === null ? 'The file has no chat template; llama-server falls back to a generic one without tools.' : null,
      fixes,
    };
  }

  private baseModelOf(json: HubModelJson): string | null {
    const base = json.cardData?.base_model;
    const first = Array.isArray(base) ? base[0] : base;
    return typeof first === 'string' && /^[\w.-]+\/[\w.-]+$/.test(first) ? first : null;
  }

  /** Which repository's template a tool-less model should borrow: the catalogue's choice, else its base model. */
  templateRepoFor(id: string, json: HubModelJson | null): string | null {
    const listed = catalogue().find((entry) => entry.repo === id)?.template_repo;
    return listed ?? (json ? this.baseModelOf(json) : null);
  }

  async repoDetails(id: string): Promise<HubRepo> {
    const { value: json, age } = await this.hub.repo(id);
    const revision = json.sha ?? 'main';
    const files = (json.siblings ?? []).map((s) => ({ path: s.rfilename, size: typeof s.size === 'number' ? s.size : (s.lfs?.size ?? null) }));
    const grouped = groupRepoFiles(files);
    const params = typeof json.gguf?.total === 'number' ? json.gguf.total : null;
    const hardware = this.hardware();
    const entry = catalogue().find((item) => item.repo === id);

    // The header of one model file: the architecture numbers the estimate needs.
    let summary: Partial<GgufSummary> | null = entry?.arch ?? null;
    let complete = false;
    let headerError: string | null = null;
    const probe = grouped.variants.find((v) => v.quant?.label === 'Q4_K_M') ?? grouped.variants.find((v) => v.quant && v.quant.bits < 6) ?? grouped.variants[0];
    const probeFile = probe?.files[0]?.path;
    if (probeFile) {
      try {
        const header = await this.hub.header(id, revision, probeFile);
        summary = { ...(entry?.arch ?? {}), ...Object.fromEntries(Object.entries(header.summary).filter(([, v]) => v !== null)) };
        complete = header.complete;
      } catch (error) {
        headerError = errorMessage(error);
      }
    }
    if (summary && summary.vocab_size == null && entry?.arch.vocab_size) summary.vocab_size = entry.arch.vocab_size;
    const template = typeof json.gguf?.chat_template === 'string' ? json.gguf.chat_template : (summary?.chat_template ?? null);
    const templateRepo = this.templateRepoFor(id, json);
    const templateInfo = this.templateInfo(template, typeof json.gguf?.chat_template === 'string' ? 'hub' : 'gguf', templateRepo);

    const installedSize = (path: string): number | null => {
      try {
        return statSync(join(this.llmDir(), basename(path))).size;
      } catch {
        return null;
      }
    };
    let recommended: string | null = null;
    const variants: HubVariant[] = grouped.variants.map((variant) => {
      const size = variant.size;
      const fit = size ? fitFor(fitModelOf(size, summary, { quant: variant.quant?.label ?? null }), hardware, { label: variant.id }) : null;
      // Measured from the parameter count the hub states; a figure outside 1..40 bits means the count is not this file's.
      const raw = size ? bitsPerWeight(size, params) : null;
      const measured = raw !== null && raw >= 1 && raw <= 40 ? raw : null;
      return {
        id: variant.id,
        quant: variant.quant?.label ?? null,
        files: variant.files.map((f) => ({ path: f.path, size: f.size, url: this.hub.fileUrl(id, revision, f.path) })),
        size,
        split: variant.split,
        bits: measured ?? variant.quant?.bits ?? null,
        bits_measured: measured !== null,
        tier: variant.quant ? (measured !== null ? tierForBits(variant.quant, measured) : variant.quant.tier) : null,
        quality: variant.quant ? (measured !== null ? noteForBits(variant.quant, measured) : variant.quant.note) : 'Unknown quantisation',
        fit,
        recommended: false,
        installed: variant.files.every((f) => f.size !== null && installedSize(f.path) === f.size),
      };
    });
    // The quant ladder: largest first.
    variants.sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
    // The recommended one: most bits (up to Q8) that fits one GPU at the default context.
    const pick = variants.filter((v) => v.fit?.verdict === 'fits_one_gpu' && (parseQuant(`x-${v.quant ?? v.id}.gguf`)?.bits ?? 4.5) <= 8.6).sort((a, b) => (parseQuant(`x-${b.quant}.gguf`)?.rank ?? 0) - (parseQuant(`x-${a.quant}.gguf`)?.rank ?? 0) || (b.size ?? 0) - (a.size ?? 0))[0];
    if (pick) {
      pick.recommended = true;
      recommended = pick.id;
    }
    void recommended;
    let summaryText: string | null = null;
    try {
      const readme = await this.hub.readme(id, revision);
      summaryText = readme ? readmeSummary(readme) : null;
    } catch {
      summaryText = null;
    }
    const tags = json.tags ?? [];
    const gated = Boolean(json.gated);
    const [author = '', name = id] = id.split('/');
    const meta = summary ? metaOf({ ...emptySummary(), ...summary } as GgufSummary, complete) : null;
    if (meta && templateInfo.chars !== null) {
      meta.chat_template_chars = templateInfo.chars;
      meta.template_has_tools = templateInfo.has_tools;
    }
    return {
      id,
      author: json.author ?? author,
      name,
      sha: json.sha ?? null,
      pipeline_tag: json.pipeline_tag ?? null,
      license: typeof json.cardData?.license === 'string' ? json.cardData.license : (tags.find((t) => t.startsWith('license:'))?.slice(8) ?? null),
      gated,
      gated_note: gated
        ? this.downloads.hfTokenConfigured()
          ? 'This repository is gated: accept its terms on huggingface.co with the account whose token is in secrets/hf-token, then download.'
          : 'This repository is gated: accept its terms on huggingface.co and put a token of that account in secrets/hf-token (mode 0600) before downloading.'
        : null,
      base_model: this.baseModelOf(json),
      tags: tags.filter((tag) => !tag.startsWith('region:')).slice(0, 40),
      flags: flagsOf(id, tags, json.pipeline_tag ?? null, templateInfo.has_tools, { mmproj: grouped.mmproj.length > 0, moe: (summary?.expert_count ?? 0) > 0 }),
      family: familyOf(id, summary?.architecture ?? json.gguf?.architecture ?? null),
      maker: makerOf({ id, family: familyOf(id, summary?.architecture ?? json.gguf?.architecture ?? null), baseModels: baseModelsOf(json.cardData?.base_model, tags) }),
      downloads: json.downloads ?? 0,
      likes: json.likes ?? 0,
      updated_at: json.lastModified ?? null,
      params,
      summary: summaryText ?? (headerError ? null : null),
      meta,
      template: templateInfo,
      variants,
      mmproj: grouped.mmproj.map((f) => ({ path: f.path, size: f.size, url: this.hub.fileUrl(id, revision, f.path), quant: f.quant?.label ?? null })),
      drafts: grouped.drafts.map((f) => ({ path: f.path, size: f.size, url: this.hub.fileUrl(id, revision, f.path), quant: f.quant?.label ?? null })),
      hardware: hardware.summary,
      hf_token_configured: this.downloads.hfTokenConfigured(),
      cached_s: Math.round(age / 1000),
    };
  }

  async recommended(use: RecommendationUse | null): Promise<RecommendedResponse> {
    const hardware = this.hardware();
    const live = new Map<string, LiveRepo | null>();
    const errors: string[] = [];
    const entries = catalogue().filter((entry) => !use || entry.uses.includes(use));
    await Promise.all(entries.map(async (entry) => {
      try {
        const { value } = await this.hub.repo(entry.repo);
        const grouped = groupRepoFiles((value.siblings ?? []).map((s) => ({ path: s.rfilename, size: typeof s.size === 'number' ? s.size : (s.lfs?.size ?? null) })));
        const template = typeof value.gguf?.chat_template === 'string' ? value.gguf.chat_template : null;
        live.set(entry.repo, {
          variants: grouped.variants.filter((v) => v.size !== null && v.quant !== null && !v.id.includes('~')).map((v) => ({ id: v.id, size: v.size as number })),
          downloads: value.downloads ?? null,
          likes: value.likes ?? null,
          flags: flagsOf(entry.repo, value.tags ?? [], value.pipeline_tag ?? null, template === null ? null : templateHasTools(template), { mmproj: grouped.mmproj.length > 0, moe: (entry.arch.expert_count ?? 0) > 0 }),
          base_models: baseModelsOf(value.cardData?.base_model, value.tags ?? []),
        });
      } catch (error) {
        live.set(entry.repo, null);
        if (errors.length < 5) errors.push(`${entry.repo}: ${errorMessage(error)}`);
      }
    }));
    return {
      hardware: hardware.summary,
      ctx_per_slot: hardware.defaults.ctx_per_slot,
      parallel: hardware.defaults.parallel,
      items: rankRecommendations(entries, live, hardware, use),
      errors,
    };
  }

  // ---- local files ------------------------------------------------------------------------------------------------

  browse(path: string | undefined): LocalBrowse {
    return browse(path, this.roots(), this.headers, this.registeredPaths());
  }

  scan(): LocalScan {
    const started = Date.now();
    const roots = this.roots();
    const { files, dirs, truncated } = scanFiles(roots);
    const hardware = this.hardware();
    const registered = this.registeredPaths();
    const byDir = new Map<string, typeof files>();
    for (const file of files) {
      const dir = dirname(file.path);
      byDir.set(dir, [...(byDir.get(dir) ?? []), file]);
    }
    const groups: LocalGroup[] = [];
    for (const [dir, inDir] of byDir) {
      const real = new Map(inDir.map((f) => [f.path, f]));
      const grouped = groupRepoFiles(inDir.map((f) => ({ path: f.path, size: f.size })));
      // Extras in a sub-folder (MTP/, mmproj/) belong to the models one level up; extras in a sibling companion folder
      // (<Model>/{model,drafter,vision}/) belong to the models beside it.
      const extras = files.filter((f) => roleOf(f.path) !== 'model' && (dirname(dirname(f.path)) === dir || (dirname(dirname(f.path)) === dirname(dir) && dirname(f.path) !== dir && companionDir(dirname(f.path)))));
      for (const variant of grouped.variants) {
        const first = variant.files[0];
        if (!first) continue;
        const firstFile = real.get(first.path);
        if (!firstFile) continue;
        const header = this.headers.read(firstFile.real, firstFile.stat);
        const size = variant.files.reduce((sum, f) => sum + (f.size ?? 0), 0);
        const fit = header.summary ? fitFor(fitModelOf(size, header.summary, { quant: variant.quant?.label ?? null }), hardware) : null;
        groups.push({
          id: first.path,
          dir,
          label: stemOf(first.path),
          quant: variant.quant?.label ?? header.summary?.file_type_name ?? null,
          files: variant.files.map((f) => ({ path: f.path, size: f.size ?? 0 })),
          size,
          split: variant.split,
          meta: header.summary ? metaOf(header.summary, header.complete) : null,
          mmproj: [...grouped.mmproj, ...extras.filter((f) => roleOf(f.path) === 'mmproj').map((f) => ({ path: f.path, size: f.size }))].map((f) => ({ path: f.path, size: f.size ?? 0 })),
          drafts: sortDrafts([...grouped.drafts, ...extras.filter((f) => roleOf(f.path) === 'draft').map((f) => ({ path: f.path, size: f.size }))].map((f) => ({ path: f.path, size: f.size ?? 0 })), first.path),
          fit,
          registered_as: registered.get(firstFile.real) ?? registered.get(first.path) ?? null,
          error: header.error,
        });
      }
    }
    groups.sort((a, b) => a.dir.localeCompare(b.dir) || b.size - a.size);
    return { roots, groups, scanned_dirs: dirs, truncated, elapsed_ms: Date.now() - started };
  }

  // ---- installed --------------------------------------------------------------------------------------------------

  private fileFacts(model: LlmModel): { file: InstalledModel['file']; stat: Stats | null } {
    if (model.type !== 'llama-server') return { file: null, stat: null };
    try {
      const stat = statSync(model.gguf);
      const real = realpathSync(model.gguf);
      return { file: { exists: true, size: this.totalSize(model.gguf, stat.size), inside_models_dir: inside(real, realpathSync(this.ctx.paths.models)) || inside(model.gguf, this.ctx.paths.models) }, stat };
    } catch {
      return { file: { exists: false, size: null, inside_models_dir: inside(model.gguf, this.ctx.paths.models) }, stat: null };
    }
  }

  /** The size of a model: all split parts when the file is the first of several. */
  private totalSize(file: string, own: number): number {
    const part = splitPart(file);
    if (!part || part.index !== 1) return own;
    let total = 0;
    for (let i = 1; i <= part.count; i += 1) {
      const name = file.replace(/-\d{5}-of-(\d{5})\.gguf$/i, `-${String(i).padStart(5, '0')}-of-$1.gguf`);
      try {
        total += statSync(name).size;
      } catch {
        return own;
      }
    }
    return total;
  }

  library(): ModelLibraryView {
    const hardware = this.hardware();
    const replicas = this.ctx.replicas.listReplicas();
    const def = this.ctx.models.defaultModel()?.id ?? null;
    const llm: InstalledModel[] = this.ctx.config.value.models.llm.map((model) => {
      const { file, stat } = this.fileFacts(model);
      let meta: GgufMeta | null = null;
      let fit: FitResult | null = null;
      let summary: GgufSummary | null = null;
      if (model.type === 'llama-server' && stat && file?.size) {
        const header = this.headers.read(realpathSync(model.gguf), stat);
        summary = header.summary;
        meta = summary ? metaOf(summary, header.complete) : null;
        const extra = this.sizeOf(model.mmproj) + this.sizeOf(activeDraft(model.draft)?.model);
        fit = fitFor(fitModelOf(file.size, summary, { extraBytes: extra, quant: parseQuant(model.gguf)?.label ?? summary?.file_type_name ?? null }), hardware, { ctx_per_slot: model.ctx_per_slot, parallel: model.parallel, ctx_total: model.ctx_total ?? null, kv_type: model.kv_cache_type, label: model.label || model.id });
      }
      const templateWarning = model.type === 'llama-server' && meta && meta.template_has_tools !== true && !templateFileOf(model.extra_args) && meta.complete
        ? (meta.template_has_tools === false ? TOOL_WARNING : 'The file has no chat template: tool calls will not work.')
        : null;
      return {
        model,
        is_default: model.id === def,
        replicas: replicas.filter((r) => r.model === model.id && r.state !== 'stopped').map((r) => ({ id: r.id, gpu: r.gpu, state: r.state, busy: r.busy, capacity: r.capacity })),
        file,
        meta,
        estimate_mb: fit?.estimate.total_mb ?? null,
        fit,
        last_test: this.tests.get(model.id) ?? null,
        template_warning: templateWarning,
        ...this.makerOfInstalled(model, summary),
        draft_found: this.draftFound(model),
        adapters: this.adapterState(model, replicas),
      };
    });
    return { llm, generators: this.generators(), default_llm: def, models_dir: this.ctx.paths.models };
  }

  /**
   * Family and maker of a registered model, without a hub request, in this order: a base model the GGUF names
   * (`general.base_model.*.repo_url`) whose owner is a known maker; the GGUF's `general.organization` when it names
   * one ("Meta Llama", "Deepseek Ai"); the family from the id, label, file name, `general.basename`, `general.name`
   * and architecture; any other base model's owner. A LoRA entry takes its base model's.
   */
  private makerOfInstalled(model: LlmModel, summary: GgufSummary | null, depth = 0): { family: string; maker: string | null } {
    if (model.type === 'lora' && depth === 0) {
      const base = this.ctx.config.value.models.llm.find((m) => m.id === model.base);
      if (base) return this.makerOfInstalled(base, this.cachedSummary(base), 1);
    }
    const file = model.type === 'llama-server' ? basename(model.gguf) : '';
    const text = [model.id, model.label ?? '', file, summary?.basename ?? '', summary?.name ?? ''].join(' ');
    const family = familyOf(text, summary?.architecture ?? null);
    const bases = summary?.base_models ?? [];
    const fromBase = bases.map((id) => knownMaker(id.split('/')[0] ?? '')).find((name): name is string => !!name) ?? null;
    return { family, maker: fromBase ?? knownMakerLoose(summary?.organization) ?? makerOf({ id: model.id, family, baseModels: bases }) };
  }

  /** The header summary of a managed model's file from the header cache, or null (no file, not a managed model). */
  private cachedSummary(model: LlmModel): GgufSummary | null {
    if (model.type !== 'llama-server') return null;
    try {
      const real = realpathSync(model.gguf);
      return this.headers.read(real, statSync(real)).summary;
    } catch {
      return null;
    }
  }

  /**
   * LoRA state for the library: on a base, the adapter files registered for it and whether a running replica differs
   * (`pending_restart`: "restart to apply"); on an adapter entry, whether a running replica of its base has it.
   */
  private adapterState(model: LlmModel, replicas: ReturnType<AppContext['replicas']['listReplicas']>): InstalledModel['adapters'] {
    const all = this.ctx.config.value.models.llm;
    const baseId = model.type === 'lora' ? model.base : model.id;
    const live = replicas.filter((r) => r.model === baseId && r.state !== 'stopped' && r.state !== 'failed' && r.state !== 'stopping');
    if (model.type === 'lora') {
      const files = model.adapters.map((adapter) => adapter.gguf);
      const loaded = live.some((r) => files.every((file) => (r.loras ?? []).includes(file)));
      return { files, loaded, pending_restart: model.enabled && live.length > 0 && !loaded, base: model.base };
    }
    if (model.type !== 'llama-server') return null;
    const files = adapterFilesFor(all, model.id);
    if (files.length === 0 && !live.some((r) => (r.loras ?? []).length > 0)) return null;
    const same = (have: readonly string[]): boolean => have.length === files.length && files.every((file, i) => have[i] === file);
    return { files, loaded: files.length > 0 && live.some((r) => same(r.loras ?? [])), pending_restart: live.some((r) => !same(r.loras ?? [])), base: null };
  }

  /** Managed models a LoRA adapter can run on (the training studio's "add to chat on"), with their architecture. */
  adapterBases(): { id: string; label: string; arch: string | null }[] {
    return this.ctx.config.value.models.llm.flatMap((model) => {
      if (model.type !== 'llama-server') return [];
      let arch: string | null = null;
      try {
        arch = this.headers.read(realpathSync(model.gguf), statSync(model.gguf)).summary?.architecture ?? null;
      } catch {
        arch = null;
      }
      return [{ id: model.id, label: model.label || model.id, arch }];
    });
  }

  /** A drafter beside a managed model that has no draft entry (what `draft: 'auto'` would attach), else null. */
  private draftFound(model: LlmModel): InstalledModel['draft_found'] {
    if (model.type !== 'llama-server' || model.draft) return null;
    const path = this.companion(model.gguf, 'draft');
    return path ? { path, spec_type: draftSpecTypeOf(path), size: this.sizeOf(path) } : null;
  }

  private sizeOf(path: string | undefined): number {
    if (!path) return 0;
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }

  /** Image, 3D, sound, video, avatar and voice models: read-only, with where their weights are. */
  private generators(): GeneratorModelInfo[] {
    let snapshot = null;
    try {
      snapshot = monitorHooks(this.ctx).pool?.() ?? null;
    } catch {
      snapshot = null;
    }
    if (!snapshot?.models) return [];
    const pool = parsePoolConfig(this.ctx.config.value.pool);
    const workersDir = pool.workers_dir ?? defaultWorkersDir();
    let roots: Record<string, string> = {};
    try {
      roots = workerPathRoots(pool, workersDir, { home: this.ctx.paths.home });
    } catch {
      roots = {};
    }
    const out: GeneratorModelInfo[] = [];
    for (const model of snapshot.models) {
      // Services (`decisions`: OpenJev) bring their own weights and are not generator models.
      if (model.kind === 'llm' || model.kind === 'external' || model.kind === 'decisions' || model.external) continue;
      const entry = pool.models[model.id];
      let title = model.id;
      let weights: GeneratorModelInfo['weights'] = [];
      let declared: number | null = null;
      let makers = generatorMakersOf({ id: model.id });
      try {
        const manifestFile = entry?.manifest ? (entry.manifest.startsWith('/') ? entry.manifest : join(workersDir, entry.manifest)) : existsSync(join(workersDir, model.id, 'manifest.json')) ? join(workersDir, model.id, 'manifest.json') : join(workersDir, model.id.split('-')[0] ?? model.id, `manifest.${model.id.split('-').slice(1).join('-')}.json`);
        const manifest = loadManifest(manifestFile, roots) as ReturnType<typeof loadManifest> & { model_paths?: (string | { path: string })[]; downloads?: { size_bytes?: number }[] };
        title = manifest.title ?? model.id;
        makers = generatorMakersOf({ ...(manifest as { model_id?: unknown; downloads?: unknown }), id: model.id });
        weights = (manifest.model_paths ?? []).slice(0, 12).map((item) => {
          const path = typeof item === 'string' ? item : item.path;
          try {
            const stat = statSync(path);
            return { path, exists: true, size: stat.isFile() ? stat.size : null };
          } catch {
            return { path, exists: false, size: null };
          }
        });
        const sizes = (manifest.downloads ?? []).map((d) => d.size_bytes).filter((n): n is number => typeof n === 'number');
        declared = sizes.length ? sizes.reduce((a, b) => a + b, 0) : null;
      } catch {
        // no manifest (a test pool): the id and the VRAM are all there is
      }
      out.push({ id: model.id, kind: model.kind, title, vram_mb: model.vram_mb, loaded_on: snapshot.replicas.filter((r) => r.model === model.id).flatMap((r) => r.gpus), weights, declared_bytes: declared, makers });
    }
    return out;
  }

  // ---- register / edit / remove ----------------------------------------------------------------------------------

  /** The GGUF a register request names, as an absolute path that exists. */
  private sourcePath(source: RegisterModelRequest['source']): { path: string; uploadId: string | null } {
    if (source.kind === 'download') {
      const download = this.downloads.get(source.id);
      if (!download) throw new ApiError(404, 'not_found', `no download ${source.id}`);
      if (download.state !== 'done') throw new ApiError(409, 'conflict', `download ${source.id} is ${download.state}; register it when it is done`);
      return { path: download.path, uploadId: null };
    }
    if (source.kind === 'upload') {
      const upload = this.uploads.get(source.id);
      if (!upload) throw new ApiError(404, 'not_found', `no upload ${source.id}`);
      if (upload.state !== 'complete' || !upload.path) throw new ApiError(409, 'conflict', `upload ${source.id} is ${upload.state}; register it when it is complete`);
      return { path: upload.path, uploadId: upload.id };
    }
    // A path: inside the library's roots (the models directory is always one).
    const roots = [...new Set([...this.roots(), realpathSync(this.llmDir())])];
    const { real } = confine(source.path, roots);
    return { path: source.path === real ? real : source.path, uploadId: null };
  }

  private uniqueId(base: string): string {
    const taken = new Set(this.ctx.config.value.models.llm.flatMap((m) => [m.id, ...m.aliases]).map((n) => n.toLowerCase()));
    let slug = base.toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-').slice(0, 80) || 'model';
    if (!/^[a-z0-9]/.test(slug)) slug = `m-${slug}`;
    if (!taken.has(slug)) return slug;
    for (let n = 2; n < 1000; n += 1) if (!taken.has(`${slug}-${n}`)) return `${slug}-${n}`;
    return `${slug}-${randomId(4).toLowerCase()}`;
  }

  /**
   * A projector or draft file for the model: in its folder, in a sub-folder (`MTP/`, `mmproj/`) or in a sibling
   * companion folder (`<Model>/model/` with `<Model>/drafter/`, `<Model>/vision/`). Among them the ones sharing at
   * least 6 characters of name with the model, or all of them outside models/llm (a folder of one model); then, for a
   * draft, the preferred kind (`pickDraft`: MTP first), else the longest shared name, F16 first.
   */
  private companion(modelPath: string, role: 'mmproj' | 'draft'): string | null {
    const dir = dirname(modelPath);
    const candidates: string[] = [];
    const look = (folder: string): void => {
      try {
        for (const name of readdirSync(folder)) {
          if (name.startsWith('.') || !name.toLowerCase().endsWith('.gguf')) continue;
          const full = join(folder, name);
          if (roleOf(folder === dir ? name : relative(dirname(folder), full)) === role) candidates.push(full);
        }
      } catch {
        // missing or unreadable folder: no companion there
      }
    };
    look(dir);
    const folders: readonly string[] = role === 'draft' ? DRAFT_DIRS : MMPROJ_DIRS;
    const seen = new Set<string>();
    for (const parent of [dir, dirname(dir)]) {
      if (parent === dirname(dir) && dir === this.llmDir()) continue;
      let names: string[] = [];
      try {
        names = readdirSync(parent);
      } catch {
        continue;
      }
      for (const name of names) {
        const full = join(parent, name);
        if (full === dir || seen.has(full) || !(folders as readonly string[]).includes(name.toLowerCase())) continue;
        seen.add(full);
        look(full);
      }
    }
    if (candidates.length === 0) return null;
    const scored = candidates.map((path) => ({ path, score: draftNameScore(path, modelPath), f16: /f16/i.test(path) ? 1 : 0 }));
    let eligible = scored.filter((c) => c.score >= 6);
    // In a folder of one repository or model any companion belongs to the model; in models/llm only a named one does.
    if (eligible.length === 0 && (candidates.length === 1 || dir !== this.llmDir())) eligible = scored;
    if (eligible.length === 0) return null;
    if (role === 'draft') return pickDraft(eligible, modelPath)?.path ?? null;
    eligible.sort((a, b) => b.score - a.score || b.f16 - a.f16 || a.path.localeCompare(b.path));
    return eligible[0]?.path ?? null;
  }

  private templatesDir(): string {
    return join(this.ctx.paths.models, 'templates');
  }

  /** Write a template file for a model and return its path. */
  private writeTemplate(modelId: string, text: string): string {
    const file = join(this.templatesDir(), `${modelId.replace(/[^A-Za-z0-9._-]/g, '_')}.jinja`);
    writeFileAtomic(file, text, 0o644);
    return file;
  }

  /** A tool-capable template: from `repo` when given and it has one, else the built-in ChatML. */
  private async toolTemplate(kind: 'base' | 'chatml-tools', repo: string | null, notes: string[]): Promise<{ text: string; from: string }> {
    if (kind === 'base' && repo) {
      try {
        const text = await toolTemplateFrom(this.hub, repo);
        if (text) return { text, from: repo };
        notes.push(`${repo} has no template with tools either; the built-in ChatML template with tools is used`);
      } catch (error) {
        notes.push(`the template of ${repo} could not be fetched (${errorMessage(error)}); the built-in ChatML template with tools is used`);
      }
    }
    return { text: CHATML_TOOLS_TEMPLATE, from: 'built-in ChatML with tools' };
  }

  async register(body: unknown, actor: Principal | null): Promise<RegisterModelResponse> {
    const parsed = RegisterModelRequestSchema.safeParse(body ?? {});
    if (!parsed.success) throw new ApiError(400, 'invalid_request', `${parsed.error.issues[0]?.path.join('.') || 'body'}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    const request = parsed.data;
    const notes: string[] = [];
    const { path: sourcePath, uploadId } = this.sourcePath(request.source);
    let stat: Stats;
    try {
      stat = statSync(sourcePath);
    } catch {
      throw new ApiError(404, 'not_found', `${sourcePath} does not exist`);
    }
    if (!stat.isFile()) throw new ApiError(400, 'invalid_request', `${sourcePath} is not a file`);
    const part = splitPart(sourcePath);
    if (part && part.index !== 1) throw new ApiError(400, 'invalid_request', `${basename(sourcePath)} is part ${part.index} of ${part.count}; register the first part (-00001-of-${String(part.count).padStart(5, '0')})`);
    const header = this.headers.read(realpathSync(sourcePath), stat, true);
    if (!header.summary) throw new ApiError(400, 'invalid_request', `${basename(sourcePath)} is not a usable GGUF file: ${header.error ?? 'unreadable'}`);
    const summary = header.summary;
    if (summary.type === 'mmproj' || roleOf(sourcePath) === 'mmproj') throw new ApiError(400, 'invalid_request', `${basename(sourcePath)} is a vision projector, not a model; register the model and attach it as mmproj`);

    // Optionally link a file from elsewhere into models/llm, so the models directory holds (a link to) every model.
    let ggufPath = sourcePath;
    const link = request.link ?? 'none';
    if (link !== 'none' && !inside(realpathSync(sourcePath), realpathSync(this.llmDir())) && !request.dry_run) {
      const parts = part ? Array.from({ length: part.count }, (_, i) => sourcePath.replace(/-\d{5}-of-(\d{5})\.gguf$/i, `-${String(i + 1).padStart(5, '0')}-of-$1.gguf`)) : [sourcePath];
      for (const file of parts) {
        const target = join(this.llmDir(), basename(file));
        if (existsSync(target)) throw new ApiError(409, 'conflict', `${basename(file)} already exists in models/llm`);
        try {
          if (link === 'symlink') symlinkSync(realpathSync(file), target);
          else linkSync(file, target);
        } catch (error) {
          throw new ApiError(409, 'conflict', `could not ${link === 'symlink' ? 'symlink' : 'hard-link'} ${basename(file)} into models/llm: ${errorMessage(error)}${link === 'hardlink' ? ' (a hard link needs the same file system; try symlink)' : ''}`);
        }
      }
      ggufPath = join(this.llmDir(), basename(sourcePath));
      notes.push(`${link === 'symlink' ? 'Symlinked' : 'Hard-linked'} into models/llm`);
    }

    const size = this.totalSize(sourcePath, stat.size);
    const quant = parseQuant(sourcePath)?.label ?? summary.file_type_name ?? null;
    const hardware = this.hardware();
    const settings = this.settings;

    // Companions.
    let mmproj: string | undefined;
    if (request.mmproj === 'auto' || request.mmproj === undefined) mmproj = this.companion(sourcePath, 'mmproj') ?? undefined;
    else if (request.mmproj) mmproj = this.checkCompanion(request.mmproj, 'mmproj');
    if (mmproj && request.mmproj !== null) notes.push(`Vision projector attached: ${basename(mmproj)}`);
    let draft: ManagedLlmModel['draft'];
    const draftPath = request.draft === 'auto' || request.draft === undefined ? this.companion(sourcePath, 'draft') : request.draft ? this.checkCompanion(request.draft, 'draft') : null;
    if (draftPath && request.draft !== null) {
      draft = { enabled: true, model: draftPath, spec_type: draftSpecTypeOf(draftPath) };
      notes.push(`Draft model attached (${draft.spec_type}): ${basename(draftPath)}`);
    }

    // Context and slots: the defaults, within the model's trained context.
    const trained = summary.context_length ?? null;
    let ctx = request.ctx_per_slot ?? settings.default_ctx_per_slot;
    if (trained && ctx > trained) {
      notes.push(`Context per slot lowered to the model's trained ${trained} tokens`);
      ctx = trained;
    }
    const parallel = request.parallel ?? settings.default_parallel;
    const kvType = request.kv_type ?? settings.default_kv_type;
    const extraBytes = this.sizeOf(mmproj) + this.sizeOf(draft?.model);
    const label = request.label ?? [summary.name ?? stemOf(sourcePath).replace(new RegExp(`[-_.]?${(quant ?? '').replace(/[-]/g, '[-_]')}$`, 'i'), ''), quant].filter(Boolean).join(' ');
    const fit = fitFor(fitModelOf(size, summary, { extraBytes, quant }), hardware, { ctx_per_slot: ctx, parallel, kv_type: kvType, label });
    if (fit.verdict !== 'fits_one_gpu') notes.push(fit.summary);

    const id = request.id ?? this.uniqueId(stemOf(sourcePath));
    const taken = new Set(this.ctx.config.value.models.llm.flatMap((m) => [m.id, ...m.aliases]).map((n) => n.toLowerCase()));
    const clash = [id, ...(request.aliases ?? [])].find((n) => taken.has(n.toLowerCase()));
    if (clash) throw new ApiError(409, 'conflict', `a model or alias named ${clash} already exists`);
    // Template.
    let extraArgs: string[] = [];
    const templateChoice = request.template ?? 'auto';
    const missingTools = summary.template_has_tools !== true;
    if ((templateChoice === 'auto' && missingTools) || templateChoice === 'base' || templateChoice === 'chatml-tools') {
      const repo = request.template_repo ?? null;
      const kind = templateChoice === 'chatml-tools' ? 'chatml-tools' : 'base';
      if (request.dry_run) notes.push(`A chat template with tools will be added (${kind === 'base' && repo ? repo : 'built-in ChatML with tools'})`);
      else {
        const { text, from } = await this.toolTemplate(kind, repo, notes);
        const file = this.writeTemplate(id, text);
        extraArgs = withTemplateFile(extraArgs, file);
        notes.push(`The file's chat template ${summary.chat_template ? `(${summary.chat_template.length} characters) has no tools` : 'is missing'}; added the template of ${from} (${file})`);
      }
    }

    const home = request.home ?? (fit.gpu !== null && fit.verdict !== 'too_big' ? [fit.gpu] : []);
    let gpuLayers = 999;
    if (fit.verdict === 'needs_cpu_offload' && fit.gpu_fraction !== null && summary.block_count) {
      gpuLayers = Math.max(0, Math.floor(summary.block_count * fit.gpu_fraction));
      notes.push(`Only ${gpuLayers} of ${summary.block_count} layers go to the GPU (-ngl ${gpuLayers})`);
    }
    const entry: ManagedLlmModel = ManagedLlmModelSchema.parse({
      id,
      label,
      aliases: request.aliases ?? [],
      enabled: request.enabled ?? true,
      embeddings: false,
      ctx_per_slot: ctx,
      priority: 0,
      type: 'llama-server',
      gguf: ggufPath,
      ...(mmproj && request.mmproj !== null ? { mmproj } : {}),
      ...(draft ? { draft } : {}),
      parallel,
      gpu_layers: gpuLayers,
      home,
      vram_mb: vramMbFor(fit.estimate),
      host_ram_mb: 0,
      min_replicas: 1,
      max_replicas: Math.max(1, hardware.gpus.length),
      idle_ttl_s: 900,
      extra_args: extraArgs,
      kv_cache_type: kvType,
      ...(trained ? { native_ctx: trained } : {}),
      load_timeout_s: 600,
    });
    const meta = metaOf(summary, true);
    if (request.dry_run) return { model: entry, meta, fit, applied: 'dry_run', notes };
    const current = this.ctx.config.value.models;
    try {
      this.ctx.config.patch({ models: { llm: [...current.llm, entry], ...(request.set_default ? { default_llm: id } : {}) } });
    } catch (error) {
      throw new ApiError(400, 'invalid_request', `the model was not registered: ${errorMessage(error)}`);
    }
    if (uploadId) this.uploads.markRegistered(uploadId, id);
    this.ctx.audit.record({ action: 'model.register', actor, target: id, detail: { source: request.source.kind, file: basename(ggufPath), vram_mb: entry.vram_mb, verdict: fit.verdict } });
    notes.push('The scheduler picked the model up: it loads on its first request');
    return { model: entry, meta, fit, applied: 'live', notes };
  }

  /**
   * `POST /api/models/llm/adapters`: a LoRA adapter GGUF as a chat model of its own on a managed base (docs/LORA.md).
   * The file must be a LoRA GGUF whose architecture and tensor shapes fit the base (checked here, because llama.cpp
   * would only notice when the base starts, and then the base fails too). The file is linked into models/llm under a
   * name of its own. The base's running replicas do not have it yet: `restart_needed` until "restart to apply".
   */
  async registerAdapter(body: unknown, actor: Principal | null): Promise<RegisterAdapterModelResponse> {
    const parsed = RegisterAdapterModelRequestSchema.safeParse(body ?? {});
    if (!parsed.success) throw new ApiError(400, 'invalid_request', `${parsed.error.issues[0]?.path.join('.') || 'body'}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    const request = parsed.data;
    const notes: string[] = [];
    const current = this.ctx.config.value.models.llm;
    const base = current.find((m) => m.id === request.base);
    if (!base) throw new ApiError(404, 'model_not_found', `base: no model named ${request.base}`);
    if (base.type !== 'llama-server') throw new ApiError(400, 'invalid_request', `base: ${request.base} is ${base.type === 'lora' ? 'itself a LoRA adapter' : 'an external model'}; an adapter runs on a managed (llama-server) model`);
    const roots = [...new Set([...this.roots(), realpathSync(this.llmDir())])];
    let real: string;
    try {
      real = confine(request.gguf, roots).real;
    } catch (error) {
      throw error instanceof ApiError ? error : new ApiError(400, 'invalid_request', `gguf: ${errorMessage(error)}`);
    }
    if (!statSync(real).isFile() || !real.toLowerCase().endsWith('.gguf')) throw new ApiError(400, 'invalid_request', `gguf: ${request.gguf} is not a GGUF file`);
    let adapterHeader;
    try {
      adapterHeader = await readGgufFile(real, { tensors: true, max: 64 * 1024 * 1024 });
    } catch (error) {
      throw new ApiError(400, 'invalid_request', `gguf: ${basename(real)} could not be read: ${errorMessage(error)}`);
    }
    let baseHeaders;
    try {
      baseHeaders = await readBaseHeaders(base.gguf);
    } catch (error) {
      throw new ApiError(409, 'conflict', `the base model's file ${basename(base.gguf)} could not be read: ${errorMessage(error)}`);
    }
    const problems = adapterMismatch(adapterHeader, baseFacts(baseHeaders), { adapter: basename(real), base: request.base });
    if (problems.length) throw new ApiError(422, 'invalid_request', problems.join(' '), { param: 'gguf' });
    const facts = adapterFacts(adapterHeader);

    const id = request.id ?? this.uniqueId(`${request.base}-${stemOf(real).replace(/^lora-/, '')}`.replace(/[^A-Za-z0-9._-]+/g, '-'));
    const taken = new Set(current.flatMap((m) => [m.id, ...m.aliases]).map((n) => n.toLowerCase()));
    const clash = [id, ...(request.aliases ?? [])].find((n) => taken.has(n.toLowerCase()));
    if (clash) throw new ApiError(409, 'conflict', `a model or alias named ${clash} already exists`);

    // Link into models/llm under a name of its own (no "," or ":", which llama-server's --lora-scaled splits on).
    let file = request.gguf;
    const link = request.link ?? 'hardlink';
    if (link !== 'none' && !inside(real, realpathSync(this.llmDir()))) {
      const target = join(this.llmDir(), `${id.replace(/[^A-Za-z0-9._-]+/g, '-')}.lora.gguf`);
      if (existsSync(target)) throw new ApiError(409, 'conflict', `${basename(target)} already exists in models/llm`);
      try {
        if (link === 'symlink') symlinkSync(real, target);
        else linkSync(real, target);
      } catch {
        try {
          symlinkSync(real, target);
        } catch (error) {
          throw new ApiError(409, 'conflict', `could not link ${basename(real)} into models/llm: ${errorMessage(error)}`);
        }
      }
      file = target;
      notes.push(`Linked into models/llm as ${basename(target)}`);
    }
    if (/[,:]/.test(file)) throw new ApiError(400, 'invalid_request', 'gguf: the adapter path contains "," or ":", which llama-server cannot load; link it into models/llm');
    const entry = LoraLlmModelSchema.parse({
      id,
      label: request.label ?? `${base.label || base.id} + ${stemOf(real).replace(/^lora-(f16|q8_0|f32|bf16)$/, 'LoRA')}`,
      aliases: request.aliases ?? [],
      enabled: request.enabled ?? true,
      ctx_per_slot: base.ctx_per_slot,
      type: 'lora',
      base: base.id,
      adapters: [{ gguf: file, scale: request.scale ?? 1 }],
    });
    try {
      this.ctx.config.patch({ models: { llm: [...current, entry] } });
    } catch (error) {
      throw new ApiError(400, 'invalid_request', `the adapter was not registered: ${errorMessage(error)}`);
    }
    this.ctx.audit.record({ action: 'model.register_adapter', actor, target: id, detail: { base: base.id, file: basename(file), rank: facts.rank, architecture: facts.architecture } });
    const running = this.running(base.id);
    notes.push(running
      ? `${base.id} is running without it: "Restart to apply" on ${base.id} (its replicas finish their requests first), or it loads with ${base.id} next time`
      : `It loads with ${base.id} the next time ${base.id} starts`);
    return { model: entry, applied: running ? 'restart_needed' : 'live', notes };
  }

  /**
   * `POST /api/models/llm/{id}/apply-adapters`: the deliberate "restart to apply". Each running replica of the base
   * stops taking new requests, finishes the ones it has (never cut off), stops, and the pool loads it again with every
   * adapter registered for it now. Requests meanwhile wait in the queue.
   */
  applyAdapters(id: string, actor: Principal | null): ApplyAdaptersResponse {
    const model = this.managed(id);
    const adapters = adapterFilesFor(this.ctx.config.value.models.llm, model.id);
    const live = this.ctx.replicas.listReplicas().filter((r) => r.model === id && (r.state === 'ready' || r.state === 'starting' || r.state === 'draining'));
    const notes: string[] = [];
    for (const replica of live) void this.ctx.replicas.stopReplica(replica.id, { drain: true, cause: 'lora adapters changed' }).catch(() => undefined);
    if (live.length === 0) notes.push(`${id} is not running: it loads its ${adapters.length} adapter${adapters.length === 1 ? '' : 's'} when it next starts`);
    else notes.push(`${live.length === 1 ? 'The replica finishes' : `${live.length} replicas finish`} the requests in flight, stop, and load again with ${adapters.length} adapter${adapters.length === 1 ? '' : 's'} (at once when the model is kept loaded, else on the next request)`);
    this.ctx.audit.record({ action: 'model.apply_adapters', actor, target: id, detail: { replicas: live.map((r) => r.id), adapters: adapters.length } });
    return { model: id, restarting: live.map((r) => r.id), adapters, notes };
  }

  private checkCompanion(path: string, role: 'mmproj' | 'draft'): string {
    const roots = [...new Set([...this.roots(), realpathSync(this.llmDir())])];
    const { real } = confine(path, roots);
    if (!statSync(real).isFile() || !real.toLowerCase().endsWith('.gguf')) throw new ApiError(400, 'invalid_request', `${role}: ${path} is not a GGUF file`);
    return path;
  }

  private managed(id: string): ManagedLlmModel {
    const model = this.ctx.config.value.models.llm.find((m) => m.id === id);
    if (!model) throw new ApiError(404, 'model_not_found', `no model named ${id}`);
    if (model.type === 'lora') throw new ApiError(400, 'invalid_request', `${id} is a LoRA adapter on ${model.base}: it has no file or replicas of its own`);
    if (model.type !== 'llama-server') throw new ApiError(400, 'invalid_request', `${id} is an external model: Moon-Pie does not manage its file or loading`);
    return model;
  }

  private running(id: string): boolean {
    return this.ctx.replicas.listReplicas().some((r) => r.model === id && r.state !== 'stopped' && r.state !== 'failed');
  }

  patch(id: string, body: unknown, actor: Principal | null): { model: LlmModel; applied: 'live' | 'restart_needed'; notes: string[] } {
    const parsed = ModelPatchSchema.safeParse(body ?? {});
    if (!parsed.success) throw new ApiError(400, 'invalid_request', `${parsed.error.issues[0]?.path.join('.') || 'body'}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    const patch: ModelPatch = parsed.data;
    const current = this.ctx.config.value.models.llm.find((m) => m.id === id);
    if (!current) throw new ApiError(404, 'model_not_found', `no model named ${id}`);
    const notes: string[] = [];
    let next: LlmModel;
    if (current.type === 'lora') {
      const allowed = ['label', 'aliases', 'enabled', 'ctx_per_slot', 'scale'] as const;
      const extra = Object.keys(patch).filter((key) => !(allowed as readonly string[]).includes(key));
      if (extra.length) throw new ApiError(400, 'invalid_request', `${extra[0]}: a LoRA adapter entry has no such setting (it runs on ${current.base})`);
      const { scale, ...fields } = patch;
      next = { ...current, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) } as LoraLlmModel;
      if (scale !== undefined) {
        next = { ...next, adapters: (next as LoraLlmModel).adapters.map((adapter) => ({ ...adapter, scale })) } as LoraLlmModel;
        notes.push(`Scale ${scale}: applies to the next request, no restart`);
      }
      if (patch.enabled !== undefined && patch.enabled !== current.enabled) notes.push(`${current.base} loads the adapter set it has at its next start ("restart to apply")`);
    } else if (current.type === 'external') {
      const allowed = ['label', 'aliases', 'enabled', 'ctx_per_slot'] as const;
      const extra = Object.keys(patch).filter((key) => !(allowed as readonly string[]).includes(key));
      if (extra.length) throw new ApiError(400, 'invalid_request', `${extra[0]}: an external model has no such setting`);
      next = { ...current, ...Object.fromEntries(allowed.filter((k) => patch[k] !== undefined).map((k) => [k, patch[k]])) } as LlmModel;
    } else {
      const { kv_type, mmproj, reestimate, draft, draft_enabled, ...fields } = patch;
      let model: ManagedLlmModel = { ...current, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) } as ManagedLlmModel;
      if (kv_type) model = { ...model, kv_cache_type: kv_type };
      if (mmproj === null) {
        const { mmproj: _drop, ...rest } = model;
        void _drop;
        model = rest as ManagedLlmModel;
      } else if (mmproj) model = { ...model, mmproj: this.checkCompanion(mmproj, 'mmproj') };
      const draftBefore = activeDraft(current.draft)?.model;
      if (draft === null) {
        const { draft: _drop, ...rest } = model;
        void _drop;
        model = rest as ManagedLlmModel;
      } else if (draft !== undefined) {
        const path = draft === 'auto' ? this.companion(model.gguf, 'draft') : this.checkCompanion(draft, 'draft');
        if (!path) throw new ApiError(400, 'invalid_request', `draft: no drafter (mtp, dflash, dspark, eagle, draft) was found beside ${basename(model.gguf)}`);
        const same = model.draft?.model === path ? model.draft : undefined;
        model = { ...model, draft: { ...same, enabled: same?.enabled ?? true, model: path, spec_type: same?.spec_type ?? draftSpecTypeOf(path) } };
        notes.push(`Draft model attached (${model.draft?.spec_type ?? draftSpecTypeOf(path)}): ${basename(path)}`);
      }
      if (draft_enabled !== undefined) {
        if (!model.draft) throw new ApiError(400, 'invalid_request', `draft_enabled: ${id} has no draft model; attach one with draft: "auto" or a path`);
        model = { ...model, draft: { ...model.draft, enabled: draft_enabled } };
        notes.push(draft_enabled ? 'Speculative decoding on' : 'Speculative decoding off: the drafter stays configured');
      }
      const draftAfter = activeDraft(model.draft)?.model;
      // The drafter's VRAM follows it (the estimator counts its file plus 10 %), unless the whole figure is re-estimated.
      if (!reestimate && draftBefore !== draftAfter && model.vram_mb > 0) {
        const mb = (path: string | undefined): number => Math.ceil((this.sizeOf(path) * 1.1) / (1024 * 1024));
        const next = Math.max(0, model.vram_mb - mb(draftBefore) + mb(draftAfter));
        if (next !== model.vram_mb) notes.push(`VRAM per replica ${next < model.vram_mb ? 'lowered' : 'raised'} by the drafter's ${Math.abs(next - model.vram_mb)} MiB: ${next} MiB`);
        model = { ...model, vram_mb: next };
      }
      if (reestimate) {
        try {
          const stat = statSync(model.gguf);
          const header = this.headers.read(realpathSync(model.gguf), stat, true);
          const fit = fitFor(fitModelOf(this.totalSize(model.gguf, stat.size), header.summary, { extraBytes: this.sizeOf(model.mmproj) + this.sizeOf(activeDraft(model.draft)?.model), quant: parseQuant(model.gguf)?.label ?? null }), this.hardware(), { ctx_per_slot: model.ctx_per_slot, parallel: model.parallel, ctx_total: model.ctx_total ?? null, kv_type: model.kv_cache_type });
          model = { ...model, vram_mb: vramMbFor(fit.estimate) };
          notes.push(`VRAM per replica re-estimated: ${model.vram_mb} MiB`);
        } catch (error) {
          notes.push(`VRAM was not re-estimated: ${errorMessage(error)}`);
        }
      }
      next = model;
    }
    try {
      this.ctx.config.patch({ models: { llm: this.ctx.config.value.models.llm.map((m) => (m.id === id ? next : m)) } });
    } catch (error) {
      throw new ApiError(400, 'invalid_request', `the change was refused: ${errorMessage(error)}`);
    }
    this.ctx.audit.record({ action: 'model.update', actor, target: id, detail: { fields: Object.keys(patch) } });
    if (next.type === 'lora') {
      const restart = patch.enabled !== undefined && patch.enabled !== current.enabled && this.running(next.base);
      return { model: next, applied: restart ? 'restart_needed' : 'live', notes };
    }
    let applied: 'live' | 'restart_needed' = this.running(id) ? 'restart_needed' : 'live';
    // Turning speculative decoding on or off reloads the model: its replicas drain (requests in flight finish) and
    // stop, and the scheduler starts them again with the new command line.
    const draftChanged = current.type === 'llama-server' && next.type === 'llama-server' && activeDraft(current.draft)?.model !== activeDraft(next.draft)?.model;
    const onlyDraft = Object.keys(patch).every((key) => key === 'draft' || key === 'draft_enabled' || key === 'reestimate');
    if (draftChanged && applied === 'restart_needed') {
      const live = this.ctx.replicas.listReplicas().filter((r) => r.model === id && r.state !== 'stopped' && r.state !== 'failed');
      for (const replica of live) void this.ctx.replicas.stopReplica(replica.id, { drain: true, cause: 'speculative decoding changed' }).catch(() => undefined);
      notes.push(`Reloading: ${live.length === 1 ? 'the running replica finishes its requests and stops' : `${live.length} running replicas finish their requests and stop`}; the model loads again with the new setting (at once when it is kept loaded, else on the next request)`);
      if (onlyDraft) applied = 'live';
    } else if (applied === 'restart_needed') notes.push('A replica is running with the old settings: they apply when it next loads (stop it to reload now)');
    return { model: next, applied, notes };
  }

  remove(id: string, deleteFile: boolean, actor: Principal | null): { removed: string; file_deleted: boolean; notes: string[] } {
    const current = this.ctx.config.value.models;
    const model = current.llm.find((m) => m.id === id);
    if (!model) throw new ApiError(404, 'model_not_found', `no model named ${id}`);
    const notes: string[] = [];
    let deleted = false;
    const adapters = current.llm.filter((m) => m.type === 'lora' && m.base === id);
    if (adapters.length) throw new ApiError(409, 'conflict', `LoRA adapters run on ${id}: remove ${adapters.map((m) => m.id).join(', ')} first`);
    if (model.type === 'lora') {
      if (deleteFile) throw new ApiError(400, 'invalid_request', `${id} is a LoRA adapter entry; its adapter file is kept (delete it from models/llm by hand)`);
      if (this.running(model.base)) notes.push(`${model.base} keeps the adapter loaded until it restarts ("restart to apply"); requests for ${id} stop at once`);
    }
    if (deleteFile) {
      if (model.type !== 'llama-server') throw new ApiError(400, 'invalid_request', `${id} is an external model: it has no file`);
      const others = current.llm.filter((m) => m.id !== id && m.type === 'llama-server' && m.gguf === model.gguf);
      if (others.length) throw new ApiError(409, 'conflict', `${basename(model.gguf)} is also used by ${others.map((m) => m.id).join(', ')}; the file was not deleted`);
      // Only files inside the models directory are ever deleted, whatever a symlink points at.
      const llmDir = this.ctx.paths.models;
      if (!inside(model.gguf, llmDir) || model.gguf.split('/').includes('..')) throw new ApiError(403, 'forbidden', `${model.gguf} is outside the models directory; Moon-Pie only deletes files it holds there`);
    }
    if (this.running(id)) {
      for (const replica of this.ctx.replicas.listReplicas().filter((r) => r.model === id)) void this.ctx.replicas.stopReplica(replica.id, { cause: 'model removed' }).catch(() => undefined);
      notes.push('Its running replicas are being stopped');
    }
    this.ctx.config.patch({ models: { llm: current.llm.filter((m) => m.id !== id), default_llm: current.default_llm === id ? null : current.default_llm } });
    if (deleteFile && model.type === 'llama-server') {
      const part = splitPart(model.gguf);
      const files = part ? Array.from({ length: part.count }, (_, i) => model.gguf.replace(/-\d{5}-of-(\d{5})\.gguf$/i, `-${String(i + 1).padStart(5, '0')}-of-$1.gguf`)) : [model.gguf];
      for (const file of files) rmSync(file, { force: true });
      deleted = true;
      notes.push(`Deleted ${files.length === 1 ? basename(model.gguf) : `${files.length} files`} from the models directory`);
    }
    this.tests.delete(id);
    this.saveTests();
    this.ctx.audit.record({ action: 'model.remove', actor, target: id, detail: { file_deleted: deleted } });
    return { removed: id, file_deleted: deleted, notes };
  }

  setDefault(id: string, actor: Principal | null): { default_llm: string } {
    const model = this.ctx.config.value.models.llm.find((m) => m.id === id);
    if (!model) throw new ApiError(404, 'model_not_found', `no model named ${id}`);
    if (!model.enabled) throw new ApiError(409, 'conflict', `${id} is disabled; enable it first`);
    this.ctx.config.patch({ models: { default_llm: id } });
    this.ctx.audit.record({ action: 'model.default', actor, target: id });
    return { default_llm: id };
  }

  async fixTemplate(id: string, body: unknown, actor: Principal | null): Promise<{ model: LlmModel; template_file: string; from: string; notes: string[] }> {
    const model = this.managed(id);
    const request = isRecord(body) ? body : {};
    const kind = request.template === 'chatml-tools' ? 'chatml-tools' : 'base';
    const repo = typeof request.template_repo === 'string' ? request.template_repo : null;
    const notes: string[] = [];
    const { text, from } = await this.toolTemplate(kind, repo, notes);
    const file = this.writeTemplate(id, text);
    const next = { ...model, extra_args: withTemplateFile(model.extra_args, file) };
    this.ctx.config.patch({ models: { llm: this.ctx.config.value.models.llm.map((m) => (m.id === id ? next : m)) } });
    this.ctx.audit.record({ action: 'model.template', actor, target: id, detail: { from } });
    if (this.running(id)) notes.push('A replica is running with the old template: it applies when it next loads');
    return { model: next, template_file: file, from, notes };
  }

  // ---- test load --------------------------------------------------------------------------------------------------

  private loadTests(): void {
    try {
      const stored = JSON.parse(readFileSync(join(this.ctx.paths.state, TEST_FILE), 'utf8')) as { tests?: ModelTest[] };
      for (const test of stored.tests ?? []) {
        if (test && typeof test.model === 'string') this.tests.set(test.model, test.state === 'loading' || test.state === 'testing' || test.state === 'queued' ? { ...test, state: 'failed', error: 'the server stopped during the test', finished_at: test.finished_at ?? nowS() } : test);
      }
    } catch {
      // no earlier tests
    }
  }

  private saveTests(): void {
    try {
      writeFileAtomic(join(this.ctx.paths.state, TEST_FILE), JSON.stringify({ version: 1, tests: [...this.tests.values()] }), 0o600);
    } catch (error) {
      this.ctx.log.warn({ error: errorMessage(error) }, 'could not save the model test results');
    }
  }

  getTest(id: string): ModelTest | null {
    return this.tests.get(id) ?? null;
  }

  /**
   * Load the model on a GPU that has room now (never evicting anything: no room, no test), send a short prompt and a
   * tool-call probe straight to the replica, read the VRAM it took (the pool's GPU reading before and after), write
   * the measurement into `vram_mb`, and unload the replica again if the test started it.
   */
  startTest(id: string, actor: Principal | null): ModelTest {
    const model = this.managed(id);
    const running = this.tests.get(id);
    if (running && (running.state === 'queued' || running.state === 'loading' || running.state === 'testing')) throw new ApiError(409, 'conflict', `a test of ${id} is already running`);
    if (!model.enabled) throw new ApiError(409, 'conflict', `${id} is disabled; enable it to test it`);
    const test: ModelTest = {
      id: `tst_${randomId(10).toLowerCase()}`, model: id, state: 'queued', gpu: null, started_at: nowS(), finished_at: null, load_s: null, tokens_per_s: null,
      prompt_tokens: null, completion_tokens: null, reply: null, tool_call: null, vram_estimate_mb: model.vram_mb || null, vram_measured_mb: null, vram_applied_mb: null, steps: [], error: null,
    };
    this.tests.set(id, test);
    const step = (text: string): void => {
      test.steps.push({ at: nowS(), text });
    };
    // Choose the GPU now, so a refusal is the answer to this request.
    const existing = this.ctx.replicas.listReplicas().find((r) => r.model === id && r.state === 'ready');
    let gpu: number | null = existing?.gpu ?? null;
    if (!existing && model.home.length > 0) {
      const hardware = this.hardware();
      const need = model.vram_mb || 0;
      const reserve = hardware.reserve_mb;
      const order = [...model.home, ...hardware.gpus.map((g) => g.index).filter((g) => !model.home.includes(g))];
      const room = order.map((index) => hardware.gpus.find((g) => g.index === index)).find((g) => g && !g.draining && g.vram_free_mb - reserve >= need);
      if (!room) {
        test.state = 'refused';
        test.finished_at = nowS();
        test.error = `no GPU has ${need} MiB free right now; a test load never evicts other work. Try again when a GPU is idle.`;
        this.saveTests();
        throw new ApiError(409, 'conflict', test.error);
      }
      gpu = room.index;
    }
    test.gpu = gpu;
    this.ctx.audit.record({ action: 'model.test', actor, target: id, detail: { gpu } });
    void this.runTest(model, test, existing?.id ?? null, step).catch((error: unknown) => {
      test.state = 'failed';
      test.error = errorMessage(error);
      test.finished_at = nowS();
      this.saveTests();
    });
    return test;
  }

  private gpuUsed(gpu: number | null): number | null {
    if (gpu === null) return null;
    try {
      const snapshot = monitorHooks(this.ctx).pool?.();
      const reading = snapshot?.gpus.find((g) => g.index === gpu);
      return reading && reading.vram_used_mb > 0 ? reading.vram_used_mb : null;
    } catch {
      return null;
    }
  }

  private async runTest(model: ManagedLlmModel, test: ModelTest, existingReplica: string | null, step: (text: string) => void): Promise<void> {
    const delay = this.hooks.measureDelayMs ?? 2500;
    const before = existingReplica ? null : this.gpuUsed(test.gpu);
    let startedHere: string | null = null;
    let outcome: 'passed' | 'failed' = 'failed';
    try {
      test.state = 'loading';
      let snapshot = existingReplica ? this.ctx.replicas.listReplicas().find((r) => r.id === existingReplica) ?? null : null;
      if (!snapshot) {
        step(`Loading on ${test.gpu === null ? 'the CPU' : `GPU ${test.gpu}`}`);
        const started = Date.now();
        snapshot = await this.ctx.replicas.ensureReplica(model.id, test.gpu, 'test load');
        startedHere = snapshot.id;
        test.load_s = snapshot.load_s ?? Math.round((Date.now() - started) / 100) / 10;
        step(`Loaded in ${test.load_s} s`);
      } else step(`Using the replica already loaded (${snapshot.id})`);
      if (!snapshot.port) throw new Error('the replica has no port');
      const base = `http://127.0.0.1:${snapshot.port}`;
      const authorization = this.ctx.replicas.authorizationFor(snapshot.id);
      test.state = 'testing';
      // A short prompt.
      const t0 = Date.now();
      const chat = await postJson(`${base}/v1/chat/completions`, authorization, {
        model: model.id, max_tokens: 64, temperature: 0,
        messages: [{ role: 'user', content: 'In one short sentence: what is the capital of France?' }],
      });
      const seconds = (Date.now() - t0) / 1000;
      const choice = (chat.choices as { message?: { content?: string; reasoning_content?: string } }[] | undefined)?.[0];
      test.reply = (choice?.message?.content || choice?.message?.reasoning_content || '').trim().slice(0, 400) || null;
      const usage = chat.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
      const timings = chat.timings as { predicted_per_second?: number } | undefined;
      test.prompt_tokens = usage?.prompt_tokens ?? null;
      test.completion_tokens = usage?.completion_tokens ?? null;
      test.tokens_per_s = timings?.predicted_per_second ? Math.round(timings.predicted_per_second * 10) / 10 : test.completion_tokens ? Math.round((test.completion_tokens / Math.max(0.001, seconds)) * 10) / 10 : null;
      step(`Answered ${test.completion_tokens ?? '?'} tokens at ${test.tokens_per_s ?? '?'} tokens/s`);
      // A tool-call probe.
      try {
        const probe = await postJson(`${base}/v1/chat/completions`, authorization, {
          model: model.id, max_tokens: 256, temperature: 0, tool_choice: 'required',
          tools: [{ type: 'function', function: { name: 'get_time', description: 'Get the current local time in a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
          messages: [{ role: 'user', content: 'What time is it in Paris right now? Use the tool.' }],
        });
        const call = (probe.choices as { message?: { tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[] | undefined)?.[0]?.message?.tool_calls?.[0];
        test.tool_call = call?.function?.name === 'get_time'
          ? { ok: true, detail: `called get_time(${(call.function.arguments ?? '').slice(0, 80)})` }
          : { ok: false, detail: 'the model answered without a tool call: its chat template may not support tools' };
      } catch (error) {
        test.tool_call = { ok: false, detail: `the tool-call request failed: ${errorMessage(error)}` };
      }
      step(test.tool_call.ok ? 'Tool calling works' : 'Tool calling did not work');
      // VRAM: the pool's reading once its probe has caught up.
      if (before !== null) {
        await sleep(delay);
        const after = this.gpuUsed(test.gpu);
        if (after !== null && after > before) {
          test.vram_measured_mb = after - before;
          const applied = Math.ceil((test.vram_measured_mb * 1.05) / 256) * 256;
          test.vram_applied_mb = applied;
          const current = this.ctx.config.value.models.llm;
          this.ctx.config.patch({ models: { llm: current.map((m) => (m.id === model.id && m.type === 'llama-server' ? { ...m, vram_mb: applied } : m)) } });
          step(`Measured ${test.vram_measured_mb} MiB on GPU ${test.gpu} (estimate ${test.vram_estimate_mb ?? '?'} MiB); vram_mb set to ${applied}`);
        } else step('VRAM could not be measured (no GPU reading)');
      }
      outcome = 'passed';
    } catch (error) {
      test.error = errorMessage(error);
      step(`Failed: ${test.error}`);
    } finally {
      if (startedHere) {
        await this.ctx.replicas.stopReplica(startedHere, { drain: true, cause: 'test load finished' }).catch(() => undefined);
        step('Unloaded');
      }
      // The final state only once the replica is gone, so a client that sees it can rely on the GPU being free again.
      test.state = outcome;
      test.finished_at = nowS();
      this.saveTests();
    }
  }
}

async function postJson(url: string, authorization: string | null, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

function emptySummary(): GgufSummary {
  return summarizeGguf({ version: 3, tensorCount: 0, kv: new Map(), headerBytes: 0, complete: false });
}

/** The first prose paragraph of a model card: no front matter, headings, HTML, images, tables or link-only lines. */
export function readmeSummary(readme: string): string | null {
  const body = readme.replace(/^---[\s\S]*?\n---\s*/, '');
  const paragraphs = body.replace(/<[^>]+>/g, ' ').split(/\n\s*\n/);
  for (const raw of paragraphs) {
    const text = raw.split('\n').filter((line) => !/^\s*(#|!\[|\||>|```|- \[|\* \[|\[!)/.test(line)).join(' ').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
    if (text.length >= 60 && /[a-z]/.test(text)) return text.length > 420 ? `${text.slice(0, 417).replace(/\s+\S*$/, '')}…` : text;
  }
  return null;
}
