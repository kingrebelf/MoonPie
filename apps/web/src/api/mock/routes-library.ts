/**
 * Mock of the model library (`apps/server/src/models/routes.ts`): the hardware profile of a pretend 4 × 32 GB server,
 * a Hugging Face catalogue built from real repository data (sizes and architecture as huggingface.co reported them on
 * 2026-11-24), recommendations, a folder tree to browse, chunked uploads, register / edit / remove and a test load
 * that walks its states on a timer. Fits are judged with the same estimator the server uses (`@moonpie/shared`).
 */
import {
  ManagedLlmModelSchema, baseModelsOf, draftSpecTypeOf, fitModelOf, makerOf, groupRepoFiles, judgeFit, parseQuant,
  type Config, type FitResult, type GgufMeta, type HardwareProfile, type HubRepo, type HubSearchItem, type InstalledModel, type LlmModel, type LocalBrowse, type LocalEntry,
  type LocalScan, type ModelDownload, type ModelLibrary, type ModelTest, type ModelUpload, type Recommendation, type RecommendedResponse, type RegisterModelResponse, type ReplicaSnapshot,
} from '../types';
import { err, json } from './router';
import type { Router } from './router';
import { recordAudit } from './state';

const HOME = '/home/moonpie/moonpie-data';
/** The MTP drafter of the mock's Qwen models (wired into the default model; found beside the others). */
export const MOCK_DRAFT = '/models/llm/Qwen3.8-27B-GGUF-mtp-Qwen3.8-27B-Q4_0.gguf';
const MOCK_DRAFT_BYTES = 1_470_000_000;
const LLM = `${HOME}/models/llm`;
const GB = 1e9;

interface MockRepo {
  id: string;
  family: string;
  params: number;
  pipeline: string | null;
  tags: string[];
  license: string;
  base: string | null;
  summary: string;
  downloads: number;
  likes: number;
  updated: string;
  gated?: boolean;
  template: { chars: number; tools: boolean };
  meta: Partial<GgufMeta>;
  variants: [string, number][];
  mmproj?: [string, number][];
  drafts?: [string, number][];
  uses: Recommendation['uses'];
  blurb: string;
  inUse?: boolean;
}

const QWEN_META: Partial<GgufMeta> = {
  architecture: 'qwen35', block_count: 65, kv_layers: 16, head_count: 24, head_count_kv: 4, key_length: 256, value_length: 256, embedding_length: 5120, vocab_size: 248320,
  full_attention_interval: 4, ssm_inner_size: 6144, ssm_state_size: 128, ssm_conv_kernel: 4, ssm_group_count: 16, nextn_predict_layers: 1, context_length: 262144,
};

const REPOS: MockRepo[] = [
  {
    id: 'unsloth/Qwen3.8-27B-GGUF', family: 'qwen', params: 27_320_697_856, pipeline: 'image-text-to-text', tags: ['gguf', 'qwen', 'unsloth', 'imatrix', 'conversational'], license: 'apache-2.0',
    base: 'Qwen/Qwen3.8-27B', summary: 'Unsloth Dynamic 3.1 GGUFs of Qwen3.8 27B: strong general chat, code and tool use, a vision projector and an MTP head for speculative decoding.', downloads: 7_848_375, likes: 7052,
    updated: '2026-11-12T02:15:52.000Z', template: { chars: 9993, tools: true }, meta: QWEN_META, uses: ['general', 'coding', 'reasoning', 'vision'], inUse: true,
    blurb: "The server's default model: strong general chat, code and tool use, with a vision projector and an MTP draft head for faster replies.",
    variants: [['BF16', 54.66], ['UD-Q8_K_XL', 31.46], ['Q8_0', 29.05], ['UD-Q6_K_XL', 25.30], ['UD-Q6_K', 21.98], ['UD-Q5_K_XL', 20.98], ['UD-Q5_K_M', 19.87], ['UD-Q4_K_XL', 17.66], ['UD-Q4_K_M', 16.56], ['Q4_0', 16.06], ['UD-IQ4_XS', 14.35], ['UD-Q3_K_XL', 13.15], ['UD-IQ3_S', 12.04], ['UD-Q2_K_XL', 9.95], ['UD-IQ2_XXS', 7.21]],
    mmproj: [['mmproj-BF16.gguf', 0.93], ['mmproj-F16.gguf', 0.93]], drafts: [['MTP/mtp-Qwen3.8-27B-Q4_0.gguf', 1.37]],
  },
  {
    id: 'OBLITERATUS/Qwen3.8-27B-OBLITERATED', family: 'qwen', params: 27_320_697_856, pipeline: 'text-generation', tags: ['gguf', 'abliterated', 'uncensored', 'qwen3.8'], license: 'apache-2.0',
    base: 'Qwen/Qwen3.8-27B', summary: 'Qwen3.8 27B with its refusal directions removed by iterative refinement. GGUFs from Q2_K to Q8_0 and a vision projector.', downloads: 412_903, likes: 1810,
    updated: '2026-10-30T11:02:00.000Z', template: { chars: 506, tools: false }, meta: QWEN_META, uses: ['uncensored', 'general'], inUse: true,
    blurb: "The server's uncensored default. Its GGUFs ship a short chat template without tools; adding it puts the base model's template in.",
    variants: [['Q8_0', 29.05], ['Q6_K', 22.43], ['Q5_K_M', 19.54], ['Q4_K_M', 16.81], ['IQ4_XS', 15.42], ['Q3_K_M', 13.50], ['Q2_K', 10.86]], mmproj: [['mmproj-model-bf16.gguf', 0.93]],
  },
  {
    id: 'unsloth/gemma-4-26B-A4B-it-GGUF', family: 'gemma', params: 25_233_142_046, pipeline: 'image-text-to-text', tags: ['gguf', 'gemma4', 'google', 'vision'], license: 'apache-2.0',
    base: 'google/gemma-4-26B-A4B-it', summary: "Google's mixture-of-experts Gemma 4 with 4B active parameters: quick, multilingual, and it reads images.", downloads: 4_032_247, likes: 1332,
    updated: '2026-07-17T13:00:49.000Z', template: { chars: 18922, tools: true }, uses: ['general', 'vision'],
    blurb: "Google's mixture-of-experts Gemma 4 with 4B active parameters: quick, multilingual, reads images.",
    meta: { architecture: 'gemma4', block_count: 30, kv_layers: 30, head_count: 16, head_count_kv: 8, key_length: 512, value_length: 512, embedding_length: 2816, vocab_size: 262144, sliding_window: 1024, swa_layers: 25, expert_count: 128, expert_used_count: 8, context_length: 262144 },
    variants: [['Q8_0', 26.86], ['UD-Q6_K', 23.17], ['UD-Q5_K_S', 18.85], ['UD-Q4_K_XL', 17.01], ['MXFP4', 16.55], ['UD-IQ4_XS', 13.60], ['UD-Q3_K_M', 12.73]], mmproj: [['mmproj-F16.gguf', 1.19]],
  },
  {
    id: 'unsloth/gpt-oss-20b-GGUF', family: 'gpt-oss', params: 20_914_757_184, pipeline: 'text-generation', tags: ['gguf', 'gpt-oss', 'reasoning'], license: 'apache-2.0', base: 'openai/gpt-oss-20b',
    summary: "OpenAI's open-weight reasoning model: 21B parameters as a mixture of experts, with tool calling.", downloads: 599_648, likes: 980, updated: '2026-08-02T09:00:00.000Z',
    template: { chars: 16211, tools: true }, uses: ['reasoning', 'small'], blurb: "OpenAI's open-weight reasoning model: 21B parameters as a mixture of experts, about 12 GB.",
    meta: { architecture: 'gpt-oss', block_count: 24, kv_layers: 24, head_count: 64, head_count_kv: 8, key_length: 64, value_length: 64, embedding_length: 2880, vocab_size: 201088, sliding_window: 128, swa_layers: 12, expert_count: 32, expert_used_count: 4, context_length: 131072 },
    variants: [['F16', 13.79], ['Q8_0', 12.11], ['Q6_K', 12.04], ['Q4_K_M', 11.62]],
  },
  {
    id: 'unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF', family: 'mistral', params: 23_572_403_200, pipeline: 'text-generation', tags: ['gguf', 'mistral', 'code'], license: 'apache-2.0',
    base: 'mistralai/Devstral-Small-2-24B-Instruct-2512', summary: "Mistral's coding-agent model, trained for tool use in real repositories, with a 384k context.", downloads: 156_289, likes: 402,
    updated: '2026-06-10T08:00:00.000Z', template: { chars: 7200, tools: true }, uses: ['coding'], blurb: "Mistral's coding-agent model: trained for tool use in repositories.",
    meta: { architecture: 'mistral3', block_count: 40, kv_layers: 40, head_count: 32, head_count_kv: 8, key_length: 128, value_length: 128, embedding_length: 5120, vocab_size: 131072, context_length: 393216 },
    variants: [['Q8_0', 25.06], ['Q6_K', 19.35], ['Q5_K_M', 16.76], ['Q4_K_M', 14.33], ['UD-Q3_K_XL', 11.85]],
  },
  {
    id: 'unsloth/Llama-3.2-3B-Instruct-GGUF', family: 'llama', params: 3_212_749_888, pipeline: 'text-generation', tags: ['gguf', 'llama', 'meta'], license: 'llama3.2', base: 'meta-llama/Llama-3.2-3B-Instruct',
    summary: "Meta's small instruct model: tiny, fast and tool-capable.", downloads: 177_462, likes: 310, updated: '2025-03-01T00:00:00.000Z', gated: true,
    template: { chars: 3800, tools: true }, uses: ['small'], blurb: "Meta's small instruct model: tiny, fast, tool-capable.",
    meta: { architecture: 'llama', block_count: 28, kv_layers: 28, head_count: 24, head_count_kv: 8, key_length: 128, value_length: 128, embedding_length: 3072, vocab_size: 128256, context_length: 131072 },
    variants: [['Q8_0', 3.42], ['Q6_K', 2.64], ['Q4_K_M', 2.02]],
  },
];

