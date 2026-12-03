import { afterEach, describe, expect, it, vi } from 'vitest';
import { AvatarCall, type CallHost } from '../../src/pages/avatar/call';

// UI-25: the microphone stream and its AudioContext are closed when the worklet does not load.
function fakeMedia(addModule: () => Promise<void>) {
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] };
  const getUserMedia = vi.fn(async () => stream);
  const contexts: { close: ReturnType<typeof vi.fn> }[] = [];
  class FakeAudioContext {
    audioWorklet = { addModule };
    close = vi.fn(async () => undefined);
    constructor() { contexts.push(this); }
  }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('document', {});
  vi.stubGlobal('AudioContext', FakeAudioContext);
  return { track, getUserMedia, contexts };
}

const live = (call: AvatarCall): void => {
  (call as unknown as { current: AvatarCall['state'] }).current = { ...call.state, wantLive: true };
};

describe('avatar call microphone', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('stops every track and closes the context when the worklet fails to load', async () => {
    const media = fakeMedia(() => Promise.reject(new Error('worklet 404')));
    const call = new AvatarCall({} as CallHost);
    live(call);
    expect(await call.micOn()).toBe(false);
    expect(media.track.stop).toHaveBeenCalled();
    expect(media.contexts[0]?.close).toHaveBeenCalled();
    expect(call.state.mic).toBe('unavailable');
  });

  it('a second press while the browser is still asking does not open a second stream', async () => {
    let finish: () => void = () => undefined;
    const media = fakeMedia(() => new Promise<void>((r) => { finish = r; }));
    vi.stubGlobal('AudioWorkletNode', class { port: { onmessage: unknown } = { onmessage: null }; });
    const call = new AvatarCall({} as CallHost);
    live(call);
    const first = call.micOn();
    expect(await call.micOn()).toBe(false);
    expect(media.getUserMedia).toHaveBeenCalledTimes(1);
    // Let the first one finish so nothing dangles (the graph is not wired up in this fake).
    finish();
    await first.catch(() => undefined);
  });
});
