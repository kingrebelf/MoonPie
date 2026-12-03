import {
  HUB_DATASET_SORTS, HUB_TASKS, suitedFor,
  type DatasetFormat, type DatasetModality, type HubCurated, type HubDatasetCard, type HubDatasetDetail, type HubFormat, type HubPreview, type HubSearchResult,
  type HubSplitInfo, type HubTask, type ImageDatasetKind,
} from '@moonpie/shared';
import type { Principal } from '../../../auth/principal.js';
import type { AppContext } from '../../../context.js';
import { ApiError } from '../../../http/errors.js';
import { errorMessage, isRecord } from '../../../util/misc.js';
import type { DatasetStore } from '../datasets.js';
import { guessFormat, sourceColumn } from '../formats.js';
import { CURATED, curatedCard, curatedEntry } from './curated.js';
import type { DatasetHub, HubDatasetJson } from './hub.js';

interface ViewerFeature {
  name: string;
  type: unknown;
}

/** A Hub feature type as a short label ("Image", "string", "list<Image>"). */
export function featureType(type: unknown): string {
  if (Array.isArray(type)) return `list<${featureType(type[0])}>`;
  if (!isRecord(type)) return 'unknown';
  if (type._type === 'Value') return String(type.dtype ?? 'value');
  if (type._type === 'Sequence' || type._type === 'List' || type._type === 'LargeList') return `list<${featureType(type.feature)}>`;
  if (typeof type._type === 'string') return type._type;
  return 'struct';
}

const CAPTION_COLUMNS = ['caption', 'text', 'en_text', 'description', 'gpt4_turbo_caption', 'blip_caption', 'prompt', 'label', 'answer', 'title'];

/** What a dataset is, from its columns and feature types: the library format and mapping, or the image layout. */
export function guessFromFeatures(features: readonly { name: string; type: string }[]): HubDatasetDetail['guess'] {
  const columns = features.map((feature) => feature.name);
  const images = features.filter((feature) => /\bImage\b/.test(feature.type)).map((feature) => feature.name);
  if (images.length > 0) {
    const has = (name: string): boolean => columns.includes(name);
    const mapping: Record<string, string> = { image: images[0] as string };
    let kind: ImageDatasetKind = 'caption';
    if (has('messages') || has('conversations')) {
      kind = 'vqa';
      mapping.messages = has('messages') ? 'messages' : 'conversations';
    } else if ((has('question') || has('query')) && (has('answer') || has('label') || has('answers'))) {
      kind = 'vqa';
      mapping.question = has('question') ? 'question' : 'query';
      mapping.answer = has('answer') ? 'answer' : has('label') ? 'label' : 'answers';
    } else {
      const caption = CAPTION_COLUMNS.find(has) ?? features.find((feature) => feature.type === 'string' && !images.includes(feature.name))?.name;
      if (caption) mapping.caption = caption;
      if (images.length > 1) {
        kind = 'paired';
        const control = images.find((name) => /control|condition|source|before|input|original/i.test(name)) ?? images[1];
        const target = images.find((name) => name !== control) ?? images[0];
        mapping.image = target as string;
        mapping.control = control as string;
      }
    }
    return { modality: 'image', format: null, image_kind: kind, mapping };
  }
  const format = guessFormat(columns);
  const mapping: Record<string, string> = {};
  const fields: Record<DatasetFormat, string[]> = { chat: ['messages'], instruction: ['instruction', 'input', 'output'], completion: ['prompt', 'completion'], text: ['text'], preference: ['prompt', 'chosen', 'rejected'], kto: ['prompt', 'completion', 'label'], prompt_answer: ['prompt', 'answer'] };
  for (const field of fields[format]) {
    const column = sourceColumn(field, {}, columns);
    if (column && column !== field) mapping[field] = column;
  }
  if (format === 'preference' && !mapping.prompt && !columns.includes('prompt') && columns.includes('input')) mapping.prompt = 'input';
  if (format === 'text' && !columns.includes('text')) {
    const first = features.find((feature) => feature.type === 'string');
    if (first) mapping.text = first.name;
  }
  return { modality: 'text', format, image_kind: null, mapping };
}

/** A format label for the card from a guess. */
export function hubFormat(guess: HubDatasetDetail['guess']): HubFormat | null {
  if (guess.modality === 'image') return guess.image_kind === 'vqa' ? 'vqa' : guess.image_kind === 'paired' ? 'paired' : 'image-caption';
  return guess.format;
}

const SIZE_TAG: Record<string, number> = { 'n<1K': 500, '1K<n<10K': 5000, '10K<n<100K': 50_000, '100K<n<1M': 500_000, '1M<n<10M': 5_000_000, '10M<n<100M': 50_000_000 };

