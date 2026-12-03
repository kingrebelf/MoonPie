/**
 * The mock's `POST /v1/images/{id}/derive` (the Studio's image editor): a new finished library image of the edited
 * size, the server's error words for bad input, and the original left as it was.
 */
import { describe, expect, it } from 'vitest';
import { conforms, harness } from './harness';
import { ErrorSchema, ImageLibrarySchema, JobViewSchema } from './schemas/jobs';

describe('image derive (mock)', () => {
  it('crops, turns and resizes into a new image named after the source', async () => {
    const h = harness();
    const lib = conforms(ImageLibrarySchema, await h.json('/v1/images?limit=200'), 'library');
    const source = lib.images.find((j) => j.state === 'succeeded' && j.kind === 'image' && j.name);
    expect(source).toBeDefined();
    if (!source) return;
    const made = conforms(JobViewSchema, await h.json(`/v1/images/${source.id}/derive`, { body: { crop: [0, 0, 200, 100], rotate: 90, flip_x: true }, status: 201 }), 'derived');
    expect(made.id).not.toBe(source.id);
    expect(made.state).toBe('succeeded');
    expect(made.kind).toBe('image');
    expect(made.name).toBe(`${source.name} (edited)`);
    expect([made.metadata['width'] ?? made.params['width'], made.metadata['height'] ?? made.params['height']]).toEqual([100, 200]);
    const resized = conforms(JobViewSchema, await h.json(`/v1/images/${source.id}/derive`, { body: { width: 256, name: 'Small' }, status: 201 }), 'resized');
    expect(resized.name).toBe('Small');
    const after = conforms(ImageLibrarySchema, await h.json('/v1/images?limit=200'), 'library after');
    expect(after.total).toBe(lib.total + 2);
    expect(after.images.find((j) => j.id === source.id)?.name).toBe(source.name);
  });

  it('answers 422 with the server words for bad edits', async () => {
    const h = harness();
    const lib = conforms(ImageLibrarySchema, await h.json('/v1/images?limit=200'), 'library');
    const id = lib.images.find((j) => j.state === 'succeeded')?.id as string;
    const bad = async (body: unknown, words: string) => {
      const err = conforms(ErrorSchema, await h.json(`/v1/images/${id}/derive`, { body, status: 422 }), 'error');
      expect(JSON.stringify(err)).toContain(words);
    };
    await bad({ rotate: 45 }, 'rotate must be a multiple of 90');
    await bad({ crop: [0, 0, 1] }, 'crop must be four whole numbers');
    await bad({ crop: [0, 0, 99999, 10] }, 'Crop box is outside the image');
    await bad({ width: 8 }, 'width must be a whole number from 16 to 8192');
    conforms(ErrorSchema, await h.json('/v1/images/img_doesnotexist00/derive', { body: {}, status: 404 }), 'unknown image');
  });
});
