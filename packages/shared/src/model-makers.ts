/**
 * Who made a model, for the logos of the model library: the Hugging Face organisation of the model's original maker,
 * not of whoever uploaded the GGUF. `unsloth/Qwen3.8-27B-GGUF` is a Qwen model; `ggml-org/gpt-oss-120b-GGUF` is
 * OpenAI's. The server reads the logo of that organisation from the hub (`GET /api/models/hub/avatars/{name}`).
 */

/** Model family (`familyOf` on the server) -> the hub organisation of its maker. Hand-checked on huggingface.co. */
export const FAMILY_MAKERS: Readonly<Record<string, string>> = {
  qwen: 'Qwen',
  llama: 'meta-llama',
  gemma: 'google',
  mistral: 'mistralai',
  phi: 'microsoft',
  deepseek: 'deepseek-ai',
  'gpt-oss': 'openai',
  glm: 'zai-org',
  granite: 'ibm-granite',
  kimi: 'moonshotai',
  minimax: 'MiniMaxAI',
  olmo: 'allenai',
  hermes: 'NousResearch',
  cohere: 'CohereLabs',
  smollm: 'HuggingFaceTB',
  falcon: 'tiiuae',
  nemotron: 'nvidia',
  // The frontier CLIs (docs/FRONTIER-CLIS.md). Claude Code and Gemini draw their own marks (BRAND_MARKS in
  // @moonpie/ui's model-logo); Codex shows OpenAI's logo.
  codex: 'openai',
};

/** Name patterns of the families above, first match wins (the server's `familyOf` and the chat model picker). */
const FAMILY_PATTERNS: readonly [RegExp, string][] = [
  [/claude/, 'claude'], [/codex/, 'codex'], [/gemini|antigravity/, 'gemini'],
  [/qwen|qwq/, 'qwen'], [/llama/, 'llama'], [/gemma/, 'gemma'], [/mistral|mixtral|devstral|magistral|ministral/, 'mistral'], [/phi-?\d/, 'phi'],
  [/deepseek/, 'deepseek'], [/gpt-oss|gptoss/, 'gpt-oss'], [/glm/, 'glm'], [/granite/, 'granite'], [/kimi/, 'kimi'], [/minimax/, 'minimax'],
  [/olmo/, 'olmo'], [/hermes/, 'hermes'], [/command|cohere|aya/, 'cohere'], [/smollm/, 'smollm'], [/falcon/, 'falcon'], [/nemotron/, 'nemotron'],
];

/** The family of a model from its id, label or architecture ("qwen3.8-27b" -> "qwen"); "other" when none matches. */
export function familyOfName(...texts: readonly (string | null | undefined)[]): string {
  const text = texts.filter(Boolean).join(' ').toLowerCase();
  return FAMILY_PATTERNS.find(([re]) => re.test(text))?.[1] ?? 'other';
}

/** Organisations that publish their own models, beyond the families above (their repositories are their own work). */
const OTHER_MAKERS = ['THUDM', 'LiquidAI', 'baidu', 'tencent', 'xai-org', 'stepfun-ai', 'inclusionAI', 'apple', 'ByteDance-Seed', 'internlm', 'openbmb', 'Skywork', 'swiss-ai', 'ServiceNow-AI', 'CohereForAI', 'mistral-community'];

const MAKERS = new Map([...Object.values(FAMILY_MAKERS), ...OTHER_MAKERS].map((name) => [name.toLowerCase(), name]));

/** A Hugging Face user or organisation name (what the avatar route accepts). */
export const HUB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

export function isHubName(name: string): boolean {
  return HUB_NAME_RE.test(name) && !name.includes('..');
}

/** The hub organisation of a known maker, in its own spelling, or null. */
export function knownMaker(name: string): string | null {
  return MAKERS.get(name.toLowerCase()) ?? null;
}

const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');
const LOOSE = new Map([...MAKERS.values()].map((name) => [squash(name), name]));
/** How model cards and converters spell some makers, beyond their hub names. */
const ALIASES: Readonly<Record<string, string>> = {
  meta: 'meta-llama', metaai: 'meta-llama', llama: 'meta-llama', alibaba: 'Qwen', alibabacloud: 'Qwen', qwenteam: 'Qwen', googledeepmind: 'google', deepmind: 'google',
  mistral: 'mistralai', deepseek: 'deepseek-ai', zhipuai: 'zai-org', zai: 'zai-org', zhipu: 'zai-org', thudm: 'zai-org', minimax: 'MiniMaxAI', moonshot: 'moonshotai',
  ibm: 'ibm-granite', cohere: 'CohereLabs', cohereforai: 'CohereLabs', nousresearch: 'NousResearch', nous: 'NousResearch', huggingface: 'HuggingFaceTB', ai2: 'allenai',
};