/** A card from the Hub's dataset JSON (rows from its size tag, roughly, until the viewer says). */
export function cardFromJson(item: HubDatasetJson): HubDatasetCard {
  const tags = item.tags ?? [];
  const tag = (prefix: string): string[] => tags.filter((value) => value.startsWith(prefix)).map((value) => value.slice(prefix.length));
  const tasks = [...tag('task_categories:'), ...(item.cardData?.task_categories ?? [])];
  const modalities = tag('modality:');
  const image = modalities.includes('image') || tasks.some((task) => /image|visual/.test(task));
  let task: HubTask | null = null;
  const lower = `${item.id} ${tags.join(' ')}`.toLowerCase();
  if (tasks.includes('text-to-image')) task = 'image-gen';
  else if (tasks.includes('visual-question-answering') || tasks.includes('image-text-to-text')) task = 'vqa';
  else if (/ocr/.test(lower) && image) task = 'ocr';
  else if (tasks.includes('image-to-text') || (image && /caption/.test(lower))) task = 'caption';
  else if (/\b(dpo|orpo|preference|rlhf|kto)\b/.test(lower)) task = 'preference';
  else if (/\b(reasoning|math|gsm8k|grpo|r1)\b/.test(lower)) task = 'reasoning';
  else if (/\b(sharegpt|chatml|conversation|chat|dialog)/.test(lower)) task = 'chat';
  else if (/instruct|alpaca/.test(lower)) task = 'instruction';
  else if (tasks.includes('text-generation') || tasks.includes('question-answering')) task = 'instruction';
  const license = Array.isArray(item.cardData?.license) ? (item.cardData?.license[0] ?? null) : (item.cardData?.license ?? tag('license:')[0] ?? null);
  const size = tag('size_categories:')[0];
  const format: HubFormat | null = task === 'chat' ? 'chat' : task === 'instruction' ? 'instruction' : task === 'preference' ? 'preference' : task === 'reasoning' ? 'prompt_answer' : task === 'vqa' ? 'vqa' : task === 'caption' || task === 'ocr' || task === 'image-gen' ? 'image-caption' : null;
  const modality: DatasetModality = image && task !== 'chat' && task !== 'instruction' ? 'image' : 'text';
  const description = typeof item.description === 'string' ? item.description.replace(/\s+/g, ' ').replace(/Dataset Card for [^.]*?(?=\s[A-Z])/i, '').trim() : '';
  const [author] = item.id.split('/');
  return {
    id: item.id,
    author: item.author ?? author ?? item.id,
    title: (typeof item.cardData?.pretty_name === 'string' && item.cardData.pretty_name) || (item.id.split('/')[1] ?? item.id),
    blurb: description ? description.slice(0, 280) : null,
    task,
    format,
    modality,
    suited: suitedFor(modality, format === 'chat' || format === 'instruction' || format === 'preference' || format === 'prompt_answer' ? format : null, format === 'vqa' ? 'vqa' : format === 'image-caption' ? 'caption' : null),
    rows: size ? (SIZE_TAG[size] ?? null) : null,
    bytes: null,
    license,
    gated: item.gated === true || item.gated === 'auto' || item.gated === 'manual',
    downloads: item.downloads ?? null,
    likes: item.likes ?? null,
    updated_at: item.lastModified ?? null,
    tags: tags.filter((value) => !/^(region|library|format|size_categories|modality|license|language|task_categories|task_ids|arxiv|doi):/.test(value)).slice(0, 12),
    in_library: [],
  };
}

const TASK_FILTER: Record<HubTask, { filter: string | null; words: string }> = {
  chat: { filter: 'task_categories:text-generation', words: 'chat' },
  instruction: { filter: 'task_categories:text-generation', words: 'instruct' },
  preference: { filter: null, words: 'dpo' },
  reasoning: { filter: null, words: 'reasoning' },
  text: { filter: 'task_categories:text-generation', words: '' },
  vqa: { filter: 'task_categories:visual-question-answering', words: '' },
  caption: { filter: 'task_categories:image-to-text', words: 'caption' },
  ocr: { filter: 'task_categories:image-to-text', words: 'ocr' },
  'image-gen': { filter: 'task_categories:text-to-image', words: '' },
};

/** The dataset browser (`/v1/training/hub/*`): curated collections, search, details, first rows, preview images. */
export class DatasetBrowser {
  constructor(
    private readonly ctx: AppContext,
    private readonly store: DatasetStore,
    readonly hub: DatasetHub,
    /** Whether the owner's Hugging Face token may be used for this caller (`generators.training.hub_token_for`). */
    readonly tokenFor: (principal: Principal) => boolean = () => true,
  ) {}

