/**
 * Client for one model worker process (workers/PROTOCOL.md, version 1): loopback HTTP, JSON bodies, the shared
 * secret in `X-MoonPie-Worker-Token`, and an NDJSON event stream for `/run`.
 */
import { currentRequestId, requestIdHeader } from '../util/request-context.js';

export interface WorkerEvent {
  type: string;
  job?: string;
  seq?: number | null;
  t?: number;
  [key: string]: unknown;
}

export interface WorkerHealth {
  ok: boolean;
  state: 'starting' | 'ready' | 'busy' | 'unloading';
  load?: { status: 'unloaded' | 'loading' | 'loaded' | 'parked' | 'failed'; stage?: string; progress?: number; error?: string | null; seconds?: number };
  capacity?: number;
  free_slots?: number;
  running?: string[];
  pid?: number;
  [key: string]: unknown;
}

/** A refusal: the worker answered with an error body and started nothing. */
export class WorkerRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'WorkerRefusal';
  }
}

export interface RunRequest {
  job_id: string;
  op?: string;
  spec: Record<string, unknown>;
  output_dir: string;
  input_dir?: string;
  meta?: Record<string, unknown>;
}

export class WorkerClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private async call(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-moonpie-worker-token': this.token, ...requestIdHeader() },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
    if (!response.ok) throw refusal(response.status, json);
    return json;
  }

  async health(timeoutMs = 4000): Promise<WorkerHealth> {
    return (await this.call('GET', '/health', undefined, timeoutMs)) as unknown as WorkerHealth;
  }

  /** Begin loading (never waits: a load can take longer than any sane HTTP timeout). Poll `health()`. */
  load(options: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.call('POST', '/load', { options, wait: false });
  }

  unload(mode: 'unload' | 'park' | 'exit', force = false, graceS = 30): Promise<Record<string, unknown>> {
    return this.call('POST', '/unload', { mode, force, grace_s: graceS }, (graceS + 30) * 1000);
  }

  cancel(jobId: string): Promise<Record<string, unknown>> {
    return this.call('POST', `/cancel/${encodeURIComponent(jobId)}`, undefined, 5000);
  }

  /**
   * Run a job and yield its events as they arrive. The last event is `result` or `error`; a stream that ends
   * without one means the worker died (the generator then throws `WorkerRefusal` with code `worker_lost`).
   * Aborting `signal` closes the stream, which the worker treats as a cancel.
   */
  async *run(request: RunRequest, signal?: AbortSignal): AsyncGenerator<WorkerEvent> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-moonpie-worker-token': this.token, 'x-moonpie-request-id': currentRequestId() ?? request.job_id },
        body: JSON.stringify({ ...request, stream: true }),
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new WorkerRefusal(0, 'worker_lost', `the worker could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok || !response.body) {
      let json: Record<string, unknown> = {};
      try {
        json = (await response.json()) as Record<string, unknown>;
      } catch {
        json = {};
      }
      throw refusal(response.status, json);
    }
    const decoder = new TextDecoder();
    let buffered = '';
    let final = false;
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffered += decoder.decode(chunk, { stream: true });
        let newline = buffered.indexOf('\n');
        while (newline >= 0) {
          const line = buffered.slice(0, newline).trim();
          buffered = buffered.slice(newline + 1);
          newline = buffered.indexOf('\n');
          if (!line) continue;
          let event: WorkerEvent;
          try {
            event = JSON.parse(line) as WorkerEvent;
          } catch {
            continue;
          }
          if (event.type === 'result' || event.type === 'error') final = true;
          yield event;
          if (final) return;
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new WorkerRefusal(0, 'worker_lost', 'the worker stopped answering in the middle of the job');
    }
    if (!final) throw new WorkerRefusal(0, 'worker_lost', 'the worker ended the job stream without a result: it crashed or was killed');
  }
}

function refusal(status: number, json: Record<string, unknown>): WorkerRefusal {
  const error = (json.error ?? {}) as Record<string, unknown>;
  const code = typeof error.code === 'string' ? error.code : `http_${status}`;
  const message = typeof error.message === 'string' ? error.message : `the worker answered HTTP ${status}`;
  return new WorkerRefusal(status, code, message, error);
}
