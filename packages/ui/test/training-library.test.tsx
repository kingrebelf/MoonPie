/** The Dataset Library: its pure helpers, and every screen drawn from fixtures (first paint, no host calls). */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  DATASET_TEMPLATES, DatasetRowsEditSchema, aspectBuckets,
  type Dataset, type DatasetImage, type DatasetImagesPage, type DatasetLibraryFields, type HubCurated, type HubDatasetDetail, type TrainingInfo, BASE_MODELS, TRAINING_METHODS,
} from '@moonpie/shared';
import { DatasetLibrary, HubDetailBody, TrainingStudio, datasetLibrary as L, type LibraryHost, type TrainingHost } from '../src/training';

const NOW = 1_764_300_000;
const info: TrainingInfo = {
  available: true, detail: null, gpus: [{ index: 0, name: 'V100', vram_mb: 32_768, free_mb: 30_000, busy: false, bf16: false }], base_models: BASE_MODELS, methods: TRAINING_METHODS,
  teachers: [], chat_templates: ['chatml'], versions: {}, can_register: true,
};
const lib = (extra: Partial<DatasetLibraryFields> = {}): DatasetLibraryFields => ({
  modality: 'text', image_kind: null, tags: [], description: '', version: 3, disk_bytes: 5_000_000, images: 0, parent_id: null, hub: null, download: null, task: null, account: 'owner', ...extra,
});
const ds = (id: string, name: string, extra: Partial<Dataset> = {}): Dataset => ({
  id, name, format: 'instruction', source: 'manual', origin: null, state: 'ready', job_id: null, error: null, rows: 120, tokens_est: 30_000, columns: ['instruction', 'input', 'output'], mapping: {},
  preview: [{ instruction: 'Say hi', output: 'Hi!' }], created_at: NOW - 3600, owner: 'owner', bytes: 90_000, ...extra,
});
const datasets: Dataset[] = [
  ds('ds_text000001', 'Support answers', { library: lib({ tags: ['support', 'v1'], description: 'Answers we liked.' }) }),
  ds('ds_chat000001', 'Chats', { format: 'chat', columns: ['conversations'], mapping: { messages: 'conversations' }, library: lib({ tags: ['support'] }) }),
  ds('ds_dl00000001', 'FineTome', { source: 'huggingface', state: 'downloading', library: lib({ hub: { repo: 'mlabonne/FineTome-100k', config: null, split: 'train', revision: null, license: 'mit', gated: false }, download: { dataset_id: 'ds_dl00000001', name: 'FineTome', repo: 'mlabonne/FineTome-100k', state: 'downloading', bytes: 40_000_000, total: 117_000_000, files_done: 0, files_total: 1, speed_bps: 5_000_000, eta_s: 16, error: null } }) }),
  ds('ds_img0000001', 'My dog LoRA', { format: 'text', rows: 0, library: lib({ modality: 'image', image_kind: 'caption', images: 2, tags: ['lora'] }) }),
  ds('ds_plain00001', 'Old one without library fields'),
];
const image = (id: string, extra: Partial<DatasetImage> = {}): DatasetImage => ({
  id, name: `${id}.png`, width: 1200, height: 800, bytes: 100_000, sha256: 'x', phash: null, sharpness: 100, caption: 'a dog on a beach', tags: ['dog', 'beach'], extra: {}, crop: { x: 200, y: 0, w: 800, h: 800 },
  bucket: { w: 1024, h: 1024 }, face: null, subject: null, has_mask: true, has_control: false, split: 'train', flags: ['blurry'], excluded: false, position: 0, created_at: NOW, updated_at: NOW,
  thumb_url: `/t/${id}`, url: `/f/${id}`, ...extra,
});
const imagesPage: DatasetImagesPage = { images: [image('im_a'), image('im_b', { split: 'val', flags: [], crop: null, has_mask: false, caption: '' })], total: 2, offset: 0, flags: { blurry: 1, no_caption: 1 }, trigger: 'mp_dog', caption_template: '{trigger}, {caption}' };
const card = { id: 'mlabonne/FineTome-100k', author: 'mlabonne', title: 'FineTome 100k', blurb: 'Chat data', task: 'chat' as const, format: 'chat' as const, modality: 'text' as const, suited: ['sft' as const], rows: 100_000, bytes: 117_000_000, license: 'mit', gated: false, downloads: 1000, likes: 10, updated_at: null, tags: [], in_library: ['ds_dl00000001'], note: 'Used in the Llama notebook' };
const curated: HubCurated = { collections: [{ id: 'unsloth', title: "Unsloth's recommended", blurb: 'Good first sets', items: [card, { ...card, id: 'openai/gsm8k', author: 'openai', title: 'GSM8K', task: 'reasoning', format: 'prompt_answer', gated: true, in_library: [] }] }], errors: [] };
const detail: HubDatasetDetail = {
  ...card, sha: null, readme: '# FineTome', splits: [{ config: 'default', split: 'train', rows: 100_000, bytes: 117_000_000 }], features: [{ name: 'conversations', type: 'list' }, { name: 'image', type: 'Image' }], image_columns: [],
  guess: { modality: 'text', format: 'chat', image_kind: null, mapping: { messages: 'conversations' } }, token: true,
};