const EMPTY_META: GgufMeta = {
  architecture: null, type: 'model', name: null, size_label: null, file_type: null, block_count: null, context_length: null, embedding_length: null, head_count: null, head_count_kv: null,
  kv_layers: null, key_length: null, value_length: null, sliding_window: null, swa_layers: 0, ssm_inner_size: null, ssm_state_size: null, ssm_conv_kernel: null, ssm_group_count: null,
  token_embd_bytes: null, expert_count: null, expert_used_count: null, full_attention_interval: null, nextn_predict_layers: null, vocab_size: null, chat_template_chars: null, template_has_tools: null, complete: true,
};
const metaOf = (repo: MockRepo, complete = false): GgufMeta => ({ ...EMPTY_META, ...repo.meta, name: repo.id.split('/')[1] ?? null, chat_template_chars: repo.template.chars, template_has_tools: repo.template.tools, complete });

function flags(repo: MockRepo): HubSearchItem['flags'] {
  return {
    vision: !!repo.mmproj?.length || repo.pipeline === 'image-text-to-text', tools: repo.template.tools, uncensored: repo.uses.includes('uncensored'),
    coding: repo.uses.includes('coding'), reasoning: repo.uses.includes('reasoning'), moe: (repo.meta.expert_count ?? 0) > 0,
  };
}

export interface LibraryDeps {
  config: () => Config;
  applyPatch: (patch: unknown) => Response | null;
  now: () => number;
  empty: boolean;
  download: (id: string) => ModelDownload | undefined;
  replicas: () => ReplicaSnapshot[];
}

const makerOfRepo = (r: MockRepo): string | null => makerOf({ id: r.id, family: r.family, baseModels: baseModelsOf(r.base) });
const MOCK_FAMILIES: [RegExp, string][] = [[/qwen/, 'qwen'], [/llama/, 'llama'], [/gemma/, 'gemma'], [/mistral|devstral/, 'mistral'], [/phi-?\d/, 'phi'], [/deepseek/, 'deepseek'], [/gpt-oss/, 'gpt-oss'], [/glm/, 'glm']];
const installedMaker = (text: string): { family: string; maker: string | null } => {
  const family = MOCK_FAMILIES.find(([re]) => re.test(text.toLowerCase()))?.[1] ?? 'other';
  return { family, maker: makerOf({ id: text.split(' ')[0] ?? '', family }) };
};

/**
 * Makers' logos. The mock has no pictures of its own (no brand marks in the repository): a page, a test or a
 * screenshot script can hand some in as `window.__moonpieMockLogos = { name: 'data:image/png;base64,...' }`.
 * Anything else answers 404, so the initials show, as on a server that is offline.
 */