/**
 * A known maker from free text: a GGUF's `general.organization` as llama.cpp's converter writes it ("Qwen",
 * "Meta Llama", "Deepseek Ai", "Zai Org"), or a model card's spelling ("Mistral AI", "Zhipu AI"). Null otherwise:
 * an uploader such as "Unsloth" is not a maker.
 */
export function knownMakerLoose(text: string | null | undefined): string | null {
  if (!text) return null;
  const key = squash(text);
  return LOOSE.get(key) ?? ALIASES[key] ?? null;
}

/** Base models a hub repository names: `cardData.base_model` (a string or a list) and its `base_model:*` tags. */
export function baseModelsOf(cardBase: unknown, tags: readonly string[] = []): string[] {
  const out: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const id = value.trim();
    if (/^[\w.-]+\/[\w.-]+$/.test(id) && !out.includes(id)) out.push(id);
  };
  if (Array.isArray(cardBase)) cardBase.forEach(add);
  else add(cardBase);
  // `base_model:Qwen/Qwen3-8B`, `base_model:quantized:Qwen/Qwen3-8B`, `base_model:finetune:...`
  for (const tag of tags) if (tag.startsWith('base_model:')) add(tag.slice(tag.lastIndexOf(':') + 1));
  return out;
}

/**
 * The organisation whose logo stands for a model, in this order:
 * 1. the repository's owner, when it is a known maker (`Qwen/Qwen3-8B-GGUF`, `NousResearch/Hermes-4`);
 * 2. the owner of a base model that is a known maker (a quant or fine-tune of `Qwen/...`);
 * 3. the maker of the model's family (`unsloth/gemma-4-12b-it-GGUF` -> google);
 * 4. the owner of a base model the hub names, whoever it is;
 * 5. null: the uploader's own logo stands in.
 */
export function makerOf(input: { id: string; family?: string | null; baseModels?: readonly string[] }): string | null {
  const owner = input.id.includes('/') ? input.id.split('/')[0] ?? '' : '';
  const bases = input.baseModels ?? [];
  const own = owner ? knownMaker(owner) : null;
  if (own) return own;
  for (const base of bases) {
    const maker = knownMaker(base.split('/')[0] ?? '');
    if (maker) return maker;
  }
  const family = input.family ? FAMILY_MAKERS[input.family] : undefined;
  if (family) return family;
  const other = bases.map((base) => base.split('/')[0] ?? '').find((name) => name && isHubName(name) && name.toLowerCase() !== owner.toLowerCase());
  return other ?? null;
}

/* ---------------- generator models (image, 3D, sound, music, video, voice, avatar, training) ---------------- */

/**
 * Pool worker id -> the hub organisation of the maker of its model, hand-checked on huggingface.co. The server
 * derives the same from each worker manifest (`generatorMakersOf`) and a test keeps the two in step; this table is
 * what the pages use where they only know the worker id (GPU pool, Generators). Null: no logo on the hub (Blender
 * has no Hugging Face organisation), the category icon stands in.
 */
export const GENERATOR_WORKER_MAKERS: Readonly<Record<string, string | null>> = {
  image: 'black-forest-labs', // FLUX.2 Klein
  'image-upscale': 'xinntao', // Real-ESRGAN (Xintao Wang et al.)
  'image-zimage': 'Tongyi-MAI', // Z-Image-Turbo (Alibaba Tongyi Lab)
  'image-sdcpp': 'black-forest-labs', // FLUX.2 Klein run by stable-diffusion.cpp (GGUF re-upload by leejet)
  cutout: 'ZhengPeng7', // BiRefNet
  '3d': 'microsoft', // TRELLIS.2
  '3d-post': null, // Blender, open3d, xatlas: no model, no hub organisation
  render: null, // Blender + Cycles: no model, no hub organisation
  sound: 'OpenMOSS-Team', // MOSS-SoundEffect
  'sound-sa3': 'stabilityai', // Stable Audio 3 Small
  'sound-post': null, // ffmpeg and numpy: no model, no hub organisation
  video: 'Wan-AI', // Wan 2.2 VACE-Fun (weights re-uploaded by linoyts)
  'video-animate': 'Wan-AI', // Wan 2.2 Animate 14B (a second engine for Recast)
  avatar: 'TMElyralab', // MuseTalk (Tencent Music Lyra Lab) + LivePortrait (Kuaishou, KlingTeam)
  'avatar-video': 'ByteDance', // LatentSync 1.6 (+ InfiniteTalk by MeiGen-AI on Wan 2.1, experimental)
  'avatar-prep': null, // MediaPipe face and hand tracking, bundled: no model download, no hub organisation
  voice: 'hexgrad', // Kokoro + Chatterbox (ResembleAI) + faster-whisper (SYSTRAN)
  'voice-cosyvoice': 'FunAudioLLM',
  'voice-indextts': 'IndexTeam',
  'music-ace': 'ACE-Step',
  'music-levo': 'tencent', // LeVo 2 (weights re-uploaded by lglg666 after Tencent's takedown)
  'music-voice': 'Plachta', // Seed-VC
  train: 'unsloth',
};