const nope = () => Promise.reject(new Error('offline'));
const libraryHost = new Proxy({ hub: new Proxy({}, { get: () => nope }) }, { get: (t, k) => (k === 'hub' ? t.hub : nope) }) as unknown as LibraryHost;
const host = new Proxy({ library: libraryHost }, { get: (t, k) => (k === 'library' ? t.library : new Proxy({}, { get: () => nope })) }) as unknown as TrainingHost;
const html = (n: React.ReactElement) => renderToStaticMarkup(n);
const nothing = () => undefined;
const base = { host: null, lib: null, info, datasets, onSelect: nothing, onChanged: nothing, onError: nothing, onMode: nothing };

/* ------------------------------------------------------------------ helpers */

describe('library helpers', () => {
  it('reads library fields with defaults and filters the library', () => {
    expect(L.libOf(datasets[4]!)).toMatchObject({ modality: 'text', version: 1, disk_bytes: 90_000, tags: [] });
    expect(L.isImageDataset(datasets[3]!)).toBe(true);
    expect(L.isBusyDataset(datasets[2]!)).toBe(true);
    expect(L.isBusyDataset(datasets[0]!)).toBe(false);
    const f = (p: Partial<typeof L.EMPTY_FILTER>) => L.filterLibrary(datasets, { ...L.EMPTY_FILTER, ...p }).map((d) => d.id);
    expect(f({ modality: 'image' })).toEqual(['ds_img0000001']);
    expect(f({ tags: ['support'] })).toEqual(['ds_text000001', 'ds_chat000001']);
    expect(f({ tags: ['support', 'v1'] })).toEqual(['ds_text000001']);
    expect(f({ q: 'finetome' })).toEqual(['ds_dl00000001']);
    expect(f({ q: 'liked answers' })).toEqual(['ds_text000001']);
    expect(f({ format: 'chat' })).toEqual(['ds_chat000001']);
    expect(f({ format: 'image:caption' })).toEqual(['ds_img0000001']);
    expect(f({ format: 'text' })).toEqual([]);
    expect(L.tagCounts(datasets)[0]).toEqual({ tag: 'support', count: 2 });
    expect(L.cleanTags([' a ', 'a', '', 'b'.repeat(50)])).toEqual(['a', 'b'.repeat(40)]);
  });

  it('words downloads: speed, ETA, throttle, progress', () => {
    expect(L.throttleText({ connections: 2, max_bytes_per_s: 5 * 1024 * 1024 })).toBe('2 connections · 5 MiB/s');
    expect(L.throttleText({ connections: 1, max_bytes_per_s: 0 })).toBe('1 connection · no speed limit');
    expect(L.etaText(30)).toBe('30 s left');
    expect(L.etaText(3900)).toBe('1 h 5 min left');
    expect(L.etaText(null)).toBe('');
    expect(L.downloadFraction({ bytes: 50, total: 200, files_done: 0, files_total: 0, state: 'downloading' })).toBe(0.25);
    expect(L.downloadFraction({ bytes: 50, total: null, files_done: 1, files_total: 4, state: 'downloading' })).toBe(0.25);
    expect(L.downloadFraction({ bytes: 0, total: null, files_done: 0, files_total: 0, state: 'queued' })).toBeNull();
    expect(L.isActiveDownload({ state: 'paused' })).toBe(false);
  });

  it('batches uploads by count and size, keeping a caption with its picture', () => {
    const f = (name: string, size = 10) => ({ name, size });
    const many = Array.from({ length: 95 }, (_v, i) => f(`a/${String(i).padStart(3, '0')}.png`));
    expect(L.batchFiles(many).map((b) => b.length)).toEqual([40, 40, 15]);
    const big = [f('x.png', 50), f('y.png', 50), f('z.png', 200)];
    expect(L.batchFiles(big, 40, 100).map((b) => b.map((x) => x.name))).toEqual([['x.png', 'y.png'], ['z.png']]);
    const paired = [f('b.txt', 1), f('a.png', 60), f('b.png', 39), f('a.txt', 1)];
    const batches = L.batchFiles(paired, 40, 100);
    for (const b of batches) for (const x of b) if (x.name.endsWith('.txt')) expect(b.some((y) => y.name === x.name.replace('.txt', '.png'))).toBe(true);
    const sorted = L.sortUploads([{ name: 'a.png' }, { name: 'notes.docx' }, { name: '.DS_Store' }, { name: 'b.zip' }, { name: 'c.txt' }, { name: 'x', path: '__MACOSX/x.png' }]);
    expect(sorted.send.map((x) => x.name)).toEqual(['a.png', 'b.zip', 'c.txt']);
    expect(sorted.skipped).toHaveLength(3);
  });

  it('edits rows of every format in their stored columns', () => {
    expect(L.readTurns([{ from: 'human', value: 'hi' }, { from: 'gpt', value: 'yo' }])).toEqual({ turns: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }], style: 'sharegpt' });
    expect(L.writeTurns([{ role: 'user', content: 'hi' }], 'sharegpt')).toEqual([{ from: 'human', value: 'hi' }]);
    expect(L.readTurns('[{"role":"system","content":"s"}]').turns[0]).toEqual({ role: 'system', content: 's' });
    expect(L.emptyRow('chat', { messages: 'conversations' })).toHaveProperty('conversations');
    expect(L.emptyRow('kto')).toEqual({ prompt: '', completion: '', label: true });
    expect(L.rowProblem('instruction', {}, { instruction: 'x', output: '' })).toMatch(/Answer/);
    expect(L.rowProblem('instruction', {}, { instruction: 'x', output: 'y' })).toBeNull();
    expect(L.rowProblem('chat', {}, { messages: [{ role: 'user', content: 'hi' }] })).toMatch(/assistant/);
    expect(L.rowProblem('kto', {}, { prompt: 'a', completion: 'b', label: false })).toBeNull();
    expect(L.usableNote({ _usable: false })).toMatch(/cannot/);
    expect(L.usableNote({ _usable: true })).toBeNull();
    const edit = L.rowsEdit(new Map([[3, { a: 1, _usable: true }], [5, { a: 2 }]]), new Set([5, 1]), [{ b: 1, _usable: false }], { snapshot: true, base_version: 4 });
    expect(edit).toEqual({ set: [{ index: 3, row: { a: 1 } }], delete: [1, 5], append: [{ b: 1 }], snapshot: true, base_version: 4 });
    expect(DatasetRowsEditSchema.safeParse(edit).success).toBe(true);
    expect(L.applyImportMapping([{ q: 'hi', a: 'yo', good: 'yes' }], 'kto', { prompt: 'q', completion: 'a', label: 'good' })).toEqual([{ prompt: 'hi', completion: 'yo', label: true }]);
    expect(L.applyImportMapping([{ q: 'hi', a: 'yo' }], 'instruction', { instruction: 'q', output: 'a' }, { instruction: 'question' })).toEqual([{ question: 'hi', output: 'yo' }]);
    expect(L.isConflict(Object.assign(new Error('x'), { status: 409 }))).toBe(true);
    expect(L.isConflict(new Error('The dataset changed since you read it'))).toBe(true);
    expect(L.isConflict(new Error('nope'))).toBe(false);
  });

  it('picks a method for a dataset format and groups templates', () => {
    expect(L.methodForFormat('sft', 'chat')).toBe('sft');
    expect(L.methodForFormat('sft', 'preference')).toBe('dpo');
    expect(L.methodForFormat('dpo', 'prompt_answer')).toBe('grpo');
    expect(L.methodForFormat('sft', 'text')).toBe('cpt');
    const g = L.templateGroups(DATASET_TEMPLATES);
    expect(g.text.length + g.image.length).toBe(DATASET_TEMPLATES.length);
    expect(g.image.every((t) => t.modality === 'image')).toBe(true);
  });

  it('keeps split shares adding up to one', () => {
    const r = L.rebalance({ train: 0.9, val: 0.1, test: 0 }, 'test', 0.2);
    expect(r.test).toBe(0.2);
    expect(r.train + r.val + r.test).toBeCloseTo(1, 5);
    expect(L.rebalance({ train: 1, val: 0, test: 0 }, 'train', 0.5)).toEqual({ train: 0.5, val: 0.25, test: 0.25 });
  });

  it('selects with click, ctrl-click and shift-click', () => {
    const order = ['a', 'b', 'c', 'd', 'e'];
    let s = L.clickSelect(order, new Set(), null, 'b', 'toggle');
    s = L.clickSelect(order, s, 'b', 'd', 'range');
    expect([...s].sort()).toEqual(['b', 'c', 'd']);
    s = L.clickSelect(order, s, 'd', 'c', 'toggle');
    expect([...s].sort()).toEqual(['b', 'd']);
    expect([...L.clickSelect(order, new Set(['a']), null, 'a', 'single')]).toEqual([]);
  });

  it('moves and resizes crops inside the picture, keeping the aspect', () => {
    const W = 1200;
    const H = 800;
    expect(L.cropBox({ x: 300, y: 0, w: 600, h: 800 }, W, H)).toEqual({ left: '25.00%', top: '0.00%', width: '50.00%', height: '100.00%' });
    expect(L.cropBox(null, W, H)).toBeNull();
    const moved = L.dragCrop({ x: 0, y: 0, w: 400, h: 400 }, 'move', 1000, -50, 1, W, H);
    expect(moved).toEqual({ x: 800, y: 0, w: 400, h: 400 });
    const grown = L.dragCrop({ x: 100, y: 100, w: 400, h: 400 }, 'se', 300, 100, 1, W, H);
    expect(grown.w / grown.h).toBeCloseTo(1, 2);
    expect(grown.x).toBe(100);
    const free = L.dragCrop({ x: 100, y: 100, w: 400, h: 400 }, 'nw', -500, -500, null, W, H);
    expect(free).toEqual({ x: 0, y: 0, w: 500, h: 500 });
    const fit = L.fitAspect({ x: 0, y: 0, w: W, h: H }, 16 / 9, W, H);
    expect(fit.w / fit.h).toBeCloseTo(16 / 9, 1);
    expect(fit.y + fit.h).toBeLessThanOrEqual(H);
    expect(L.clampCrop({ x: -5, y: 700, w: 2, h: 400 }, W, H)).toEqual({ x: 0, y: 400, w: 8, h: 400 });
    expect(aspectBuckets(1024).length).toBeGreaterThan(5);
  });
});

