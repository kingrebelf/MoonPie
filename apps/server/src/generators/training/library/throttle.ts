/**
 * One bandwidth budget for every download of the Dataset Library (Hub dataset files, preview assets are exempt): at
 * most `connections` transfers at a time and `bytesPerS` bytes a second in all, so a big dataset never saturates the
 * home line the public site shares (generators.training.download_connections / download_max_mb_s).
 *
 * The limits are read at every use, so a settings change applies to transfers already running.
 */
export class Throttle {
  private tokens = 0;
  private last = Date.now();
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limits: () => { connections: number; bytesPerS: number }) {}

  get running(): number {
    return this.active;
  }

  /** Wait for a connection slot; the returned function gives it back (call it exactly once). */
  async slot(signal?: AbortSignal): Promise<() => void> {
    while (this.active >= Math.max(1, this.limits().connections)) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          signal?.removeEventListener('abort', wake);
          resolve();
        };
        this.waiting.push(wake);
        signal?.addEventListener('abort', wake, { once: true });
      });
    }
    this.active += 1;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.active -= 1;
      this.waiting.shift()?.();
    };
  }

  /**
   * Take `bytes` from the shared budget, waiting as long as needed. The bucket holds at most half a second of
   * budget, so bursts stay short.
   */
  async take(bytes: number, signal?: AbortSignal): Promise<void> {
    const rate = this.limits().bytesPerS;
    if (!(rate > 0)) return;
    const cap = Math.max(rate / 2, 64 * 1024);
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(cap, this.tokens + ((now - this.last) / 1000) * rate);
      this.last = now;
      if (this.tokens >= bytes || (this.tokens >= cap * 0.99 && bytes > cap)) {
        this.tokens -= bytes;
        return;
      }
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted');
      const need = Math.min(bytes, cap) - this.tokens;
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, Math.max(10, (need / rate) * 1000))));
    }
  }
}