/** Studio engine id -> the maker's hub organisation (3D, sound, music and speech engines). */
export const ENGINE_MAKERS: Readonly<Record<string, string>> = {
  klein: 'black-forest-labs',
  zimage: 'Tongyi-MAI',
  trellis2: 'microsoft',
  pixal3d: 'TencentARC',
  moss: 'OpenMOSS-Team',
  sa3: 'stabilityai',
  ace: 'ACE-Step',
  levo: 'tencent',
  kokoro: 'hexgrad',
  chatterbox: 'ResembleAI',
  chatterbox_mtl: 'ResembleAI',
  cosyvoice: 'FunAudioLLM',
  indextts: 'IndexTeam',
};

/**
 * Hub accounts that re-upload or convert someone else's model -> the maker (null: a helper, never the logo).
 * `KwaiVGI` is LivePortrait's old organisation name, now `KlingTeam`.
 * `leejet` (stable-diffusion.cpp) converts FLUX.2 Klein to GGUF for the image-sdcpp worker.
 */
const REUPLOADERS: Readonly<Record<string, string | null>> = {
  linoyts: 'Wan-AI', lglg666: 'tencent', leejet: 'black-forest-labs', mobiuslabsgmbh: 'Systran', kwaivgi: 'KlingTeam', lightx2v: null,
};

/** Every organisation a generator logo may name (the logo route serves these, and the language-model makers). */
export const GENERATOR_MAKERS: readonly string[] = [...new Set([
  ...Object.values(GENERATOR_WORKER_MAKERS).filter((name): name is string => !!name),
  ...Object.values(ENGINE_MAKERS),
  ...Object.values(REUPLOADERS).filter((name): name is string => !!name),
])];

/** Older pool model ids (the legacy pool's names, still in some configurations) -> the worker id they run. */
const LEGACY_WORKER_IDS: Readonly<Record<string, string>> = {
  trellis2: '3d', 'flux2-klein-4b': 'image', birefnet: 'cutout', 'moss-soundeffect': 'sound', 'stable-audio-3': 'sound-sa3',
  'wan22-vace-fun': 'video', 'ace-step': 'music-ace', levo: 'music-levo', 'seed-vc': 'music-voice', cosyvoice: 'voice-cosyvoice', indextts: 'voice-indextts',
};

/** The maker of a generator worker (pool model id, also the legacy names) or studio engine id, or null. */
export function generatorMaker(id: string | null | undefined): string | null {
  if (!id) return null;
  const worker = LEGACY_WORKER_IDS[id] ?? id;
  return GENERATOR_WORKER_MAKERS[worker] ?? ENGINE_MAKERS[id] ?? null;
}

/** A known maker of any model (language or generator), in its hub spelling, or null: the names the logo route serves to every signed-in user. */
export function anyKnownMaker(name: string): string | null {
  const known = knownMaker(name);
  if (known) return known;
  const lower = name.toLowerCase();
  return GENERATOR_MAKERS.find((maker) => maker.toLowerCase() === lower) ?? null;
}

const ownerOf = (repo: string): string | null => {
  const match = /^([\w.-]+)\/[\w.-]+/.exec(repo.trim());
  if (!match?.[1]) return null;
  const owner = match[1];
  const mapped = REUPLOADERS[owner.toLowerCase()];
  return mapped === undefined ? owner : mapped;
};

/**
 * The makers of a generator worker's models, from its manifest: the owners of the hub repositories in `model_id`
 * ("hexgrad/Kokoro-82M + ResembleAI/chatterbox + ..."), re-uploads mapped to the original maker; when `model_id`
 * names no repository (`wan2.2-vace-fun-a14b`), the first downloaded hub repository's. Falls back to the hand-checked
 * table for the worker id. The first is the logo; the rest are named in its tooltip.
 */
export function generatorMakersOf(manifest: { id: string; model_id?: unknown; downloads?: unknown }): string[] {
  const out: string[] = [];
  const add = (name: string | null): void => {
    if (name && isHubName(name) && !out.some((have) => have.toLowerCase() === name.toLowerCase())) out.push(name);
  };
  if (typeof manifest.model_id === 'string') for (const part of manifest.model_id.split('+')) add(ownerOf(part));
  if (out.length === 0 && Array.isArray(manifest.downloads)) {
    const first = manifest.downloads.find((d): d is { repo: string } => !!d && typeof (d as { repo?: unknown }).repo === 'string' && !(d as { repo: string }).repo.startsWith('git:') && (d as { repo: string }).repo.includes('/'));
    if (first) add(ownerOf(first.repo));
  }
  if (out.length === 0) add(generatorMaker(manifest.id));
  return out;
}
