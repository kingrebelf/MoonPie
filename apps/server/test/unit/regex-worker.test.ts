/**
 * SEC-02: user regular expressions run in a worker pool with a deadline; SEC-F07: the event-loop watchdog. A
 * catastrophic pattern must end with an error at its deadline while the main thread keeps running.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { jsGrep } from '@moonpie/harness';
import { ApiError } from '../../src/http/errors.js';
import { LoopWatchdog, startSystemdWatchdog } from '../../src/util/loop-watchdog.js';
import { RegexPool, RegexTimeoutError, regexOverTexts } from '../../src/util/regex-worker.js';

const BAIT = `${'a'.repeat(40)}!`;
const pool = new RegexPool(2);
afterAll(() => pool.close());

/** Largest gap between ticks of a 20 ms timer while `work` runs: the main thread's responsiveness. */
async function worstGap<T>(work: Promise<T>): Promise<{ result: PromiseSettledResult<T>; gap: number }> {
  let last = Date.now();
  let gap = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    gap = Math.max(gap, now - last);
    last = now;
  }, 20);
  const [result] = await Promise.allSettled([work]);
  clearInterval(timer);
  return { result, gap };
}

describe('regex worker pool (SEC-02)', () => {
  it('matches, tests and replaces like RegExp does', async () => {
    expect(await pool.run({ op: 'grep', pattern: 'ne+dle', flags: 'i', text: 'a\nNEEDLE\r\nb\nneedle x', max: 10 }, { timeoutMs: 5000 })).toEqual([1, 3]);
    expect(await pool.run({ op: 'grep', pattern: 'x', flags: '', text: 'x\nx\nx', max: 2 }, { timeoutMs: 5000 })).toEqual([0, 1]);
    expect(await pool.run({ op: 'grep', pattern: 'a', flags: '', text: `${'a'.repeat(20_001)}\na`, max: 10 }, { timeoutMs: 5000 })).toEqual([1]);
    expect(await pool.run({ op: 'test', pattern: '^q\\d', flags: 'i', texts: ['q1', 'Q2 x', 'no'] }, { timeoutMs: 5000 })).toEqual([true, true, false]);
    expect(await pool.run({ op: 'replace', pattern: 'r(e)d', flags: 'gi', texts: ['a red fox, RED'], replacement: '[$1]' }, { timeoutMs: 5000 })).toEqual(['a [e] fox, [E]']);
    expect(await regexOverTexts({ op: 'test', pattern: 'b', flags: '' }, Array.from({ length: 25_000 }, (_, i) => (i % 2 ? 'b' : 'a')), 5000, pool)).toHaveLength(25_000);
  });

  it('refuses an invalid pattern with 422', async () => {
    const error = await pool.run({ op: 'test', pattern: '(', flags: '', texts: ['x'] }, { timeoutMs: 5000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(422);
  });

  it('stops ^(a+)+$ at the deadline while the main thread keeps running, and recovers', async () => {
    const started = Date.now();
    const { result, gap } = await worstGap(pool.run({ op: 'test', pattern: '^(a+)+$', flags: '', texts: [BAIT] }, { timeoutMs: 500 }));
    expect(result.status).toBe('rejected');
    expect((result as PromiseRejectedResult).reason).toBeInstanceOf(RegexTimeoutError);
    expect(((result as PromiseRejectedResult).reason as ApiError).status).toBe(422);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(gap).toBeLessThan(400);
    // A queued task behind two stuck ones also ends at its own deadline; the pool works afterwards.
    const stuck = [1, 2].map(() => pool.run({ op: 'test', pattern: '^(a+)+$', flags: '', texts: [BAIT] }, { timeoutMs: 300 }).catch((e: unknown) => e));
    const queued = await pool.run({ op: 'test', pattern: 'a', flags: '', texts: ['a'] }, { timeoutMs: 100 }).catch((e: unknown) => e);
    expect(queued).toBeInstanceOf(RegexTimeoutError);
    expect(await Promise.all(stuck)).toSatisfy((errors: unknown[]) => errors.every((e) => e instanceof RegexTimeoutError));
    expect(await pool.run({ op: 'test', pattern: 'a', flags: '', texts: ['a'] }, { timeoutMs: 5000 })).toEqual([true]);
  });

  it('jsGrep takes a matcher; the inline one skips very long lines', async () => {
    const files: Record<string, string> = { '/r/a.txt': `one\n${'x'.repeat(20_001)}\ntwo x\nthree\nfour x` };
    const fs = { path: (await import('node:path')).posix, readdir: async () => [], readFile: async (p: string) => Buffer.from(files[p] ?? '') };
    const inline = await jsGrep(fs, '/r/a.txt', true, { pattern: 'x', context: 1 });
    expect(inline.matches.filter((m) => !m.isContext).map((m) => m.line)).toEqual([3, 5]);
    const viaPool = await jsGrep(fs, '/r/a.txt', true, { pattern: 'x', context: 1 }, (text, _lines, max) => pool.run({ op: 'grep', pattern: 'x', flags: '', text, max }, { timeoutMs: 5000 }));
    expect(viaPool).toEqual(inline);
    expect((await jsGrep(fs, '/r/a.txt', true, { pattern: 'x', limit: 1 })).truncated).toBe(true);
  });
});

describe('event-loop watchdog (SEC-F07)', () => {
  it('notices a blocked loop when it comes back, and reports the delay', async () => {
    const stalls: number[] = [];
    const watchdog = new LoopWatchdog({ stallMs: 300, onStall: (stall) => stalls.push(stall.ms) });
    watchdog.start();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const until = Date.now() + 900;
    while (Date.now() < until) {
      // block the loop
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
    watchdog.stop();
    expect(stalls.length).toBeGreaterThan(0);
    expect(Math.max(...stalls)).toBeGreaterThanOrEqual(300);
    expect(watchdog.recentStall(300, 60_000)).not.toBeNull();
    expect(watchdog.recentStall(300, 60_000, Date.now() + 120_000)).toBeNull();
  });

  it('feeds systemd only when the unit asks for a watchdog', () => {
    const calls: string[][] = [];
    const run = (command: string, args: string[]) => calls.push([command, ...args]);
    expect(startSystemdWatchdog({}, undefined, run)).toBeNull();
    expect(startSystemdWatchdog({ WATCHDOG_USEC: '60000000' }, undefined, run)).toBeNull();
    expect(startSystemdWatchdog({ WATCHDOG_USEC: '60000000', NOTIFY_SOCKET: '/run/x', WATCHDOG_PID: '1' }, undefined, run)).toBeNull();
    const stop = startSystemdWatchdog({ WATCHDOG_USEC: '60000000', NOTIFY_SOCKET: '/run/x', WATCHDOG_PID: String(process.pid) }, undefined, run);
    expect(stop).not.toBeNull();
    stop!();
    expect(calls).toEqual([['systemd-notify', 'WATCHDOG=1']]);
  });
});
