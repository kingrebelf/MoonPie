/** Guards for overlapping async work (UI-31): only the latest reply counts; a poll never runs twice at once. */

/** A request counter: `start()` before the await, `isLatest(id)` after it; older replies are dropped. */
export function latestOnly(): { start(): number; isLatest(id: number): boolean } {
  let current = 0;
  return {
    start: () => ++current,
    isLatest: (id) => id === current,
  };
}

/**
 * `fn` one run at a time: a call while a run is in flight is remembered (once) and runs as soon as that run ends, so a
 * wake-up during a slow poll neither starts a second poll chain nor gets lost.
 */
export function serial(fn: () => Promise<void>): () => Promise<void> {
  let running = false;
  let again = false;
  const run = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await fn();
    } finally {
      running = false;
      if (again) {
        again = false;
        void run();
      }
    }
  };
  return run;
}

/** The server address and key a connection test was started for. */
export interface Probe {
  url: string;
  key: string;
}

/** Does a test reply for `probe` still belong to what is on screen (`now`)? */
export function sameProbe(probe: Probe, now: Probe): boolean {
  return probe.url === now.url && probe.key === now.key;
}