  /**
   * The dataset as this caller may read it. Without the token (`hub_token_for: admin` and a caller who is not an
   * admin), a private or gated repo is refused: the owner's token must not open it for them.
   */
  async readable(principal: Principal, repo: string): Promise<{ live: HubDatasetJson; token: boolean }> {
    const token = this.tokenFor(principal);
    const live = await this.hub.dataset(repo, token);
    if (!token && (live.private === true || (live.gated !== undefined && live.gated !== false))) {
      throw new ApiError(403, 'forbidden', `${live.id} is private or gated on Hugging Face: ask the owner of this server to download it for you`);
    }
    return { live, token };
  }

  /** Ids of library datasets downloaded from each repo that this caller can see. */
  private inLibrary(principal: Principal): Map<string, string[]> {
    const map = new Map<string, string[]>();
    const rows = this.ctx.db.all<{ id: string; repo: string | null; origin: string | null; source: string }>(
      "SELECT id, json_extract(meta, '$.hub.repo') AS repo, origin, source, owner, account FROM training_datasets WHERE source = 'huggingface'",
    );
    for (const row of rows) {
      const stored = this.store.row(row.id);
      if (!stored || !this.store.visible(principal, stored)) continue;
      const repo = (row.repo ?? row.origin?.split(':')[0]?.split('/').slice(0, 2).join('/') ?? '').toLowerCase();
      if (!repo) continue;
      map.set(repo, [...(map.get(repo) ?? []), row.id]);
    }
    return map;
  }

