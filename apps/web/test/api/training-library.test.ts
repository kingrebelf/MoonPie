import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATASET_LIBRARY_ROUTES } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { imagesForm, rawRowOf } from '../../src/api/endpoints/training-library';
import { installMock, routeNeed } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { webLibraryHost } from '../../src/pages/studio/training/TrainingPanel';

beforeAll(() => {
  installMock();
});
afterAll(() => {
  stopWorld();
});

const L = api.training.library;

describe('dataset library client helpers', () => {
  it('reads raw rows with the server verdict, and sends images as multipart with their folder paths', async () => {
    expect(rawRowOf({ prompt: 'p', _usable: false, _raw: { question: 'p' } })).toEqual({ question: 'p', _usable: false });
    expect(rawRowOf({ prompt: 'p' })).toEqual({ prompt: 'p' });
    const form = imagesForm([{ file: new File(['x'], 'a.png'), path: 'shoot1/a.png' }, { file: new File(['y'], 'a.txt') }]);
    const parts = form.getAll('file') as File[];
    expect(parts.map((p) => p.name)).toEqual(['shoot1/a.png', 'a.txt']);
  });

  it('every library route needs the training scope in the mock', () => {
    for (const route of Object.values(DATASET_LIBRARY_ROUTES)) {
      const p = route.replace(':owner', 'o').replace(':name', 'n').replace(':id', 'ds_abcdef').replace(':version', '1').replace(':file', 'f').replace(':image', 'im_1');
      expect(routeNeed('GET', p)).toBe('training');
    }
  });
});

describe('the dataset library mock through the client', () => {
  it('browses curated sets, searches, reads a detail and a preview', async () => {
    const cur = await L.hub.curated();
    expect(cur.collections.map((c) => c.id)).toEqual(['unsloth', 'preference', 'vision', 'image-gen']);
    expect((await L.hub.search({ q: 'gsm', sort: 'downloads' })).results[0]!.id).toBe('openai/gsm8k');
    const d = await L.hub.dataset('openai/gsm8k');
    expect(d.guess).toMatchObject({ modality: 'text', format: 'prompt_answer' });
    expect(d.splits.length).toBeGreaterThan(0);
    const p = await L.hub.preview('lambdalabs/naruto-blip-captions', 'default', 'train');
    expect((p.rows[0]!['image'] as { image: string }).image).toMatch(/^data:image\/svg/);
  });

  it('downloads into the library with progress, pauses and resumes', async () => {
    const ds = await L.download({ repo: 'openai/gsm8k', split: 'train', max_rows: 500, tags: ['maths'] });
    expect(ds.state).toBe('downloading');
    expect(ds.library?.hub?.repo).toBe('openai/gsm8k');
    const view = await L.downloads();
    expect(view.limits).toEqual({ connections: 2, max_bytes_per_s: 5 * 1024 * 1024 });
    expect(view.downloads.find((x) => x.dataset_id === ds.id)?.state).toMatch(/downloading|converting/);
    const paused = await L.cancel(ds.id);
    expect(paused.state).toBe('paused');
    expect(paused.library?.download?.state).toBe('paused');
    const back = await L.resume(ds.id);
    expect(back.state).toBe('downloading');
    expect((await api.training.datasets.list()).some((x) => x.id === ds.id)).toBe(true);
    expect((await L.tags()).some((t) => t.tag === 'maths')).toBe(true);
  });

  it('makes a text dataset by hand, edits rows (409 on a stale version), versions, tools and exports', async () => {
    const ds = await L.create({ name: 'Hand made', template: 'alpaca', format: 'instruction', tags: ['hand'] });
    expect(ds.source).toBe('manual');
    expect(ds.rows).toBe(1);
    const parsed = await L.parse({ text: 'question,answer\nhi,hello\nbye,see you', format: 'instruction' });
    expect(parsed).toMatchObject({ kind: 'csv', columns: ['question', 'answer'] });
    const v = ds.library!.version;
    const more = await L.editRows(ds.id, { append: [{ instruction: 'hi', output: 'hello' }], snapshot: true, base_version: v });
    expect(more.rows).toBe(2);
    await expect(L.editRows(ds.id, { append: [{ instruction: 'x', output: 'y' }], base_version: v })).rejects.toMatchObject({ status: 409 });
    const raw = await L.rawRows(ds.id, 0, 50);
    expect(raw.rows[1]).toMatchObject({ instruction: 'hi', output: 'hello', _usable: true });
    expect((await L.versions(ds.id)).length).toBe(1);
    const split = await L.split(ds.id, { train: 0.5, val: 0.5, test: 0 });
    expect(split.datasets).toHaveLength(2);
    const dry = await L.dedupe(ds.id, { dry_run: true });
    expect(dry.removed).toBe(0);
    const exp = await L.exportStart(ds.id, { format: 'jsonl' });
    expect(exp.state).toBe('ready');
    expect((await L.exports(ds.id)).map((e) => e.file)).toContain(exp.file);
    await L.exportRemove(ds.id, exp.file);
    expect(await L.exports(ds.id)).toEqual([]);
  });

  it('builds an image dataset: pages, bulk edits, crops, buckets, masks and captioning', async () => {
    const host = webLibraryHost();
    const ds = await host.create({ name: 'Dog LoRA', template: 'image-lora', modality: 'image', image_kind: 'caption' });
    expect(ds.library?.modality).toBe('image');
    const page = await host.images(ds.id, { offset: 0, limit: 60 });
    expect(page.images.length).toBeGreaterThan(5);
    expect(page.trigger).toBe('mp_subject');
    const first = page.images[0]!;
    expect(host.imageSrc(ds.id, first.id, 'thumb')).toMatch(/^data:image/);
    expect(host.imageSrc(ds.id, first.id, 'mask', 3)).toBe(`/v1/training/datasets/${ds.id}/images/${first.id}/mask?v=3`);
    const added = await host.addImages(ds.id, [{ file: new File(['x'], 'a.png'), path: 'shoot/a.png' }]);
    expect(added.added).toBe(3);
    const bulk = await host.bulkImages(ds.id, { ids: [first.id], trigger: 'mp_dog', caption_template: '{trigger}, {caption}', apply_template: true });
    expect(bulk.changed).toBe(1);
    const again = await host.images(ds.id, { offset: 0, limit: 60 });
    expect(again.images[0]!.caption.startsWith('mp_dog, ')).toBe(true);
    const cropped = await host.patchImage(ds.id, first.id, { crop: { x: 0, y: 0, w: 512, h: 512 } });
    expect(cropped.bucket).toEqual({ w: 1024, h: 1024 });
    const masked = await host.putImageFile(ds.id, first.id, 'mask', new Blob(['png'], { type: 'image/png' }));
    expect(masked.has_mask).toBe(true);
    const b = await host.buckets(ds.id, { resolution: 1024 });
    expect(b.changed).toBeGreaterThan(0);
    const cap = await host.caption(ds.id, { style: 'natural' });
    expect(cap.library?.task?.kind).toBe('caption');
    expect((await host.captionModels()).length).toBeGreaterThan(0);
    const filtered = await host.filter(ds.id, { drop_flags: ['low_res'], dry_run: true });
    expect(filtered.removed).toBeGreaterThan(0);
  });
});
