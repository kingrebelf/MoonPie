import { afterEach, describe, expect, it, vi } from 'vitest';
import { MicRecorder, type Recording, type RecorderState } from '@moonpie/ui/studio';

// UI-05 (desktop copy of the web recorder): clearing (a step change, the dialog closing) stops the recorder and every microphone track, and the old
// recorder's late `onstop` neither files a take nor closes a newer stream.
class FakeMediaRecorder {
  static isTypeSupported = (t: string) => t === 'audio/webm;codecs=opus';
  static made: FakeMediaRecorder[] = [];
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() { FakeMediaRecorder.made.push(this); }
  start(): void { this.state = 'recording'; }
  stop(): void {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['a']) });
    // Browsers fire `stop` later, as a task.
    setTimeout(() => this.onstop?.(), 0);
  }
}

function setup(answer?: Promise<unknown>) {
  FakeMediaRecorder.made = [];
  const tracks: { stop: ReturnType<typeof vi.fn> }[] = [];
  const getUserMedia = vi.fn(async () => {
    if (answer) await answer;
    const track = { stop: vi.fn() };
    tracks.push(track);
    return { getTracks: () => [track] };
  });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  const log = { states: [] as RecorderState[], recordings: [] as (Recording | null)[] };
  const mic = new MicRecorder({ state: (s) => log.states.push(s), level: () => undefined, elapsed: () => undefined, recording: (r) => log.recordings.push(r), error: () => undefined }, { maxSeconds: 30 });
  return { mic, tracks, log, getUserMedia };
}

describe('voice recorder', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a stopped recording becomes a take and gives the microphone back', async () => {
    vi.useFakeTimers();
    const { mic, tracks, log } = setup();
    await mic.start();
    mic.stop();
    await vi.runAllTimersAsync();
    expect(log.recordings.at(-1)?.filename).toBe('recording.webm');
    expect(log.states.at(-1)).toBe('done');
    expect(tracks[0]?.stop).toHaveBeenCalled();
  });

  it('clear during a recording stops every track and no take arrives afterwards', async () => {
    vi.useFakeTimers();
    const { mic, tracks, log } = setup();
    await mic.start();
    mic.clear();
    expect(tracks[0]?.stop).toHaveBeenCalled();
    expect(FakeMediaRecorder.made[0]?.state).toBe('inactive');
    await vi.runAllTimersAsync();
    expect(log.recordings.filter(Boolean)).toHaveLength(0);
    expect(log.states.at(-1)).toBe('idle');
  });

  it('clear while the browser is still asking releases the microphone when it arrives', async () => {
    let grant: () => void = () => undefined;
    const { mic, tracks, log } = setup(new Promise<void>((r) => { grant = r; }));
    const started = mic.start();
    mic.clear();
    grant();
    await started;
    expect(tracks[0]?.stop).toHaveBeenCalled();
    expect(FakeMediaRecorder.made).toHaveLength(0);
    expect(log.states.at(-1)).toBe('idle');
  });

  it('the old recorder cannot close a newer recording\'s stream', async () => {
    vi.useFakeTimers();
    const { mic, tracks } = setup();
    await mic.start();
    mic.clear();
    await mic.start();
    // Long enough for the first recorder's late `onstop`, well short of the 30 s limit.
    await vi.advanceTimersByTimeAsync(100);
    expect(tracks[1]?.stop).not.toHaveBeenCalled();
    expect(FakeMediaRecorder.made[1]?.state).toBe('recording');
    mic.drop();
  });

  it('stops at maxSeconds with a timer (a hidden tab runs no animation frames)', async () => {
    vi.useFakeTimers();
    const { mic, log } = setup();
    mic.options = { maxSeconds: 5 };
    await mic.start();
    await vi.advanceTimersByTimeAsync(4999);
    expect(FakeMediaRecorder.made[0]?.state).toBe('recording');
    await vi.advanceTimersByTimeAsync(1);
    await vi.runAllTimersAsync();
    expect(log.states.at(-1)).toBe('done');
  });
});
