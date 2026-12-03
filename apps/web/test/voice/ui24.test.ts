/** UI-24: sample previews never overlap; a 404 stops following a narration; a live take can be stopped. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../../src/api';
import { createPreviewPlayer } from '../../src/pages/studio/voice/preview';
import { MAX_FOLLOW_FAILURES, followDelay, resetNarrations, setFollowSleep, shouldStopFollowing, startNarration } from '../../src/pages/studio/voice/narrations';

function fakeAudio() {
  const made: { url: string; playing: boolean; a: HTMLAudioElement }[] = [];
  const makeAudio = (url: string) => {
    const rec = { url, playing: false, a: null as unknown as HTMLAudioElement };
    rec.a = { play: async () => { rec.playing = true; }, pause: () => { rec.playing = false; }, onended: null } as unknown as HTMLAudioElement;
    made.push(rec);
    return rec.a;
  };
  return { made, makeAudio };
}

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

describe('sample preview', () => {
  it('plays only the latest press when an earlier fetch comes back late', async () => {
    const { made, makeAudio } = fakeAudio();
    const slow = deferred<Blob>();
    const revoked: string[] = [];
    const playing: (string | null)[] = [];
    let n = 0;
    const player = createPreviewPlayer({ playing: (id) => playing.push(id), loading: () => undefined, error: () => undefined }, {
      fetchBlob: (url) => (url === 'a' ? slow.promise : Promise.resolve(new Blob(['b']))),
      makeAudio,
      objectUrl: () => `blob:${(n += 1)}`,
      revoke: (u) => revoked.push(u),
    });
    const a = player.play('A', 'a');
    await player.play('B', 'b');
    slow.resolve(new Blob(['a']));
    await a;
    expect(made).toHaveLength(1);
    expect(made[0]!.playing).toBe(true);
    expect(playing.at(-1)).toBe('B');
    // Stop reaches B.
    player.stop();
    expect(made[0]!.playing).toBe(false);
    expect(revoked).toContain(made[0]!.url);
  });
});

describe('following a narration', () => {
  afterEach(() => {
    resetNarrations();
    vi.restoreAllMocks();
  });

  it('stops on 401/403/404 and after five failures in a row, with back-off', () => {
    expect(shouldStopFollowing(new ApiError({ status: 404, code: 'not_found', message: 'gone' }), 1)).toBe(true);
    expect(shouldStopFollowing(new ApiError({ status: 401, code: 'unauthorized', message: 'x' }), 1)).toBe(true);
    expect(shouldStopFollowing(new ApiError({ status: 502, code: 'bad_gateway', message: 'x' }), 1)).toBe(false);
    expect(shouldStopFollowing(new Error('net'), MAX_FOLLOW_FAILURES)).toBe(true);
    expect(followDelay(0)).toBe(1200);
    expect(followDelay(2)).toBe(4800);
    expect(followDelay(10)).toBe(15_000);
  });

  it('a 404 ends the loop with a message', async () => {
    vi.spyOn(api.studio, 'narration').mockResolvedValue({ id: 'job_gone' } as never);
    const get = vi.spyOn(api.jobs, 'get').mockRejectedValue(new ApiError({ status: 404, code: 'not_found', message: 'No such job' }));
    const sleep = vi.fn(async () => undefined);
    setFollowSleep(sleep);
    await startNarration({ input: 'x' } as never, { title: 'T', speakers: [], live: false, incognito: null });
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(get).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