/* ------------------------------------------------------------------ screens */

describe('the library screens draw from fixtures', () => {
  it('the library grid: cards, tags, states, filters', () => {
    const out = html(createElement(DatasetLibrary, { ...base, selected: null, mode: 'library' }));
    expect(out).toContain('data-testid="ds-library"');
    for (const d of datasets) expect(out).toContain(`data-testid="ds-card-${d.id}"`);
    expect(out).toContain('#support');
    expect(out).toContain('aria-pressed="false"');
    expect(out).toContain('Downloading');
    expect(out).toContain('Image + caption');
    expect(out).toContain('v3');
  });

  it('the Hub browser: curated cards with logos, badges and downloads with the throttle', () => {
    const out = html(createElement(DatasetLibrary, {
      ...base, selected: null, mode: 'browse',
      initial: { curated, downloads: { downloads: [datasets[2]!.library!.download!], limits: { connections: 2, max_bytes_per_s: 5 * 1024 * 1024 } } },
    }));
    expect(out).toContain('data-testid="ds-browser"');
    expect(out).toContain('data-testid="hub-card-mlabonne/FineTome-100k"');
    expect(out).toContain('In library');
    expect(out).toContain('Chat (ShareGPT / ChatML)');
    expect(out).toContain('Unsloth&#x27;s recommended');
    expect(out).toContain('Throttled to 2 connections · 5 MiB/s');
    expect(out).toContain('data-testid="ds-dl-ds_dl00000001"');
    expect(out).toContain('aria-label="Gated"');
  });

  it('the Hub detail: splits, features, mapping and the download form', () => {
    const out = html(createElement(HubDetailBody, { card, ctx: { host: null, lib: null, onError: nothing, onChanged: nothing }, onDownloaded: nothing, onOpenDataset: nothing, inLibrary: ['ds_dl00000001'], initial: { detail, preview: { config: 'default', split: 'train', columns: [{ name: 'image', type: 'Image' }, { name: 'text', type: 'string' }], rows: [{ image: { image: '/img/1' }, text: 'hello' }], truncated: false } } }));
    expect(out).toContain('data-testid="hub-splits"');
    expect(out).toContain('data-testid="ds-download"');
    expect(out).toContain('data-testid="hub-preview"');
    expect(out).toContain('src="/img/1"');
    expect(out).toContain('Already in your library');
  });

  it('new dataset: templates in groups and the other ways', () => {
    const out = html(createElement(DatasetLibrary, { ...base, selected: null, mode: 'new' }));
    for (const t of DATASET_TEMPLATES) expect(out).toContain(`data-testid="ds-template-${t.id}"`);
    expect(out).toContain('tr-ds-upload');
    expect(out).toContain('Have a teacher write it');
  });

  it('a text dataset: header, row editor for its format, use in a run', () => {
    const out = html(createElement(DatasetLibrary, {
      ...base, selected: 'ds_chat000001', mode: 'library', onUseInRun: nothing,
      initial: { rows: { rows: [{ conversations: [{ from: 'human', value: 'Where is my order?' }, { from: 'gpt', value: 'Let me check.' }], _usable: true }, { conversations: [{ from: 'human', value: 'x' }], _usable: 'No assistant answer.' }], total: 2, offset: 0 } },
    }));
    expect(out).toContain('data-testid="ds-row-editor"');
    expect(out).toContain('Where is my order?');
    expect(out).toContain('No assistant answer.');
    expect(out).toContain('data-testid="ds-use-in-run"');
    expect(out).toContain('Add a user turn');
    for (const tab of ['import', 'chats', 'columns', 'versions', 'tools', 'export']) {
      const t = html(createElement(DatasetLibrary, { ...base, selected: 'ds_text000001', mode: 'library', initial: { detailTab: tab, versions: [{ version: 2, note: 'before cleaning', rows: 100, images: 0, bytes: 1000, created_at: NOW, auto: false }], exports: [{ file: 'a.jsonl', format: 'jsonl', bytes: 1000, created_at: NOW, url: '/x', state: 'ready', error: null }] } }));
      expect(t).toContain('Answers we liked.');
    }
    const ver = html(createElement(DatasetLibrary, { ...base, selected: 'ds_text000001', mode: 'library', initial: { detailTab: 'versions', versions: [{ version: 2, note: 'before cleaning', rows: 100, images: 0, bytes: 1000, created_at: NOW, auto: false }] } }));
    expect(ver).toContain('before cleaning');
    const kto = html(createElement(DatasetLibrary, { ...base, datasets: [ds('ds_kto0000001', 'Thumbs', { format: 'kto', library: lib() })], selected: 'ds_kto0000001', mode: 'library', initial: { rows: { rows: [{ prompt: 'p', completion: 'c', label: false }], total: 1, offset: 0 } } }));
    expect(kto).toContain('Good');
    expect(kto).toContain('Bad');
  });

  it('an image dataset: grid with crops, flags, masks, bulk tools and the run note', () => {
    const out = html(createElement(DatasetLibrary, { ...base, selected: 'ds_img0000001', mode: 'library', initial: { images: imagesPage } }));
    expect(out).toContain('data-testid="ds-image-grid"');
    expect(out).toContain('data-testid="ds-image-im_a"');
    expect(out).toContain('tr-lib-image__crop');
    expect(out).toContain('left:16.67%');
    expect(out).toContain('Blurry');
    expect(out).toContain('mask');
    expect(out).toContain('val');
    expect(out).toContain('Diffusion LoRA kit');
    expect(out).not.toContain('ds-use-in-run');
    expect(out).toContain('data-testid="ds-template-preview"');
    expect(out).toContain('mp_dog, a dog on a beach');
    for (const tab of ['add', 'checks', 'tools', 'export']) {
      const t = html(createElement(DatasetLibrary, { ...base, selected: 'ds_img0000001', mode: 'library', initial: { images: imagesPage, detailTab: tab } }));
      expect(t).toContain('data-testid="ds-detail"');
    }
    expect(html(createElement(DatasetLibrary, { ...base, selected: 'ds_img0000001', mode: 'library', initial: { images: imagesPage, detailTab: 'add' } }))).toContain('data-testid="ds-image-drop"');
    expect(html(createElement(DatasetLibrary, { ...base, selected: 'ds_img0000001', mode: 'library', initial: { images: imagesPage, detailTab: 'checks' } }))).toContain('data-testid="ds-flag-blurry"');
  });

  it('the studio shows the library when the host has one, and the old screen otherwise', () => {
    const withLib = html(createElement(TrainingStudio, { host, offline: true, initialView: { tab: 'datasets' }, initial: { info, datasets } }));
    expect(withLib).toContain('Browse Hugging Face');
    expect(withLib).toContain('data-testid="ds-library"');
    const plainHost = new Proxy({}, { get: () => new Proxy({}, { get: () => nope }) }) as unknown as TrainingHost;
    const without = html(createElement(TrainingStudio, { host: { ...plainHost, library: undefined } as unknown as TrainingHost, offline: true, initialView: { tab: 'datasets' }, initial: { info, datasets } }));
    expect(without).not.toContain('Browse Hugging Face');
    expect(without).toContain('Have a teacher write it');
    // Image datasets are not offered to a run.
    const wizard = html(createElement(TrainingStudio, { host, offline: true, initialView: { tab: 'new' }, initial: { info, datasets, step: 'data' } }));
    expect(wizard).not.toContain('My dog LoRA');
  });
});
