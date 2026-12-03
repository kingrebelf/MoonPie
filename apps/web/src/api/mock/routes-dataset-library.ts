/**
 * The Dataset Library (`/v1/training/hub/*`, downloads, builder, versions, tools, exports, image datasets) in the mock
 * server. It shares the datasets of routes-training.ts (`trainingMockStore`) and is registered before it, so its
 * fixed paths (`/datasets/tags`, `/datasets/new`...) win over `/datasets/:id`. Downloads advance with time and can be
 * paused; image datasets get procedural pictures (data URLs); captioning and checks run as timed tasks.
 */
import {
  DATASET_TEMPLATES, IMAGE_FLAGS, aspectBuckets, cropFor, fillCaptionTemplate, nearestBucket, suitedFor,
  type Dataset, type DatasetDownloadProgress, type DatasetExportFile, type DatasetFormat, type DatasetImage, type DatasetLibraryFields, type DatasetVersion,
  type HubCollection, type HubDatasetCard, type HubDatasetDetail, type ImageDatasetKind, type ImageFlag,
} from '@moonpie/shared';
import { svgArt, svgDataUrl } from './media';
import { err, json, noContent, type Ctx, type Router } from './router';
import { mockState } from './state';
import { trainingMockStore, type DsSim } from './routes-training';

