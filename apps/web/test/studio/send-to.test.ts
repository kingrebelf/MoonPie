import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/api';
import { againEntries, lastFrameOf, pictureFileName, rerunFallsBack, sendToEntries, targetsFor } from '../../src/pages/studio/sendTo';
import type { SendTarget } from '../../src/pages/studio/sendTo';
import type { Job } from '../../src/pages/studio/util';

const job = (kind: string, state = 'succeeded', extra: Record<string, unknown> = {}): Job => ({ id: `${kind}_abc12345`, kind, state, params: { prompt: 'A fox in the snow' }, name: null, ...extra } as unknown as Job);
const all = new Set<SendTarget>(['video', 'next-video', 'avatar', '3d']);
const ids = (entries: ReturnType<typeof sendToEntries>): string[] => entries.map((e) => ('id' in e ? e.id : 'heading' in e ? `# ${e.heading}` : '---'));

describe('Send to', () => {
  it('offers pictures to video, avatar and 3D, and a video to the next clip', () => {
    expect(targetsFor(job('image'), all)).toEqual(['video', 'avatar', '3d']);
    expect(targetsFor(job('cutout'), all)).toEqual(['video', 'avatar', '3d']);
    expect(targetsFor(job('video'), all)).toEqual(['next-video']);
    expect(targetsFor(job('sound'), all)).toEqual([]);
    expect(targetsFor(job('image', 'failed'), all)).toEqual([]);
  });

  it('only offers the studios this host can reach', () => {
    expect(targetsFor(job('image'), new Set<SendTarget>(['3d']))).toEqual(['3d']);
    expect(targetsFor(job('video'), new Set<SendTarget>(['avatar']))).toEqual([]);
  });

  it('builds menu entries under a "Send to" heading, each with an icon', () => {
    const sent: [string, SendTarget][] = [];
    const entries = sendToEntries(job('image'), all, (j, to) => sent.push([j.id, to]));
    expect(ids(entries)).toEqual(['# Send to', 'send-video', 'send-avatar', 'send-3d']);
    for (const e of entries) if ('id' in e) expect(e.icon).toBeTruthy();
    const avatar = entries.find((e) => 'id' in e && e.id === 'send-avatar');
    if (avatar && 'onSelect' in avatar) avatar.onSelect?.();
    expect(sent).toEqual([['image_abc12345', 'avatar']]);
    expect(sendToEntries(job('sound'), all, () => undefined)).toEqual([]);
  });

  it('a video hands over its last frame', () => {
    const src = lastFrameOf(job('video', 'succeeded', { last_frame_url: '/v1/jobs/vid_1/last-frame' }));
    expect(src).toMatchObject({ key: 'video_abc12345#last', fullUrl: '/v1/jobs/vid_1/last-frame', thumbUrl: '/v1/jobs/vid_1/last-frame' });
    expect(src.name).toMatch(/last frame/);
    expect(lastFrameOf(job('video')).fullUrl).toBe('/v1/jobs/video_abc12345/last-frame');
  });

  it('names the picture file after the job', () => {
    expect(pictureFileName(job('image'))).toBe('A-fox-in-the-snow.png');
    expect(pictureFileName(job('image', 'succeeded', { params: { prompt: '!!!' } }))).toBe('image_abc12345.png');
  });
});

describe('Run again', () => {
  it('offers the same seed and a new one, but no seed for a cutout', () => {
    const calls: unknown[] = [];
    const entries = againEntries(job('image'), (_j, change) => calls.push(change ?? null));
    expect(ids(entries)).toEqual(['again', 'again-new-seed']);
    for (const e of entries) if ('onSelect' in e) e.onSelect?.();
    expect(calls).toEqual([null, { seed: 'random' }]);
    expect(ids(againEntries(job('cutout'), () => undefined))).toEqual(['again']);
  });

  it('falls back to the form for 409 (cannot repeat), 404 and 405 (older server), not for other errors', () => {
    const err = (status: number) => new ApiError({ status, code: 'x', message: 'm' });
    expect(rerunFallsBack(err(409))).toBe(true);
    expect(rerunFallsBack(err(404))).toBe(true);
    expect(rerunFallsBack(err(405))).toBe(true);
    expect(rerunFallsBack(err(429))).toBe(false);
    expect(rerunFallsBack(err(503))).toBe(false);
    expect(rerunFallsBack(new Error('x'))).toBe(false);
  });
});