function mockLogo(name: string): Response | null {
  const logos = (globalThis as { __moonpieMockLogos?: Record<string, string> }).__moonpieMockLogos;
  const url = logos?.[name] ?? logos?.[name.toLowerCase()] ?? Object.entries(logos ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  const m = url ? /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(url) : null;
  if (!m) return null;
  const bytes = Uint8Array.from(atob(m[2] ?? ''), (c) => c.charCodeAt(0));
  return new Response(bytes, { status: 200, headers: { 'Content-Type': m[1] ?? 'image/png', 'Cache-Control': 'private, max-age=86400' } });
}

export function registerLibrary(router: Router, deps: LibraryDeps): void {
  const tests = new Map<string, ModelTest & { t0: number }>();
  const uploads: ModelUpload[] = [];
  let serial = 0;

  const hardware = (): HardwareProfile => {
    const s = deps.config().settings.models;
    const used = [20400 + 1300, 24000, 22500, 9000 + 20400 - 12000];
    return {
      source: 'pool',
      gpus: [0, 1, 2, 3].map((index) => ({
        index, name: 'Tesla V100-SXM2-32GB', vram_total_mb: 32768, vram_free_mb: Math.max(0, 32768 - (used[index] ?? 0)), draining: false,
        residents: index === 0 ? [{ replica: 'qwen3.8-27b@gpu0', model: 'qwen3.8-27b', vram_mb: 20400 }] : index === 1 ? [{ replica: '3d@gpu1', model: '3d', vram_mb: 24000 }] : index === 2 ? [{ replica: 'image@gpu2', model: 'image', vram_mb: 22500 }] : [{ replica: 'qwen3.8-27b-uncensored@gpu3', model: 'qwen3.8-27b-uncensored', vram_mb: 20400 }],
      })),
      gpu_count: 4,
      summary: '4 × 32 GB',
      host: { ram_total_mb: 257_000, ram_available_mb: 201_340, ram_reserve_mb: 4096 },
      disk: { models_dir: `${HOME}/models`, free_bytes: 243_000_000_000, total_bytes: 1_000_000_000_000, reserve_bytes: s.disk_reserve_mb * 1048576 },
      split_allowed: false,
      split_note: 'Moon-Pie runs each LLM replica on one GPU (CUDA_VISIBLE_DEVICES holds one card), so a model must fit one GPU. Several GPUs give more replicas, not a bigger model.',
      defaults: { ctx_per_slot: s.default_ctx_per_slot, parallel: s.default_parallel, kv_type: s.default_kv_type },
      reserve_mb: s.gpu_reserve_mb,
    };
  };
  const fit = (repo: MockRepo, label: string, bytes: number): FitResult => judgeFit(fitModelOf(bytes, repo.meta, { quant: label }), hardware(), { label });
  const onDisk = (name: string): boolean => name === 'Qwen3.8-27B-Q4_K_M.gguf' || name === 'Qwen3.8-27B-OBLITERATED-Q4_K_M.gguf';

  router.get('/api/models/hardware', () => json(hardware()));
  router.post('/api/models/fit', (ctx) => {
    const bytes = Number(ctx.body['file_bytes']);
    if (!Number.isFinite(bytes) || bytes < 1) return err(400, 'invalid_request', 'file_bytes: Too small: expected number to be >=1');
    return json(judgeFit(fitModelOf(bytes, (ctx.body['meta'] ?? null) as Partial<GgufMeta> | null, { quant: typeof ctx.body['quant'] === 'string' ? ctx.body['quant'] : null }), hardware()));
  });

  router.get('/api/models/hub/search', (ctx) => {
    const q = (ctx.query.get('q') ?? '').toLowerCase();
    const sort = ctx.query.get('sort') ?? 'downloads';
    if (!['downloads', 'trending', 'recent', 'likes'].includes(sort)) return err(400, 'invalid_request', 'sort: one of downloads, trending, recent, likes');
    const limit = Number(ctx.query.get('limit') ?? 30) || 30;
    const list = deps.empty ? [] : REPOS.filter((r) => !q || r.id.toLowerCase().includes(q) || r.tags.some((t) => t.includes(q)));
    const sorted = [...list].sort((a, b) => (sort === 'likes' ? b.likes - a.likes : sort === 'recent' ? b.updated.localeCompare(a.updated) : b.downloads - a.downloads));
    const results: HubSearchItem[] = sorted.slice(0, limit).map((r) => ({
      id: r.id, author: r.id.split('/')[0] ?? '', name: r.id.split('/')[1] ?? r.id, downloads: r.downloads, likes: r.likes, updated_at: r.updated, pipeline_tag: r.pipeline, gated: !!r.gated,
      tags: r.tags, flags: flags(r), family: r.family, maker: makerOfRepo(r), params: r.params, gguf_bytes: Math.round((r.variants.find(([l]) => /Q4_K_M/.test(l))?.[1] ?? r.variants[0]?.[1] ?? 0) * GB),
      fit_hint: judgeFit(fitModelOf((r.params * 4.89) / 8, null, { quant: 'Q4_K_M' }), hardware()).verdict,
    }));
    return json({ results, query: { q: ctx.query.get('q') ?? '', sort: sort as 'downloads', author: ctx.query.get('author') || null, limit }, cached_s: 0 });
  });

  router.get('/api/models/hub/recommended', (ctx) => {
    const use = ctx.query.get('use');
    const hw = hardware();
    const items: Recommendation[] = REPOS.filter((r) => !use || r.uses.includes(use as Recommendation['uses'][number])).map((r) => {
      const judged = r.variants.map(([label, size]) => ({ label, size: size * GB, fit: fit(r, label, size * GB), bits: parseQuant(`x-${label}.gguf`)?.bits ?? 4.5 })).filter((v) => v.bits <= 8.6);
      const best = judged.find((v) => v.fit.verdict === 'fits_one_gpu') ?? null;
      const split = judged.find((v) => v.fit.verdict === 'fits_split' && (!best || v.bits > best.bits)) ?? null;
      const chosen = best ?? judged[judged.length - 1] ?? null;
      const score = (best ? 10 : 0) + (chosen ? Math.min(chosen.bits, 8.6) / 8.6 * 3 : 0) + Math.min(1, Math.log10(r.downloads + 1) / 7) * 2 + (r.inUse ? 0.5 : 0);
      return {
        repo: r.id, title: r.id.split('/')[1]?.replace(/-GGUF$/i, '').replace(/-/g, ' ') ?? r.id, family: r.family, maker: makerOfRepo(r), uses: r.uses, blurb: r.blurb, current_default: !!r.inUse,
        variant: chosen?.label ?? null, size: chosen?.size ?? null, fit: chosen?.fit ?? null,
        reason: best ? `${best.label} fits one 32 GB GPU with ${best.fit.parallel}×${best.fit.ctx_per_slot / 1024}k context, ${(best.fit.estimate.total_mb / 1024).toFixed(1)} GB est.` : 'Too big for one GPU at the default context.',
        split_option: split ? { variant: split.label, gpus: split.fit.gpus_needed, total_mb: split.fit.estimate.total_mb } : null,
        downloads: r.downloads, likes: r.likes, flags: flags(r), live: true, score: Math.round(score * 100) / 100,
      };
    }).sort((a, b) => b.score - a.score);
    return json({ hardware: hw.summary, ctx_per_slot: hw.defaults.ctx_per_slot, parallel: hw.defaults.parallel, items, errors: [] } satisfies RecommendedResponse);
  });

  router.get('/api/models/makers/:name/logo', (ctx) => mockLogo(ctx.params['name'] ?? '') ?? err(404, 'not_found', `${ctx.params['name'] ?? ''} is not a known model maker`));
  router.get('/api/models/hub/avatars/:name', (ctx) => mockLogo(ctx.params['name'] ?? '') ?? err(404, 'not_found', `${ctx.params['name'] ?? ''} has no logo on Hugging Face`));

  router.get('/api/models/hub/repo/:owner/:name', (ctx) => {
    const id = `${ctx.params['owner'] ?? ''}/${ctx.params['name'] ?? ''}`;
    const r = REPOS.find((x) => x.id === id);
    if (!r) return err(404, 'not_found', `${id} was not found on Hugging Face`);
    const sha = '4af51b3542f775b0a8e4b310bfb3f17e01c306c9';
    const url = (path: string) => `https://huggingface.co/${id}/resolve/${sha}/${path}`;
    const stem = (r.id.split('/')[1] ?? 'model').replace(/-GGUF$/i, '');
    const grouped = groupRepoFiles(r.variants.map(([label, size]) => ({ path: label === 'BF16' ? `BF16/${stem}-BF16-00001-of-00002.gguf` : `${stem}-${label}.gguf`, size: Math.round(size * GB) })));
    let recommendedDone = false;
    const variants = r.variants.map(([label, size]) => {
      const files = label === 'BF16'
        ? [{ path: `BF16/${stem}-BF16-00001-of-00002.gguf`, size: Math.round(size * GB * 0.91), url: url(`BF16/${stem}-BF16-00001-of-00002.gguf`) }, { path: `BF16/${stem}-BF16-00002-of-00002.gguf`, size: Math.round(size * GB * 0.09), url: url(`BF16/${stem}-BF16-00002-of-00002.gguf`) }]
        : [{ path: `${stem}-${label}.gguf`, size: Math.round(size * GB), url: url(`${stem}-${label}.gguf`) }];
      const quant = parseQuant(`x-${label}.gguf`);
      const bytes = Math.round(size * GB);
      const f = fit(r, label, bytes);
      const bits = Math.round(((bytes * 8) / r.params) * 100) / 100;
      const recommended = !recommendedDone && f.verdict === 'fits_one_gpu' && (quant?.bits ?? 4.5) <= 8.6;
      if (recommended) recommendedDone = true;
      return {
        id: label, quant: quant?.label ?? null, files, size: bytes, split: files.length > 1, bits, bits_measured: true, tier: quant?.tier ?? null, quality: quant?.note ?? 'Unknown quantisation',
        fit: f, recommended, installed: files.every((file) => onDisk(file.path.split('/').pop() ?? '')),
      };
    });
    void grouped;
    const noTools = !r.template.tools;
    const body: HubRepo = {
      id, author: id.split('/')[0] ?? '', name: id.split('/')[1] ?? id, sha, pipeline_tag: r.pipeline, license: r.license, gated: !!r.gated,
      gated_note: r.gated ? 'This repository is gated: accept its terms on huggingface.co and put a token of that account in secrets/hf-token (mode 0600) before downloading.' : null,
      base_model: r.base, tags: r.tags, flags: flags(r), family: r.family, maker: makerOfRepo(r), downloads: r.downloads, likes: r.likes, updated_at: r.updated, params: r.params, summary: r.summary, meta: metaOf(r),
      template: {
        chars: r.template.chars, has_tools: r.template.tools, source: 'hub',
        warning: noTools ? `This chat template has no tools: tool calls (agents, function calling) will not work with it. (${r.template.chars} characters)` : null,
        fixes: noTools ? [{ id: 'base', label: `Use the template of ${r.base ?? 'the base model'}`, detail: 'Fetched from Hugging Face when the model is registered and stored under models/templates/.' }, { id: 'chatml-tools', label: 'Use a known-good ChatML template with tools', detail: 'The Qwen2.5 / Hermes <tool_call> format. Right for Qwen-family models; check the output of other families.' }] : [],
      },
      variants,
      mmproj: (r.mmproj ?? []).map(([path, size]) => ({ path, size: Math.round(size * GB), url: url(path), quant: parseQuant(path)?.label ?? null })),
      drafts: (r.drafts ?? []).map(([path, size]) => ({ path, size: Math.round(size * GB), url: url(path), quant: parseQuant(path)?.label ?? null })),
      hardware: '4 × 32 GB', hf_token_configured: false, cached_s: 0,
    };
    return json(body);
  });

  // ---- local files ----
  const MUSE = '/home/moonpie/models/Muse-Glimmer-30B-GGUF';
  const tree: Record<string, LocalEntry[]> = {};
  const file = (dir: string, name: string, size: number, meta: Partial<GgufMeta> | null, role: LocalEntry['role'] = 'model'): LocalEntry => ({
    name, path: `${dir}/${name}`, type: 'gguf', size, modified_at: deps.now() - 86_400 * 3, link: false, role, quant: parseQuant(name)?.label ?? null,
    meta: meta ? { ...EMPTY_META, ...meta, complete: false } : null, error: null, registered_as: null,
  });
  const folder = (dir: string, name: string): LocalEntry => ({ name, path: `${dir}/${name}`, type: 'dir', size: null, modified_at: deps.now() - 86_400, link: false, role: null, quant: null, meta: null, error: null, registered_as: null });
  tree[`${HOME}/models`] = [folder(`${HOME}/models`, 'llm'), folder(`${HOME}/models`, 'templates')];
  tree[LLM] = [file(LLM, 'Qwen3.8-27B-Q4_K_M.gguf', 18_973_870_432, QWEN_META), file(LLM, 'Qwen3.8-27B-OBLITERATED-Q4_K_M.gguf', 16_810_705_952, QWEN_META), file(LLM, 'Qwen3.8-27B-mmproj-f16.gguf', 931_145_888, { architecture: 'clip', type: 'mmproj' }, 'mmproj')];
  tree[`${HOME}/models/templates`] = [];
  tree['/home/moonpie/models'] = [folder('/home/moonpie/models', 'Muse-Glimmer-30B-GGUF'), folder('/home/moonpie/models', 'Qwen3.6-35B-A3B-MTP-GGUF')];
  const museMeta: Partial<GgufMeta> = { architecture: 'muse-glimmer', block_count: 52, kv_layers: 52, head_count: 32, head_count_kv: 2, key_length: 128, value_length: 128, embedding_length: 6656, vocab_size: 202048, sliding_window: 2048, swa_layers: 39, context_length: 131072, template_has_tools: true, chat_template_chars: 9992 };
  tree[MUSE] = [file(MUSE, 'Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf', 16_756_683_904, museMeta), file(MUSE, 'dflash-Muse-Glimmer-30B-Q4_K_M.gguf', 1_631_208_128, museMeta, 'draft')];
  const QW36 = '/home/moonpie/models/Qwen3.6-35B-A3B-MTP-GGUF';
  const qw36Meta: Partial<GgufMeta> = { architecture: 'qwen35moe', block_count: 41, kv_layers: 10, head_count: 16, head_count_kv: 2, key_length: 256, value_length: 256, embedding_length: 2048, vocab_size: 248320, full_attention_interval: 4, ssm_inner_size: 4096, ssm_state_size: 128, ssm_conv_kernel: 4, ssm_group_count: 16, expert_count: 256, expert_used_count: 8, nextn_predict_layers: 1, context_length: 262144, template_has_tools: true, chat_template_chars: 8057 };
  tree[QW36] = [file(QW36, 'Qwen3.6-35B-A3B-UD-Q4_K_M.gguf', 22_663_387_424, qw36Meta)];
  const roots = [`${HOME}/models`, '/home/moonpie/models'];
  const registered = (): Map<string, string> => new Map(deps.config().models.llm.flatMap((m) => (m.type === 'llama-server' ? [[m.gguf, m.id] as [string, string], ...(m.mmproj ? [[m.mmproj, m.id] as [string, string]] : [])] : [])));
  const withRegistered = (e: LocalEntry): LocalEntry => ({ ...e, registered_as: registered().get(e.path) ?? registered().get(e.path.replace(`${HOME}/models/llm/`, '/models/llm/')) ?? null });

  router.get('/api/models/local/browse', (ctx) => {
    const path = ctx.query.get('path');
    if (!path) {
      return json({ roots, root: null, path: null, parent: null, entries: roots.map((r) => ({ ...folder('', r), name: r, path: r })), truncated: false } satisfies LocalBrowse);
    }
    const root = roots.find((r) => path === r || path.startsWith(`${r}/`));
    if (!root) return err(403, 'forbidden', `${path} is outside the folders the model library may read (settings.models.local_roots)`);
    const entries = tree[path];
    if (!entries) return err(404, 'not_found', `${path} does not exist`);
    return json({ roots, root, path, parent: path === root ? null : path.slice(0, path.lastIndexOf('/')), entries: entries.map(withRegistered), truncated: false } satisfies LocalBrowse);
  });
  router.post('/api/models/local/scan', () => {
    const groups: LocalScan['groups'] = [];
    for (const [dir, entries] of Object.entries(tree)) {
      for (const e of entries) {
        if (e.type !== 'gguf' || e.role !== 'model') continue;
        const meta = e.meta;
        groups.push({
          id: e.path, dir, label: e.name.replace(/\.gguf$/, ''), quant: e.quant, files: [{ path: e.path, size: e.size ?? 0 }], size: e.size ?? 0, split: false, meta,
          mmproj: entries.filter((x) => x.role === 'mmproj').map((x) => ({ path: x.path, size: x.size ?? 0 })), drafts: entries.filter((x) => x.role === 'draft').map((x) => ({ path: x.path, size: x.size ?? 0 })),
          fit: judgeFit(fitModelOf(e.size ?? 0, meta, { quant: e.quant }), hardware()), registered_as: withRegistered(e).registered_as, error: null,
        });
      }
    }
    recordAudit('model.local_scan', null, { roots: roots.length, groups: groups.length });
    return json({ roots, groups, scanned_dirs: Object.keys(tree).length, truncated: false, elapsed_ms: 41 } satisfies LocalScan);
  });

  // ---- uploads ----
  const chunkBytes = (): number => deps.config().settings.models.upload_chunk_bytes;
  const uploadView = (u: ModelUpload): ModelUpload => ({ ...u, chunk_bytes: chunkBytes() });
  router.get('/api/models/uploads', () => json({ uploads: uploads.map(uploadView), max_bytes: deps.config().settings.models.upload_max_bytes, chunk_bytes: chunkBytes() }));
  router.post('/api/models/uploads', (ctx) => {
    const filename = typeof ctx.body['filename'] === 'string' ? ctx.body['filename'] : '';
    const size = Number(ctx.body['size']);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,190}\.gguf$/.test(filename)) return err(400, 'invalid_request', 'filename: use letters, digits, dot, dash and underscore, ending in .gguf (no folders)');
    if (!Number.isInteger(size) || size < 1) return err(400, 'invalid_request', 'size: Too small: expected number to be >=1');
    if (size > deps.config().settings.models.upload_max_bytes) return err(413, 'payload_too_large', `the file is ${size} bytes; uploads may be at most ${deps.config().settings.models.upload_max_bytes} bytes (settings.models.upload_max_bytes)`);
    const t = deps.now();
    const u: ModelUpload = {
      id: `up_${(++serial).toString(36).padStart(12, '0')}`, filename, size, received: 0, state: 'receiving', chunk_bytes: chunkBytes(), sha256: null,
      expected_sha256: typeof ctx.body['sha256'] === 'string' ? ctx.body['sha256'].toLowerCase() : null, path: null, meta: null, error: null, created_at: t, updated_at: t, created_by: 'user:usr_owner', registered: null,
    };
    uploads.unshift(u);
    recordAudit('model.upload_start', filename, { id: u.id, size });
    return json(uploadView(u), 201);
  });
  router.get('/api/models/uploads/:id', (ctx) => {
    const u = uploads.find((x) => x.id === ctx.params['id']);
    return u ? json(uploadView(u)) : err(404, 'not_found', `no upload ${ctx.params['id'] ?? ''}`);
  });
  router.put('/api/models/uploads/:id', (ctx) => {
    const u = uploads.find((x) => x.id === ctx.params['id']);
    if (!u) return err(404, 'not_found', `no upload ${ctx.params['id'] ?? ''}`);
    if (u.state !== 'receiving') return err(409, 'conflict', `upload ${u.id} is ${u.state}; it takes no more data`);
    const offset = Number(ctx.query.get('offset'));
    if (!Number.isInteger(offset) || offset < 0) return err(400, 'invalid_request', 'offset: the byte offset of this chunk (?offset=)');
    if (offset !== u.received) return err(409, 'conflict', `the server has ${u.received} bytes of this upload; send the chunk at offset=${u.received}`);
    // The mock transport cannot read a Blob body synchronously; it passes its size in a header.
    const bytes = Number(ctx.headers.get('x-mock-body-bytes') ?? 0);
    if (bytes > chunkBytes()) return err(413, 'payload_too_large', `a chunk may be at most ${chunkBytes()} bytes (settings.models.upload_chunk_bytes)`);
    if (offset + bytes > u.size) return err(400, 'invalid_request', `the chunk runs past the announced size of ${u.size} bytes`);
    u.received += bytes;
    u.updated_at = deps.now();
    if (u.received === u.size) {
      u.state = 'complete';
      u.sha256 = '9'.repeat(64);
      u.path = `${LLM}/${u.filename}`;
      u.meta = { ...EMPTY_META, ...QWEN_META, name: u.filename.replace(/\.gguf$/, ''), file_type: parseQuant(u.filename)?.label ?? null, chat_template_chars: 8952, template_has_tools: true };
      recordAudit('model.upload_complete', u.filename, { id: u.id, size: u.size });
    }
    return json(uploadView(u));
  });
  router.delete('/api/models/uploads/:id', (ctx) => {
    const at = uploads.findIndex((x) => x.id === ctx.params['id']);
    if (at < 0) return err(404, 'not_found', `no upload ${ctx.params['id'] ?? ''}`);
    const [u] = uploads.splice(at, 1);
    if (!u) return err(404, 'not_found', 'gone');
    return json({ ...uploadView(u), state: u.state === 'receiving' ? 'cancelled' : u.state });
  });

  // ---- installed, register, edit, remove ----
  const findModel = (id: string): LlmModel | undefined => deps.config().models.llm.find((m) => m.id === id);
  /** Adapters the mock's replicas were "started" with, per base (a new one is pending until apply-adapters). */
  const loadedAdapters = new Map<string, string[]>();
  const filesFor = (baseId: string): string[] => [...new Set(deps.config().models.llm.flatMap((m) => (m.type === 'lora' && m.enabled && m.base === baseId ? m.adapters.map((a) => a.gguf) : [])))];
  const adapterState = (model: LlmModel): InstalledModel['adapters'] => {
    const baseId = model.type === 'lora' ? model.base : model.id;
    const live = deps.replicas().some((r) => r.model === baseId && r.state !== 'stopped');
    const loaded = loadedAdapters.get(baseId) ?? [];
    if (model.type === 'lora') {
      const files = model.adapters.map((a) => a.gguf);
      const has = live && files.every((f) => loaded.includes(f));
      return { files, loaded: has, pending_restart: live && !has, base: model.base };
    }
    if (model.type !== 'llama-server') return null;
    const files = filesFor(model.id);
    if (!files.length && !loaded.length) return null;
    const same = files.length === loaded.length && files.every((f, i) => loaded[i] === f);
    return { files, loaded: live && same && files.length > 0, pending_restart: live && !same, base: null };
  };
  router.post('/api/models/llm/adapters', (ctx) => {
    const base = findModel(String(ctx.body['base'] ?? ''));
    const gguf = String(ctx.body['gguf'] ?? '');
    if (!base) return err(404, 'model_not_found', `base: no model named ${String(ctx.body['base'] ?? '')}`);
    if (base.type !== 'llama-server') return err(400, 'invalid_request', `base: ${base.id} is not a managed model`);
    if (!/\.gguf$/i.test(gguf)) return err(400, 'invalid_request', 'gguf: not a GGUF file');
    if (/0\.6b/i.test(gguf) && !/0\.6b/i.test(base.gguf)) return err(422, 'invalid_request', `Hidden sizes differ: the adapter was made for qwen3, hidden size 1024, 28 layers; ${base.id} is qwen35, hidden size 5120, 64 layers.`);
    const id = typeof ctx.body['id'] === 'string' && ctx.body['id'] ? ctx.body['id'] : `${base.id}-${(gguf.split('/').pop() ?? 'lora').replace(/\.gguf$/i, '')}`.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
    if (findModel(id)) return err(409, 'conflict', `a model or alias named ${id} already exists`);
    const model: LlmModel = { id, label: typeof ctx.body['label'] === 'string' && ctx.body['label'] ? ctx.body['label'] : `${base.label || base.id} + LoRA`, aliases: [], enabled: true, embeddings: false, ctx_per_slot: base.ctx_per_slot, priority: 0, type: 'lora', base: base.id, adapters: [{ gguf: `${HOME}/models/llm/${id}.lora.gguf`, scale: typeof ctx.body['scale'] === 'number' ? ctx.body['scale'] : 1 }] };
    const bad = deps.applyPatch({ models: { llm: [...deps.config().models.llm, model] } });
    if (bad) return bad;
    recordAudit('model.register_adapter', id, { base: base.id });
    const running = deps.replicas().some((r) => r.model === base.id && r.state !== 'stopped');
    return json({ model, applied: running ? 'restart_needed' : 'live', notes: [running ? `${base.id} is running without it: "Restart to apply" on ${base.id}` : `It loads with ${base.id} the next time ${base.id} starts`] }, 201);
  });
  router.post('/api/models/llm/:id/apply-adapters', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const model = findModel(id);
    if (!model || model.type !== 'llama-server') return err(404, 'model_not_found', `no managed model named ${id}`);
    const live = deps.replicas().filter((r) => r.model === id && r.state !== 'stopped');
    loadedAdapters.set(id, filesFor(id));
    recordAudit('model.apply_adapters', id, { replicas: live.length });
    return json({ model: id, restarting: live.map((r) => r.id), adapters: filesFor(id), notes: [live.length ? 'The replica finishes the requests in flight, stops, and loads again with the adapters' : `${id} is not running: it loads its adapters when it next starts`] }, 202);
  });
  const libraryView = (): ModelLibrary => {
    const config = deps.config();
    const def = config.models.default_llm ?? config.models.llm.find((m) => m.enabled)?.id ?? null;
    const hw = hardware();
    return {
      llm: config.models.llm.map((model): InstalledModel => {
        const managed = model.type === 'llama-server';
        const name = managed ? model.gguf.split('/').pop() ?? '' : '';
        const size = managed ? (name.includes('OBLITERATED') ? 16_810_705_952 : name.startsWith('Qwen3.8') ? 18_973_870_432 : 3_100_000_000) : null;
        const meta = managed ? { ...EMPTY_META, ...QWEN_META, name: name.replace(/\.gguf$/, ''), chat_template_chars: name.includes('OBLITERATED') ? 506 : 8952, template_has_tools: !name.includes('OBLITERATED'), complete: true } : null;
        const draftOn = managed && model.draft?.model && model.draft.enabled !== false;
        const f = managed && size ? judgeFit(fitModelOf(size, meta, { extraBytes: (model.mmproj ? 931_145_888 : 0) + (draftOn ? MOCK_DRAFT_BYTES : 0), quant: parseQuant(name)?.label ?? null }), hw, { ctx_per_slot: model.ctx_per_slot, parallel: model.parallel, ctx_total: model.ctx_total ?? null, kv_type: model.kv_cache_type, label: model.label || model.id }) : null;
        const test = tests.get(model.id);
        return {
          model, is_default: model.id === def,
          replicas: deps.replicas().filter((r) => r.model === model.id && r.state !== 'stopped').map((r) => ({ id: r.id, gpu: r.gpu, state: r.state, busy: r.busy, capacity: r.capacity })),
          file: managed ? { exists: true, size, inside_models_dir: true } : null, meta, estimate_mb: f?.estimate.total_mb ?? null, fit: f, last_test: test ? advanceTest(test) : null,
          ...installedMaker(`${model.id} ${model.label} ${name}`),
          template_warning: managed && meta && !meta.template_has_tools && !model.extra_args.includes('--chat-template-file') ? 'This chat template has no tools: tool calls (agents, function calling) will not work with it.' : null,
          draft_found: managed && !model.draft && name.startsWith('Qwen3.8') ? { path: MOCK_DRAFT, spec_type: 'draft-mtp', size: MOCK_DRAFT_BYTES } : null,
          adapters: adapterState(model),
        };
      }),
      generators: deps.empty ? [] : [
        { id: 'image', kind: 'image', title: 'FLUX.2 Klein 4B', vram_mb: 22500, loaded_on: [2], weights: [{ path: `${HOME}/models/hf/hub/models--black-forest-labs--FLUX.2-klein-4B/snapshots/e7b7dc2/transformer/diffusion_pytorch_model.safetensors`, exists: true, size: 7_751_000_000 }, { path: `${HOME}/models/hf/hub/models--black-forest-labs--FLUX.2-klein-4B/snapshots/e7b7dc2/text_encoder/model-00001-of-00002.safetensors`, exists: true, size: 4_970_000_000 }], declared_bytes: 15_981_000_000, makers: ['black-forest-labs'] },
        { id: '3d', kind: '3d', title: 'TRELLIS.2', vram_mb: 24000, loaded_on: [1], weights: [{ path: `${HOME}/runtime/models/trellis2/ckpts/ss_flow_img_dit_1_3B_64_bf16.safetensors`, exists: true, size: 2_640_000_000 }], declared_bytes: 16_200_000_000, makers: ['microsoft'] },
        { id: 'sound', kind: 'sound', title: 'MOSS-SoundEffect', vram_mb: 9000, loaded_on: [], weights: [{ path: `${HOME}/models/hf/hub/models--OpenMOSS--MOSS-SoundEffect/model.safetensors`, exists: true, size: 6_100_000_000 }], declared_bytes: 6_100_000_000, makers: ['OpenMOSS-Team'] },
        { id: 'video', kind: 'video', title: 'Wan 2.2 VACE-Fun A14B', vram_mb: 30000, loaded_on: [], weights: [{ path: `${HOME}/runtime/models/video-source/Wan2.2-VACE-Fun-A14B/high_noise_model/diffusion_pytorch_model.safetensors`, exists: false, size: null }], declared_bytes: 58_000_000_000, makers: ['Wan-AI'] },
        { id: 'voice', kind: 'voice', title: 'Voice: Kokoro + Chatterbox speech, faster-whisper listening', vram_mb: 10000, loaded_on: [1], weights: [{ path: `${HOME}/models/hf/hub/models--hexgrad--Kokoro-82M/kokoro-v1_0.pth`, exists: true, size: 327_000_000 }], declared_bytes: 4_100_000_000, makers: ['hexgrad', 'ResembleAI', 'Systran'] },
        { id: '3d-post', kind: '3d', title: '3D Studio post-processing (CPU)', vram_mb: 0, loaded_on: [], weights: [], declared_bytes: 380_000_000, makers: [] },
      ],
      default_llm: def,
      models_dir: `${HOME}/models`,
    };
  };
  router.get('/api/models/library', () => json(libraryView()));

  router.post('/api/models/llm', (ctx) => {
    const source = ctx.body['source'] as { kind?: string; id?: string; path?: string } | undefined;
    if (!source || !['path', 'download', 'upload'].includes(source.kind ?? '')) return err(400, 'invalid_request', 'source: Invalid input');
    let path: string;
    if (source.kind === 'download') {
      const d = deps.download(source.id ?? '');
      if (!d) return err(404, 'not_found', `no download ${source.id ?? ''}`);
      if (d.state !== 'done') return err(409, 'conflict', `download ${d.id} is ${d.state}; register it when it is done`);
      path = d.path;
    } else if (source.kind === 'upload') {
      const u = uploads.find((x) => x.id === source.id);
      if (!u) return err(404, 'not_found', `no upload ${source.id ?? ''}`);
      if (u.state !== 'complete' || !u.path) return err(409, 'conflict', `upload ${u.id} is ${u.state}; register it when it is complete`);
      path = u.path;
    } else {
      path = source.path ?? '';
      if (!roots.some((r) => path.startsWith(`${r}/`))) return err(403, 'forbidden', `${path} is outside the folders the model library may read (settings.models.local_roots)`);
    }
    const name = path.split('/').pop() ?? 'model.gguf';
    const stem = name.replace(/\.gguf$/i, '');
    const quant = parseQuant(name)?.label ?? null;
    const s = deps.config().settings.models;
    const id = typeof ctx.body['id'] === 'string' && ctx.body['id'] ? ctx.body['id'] : stem.toLowerCase().replace(/[^a-z0-9._:-]+/g, '-');
    if (deps.config().models.llm.some((m) => m.id === id)) return err(409, 'conflict', `a model or alias named ${id} already exists`);
    const ctxPerSlot = typeof ctx.body['ctx_per_slot'] === 'number' ? ctx.body['ctx_per_slot'] : s.default_ctx_per_slot;
    const parallel = typeof ctx.body['parallel'] === 'number' ? ctx.body['parallel'] : s.default_parallel;
    const kv = (typeof ctx.body['kv_type'] === 'string' ? ctx.body['kv_type'] : s.default_kv_type) as typeof s.default_kv_type;
    const size = /OBLITERATED/.test(name) ? 16_810_705_952 : /Q8/.test(name) ? 29_050_000_000 : /Q5/.test(name) ? 20_980_000_000 : 17_660_000_000;
    const meta: GgufMeta = { ...EMPTY_META, ...QWEN_META, name: stem, file_type: quant, chat_template_chars: /OBLITERATED/.test(name) ? 506 : 8952, template_has_tools: !/OBLITERATED/.test(name), complete: true };
    const mmproj = ctx.body['mmproj'] === null ? undefined : typeof ctx.body['mmproj'] === 'string' && ctx.body['mmproj'] !== 'auto' ? ctx.body['mmproj'] : path.startsWith(LLM) ? `${LLM}/Qwen3.8-27B-mmproj-f16.gguf` : undefined;
    const f = judgeFit(fitModelOf(size, meta, { quant, extraBytes: mmproj ? 931_145_888 : 0 }), hardware(), { ctx_per_slot: ctxPerSlot, parallel, kv_type: kv, label: stem });
    const notes: string[] = [];
    const template = typeof ctx.body['template'] === 'string' ? ctx.body['template'] : 'auto';
    const extraArgs: string[] = [];
    if (!meta.template_has_tools && template !== 'none') {
      extraArgs.push('--chat-template-file', `${HOME}/models/templates/${id}.jinja`);
      notes.push(`The file's chat template (506 characters) has no tools; added the template of ${typeof ctx.body['template_repo'] === 'string' ? ctx.body['template_repo'] : 'built-in ChatML with tools'} (${HOME}/models/templates/${id}.jinja)`);
    }
    if (mmproj) notes.push(`Vision projector attached: ${mmproj.split('/').pop()}`);
    const model = ManagedLlmModelSchema.parse({
      id, label: typeof ctx.body['label'] === 'string' && ctx.body['label'] ? ctx.body['label'] : `${stem.replace(/[-_.]?(UD-)?Q\d.*$/i, '')} ${quant ?? ''}`.trim(), type: 'llama-server', gguf: path,
      ...(mmproj ? { mmproj } : {}), ctx_per_slot: ctxPerSlot, parallel, home: [f.gpu ?? 0], vram_mb: Math.ceil((f.estimate.total_mb * 1.03) / 256) * 256, max_replicas: 4,
      extra_args: extraArgs, kv_cache_type: kv, native_ctx: 262144,
    });
    if (ctx.body['dry_run'] === true) return json({ model, meta, fit: f, applied: 'dry_run', notes } satisfies RegisterModelResponse);
    const bad = deps.applyPatch({ models: { llm: [...deps.config().models.llm, model], ...(ctx.body['set_default'] === true ? { default_llm: id } : {}) } });
    if (bad) return bad;
    if (source.kind === 'upload') {
      const u = uploads.find((x) => x.id === source.id);
      if (u) u.registered = id;
    }
    recordAudit('model.register', id, { source: source.kind, file: name, vram_mb: model.vram_mb, verdict: f.verdict });
    notes.push('The scheduler picked the model up: it loads on its first request');
    return json({ model, meta, fit: f, applied: 'live', notes } satisfies RegisterModelResponse, 201);
  });

  router.patch('/api/models/llm/:id', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const current = findModel(id);
    if (!current) return err(404, 'model_not_found', `no model named ${id}`);
    const { kv_type, mmproj, reestimate: _re, draft, draft_enabled, ...fields } = ctx.body as Record<string, unknown>;
    let next = { ...current, ...fields, ...(kv_type ? { kv_cache_type: kv_type } : {}), ...(typeof mmproj === 'string' ? { mmproj } : {}) } as LlmModel;
    const notes: string[] = [];
    if (next.type === 'lora' && typeof fields['scale'] === 'number') {
      const scale = fields['scale'];
      const { scale: _drop, ...rest } = next as LlmModel & { scale?: number };
      void _drop;
      next = { ...rest, adapters: next.adapters.map((a) => ({ ...a, scale })) } as LlmModel;
      notes.push(`Scale ${scale}: applies to the next request, no restart`);
    }
    if (next.type === 'llama-server') {
      if (draft === null) next = { ...next, draft: undefined };
      else if (typeof draft === 'string') {
        next = { ...next, draft: { enabled: true, model: draft === 'auto' ? MOCK_DRAFT : draft, spec_type: draftSpecTypeOf(draft === 'auto' ? MOCK_DRAFT : draft) } };
        notes.push(`Draft model attached (${next.draft?.spec_type}): ${next.draft?.model?.split('/').pop()}`);
      }
      if (typeof draft_enabled === 'boolean') {
        if (!next.draft) return err(400, 'invalid_request', `draft_enabled: ${id} has no draft model; attach one with draft: "auto" or a path`);
        next = { ...next, draft: { ...next.draft, enabled: draft_enabled } };
        notes.push(draft_enabled ? 'Speculative decoding on' : 'Speculative decoding off: the drafter stays configured');
      }
    }
    const bad = deps.applyPatch({ models: { llm: deps.config().models.llm.map((m) => (m.id === id ? next : m)) } });
    if (bad) return bad;
    recordAudit('model.update', id, { fields: Object.keys(ctx.body) });
    const reload = (draft !== undefined || draft_enabled !== undefined) && deps.replicas().some((r) => r.model === id && r.state !== 'stopped');
    if (reload) notes.push('Reloading: the running replica finishes its requests and stops; the model loads again with the new setting');
    return json({ model: findModel(id), applied: !reload && deps.replicas().some((r) => r.model === id) ? 'restart_needed' : 'live', notes });
  });
  router.delete('/api/models/llm/:id', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const config = deps.config();
    if (!findModel(id)) return err(404, 'model_not_found', `no model named ${id}`);
    deps.applyPatch({ models: { llm: config.models.llm.filter((m) => m.id !== id), default_llm: config.models.default_llm === id ? null : config.models.default_llm } });
    const deleted = ctx.query.get('delete_file') === '1';
    recordAudit('model.remove', id, { file_deleted: deleted });
    return json({ removed: id, file_deleted: deleted, notes: deleted ? ['Deleted the file from the models directory'] : [] });
  });
  router.post('/api/models/llm/:id/default', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const model = findModel(id);
    if (!model) return err(404, 'model_not_found', `no model named ${id}`);
    if (!model.enabled) return err(409, 'conflict', `${id} is disabled; enable it first`);
    deps.applyPatch({ models: { default_llm: id } });
    recordAudit('model.default', id);
    return json({ default_llm: id });
  });
  router.post('/api/models/llm/:id/template', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const model = findModel(id);
    if (!model) return err(404, 'model_not_found', `no model named ${id}`);
    if (model.type !== 'llama-server') return err(400, 'invalid_request', `${id} is an external model: Moon-Pie does not manage its file or loading`);
    const file = `${HOME}/models/templates/${id}.jinja`;
    const next = { ...model, extra_args: [...model.extra_args.filter((a, i, all) => a !== '--chat-template-file' && all[i - 1] !== '--chat-template-file'), '--chat-template-file', file] };
    deps.applyPatch({ models: { llm: deps.config().models.llm.map((m) => (m.id === id ? next : m)) } });
    recordAudit('model.template', id, { from: 'built-in ChatML with tools' });
    return json({ model: next, template_file: file, from: ctx.body['template'] === 'base' && typeof ctx.body['template_repo'] === 'string' ? ctx.body['template_repo'] : 'built-in ChatML with tools', notes: [] });
  });

  // ---- test load ----
  function advanceTest(test: ModelTest & { t0: number }): ModelTest {
    const age = Date.now() - test.t0;
    const { t0: _t0, ...view } = test;
    if (test.state === 'refused') return view;
    if (age < 1200) return { ...view, state: 'loading', steps: view.steps.slice(0, 1) };
    if (age < 3200) return { ...view, state: 'testing', load_s: 31.4, steps: view.steps.slice(0, 2) };
    return {
      ...view, state: 'passed', load_s: 31.4, finished_at: test.started_at + 6, tokens_per_s: 24.8, prompt_tokens: 24, completion_tokens: 12, reply: 'The capital of France is Paris.',
      tool_call: { ok: true, detail: 'called get_time({"city":"Paris"})' }, vram_measured_mb: 26_912, vram_applied_mb: 28_416, steps: view.steps,
    };
  }
  router.post('/api/models/llm/:id/test', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const model = findModel(id);
    if (!model) return err(404, 'model_not_found', `no model named ${id}`);
    if (model.type !== 'llama-server') return err(400, 'invalid_request', `${id} is an external model: Moon-Pie does not manage its file or loading`);
    const t = deps.now();
    const test: ModelTest & { t0: number } = {
      id: `tst_${(++serial).toString(36).padStart(10, '0')}`, model: id, state: 'queued', gpu: model.home[0] ?? null, started_at: t, finished_at: null, load_s: null, tokens_per_s: null,
      prompt_tokens: null, completion_tokens: null, reply: null, tool_call: null, vram_estimate_mb: model.vram_mb || null, vram_measured_mb: null, vram_applied_mb: null,
      steps: [{ at: t, text: `Loading on GPU ${model.home[0] ?? 0}` }, { at: t + 31, text: 'Loaded in 31.4 s' }, { at: t + 33, text: 'Answered 12 tokens at 24.8 tokens/s' }, { at: t + 34, text: 'Tool calling works' }, { at: t + 36, text: 'Unloaded' }],
      error: null, t0: Date.now(),
    };
    tests.set(id, test);
    recordAudit('model.test', id, { gpu: test.gpu });
    const { t0: _t0, ...view } = test;
    return json(view, 202);
  });
  router.get('/api/models/llm/:id/test', (ctx) => {
    const test = tests.get(ctx.params['id'] ?? '');
    return test ? json(advanceTest(test)) : err(404, 'not_found', `${ctx.params['id'] ?? ''} has not been tested`);
  });
}