const now = (): number => Date.now();
const sec = (): number => Date.now() / 1000;
const rid = (p: string): string => `${p}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const LIMITS = { connections: 2, max_bytes_per_s: 5 * 1024 * 1024 };

/* ------------------------------------------------------------------ the curated list */

const card = (id: string, extra: Partial<HubDatasetCard> & Pick<HubDatasetCard, 'title' | 'task' | 'format'>): HubDatasetCard => {
  const modality = extra.format === 'image-caption' || extra.format === 'vqa' || extra.format === 'paired' ? 'image' : 'text';
  const fmt = (['chat', 'instruction', 'completion', 'text', 'preference', 'kto', 'prompt_answer'] as const).includes(extra.format as DatasetFormat) ? (extra.format as DatasetFormat) : null;
  return {
    id, author: id.split('/')[0]!, blurb: null, modality, suited: suitedFor(modality, fmt, extra.format === 'vqa' ? 'vqa' : extra.format === 'paired' ? 'paired' : modality === 'image' ? 'caption' : null),
    rows: null, bytes: null, license: 'apache-2.0', gated: false, downloads: null, likes: null, updated_at: '2026-10-01T00:00:00Z', tags: [], in_library: [], ...extra,
  };
};

const CURATED: HubCollection[] = [
  {
    id: 'unsloth', title: "Unsloth's recommended", blurb: 'The sets the Unsloth notebooks fine-tune on: a good first run.',
    items: [
      card('mlabonne/FineTome-100k', { title: 'FineTome 100k', task: 'chat', format: 'chat', rows: 100_000, bytes: 117_000_000, downloads: 48_200, likes: 210, note: 'Used in the Llama 3.1 and Qwen 3 notebooks (ShareGPT).', mapping: { messages: 'conversations' } }),
      card('yahma/alpaca-cleaned', { title: 'Alpaca (cleaned)', task: 'instruction', format: 'instruction', rows: 51_760, bytes: 24_000_000, downloads: 31_000, likes: 640, license: 'cc-by-4.0', note: 'The classic instruction set, cleaned.' }),
      card('openai/gsm8k', { title: 'GSM8K', task: 'reasoning', format: 'prompt_answer', rows: 7473, bytes: 4_166_000, downloads: 410_000, likes: 720, license: 'mit', config: 'main', note: 'Grade-school maths for GRPO with a correctness reward.', mapping: { prompt: 'question', answer: 'answer' } }),
    ],
  },
  {
    id: 'preference', title: 'Preference pairs', blurb: 'Better and worse answers for DPO, ORPO and SimPO.',
    items: [
      card('mlabonne/orpo-dpo-mix-40k', { title: 'ORPO-DPO mix 40k', task: 'preference', format: 'preference', rows: 44_245, bytes: 92_000_000, downloads: 9_800, likes: 270 }),
      card('trl-lib/ultrafeedback_binarized', { title: 'UltraFeedback (binarized)', task: 'preference', format: 'preference', rows: 62_135, bytes: 131_000_000, downloads: 22_000, likes: 80, license: 'mit' }),
    ],
  },
  {
    id: 'vision', title: 'Vision', blurb: 'Pictures with questions and answers for vision language models.',
    items: [
      card('unsloth/LaTeX_OCR', { title: 'LaTeX OCR', task: 'ocr', format: 'vqa', rows: 68_686, bytes: 1_520_000_000, downloads: 6_100, likes: 45, note: 'Used in the Qwen 2.5 VL notebook.' }),
      card('unsloth/Radiology_mini', { title: 'Radiology mini', task: 'vqa', format: 'vqa', rows: 1978, bytes: 260_000_000, downloads: 1_900, likes: 12, gated: true, license: 'other' }),
    ],
  },
  {
    id: 'image-gen', title: 'Image generation', blurb: 'Captioned pictures for FLUX and SDXL LoRAs.',
    items: [
      card('lambdalabs/naruto-blip-captions', { title: 'Naruto BLIP captions', task: 'image-gen', format: 'image-caption', rows: 1221, bytes: 727_000_000, downloads: 3_400, likes: 160, license: 'other' }),
      card('diffusers/dog-example', { title: 'DreamBooth dog', task: 'image-gen', format: 'image-caption', rows: 5, bytes: 1_200_000, downloads: 12_000, likes: 30, note: 'Five photos of one dog: the classic DreamBooth subject.' }),
    ],
  },
];
const ALL_CARDS = CURATED.flatMap((c) => c.items);

/* ------------------------------------------------------------------ library state */

interface LibSim {
  lib: DatasetLibraryFields;
  /** Download simulation (ms). */
  dl?: { start: number; duration: number; total: number; paused: number | null; failed?: boolean };
  versions: DatasetVersion[];
  exports: DatasetExportFile[];
  images: DatasetImage[];
  trigger: string;
  template: string;
  /** Materialised rows after the first edit. */
  rows?: Record<string, unknown>[];
  task?: { kind: 'caption' | 'check'; start: number; total: number; ids: string[] };
}
const libs = new Map<string, LibSim>();

const ART = ['a red bicycle by a brick wall', 'portrait of a smiling woman in a yellow raincoat', 'a black dog on a beach at sunset', 'mountain lake with pine trees', 'a cat sleeping on a windowsill', 'neon street at night in the rain'];
function makeImage(dsId: string, i: number, kind: ImageDatasetKind): DatasetImage {
  const w = [1024, 832, 1216, 768, 1536, 640][i % 6]!;
  const h = [1024, 1216, 832, 1344, 1024, 480][i % 6]!;
  const prompt = ART[i % ART.length]!;
  const url = svgDataUrl(svgArt(prompt, i + 7, w, h));
  const flags: ImageFlag[] = w < 700 || h < 700 ? ['low_res'] : [];
  if (i % 9 === 4) flags.push('blurry');
  return {
    id: `im_${dsId.slice(3, 9)}${i.toString(36).padStart(4, '0')}`, name: `shoot/${String(i + 1).padStart(3, '0')}.png`, width: w, height: h, bytes: 300_000 + i * 1000, sha256: `${i}`.padStart(64, '0'), phash: null, sharpness: 120,
    caption: i % 4 === 3 ? '' : prompt, tags: prompt.split(' ').filter((x) => x.length > 3).slice(0, 3), extra: kind === 'vqa' ? { question: 'What is in this picture?' } : {},
    crop: null, bucket: null, face: i % 6 === 1 ? { x: Math.round(w * 0.38), y: Math.round(h * 0.18), w: Math.round(w * 0.22), h: Math.round(h * 0.2) } : null, subject: null,
    has_mask: false, has_control: kind === 'paired', split: 'train', flags: flags.concat(i % 4 === 3 ? ['no_caption'] : []), excluded: false, position: i, created_at: sec(), updated_at: sec(), thumb_url: url, url,
  };
}

function baseLib(extra: Partial<DatasetLibraryFields> = {}): DatasetLibraryFields {
  return { modality: 'text', image_kind: null, tags: [], description: '', version: 1, disk_bytes: 0, images: 0, parent_id: null, hub: null, download: null, task: null, account: mockState.user?.username ?? null, ...extra };
}

/** The library record of a dataset (made on first sight for the training mock's own datasets). */
function simOf(s: DsSim): LibSim {
  let l = libs.get(s.ds.id);
  if (!l) {
    l = { lib: baseLib({ disk_bytes: s.ds.bytes }), versions: [], exports: [], images: [], trigger: '', template: '' };
    libs.set(s.ds.id, l);
    attach(s, l);
  }
  return l;
}

/** `library` as a live getter on the dataset, so the training mock's list shows progress too. */
function attach(s: DsSim, l: LibSim): void {
  Object.defineProperty(s.ds, 'library', {
    enumerable: true, configurable: true,
    get: (): DatasetLibraryFields => {
      tick(s, l);
      return { ...l.lib, images: l.images.length || l.lib.images, disk_bytes: l.images.length ? l.images.reduce((n, i) => n + i.bytes, 0) : s.ds.bytes };
    },
  });
}

/** Advances a download and a task with the clock. */
function tick(s: DsSim, l: LibSim): void {
  const t = now();
  if (l.dl) {
    const d = l.dl;
    const frac = d.paused != null ? d.paused : Math.min(1, (t - d.start) / d.duration);
    const done = frac >= 1;
    const state: DatasetDownloadProgress['state'] = d.failed ? 'failed' : d.paused != null ? 'paused' : done ? 'done' : frac > 0.92 ? 'converting' : 'downloading';
    l.lib.download = {
      dataset_id: s.ds.id, name: s.ds.name, repo: l.lib.hub?.repo ?? '', state, bytes: Math.round(d.total * Math.min(frac, 1)), total: d.total, files_done: Math.floor(frac * 3), files_total: 3,
      speed_bps: state === 'downloading' ? LIMITS.max_bytes_per_s * (0.8 + Math.random() * 0.2) : 0, eta_s: state === 'downloading' ? Math.round(((1 - frac) * d.duration) / 1000) : null, error: d.failed ? 'Connection reset' : null,
    };
    if (state !== 'done' && state !== 'failed') s.ds.state = state === 'paused' ? 'paused' : 'downloading';
    if (done && s.ds.state !== 'ready') {
      s.ds.state = 'ready';
      s.readyAt = undefined;
    }
  }
  if (l.task) {
    const k = l.task;
    const doneN = Math.min(k.total, Math.floor((t - k.start) / 400));
    l.lib.task = { kind: k.kind, done: doneN, total: k.total, detail: k.kind === 'caption' ? 'qwen3-vl-8b' : null };
    if (k.kind === 'caption') {
      for (const id of k.ids.slice(0, doneN)) {
        const img = l.images.find((x) => x.id === id);
        if (img && !img.caption) { img.caption = `${ART[img.position % ART.length]}, detailed photo`; img.flags = img.flags.filter((f) => f !== 'no_caption'); img.updated_at = sec(); }
      }
    }
    if (doneN >= k.total) {
      if (k.kind === 'check') for (const img of l.images) img.flags = [...new Set([...img.flags.filter((f) => f !== 'no_caption'), ...(img.caption ? [] : ['no_caption' as const])])];
      l.task = undefined;
      l.lib.task = null;
    }
  }
}

function storeOrFail(): NonNullable<ReturnType<typeof trainingMockStore>> {
  const st = trainingMockStore();
  if (!st) throw new Error('The training mock is not registered.');
  return st;
}
function find(ctx: Ctx): { s: DsSim; l: LibSim } | null {
  const s = storeOrFail().datasets.get(ctx.params['id'] ?? '');
  return s ? { s, l: simOf(s) } : null;
}
const view = (s: DsSim): Dataset => {
  const l = libs.get(s.ds.id);
  if (l) tick(s, l);
  return storeOrFail().dsView(s);
};
/** One CSV line into cells (quotes, doubled quotes). */
function csvCells(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}
const missing = () => err(404, 'not_found', 'No such dataset');

/** Rows as an array (the training mock keeps them as a function); materialised on the first edit. */
function rowsOf(s: DsSim, l: LibSim): Record<string, unknown>[] {
  if (!l.rows) {
    l.rows = Array.from({ length: Math.min(s.ds.rows, 20_000) }, (_v, i) => s.row(i));
    const rows = l.rows;
    s.row = (i) => rows[i] ?? {};
  }
  return l.rows;
}
function setRows(s: DsSim, l: LibSim, rows: Record<string, unknown>[]): void {
  l.rows = rows;
  s.row = (i) => rows[i] ?? {};
  s.ds.rows = rows.length;
  s.ds.bytes = JSON.stringify(rows).length;
  s.ds.columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  storeOrFail().finish(s);
}
function snapshot(s: DsSim, l: LibSim, note: string, auto: boolean): DatasetVersion {
  const v: DatasetVersion = { version: l.lib.version, note, rows: s.ds.rows, images: l.images.length, bytes: s.ds.bytes, created_at: sec(), auto };
  l.versions.push(v);
  l.lib.version += 1;
  return v;
}
const textOf = (r: Record<string, unknown>): string => JSON.stringify(r);
const usable = (ds: Dataset, r: Record<string, unknown>): boolean | string => {
  const m = storeOrFail().mappedRow(ds, r);
  return Object.values(m).some((v) => v != null && v !== '') ? true : 'A required field is empty.';
};

/* ------------------------------------------------------------------ the routes */

export function registerDatasetLibrary(router: Router): void {
  /* ---- the Hub */
  router.get('/v1/training/hub/curated', () => {
    const st = trainingMockStore();
    const inLib = (repo: string) => (st ? [...st.datasets.values()].filter((s) => s.ds.library?.hub?.repo === repo || s.ds.origin?.startsWith(repo)).map((s) => s.ds.id) : []);
    return json({ collections: CURATED.map((c) => ({ ...c, items: c.items.map((i) => ({ ...i, in_library: inLib(i.id) })) })), errors: [] });
  });
  router.get('/v1/training/hub/datasets', (ctx) => {
    const q = (ctx.query.get('q') ?? '').toLowerCase();
    const task = ctx.query.get('task') ?? '';
    const results = ALL_CARDS.filter((c) => (!q || `${c.id} ${c.title}`.toLowerCase().includes(q)) && (!task || c.task === task));
    if (q && !results.some((c) => c.id.toLowerCase() === q)) results.push(card(`${q.includes('/') ? q : `community/${q.replace(/\W+/g, '-') || 'set'}`}`, { title: `${q} (community)`, task: 'chat', format: 'chat', rows: 12_000, bytes: 9_000_000, downloads: 120, likes: 3 }));
    return json({ results, cached_s: 0 });
  });
  router.get('/v1/training/hub/datasets/:owner/:name', (ctx) => {
    const id = `${ctx.params['owner']}/${ctx.params['name']}`;
    const c = ALL_CARDS.find((x) => x.id === id) ?? card(id, { title: ctx.params['name'] ?? id, task: 'chat', format: 'chat', rows: 12_000, bytes: 9_000_000 });
    const image = c.modality === 'image';
    const features = image ? [{ name: 'image', type: 'Image' }, { name: c.format === 'vqa' ? 'question' : 'text', type: 'string' }, ...(c.format === 'vqa' ? [{ name: 'answer', type: 'string' }] : [])]
      : c.format === 'prompt_answer' ? [{ name: 'question', type: 'string' }, { name: 'answer', type: 'string' }]
      : c.format === 'preference' ? [{ name: 'prompt', type: 'string' }, { name: 'chosen', type: 'string' }, { name: 'rejected', type: 'string' }]
      : c.format === 'instruction' ? [{ name: 'instruction', type: 'string' }, { name: 'input', type: 'string' }, { name: 'output', type: 'string' }]
      : [{ name: 'conversations', type: 'list<struct<from: string, value: string>>' }, { name: 'source', type: 'string' }];
    const detail: HubDatasetDetail = {
      ...c, sha: 'abc123', readme: `# ${c.title}\n\n${c.note ?? c.blurb ?? 'A dataset on the Hugging Face Hub.'}\n\nThis is the mock server: the numbers are made up.`,
      splits: [{ config: c.config ?? 'default', split: 'train', rows: c.rows, bytes: c.bytes }, { config: c.config ?? 'default', split: 'test', rows: c.rows ? Math.round(c.rows / 10) : null, bytes: c.bytes ? Math.round(c.bytes / 10) : null }],
      features, image_columns: image ? ['image'] : [],
      guess: { modality: c.modality, format: image ? null : (c.format as DatasetFormat), image_kind: image ? (c.format === 'vqa' ? 'vqa' : c.format === 'paired' ? 'paired' : 'caption') : null, mapping: c.mapping ?? (c.format === 'chat' ? { messages: 'conversations' } : {}) },
      token: false,
    };
    return json(detail);
  });
  router.get('/v1/training/hub/datasets/:owner/:name/preview', (ctx) => {
    const id = `${ctx.params['owner']}/${ctx.params['name']}`;
    const c = ALL_CARDS.find((x) => x.id === id);
    const image = c?.modality === 'image';
    const rows = Array.from({ length: 8 }, (_v, i) => image
      ? { image: { image: svgDataUrl(svgArt(ART[i % ART.length]!, i, 256, 256)) }, [c?.format === 'vqa' ? 'question' : 'text']: ART[i % ART.length] }
      : c?.format === 'prompt_answer' ? { question: `What is ${i + 2} × ${i + 3}?`, answer: String((i + 2) * (i + 3)) }
      : { conversations: [{ from: 'human', value: `Question ${i + 1}: how do I fix a flat tyre?` }, { from: 'gpt', value: 'Take the wheel off, find the hole, patch it, pump it up.' }], source: 'mock' });
    return json({ config: ctx.query.get('config') ?? 'default', split: ctx.query.get('split') ?? 'train', columns: Object.keys(rows[0]!).map((name) => ({ name, type: name === 'image' ? 'Image' : 'string' })), rows, truncated: false });
  });
  router.get('/v1/training/hub/avatar/:name', () => err(404, 'not_found', 'No logo'));

  /* ---- downloads */
  router.post('/v1/training/datasets/download', (ctx) => {
    const b = ctx.body;
    const repo = str(b['repo']);
    if (!/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(repo)) return err(422, 'invalid_request', 'repo: use owner/name');
    const c = ALL_CARDS.find((x) => x.id === repo);
    const image = c?.modality === 'image' || typeof b['image_kind'] === 'string';
    const format = (str(b['format']) || (c && c.modality === 'text' ? c.format : 'chat')) as DatasetFormat;
    const maxRows = num(b['max_rows'], 0);
    const rows = Math.min(maxRows || c?.rows || 5000, 50_000);
    const total = Math.max(2_000_000, Math.round((c?.bytes ?? 20_000_000) * (maxRows && c?.rows ? Math.min(1, maxRows / c.rows) : 1)));
    const st = storeOrFail();
    const kind = (str(b['image_kind']) || (c?.format === 'vqa' ? 'vqa' : 'caption')) as ImageDatasetKind;
    const s = st.addDataset(
      { name: str(b['name']) || repo.split('/')[1]!, format, source: 'huggingface', origin: `${repo} · ${str(b['split'], 'train')}`, state: 'downloading', mapping: isRec(b['mapping']) ? (b['mapping'] as Record<string, string>) : format === 'chat' ? { messages: 'conversations' } : {} },
      (i) => (format === 'prompt_answer' ? { question: `What is ${i} + ${i}?`, answer: String(i * 2) } : { conversations: [{ from: 'human', value: `Question ${i + 1}` }, { from: 'gpt', value: `Answer ${i + 1}` }] }),
      0,
      { startAt: now(), readyAt: now() + 12_000, finalRows: image ? 0 : rows },
    );
    const l: LibSim = {
      lib: baseLib({ modality: image ? 'image' : 'text', image_kind: image ? kind : null, tags: Array.isArray(b['tags']) ? (b['tags'] as string[]) : [], hub: { repo, config: str(b['config']) || null, split: str(b['split'], 'train'), revision: null, license: c?.license ?? null, gated: c?.gated ?? false } }),
      dl: { start: now(), duration: 12_000, total, paused: null }, versions: [], exports: [], images: image ? Array.from({ length: Math.min(rows, 24) }, (_v, i) => makeImage(s.ds.id, i, kind)) : [], trigger: '', template: '{caption}',
    };
    libs.set(s.ds.id, l);
    attach(s, l);
    return json(view(s), 202);
  });
  router.get('/v1/training/downloads', () => {
    const st = trainingMockStore();
    const list: DatasetDownloadProgress[] = [];
    for (const [id, l] of libs) {
      const s = st?.datasets.get(id);
      if (!s || !l.dl) continue;
      tick(s, l);
      if (l.lib.download) list.push(l.lib.download);
    }
    return json({ downloads: list, limits: LIMITS });
  });
  router.post('/v1/training/datasets/:id/cancel', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const d = f.l.dl;
    if (d && d.paused == null) {
      d.paused = Math.min(0.99, (now() - d.start) / d.duration);
      f.s.readyAt = undefined;
      f.s.ds.state = 'paused';
    }
    return json(view(f.s));
  });
  router.post('/v1/training/datasets/:id/resume', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const d = f.l.dl;
    if (d && d.paused != null) {
      d.start = now() - d.paused * d.duration;
      d.paused = null;
      d.failed = false;
      f.s.startAt = d.start;
      f.s.readyAt = d.start + d.duration;
      f.s.ds.state = 'downloading';
    }
    return json(view(f.s));
  });

  /* ---- the builder */
  router.get('/v1/training/datasets/tags', () => {
    const n = new Map<string, number>();
    for (const l of libs.values()) for (const t of l.lib.tags) n.set(t, (n.get(t) ?? 0) + 1);
    return json({ tags: [...n].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count) });
  });
  router.get('/v1/training/datasets/templates', () => json({ templates: DATASET_TEMPLATES }));
  router.post('/v1/training/datasets/new', (ctx) => {
    const b = ctx.body;
    const name = str(b['name']).trim();
    if (!name) return err(422, 'invalid_request', 'name: required');
    const tpl = DATASET_TEMPLATES.find((t) => t.id === b['template']);
    const modality = (str(b['modality']) || tpl?.modality || 'text') as 'text' | 'image';
    const format = (str(b['format']) || tpl?.format || 'chat') as DatasetFormat;
    const kind = (str(b['image_kind']) || tpl?.image_kind || 'caption') as ImageDatasetKind;
    const rows = Array.isArray(b['rows']) && b['rows'].length ? (b['rows'] as Record<string, unknown>[]) : modality === 'text' ? (tpl?.rows ?? []) : [];
    const st = storeOrFail();
    const s = st.addDataset({ name, format, source: 'manual', origin: tpl ? tpl.title : null }, (i) => rows[i] ?? {}, rows.length);
    const l: LibSim = {
      lib: baseLib({ modality, image_kind: modality === 'image' ? kind : null, description: str(b['description']), tags: Array.isArray(b['tags']) ? (b['tags'] as string[]) : [] }),
      versions: [], exports: [], images: modality === 'image' ? Array.from({ length: 18 }, (_v, i) => makeImage(s.ds.id, i, kind)) : [], trigger: modality === 'image' ? 'mp_subject' : '', template: tpl?.caption_template ?? '{caption}',
    };
    libs.set(s.ds.id, l);
    attach(s, l);
    setRows(s, l, [...rows]);
    return json(view(s), 201);
  });
  router.patch('/v1/training/datasets/:id', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const b = ctx.body;
    if (typeof b['name'] === 'string' && b['name'].trim()) f.s.ds.name = b['name'].trim();
    if (typeof b['format'] === 'string') f.s.ds.format = b['format'] as DatasetFormat;
    if (isRec(b['mapping'])) f.s.ds.mapping = b['mapping'] as Record<string, string>;
    if (Array.isArray(b['tags'])) f.l.lib.tags = (b['tags'] as unknown[]).filter((t): t is string => typeof t === 'string');
    if (typeof b['description'] === 'string') f.l.lib.description = b['description'];
    if (typeof b['image_kind'] === 'string') f.l.lib.image_kind = b['image_kind'] as ImageDatasetKind;
    return json(view(f.s));
  });
  router.post('/v1/training/datasets/parse', (ctx) => {
    const text = str(ctx.body['text']);
    const kind = str(ctx.body['kind'], 'auto');
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    let rows: Record<string, unknown>[] = [];
    let used = kind;
    const warnings: string[] = [];
    if ((kind === 'auto' || kind === 'jsonl') && lines.every((l) => l.trim().startsWith('{'))) {
      used = 'jsonl';
      for (const l of lines) { try { rows.push(JSON.parse(l) as Record<string, unknown>); } catch { warnings.push(`Not JSON: ${l.slice(0, 40)}`); } }
    } else if (kind === 'json' || (kind === 'auto' && text.trim().startsWith('['))) {
      used = 'json';
      try { rows = (JSON.parse(text) as Record<string, unknown>[]).filter(isRec); } catch { warnings.push('Not valid JSON.'); }
    } else if (kind === 'qa' || (kind === 'auto' && /^Q:/m.test(text))) {
      used = 'qa';
      for (const m of text.matchAll(/Q:\s*([\s\S]*?)\nA:\s*([\s\S]*?)(?=\nQ:|$)/g)) rows.push({ question: m[1]!.trim(), answer: m[2]!.trim() });
    } else if (kind === 'text') {
      rows = text.split(/\n\s*\n/).map((t) => ({ text: t.trim() })).filter((r) => r.text);
    } else {
      const sep = kind === 'tsv' || (kind === 'auto' && lines[0]?.includes('\t')) ? '\t' : ',';
      used = sep === '\t' ? 'tsv' : 'csv';
      const cells = lines.map((l) => csvCells(l, sep));
      const head = ctx.body['header'] === false ? cells[0]!.map((_c, i) => `column_${i + 1}`) : cells.shift() ?? [];
      rows = cells.map((c) => Object.fromEntries(head.map((h, i) => [h, c[i] ?? ''])));
    }
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    return json({ kind: used, columns, rows, usable: rows.length, warnings });
  });
  router.get('/v1/training/datasets/:id/rows', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const ds = view(f.s);
    const offset = Math.max(0, Number(ctx.query.get('offset') ?? 0) || 0);
    const limit = Math.max(1, Math.min(200, Number(ctx.query.get('limit') ?? 20) || 20));
    const raw = ctx.query.get('raw') === '1';
    const rows = Array.from({ length: Math.max(0, Math.min(limit, ds.rows - offset)) }, (_v, i) => {
      const r = f.s.row(offset + i);
      const mapped = storeOrFail().mappedRow(ds, r);
      return raw ? { ...mapped, _usable: usable(ds, r), _raw: r } : mapped;
    });
    return json({ rows, total: ds.rows, offset });
  });
  router.patch('/v1/training/datasets/:id/rows', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const b = ctx.body;
    if (typeof b['base_version'] === 'number' && b['base_version'] !== f.l.lib.version) return err(409, 'conflict', 'The dataset changed since you read it.');
    if (b['snapshot'] === true) snapshot(f.s, f.l, 'Before an edit', true);
    const rows = [...rowsOf(f.s, f.l)];
    for (const x of Array.isArray(b['set']) ? b['set'] : []) if (isRec(x) && typeof x['index'] === 'number' && isRec(x['row'])) rows[x['index']] = x['row'];
    const del = new Set((Array.isArray(b['delete']) ? b['delete'] : []).filter((n): n is number => typeof n === 'number'));
    const kept = rows.filter((_r, i) => !del.has(i));
    for (const r of Array.isArray(b['append']) ? b['append'] : []) if (isRec(r)) kept.push(r);
    setRows(f.s, f.l, kept);
    return json(view(f.s));
  });
  router.post('/v1/training/datasets/:id/from-chats', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const ids = Array.isArray(ctx.body['conversations']) ? (ctx.body['conversations'] as string[]) : [];
    const rows = [...rowsOf(f.s, f.l), ...ids.map((id) => ({ messages: [{ role: 'user', content: `Hello from chat ${id}` }, { role: 'assistant', content: 'Hi! How can I help?' }] }))];
    setRows(f.s, f.l, rows);
    return json(view(f.s));
  });

  /* ---- versions */
  router.get('/v1/training/datasets/:id/versions', (ctx) => {
    const f = find(ctx);
    return f ? json({ versions: f.l.versions }) : missing();
  });
  router.post('/v1/training/datasets/:id/versions', (ctx) => {
    const f = find(ctx);
    return f ? json(snapshot(f.s, f.l, str(ctx.body['note']), false), 201) : missing();
  });
  router.post('/v1/training/datasets/:id/versions/:version/restore', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    if (!f.l.versions.some((v) => v.version === Number(ctx.params['version']))) return err(404, 'not_found', 'No such version');
    snapshot(f.s, f.l, `Before restoring version ${ctx.params['version']}`, true);
    return json(view(f.s));
  });
  router.delete('/v1/training/datasets/:id/versions/:version', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    f.l.versions = f.l.versions.filter((v) => v.version !== Number(ctx.params['version']));
    return noContent();
  });

  /* ---- tools */
  router.post('/v1/training/datasets/:id/split', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const b = ctx.body;
    const shares = { train: num(b['train'], 0.9), val: num(b['val'], 0.1), test: num(b['test'], 0) };
    if (b['in_place'] === true && f.l.images.length) {
      f.l.images.forEach((img, i) => { const r = (i * 0.618) % 1; img.split = r < shares.train ? 'train' : r < shares.train + shares.val ? 'val' : 'test'; });
      return json({ datasets: [view(f.s)] });
    }
    const rows = rowsOf(f.s, f.l);
    const out: Dataset[] = [];
    let at = 0;
    for (const k of ['train', 'val', 'test'] as const) {
      const n = Math.round(rows.length * shares[k]);
      if (!n) continue;
      const part = rows.slice(at, at + n);
      at += n;
      const s = storeOrFail().addDataset({ name: `${f.s.ds.name} · ${k}`, format: f.s.ds.format, source: 'split', origin: f.s.ds.name, mapping: f.s.ds.mapping }, (i) => part[i] ?? {}, part.length);
      const l: LibSim = { lib: baseLib({ parent_id: f.s.ds.id, tags: [...f.l.lib.tags] }), versions: [], exports: [], images: [], trigger: '', template: '' };
      libs.set(s.ds.id, l);
      attach(s, l);
      out.push(view(s));
    }
    return json({ datasets: out });
  });
  router.post('/v1/training/datasets/:id/dedupe', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const dry = ctx.body['dry_run'] === true;
    if (f.l.images.length) {
      const removed = Math.min(2, f.l.images.length);
      if (!dry) { snapshot(f.s, f.l, 'Before removing duplicates', true); f.l.images = f.l.images.slice(0, -removed); }
      return json({ removed, kept: f.l.images.length - (dry ? removed : 0), dataset: view(f.s) });
    }
    const rows = rowsOf(f.s, f.l);
    const seen = new Set<string>();
    const kept = rows.filter((r) => { const k = textOf(r).toLowerCase().replace(/\s+/g, ' '); if (seen.has(k)) return false; seen.add(k); return true; });
    if (!dry) { snapshot(f.s, f.l, 'Before removing duplicates', true); setRows(f.s, f.l, kept); }
    return json({ removed: rows.length - kept.length, kept: kept.length, dataset: view(f.s) });
  });
  router.post('/v1/training/datasets/:id/filter', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const b = ctx.body;
    const dry = b['dry_run'] === true;
    if (f.l.images.length) {
      const drop = new Set((Array.isArray(b['drop_flags']) ? b['drop_flags'] : []) as string[]);
      const kept = f.l.images.filter((i) => !i.flags.some((x) => drop.has(x)));
      const removed = f.l.images.length - kept.length;
      if (!dry) { snapshot(f.s, f.l, 'Before a filter', true); f.l.images = kept; }
      return json({ removed, kept: kept.length, dataset: view(f.s) });
    }
    const rows = rowsOf(f.s, f.l);
    const min = num(b['min_chars'], 0);
    const max = num(b['max_chars'], Infinity);
    const has = str(b['contains']).toLowerCase();
    const not = str(b['excludes']).toLowerCase();
    let re: RegExp | null = null;
    try { re = b['regex'] ? new RegExp(str(b['regex'])) : null; } catch { return err(422, 'invalid_request', 'regex: not a valid pattern'); }
    const kept = rows.filter((r) => { const t = textOf(r); const l = t.toLowerCase(); return t.length >= min && t.length <= max && (!has || l.includes(has)) && (!not || !l.includes(not)) && (!re || re.test(t)); });
    if (!dry) { snapshot(f.s, f.l, 'Before a filter', true); setRows(f.s, f.l, kept); }
    return json({ removed: rows.length - kept.length, kept: kept.length, dataset: view(f.s) });
  });

  /* ---- exports */
  router.get('/v1/training/datasets/:id/exports', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    for (const e of f.l.exports) if (e.state === 'rendering' && now() / 1000 - e.created_at > 4) { e.state = 'ready'; e.bytes = 1_200_000 + f.l.images.length * 250_000; }
    return json({ exports: f.l.exports });
  });
  router.post('/v1/training/datasets/:id/exports', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const format = str(ctx.body['format'], 'jsonl') as DatasetExportFile['format'];
    const ext = format === 'parquet' ? 'parquet' : format === 'csv' ? 'csv' : ['hf', 'images_zip', 'diffusion', 'vlm'].includes(format) ? 'zip' : 'jsonl';
    const file = `${f.s.ds.name.toLowerCase().replace(/\W+/g, '-')}-${format}-${f.l.exports.length + 1}.${ext}`;
    const content = rowsOf(f.s, f.l).slice(0, 50).map((r) => JSON.stringify(r)).join('\n');
    const e: DatasetExportFile = { file, format, bytes: content.length, created_at: sec(), url: `data:application/octet-stream;charset=utf-8,${encodeURIComponent(content)}`, state: f.l.images.length ? 'rendering' : 'ready', error: null };
    f.l.exports.unshift(e);
    return json(e, f.l.images.length ? 202 : 201);
  });
  router.delete('/v1/training/datasets/:id/exports/:file', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    f.l.exports = f.l.exports.filter((e) => e.file !== ctx.params['file']);
    return noContent();
  });

  /* ---- images */
  router.get('/v1/training/datasets/:id/images', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    tick(f.s, f.l);
    const offset = Math.max(0, Number(ctx.query.get('offset') ?? 0) || 0);
    const limit = Math.max(1, Math.min(200, Number(ctx.query.get('limit') ?? 60) || 60));
    const q = (ctx.query.get('q') ?? '').toLowerCase();
    const flag = ctx.query.get('flag') ?? '';
    const split = ctx.query.get('split') ?? '';
    const list = f.l.images.filter((i) => (!q || `${i.caption} ${i.tags.join(' ')} ${i.name}`.toLowerCase().includes(q)) && (!flag || i.flags.includes(flag as ImageFlag)) && (!split || i.split === split));
    const flags: Partial<Record<ImageFlag, number>> = {};
    for (const i of f.l.images) for (const x of i.flags) flags[x] = (flags[x] ?? 0) + 1;
    return json({ images: list.slice(offset, offset + limit), total: list.length, offset, flags, trigger: f.l.trigger, caption_template: f.l.template });
  });
  router.post('/v1/training/datasets/:id/images', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    // The mock does not read multipart bodies: every upload adds three pictures.
    const kind = f.l.lib.image_kind ?? 'caption';
    const start = f.l.images.length;
    for (let i = 0; i < 3; i++) f.l.images.push(makeImage(f.s.ds.id, start + i, kind));
    return json({ added: 3, corrupt: 0, captions: 1, skipped: [{ name: 'notes.docx', error: 'Not a picture or a caption file' }], dataset: view(f.s) }, 201);
  });
  router.patch('/v1/training/datasets/:id/images/bulk', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const b = ctx.body;
    if (b['snapshot'] !== false) snapshot(f.s, f.l, 'Before a bulk edit', true);
    if (typeof b['trigger'] === 'string') f.l.trigger = b['trigger'];
    if (typeof b['caption_template'] === 'string') f.l.template = b['caption_template'];
    const ids = Array.isArray(b['ids']) ? new Set(b['ids'] as string[]) : null;
    const picked = f.l.images.filter((i) => (ids ? ids.has(i.id) : b['all'] === true));
    if (b['delete'] === true) {
      f.l.images = f.l.images.filter((i) => !picked.includes(i));
      return json({ changed: picked.length, dataset: view(f.s) });
    }
    let re: RegExp | null = null;
    const find_ = str(b['find']);
    if (find_) { try { re = b['regex'] === true ? new RegExp(find_, 'g') : null; } catch { return err(422, 'invalid_request', 'find: not a valid pattern'); } }
    const target = str(b['target'], 'caption');
    const add = Array.isArray(b['add_tags']) ? (b['add_tags'] as string[]) : [];
    const remove = new Set(Array.isArray(b['remove_tags']) ? (b['remove_tags'] as string[]) : []);
    const swap = (t: string) => (re ? t.replace(re, str(b['replace'])) : t.split(find_).join(str(b['replace'])));
    for (const img of picked) {
      if (b['apply_template'] === true) img.caption = fillCaptionTemplate(f.l.template, { trigger: f.l.trigger, caption: img.caption, tags: img.tags, name: img.name });
      if (find_ && target !== 'tags') img.caption = swap(img.caption);
      if (find_ && target !== 'caption') img.tags = img.tags.map(swap).filter(Boolean);
      if (add.length || remove.size) img.tags = [...new Set([...img.tags.filter((t) => !remove.has(t)), ...add])];
      if (b['convert'] === 'tags_to_caption') img.caption = img.tags.map((t) => t.replace(/_/g, ' ')).join(', ');
      if (b['convert'] === 'caption_to_tags') img.tags = img.caption.split(',').map((t) => t.trim()).filter(Boolean);
      if (typeof b['prefix'] === 'string') img.caption = `${b['prefix']}${img.caption}`;
      if (typeof b['suffix'] === 'string') img.caption = `${img.caption}${b['suffix']}`;
      if (typeof b['split'] === 'string') img.split = b['split'] as DatasetImage['split'];
      if (typeof b['excluded'] === 'boolean') img.excluded = b['excluded'];
      img.updated_at = sec();
    }
    return json({ changed: b['apply_template'] === true || picked.length ? picked.length : 0, dataset: view(f.s) });
  });
  const imageOf = (ctx: Ctx) => {
    const f = find(ctx);
    const img = f?.l.images.find((i) => i.id === ctx.params['image']);
    return f && img ? { ...f, img } : null;
  };
  router.patch('/v1/training/datasets/:id/images/:image', (ctx) => {
    const x = imageOf(ctx);
    if (!x) return err(404, 'not_found', 'No such image');
    const b = ctx.body;
    if (typeof b['caption'] === 'string') x.img.caption = b['caption'];
    if (Array.isArray(b['tags'])) x.img.tags = b['tags'] as string[];
    if (b['crop'] === null) { x.img.crop = null; x.img.bucket = null; }
    if (isRec(b['crop'])) {
      x.img.crop = b['crop'] as unknown as DatasetImage['crop'];
      const c = x.img.crop!;
      x.img.bucket = nearestBucket(c.w, c.h, aspectBuckets(1024));
    }
    if (typeof b['split'] === 'string') x.img.split = b['split'] as DatasetImage['split'];
    if (typeof b['excluded'] === 'boolean') x.img.excluded = b['excluded'];
    if (isRec(b['extra'])) x.img.extra = b['extra'];
    if (Array.isArray(b['clear_flags'])) x.img.flags = x.img.flags.filter((fl) => !(b['clear_flags'] as string[]).includes(fl));
    x.img.flags = [...x.img.flags.filter((fl) => fl !== 'no_caption'), ...(x.img.caption ? [] : (['no_caption'] as ImageFlag[]))];
    x.img.updated_at = sec();
    return json(x.img);
  });
  router.delete('/v1/training/datasets/:id/images/:image', (ctx) => {
    const x = imageOf(ctx);
    if (!x) return err(404, 'not_found', 'No such image');
    x.l.images = x.l.images.filter((i) => i !== x.img);
    return json({ deleted: true });
  });
  for (const kind of ['mask', 'control'] as const) {
    router.put(`/v1/training/datasets/:id/images/:image/${kind}`, (ctx) => {
      const x = imageOf(ctx);
      if (!x) return err(404, 'not_found', 'No such image');
      if (kind === 'mask') x.img.has_mask = true;
      else x.img.has_control = true;
      x.img.updated_at = sec();
      return json(x.img);
    });
    router.delete(`/v1/training/datasets/:id/images/:image/${kind}`, (ctx) => {
      const x = imageOf(ctx);
      if (!x) return err(404, 'not_found', 'No such image');
      if (kind === 'mask') x.img.has_mask = false;
      else x.img.has_control = false;
      x.img.updated_at = sec();
      return json(x.img);
    });
  }
  router.get('/v1/training/datasets/:id/images/:image/:file', (ctx) => err(404, 'not_found', `The mock has no ${ctx.params['file']} file; use the data URLs of the page.`));
  router.post('/v1/training/datasets/:id/caption', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const ids = Array.isArray(ctx.body['ids']) ? (ctx.body['ids'] as string[]) : f.l.images.filter((i) => ctx.body['overwrite'] === true || !i.caption).map((i) => i.id);
    f.l.task = { kind: 'caption', start: now(), total: ids.length, ids };
    tick(f.s, f.l);
    return json(view(f.s), 202);
  });
  router.post('/v1/training/datasets/:id/check', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const min = num(ctx.body['min_side'], 512);
    for (const img of f.l.images) img.flags = [...new Set([...img.flags.filter((x) => x !== 'low_res'), ...(Math.min(img.width, img.height) < min ? ['low_res' as const] : [])])];
    f.l.task = { kind: 'check', start: now(), total: f.l.images.length, ids: [] };
    tick(f.s, f.l);
    return json(view(f.s), 202);
  });
  router.post('/v1/training/datasets/:id/buckets', (ctx) => {
    const f = find(ctx);
    if (!f) return missing();
    const buckets = aspectBuckets(num(ctx.body['resolution'], 1024));
    let changed = 0;
    for (const img of f.l.images) {
      if (img.crop && ctx.body['keep_manual'] !== false) continue;
      img.bucket = nearestBucket(img.width, img.height, buckets);
      img.crop = cropFor(img.width, img.height, img.bucket, ctx.body['face_aware'] === false ? null : img.face, Boolean(img.face));
      img.updated_at = sec();
      changed++;
    }
    return json({ changed, dataset: view(f.s) });
  });
  router.get('/v1/training/caption-models', () => json({ models: [{ id: 'qwen3-vl-8b', label: 'Qwen3 VL 8B', loaded: true }, { id: 'gemma-3-27b', label: 'Gemma 3 27B', loaded: false }] }));
  void IMAGE_FLAGS;
}
