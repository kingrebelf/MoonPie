import { describe, expect, it } from 'vitest';
import type { RunnerView } from '../../src/pages/models/upload';
import { createUploadStore } from '../../src/pages/models/upload-store';

// UI-18: uploads live outside the component, so a remount sees them and choosing the same file again reuses the runner.
class FakeRunner {
  view: RunnerView = { state: 'starting', upload: null, sent: 0, size: 10, speed: 0, error: null, resumed: false };
  constructor(readonly file: File, private readonly onChange: (v: RunnerView) => void) {}
  get current(): RunnerView { return this.view; }
  emit(patch: Partial<RunnerView>): void { this.view = { ...this.view, ...patch }; this.onChange(this.view); }
}
const file = (name = 'a.gguf') => ({ name, size: 10, lastModified: 1 }) as File;
const make = () => {
  const runners: FakeRunner[] = [];
  const store = createUploadStore((f, onChange) => {
    const r = new FakeRunner(f, onChange);
    runners.push(r);
    return r as never;
  });
  return { store, runners };
};

describe('model upload store', () => {
  it('a second start for the same file returns the runner already sending it', () => {
    const { store, runners } = make();
    const first = store.start(file());
    const second = store.start(file());
    expect(first.started).toBe(true);
    expect(second.started).toBe(false);
    expect(second.runner).toBe(first.runner);
    expect(runners).toHaveLength(1);
    expect(store.get()).toHaveLength(1);
  });

  it('keeps the rows and their progress for whoever subscribes later (a remounted tab)', () => {
    const { store, runners } = make();
    store.start(file());
    runners[0]!.emit({ state: 'sending', sent: 4 });
    let calls = 0;
    const off = store.subscribe(() => { calls += 1; });
    expect(store.get()[0]?.view).toMatchObject({ state: 'sending', sent: 4 });
    expect(store.sending()).toBe(1);
    runners[0]!.emit({ state: 'paused' });
    expect(calls).toBe(1);
    expect(store.sending()).toBe(0);
    off();
  });

  it('a failed or cancelled upload can be started again with a new runner', () => {
    const { store, runners } = make();
    store.start(file());
    runners[0]!.emit({ state: 'failed', error: 'boom' });
    expect(store.start(file()).started).toBe(true);
    expect(store.get()).toHaveLength(1);
    expect(runners).toHaveLength(2);
  });
});
