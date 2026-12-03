import type { AskUserRequest, AskUserResponse, PermissionRequest, PermissionResponse } from '../events.js';
import { AbortError, deferred, reasonText, type Deferred } from '../util/async.js';

export type PermissionHandler = (request: PermissionRequest & { agentId: string }, ctx: { signal: AbortSignal }) => Promise<PermissionResponse> | PermissionResponse;
export type AskUserHandler = (request: AskUserRequest & { agentId: string }, ctx: { signal: AbortSignal }) => Promise<AskUserResponse> | AskUserResponse;

/** The timeout a host uses when it wants the server's behaviour: one hour, like `agents.sessions.awaiting_timeout_s`. */
export const DEFAULT_INTERACTION_TIMEOUT_MS = 60 * 60 * 1000;

export interface InteractionBrokerOptions {
  /**
   * How long a request answered by id (`resolvePermission` / `resolveAskUser`) may wait. When it runs out, an approval
   * is denied and a question is cancelled, so a run nobody watches (a local schedule in ask mode) cannot hang for
   * ever. Unset or 0: wait until answered or aborted. Callbacks (`onPermissionRequest`, `onAskUser`) are not timed.
   */
  timeoutMs?: number;
}

/** "1 hour", "90 minutes", "45 seconds": the wait written for people. */
export function describeWait(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s % 3600 === 0) return s === 3600 ? '1 hour' : `${s / 3600} hours`;
  if (s % 60 === 0) return s === 60 ? '1 minute' : `${s / 60} minutes`;
  return s === 1 ? '1 second' : `${s} seconds`;
}

/**
 * Routes approval and question requests from an agent tree to the host. The
 * host either supplies callbacks or answers later by request id
 * (`resolvePermission` / `resolveAskUser`), e.g. from an IPC message.
 */
export class InteractionBroker {
  private readonly permissions = new Map<string, Deferred<PermissionResponse>>();
  private readonly questions = new Map<string, Deferred<AskUserResponse>>();

  timeoutMs: number;

  constructor(
    public onPermissionRequest?: PermissionHandler,
    public onAskUser?: AskUserHandler,
    options: InteractionBrokerOptions = {},
  ) {
    this.timeoutMs = validTimeout(options.timeoutMs);
  }

  async requestPermission(request: PermissionRequest & { agentId: string }, signal: AbortSignal): Promise<PermissionResponse> {
    if (signal.aborted) throw new AbortError(reasonText(signal));
    if (this.onPermissionRequest) return withAbort(Promise.resolve(this.onPermissionRequest(request, { signal })), signal);
    const d = deferred<PermissionResponse>();
    this.permissions.set(request.requestId, d);
    const timer = this.arm(() => d.resolve({ decision: 'deny', timedOut: true, feedback: `No answer within ${describeWait(this.timeoutMs)}.` }));
    try {
      return await withAbort(d.promise, signal);
    } finally {
      if (timer) clearTimeout(timer);
      this.permissions.delete(request.requestId);
    }
  }

  resolvePermission(requestId: string, response: PermissionResponse): boolean {
    const d = this.permissions.get(requestId);
    if (!d) return false;
    d.resolve(response);
    return true;
  }

  async askUser(request: AskUserRequest & { agentId: string }, signal: AbortSignal): Promise<AskUserResponse> {
    if (signal.aborted) throw new AbortError(reasonText(signal));
    if (this.onAskUser) return withAbort(Promise.resolve(this.onAskUser(request, { signal })), signal);
    const d = deferred<AskUserResponse>();
    this.questions.set(request.requestId, d);
    const timer = this.arm(() => d.resolve({ answer: '', cancelled: true, timedOut: true }));
    try {
      return await withAbort(d.promise, signal);
    } finally {
      if (timer) clearTimeout(timer);
      this.questions.delete(request.requestId);
    }
  }

  resolveAskUser(requestId: string, response: AskUserResponse): boolean {
    const d = this.questions.get(requestId);
    if (!d) return false;
    d.resolve(response);
    return true;
  }

  private arm(onTimeout: () => void): NodeJS.Timeout | null {
    if (!this.timeoutMs) return null;
    const timer = setTimeout(onTimeout, this.timeoutMs);
    timer.unref?.();
    return timer;
  }

  pendingPermissionIds(): string[] {
    return [...this.permissions.keys()];
  }

  pendingQuestionIds(): string[] {
    return [...this.questions.keys()];
  }
}

function validTimeout(ms: number | undefined): number {
  // setTimeout fires at once above 2^31-1 ms, so longer waits are capped (about 24.8 days).
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.min(Math.round(ms), 2_147_483_647) : 0;
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AbortError(reasonText(signal)));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
