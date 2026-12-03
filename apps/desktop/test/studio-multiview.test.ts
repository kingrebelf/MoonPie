import { describe, expect, it } from 'vitest';
import { multiviewAssetRequest, prepareMultiviewImages } from '@moonpie/shared';
import type { JobView, MultiviewTransport } from '@moonpie/shared';
import { jobRefs, replaceJobRefs } from '../src/main/studio';

const job = (id: string, state: JobView['state']): JobView => ({ id, state, progress: 1, error: null } as unknown as JobView);

describe('multi-view 3D through main', () => {
  it('sends the cut-outs as gallery references that main swaps for the pictures', async () => {
    let n = 0;
    const cutouts: unknown[] = [];
    // The renderer's transport: pictures of finished jobs are `moonpie-job:<id>` references.
    const t: MultiviewTransport = {
      image: async () => job(`img_${++n}`, 'queued'),
      cutout: async (body) => { cutouts.push(body); return job(`cut_${++n}`, 'queued'); },
      job: async (id) => job(id, 'succeeded'),
      picture: async (ref) => ref.image ?? `moonpie-job:${ref.jobId}`,
    };
    const pictures = await prepareMultiviewImages(t, { front: { jobId: 'img_front' }, frontIsCutout: true, views: ['img_side', 'img_back'] }, { sleep: async () => {} });
    expect(cutouts).toEqual([{ image_id: 'img_side' }, { image_id: 'img_back' }]);
    const body = multiviewAssetRequest(pictures, { seed: 3, engine: 'trellis2' });
    expect(body.mode).toBe('multidiffusion');
    const refs = [...jobRefs(body)];
    expect(refs[0]).toBe('img_front');
    expect(refs).toHaveLength(3);
    const filled = replaceJobRefs(body, new Map(refs.map((id) => [id, `data:image/png;base64,${id}`]))) as { images_base64: string[] };
    expect(filled.images_base64.every((p) => p.startsWith('data:image/png;base64,'))).toBe(true);
  });
});
