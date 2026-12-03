/** UI-26: every clip is checked before the first byte; uploads report "2 of 5 · 43 %" and stop on Cancel. */
import { describe, expect, it, vi } from 'vitest';
import { clipUploadLabel, clipUploadProblem, uploadClips } from '../src/avatar-studio/model';

const file = (name: string, size: number, type = 'video/mp4') => ({ name, size, type }) as File;

describe('footage upload', () => {
  it('sends nothing when one file is too big or not footage', async () => {
    const files = [file('a.mp4', 10), file('huge.mov', 2 * 1024 * 1024 * 1024)];
    expect(clipUploadProblem(files, 1024)).toMatch(/huge\.mov is larger than 1024 MB\. Nothing was uploaded/);
    expect(clipUploadProblem([file('notes.pdf', 10, 'application/pdf')], 1024)).toMatch(/not a video or an image/);
    expect(clipUploadProblem([file('clip.mov', 10, '')], 1024)).toBeNull();
  });

  it('reports progress per file and stops when cancelled', async () => {
    const ctl = new AbortController();
    const states: string[] = [];
    const uploadClip = vi.fn(async (_id: string, _f: Blob, o: { onProgress?: (p: { loaded: number; total: number }) => void }) => {
      o.onProgress?.({ loaded: 43, total: 100 });
      if (uploadClip.mock.calls.length === 2) ctl.abort();
    });
    const host = { profiles: { uploadClip } } as never;
    await uploadClips(host, 'p1', [file('a', 1), file('b', 1), file('c', 1)], { signal: ctl.signal, onState: (s) => states.push(clipUploadLabel(s)) });
    expect(uploadClip).toHaveBeenCalledTimes(2);
    expect(states).toEqual(['1 of 3 · 0 %', '1 of 3 · 43 %', '2 of 3 · 0 %', '2 of 3 · 43 %']);
    expect(clipUploadLabel({ index: 1, total: 1, fraction: 0.5 })).toBe('50 %');
  });
});
