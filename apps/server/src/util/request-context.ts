import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The request (or job) a piece of work belongs to, carried through async calls: the HTTP server opens it for each
 * request, every log line written inside it gets `request_id`, and calls to workers and llama-server pass it on as
 * `X-MoonPie-Request-Id`, so one id leads from the gateway through the pool to the worker's own log.
 */
export interface RequestScope {
  requestId: string;
}

export const requestContext = new AsyncLocalStorage<RequestScope>();

export function currentRequestId(): string | null {
  return requestContext.getStore()?.requestId ?? null;
}

/** Run `fn` as part of `requestId` (a job run started from the queue, long after its HTTP request ended). */
export function withRequestId<T>(requestId: string, fn: () => T): T {
  return requestContext.run({ requestId }, fn);
}

/** Header a worker or upstream call carries; empty outside a request. */
export function requestIdHeader(): Record<string, string> {
  const id = currentRequestId();
  return id ? { 'x-moonpie-request-id': id } : {};
}
