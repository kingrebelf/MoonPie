/**
 * Contract tests: every answer of the mock server must parse against the schema of the real contract.
 *
 * - Where `@moonpie/shared` has a zod schema (auth, keys, config, queue, usage, system), use it directly.
 * - Where shared only has a TypeScript interface (monitor, pool, jobs, agents), write the zod mirror in
 *   `test/contract/schemas/<area>.ts` and tie it to the interface with `mirror<Shared>()(...)`, so the mirror stops
 *   compiling when the shared type changes. Use `z.strictObject` so an extra field in a mock answer fails too.
 */
import { expect } from 'vitest';
import type { z } from 'zod';
import { buildRouter } from '../../src/api/mock';
import type { MockFlags } from '../../src/api/mock';
import { World } from '../../src/api/mock/world';
import { mockState } from '../../src/api/mock/state';
import { parseSSE } from '../../src/api/sse';
import type { SseMessage } from '../../src/api/sse';

export const FLAGS: MockFlags = { loggedOut: false, setup: false, role: 'owner', offline: false, empty: false };

/**
 * Tie a zod schema to a shared interface, both ways: the schema's output must be assignable to `T`, and `T` must be
 * assignable to the schema's input. A field added to (or removed from) the shared type breaks the build here.
 */
export function mirror<T>() {
  return <S extends z.ZodType<T>>(schema: [T] extends [z.input<S>] ? S : never): S => schema;
}

export interface Harness {
  world: World;
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
  /** GET (or `method`) a JSON route; fails the test when the status is not `status`. */
  json<T = unknown>(path: string, init?: { method?: string; body?: unknown; status?: number }): Promise<T>;
  /** Read the first `limit` messages of an SSE route (comments included), then close it. */
  sse(path: string, limit: number, init?: { method?: string; body?: unknown }): Promise<SseMessage[]>;
}

/** A deterministic mock server with every route registered, signed in as `flags.role`. */
export function harness(flags: Partial<MockFlags> = {}): Harness {
  const merged = { ...FLAGS, ...flags };
  const world = new World({ seed: 1, now: Date.UTC(2026, 10, 23, 15), warmup: 0 });
  const router = buildRouter(world, merged);
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    router.handle(method, new URL(`http://mock.test${path}`), new Headers(headers), body === undefined ? null : JSON.stringify(body), null);
  return {
    world,
    call,
    async json<T>(path: string, init: { method?: string; body?: unknown; status?: number } = {}): Promise<T> {
      const res = await call(init.method ?? (init.body === undefined ? 'GET' : 'POST'), path, init.body);
      const text = await res.text();
      expect(res.status, `${init.method ?? 'GET'} ${path}: ${text.slice(0, 300)}`).toBe(init.status ?? 200);
      return (text ? JSON.parse(text) : undefined) as T;
    },
    async sse(path: string, limit: number, init: { method?: string; body?: unknown } = {}): Promise<SseMessage[]> {
      const controller = new AbortController();
      const res = await router.handle(init.method ?? (init.body === undefined ? 'GET' : 'POST'), new URL(`http://mock.test${path}`), new Headers(), init.body === undefined ? null : JSON.stringify(init.body), controller.signal);
      expect(res.status, `${path}`).toBe(200);
      const out: SseMessage[] = [];
      if (!res.body) return out;
      for await (const msg of parseSSE(res.body, controller.signal)) {
        out.push(msg);
        if (out.length >= limit) break;
      }
      controller.abort();
      return out;
    },
  };
}

/** Parse `value` with `schema`; on failure the test shows which route and the first few issues. */
export function conforms<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues.slice(0, 8).map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`).join('\n');
    throw new Error(`${what} does not match the contract:\n${issues}`);
  }
  return result.data;
}

export { mockState };
