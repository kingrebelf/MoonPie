import { describe, expect, it } from 'vitest';
import { choicesFor, upscaleEntries } from '../../src/pages/studio/upscale';
import { againEntries } from '../../src/pages/studio/sendTo';
import type { Job } from '../../src/pages/studio/util';

const job = (kind: string, size: [number, number] | null, extra: Record<string, unknown> = {}): Job =>
  ({ id: `img_${kind}`, kind, state: 'succeeded', params: size ? { prompt: 'A fox', width: size[0], height: size[1] } : { prompt: 'A fox' }, metadata: {}, name: null, ...extra } as unknown as Job);
const ids = (entries: ReturnType<typeof upscaleEntries>): string[] => entries.map((e) => ('id' in e ? e.id : 'heading' in e ? `# ${e.heading}` : '---'));

describe('Upscale', () => {
  it('offers 2x, 4x and 8x for a 1024 picture, with the size each comes out at', () => {
    expect(choicesFor(job('image', [1024, 1024]))).toEqual([
      { scale: 2, label: '2x · 2K', hint: '2048 × 2048' },
      { scale: 4, label: '4x · 4K', hint: '4096 × 4096' },
      { scale: 8, label: '8x · 8K', hint: '8192 × 8192' },
    ]);
  });

  it('caps at 8192 px and offers nothing for a picture already that big, a failed job or a sound', () => {
    expect(choicesFor(job('image', [1536, 1024])).at(-1)).toEqual({ scale: 8, label: '5.3x · 8K', hint: '8192 × 5461 (the largest)' });
    expect(choicesFor(job('image', [8192, 8192]))).toEqual([]);
    expect(choicesFor(job('image', [1024, 1024], { state: 'failed' }))).toEqual([]);
    expect(choicesFor(job('sound', null))).toEqual([]);
    expect(choicesFor(job('cutout', [512, 512])).map((c) => c.scale)).toEqual([2, 4, 8]);
  });

  it('builds menu entries under an "Upscale" heading that call back with the scale', () => {
    const asked: [string, number][] = [];
    const entries = upscaleEntries(job('image', [1024, 1024]), (j, scale) => asked.push([j.id, scale]));
    expect(ids(entries)).toEqual(['# Upscale', 'upscale-2', 'upscale-4', 'upscale-8']);
    const eight = entries.find((e) => 'id' in e && e.id === 'upscale-8');
    if (eight && 'onSelect' in eight) eight.onSelect?.();
    expect(asked).toEqual([['img_image', 8]]);
  });

  it('an upscaled picture has no seed to change', () => {
    const entries = againEntries(job('image', [8192, 8192], { model: 'image-upscale' }), () => undefined);
    expect(entries.map((e) => ('id' in e ? e.id : ''))).toEqual(['again']);
  });
});