  async curated(principal: Principal): Promise<HubCurated> {
    const library = this.inLibrary(principal);
    const errors: string[] = [];
    const collections = [];
    for (const collection of CURATED) {
      const items: HubDatasetCard[] = [];
      for (const entry of collection.items) {
        const card = curatedCard(entry);
        card.in_library = library.get(entry.id.toLowerCase()) ?? [];
        items.push(card);
      }
      collections.push({ id: collection.id, title: collection.title, blurb: collection.blurb, items });
    }
    // Live numbers (downloads, likes, gated, licence) in one search per author group is not offered by the Hub;
    // read them one by one, from the cache after the first time, and keep the built-in values when it fails.
    const all = collections.flatMap((collection) => collection.items);
    // Four at a time: small JSON answers, but no burst of connections on the home line.
    let next = 0;
    const one = async (card: HubDatasetCard): Promise<void> => {
      try {
        const live = await this.hub.dataset(card.id, this.tokenFor(principal));
        card.downloads = live.downloads ?? null;
        card.likes = live.likes ?? null;
        card.gated = live.gated === true || live.gated === 'auto' || live.gated === 'manual';
        card.updated_at = live.lastModified ?? null;
        const license = Array.isArray(live.cardData?.license) ? live.cardData?.license[0] : live.cardData?.license;
        if (license) card.license = license;
      } catch (error) {
        if (errors.length < 5) errors.push(`${card.id}: ${errorMessage(error)}`);
      }
    };
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < all.length) {
        const card = all[next] as HubDatasetCard;
        next += 1;
        await one(card);
      }
    }));
    return { collections, errors };
  }

  async search(principal: Principal, input: { q: string; sort: string; task?: string; limit: number }): Promise<HubSearchResult> {
    if (!(HUB_DATASET_SORTS as readonly string[]).includes(input.sort)) throw new ApiError(400, 'invalid_request', `sort: one of ${HUB_DATASET_SORTS.join(', ')}`);
    if (input.task && !(HUB_TASKS as readonly string[]).includes(input.task)) throw new ApiError(400, 'invalid_request', `task: one of ${HUB_TASKS.join(', ')}`);
    const task = input.task ? TASK_FILTER[input.task as HubTask] : null;
    const q = [input.q.trim(), input.q.trim() ? '' : (task?.words ?? '')].filter(Boolean).join(' ').slice(0, 200);
    const result = await this.hub.search({ q, sort: input.sort as (typeof HUB_DATASET_SORTS)[number], filter: task?.filter ?? null, limit: input.limit }, this.tokenFor(principal));
    const library = this.inLibrary(principal);
    const results = result.value.filter((item) => !item.private && !item.disabled).map((item) => {
      const card = cardFromJson(item);
      const curated = curatedEntry(item.id);
      if (curated) {
        card.note = curated.note;
        card.format = curated.format;
        card.task = curated.task;
        card.suited = curated.suited;
      }
      card.in_library = library.get(item.id.toLowerCase()) ?? [];
      return card;
    });
    return { results, cached_s: Math.round(result.age / 1000) };
  }

  /** Splits with rows and parquet sizes, from the viewer (`/splits`, `/size`). */
  async splits(repo: string, token = true): Promise<HubSplitInfo[]> {
    const splits = await this.hub.viewer<{ splits?: { config: string; split: string }[] }>('splits', { dataset: repo }, token);
    const size = await this.hub.viewer<{ size?: { splits?: { config: string; split: string; num_rows?: number; num_bytes_parquet_files?: number }[] } }>('size', { dataset: repo }, token).catch(() => null);
    const sizes = size?.size?.splits ?? [];
    return (splits?.splits ?? []).slice(0, 200).map((item) => {
      const known = sizes.find((entry) => entry.config === item.config && entry.split === item.split);
      return { config: item.config, split: item.split, rows: known?.num_rows ?? null, bytes: known?.num_bytes_parquet_files ?? null };
    });
  }

  async detail(principal: Principal, repo: string): Promise<HubDatasetDetail> {
    const { live, token } = await this.readable(principal, repo);
    const card = cardFromJson(live);
    const curated = curatedEntry(repo);
    const splits = await this.splits(live.id, token).catch(() => [] as HubSplitInfo[]);
    const chosen = splits.find((item) => (!curated?.config || item.config === curated.config) && item.split === (curated?.split ?? 'train')) ?? splits.find((item) => item.split === 'train') ?? splits[0];
    let features: { name: string; type: string }[] = [];
    if (chosen) {
      const first = await this.hub.viewer<{ features?: ViewerFeature[] }>('first-rows', { dataset: live.id, config: chosen.config, split: chosen.split }, token).catch(() => null);
      features = (first?.features ?? []).map((feature) => ({ name: feature.name, type: featureType(feature.type) }));
    }
    const guess = guessFromFeatures(features);
    if (curated?.mapping) guess.mapping = { ...guess.mapping, ...curated.mapping };
    if (curated?.image_kind) guess.image_kind = curated.image_kind;
    if (curated && guess.modality === 'text' && curated.format !== 'image-caption' && curated.format !== 'vqa' && curated.format !== 'paired') guess.format = curated.format;
    const format = curated?.format ?? hubFormat(guess) ?? card.format;
    const modality = guess.modality;
    const readme = await this.hub.readme(live.id, 'main', token).catch(() => null);
    const library = this.inLibrary(principal);
    return {
      ...card,
      ...(curated ? { title: curated.title, note: curated.note, task: curated.task, ...(curated.config ? { config: curated.config } : {}), ...(curated.split ? { split: curated.split } : {}), ...(curated.mapping ? { mapping: curated.mapping } : {}) } : {}),
      format,
      modality,
      suited: curated?.suited ?? suitedFor(modality, guess.format, guess.image_kind),
      rows: chosen?.rows ?? card.rows,
      bytes: chosen?.bytes ?? card.bytes,
      in_library: library.get(live.id.toLowerCase()) ?? [],
      sha: live.sha ?? null,
      readme,
      splits,
      features,
      image_columns: features.filter((feature) => /\bImage\b/.test(feature.type)).map((feature) => feature.name),
      guess,
      token: token && this.hub.token() !== null,
    };
  }

  /** The first rows of a split; image cells point at the asset proxy. */
  async preview(principal: Principal, repo: string, config: string, split: string): Promise<HubPreview> {
    const { token } = await this.readable(principal, repo);
    const first = await this.hub.viewer<{ features?: ViewerFeature[]; rows?: { row: Record<string, unknown> }[]; truncated?: boolean }>('first-rows', { dataset: repo, config, split }, token);
    if (!first) throw new ApiError(404, 'not_found', `The Hub has no preview of ${repo} (${config}/${split})`);
    const proxy = (value: unknown, depth = 0): unknown => {
      if (depth > 4) return null;
      if (isRecord(value) && typeof value.src === 'string' && this.hub.isAsset(value.src)) return { image: `/v1/training/hub/asset?u=${encodeURIComponent(value.src)}`, ...(typeof value.width === 'number' ? { width: value.width, height: value.height } : {}) };
      if (typeof value === 'string') return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
      if (Array.isArray(value)) return value.slice(0, 20).map((item) => proxy(item, depth + 1));
      if (isRecord(value)) return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key, proxy(item, depth + 1)]));
      return value;
    };
    return {
      config,
      split,
      columns: (first.features ?? []).map((feature) => ({ name: feature.name, type: featureType(feature.type) })),
      rows: (first.rows ?? []).slice(0, 20).map((item) => proxy(item.row) as Record<string, unknown>),
      truncated: first.truncated === true,
    };
  }
}
