import type { HubDatasetCard, HubFormat, HubTask, ImageDatasetKind, SuitedFor } from '@moonpie/shared';

/**
 * The browser's curated collections: the free datasets Unsloth's docs and notebooks use, preference and reasoning sets,
 * vision sets for VLM fine-tuning and captioned image sets for diffusion LoRAs. Rows, sizes and licences are the
 * built-in values (checked against the Hub on 2026-11-29); the live numbers replace them when the Hub answers.
 */
export interface CuratedEntry {
  id: string;
  title: string;
  note: string;
  task: HubTask;
  format: HubFormat;
  suited: SuitedFor[];
  rows: number | null;
  bytes: number | null;
  license: string | null;
  config?: string;
  split?: string;
  mapping?: Record<string, string>;
  image_kind?: ImageDatasetKind;
}

export interface CuratedCollection {
  id: string;
  title: string;
  blurb: string;
  items: CuratedEntry[];
}

export const CURATED: readonly CuratedCollection[] = [
  {
    id: 'unsloth-chat',
    title: 'Unsloth favourites: chat and instructions',
    blurb: 'The free sets Unsloth\'s fine-tuning notebooks start from. ShareGPT and ChatML conversations read as chat; Alpaca rows as instructions.',
    items: [
      { id: 'mlabonne/FineTome-100k', title: 'FineTome 100k', note: 'The default set of Unsloth\'s Llama 3.x, Qwen and Gemma chat notebooks: 100k filtered ShareGPT conversations.', task: 'chat', format: 'chat', suited: ['sft', 'distill'], rows: 100_000, bytes: 116_531_415, license: null, mapping: { messages: 'conversations' } },
      { id: 'yahma/alpaca-cleaned', title: 'Alpaca (cleaned)', note: 'Unsloth\'s classic Alpaca notebook set: 52k instruction / input / output rows with the original errors fixed.', task: 'instruction', format: 'instruction', suited: ['sft', 'distill'], rows: 51_760, bytes: 24_143_368, license: 'cc-by-4.0' },
      { id: 'vicgalle/alpaca-gpt4', title: 'Alpaca GPT-4', note: 'Alpaca prompts answered by GPT-4: richer answers, non-commercial licence.', task: 'instruction', format: 'instruction', suited: ['sft', 'distill'], rows: 52_002, bytes: 48_393_562, license: 'cc-by-nc-4.0' },
      { id: 'philschmid/guanaco-sharegpt-style', title: 'Guanaco (ShareGPT style)', note: 'Open Assistant conversations as ShareGPT turns, used in Unsloth\'s ChatML notebook.', task: 'chat', format: 'chat', suited: ['sft', 'distill'], rows: 9_033, bytes: 8_238_076, license: null, mapping: { messages: 'conversations' } },
      { id: 'timdettmers/openassistant-guanaco', title: 'Open Assistant Guanaco', note: 'The best Open Assistant threads as "### Human / ### Assistant" text: the QLoRA paper\'s set.', task: 'chat', format: 'text', suited: ['sft', 'cpt'], rows: 10_364, bytes: 9_682_286, license: null },
      { id: 'HuggingFaceH4/ultrachat_200k', title: 'UltraChat 200k', note: 'Multi-turn chats used to train Zephyr (split train_sft).', task: 'chat', format: 'chat', suited: ['sft', 'distill'], rows: 207_865, bytes: 1_624_049_723, license: 'mit', split: 'train_sft' },
      { id: 'Open-Orca/SlimOrca', title: 'SlimOrca', note: '518k GPT-4 answers with system prompts, deduplicated from OpenOrca.', task: 'chat', format: 'chat', suited: ['sft', 'distill'], rows: 517_982, bytes: 465_809_853, license: 'mit', mapping: { messages: 'conversations' } },
      { id: 'teknium/OpenHermes-2.5', title: 'OpenHermes 2.5', note: 'One million synthetic chats behind the Hermes models. Large: set a row limit.', task: 'chat', format: 'chat', suited: ['sft', 'distill'], rows: 1_001_551, bytes: 795_216_961, license: null, mapping: { messages: 'conversations' } },
      { id: 'mlabonne/guanaco-llama2-1k', title: 'Guanaco 1k (Llama 2 format)', note: 'A tiny 1000-row set: good for a first test run.', task: 'chat', format: 'text', suited: ['sft', 'cpt'], rows: 1000, bytes: 966_693, license: null },
    ],
  },
  {
    id: 'preference',
    title: 'Preferences: DPO, ORPO, SimPO, KTO',
    blurb: 'A better and a worse answer per prompt (or a thumbs up / down) for alignment after SFT.',
    items: [
      { id: 'mlabonne/orpo-dpo-mix-40k', title: 'ORPO-DPO mix 40k', note: 'The set of Unsloth\'s ORPO notebook: a mix of high-quality preference sets.', task: 'preference', format: 'preference', suited: ['dpo', 'orpo', 'simpo'], rows: 44_245, bytes: 126_503_374, license: 'apache-2.0' },
      { id: 'argilla/distilabel-intel-orca-dpo-pairs', title: 'Intel Orca DPO pairs (distilabel)', note: 'Cleaned Orca DPO pairs, re-rated by GPT-4; the prompt is in `input`.', task: 'preference', format: 'preference', suited: ['dpo', 'orpo', 'simpo'], rows: 12_859, bytes: 79_210_071, license: 'apache-2.0', mapping: { prompt: 'input' } },
      { id: 'HuggingFaceH4/ultrafeedback_binarized', title: 'UltraFeedback (binarized)', note: 'Zephyr\'s DPO set (split train_prefs).', task: 'preference', format: 'preference', suited: ['dpo', 'orpo', 'simpo'], rows: 61_135, bytes: 649_967_196, license: 'mit', split: 'train_prefs' },
      { id: 'trl-lib/ultrafeedback_binarized', title: 'UltraFeedback (TRL)', note: 'The same pairs in TRL\'s conversational layout.', task: 'preference', format: 'preference', suited: ['dpo', 'orpo', 'simpo'], rows: 62_135, bytes: 132_816_018, license: null },
      { id: 'trl-lib/kto-mix-14k', title: 'KTO mix 14k', note: 'Single answers marked desirable or not, for KTO.', task: 'preference', format: 'kto', suited: ['kto'], rows: 15_000, bytes: 18_071_772, license: null },
    ],
  },
  {
    id: 'reasoning',
    title: 'Reasoning and GRPO',
    blurb: 'Questions with checkable answers for reward-based training, and worked solutions for reasoning SFT.',
    items: [
      { id: 'openai/gsm8k', title: 'GSM8K', note: 'Grade-school maths with numeric answers: the set of Unsloth\'s GRPO notebooks.', task: 'reasoning', format: 'prompt_answer', suited: ['grpo', 'distill'], rows: 7_473, bytes: 5_889_887, license: 'mit', config: 'main', mapping: { prompt: 'question', answer: 'answer' } },
      { id: 'open-r1/DAPO-Math-17k-Processed', title: 'DAPO Math 17k', note: 'Maths prompts with solutions, used in Unsloth\'s Qwen3 GRPO notebook (subset en).', task: 'reasoning', format: 'prompt_answer', suited: ['grpo'], rows: 17_398, bytes: 12_508_824, license: null, config: 'en', mapping: { prompt: 'prompt', answer: 'solution' } },
      { id: 'unsloth/OpenMathReasoning-mini', title: 'OpenMathReasoning mini', note: 'Problems with long worked solutions (split cot): reasoning SFT before GRPO.', task: 'reasoning', format: 'instruction', suited: ['sft', 'distill'], rows: 19_252, bytes: 105_878_062, license: null, split: 'cot', mapping: { instruction: 'problem', output: 'generated_solution' } },
    ],
  },
  {
    id: 'text',
    title: 'Raw text for continued pre-training',
    blurb: 'Plain text to teach a domain, a style or a language.',
    items: [
      { id: 'roneneldan/TinyStories', title: 'TinyStories', note: 'Short simple stories: Unsloth\'s continued pre-training notebook, and good for tiny models from scratch.', task: 'text', format: 'text', suited: ['cpt', 'pretrain'], rows: 2_119_719, bytes: 1_000_775_442, license: 'cdla-sharing-1.0' },
    ],
  },
  {
    id: 'vision',
    title: 'Vision: VLM fine-tuning',
    blurb: 'Images with captions, questions or transcriptions, as in Unsloth\'s vision notebooks. Exported in Unsloth\'s vision chat layout.',
    items: [
      { id: 'unsloth/Radiology_mini', title: 'Radiology mini', note: 'X-rays and scans with expert captions: Unsloth\'s Llama 3.2 Vision and Qwen-VL notebooks.', task: 'caption', format: 'image-caption', suited: ['vlm'], rows: 1_978, bytes: 560_467_026, license: 'cc-by-nc-2.0', image_kind: 'caption', mapping: { caption: 'caption' } },
      { id: 'unsloth/LaTeX_OCR', title: 'LaTeX OCR', note: 'Formula images with their LaTeX: Unsloth\'s Qwen2-VL OCR notebook.', task: 'ocr', format: 'image-caption', suited: ['vlm'], rows: 68_686, bytes: 343_805_431, license: 'apache-2.0', image_kind: 'caption', mapping: { caption: 'text' } },
      { id: 'philschmid/amazon-product-descriptions-vlm', title: 'Amazon product descriptions', note: 'Product photos with marketing descriptions: a small VLM fine-tuning set.', task: 'caption', format: 'image-caption', suited: ['vlm'], rows: 1_345, bytes: 47_605_703, license: 'cc-by-nc-4.0', image_kind: 'caption', mapping: { caption: 'description' } },
      { id: 'HuggingFaceM4/ChartQA', title: 'ChartQA', note: 'Questions about charts with short answers.', task: 'vqa', format: 'vqa', suited: ['vlm'], rows: 28_299, bytes: 964_095_599, license: 'gpl-3.0', image_kind: 'vqa', mapping: { question: 'query', answer: 'label' } },
      { id: 'HuggingFaceH4/llava-instruct-mix-vsft', title: 'LLaVA instruct mix', note: 'LLaVA-style multi-turn visual chats (messages + images). 11 GB in all: set a row limit.', task: 'vqa', format: 'vqa', suited: ['vlm'], rows: 259_155, bytes: 11_407_075_653, license: null, image_kind: 'vqa' },
    ],
  },
  {
    id: 'image-gen',
    title: 'Image generation: FLUX and SDXL LoRAs',
    blurb: 'Captioned pictures of one style or subject. Open them in the image editor to add a trigger word, crop to buckets and export a LoRA kit.',
    items: [
      { id: 'diffusers/dog-example', title: 'DreamBooth dog', note: 'Five photos of one dog: the classic DreamBooth subject. Auto-caption them, add a trigger word.', task: 'image-gen', format: 'image-caption', suited: ['flux-lora', 'sdxl-lora'], rows: 5, bytes: 5_592_599, license: null, image_kind: 'caption' },
      { id: 'diffusers/tuxemon', title: 'Tuxemon', note: 'Monster sprites with BLIP and GPT-4 captions, from the diffusers LoRA examples.', task: 'image-gen', format: 'image-caption', suited: ['flux-lora', 'sdxl-lora'], rows: 251, bytes: 44_054_235, license: null, image_kind: 'caption', mapping: { caption: 'gpt4_turbo_caption' } },
      { id: 'lambda/naruto-blip-captions', title: 'Naruto BLIP captions', note: 'Anime frames with BLIP captions: the diffusers text-to-image fine-tuning example.', task: 'image-gen', format: 'image-caption', suited: ['flux-lora', 'sdxl-lora'], rows: 1_221, bytes: null, license: null, image_kind: 'caption', mapping: { caption: 'text' } },
      { id: 'svjack/pokemon-blip-captions-en-zh', title: 'Pokémon BLIP captions', note: 'Pokémon artwork with English (and Chinese) captions.', task: 'image-gen', format: 'image-caption', suited: ['flux-lora', 'sdxl-lora'], rows: 833, bytes: 99_686_892, license: null, image_kind: 'caption', mapping: { caption: 'en_text' } },
      { id: 'Norod78/cartoon-blip-captions', title: 'Cartoon BLIP captions', note: 'Cartoon stills with captions; non-commercial licence.', task: 'image-gen', format: 'image-caption', suited: ['flux-lora', 'sdxl-lora'], rows: 3_141, bytes: 190_279_356, license: 'cc-by-nc-sa-4.0', image_kind: 'caption', mapping: { caption: 'text' } },
    ],
  },
];

/** A curated entry as a browser card (live fields merged by the caller). */
export function curatedCard(entry: CuratedEntry): HubDatasetCard {
  const [author] = entry.id.split('/');
  return {
    id: entry.id,
    author: author ?? entry.id,
    title: entry.title,
    blurb: entry.note,
    note: entry.note,
    task: entry.task,
    format: entry.format,
    modality: entry.format === 'image-caption' || entry.format === 'vqa' || entry.format === 'paired' ? 'image' : 'text',
    suited: entry.suited,
    rows: entry.rows,
    bytes: entry.bytes,
    license: entry.license,
    gated: false,
    downloads: null,
    likes: null,
    updated_at: null,
    tags: [],
    ...(entry.config ? { config: entry.config } : {}),
    ...(entry.split ? { split: entry.split } : {}),
    ...(entry.mapping ? { mapping: entry.mapping } : {}),
    in_library: [],
  };
}

export function curatedEntry(id: string): CuratedEntry | null {
  for (const collection of CURATED) for (const item of collection.items) if (item.id.toLowerCase() === id.toLowerCase()) return item;
  return null;
}
