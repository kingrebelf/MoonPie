import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTO_STOP_SLACK_S, startTake, type RecordedTake } from '../src/avatar-studio/take-recorder';
import { prompterPrefsStore } from '../src/avatar-studio/ScriptPrompter';

// UI-04: a take keeps its step, stops by itself, and a dropped recorder never calls back.
class FakeRecorder {
  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'video/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  stops = 0;
  start(): void { this.state = 'recording'; }
  stop(): void {
    this.stops += 1;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['x']) });
    this.onstop?.();
  }
}

function begin(seconds = 10) {
  const rec = new FakeRecorder();
  const takes: RecordedTake[] = [];
  const handle = startTake({
    stream: {} as MediaStream, stepId: 'talk', seconds, onTake: (t) => takes.push(t),
    makeRecorder: () => rec as never, makeUrl: () => 'blob:take',
  });
  return { rec, takes, handle };
}

describe('avatar recorder takes', () => {
  afterEach(() => vi.useRealTimers());

  it('the take names the step it was recorded for', () => {
    const { takes, handle } = begin();
    handle.stop();
    expect(takes).toHaveLength(1);
    expect(takes[0]).toMatchObject({ stepId: 'talk', url: 'blob:take' });
  });

  it('stops by itself at the step length plus the slack', () => {
    vi.useFakeTimers();
    const { rec, takes } = begin(10);
    vi.advanceTimersByTime((10 + AUTO_STOP_SLACK_S) * 1000 - 1);
    expect(rec.state).toBe('recording');
    vi.advanceTimersByTime(1);
    expect(rec.state).toBe('inactive');
    expect(takes).toHaveLength(1);
  });

  it('dispose stops the recording without a late take, and no timer fires afterwards', () => {
    vi.useFakeTimers();
    const { rec, takes, handle } = begin(5);
    handle.dispose();
    expect(rec.state).toBe('inactive');
    vi.advanceTimersByTime(60_000);
    expect(takes).toHaveLength(0);
    expect(rec.stops).toBe(1);
  });
});

describe('prompter settings', () => {
  it('one shared copy: a change made by one prompter is what the other one sees and saves', () => {
    prompterPrefsStore.reset();
    const a = prompterPrefsStore.get();
    let heard = 0;
    const off = prompterPrefsStore.subscribe(() => { heard += 1; });
    prompterPrefsStore.set({ ...a, useOwn: true, own: 'my script' });
    // The other consumer reads the store, not a copy taken when it mounted.
    const b = prompterPrefsStore.get();
    expect(b.own).toBe('my script');
    prompterPrefsStore.set({ ...b, wpm: b.wpm + 10 });
    expect(prompterPrefsStore.get()).toMatchObject({ own: 'my script', useOwn: true });
    expect(heard).toBe(2);
    off();
  });
});
