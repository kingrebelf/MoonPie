import { Worker } from 'node:worker_threads';
import { ApiError } from '../http/errors.js';

/**
 * User-supplied regular expressions, run off the event loop (SEC-02). V8's `RegExp` backtracks, and a pattern such as
 * `^(a+)+$` on a 40-character line runs for hours; a synchronous `test` cannot be interrupted, so on the main thread
 * it would stop every listener until the process is restarted. Here the matching runs in a small pool of worker
 * threads; a task that passes its deadline has its worker terminated (the only way to stop a running regex) and is
 * rejected. No native dependency (re2 would also drop backreferences and lookaround).
 */

/** Lines longer than this are never tested (as a match they could not be shown anyway). */
export const MAX_REGEX_LINE = 20_000;

export type RegexTask =
  /** Indices of the first `max` lines of `text` (split on \r?\n) that match; lines over MAX_REGEX_LINE never match. */
  | { op: 'grep'; pattern: string; flags: string; text: string; max: number }
  /** For each text: does it match. */
  | { op: 'test'; pattern: string; flags: string; texts: string[] }
  /** Each text with `pattern` replaced by `replacement` (String.prototype.replace rules). */
  | { op: 'replace'; pattern: string; flags: string; texts: string[]; replacement: string };

export type RegexResult<T extends RegexTask> = T extends { op: 'grep' } ? number[] : T extends { op: 'test' } ? boolean[] : string[];

/** Thrown when a task passed its deadline. */
export class RegexTimeoutError extends ApiError {
  constructor() {
    super(422, 'invalid_request', 'the pattern took too long; simplify it');
    this.name = 'RegexTimeoutError';
  }
}

const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const MAX_LINE = ${MAX_REGEX_LINE};
parentPort.on('message', ({ id, task }) => {
  try {
    const re = new RegExp(task.pattern, task.flags);
    let result;
    if (task.op === 'grep') {
      const lines = task.text.split(/\\r?\\n/);
      result = [];
      for (let i = 0; i < lines.length && result.length < task.max; i++) {
        const line = lines[i];
        if (line.length > MAX_LINE) continue;
        re.lastIndex = 0;
        if (re.test(line)) result.push(i);
      }
    } else if (task.op === 'test') {
      result = task.texts.map((text) => { re.lastIndex = 0; return re.test(text); });
    } else {
      result = task.texts.map((text) => text.replace(re, task.replacement));
    }
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
});
`;

interface Pending {
  id: number;
  task: RegexTask;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface Slot {
  worker: Worker;
  busy: Pending | null;
}

export class RegexPool {
  private readonly slots: Slot[] = [];
  private readonly queue: Pending[] = [];
  private nextId = 1;

  constructor(private readonly size = 2) {}

  /**
   * Run `task` in a worker. Rejects with `RegexTimeoutError` when it has not finished `timeoutMs` after this call
   * (time waiting for a free worker included), and with an ApiError 422 for an invalid pattern.
   */
  run<T extends RegexTask>(task: T, options: { timeoutMs: number }): Promise<RegexResult<T>> {
    return new Promise<RegexResult<T>>((resolve, reject) => {
      const pending: Pending = {
        id: this.nextId++,
        task,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: setTimeout(() => this.expire(pending), options.timeoutMs),
      };
      pending.timer.unref();
      this.queue.push(pending);
      this.pump();
    });
  }

  /** Stop every worker (server shutdown, tests). Running and queued tasks are rejected. */
  async close(): Promise<void> {
    for (const pending of this.queue.splice(0)) {
      clearTimeout(pending.timer);
      pending.reject(new Error('the regex pool was closed'));
    }
    for (const slot of this.slots.splice(0)) {
      if (slot.busy) {
        clearTimeout(slot.busy.timer);
        slot.busy.reject(new Error('the regex pool was closed'));
      }
      await slot.worker.terminate();
    }
  }

  /** Workers currently alive (tests). */
  get workers(): number {
    return this.slots.length;
  }

  private pump(): void {
    while (this.queue.length > 0) {
      let slot = this.slots.find((candidate) => candidate.busy === null);
      if (!slot && this.slots.length < this.size) slot = this.spawn();
      if (!slot) return;
      const pending = this.queue.shift() as Pending;
      slot.busy = pending;
      slot.worker.ref();
      slot.worker.postMessage({ id: pending.id, task: pending.task });
    }
  }

  private spawn(): Slot {
    const worker = new Worker(WORKER_SOURCE, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    const slot: Slot = { worker, busy: null };
    worker.unref();
    worker.on('message', (message: { id: number; ok: boolean; result?: unknown; message?: string }) => {
      const pending = slot.busy;
      if (!pending || pending.id !== message.id) return;
      clearTimeout(pending.timer);
      slot.busy = null;
      worker.unref();
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new ApiError(422, 'invalid_request', `invalid regular expression: ${message.message ?? 'unknown error'}`));
      this.pump();
    });
    const lost = (error?: Error): void => {
      const index = this.slots.indexOf(slot);
      if (index < 0) return;
      this.slots.splice(index, 1);
      if (slot.busy) {
        clearTimeout(slot.busy.timer);
        slot.busy.reject(error ?? new Error('the regex worker stopped'));
        slot.busy = null;
      }
      this.pump();
    };
    worker.on('error', (error) => lost(error));
    worker.on('exit', () => lost());
    this.slots.push(slot);
    return slot;
  }

  private expire(pending: Pending): void {
    const queued = this.queue.indexOf(pending);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      pending.reject(new RegexTimeoutError());
      return;
    }
    const slot = this.slots.find((candidate) => candidate.busy === pending);
    if (!slot) return;
    // The only way to stop a running regex: drop the worker. A fresh one is started for the next task.
    slot.busy = null;
    this.slots.splice(this.slots.indexOf(slot), 1);
    pending.reject(new RegexTimeoutError());
    void slot.worker.terminate();
    this.pump();
  }
}

/** The server's shared pool (lazily started workers). */
export const regexPool = new RegexPool(2);

/** Texts per message to a worker: keeps one message small while a large dataset is processed. */
const CHUNK = 10_000;

/**
 * Run a `test` or `replace` over many texts in chunks, all chunks together within `budgetMs` of worker time. Rejects
 * with `RegexTimeoutError` when the budget is used up.
 */
export async function regexOverTexts(
  task: { op: 'test'; pattern: string; flags: string } | { op: 'replace'; pattern: string; flags: string; replacement: string },
  texts: string[],
  budgetMs: number,
  pool: RegexPool = regexPool,
): Promise<boolean[] | string[]> {
  const out: (boolean | string)[] = [];
  let spent = 0;
  for (let start = 0; start < texts.length; start += CHUNK) {
    const started = Date.now();
    const chunk = texts.slice(start, start + CHUNK);
    const result = await pool.run({ ...task, texts: chunk } as RegexTask, { timeoutMs: Math.max(1, budgetMs - spent) });
    spent += Date.now() - started;
    out.push(...(result as (boolean | string)[]));
  }
  return out as boolean[] | string[];
}
